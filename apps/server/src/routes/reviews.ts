import { and, desc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { auditReq } from '../lib/audit.js';
import { publish } from '../lib/events.js';
import { deliveryQueue, startRun } from '../queue/index.js';
import { tenant } from '../lib/tenant.js';

/** 审阅：用户对 Bot 提交的成果给出结论，结论回到 Bot 继续工作 */
export async function reviewRoutes(app: FastifyInstance) {
  const reviewOf = async (req: any, id: string) => {
    const [r] = await db.select().from(schema.reviews).where(and(eq(schema.reviews.id, id), eq(schema.reviews.teamId, tenant(req).teamId)));
    if (!r) throw Object.assign(new Error('审阅不存在'), { statusCode: 404 });
    return r;
  };

  app.get<{ Querystring: { status?: string; conversationId?: string } }>('/api/reviews', async (req) => {
    const { teamId } = tenant(req);
    return db
      .select()
      .from(schema.reviews)
      .where(
        and(
          eq(schema.reviews.teamId, teamId),
          req.query.status ? eq(schema.reviews.status, req.query.status as any) : undefined,
          req.query.conversationId ? eq(schema.reviews.conversationId, req.query.conversationId) : undefined,
        ),
      )
      .orderBy(desc(schema.reviews.createdAt))
      .limit(100);
  });

  app.get<{ Params: { id: string } }>('/api/reviews/:id', async (req) => {
    const r = await reviewOf(req, req.params.id);
    let decidedByName: string | null = null;
    if (r.decidedBy) {
      const [u] = await db.select({ email: schema.users.email }).from(schema.users).where(eq(schema.users.id, r.decidedBy));
      decidedByName = u?.email.split('@')[0] ?? null;
    }
    return { ...r, decidedByName };
  });

  app.post<{ Params: { id: string } }>('/api/reviews/:id', async (req, reply) => {
    const b = z.object({ decision: z.enum(['approve', 'changes', 'cancel']), feedback: z.string().max(4000).default('') }).parse(req.body);
    if (b.decision === 'changes' && !b.feedback.trim()) return reply.code(400).send({ error: '请写下需要修改的地方' });
    const r = await reviewOf(req, req.params.id);
    const { userId } = tenant(req);
    const nextStatus = b.decision === 'approve' ? 'approved' : b.decision === 'changes' ? 'changes_requested' : 'cancelled';
    // 只有第一个人的结论有效（群里多人同时点）
    const [done] = await db
      .update(schema.reviews)
      .set({ status: nextStatus, feedback: b.feedback || null, decidedBy: userId, decidedAt: new Date() })
      .where(and(eq(schema.reviews.id, r.id), eq(schema.reviews.status, 'pending')))
      .returning();
    if (!done) return reply.code(409).send({ error: '这个审阅已经有结论了' });
    let who = '用户';
    if (userId) {
      const [u] = await db.select({ email: schema.users.email }).from(schema.users).where(eq(schema.users.id, userId));
      if (u) who = u.email.split('@')[0];
    }
    const verdict = b.decision === 'approve' ? '通过' : b.decision === 'changes' ? '需要修改' : '已取消';
    if (b.decision !== 'cancel') {
      const text = `【审阅结果：${r.title}】${verdict}（${who}）${b.feedback ? `\n${b.feedback}` : ''}\n\n${b.decision === 'approve' ? '继续完成后续工作；没有后续工作就简短确认。' : '按意见修改，改完后再次用 request_review 提交审阅。'}\n<!-- review:${r.id} -->`;
      const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, r.conversationId));
      if (conv?.kind === 'group') {
        const { enqueueInbox } = await import('../lib/groups.js');
        await enqueueInbox(conv, { kind: 'wake', botId: r.botId, note: text }, startRun);
      } else {
        // 对话忙时稍后重试
        await deliveryQueue.add(
          'review',
          { parentBotId: r.botId, parentConversationId: r.conversationId, fromBotId: r.botId, fromBotName: who, childConversationId: r.conversationId, status: 'succeeded', result: '', depth: 0, text },
          { attempts: 40, backoff: { type: 'fixed', delay: 15_000 }, removeOnComplete: 500, removeOnFail: 500 },
        );
      }
    }
    await auditReq(req, { action: 'review.decide', target: { type: 'conversation', id: r.conversationId }, summary: `审阅「${r.title}」：${verdict}`, detail: { reviewId: r.id, decision: b.decision, feedback: b.feedback } });
    await publish(r.conversationId, { type: 'conversation-updated', conversationId: r.conversationId });
    return { ...done, decidedByName: who };
  });
}
