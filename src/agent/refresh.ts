/**
 * 平台会话刷新。
 *
 * Cloudflare 只在 alarm 到期时唤醒 DO，因此「何时刷新」由这里统一计算：
 * 至少每 30 分钟让各平台探活一次，临近真实到期才真正轮换令牌（由平台客户端
 * 判断）。失败指数退避（15 分钟起），明确失效才标记 `logged_out` 并清除 alarm；
 * 网络错误只降级为 `degraded`。
 *
 * 注意：这里从不把平台返回的错误原文写进 `last_error`，避免把 Cookie 片段
 * 或平台风控信息带到面板。
 */

import type { AgentStore, PlatformCredentials, StoredPlatform } from "./store";
import type { Platform } from "../shared/types";
import { PLATFORMS } from "../shared/types";
import { refreshNetease } from "../netease/auth";
import { QQSessionInvalidError, refreshQQ } from "../qq/auth";
import type { QQRenewal } from "../qq/client";
import { redact } from "./redact";

const REFRESH_AHEAD_SECONDS = 10 * 60;
const MAX_INTERVAL_SECONDS = 30 * 60;
const DEGRADED_BACKOFF_SECONDS = 15 * 60;
const MIN_ALARM_SECONDS = 60;

export interface RefreshSummary {
  refreshed: Platform[];
  loggedOut: Platform[];
  degraded: Platform[];
}

/**
 * 续期串行化。
 *
 * DO 的 alarm、cron 的 `runMaintenance` 和面板手动刷新会在同一个 isolate 里交错
 * 执行；QQ 的续期材料是一次性的，两边同时拿同一份去换，后到的一次会被上游判失效，
 * 把刚换好的凭据盖成 logged_out。
 */
let refreshQueue: Promise<unknown> = Promise.resolve();

