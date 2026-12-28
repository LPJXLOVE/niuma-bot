import { and, eq, inArray, like, or } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { browserCall } from '../agent/tools/browser-backend.js';
import { notify } from './notify.js';
import {
  DEFAULT_BROWSER_PROFILE_ID,
  getBrowserProfileForKeepalive,
  saveBrowserProfileKeepaliveState,
  type BrowserKeepaliveConfig,
  type BrowserKeepaliveState,
  type StoredBrowserProfile,
} from './browser-profiles.js';
import { detectKeepaliveExpired, KEEPALIVE_SETTLE_HINTS } from './browser-keepalive-rules.js';

export { detectKeepaliveExpired };

const ALERT_COOLDOWN_MS = 24 * 60 * 60 * 1000;

export const keepaliveSchedulerId = (teamId: string, profileId: string) =>
  `keepalive:${teamId}:${profileId || DEFAULT_BROWSER_PROFILE_ID}`;

/** 将浏览器身份的保活配置同步到 BullMQ 定时调度器（复用 routines 队列，0 大模型调用） */
export async function syncKeepaliveSchedule(
  teamId: string,
  profileId: string,
  cfg?: BrowserKeepaliveConfig | null,
): Promise<void> {
  const { routineQueue } = await import('../queue/index.js');
  const id = keepaliveSchedulerId(teamId, profileId);
  if (cfg?.enabled && cfg.urls.length > 0 && cfg.cron.trim()) {
    await routineQueue.upsertJobScheduler(
      id,
      { pattern: cfg.cron.trim(), tz: cfg.timezone || 'Asia/Shanghai' },
      {
        name: 'browser-keepalive',
        data: { teamId, profileId } as any,
        opts: { removeOnComplete: 50, removeOnFail: 50 },
      },
    );
  } else {
    await routineQueue.removeJobScheduler(id).catch(() => {});
  }
}

export async function removeKeepaliveSchedule(teamId: string, profileId: string): Promise<void> {
  const { routineQueue } = await import('../queue/index.js');
  await routineQueue.removeJobScheduler(keepaliveSchedulerId(teamId, profileId)).catch(() => {});
}

/** Worker 启动时自动补齐所有已启用保活的 BullMQ 调度器（防止 Redis 重建后丢失调度） */
export async function syncAllBrowserKeepalives(): Promise<number> {
  const rows = await db
    .select({ key: schema.settings.key, value: schema.settings.value })
    .from(schema.settings)
    .where(or(like(schema.settings.key, 'browser-profiles:%'), like(schema.settings.key, 'browser-profile-default:%')));

  let synced = 0;
  for (const row of rows) {
    if (row.key.startsWith('browser-profile-default:')) {
      const teamId = row.key.slice('browser-profile-default:'.length);
      const meta = row.value as { keepalive?: BrowserKeepaliveConfig | null } | null;
      if (meta?.keepalive?.enabled && meta.keepalive.urls?.length) {
        await syncKeepaliveSchedule(teamId, DEFAULT_BROWSER_PROFILE_ID, meta.keepalive);
        synced++;
      }
    } else if (row.key.startsWith('browser-profiles:')) {
      const teamId = row.key.slice('browser-profiles:'.length);
      const list = Array.isArray(row.value) ? (row.value as StoredBrowserProfile[]) : [];
      for (const p of list) {
        if (p?.id && p.keepalive?.enabled && p.keepalive.urls?.length) {
          await syncKeepaliveSchedule(teamId, p.id, p.keepalive);
          synced++;
        }
      }
    }
  }
  return synced;
}

export interface KeepaliveRunResult {
  ok: boolean;
  status: BrowserKeepaliveState['status'];
  checkedAt: string;
  finalUrl?: string;
  reason?: string;
  alerted?: boolean;
}

/**
 * 执行一次无大模型浏览器保活：
 * - 定时触发时，如果绑定该身份的任意 Bot 正在运行，直接跳过（Bot 正在用浏览器本身就在保活，避免干扰）
 * - 使用独立 owner (`keepalive:<profileId>`) 打开目标 URL，结束后 `close_owner` 关闭保活标签页
 * - 正常时静默更新状态；首次掉线（或超过 24h 冷却期）发一条 `takeover` 系统通知（0 Token）
 */
