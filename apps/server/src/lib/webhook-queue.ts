/**
 * Webhook 的排队重试。
 *
 * Webhook 每次都进这个定时任务自己的那个对话；上一次运行还没结束时对话是忙的，startRun 会抛 409。
 * 以前直接把 409 回给发送方，但 GitHub 这类发送方不会重试，那个事件就丢了。
 * 现在对话忙时先收下，放进队列，隔一会儿再试，直到对话空闲：事件一个接一个处理，也不会同时涌进来。
 *
 * - 存在 BullMQ（Redis）里，worker 重启不丢
 * - 对话忙（409）、每小时次数已满、临时故障都等一等再试；别的错误（任务被改坏了、团队每月额度用完……）等也没用，不重试
 * - 等了一个多小时（默认 240 次 × 15 秒）还是不行就放弃，并提醒用户，不静默丢
 * - 每个定时任务最多排 100 个，免得发送方狂发把队列撑爆；超过时仍按原来的方式把错误回给发送方
 */
import type { Job } from 'bullmq';
import { eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { routineQueue } from '../queue/index.js';
import { redis } from './redis.js';
import { alertRoutine } from './routine-alerts.js';
import { isRetryableTrigger } from './trigger-errors.js';
import { fireRoutine, releaseDelivery } from './routines.js';

export const WEBHOOK_RETRY_MS = Number(process.env.WEBHOOK_RETRY_MS ?? 15_000);
export const WEBHOOK_RETRY_ATTEMPTS = Number(process.env.WEBHOOK_RETRY_ATTEMPTS ?? 240);
export const MAX_QUEUED_PER_ROUTINE = 100;
const counterKey = (routineId: string) => `webhook-queue:${routineId}`;

export interface WebhookJob { routineId: string; extra?: string; dedupKey?: string }

async function decrClamped(key: string) {
  try {
    const n = await redis.decr(key);
    if (n < 0) await redis.set(key, '0', 'EX', 2 * 3600);
  } catch {}
}

/** 排进队列。队列满了返回 false（调用方照旧把错误回给发送方） */
export async function enqueueWebhook(routineId: string, extra: string | undefined, dedupKey?: string): Promise<boolean> {
  const n = await redis.incr(counterKey(routineId));
  await redis.expire(counterKey(routineId), 2 * 3600);
  if (n > MAX_QUEUED_PER_ROUTINE) {
    await decrClamped(counterKey(routineId));
    return false;
  }
  await routineQueue.add('webhook', { routineId, extra, ...(dedupKey ? { dedupKey } : {}) } satisfies WebhookJob as any, {
    attempts: WEBHOOK_RETRY_ATTEMPTS,
    backoff: { type: 'fixed', delay: WEBHOOK_RETRY_MS },
    removeOnComplete: true,
    removeOnFail: 100,
  });
  return true;
}

/** worker 处理一个排队的 Webhook。抛错 = 让 BullMQ 稍后再试 */
export async function processWebhookJob(job: Job<WebhookJob>) {
  const { routineId, extra, dedupKey } = job.data;
  const finish = () => decrClamped(counterKey(routineId));
  const [r] = await db.select().from(schema.routines).where(eq(schema.routines.id, routineId));
  if (!r || !r.enabled || r.triggerType !== 'webhook') {
    if (dedupKey) await releaseDelivery({ key: dedupKey }).catch(() => {});
    return finish(); // 任务已删除、暂停，或不再是 Webhook 触发：不再处理
  }
  try {
    await fireRoutine(r, { source: 'webhook', extra });
  } catch (e: any) {
    const retryable = e?.statusCode === 409 || isRetryableTrigger(e); // 对话忙、每小时次数已满、临时故障都等一等；团队每月额度用完这类等也没用的不等
    const lastAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
    if (retryable && !lastAttempt) throw e;
    await finish();
    // 排队最终放弃时释放去重键，让发送方后续手动重试同一 Idempotency-Key 时不会被误判为 duplicate 吞掉
    if (dedupKey) await releaseDelivery({ key: dedupKey }).catch(() => {});
    await alertRoutine(r, 'webhook-drop', `Webhook 收到的一个事件没能运行${retryable ? '（排队等了很久，对话一直在忙或次数一直已满）' : ''}：${e?.message ?? e}`);
    return;
  }
  await finish();
}
