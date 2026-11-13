import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { existsSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { startSse } from '../lib/sse.js';
import { hostUploadPath } from '../agent/attachments.js';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { auditReq } from '../lib/audit.js';
import { toolTitle } from '../agent/tool-names.js';
import { approvalChannel, subscribe } from '../lib/events.js';
import { redis } from '../lib/redis.js';
import { cancelKey, startRun } from '../queue/index.js';
import { sandboxCall } from '../sandbox/index.js';
import { approvalOf, botOf, conversationOf, runOf, tenant } from '../lib/tenant.js';

const ACTIVE = ['queued', 'running', 'waiting_approval'] as const;

export async function chatRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { botId?: string } }>('/api/conversations', async (req) => {
    const { teamId } = tenant(req);
    const rows = await db
      .select({ c: schema.conversations })
      .from(schema.conversations)
      .innerJoin(schema.bots, eq(schema.bots.id, schema.conversations.botId))
      .where(and(eq(schema.bots.teamId, teamId), req.query.botId ? eq(schema.conversations.botId, req.query.botId) : undefined))
      .orderBy(desc(schema.conversations.updatedAt))
      .limit(200);
    return rows.map((r) => r.c);
  });

  app.get<{ Params: { id: string } }>('/api/conversations/:id', async (req) => {
    const conv = await conversationOf(req, req.params.id);
    const [messages, activeRuns, pending] = await Promise.all([
      db.select().from(schema.messages).where(eq(schema.messages.conversationId, conv.id)).orderBy(asc(schema.messages.seq)),
      db.select().from(schema.runs).where(and(eq(schema.runs.conversationId, conv.id), inArray(schema.runs.status, [...ACTIVE]))),
      db.select().from(schema.approvals).where(and(eq(schema.approvals.conversationId, conv.id), eq(schema.approvals.status, 'pending'))),
    ]);
    return { ...conv, messages, activeRun: activeRuns[0] ?? null, pendingApprovals: pending };
  });

  app.patch<{ Params: { id: string } }>('/api/conversations/:id', async (req) => {
    await conversationOf(req, req.params.id);
    const { title } = z.object({ title: z.string().min(1) }).parse(req.body);
    const [c] = await db.update(schema.conversations).set({ title }).where(eq(schema.conversations.id, req.params.id)).returning();
    return c;
  });

  app.delete<{ Params: { id: string } }>('/api/conversations/:id', async (req) => {
    await conversationOf(req, req.params.id);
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
    const { teamId } = tenant(req);
    await botOf(req, b.botId);
    if (b.conversationId) {
      const conv = await conversationOf(req, b.conversationId);
      if (conv.botId !== b.botId) throw Object.assign(new Error('对话不属于这个 Bot'), { statusCode: 400 });
    }
    for (const a of b.attachments) {
      const [u] = await db.select().from(schema.uploads).where(and(eq(schema.uploads.id, a.id), eq(schema.uploads.teamId, teamId)));
      if (!u || !existsSync(hostUploadPath({ id: u.id, name: u.name }))) throw Object.assign(new Error(`附件 ${a.name} 不存在，请重新上传`), { statusCode: 400 });
      Object.assign(a, { name: u.name, mediaType: u.mediaType, size: u.size });
    }
    return startRun({ ...b, trigger: 'user' });
  });

  app.post<{ Params: { id: string } }>('/api/runs/:id/cancel', async (req) => {
    const run = await runOf(req, req.params.id);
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
    const a = await approvalOf(req, req.params.id);
    if (a.status !== 'pending') throw Object.assign(new Error(`该审批已经是 ${a.status} 状态`), { statusCode: 409 });
    const status = decision === 'deny' ? 'denied' : 'approved';
    if (decision === 'always') {
      const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, a.botId));
      if (bot && !bot.alwaysAllow.includes(a.toolName)) {
        await db.update(schema.bots).set({ alwaysAllow: [...bot.alwaysAllow, a.toolName] }).where(eq(schema.bots.id, bot.id));
      }
    }
    await db.update(schema.approvals).set({ status, decidedAt: new Date() }).where(eq(schema.approvals.id, a.id));
    await auditReq(req, {
      action: 'approval.decide',
      target: { type: 'conversation', id: a.conversationId },
      summary: `${decision === 'deny' ? '拒绝' : decision === 'always' ? '始终允许' : '允许'}「${toolTitle(a.toolName)}」`,
      detail: { approvalId: a.id, tool: a.toolName, input: a.input, runId: a.runId },
      status: decision === 'deny' ? 'denied' : 'ok',
    });
    await redis.rpush(approvalChannel(a.id), status);
    await redis.expire(approvalChannel(a.id), 3600);
    return { ok: true, status };
  });

  /** SSE：实时推送某个对话的运行事件 */
  app.get<{ Params: { id: string } }>('/api/conversations/:id/events', async (req, reply) => {
    await conversationOf(req, req.params.id);
    const res = startSse(req, reply);
    const unsub = subscribe(req.params.id, (e) => res.write(`data: ${JSON.stringify(e)}\n\n`));
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
    req.raw.on('close', () => {
      clearInterval(ping);
      unsub();
    });
  });

  // ---------- 云电脑文件 ----------
  app.get<{ Querystring: { path?: string } }>('/api/workspace/files', async (req) => sandboxCall(tenant(req).teamId, '/fs/list', { path: req.query.path || '/workspace' }));
  app.get<{ Querystring: { path: string } }>('/api/workspace/file', async (req) => sandboxCall(tenant(req).teamId, '/fs/read', { path: req.query.path, limit: 5000 }));
}