export async function runBrowserKeepalive(
  teamId: string,
  profileId: string,
  opts?: { manual?: boolean; overrideConfig?: BrowserKeepaliveConfig },
): Promise<KeepaliveRunResult> {
  const checkedAt = new Date().toISOString();
  const profile = await getBrowserProfileForKeepalive(teamId, profileId);
  if (!profile) {
    return { ok: false, status: 'error', checkedAt, reason: '找不到该浏览器身份' };
  }

  const cfg = opts?.overrideConfig ?? profile.keepalive;
  if (!cfg || !cfg.urls.length) {
    return { ok: false, status: 'error', checkedAt, reason: '未配置保活网址' };
  }
  if (!opts?.manual && !cfg.enabled) {
    return { ok: true, status: 'skipped', checkedAt, reason: '保活未启用' };
  }

  // 并发保护：定时触发时如果绑定此身份的 Bot 正在运行，跳过本次保活，避免干扰任务
  if (!opts?.manual && profile.usedByBotIds.length > 0) {
    const [activeRun] = await db
      .select({ id: schema.runs.id })
      .from(schema.runs)
      .where(and(inArray(schema.runs.botId, profile.usedByBotIds), eq(schema.runs.status, 'running')))
      .limit(1);
    if (activeRun) {
      const state: BrowserKeepaliveState = {
        status: 'skipped',
        checkedAt,
        finalUrl: profile.keepaliveState?.finalUrl,
        reason: '关联 Bot 正在运行中，已跳过本次保活',
        alertedAt: profile.keepaliveState?.alertedAt,
      };
      await saveBrowserProfileKeepaliveState(teamId, profile.id, state);
      return { ok: true, status: 'skipped', checkedAt, reason: state.reason };
    }
  }

  const callBrowser = <T = any>(body: Record<string, unknown>, timeoutMs: number) =>
    browserCall<T>(teamId, { ...body, profile: profile.id }, timeoutMs);

  const owner = `keepalive:${profile.id}`;
  let finalUrl = cfg.urls[0];
  let expired = false;
  let reason: string | undefined;

  try {
    for (let i = 0; i < cfg.urls.length; i++) {
      const targetUrl = cfg.urls[i];
      const openRes = await callBrowser<{ url?: string; title?: string }>(
        { action: 'navigate', url: targetUrl, owner },
        45_000,
      );
      // 给 SPA / 微前端（如微信视频号 wujie）留出鉴权跳转与 Cookie 续期时间：命中任一已登录或登录页信号立即返回，最多等 6 秒
      await callBrowser({ action: 'wait', until: KEEPALIVE_SETTLE_HINTS, timeoutSec: 6, owner }, 15_000).catch(() => {});
      const snap = await callBrowser<{ url?: string; title?: string; interactiveElements?: string; elements?: string[]; text?: string }>(
        { action: 'snapshot', owner },
        25_000,
      ).catch(() => null);

      finalUrl = snap?.url || openRes?.url || targetUrl;
      const snapText = [
        typeof snap?.interactiveElements === 'string' ? snap.interactiveElements.slice(0, 1500) : '',
        ...(Array.isArray(snap?.elements) ? snap.elements.slice(0, 60) : []),
        typeof snap?.text === 'string' ? snap.text.slice(0, 1500) : '',
      ]
        .filter(Boolean)
        .join('\n');

      const verdict = detectKeepaliveExpired({
        finalUrl,
        title: snap?.title || openRes?.title || '',
        snapshotText: snapText,
        expectedUrlPrefix: cfg.expectedUrlPrefix,
      });

      if (verdict.expired) {
        expired = true;
        reason = verdict.reason;
        break;
      }
    }
  } catch (err: any) {
    const errMsg = (err?.message || String(err)).slice(0, 240);
    const state: BrowserKeepaliveState = {
      status: 'error',
      checkedAt,
      finalUrl,
      reason: errMsg,
      alertedAt: profile.keepaliveState?.alertedAt,
    };
    await saveBrowserProfileKeepaliveState(teamId, profile.id, state).catch(() => {});
    return { ok: false, status: 'error', checkedAt, finalUrl, reason: errMsg };
  } finally {
    await callBrowser({ action: 'close_owner', owner }, 15_000).catch(() => {});
  }

  if (!expired) {
    const state: BrowserKeepaliveState = {
      status: 'ok',
      checkedAt,
      finalUrl,
    };
    await saveBrowserProfileKeepaliveState(teamId, profile.id, state).catch(() => {});
    return { ok: true, status: 'ok', checkedAt, finalUrl };
  }

  // 已掉线：状态机去重（首次掉线或距上次告警超过 24h 才推送通知，且不唤醒大模型）
  const prev = profile.keepaliveState;
  const lastAlertMs = prev?.alertedAt ? Date.parse(prev.alertedAt) : NaN;
  const shouldAlert =
    !opts?.manual &&
    (prev?.status !== 'expired' || !Number.isFinite(lastAlertMs) || Date.now() - lastAlertMs >= ALERT_COOLDOWN_MS);

  let alerted = false;
  if (shouldAlert) {
    const notifyBotId = profile.usedByBotIds[0] ?? (await firstTeamBotId(teamId));
    if (notifyBotId) {
      await notify({
        botId: notifyBotId,
        kind: 'takeover',
        title: `浏览器身份「${profile.name}」登录已过期`,
        body: `定时保活检测到登录态已失效（${reason ?? '需重新登录'}）。请打开云电脑「${profile.name}」重新扫码登录，以免影响后续自动发布。`,
      }).catch((e) => console.error('[browser-keepalive] notify failed:', e));
      alerted = true;
    }
  }

  const state: BrowserKeepaliveState = {
    status: 'expired',
    checkedAt,
    finalUrl,
    reason,
    alertedAt: alerted ? checkedAt : prev?.alertedAt,
  };
  await saveBrowserProfileKeepaliveState(teamId, profile.id, state).catch(() => {});
  return { ok: false, status: 'expired', checkedAt, finalUrl, reason, alerted };
}

async function firstTeamBotId(teamId: string): Promise<string | null> {
  const [b] = await db
    .select({ id: schema.bots.id })
    .from(schema.bots)
    .where(eq(schema.bots.teamId, teamId))
    .limit(1);
  return b?.id ?? null;
}

/** Worker 定时触发入口 */
export async function runScheduledKeepalive(data: { teamId: string; profileId: string }) {
  if (!data?.teamId || !data?.profileId) return;
  const res = await runBrowserKeepalive(data.teamId, data.profileId, { manual: false });
  console.log(
    `[browser-keepalive] team=${data.teamId} profile=${data.profileId} status=${res.status}${res.reason ? ` (${res.reason})` : ''}`,
  );
}