function serializedRefresh<T>(task: () => Promise<T>): Promise<T> {
  const run = refreshQueue.then(task, task);
  refreshQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** 单次刷新的结果，手动入口据此生成面板提示。 */
interface RefreshOutcome {
  state: "ok" | "degraded" | "logged_out";
  /** QQ 本次续期走到了哪一步；网易云没有这个概念。 */
  renewal?: QQRenewal;
}

/**
 * 该平台此刻是否需要刷新。
 *
 * 每隔 `MAX_INTERVAL_SECONDS` 至少探活一次：探活不会消耗续期材料，但能尽早
 * 发现上游已经注销 / 风控的登录态。真正的 token 轮换由平台客户端按真实到期
 * 时间决定（QQ 只在临期时才调 `Login` 续期）。
 */
export function platformDue(
  row: StoredPlatform | null,
  now = Math.floor(Date.now() / 1000),
): boolean {
  if (!row || row.status === "logged_out") {
    return false;
  }
  if (row.status === "degraded") {
    return true;
  }
  if (row.expiresAt === 0 || row.expiresAt - REFRESH_AHEAD_SECONDS <= now) {
    return true;
  }
  // 旧数据没有刷新时间：先探一次，避免一直等到 30 天后才发现失效。
  return row.lastRefreshAt <= 0 || now - row.lastRefreshAt >= MAX_INTERVAL_SECONDS;
}

/** 刷新所有**已到期**的平台会话；返回下一次需要唤醒的时间（秒），无会话返回 null。 */
export function refreshDue(
  store: AgentStore,
  now = Math.floor(Date.now() / 1000),
): Promise<{ summary: RefreshSummary; nextAt: number | null }> {
  return serializedRefresh(() => refreshAllDue(store, now));
}

async function refreshAllDue(
  store: AgentStore,
  now: number,
): Promise<{ summary: RefreshSummary; nextAt: number | null }> {
  const summary: RefreshSummary = { refreshed: [], loggedOut: [], degraded: [] };
  for (const platform of PLATFORMS) {
    const row = store.platform(platform);
    if (!row || !platformDue(row, now)) {
      continue;
    }
    const outcome = await refreshOne(store, platform, row, now);
    if (outcome.state === "ok") {
      summary.refreshed.push(platform);
    } else if (outcome.state === "logged_out") {
      summary.loggedOut.push(platform);
    } else {
      summary.degraded.push(platform);
    }
  }
  return { summary, nextAt: nextRefreshAt(store, now) };
}

/** 单个平台下一次该刷新的时刻；未登录返回 null。 */
export function platformNextRefreshAt(
  store: AgentStore,
  platform: Platform,
  now = Math.floor(Date.now() / 1000),
): number | null {
  const row = store.platform(platform);
  if (!row || row.status === "logged_out") {
    return null;
  }
  if (row.status === "degraded") {
    return now + DEGRADED_BACKOFF_SECONDS;
  }
  // 与 platformDue 的三个条件一一对应：没记录 / 未知到期时间 → 立刻安排。
  if (row.lastRefreshAt <= 0 || row.expiresAt === 0) {
    return now;
  }
  const probeAt = row.lastRefreshAt + MAX_INTERVAL_SECONDS;
  const expiryAt = row.expiresAt - REFRESH_AHEAD_SECONDS;
  return Math.min(probeAt, expiryAt);
}

/** 登录成功后立刻安排一次刷新；调用方负责 `storage.setAlarm`。 */
export function nextRefreshAt(store: AgentStore, now = Math.floor(Date.now() / 1000)): number | null {
  let next: number | null = null;
  for (const platform of PLATFORMS) {
    const candidate = platformNextRefreshAt(store, platform, now);
    if (candidate === null) {
      continue;
    }
    if (next === null || candidate < next) {
      next = candidate;
    }
  }
  if (next === null) {
    return null;
  }
  return Math.max(next, now + MIN_ALARM_SECONDS);
}

export interface ManualRefreshResult {
  state: "ok" | "degraded" | "logged_out" | "missing";
  message: string;
  nextAt: number | null;
}

/**
 * 手动刷新一个平台：不等到期，立刻用已保存的凭据续期一次。
 *
 * 令牌本来就有 alarm 自动刷新；这个入口只是让用户能立刻确认「令牌还有没有效、
 * 续期还走不走得通」，失败原因也直接回显。失败不会往外抛：面板要把原因显示
 * 出来，而不是 500。
 */
export function refreshPlatformNow(
  store: AgentStore,
  platform: Platform,
  now = Math.floor(Date.now() / 1000),
): Promise<ManualRefreshResult> {
  return serializedRefresh(() => refreshOneNow(store, platform, now));
}

async function refreshOneNow(
  store: AgentStore,
  platform: Platform,
  now: number,
): Promise<ManualRefreshResult> {
  const row = store.platform(platform);
  if (!row || row.status === "logged_out") {
    return {
      state: "missing",
      message: "尚未登录，无法刷新令牌",
      nextAt: nextRefreshAt(store, now),
    };
  }
  const outcome = await refreshOne(store, platform, row, now, true);
  const nextAt = nextRefreshAt(store, now);
  if (outcome.state === "logged_out") {
    return {
      state: "logged_out",
      message: store.platform(platform)?.lastError || "登录已失效，请重新扫码",
      nextAt,
    };
  }
  if (outcome.state === "degraded") {
    return { state: "degraded", message: "刷新暂时失败，稍后会自动重试", nextAt };
  }
  if (outcome.renewal === "none") {
    return {
      state: "ok",
      message: "当前令牌仍有效，但凭据里没有续期材料，到期后需要重新扫码",
      nextAt,
    };
  }
  if (outcome.renewal === "invalid") {
    return {
      state: "ok",
      message: "续期材料已失效，当前令牌到期后需要重新扫码",
      nextAt,
    };
  }
  if (outcome.renewal === "rejected") {
    return { state: "ok", message: "续期被上游拒绝，当前令牌仍有效，稍后会自动重试", nextAt };
  }
  return { state: "ok", message: "令牌已刷新", nextAt };
}

async function refreshOne(
  store: AgentStore,
  platform: Platform,
  row: StoredPlatform,
  now: number,
  force = false,
): Promise<RefreshOutcome> {
  let credentials: { credential: string; accountId: string } | null;
  try {
    credentials = await store.credentials(platform);
  } catch (error) {
    // 解密失败通常意味着 master key 变了或数据损坏；只能重新扫码。
    store.invalidatePlatform(platform, now, `凭据无法解密，请重新登录（${redact(error)}）`);
    return { state: "logged_out" };
  }
  if (!credentials || credentials.credential === "") {
    store.invalidatePlatform(platform, now, "登录已失效，请重新扫码");
    return { state: "logged_out" };
  }

  let refreshed: (PlatformCredentials & { renewal?: QQRenewal }) | null;
  try {
    // 旧 QQ 凭据可能把昵称存成了 musicid（微信账号尤其常见），且头像也缺；
    // 探活时顺手补一次，不必等用户重新扫码。
    const needProfile = row.nickname === "" || row.nickname === row.accountId;
    refreshed =
      platform === "qq"
        ? await refreshQQ(credentials.credential, needProfile, force)
        : await refreshNetease(credentials.credential);
  } catch (error) {
    if (error instanceof QQSessionInvalidError) {
      // 上游明确拒绝：续期材料已经作废，保留凭据只会让面板一直显示在线。
      store.invalidatePlatform(platform, now, `登录已失效，请重新扫码（${error.reason}）`);
      return { state: "logged_out" };
    }
    store.markPlatform(platform, now, {
      status: "degraded",
      lastError: `刷新暂时失败，稍后重试：${redact(error)}`,
    });
    return { state: "degraded" };
  }

  if (!refreshed) {
    store.invalidatePlatform(platform, now, "登录已失效，请重新扫码");
    return { state: "logged_out" };
  }

  const merged: PlatformCredentials = {
    accountId: refreshed.accountId || row.accountId,
    nickname: refreshed.nickname || row.nickname,
    avatarUrl: refreshed.avatarUrl || row.avatarUrl,
    credential: refreshed.credential,
    expiresAt:
      refreshed.expiresAt > now ? refreshed.expiresAt : now + MAX_INTERVAL_SECONDS,
  };
  await store.saveCredentials(platform, merged, now);
  // 续期材料已经用不上了：key 还在有效期内，但到期后没人能把它换新。提前写在
  // 面板上，不要等 72 小时后探活回 1000 才发现。`ready` 只是这一轮没到轮换
  // 时间，续期链路是通的，不能提示。
  if (refreshed.renewal === "none" || refreshed.renewal === "invalid") {
    store.markPlatform(platform, now, {
      lastError:
        refreshed.renewal === "none"
          ? "凭据没有续期材料，无法自动续期；到期后需要重新扫码"
          : "续期材料已失效；到期后需要重新扫码",
    });
  }
  return { state: "ok", renewal: refreshed.renewal };
}

/** 登录成功后的统一入口：落库并返回下一次刷新时间。 */
export function storeLogin(
  store: AgentStore,
  platform: Platform,
  credentials: PlatformCredentials,
  now = Math.floor(Date.now() / 1000),
): Promise<number | null> {
  return serializedRefresh(async () => {
    await store.saveCredentials(platform, credentials, now);
    store.clearQR(platform);
    return nextRefreshAt(store, now);
  });
}

/** 退出平台登录；与在途刷新/扫码登录串行，避免旧刷新结果把凭据写回。 */
export function logoutPlatform(
  store: AgentStore,
  platform: Platform,
  now = Math.floor(Date.now() / 1000),
): Promise<number | null> {
  return serializedRefresh(async () => {
    store.clearPlatform(platform);
    store.clearQR(platform);
    return nextRefreshAt(store, now);
  });
}

/** 用已保存凭据构造平台客户端；未登录返回 null。 */
export async function platformCredential(store: AgentStore, platform: Platform): Promise<string | null> {
  const row = store.platform(platform);
  if (!row || row.status === "logged_out") {
    return null;
  }
  try {
    const credentials = await store.credentials(platform);
    return credentials?.credential || null;
  } catch {
    return null;
  }
}

/** 管理页展示用的平台状态（不含凭据）。 */
export function platformView(store: AgentStore, platform: Platform) {
  const row = store.platform(platform);
  if (!row) {
    return {
      platform,
      loggedIn: false,
      status: "logged_out",
      accountId: "",
      nickname: "",
      avatarUrl: "",
      expiresAt: 0,
      lastRefreshAt: 0,
      nextRefreshAt: 0,
      lastError: "",
    };
  }
  return {
    platform,
    loggedIn: row.status !== "logged_out",
    status: row.status,
    accountId: row.accountId,
    nickname: row.nickname,
    avatarUrl: row.avatarUrl,
    expiresAt: row.expiresAt,
    lastRefreshAt: row.lastRefreshAt,
    nextRefreshAt: platformNextRefreshAt(store, platform) ?? 0,
    lastError: row.lastError,
  };
}
