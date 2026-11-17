/**
 * 心跳：Bot 定期醒来，按「巡检清单」自己检查一遍。
 * 一切正常时只回一个 HEARTBEAT_OK——不通知、不留聊天记录，只在历史里记一笔；
 * 有事才发言（进「💓 心跳」对话并推送通知）。和定时任务的区别：定时任务是“到点做某件事”，
 * 心跳是“定期看看有没有什么需要我注意的”，没事就保持安静。
 */
import { and, eq, inArray, like } from 'drizzle-orm';
import type { z } from 'zod';
import { db, schema } from '../db/index.js';
import { heartbeatQueue, startRun } from '../queue/index.js';
import { DEFAULT_CHECKLIST, DEFAULTS, heartbeatPrompt, isAllClear, withinActiveHours, type BeatResult, type HeartbeatConfig, type HeartbeatState, heartbeatPatch } from './heartbeat-rules.js';
import { deleteSetting, getSetting, setSetting } from './settings.js';

export * from './heartbeat-rules.js';

const cfgKey = (botId: string) => `heartbeat:${botId}`;
const stateKey = (botId: string) => `heartbeat-state:${botId}`;

export async function getHeartbeat(botId: string): Promise<{ config: HeartbeatConfig; state: HeartbeatState }> {
  const [config, state] = await Promise.all([getSetting<Partial<HeartbeatConfig>>(cfgKey(botId)), getSetting<HeartbeatState>(stateKey(botId))]);
  return { config: { ...DEFAULTS, ...config }, state: { history: [], ...state } };
}

export async function setHeartbeat(botId: string, patch: z.infer<typeof heartbeatPatch>) {
  const { config } = await getHeartbeat(botId);
  const next = { ...config, ...patch };
  await setSetting(cfgKey(botId), next);
  await syncHeartbeat(botId, next);
  return next;
}

export async function clearHeartbeat(botId: string) {
  await heartbeatQueue.removeJobScheduler(`hb-${botId}`).catch(() => {});
  await Promise.all([deleteSetting(cfgKey(botId)), deleteSetting(stateKey(botId))]);
}

/** 把心跳同步到 BullMQ：开着就按间隔唤醒，关了就移除 */
export async function syncHeartbeat(botId: string, config: HeartbeatConfig) {
  if (config.enabled) {
    const key = `hb-${botId}`;
    const every = config.everyMinutes * 60_000;
    // 间隔没变就不动它（worker 重启时重新对齐，不能把下一次心跳往后推）
    if ((await heartbeatQueue.getJobScheduler(key).catch(() => null))?.every === every) return;
    // 第一次心跳在一个间隔之后，不是开启的那一刻
    await heartbeatQueue.upsertJobScheduler(key, { every, startDate: new Date(Date.now() + every) }, { name: 'heartbeat', data: { botId }, opts: { removeOnComplete: 50, removeOnFail: 50 } });
  } else {
    await heartbeatQueue.removeJobScheduler(`hb-${botId}`).catch(() => {});
  }
}

/** worker 启动时：按保存的配置重新对齐调度（改过间隔、删过 Bot 都能自愈） */
export async function resyncAllHeartbeats() {
  const rows = await db.select().from(schema.settings).where(like(schema.settings.key, 'heartbeat:%'));
  const live = new Set<string>();
  for (const row of rows) {
    const botId = row.key.slice('heartbeat:'.length);
    const [bot] = await db.select({ id: schema.bots.id }).from(schema.bots).where(eq(schema.bots.id, botId));
    if (!bot) { await clearHeartbeat(botId).catch(() => {}); continue; }
    const config = { ...DEFAULTS, ...(row.value as Partial<HeartbeatConfig>) };
    await syncHeartbeat(botId, config);
    if (config.enabled) live.add(`hb-${botId}`);
  }
  for (const s of await heartbeatQueue.getJobSchedulers(0, -1).catch(() => [])) if (s.key && !live.has(s.key)) await heartbeatQueue.removeJobScheduler(s.key).catch(() => {});
}

async function patchState(botId: string, f: (s: HeartbeatState) => HeartbeatState) {
  const { state } = await getHeartbeat(botId);
  await setSetting(stateKey(botId), f(state));
}
const record = (s: HeartbeatState, e: HeartbeatState['history'][number]): HeartbeatState => ({
  ...s, lastAt: e.at, lastResult: e.result, failStreak: e.result === 'failed' ? (s.failStreak ?? 0) + 1 : 0, history: [e, ...s.history].slice(0, 20),
});

/** 触发一次心跳。force：手动测试，不看活跃时段、不管开关 */
export async function fireHeartbeat(botId: string, opts: { force?: boolean } = {}): Promise<{ started: boolean; reason?: string; conversationId?: string; runId?: string }> {
  const { config, state } = await getHeartbeat(botId);
  // 跳过的不记历史（否则一晚上的“不在活跃时段”会把真正的结果挤掉）
  const skip = async (reason: string) => ({ started: false, reason });
  if (!opts.force && !config.enabled) return { started: false, reason: '心跳已关闭' };
  const [bot] = await db.select({ id: schema.bots.id }).from(schema.bots).where(eq(schema.bots.id, botId));
  if (!bot) return { started: false, reason: 'Bot 不存在' };
  if (!opts.force && !withinActiveHours(config)) return skip('不在活跃时段');
  // Bot 正在做别的事：这次先跳过，不排队堆积（也不打断用户的对话）
  const [busy] = await db.select({ id: schema.runs.id }).from(schema.runs).where(and(eq(schema.runs.botId, botId), inArray(schema.runs.status, ['queued', 'running', 'waiting_approval']))).limit(1);
  if (busy) return skip('Bot 正在忙');
  const text = heartbeatPrompt(config);
  try {
    const res = await startRun({ botId, conversationId: state.conversationId ?? null, text, trigger: 'heartbeat', title: '💓 心跳' }).catch(async (e) => {
      if (state.conversationId && e?.statusCode === 404) return startRun({ botId, conversationId: null, text, trigger: 'heartbeat', title: '💓 心跳' });
      throw e;
    });
    if (res.conversationId !== state.conversationId) await patchState(botId, (s) => ({ ...s, conversationId: res.conversationId }));
    return { started: true, ...res };
  } catch (e: any) {
    return skip(e?.message ?? '启动失败');
  }
}

/** 心跳这次运行结束了：一切正常就悄悄抹掉这一轮的消息；有事就保留并通知。返回是否静默 */
export async function finishHeartbeat(run: typeof schema.runs.$inferSelect, status: 'succeeded' | 'failed' | 'cancelled', reply: string, error?: string | null): Promise<{ quiet: boolean; alert: boolean }> {
  const at = new Date().toISOString();
  if (status === 'cancelled') return { quiet: true, alert: false };
  if (status === 'failed') {
    const { state } = await getHeartbeat(run.botId);
    await patchState(run.botId, (s) => record(s, { at, result: 'failed', note: (error ?? '').slice(0, 200), conversationId: run.conversationId }));
    // 连续失败只通知第一次，免得每个心跳都打扰
    return { quiet: (state.failStreak ?? 0) > 0, alert: false };
  }
  if (isAllClear(reply)) {
    await db.delete(schema.messages).where(eq(schema.messages.runId, run.id));
    await patchState(run.botId, (s) => record(s, { at, result: 'ok' }));
    return { quiet: true, alert: false };
  }
  await patchState(run.botId, (s) => record(s, { at, result: 'alert', note: reply.replace(/\s+/g, ' ').slice(0, 120), conversationId: run.conversationId }));
  return { quiet: false, alert: true };
}
