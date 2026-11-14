import { timingSafeEqual } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { newId } from '../lib/id.js';
import { decide, requestApproval } from '../agent/approval.js';
import { approvalToken } from '../agent/external.js';
import { resetLoginFailures } from '../lib/auth.js';
import { db, schema } from '../db/index.js';

/** 给本机 Agent 用的内部接口（不走 ADMIN_TOKEN，用每次运行独立的 token 鉴权） */
export async function internalRoutes(app: FastifyInstance) {
  // 只在测试环境注册：重置登录限流（所有测试来自同一个 IP）
  if (process.env.NODE_ENV === 'test') {
    app.post('/api/internal/test/reset-login-limit', async () => {
      resetLoginFailures();
      return { ok: true };
    });
  }

  /** 本机 Agent 通过 MCP 工具 remember 写入记忆 */
  app.post('/api/internal/memories', async (req, reply) => {
    const b = z.object({ runId: z.string(), token: z.string(), content: z.string().trim().min(1).max(2000) }).parse(req.body);
    const expected = Buffer.from(approvalToken(b.runId));
    const got = Buffer.from(b.token);
    if (expected.length !== got.length || !timingSafeEqual(expected, got)) return reply.code(401).send({ error: 'bad token' });
    const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, b.runId));
    if (!run || !['running', 'waiting_approval'].includes(run.status)) return reply.code(409).send({ error: '任务已结束' });
    const existing = await db.select({ content: schema.memories.content }).from(schema.memories).where(eq(schema.memories.botId, run.botId));
    if (!existing.some((m) => m.content === b.content)) await db.insert(schema.memories).values({ id: newId('mem'), botId: run.botId, content: b.content });
    return { ok: true };
  });

  app.post('/api/internal/approvals', async (req, reply) => {
    const b = z.object({ runId: z.string(), token: z.string(), toolName: z.string(), input: z.unknown() }).parse(req.body);
    const expected = Buffer.from(approvalToken(b.runId));
    const got = Buffer.from(b.token);
    if (expected.length !== got.length || !timingSafeEqual(expected, got)) return reply.code(401).send({ error: 'bad token' });

    const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, b.runId));
    if (!run || !['running', 'waiting_approval'].includes(run.status)) return { status: 'denied' };
    const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, run.botId));
    if (!bot) return { status: 'denied' };
    const decision = decide(bot, b.toolName, b.input);
    if (decision.action === 'allow') return { status: 'approved' };

    req.raw.setTimeout?.(0);
    const status = await requestApproval({ runId: run.id, conversationId: run.conversationId, bot, userId: bot.teamId }, b.toolName, b.input, decision.reason);
    return { status };
  });
}
