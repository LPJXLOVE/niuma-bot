import { and, asc, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { startSse } from '../lib/sse.js';
import { hostUploadPath } from '../agent/attachments.js';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { actorOf } from '../lib/audit.js';
import { decideApproval } from '../lib/approvals.js';
import { approvalChannel, conversationStream, publish, streamEvent } from '../lib/events.js';
import { createRedis, redis } from '../lib/redis.js';
import { cancelKey, deliverDelegation, nextSeq, startRun } from '../queue/index.js';
import { newId } from '../lib/id.js';
import { sandboxCall } from '../sandbox/index.js';
import { approvalOf, botOf, conversationOf, runOf, tenant } from '../lib/tenant.js';
import { forDisplay } from '../lib/display.js';

const ACTIVE = ['queued', 'running', 'waiting_approval'] as const;

export async function chatRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { botId?: string } }>('/api/conversations', async (req) => {
    const { teamId } = tenant(req);
    const rows = await db
      .select({ c: schema.conversations, active: sql<boolean>`exists (
        select 1 from runs where conversation_id = ${schema.conversations.id}
        and status in ('queued', 'running', 'waiting_approval')
      )` })
      .from(schema.conversations)
      .innerJoin(schema.bots, eq(schema.bots.id, schema.conversations.botId))
      .where(and(eq(schema.bots.teamId, teamId), eq(schema.conversations.kind, 'direct'), req.query.botId ? eq(schema.conversations.botId, req.query.botId) : undefined))
      .orderBy(desc(schema.conversations.updatedAt))
      .limit(200);
    return rows.map(({ c, active }) => ({ ...c, active }));
  });

  app.get<{ Params: { id: string } }>('/api/conversations/:id', async (req) => {
    const conv = await conversationOf(req, req.params.id);
    const [messages, activeRuns, pending] = await Promise.all([
      db.select().from(schema.messages).where(eq(schema.messages.conversationId, conv.id)).orderBy(asc(schema.messages.seq)),
      db.select().from(schema.runs).where(and(eq(schema.runs.conversationId, conv.id), inArray(schema.runs.status, [...ACTIVE]))),
      db.select().from(schema.approvals).where(and(eq(schema.approvals.conversationId, conv.id), eq(schema.approvals.status, 'pending'))),
    ]);
    let groupMembers: { id: string; name: string; avatar: string; engine: string }[] | undefined;
    if (conv.kind === 'group') {
      const ids = conv.members ?? [];
      const rows = ids.length ? await db.select({ id: schema.bots.id, name: schema.bots.name, avatar: schema.bots.avatar, engine: schema.bots.engine }).from(schema.bots).where(inArray(schema.bots.id, ids)) : [];
      groupMembers = ids.map((id) => rows.find((r) => r.id === id)).filter((x): x is NonNullable<typeof x> => !!x);
    }
    // 发消息的成员（群聊里显示是谁说的）
    const authorIds = [...new Set(messages.map((m) => m.authorUserId).filter((x): x is string => !!x))];
    const authorRows = authorIds.length ? await db.select({ id: schema.users.id, email: schema.users.email }).from(schema.users).where(inArray(schema.users.id, authorIds)) : [];
    const authors = Object.fromEntries(authorRows.map((u) => [u.id, u.email.split('@')[0]]));
    const [source] = await db.select({ botId: schema.conversations.botId, conversationId: schema.conversations.id, kind: schema.conversations.kind })
      .from(schema.runs)
      .innerJoin(schema.conversations, eq(schema.conversations.id, schema.runs.parentConversationId))
      .where(and(eq(schema.runs.conversationId, conv.id), eq(schema.runs.trigger, 'delegate')))
      .limit(1);
    return { ...conv, messages: messages.map((m) => forDisplay(m)), activeRun: activeRuns[0] ?? null, pendingApprovals: pending, groupMembers, authors, delegatedFrom: source };
  });

  /**
   * 重新生成最后一轮回复：删掉最后一条用户消息之后的回复，用同一条消息再跑一次。
   * 只支持模型引擎的单聊：Codex / Claude Code 的会话在本机，删掉界面上的回复它们仍然记得。
   */
  app.post<{ Params: { id: string } }>('/api/conversations/:id/regenerate', async (req, reply) => {
    const conv = await conversationOf(req, req.params.id);
    if (conv.kind !== 'direct') return reply.code(400).send({ error: '群聊不支持重新生成' });
    const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, conv.botId));
    if (!bot || bot.engine !== 'model') return reply.code(400).send({ error: '本机 Agent 的会话保存在本机，不支持重新生成；可以直接再发一次' });
    const active = await db.select({ id: schema.runs.id }).from(schema.runs).where(and(eq(schema.runs.conversationId, conv.id), inArray(schema.runs.status, [...ACTIVE])));
    if (active.length) return reply.code(409).send({ error: '这个对话还有任务在执行，请等待完成或先停止' });
    const [lastUser] = await db
      .select({ seq: schema.messages.seq })
      .from(schema.messages)
      .where(and(eq(schema.messages.conversationId, conv.id), eq(schema.messages.role, 'user')))
      .orderBy(desc(schema.messages.seq))
      .limit(1);
    if (!lastUser) return reply.code(400).send({ error: '没有可以重新生成的回复' });
    const after = and(eq(schema.messages.conversationId, conv.id), gt(schema.messages.seq, lastUser.seq));
    const gone = (await db.select({ id: schema.messages.id }).from(schema.messages).where(after)).map((m) => m.id);
    if (gone.length) await db.delete(schema.feedback).where(inArray(schema.feedback.messageId, gone));
    await db.delete(schema.messages).where(after);
    return startRun({ botId: conv.botId, conversationId: conv.id, text: '', trigger: 'user', noMessage: true, authorUserId: actorOf(req).id ?? null });
  });

  /** 展开被截断的工具输入输出：返回这条消息的完整内容（仍然去掉截图的 base64） */
  app.get<{ Params: { id: string } }>('/api/messages/:id/full', async (req, reply) => {
    const [m] = await db.select().from(schema.messages).where(eq(schema.messages.id, req.params.id));
    if (!m) return reply.code(404).send({ error: '消息不存在' });
    await conversationOf(req, m.conversationId);
    return forDisplay(m, null);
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
        botId: z.string().optional(),
        conversationId: z.string().nullish(),
        text: z.string().default(''),
        /** 群聊里 Bot 正在发言时：true = 打断当前发言，false = 排队 */
        interrupt: z.boolean().default(false),
        attachments: z.array(z.object({ id: z.string().regex(/^up_[a-z0-9]+$/), name: z.string(), mediaType: z.string(), size: z.number() })).max(10).default([]),
      })
      .parse(req.body);
    if (!b.text.trim() && !b.attachments.length) throw Object.assign(new Error('消息不能为空'), { statusCode: 400 });
    const { teamId, userId } = tenant(req);
    let botId = b.botId;
    if (b.conversationId) {
      const conv = await conversationOf(req, b.conversationId);
      if (conv.kind === 'group') {
        const groups = await import('../lib/groups.js');
        const busy = (await db.select({ id: schema.runs.id }).from(schema.runs).where(and(eq(schema.runs.conversationId, conv.id), inArray(schema.runs.status, [...ACTIVE])))).map((r) => r.id);
        if (busy.length) {
          // Bot 正在发言：消息先显示出来并排队；可选打断当前发言
          if (b.attachments.length) throw Object.assign(new Error('Bot 发言期间暂不支持发附件，请稍后再发或先打断'), { statusCode: 409 });
          const messageId = newId('msg');
          await db.insert(schema.messages).values({ id: messageId, conversationId: conv.id, role: 'user', authorUserId: userId, content: { role: 'user', content: b.text } as any, seq: await nextSeq(conv.id) });
          if (b.interrupt) {
            for (const id of busy) {
              await redis.set(cancelKey(id), '1', 'EX', 3600);
              const pend = await db.select().from(schema.approvals).where(and(eq(schema.approvals.runId, id), eq(schema.approvals.status, 'pending')));
              for (const a of pend) {
                await db.update(schema.approvals).set({ status: 'denied', decidedAt: new Date() }).where(eq(schema.approvals.id, a.id));
                await redis.rpush(approvalChannel(a.id), 'denied');
              }
            }
          }
          await groups.enqueueInbox(conv, { kind: 'user', text: b.text, messageId }, startRun);
          await publish(conv.id, { type: 'conversation-updated', conversationId: conv.id });
          return { conversationId: conv.id, queued: true, interrupted: b.interrupt };
        }
        // 群聊：按 @ 决定谁回答，其余排队
        botId = await groups.planSpeakers(conv, b.text);
      } else if (botId && conv.botId !== botId) {
        throw Object.assign(new Error('对话不属于这个 Bot'), { statusCode: 400 });
      } else botId = conv.botId;
    }
    if (!botId) throw Object.assign(new Error('请指定 Bot'), { statusCode: 400 });
    await botOf(req, botId);
    for (const a of b.attachments) {
      const [u] = await db.select().from(schema.uploads).where(and(eq(schema.uploads.id, a.id), eq(schema.uploads.teamId, teamId)));
      if (!u || !existsSync(hostUploadPath({ id: u.id, name: u.name }))) throw Object.assign(new Error(`附件 ${a.name} 不存在，请重新上传`), { statusCode: 400 });
      Object.assign(a, { name: u.name, mediaType: u.mediaType, size: u.size });
    }
    return startRun({ ...b, botId, trigger: 'user', authorUserId: userId });
  });

  app.post<{ Params: { id: string } }>('/api/runs/:id/cancel', async (req) => {
    const run = await runOf(req, req.params.id);
    await redis.set(cancelKey(run.id), '1', 'EX', 3600);
    if (run.status === 'queued') {
      const [cancelled] = await db.update(schema.runs).set({ status: 'cancelled', finishedAt: new Date() })
        .where(and(eq(schema.runs.id, run.id), eq(schema.runs.status, 'queued'))).returning();
      if (cancelled) {
        await publish(run.conversationId, { type: 'run-end', runId: run.id, status: 'cancelled' });
        if (run.parentConversationId && run.parentBotId && !run.fanoutId) {
          const [bot] = await db.select({ name: schema.bots.name }).from(schema.bots).where(eq(schema.bots.id, run.botId));
          if (bot) await deliverDelegation(run, bot.name, 'cancelled', '任务在排队时已停止').catch((error) => req.log.warn({ err: error }, 'delegation cancellation delivery failed'));
        }
      }
    }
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
    const status = await decideApproval(a, decision, actorOf(req), tenant(req).teamId);
    return { ok: true, status };
  });

  /** SSE：先恢复当前运行，再从同一游标继续读取实时进度。 */
  app.get<{ Params: { id: string } }>('/api/conversations/:id/events', async (req, reply) => {
    await conversationOf(req, req.params.id);
    const res = startSse(req, reply);
    const reader = createRedis();
    const abort = new AbortController();
    res.on('close', () => {
      abort.abort();
      reader.disconnect();
    });
    const write = async (data: string) => {
      if (!abort.signal.aborted && !res.write(data)) await once(res, 'drain', { signal: abort.signal });
    };
    const key = conversationStream(req.params.id);
    try {
      // 在读数据库前固定游标，此后发生的事件都会有机会被读取。
      const [latest] = await redis.xrevrange(key, '+', '-', 'COUNT', 1);
      const [[activeRun], pending] = await Promise.all([
        db.select({ id: schema.runs.id, botId: schema.runs.botId, status: schema.runs.status, createdAt: schema.runs.createdAt })
          .from(schema.runs).where(and(eq(schema.runs.conversationId, req.params.id), inArray(schema.runs.status, [...ACTIVE]))).limit(1),
        db.select().from(schema.approvals).where(and(eq(schema.approvals.conversationId, req.params.id), eq(schema.approvals.status, 'pending'))),
      ]);
      const pendingApprovals = pending.filter((approval) => approval.runId === activeRun?.id);
      let cursor = latest?.[0] ?? '0-0';
      const entries = activeRun && latest ? await redis.xrange(key, '-', cursor) : [];
      const events = entries.map(([, fields]) => streamEvent(fields)).filter((e) =>
        'runId' in e && e.runId === activeRun?.id && ['text-delta', 'reasoning-delta', 'tool-call', 'tool-result'].includes(e.type),
      );
      await write(`data: ${JSON.stringify({ type: 'run-snapshot', activeRun: activeRun ?? null, pendingApprovals, events })}\n\n`);
      while (!abort.signal.aborted) {
        const batches = await reader.xread('COUNT', 128, 'BLOCK', 15_000, 'STREAMS', key, cursor);
        if (!batches) await write(': ping\n\n');
        for (const [, batch] of batches ?? []) {
          for (const [id, fields] of batch) {
            await write(`data: ${fields[1]}\n\n`);
            cursor = id;
          }
        }
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        req.log.warn({ err: error }, 'conversation event stream interrupted');
        res.end();
      }
    }
  });

  // ---------- 云电脑文件 ----------
  app.get<{ Querystring: { path?: string } }>('/api/workspace/files', async (req) => sandboxCall(tenant(req).teamId, '/fs/list', { path: req.query.path || '/workspace' }));
  app.get<{ Querystring: { path: string } }>('/api/workspace/file', async (req) => sandboxCall(tenant(req).teamId, '/fs/read', { path: req.query.path, limit: 5000 }));
}
