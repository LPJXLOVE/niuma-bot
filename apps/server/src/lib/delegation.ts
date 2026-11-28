import { randomUUID } from 'node:crypto';
/**
 * 委派结果回流。
 * 一次运行里派出多个任务时，先完成的结果暂存，等全部完成后合并成一条消息送回，
 * 委派方只被唤起一次，能一起汇总。暂存超过 30 分钟（比如某个任务卡住）就先把已完成的送回。
 */
import { and, desc, eq, gte, inArray, isNull } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { newId } from './id.js';
import { publish } from './events.js';
import { redis } from './redis.js';
import { USER_FORM_TOOL } from './user-form-fields.js';
import { markTainted, taintedBy } from './auto-review.js';
import { deliveryQueue, startRun, type Delivery } from '../queue/index.js';

const ACTIVE = ['queued', 'running', 'waiting_approval'] as const;
const HOLD_MS = 30 * 60_000;
const heldKey = (parentRunId: string) => `deleg:held:${parentRunId}`;
export const RESULT_SEPARATOR = '\n<!-- next -->\n';

export function resultText(d: Delivery) {
  const tag = d.status === 'succeeded' ? (d.resumed ? '（已恢复完成）' : '') : d.status === 'cancelled' ? '（已停止）' : '（失败）';
  const task = d.taskTitle ? `<!-- task-title: ${d.taskTitle} -->\n` : '';
  const childRun = d.childRunId ? `:${d.childRunId}` : '';
  return `【委派结果：${d.fromBotName}】${tag}\n${task}${d.result || '（没有文字结果）'}\n\n<!-- child:${d.fromBotId}:${d.childConversationId}${childRun} -->`;
}

export { buildDelegationFailureSummary } from './bot-health.js';

export function combinedText(list: Delivery[], complete = true, remaining?: number) {
  if (list.length === 1 && complete) return resultText(list[0]);
  const ok = list.filter((d) => d.status === 'succeeded').length;
  return `【委派结果汇总】${complete ? `${list.length} 个任务都已结束` : `先回传已结束的 ${list.length} 个任务`}（${ok} 个完成）${remaining ? `，还有 ${remaining} 个结果待回传` : ''}${RESULT_SEPARATOR}${list.map(resultText).join(RESULT_SEPARATOR)}`;
}

async function readHeld(parentRunId: string): Promise<Delivery[]> {
  const all = await redis.hgetall(heldKey(parentRunId));
  return Object.values(all).map((x) => JSON.parse(x) as Delivery).sort((a, b) => a.fromBotName.localeCompare(b.fromBotName));
}

async function putBack(parentRunId: string, list: Delivery[]) {
  if (!list.length) return;
  await redis.hset(heldKey(parentRunId), Object.fromEntries(list.map((d) => [d.childRunId ?? d.childConversationId, JSON.stringify(d)])));
  await redis.expire(heldKey(parentRunId), 86_400);
}

