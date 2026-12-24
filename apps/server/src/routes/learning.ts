/** 长期积累和主动性：回复反馈、复盘、学到了什么、主动建议 */
import { and, desc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { actorOf, auditReq } from '../lib/audit.js';
import { newId } from '../lib/id.js';
import { recordOutcome } from '../lib/outcomes.js';
import { acceptSuggestion, reflectConversation, scheduleReflection } from '../lib/reflect.js';
import { botOf, tenant } from '../lib/tenant.js';

async function conversationOf(teamId: string, id: string) {
  const [r] = await db
    .select({ c: schema.conversations, teamId: schema.bots.teamId })
    .from(schema.conversations)
    .innerJoin(schema.bots, eq(schema.bots.id, schema.conversations.botId))
    .where(and(eq(schema.conversations.id, id), eq(schema.bots.teamId, teamId)));
  if (!r) throw Object.assign(new Error('对话不存在'), { statusCode: 404 });
  return r.c;
}

export async function learningRoutes(app: FastifyInstance) {
  /** 给 Bot 的某条回复打分（👍/👎 + 一句话意见）；有意见或差评时马上复盘 */
  app.post<{ Params: { id: string } }>('/api/messages/:id/feedback', async (req, reply) => {
    const { teamId, userId } = tenant(req);
    if (!userId) return reply.code(400).send({ error: '请用账号登录' });
    const b = z.object({ rating: z.enum(['up', 'down']), note: z.string().max(1000).default('') }).parse(req.body);
    const [m] = await db.select().from(schema.messages).where(eq(schema.messages.id, req.params.id));
    if (!m || m.role !== 'assistant') return reply.code(404).send({ error: '消息不存在' });
    const conv = await conversationOf(teamId, m.conversationId);
    // 群聊里回复可能来自不同的 Bot：按产生这条消息的任务算
    const [run] = m.runId ? await db.select({ botId: schema.runs.botId }).from(schema.runs).where(eq(schema.runs.id, m.runId)) : [];
    const botId = run?.botId ?? conv.botId;
    const [f] = await db
      .insert(schema.feedback)
      .values({ id: newId('fb'), teamId, botId, conversationId: conv.id, messageId: m.id, userId, rating: b.rating, note: b.note.trim() })
      .onConflictDoUpdate({ target: [schema.feedback.messageId, schema.feedback.userId], set: { rating: b.rating, note: b.note.trim(), createdAt: new Date() } })
      .returning();
    // 用户的明确评价同时是这次运行的结果信号
    await recordOutcome(m.runId, b.rating === 'up' ? 'achieved' : 'failed', 'feedback');
    if (b.rating === 'down' || b.note.trim()) await scheduleReflection(botId, conv.id, 0);
    return f;
  });

  app.get<{ Params: { id: string } }>('/api/conversations/:id/feedback', async (req) => {
    const { teamId, userId } = tenant(req);
    await conversationOf(teamId, req.params.id);
    return db.select().from(schema.feedback).where(and(eq(schema.feedback.conversationId, req.params.id), eq(schema.feedback.userId, userId ?? '')));
  });

  /** 这个对话里学到的记忆（对话页底部显示，可以直接删掉不对的；群聊附带归属 Bot 名称） */
  app.get<{ Params: { id: string } }>('/api/conversations/:id/learned', async (req) => {
    const { teamId } = tenant(req);
    await conversationOf(teamId, req.params.id);
    const rows = await db
      .select({ m: schema.memories, botName: schema.bots.name })
      .from(schema.memories)
      .innerJoin(schema.bots, eq(schema.bots.id, schema.memories.botId))
      .where(eq(schema.memories.conversationId, req.params.id))
      .orderBy(desc(schema.memories.updatedAt));
    return rows.map((r) => ({ ...r.m, botName: r.botName }));
  });

  /** 立即复盘这个 Bot 所有还没复盘的对话（评测、调试用） */
  app.post<{ Params: { id: string } }>('/api/bots/:id/reflect', async (req) => {
    const bot = await botOf(req, req.params.id);
    const convs = await db.select().from(schema.conversations).where(eq(schema.conversations.botId, bot.id)).orderBy(desc(schema.conversations.updatedAt)).limit(20);
    const results = [];
    for (const c of convs) {
      const r = await reflectConversation(c.id);
      if (r) results.push({ conversationId: c.id, ...r });
    }
    return results;
  });

  // ---------- 主动建议 ----------
  app.get<{ Querystring: { status?: string } }>('/api/suggestions', async (req) => {
    const { teamId } = tenant(req);
    const rows = await db
      .select({ s: schema.suggestions, botName: schema.bots.name, botAvatar: schema.bots.avatar })
      .from(schema.suggestions)
      .innerJoin(schema.bots, eq(schema.bots.id, schema.suggestions.botId))
      .where(and(eq(schema.suggestions.teamId, teamId), eq(schema.suggestions.status, (req.query.status as any) ?? 'pending')))
      .orderBy(desc(schema.suggestions.createdAt))
      .limit(50);
    return rows.map((r) => ({ ...r.s, botName: r.botName, botAvatar: r.botAvatar }));
  });

  const suggestionOf = async (teamId: string, id: string) => {
    const [s] = await db.select().from(schema.suggestions).where(and(eq(schema.suggestions.id, id), eq(schema.suggestions.teamId, teamId)));
    if (!s) throw Object.assign(new Error('建议不存在'), { statusCode: 404 });
    if (s.status !== 'pending') throw Object.assign(new Error('这条建议已经处理过了'), { statusCode: 409 });
    return s;
  };

  /** 采纳：可以先改一下内容（比如时间） */
  app.post<{ Params: { id: string } }>('/api/suggestions/:id/accept', async (req) => {
    const { teamId } = tenant(req);
    const s = await suggestionOf(teamId, req.params.id);
    // 巡视发现：「去做」新开一个对话、按平常的流程执行
    if (s.kind === 'patrol') {
      const { acceptFinding } = await import('../lib/patrol.js');
      const res = await acceptFinding(s, actorOf(req));
      await auditReq(req, { action: 'suggestion.accept', target: { type: 'suggestion', id: s.id }, summary: `处理巡视发现「${s.title}」`, detail: res });
      return { ok: true, ...res };
    }
    // 主动跟进：「去处理」复用源对话或新开对话启动目标 Bot 续跑
    if (s.kind === 'proactive') {
      const { acceptProactiveSuggestion } = await import('../lib/proactivity.js');
      const res = await acceptProactiveSuggestion(s, actorOf(req));
      await auditReq(req, { action: 'suggestion.accept', target: { type: 'suggestion', id: s.id }, summary: `处理主动跟进「${s.title}」`, detail: res });
      return { ok: true, ...res };
    }
    const patch = z.record(z.string(), z.string()).optional().parse((req.body as any)?.payload);
    const res = await acceptSuggestion({ ...s, payload: { ...s.payload, ...(patch ?? {}) } });
    await auditReq(req, { action: 'suggestion.accept', target: { type: 'suggestion', id: s.id }, summary: `采纳建议「${s.title}」` });
    return { ok: true, ...res };
  });

  app.post<{ Params: { id: string } }>('/api/suggestions/:id/dismiss', async (req) => {
    const { teamId } = tenant(req);
    const s = await suggestionOf(teamId, req.params.id);
    const now = new Date();
    await db.update(schema.suggestions).set({ status: 'dismissed', decidedAt: now }).where(eq(schema.suggestions.id, s.id));
    if (s.kind === 'proactive' && s.payload.followUpId) {
      await db
        .update(schema.followUps)
        .set({ status: 'dismissed', resolvedReason: '用户已忽略', updatedAt: now })
        .where(eq(schema.followUps.id, s.payload.followUpId));
    }
    return { ok: true };
  });
}
