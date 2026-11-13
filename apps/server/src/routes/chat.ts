import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { existsSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { hostUploadPath } from '../agent/attachments.js';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { approvalChannel, subscribe } from '../lib/events.js';
import { redis } from '../lib/redis.js';
import { cancelKey, startRun } from '../queue/index.js';
import { sandboxCall } from '../sandbox/index.js';

const ACTIVE = ['queued', 'running', 'waiting_approval'] as const;

export async function chatRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { botId?: string } }>('/api/conversations', async (req) => {
    const q = db.select().from(schema.conversations);
    return (req.query.botId ? q.where(eq(schema.conversations.botId, req.query.botId)) : q).orderBy(desc(schema.conversations.updatedAt)).limit(200);
  });

  app.get<{ Params: { id: string } }>('/api/conversations/:id', async (req, reply) => {
    const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, req.params.id));
    if (!conv) return reply.code(404).send({ error: '对话不存在' });
    const [messages, activeRuns, pending] = await Promise.all([
      db.select().from(schema.messages).where(eq(schema.messages.conversationId, conv.id)).orderBy(asc(schema.messages.seq)),
      db.select().from(schema.runs).where(and(eq(schema.runs.conversationId, conv.id), inArray(schema.runs.status, [...ACTIVE]))),
      db.select().from(schema.approvals).where(and(eq(schema.approvals.conversationId, conv.id), eq(schema.approvals.status, 'pending'))),
    ]);
    return { ...conv, messages, activeRun: activeRuns[0] ?? null, pendingApprovals: pending };
  });

  app.patch<{ Params: { id: string } }>('/api/conversations/:id', async (req) => {
    const { title } = z.object({ title: z.string().min(1) }).parse(req.body);
    const [c] = await db.update(schema.conversations).set({ title }).where(eq(schema.conversations.id, req.params.id)).returning();
    return c;
  });

  app.delete<{ Params: { id: string } }>('/api/conversations/:id', async (req) => {
    await db.delete(schema.conversations).where(eq(schema.conversations.id, req.params.id));
    return { ok: true };
  });

  app.post('/api/chat', async (req) => {
    const b = z
      .object({
        botId: z.string(),
        conversationId: z.string().nullish(),
        text: z.string().default(''),
        attachments: z.array(z.object({ id: z.string().regex(/^up_[a-z0-9]+$/), name: z.string(), mediaType: z.string(), size: z.number() })).max(10).default([]),
      })
      .parse(req.body);
    if (!b.text.trim() && !b.attachments.length) throw Object.assign(new Error('消息不能为空'), { statusCode: 400 });
    for (const a of b.attachments) {
      if (!existsSync(hostUploadPath(a))) throw Object.assign(new Error(`附件 ${a.name} 不存在，请重新上传`), { statusCode: 400 });
    }
    return startRun({ ...b, trigger: 'user' });
  });

  app.post<{ Params: { id: string } }>('/api/runs/:id/cancel', async (req) => {
    const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, req.params.id));
    if (!run) throw Object.assign(new Error('任务不存在'), { statusCode: 404 });
    await redis.set(cancelKey(run.id), '1', 'EX', 3600);
    if (run.status === 'queued') await db.update(schema.runs).set({ status: 'cancelled', finishedAt: new Date() }).where(eq(schema.runs.id, run.id));
    // 正在等审批的，直接拒绝掉以便尽快退出
    const pend = await db.select().from(schema.approvals).where(and(eq(schema.approvals.runId, run.id), eq(schema.approvals.status, 'pending')));
    for (const a of pend) {
      await db.update(schema.approvals).set({ status: 'denied', decidedAt: new Date() }).where(eq(schema.approvals.id, a.id));
      await redis.rpush(approvalChannel(a.id), 'denied');
    }
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/approvals/:id', async (req) => {
    const { decision } = z.object({ decision: z.enum(['approve', 'deny', 'always']) }).parse(req.body);
    const [a] = await db.select().from(schema.approvals).where(eq(schema.approvals.id, req.params.id));
    if (!a) throw Object.assign(new Error('审批不存在'), { statusCode: 404 });
    if (a.status !== 'pending') throw Object.assign(new Error(`该审批已经是 ${a.status} 状态`), { statusCode: 409 });
    const status = decision === 'deny' ? 'denied' : 'approved';
    if (decision === 'always') {
      const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, a.botId));
      if (bot && !bot.alwaysAllow.includes(a.toolName)) {
        await db.update(schema.bots).set({ alwaysAllow: [...bot.alwaysAllow, a.toolName] }).where(eq(schema.bots.id, bot.id));
      }
    }
    await db.update(schema.approvals).set({ status, decidedAt: new Date() }).where(eq(schema.approvals.id, a.id));
    await redis.rpush(approvalChannel(a.id), status);
    await redis.expire(approvalChannel(a.id), 3600);
    return { ok: true, status };
  });

  /** SSE：实时推送某个对话的运行事件 */
  app.get<{ Params: { id: string } }>('/api/conversations/:id/events', (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'access-control-allow-origin': req.headers.origin ?? '*',
    });
    res.write(': connected\n\n');
    const unsub = subscribe(req.params.id, (e) => res.write(`data: ${JSON.stringify(e)}\n\n`));
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
    req.raw.on('close', () => {
      clearInterval(ping);
      unsub();
    });
  });

  // ---------- 云电脑文件 ----------
  app.get<{ Querystring: { path?: string } }>('/api/workspace/files', async (req) => sandboxCall('default', '/fs/list', { path: req.query.path || '/workspace' }));
  app.get<{ Querystring: { path: string } }>('/api/workspace/file', async (req) => sandboxCall('default', '/fs/read', { path: req.query.path, limit: 5000 }));
}