async function send(d: Delivery, text: string, opts: { key?: string; relay?: typeof schema.runs.$inferSelect; childRunIds?: (string | undefined)[] } = {}) {
  try {
    const relay = opts.relay;
    const started = await startRun({
      botId: d.parentBotId, conversationId: d.parentConversationId, text, trigger: 'callback', deliveryKey: opts.key,
      parent: relay?.parentRunId && relay.parentConversationId && relay.parentBotId
        ? { runId: relay.parentRunId, conversationId: relay.parentConversationId, botId: relay.parentBotId, depth: relay.delegationDepth - 1 }
        : undefined,
    });
    // 跨 Bot 污点传播：子任务若读过外部内容，回传给父 Bot 的 callback 运行必须继承污点
    const cids = (opts.childRunIds ?? [d.childRunId]).filter((x): x is string => !!x);
    if (cids.length) {
      const taints = await Promise.all(cids.map((id) => taintedBy(id).catch(() => null)));
      const hit = taints.find(Boolean);
      if (hit) await markTainted(started.runId, `队友回传（${hit}）`, d.parentBotId).catch(() => {});
    }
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
    ? pending.toolName === USER_FORM_TOOL
      ? '等待用户补充信息，需要在子对话里填写表单'
      : `卡在等用户批准（${pending.toolName}），需要用户去它的对话里处理`
    : child.status === 'queued' ? '还在排队，没开始' : '还在做';
  const minutes = Math.max(1, Math.round((Date.now() - child.createdAt.getTime()) / 60_000));
  await send(d, `【委派进度：${d.fromBotName}】已经 ${minutes} 分钟还没做完（超过了你设的 ${d.waitMinutes ?? 30} 分钟），${state}。任务 ID：${child.id}。做完后结果会照常送回；不需要了可以用 stop_delegation 停掉。\n\n<!-- child:${d.fromBotId}:${d.childConversationId} -->`);
}

/**
 * 转交成功：对方做完的结果直接作为回复放进原对话（署名是接手的 Bot），不唤醒原来的 Bot。
 * 原来的 Bot 这一轮还没结束时先等（和普通委派结果一样，409 之后会重试）。
 */
async function postTransferred(d: Delivery) {
  const [parent] = await db.select({ id: schema.runs.id, status: schema.runs.status }).from(schema.runs)
    .where(eq(schema.runs.id, d.parentRunId ?? ''));
  if (parent && (ACTIVE as readonly string[]).includes(parent.status)) {
    throw Object.assign(new Error('委派方还在执行这一轮'), { statusCode: 409 });
  }
  const [conv] = await db.select({ id: schema.conversations.id }).from(schema.conversations).where(eq(schema.conversations.id, d.parentConversationId));
  if (!conv) return; // 原对话已经删掉了：结果没地方送
  const key = `deleg:transferred:${d.childRunId ?? d.childConversationId}`;
  if (!(await redis.set(key, '1', 'EX', 86_400, 'NX'))) return; // 已经放过了（重试）
  const { nextSeq } = await import('../queue/index.js');
  const text = `（这件事已转交给「${d.fromBotName}」，下面是 ta 的结果）\n\n${d.result || '（没有文字结果）'}`;
  await db.insert(schema.messages).values({
    id: newId('msg'), conversationId: d.parentConversationId, role: 'assistant', authorBotId: d.fromBotId,
    content: { role: 'assistant', content: text, transferredRunId: d.childRunId } as any, seq: await nextSeq(d.parentConversationId),
  });
  await db.update(schema.conversations).set({ updatedAt: new Date() }).where(eq(schema.conversations.id, d.parentConversationId));
  await publish(d.parentConversationId, { type: 'conversation-updated', conversationId: d.parentConversationId });
  const { notify } = await import('./notify.js');
  await notify({ botId: d.parentBotId, conversationId: d.parentConversationId, kind: 'done', title: `「${d.fromBotName}」接手的任务完成`, body: (d.result || '').slice(0, 200) }).catch(() => {});
  if (d.resumed) await redis.set(returnedKey(d.childConversationId), d.childRunId ?? '1', 'EX', 30 * 86_400).catch(() => {});
}

export async function handleDelivery(d: Delivery) {
  if (d.deadline) return reportProgress(d);
  // 转交成功：结果直接放进原对话。失败 / 停止的照常交回给原来的 Bot，由它告诉用户怎么办
  if (d.transfer && d.status === 'succeeded') return postTransferred(d);
  // 续跑/补交的结果直接送回原父对话，不受此前失败批次的兄弟汇总状态影响
  if (d.resumed) {
    await send(d, resultText(d), { key: `resumed:${d.childRunId ?? d.childConversationId}`, childRunIds: [d.childRunId] });
    await redis.set(returnedKey(d.childConversationId), d.childRunId ?? '1', 'EX', 30 * 86_400).catch(() => {});
    return;
  }
  // 审阅结果等现成文字、旧格式的任务：直接送回
  if (d.text || !d.parentRunId) return send(d, d.text ?? resultText(d));
  const parentRunId = d.parentRunId;
  const lock = `deleg:delivery-lock:${parentRunId}`;
  const token = randomUUID();
  if (!await redis.set(lock, token, 'PX', 60_000, 'NX')) throw new Error('委派结果正在汇总');
  try {
    const sentKey = `deleg:sent:${parentRunId}`;
    const sent = new Set(await redis.smembers(sentKey));
    const id = (item: Delivery) => item.childRunId ?? item.childConversationId;
    if (!d.flush && !sent.has(id(d))) await putBack(parentRunId, [d]);
    const list = (await readHeld(parentRunId)).filter((item) => !sent.has(id(item)));
    if (!list.length) return;
    const siblings = await db.select({ id: schema.runs.id }).from(schema.runs).where(and(
      eq(schema.runs.parentRunId, parentRunId), eq(schema.runs.trigger, 'delegate'), isNull(schema.runs.fanoutId),
    ));
    const present = new Set([...sent, ...list.map(id)]);
    const remaining = siblings.filter((sibling) => !present.has(sibling.id)).length;
    const complete = remaining === 0;
    if (!complete && !d.flush) {
      await deliveryQueue.add('deliver', { ...d, flush: true }, { jobId: `delegate-flush-${parentRunId}`, delay: HOLD_MS, attempts: 40, backoff: { type: 'fixed', delay: 15_000 }, removeOnComplete: true, removeOnFail: 100 });
      return;
    }
    const [parent] = await db.select().from(schema.runs).where(eq(schema.runs.id, parentRunId));
    if (parent && (ACTIVE as readonly string[]).includes(parent.status)) {
      throw Object.assign(new Error('委派方还在执行这一轮'), { statusCode: 409 });
    }
    const relay = complete && parent?.status === 'succeeded' && !parent.fanoutId ? parent : undefined;
    const ids = list.map(id).sort();
    await send(list[0], combinedText(list, complete, remaining), { key: JSON.stringify([parentRunId, ids]), relay, childRunIds: list.map((x) => x.childRunId) });
    await redis.multi().sadd(sentKey, ...ids).expire(sentKey, 86_400).hdel(heldKey(parentRunId), ...ids).exec();
  } finally {
    await redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end", 1, lock, token);
  }
}

/** 委派方这一轮刚结束：之前因为「对话正忙」在等重试的结果，马上送进来，不用干等 15 秒 */
export async function promoteDeliveries(conversationId: string) {
  const jobs = await deliveryQueue.getDelayed(0, 500);
  // 只提前「已经到期、因为对话正忙在等重试」的（尝试过至少一次）；还没到时间的（截止时间报告、兜底合并）按时触发
  await Promise.all(jobs.filter((j) => j.data.parentConversationId === conversationId && j.attemptsMade > 0).map((j) => j.promote().catch(() => {})));
}

const returnedKey = (conversationId: string) => `deleg:returned:${conversationId}`;

export interface DelegationReturnInfo {
  parentBotId: string;
  parentBotName: string;
  parentConversationId: string;
  parentKind: string;
  parentRunId: string | null;
  depth: number;
  transfer: boolean;
  /** pending_resume：上次委派中断尚未恢复；ready_to_send：子对话已有成功产出待补传 */
  state: 'pending_resume' | 'ready_to_send';
  latestSucceededRunId: string | null;
}

/**
 * 检查一个委派子对话是否处于「上次中断、尚未成功回传给原委派方」的状态。
 * 若原委派已成功、正在运行、已补传或父对话已删除，返回 null。
 */
export async function pendingDelegationReturn(conversationId: string): Promise<DelegationReturnInfo | null> {
  const [orig] = await db
    .select()
    .from(schema.runs)
    .where(and(eq(schema.runs.conversationId, conversationId), eq(schema.runs.trigger, 'delegate'), isNull(schema.runs.fanoutId)))
    .orderBy(desc(schema.runs.createdAt))
    .limit(1);
  if (!orig || !orig.parentConversationId || !orig.parentBotId) return null;
  if (orig.status === 'succeeded' || (ACTIVE as readonly string[]).includes(orig.status)) return null;
  if (await redis.get(returnedKey(conversationId)).catch(() => null)) return null;

  const since = await db
    .select({
      id: schema.runs.id,
      status: schema.runs.status,
      parentConversationId: schema.runs.parentConversationId,
    })
    .from(schema.runs)
    .where(and(eq(schema.runs.conversationId, conversationId), gte(schema.runs.createdAt, orig.createdAt)))
    .orderBy(desc(schema.runs.createdAt));

  // 之后已经有带 parentConversationId 的成功运行（已自动回传过）
  if (since.some((r) => r.status === 'succeeded' && r.parentConversationId === orig.parentConversationId)) return null;

  const [parentConv] = await db
    .select({ id: schema.conversations.id, kind: schema.conversations.kind })
    .from(schema.conversations)
    .where(eq(schema.conversations.id, orig.parentConversationId));
  if (!parentConv) return null;

  const [parentBot] = await db
    .select({ id: schema.bots.id, name: schema.bots.name })
    .from(schema.bots)
    .where(eq(schema.bots.id, orig.parentBotId));
  if (!parentBot) return null;

  const latestSucceeded = since.find((r) => r.status === 'succeeded');
  return {
    parentBotId: orig.parentBotId,
    parentBotName: parentBot.name,
    parentConversationId: orig.parentConversationId,
    parentKind: parentConv.kind,
    parentRunId: orig.parentRunId ?? null,
    depth: Math.max(0, orig.delegationDepth - 1),
    transfer: !!orig.transfer,
    state: latestSucceeded ? 'ready_to_send' : 'pending_resume',
    latestSucceededRunId: latestSucceeded?.id ?? null,
  };
}

export async function markDelegationReturned(conversationId: string, runId: string) {
  await redis.set(returnedKey(conversationId), runId, 'EX', 30 * 86_400).catch(() => {});
}
