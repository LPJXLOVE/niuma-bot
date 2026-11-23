/**
 * 定时任务「该跑却没跑」的提醒。
 *
 * 触发失败（每小时次数已满、Bot 被删、令牌失效……）以前只有一行 console.warn，用户不知道这次没执行。
 * 这里发一条「失败」类通知（不受 Bot 静音影响），但要克制：
 * - 同一个任务、同一类原因，每小时最多提醒一次
 * - 轮询类触发（GitHub、条件触发）每分钟都会检查，偶尔一次网络错误不值得打扰：连续失败 5 次才提醒
 */
import { notify } from './notify.js';
import { redis } from './redis.js';

export const ALERT_EVERY_SECONDS = 3600;
export const POLL_FAIL_THRESHOLD = 5;

interface RoutineRef { id: string; botId: string; name: string }

/** 给用户发一条「失败」类通知。同一个 Bot、同一类原因（key）一小时内只提醒一次；返回这次有没有真的发出 */
export async function alertBot(botId: string, key: string, title: string, body: string): Promise<boolean> {
  const first = await redis.set(`routine-alert:${key}`, '1', 'EX', ALERT_EVERY_SECONDS, 'NX').catch(() => null);
  if (!first) return false;
  await notify({ botId, kind: 'failed', title, body: body.slice(0, 300) }).catch((e) => console.error('[routine-alert]', e?.message ?? e));
  return true;
}

/** 提醒用户这个任务没执行。同一个任务、同一类原因（reasonKey）一小时内只提醒一次 */
export const alertRoutine = (r: RoutineRef, reasonKey: string, reason: string) =>
  alertBot(r.botId, `${r.id}:${reasonKey}`, `定时任务「${r.name}」没有执行`, reason);

const failsKey = (id: string, source: string) => `routine-fails:${id}:${source}`;

/** 轮询失败了一次：连续失败达到阈值才提醒（之后每小时最多一次） */
export async function pollFailed(r: RoutineRef, source: string, message: string): Promise<void> {
  const n = await redis.incr(failsKey(r.id, source)).catch(() => 0);
  await redis.expire(failsKey(r.id, source), 86400).catch(() => {});
  if (n >= POLL_FAIL_THRESHOLD) await alertRoutine(r, `${source}-poll`, `已经连续 ${n} 次检查失败：${message}`);
}

/** 轮询成功了：连续失败的计数清零 */
export const pollOk = (r: RoutineRef, source: string) => redis.del(failsKey(r.id, source)).catch(() => {});
