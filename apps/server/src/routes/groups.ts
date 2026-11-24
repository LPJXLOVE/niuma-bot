import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { auditReq } from '../lib/audit.js';
import { createGroupTopic, listGroupTopics, planSpeakers, rootGroupOf, updateBoard } from '../lib/groups.js';
import { newId } from '../lib/id.js';
import { publishTeam } from '../lib/notify.js';
import { conversationOf, tenant } from '../lib/tenant.js';

const members = z.array(z.string()).min(2, '群聊至少需要 2 个 Bot').max(6, '群聊最多 6 个 Bot');
const projectBody = z.object({
  workdir: z.string().trim().max(500).optional(),
  sop: z.string().trim().max(6000).optional(),
  capabilities: z.string().trim().max(3000).optional(),
});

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
      select c.id, c.title, c.members,
        greatest(
          c.updated_at,
          coalesce((select max(tc.updated_at) from conversations tc where tc.kind = 'group' and tc.parent_conversation_id = c.id), c.updated_at)
        ) as updated_at,
        (select count(*)::int from conversations tc where tc.kind = 'group' and tc.parent_conversation_id = c.id) + 1 as topic_count,
        (select m.content from messages m
          join conversations tc on tc.id = m.conversation_id
          where (tc.id = c.id or (tc.kind = 'group' and tc.parent_conversation_id = c.id)) and m.role <> 'tool'
          order by m.created_at desc, m.seq desc limit 1) as last_content,
        exists(select 1 from runs r
          join conversations tc on tc.id = r.conversation_id
          where (tc.id = c.id or (tc.kind = 'group' and tc.parent_conversation_id = c.id)) and r.status in ('queued','running','waiting_approval')) as busy
      from conversations c join bots b on b.id = c.bot_id
      where b.team_id = ${teamId} and c.kind = 'group' and c.parent_conversation_id is null
      order by updated_at desc`);
    const ids = [...new Set((rows.rows as any[]).flatMap((r) => r.members ?? []))];
    const rootIds = (rows.rows as any[]).map((r) => r.id as string);
    const [bots, topicRows] = await Promise.all([
      ids.length ? db.select({ id: schema.bots.id, name: schema.bots.name, avatar: schema.bots.avatar }).from(schema.bots).where(inArray(schema.bots.id, ids)) : Promise.resolve([]),
      rootIds.length
        ? db.execute(sql`
            select c.id, c.title, c.parent_conversation_id, c.board, c.updated_at,
              exists(select 1 from runs r where r.conversation_id = c.id and r.status in ('queued','running','waiting_approval')) as busy
            from conversations c
            where c.kind = 'group' and (c.id in (${sql.join(rootIds.map((id) => sql`${id}`), sql`, `)}) or c.parent_conversation_id in (${sql.join(rootIds.map((id) => sql`${id}`), sql`, `)}))
            order by c.updated_at desc, (c.parent_conversation_id is null) desc, c.created_at desc
          `).then((res) => res.rows as any[])
        : Promise.resolve([] as any[]),
    ]);
    const byId = new Map(bots.map((b) => [b.id, b]));
    const topicsByRoot = new Map<string, { id: string; title: string; isRoot: boolean; busy: boolean; taskDone: number; taskTotal: number; updatedAt: string }[]>();
    for (const tr of topicRows) {
      const rootId = (tr.parent_conversation_id ?? tr.id) as string;
      const list = topicsByRoot.get(rootId) ?? [];
      if (list.length >= 12) continue;
      const tasks = Array.isArray((tr.board as schema.GroupBoard | null)?.tasks) ? ((tr.board as schema.GroupBoard).tasks) : [];
      list.push({
        id: tr.id as string,
        title: tr.title as string,
        isRoot: !tr.parent_conversation_id,
        busy: !!tr.busy,
        taskDone: tasks.filter((t) => t.status === 'done').length,
        taskTotal: tasks.length,
        updatedAt: tr.updated_at,
      });
      topicsByRoot.set(rootId, list);
    }
    const preview = (c: any) => {
      const x = c?.content;
      const t = typeof x === 'string' ? x : Array.isArray(x) ? x.filter((p: any) => p.type === 'text').map((p: any) => p.text).join(' ') : '';
      return t.replace(/<!--[\s\S]*?-->/g, '').replace(/[#*`>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
    };
    return (rows.rows as any[]).map((r) => {
      const groupTopics = topicsByRoot.get(r.id) ?? [];
      return {
        id: r.id,
        title: r.title,
        members: (r.members ?? []).map((id: string) => byId.get(id)).filter(Boolean),
        updatedAt: r.updated_at,
        busy: r.busy,
        topicCount: Number(r.topic_count ?? 1),
        latestTopicId: groupTopics[0]?.id ?? r.id,
        topics: groupTopics,
        preview: preview(r.last_content),
      };
    });
  });

  app.post('/api/groups', async (req) => {
    const { teamId } = tenant(req);
    const b = z.object({ title: z.string().trim().min(1).max(60), botIds: members, project: projectBody.optional() }).parse(req.body);
    const ids = await assertBots(teamId, b.botIds);
    if (ids.length < 2) throw Object.assign(new Error('群聊至少需要 2 个不同的 Bot'), { statusCode: 400 });
    const proj = b.project && (b.project.workdir || b.project.sop || b.project.capabilities) ? b.project : undefined;
    const [c] = await db
      .insert(schema.conversations)
      .values({ id: newId('conv'), botId: ids[0], kind: 'group', members: ids, title: b.title, ...(proj ? { board: { goal: '', tasks: [], notes: '', project: proj } } : {}) })
      .returning();
    await auditReq(req, { action: 'group.create', target: { type: 'conversation', id: c.id }, summary: `创建群聊「${b.title}」（${ids.length} 个 Bot）` });
    await publishTeam(teamId, { type: 'groups-changed' }).catch(() => {});
    return c;
  });

  app.patch<{ Params: { id: string } }>('/api/groups/:id', async (req) => {
    const { teamId } = tenant(req);
    const c = await conversationOf(req, req.params.id);
    if (c.kind !== 'group') throw Object.assign(new Error('不是群聊'), { statusCode: 400 });
    const root = await rootGroupOf(c);
    const b = z
      .object({
        title: z.string().trim().min(1).max(60).optional(),
        botIds: members.optional(),
        project: projectBody.optional(),
      })
      .parse(req.body);
    const patch: Partial<typeof schema.conversations.$inferInsert> = {};
    if (b.title) patch.title = b.title;
    if (b.botIds) {
      const ids = await assertBots(teamId, b.botIds);
      if (ids.length < 2) throw Object.assign(new Error('群聊至少需要 2 个不同的 Bot'), { statusCode: 400 });
      // 同步根群聊与全部子话题的成员列表与协调者
      await db
        .update(schema.conversations)
        .set({ members: ids, botId: ids[0] })
        .where(and(eq(schema.conversations.kind, 'group'), or(eq(schema.conversations.id, root.id), eq(schema.conversations.parentConversationId, root.id))));
      // 群协调者变更时，同步该群定时任务的归属 botId（保持权限校验与展示一致）
      if (ids[0] !== root.botId) {
        await db.update(schema.routines).set({ botId: ids[0] }).where(eq(schema.routines.conversationId, root.id));
      }
      patch.members = ids;
      patch.botId = ids[0];
    }
    if (b.project !== undefined) {
      const cleaned: schema.GroupProject = {
        ...(b.project.workdir ? { workdir: b.project.workdir } : {}),
        ...(b.project.sop ? { sop: b.project.sop } : {}),
        ...(b.project.capabilities ? { capabilities: b.project.capabilities } : {}),
      };
      await updateBoard(root.id, (old) => ({
        ...old,
        project: Object.keys(cleaned).length ? cleaned : undefined,
      }));
    }
    const [u] = Object.keys(patch).length
      ? await db.update(schema.conversations).set(patch).where(eq(schema.conversations.id, c.id)).returning()
      : await db.select().from(schema.conversations).where(eq(schema.conversations.id, c.id));
    await publishTeam(teamId, { type: 'groups-changed' }).catch(() => {});
    return u;
  });

  /** 列出群聊空间下的全部期次 / 话题（支持传根群 ID 或任意子话题 ID） */
  app.get<{ Params: { id: string } }>('/api/groups/:id/topics', async (req) => {
    const c = await conversationOf(req, req.params.id);
    if (c.kind !== 'group') throw Object.assign(new Error('不是群聊'), { statusCode: 400 });
    const root = await rootGroupOf(c);
    return {
      rootGroupId: root.id,
      rootTitle: root.title,
      project: root.board?.project ?? null,
      topics: await listGroupTopics(root.id),
    };
  });

  /** 在群聊空间内新开一个独立期次 / 话题 */
  app.post<{ Params: { id: string } }>('/api/groups/:id/topics', async (req) => {
    const { teamId } = tenant(req);
    const c = await conversationOf(req, req.params.id);
    if (c.kind !== 'group') throw Object.assign(new Error('不是群聊'), { statusCode: 400 });
    const root = await rootGroupOf(c);
    const b = z
      .object({
        title: z.string().trim().min(1).max(60),
        goal: z.string().trim().max(500).optional(),
        openingMessage: z.string().trim().max(4000).optional(),
      })
      .parse(req.body);
    const topic = await createGroupTopic(root, { title: b.title, goal: b.goal });
    await auditReq(req, { action: 'group.topic.create', target: { type: 'conversation', id: topic.id }, summary: `在群聊「${root.title}」新开话题「${topic.title}」` });
    await publishTeam(teamId, { type: 'groups-changed' }).catch(() => {});
    let started = false;
    let runId: string | undefined;
    if (b.openingMessage) {
      const speakerId = await planSpeakers(topic, b.openingMessage);
      const { startRun } = await import('../queue/index.js');
      const res = await startRun({ botId: speakerId, conversationId: topic.id, text: b.openingMessage, trigger: 'user' });
      started = true;
      runId = res.runId;
    }
    return { topic, started, ...(runId ? { runId } : {}) };
  });

  /** 群聊定时任务列表（统一归属根群聊空间） */
  app.get<{ Params: { id: string } }>('/api/groups/:id/routines', async (req) => {
    const c = await conversationOf(req, req.params.id);
    if (c.kind !== 'group') throw Object.assign(new Error('不是群聊'), { statusCode: 400 });
    const root = await rootGroupOf(c);
    const { listGroupRoutines, serializeRoutineWithOpts } = await import('../lib/routines.js');
    return Promise.all((await listGroupRoutines(root.id)).map(serializeRoutineWithOpts));
  });

  /** 新建群聊定时任务（归属根群聊当前协调者） */
  app.post<{ Params: { id: string } }>('/api/groups/:id/routines', async (req) => {
    const c = await conversationOf(req, req.params.id);
    if (c.kind !== 'group') throw Object.assign(new Error('不是群聊'), { statusCode: 400 });
    const root = await rootGroupOf(c);
    const coordinatorId = root.members?.[0] ?? root.botId;
    const { createRoutine, routineBody, serializeRoutineWithOpts } = await import('../lib/routines.js');
    const body = routineBody.parse(req.body);
    const r = await createRoutine(coordinatorId, { ...body, conversationId: root.id });
    await auditReq(req, { action: 'group.routine.create', target: { type: 'routine', id: r.id }, summary: `为群聊「${root.title}」创建定时任务「${r.name}」` });
    return serializeRoutineWithOpts(r);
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
  /** 看板 + 并行任务状态 + 共享产出 + 实时环境能力感知 */
  app.get<{ Params: { id: string } }>('/api/groups/:id/board', async (req) => {
    const c = await conversationOf(req, req.params.id);
    if (c.kind !== 'group') throw Object.assign(new Error('不是群聊'), { statusCode: 400 });
    const { collectGroupLiveFacts, groupOutputs, emptyBoard } = await import('../lib/groups.js');
    const root = await rootGroupOf(c);
    const [fanouts, outputs, liveFacts] = await Promise.all([
      db.select().from(schema.fanouts).where(eq(schema.fanouts.conversationId, c.id)).orderBy(desc(schema.fanouts.createdAt)).limit(10),
      groupOutputs(c.id, 30).then((rows) => rows.map(({ html, shareToken, ...a }) => a)),
      collectGroupLiveFacts(c).catch(() => null),
    ]);
    return { board: c.board ?? emptyBoard(), project: root.board?.project ?? null, liveFacts, fanouts, outputs };
  });

  /** 用户直接编辑看板 */
  app.patch<{ Params: { id: string } }>('/api/groups/:id/board', async (req) => {
    const c = await conversationOf(req, req.params.id);
    if (c.kind !== 'group') throw Object.assign(new Error('不是群聊'), { statusCode: 400 });
    const b = boardBody.parse(req.body);
    const { updateBoard } = await import('../lib/groups.js');
    const now = new Date().toISOString();
    const board = await updateBoard(c.id, (old) => ({
      ...old,
      goal: b.goal ?? old.goal,
      notes: b.notes ?? old.notes,
      tasks: b.tasks ? b.tasks.map((t) => ({ ...t, owner: t.owner ?? null, updatedAt: t.updatedAt ?? now })) : old.tasks,
    }));
    return board;
  });
}
