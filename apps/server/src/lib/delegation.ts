/**
 * 委派结果回流。
 * 一次运行里派出多个任务时，先完成的结果暂存，等全部完成后合并成一条消息送回，
 * 委派方只被唤起一次，能一起汇总。暂存超过 30 分钟（比如某个任务卡住）就先把已完成的送回。
 */
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { redis } from './redis.js';
import { deliveryQueue, startRun, type Delivery } from '../queue/index.js';

const ACTIVE = ['queued', 'running', 'waiting_approval'] as const;
const HOLD_MS = 30 * 60_000;
const heldKey = (parentRunId: string) => `deleg:held:${parentRunId}`;
export const RESULT_SEPARATOR = '\n<!-- next -->\n';

export function resultText(d: Delivery) {
  const tag = d.status === 'succeeded' ? '' : d.status === 'cancelled' ? '（已停止）' : '（失败）';
  return `【委派结果：${d.fromBotName}】${tag}\n${d.result || '（没有文字结果）'}\n\n<!-- child:${d.fromBotId}:${d.childConversationId} -->`;
}

export function combinedText(list: Delivery[]) {
  if (list.length === 1) return resultText(list[0]);
  const ok = list.filter((d) => d.status === 'succeeded').length;
  return `【委派结果汇总】${list.length} 个任务都已结束（${ok} 个完成）${RESULT_SEPARATOR}${list.map(resultText).join(RESULT_SEPARATOR)}`;
}

async function takeHeld(parentRunId: string): Promise<Delivery[]> {
  const res = await redis.multi().hgetall(heldKey(parentRunId)).del(heldKey(parentRunId)).exec();
  const all = (res?.[0]?.[1] ?? {}) as Record<string, string>;
  return Object.values(all).map((x) => JSON.parse(x) as Delivery).sort((a, b) => a.fromBotName.localeCompare(b.fromBotName));
}

async function putBack(parentRunId: string, list: Delivery[]) {
  if (!list.length) return;
  await redis.hset(heldKey(parentRunId), Object.fromEntries(list.map((d) => [d.childRunId ?? d.childConversationId, JSON.stringify(d)])));
  await redis.expire(heldKey(parentRunId), 86_400);
}

async function send(d: Delivery, text: string) {
  try {
    await startRun({ botId: d.parentBotId, conversationId: d.parentConversationId, text, trigger: 'callback' });
  } catch (e: any) {
    // 原对话已经删掉了（或委派方 Bot 没了）：结果没地方送，丢弃，不再重试
    if (e?.statusCode === 404) return;
    throw e;
  }
}

/** 到时间了还没做完：报告进展（一次） */
async function reportProgress(d: Delivery) {
  const [child] = await db.select().from(schema.runs).where(eq(schema.runs.id, d.childRunId ?? ''));
  if (!child || !(ACTIVE as readonly string[]).includes(child.status)) return;
  const [pending] = await db.select({ toolName: schema.approvals.toolName }).from(schema.approvals)
    .where(and(eq(schema.approvals.runId, child.id), eq(schema.approvals.status, 'pending'))).limit(1);
  const state = pending
    ? `卡在等用户批准（${pending.toolName}），需要用户去它的对话里处理`
    : child.status === 'queued' ? '还在排队，没开始' : '还在做';
  const minutes = Math.max(1, Math.round((Date.now() - child.createdAt.getTime()) / 60_000));
  await send(d, `【委派进度：${d.fromBotName}】已经 ${minutes} 分钟还没做完（超过了你设的 ${d.waitMinutes ?? 30} 分钟），${state}。任务 ID：${child.id}。做完后结果会照常送回；不需要了可以用 stop_delegation 停掉。\n\n<!-- child:${d.fromBotId}:${d.childConversationId} -->`);
}

export async function handleDelivery(d: Delivery) {
  if (d.deadline) return reportProgress(d);
  // 审阅结果等现成文字、旧格式的任务：直接送回
  if (d.text || !d.parentRunId) return send(d, d.text ?? resultText(d));
  const parentRunId = d.parentRunId;
  if (!d.flush) {
    await putBack(parentRunId, [d]);
    const siblings = await db.select({ id: schema.runs.id }).from(schema.runs).where(and(
      eq(schema.runs.parentRunId, parentRunId), eq(schema.runs.trigger, 'delegate'), isNull(schema.runs.fanoutId), inArray(schema.runs.status, [...ACTIVE]),
    )).limit(1);
    if (siblings.length) {
      // 还有兄弟任务没完成：先暂存；兜底任务到时把已完成的送回
      await deliveryQueue.add('deliver', { ...d, flush: true }, { jobId: `delegate-flush-${parentRunId}`, delay: HOLD_MS, attempts: 40, backoff: { type: 'fixed', delay: 15_000 }, removeOnComplete: true, removeOnFail: 100 });
      return;
    }
  }
  const list = await takeHeld(parentRunId);
  if (!list.length) return;
  try {
    await send(list[0], combinedText(list));
  } catch (e) {
    // 委派方正忙：放回去，稍后重试
    await putBack(parentRunId, list);
    throw e;
  }
}

/** 委派方这一轮刚结束：之前因为「对话正忙」在等重试的结果，马上送进来，不用干等 15 秒 */
export async function promoteDeliveries(conversationId: string) {
  const jobs = await deliveryQueue.getDelayed(0, 500);
  // 只提前「已经到期、因为对话正忙在等重试」的（尝试过至少一次）；还没到时间的（截止时间报告、兜底合并）按时触发
  await Promise.all(jobs.filter((j) => j.data.parentConversationId === conversationId && j.attemptsMade > 0).map((j) => j.promote().catch(() => {})));
}
