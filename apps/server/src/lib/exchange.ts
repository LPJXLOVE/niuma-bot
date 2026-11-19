/**
 * Bot 之间的问答（ask_bot）：做事中途问另一个 Bot，拿到回答再接着做。
 *
 * - 每对 Bot 之间的问答记在一个单独的对话里（kind=exchange，parentConversationId 是提问方的对话），
 *   同一个对话里再问同一个 Bot 会接着用，你可以点进去看完整的来往。
 * - 问的是派活给自己的上游时，带上上游和用户在原对话里最近的内容，让它按用户的原始要求回答。
 * - 回答的那一轮不能再问别人、不能派活；本机 Agent 回答时只读。
 * - 提问方等回答期间让出运行名额；被停掉时，回答的那一轮也停。
 */
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import type { RunContext } from '../agent/approval.js';
import { newId } from './id.js';
import { fullReply } from './notify.js';
import { markTainted, taintedBy } from './auto-review.js';
import { markWaiting } from './slots.js';

const ACTIVE = ['queued', 'running', 'waiting_approval'] as const;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const textOf = (c: any): string =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p: any) => p?.type === 'text').map((p: any) => p.text).join('\n') : '';

/** 上游和用户在原对话里最近说了什么（只取文字，去掉系统标记） */
async function recentContext(conversationId: string) {
  const rows = await db.select({ role: schema.messages.role, content: schema.messages.content }).from(schema.messages)
    .where(and(eq(schema.messages.conversationId, conversationId), inArray(schema.messages.role, ['user', 'assistant'])))
    .orderBy(desc(schema.messages.seq)).limit(14);
  return rows.reverse()
    .map((m) => [m.role === 'user' ? '用户' : '你', textOf((m.content as any)?.content).replace(/<!--[\s\S]*?-->/g, '').trim()] as const)
    .filter(([, t]) => t)
    .map(([who, t]) => `${who}：${t.length > 500 ? `${t.slice(0, 500)}…` : t}`)
    .join('\n\n');
}

export async function askBot(ctx: RunContext, target: { id: string; name: string }, question: string, waitMinutes: number) {
  if (ctx.trigger === 'exchange') return { error: '你正在回答别的 Bot 的问题，不能再去问别人；直接回答，不知道就说不知道' };
  // 同一个对话里问同一个 Bot：接着用之前的问答对话
  const [existing] = await db.select({ id: schema.conversations.id }).from(schema.conversations).where(and(
    eq(schema.conversations.kind, 'exchange'), eq(schema.conversations.botId, target.id), eq(schema.conversations.parentConversationId, ctx.conversationId),
  )).limit(1);
  let exchangeId = existing?.id;
  if (!exchangeId) {
    exchangeId = newId('conv');
    await db.insert(schema.conversations).values({ id: exchangeId, botId: target.id, kind: 'exchange', title: `${ctx.bot.name} ↔ ${target.name}`, parentConversationId: ctx.conversationId });
  }

  // 问的是派活给自己的上游：带上它和用户在原对话里最近的内容
  const [self] = await db.select({ parentBotId: schema.runs.parentBotId, parentConversationId: schema.runs.parentConversationId }).from(schema.runs).where(eq(schema.runs.id, ctx.runId));
  const upstream = self?.parentBotId === target.id && self.parentConversationId;
  const background = upstream ? await recentContext(self!.parentConversationId!) : '';
  const text = [
    `【来自 ${ctx.bot.name} 的问题】`,
    question.trim(),
    '',
    upstream
      ? `（${ctx.bot.name} 正在做你派给它的任务，做到一半需要你确认。按用户的原始要求直接回答；原对话里没有答案、需要用户决定的，就说清楚需要问用户什么。不要自己去做这个任务。）`
      : `（${ctx.bot.name} 是你的队友，做事时需要你的信息或判断。直接回答；不知道就说不知道。不要替它去做任务。）`,
    background ? `\n## 你和用户在原对话里最近的内容（供参考）\n${background}` : '',
  ].join('\n');

  const { startRun, cancelKey } = await import('../queue/index.js');
  let started: { runId: string };
  try {
    started = await startRun({ botId: target.id, conversationId: exchangeId, text, trigger: 'exchange' });
  } catch (e: any) {
    if (e?.statusCode === 409) return { error: `「${target.name}」正在回答别的问题，稍后再问` };
    throw e;
  }

  // 等回答：期间让出运行名额；提问方被停掉时，回答的那一轮也停
  await markWaiting(ctx.runId, true);
  // 测试里可以把「一分钟」调短
  const minute = Number(process.env.DELEGATION_MINUTE_MS) || 60_000;
  const deadline = Date.now() + waitMinutes * minute;
  try {
    while (Date.now() < deadline) {
      // 提问方被停掉了（模型 Bot 有中止信号；本机 Agent 通过 MCP 调用，看停止标记）
      const { redis } = await import('./redis.js');
      if (ctx.abortSignal?.aborted || (await redis.get(cancelKey(ctx.runId)))) {
        await redis.set(cancelKey(started.runId), '1', 'EX', 3600);
        return { error: '已停止' };
      }
      const [r] = await db.select({ status: schema.runs.status, error: schema.runs.error }).from(schema.runs).where(eq(schema.runs.id, started.runId));
      if (r && !(ACTIVE as readonly string[]).includes(r.status)) {
        if (r.status !== 'succeeded') return { error: `「${target.name}」没能回答（${r.error ?? r.status}）`, exchangeConversationId: exchangeId };
        const childTaint = await taintedBy(started.runId).catch(() => null);
        if (childTaint) await markTainted(ctx.runId, `向「${target.name}」提问（${childTaint}）`, ctx.bot.id).catch(() => {});
        const msgs = await db.select({ content: schema.messages.content }).from(schema.messages)
          .where(and(eq(schema.messages.runId, started.runId), eq(schema.messages.role, 'assistant'))).orderBy(asc(schema.messages.seq));
        return { from: target.name, answer: fullReply(msgs.map((m) => m.content)) || '（没有文字回答）', exchangeConversationId: exchangeId, botId: target.id };
      }
      await sleep(1000);
    }
    // 等太久：不再等（对方可能卡在等批准），提问方自己判断
    const { redis } = await import('./redis.js');
    await redis.set(cancelKey(started.runId), '1', 'EX', 3600);
    return { error: `「${target.name}」${waitMinutes} 分钟内没有回答，已经不等了。自己判断继续做，或在结果里说明需要确认的地方`, exchangeConversationId: exchangeId };
  } finally {
    await markWaiting(ctx.runId, false);
  }
}
