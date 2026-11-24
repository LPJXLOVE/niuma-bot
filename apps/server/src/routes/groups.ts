import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { auditReq } from '../lib/audit.js';
import { newId } from '../lib/id.js';
import { publishTeam } from '../lib/notify.js';
import { conversationOf, tenant } from '../lib/tenant.js';

const members = z.array(z.string()).min(2, '群聊至少需要 2 个 Bot').max(6, '群聊最多 6 个 Bot');

async function assertBots(teamId: string, ids: string[]) {
  const unique = [...new Set(ids)];
  const rows = await db.select({ id: schema.bots.id }).from(schema.bots).where(and(inArray(schema.bots.id, unique), eq(schema.bots.teamId, teamId)));
  if (rows.length !== unique.length) throw Object.assign(new Error('有 Bot 不存在'), { statusCode: 404 });
  return unique;
}

export async function groupRoutes(app: FastifyInstance) {
  app.get('/api/groups', async (req) => {
    const { teamId } = tenant(req);
    const rows = await db.execute(sql`
      select c.id, c.title, c.members, c.updated_at,
        (select m.content from messages m where m.conversation_id = c.id and m.role <> 'tool' order by m.seq desc limit 1) as last_content,
        exists(select 1 from runs r where r.conversation_id = c.id and r.status in ('queued','running','waiting_approval')) as busy
      from conversations c join bots b on b.id = c.bot_id
      where b.team_id = ${teamId} and c.kind = 'group'
      order by c.updated_at desc`);
    const ids = [...new Set((rows.rows as any[]).flatMap((r) => r.members ?? []))];
    const bots = ids.length ? await db.select({ id: schema.bots.id, name: schema.bots.name, avatar: schema.bots.avatar }).from(schema.bots).where(inArray(schema.bots.id, ids)) : [];
    const byId = new Map(bots.map((b) => [b.id, b]));
    const preview = (c: any) => {
      const x = c?.content;
      const t = typeof x === 'string' ? x : Array.isArray(x) ? x.filter((p: any) => p.type === 'text').map((p: any) => p.text).join(' ') : '';
      return t.replace(/<!--[\s\S]*?-->/g, '').replace(/[#*`>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
    };
    return (rows.rows as any[]).map((r) => ({
      id: r.id,
      title: r.title,
      members: (r.members ?? []).map((id: string) => byId.get(id)).filter(Boolean),
      updatedAt: r.updated_at,
      busy: r.busy,
      preview: preview(r.last_content),
    }));
  });

  app.post('/api/groups', async (req) => {
    const { teamId } = tenant(req);
    const b = z.object({ title: z.string().trim().min(1).max(60), botIds: members }).parse(req.body);
    const ids = await assertBots(teamId, b.botIds);
    if (ids.length < 2) throw Object.assign(new Error('群聊至少需要 2 个不同的 Bot'), { statusCode: 400 });
    const [c] = await db.insert(schema.conversations).values({ id: newId('conv'), botId: ids[0], kind: 'group', members: ids, title: b.title }).returning();
    await auditReq(req, { action: 'group.create', target: { type: 'conversation', id: c.id }, summary: `创建群聊「${b.title}」（${ids.length} 个 Bot）` });
    await publishTeam(teamId, { type: 'groups-changed' }).catch(() => {});
    return c;
  });

  app.patch<{ Params: { id: string } }>('/api/groups/:id', async (req) => {
    const { teamId } = tenant(req);
    const c = await conversationOf(req, req.params.id);
    if (c.kind !== 'group') throw Object.assign(new Error('不是群聊'), { statusCode: 400 });
    const b = z.object({ title: z.string().trim().min(1).max(60).optional(), botIds: members.optional() }).parse(req.body);
    const patch: Partial<typeof schema.conversations.$inferInsert> = {};
    if (b.title) patch.title = b.title;
    if (b.botIds) {
      const ids = await assertBots(teamId, b.botIds);
      if (ids.length < 2) throw Object.assign(new Error('群聊至少需要 2 个不同的 Bot'), { statusCode: 400 });
      patch.members = ids;
      patch.botId = ids[0];
    }
    const [u] = await db.update(schema.conversations).set(patch).where(eq(schema.conversations.id, c.id)).returning();
    // 群协调者变更时，同步该群定时任务的归属 botId（保持权限校验与展示一致）
    if (patch.botId && patch.botId !== c.botId) {
      await db.update(schema.routines).set({ botId: patch.botId }).where(eq(schema.routines.conversationId, c.id));
    }
    return u;
  });

  /** 群聊定时任务列表 */
  app.get<{ Params: { id: string } }>('/api/groups/:id/routines', async (req) => {
    const c = await conversationOf(req, req.params.id);
    if (c.kind !== 'group') throw Object.assign(new Error('不是群聊'), { statusCode: 400 });
    const { listGroupRoutines, serializeRoutine } = await import('../lib/routines.js');
    return (await listGroupRoutines(c.id)).map(serializeRoutine);
  });

  /** 新建群聊定时任务（归属当前协调者，始终在该群聊中触发执行） */
  app.post<{ Params: { id: string } }>('/api/groups/:id/routines', async (req) => {
    const c = await conversationOf(req, req.params.id);
    if (c.kind !== 'group') throw Object.assign(new Error('不是群聊'), { statusCode: 400 });
    const coordinatorId = c.members?.[0] ?? c.botId;
    const { createRoutine, routineBody, serializeRoutine } = await import('../lib/routines.js');
    const body = routineBody.parse(req.body);
    const r = await createRoutine(coordinatorId, { ...body, conversationId: c.id });
    await auditReq(req, { action: 'group.routine.create', target: { type: 'routine', id: r.id }, summary: `为群聊「${c.title}」创建定时任务「${r.name}」` });
    return serializeRoutine(r);
  });
}

const boardBody = z.object({
  goal: z.string().max(500).optional(),
  notes: z.string().max(5000).optional(),
  tasks: z
    .array(z.object({ id: z.string(), title: z.string().min(1).max(200), owner: z.string().nullish(), status: z.enum(['todo', 'doing', 'done', 'blocked']), result: z.string().max(2000).optional(), updatedAt: z.string().optional() }))
    .max(100)
    .optional(),
});

export async function groupBoardRoutes(app: FastifyInstance) {
  /** 看板 + 并行任务状态 + 共享产出 */
  app.get<{ Params: { id: string } }>('/api/groups/:id/board', async (req) => {
    const c = await conversationOf(req, req.params.id);
    if (c.kind !== 'group') throw Object.assign(new Error('不是群聊'), { statusCode: 400 });
    const { groupOutputs, emptyBoard } = await import('../lib/groups.js');
    const fanouts = await db.select().from(schema.fanouts).where(eq(schema.fanouts.conversationId, c.id)).orderBy(desc(schema.fanouts.createdAt)).limit(10);
    const outputs = (await groupOutputs(c.id, 30)).map(({ html, shareToken, ...a }) => a);
    return { board: c.board ?? emptyBoard(), fanouts, outputs };
  });

  /** 用户直接编辑看板 */
  app.patch<{ Params: { id: string } }>('/api/groups/:id/board', async (req) => {
    const c = await conversationOf(req, req.params.id);
    if (c.kind !== 'group') throw Object.assign(new Error('不是群聊'), { statusCode: 400 });
    const b = boardBody.parse(req.body);
    const { updateBoard } = await import('../lib/groups.js');
    const now = new Date().toISOString();
    const board = await updateBoard(c.id, (old) => ({
      goal: b.goal ?? old.goal,
      notes: b.notes ?? old.notes,
      tasks: b.tasks ? b.tasks.map((t) => ({ ...t, owner: t.owner ?? null, updatedAt: t.updatedAt ?? now })) : old.tasks,
    }));
    return board;
  });
}
