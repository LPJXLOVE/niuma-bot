import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import type { BoardTask } from '../db/schema.js';
import { auditReq } from '../lib/audit.js';
import { attachChain, createGroupTopic, listGroupTopics, resolveSpeakers, rootGroupOf, sanitizeGroupProject, updateBoard } from '../lib/groups.js';
import { newId } from '../lib/id.js';
import { publishTeam } from '../lib/notify.js';
import { getSetting, setSetting } from '../lib/settings.js';
import { conversationOf, tenant } from '../lib/tenant.js';

export interface GroupTemplate {
  id: string;
  builtin?: boolean;
  name: string;
  description: string;
  mode: 'discuss' | 'relay';
  workdir?: string;
  sop?: string;
  capabilities?: string;
  roles: { label: string; botId?: string }[];
  routine?: { name: string; cron: string; prompt: string; newTopic?: boolean } | null;
  createdAt?: string;
}

const GROUP_TEMPLATES_KEY = (teamId: string) => `group_templates:${teamId}`;

const BUILTIN_GROUP_TEMPLATES: GroupTemplate[] = [
  {
    id: 'tpl_content_daily',
    builtin: true,
    name: '公众号内容日更产线',
    description: '情报选题 → 深度撰稿 → 视觉封面，按顺序接力每日自动开新期',
    mode: 'relay',
    workdir: '/workspace/projects/content-line',
    sop: '1. 第一棒（选题调研）：检索今日热点，给出 1 个高价值选题与核心大纲\n2. 第二棒（内容撰稿）：基于大纲输出完整 Markdown 正文并写入共享目录\n3. 第三棒（视觉排版）：制作 16:9 封面与配图，汇总最终交付文件',
    roles: [{ label: '选题调研' }, { label: '内容撰稿' }, { label: '视觉排版' }],
    routine: { name: '每日内容日更', cron: '0 9 * * *', prompt: '按群级 SOP 推进今日内容选题、撰稿与配图交付。', newTopic: true },
  },
  {
    id: 'tpl_competitor_weekly',
    builtin: true,
    name: '竞品与行业情报周报',
    description: '信息采集 → 观点提炼 → 报告成稿，每周定时沉淀到独立期次',
    mode: 'relay',
    workdir: '/workspace/projects/intel-weekly',
    sop: '1. 第一棒（情报采集）：收集本周行业动态、竞品更新与关键数据链接\n2. 第二棒（分析成稿）：提炼变化趋势、机会与风险，输出结构化周报并发布网页报告',
    roles: [{ label: '情报采集' }, { label: '分析成稿' }],
    routine: { name: '每周行业情报', cron: '0 9 * * 1', prompt: '按群级 SOP 输出本周竞品与行业情报周报。', newTopic: true },
  },
  {
    id: 'tpl_product_dev',
    builtin: true,
    name: '产品需求与研发协同',
    description: '协调者统筹拆解，研发与设计按看板并行推进、随时插话讨论',
    mode: 'discuss',
    workdir: '/workspace/projects/product-dev',
    sop: '1. 先在看板明确本期目标与拆分任务\n2. 关键方案决策前先发简短方案确认，产出代码与文档统一写入共享工作目录',
    roles: [{ label: '产品协调' }, { label: '研发实现' }, { label: '视觉/验收' }],
    routine: null,
  },
];

const members = z.array(z.string()).min(2, '群聊至少需要 2 个 Bot').max(6, '群聊最多 6 个 Bot');
const projectBody = z.object({
  workdir: z.string().trim().max(500).optional(),
  sop: z.string().trim().max(6000).optional(),
  capabilities: z.string().trim().max(3000).optional(),
  mode: z.enum(['discuss', 'relay']).optional(),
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
    const proj = sanitizeGroupProject(b.project);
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
      const cleaned = sanitizeGroupProject(b.project);
      await updateBoard(root.id, (old) => ({
        ...old,
        project: cleaned,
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
      const speakers = await resolveSpeakers(topic, b.openingMessage);
      const speakerId = speakers[0];
      const { startRun } = await import('../queue/index.js');
      const res = await startRun({ botId: speakerId, conversationId: topic.id, text: b.openingMessage, trigger: 'user' });
      if (speakers.length > 1) await attachChain(res.runId, { queue: speakers.slice(1) });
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

  /** 列出内置 + 团队自定义的协作群产线模板 */
  app.get('/api/group-templates', async (req) => {
    const { teamId } = tenant(req);
    const custom = (await getSetting<GroupTemplate[]>(GROUP_TEMPLATES_KEY(teamId))) ?? [];
    return [...custom, ...BUILTIN_GROUP_TEMPLATES];
  });

  /** 保存协作群产线模板（支持直接从现有群聊一键快照） */
  app.post('/api/group-templates', async (req) => {
    const { teamId } = tenant(req);
    const body = z
      .object({
        fromGroupId: z.string().optional(),
        name: z.string().trim().min(1).max(60).optional(),
        description: z.string().trim().max(200).optional(),
        mode: z.enum(['discuss', 'relay']).optional(),
        workdir: z.string().trim().max(500).optional(),
        sop: z.string().trim().max(6000).optional(),
        capabilities: z.string().trim().max(3000).optional(),
        roles: z.array(z.object({ label: z.string().trim().min(1).max(40), botId: z.string().optional() })).max(6).optional(),
        routine: z.object({ name: z.string().trim().min(1).max(80), cron: z.string().trim().min(1).max(100), prompt: z.string().trim().min(1), newTopic: z.boolean().optional() }).nullish(),
      })
      .parse(req.body ?? {});

    let tpl: GroupTemplate;
    if (body.fromGroupId) {
      const c = await conversationOf(req, body.fromGroupId);
      if (c.kind !== 'group') throw Object.assign(new Error('不是群聊'), { statusCode: 400 });
      const root = await rootGroupOf(c);
      const memberIds = root.members ?? [];
      const memberBots = memberIds.length
        ? await db.select({ id: schema.bots.id, name: schema.bots.name }).from(schema.bots).where(inArray(schema.bots.id, memberIds))
        : [];
      const nameById = new Map(memberBots.map((b) => [b.id, b.name]));
      const { listGroupRoutines, serializeRoutineWithOpts } = await import('../lib/routines.js');
      const rts = await listGroupRoutines(root.id);
      const cronRt = rts.find((r) => r.triggerType === 'cron' && r.cron);
      const serializedRt = cronRt ? await serializeRoutineWithOpts(cronRt) : null;
      const proj = root.board?.project;
      tpl = {
        id: newId('gtpl'),
        name: (body.name || `${root.title} 模板`).slice(0, 60),
        description: body.description || `来自「${root.title}」（${memberIds.length} 位成员${proj?.mode === 'relay' ? ' · 顺序接力' : ''}）`,
        mode: proj?.mode === 'relay' ? 'relay' : 'discuss',
        ...(proj?.workdir ? { workdir: proj.workdir } : {}),
        ...(proj?.sop ? { sop: proj.sop } : {}),
        ...(proj?.capabilities ? { capabilities: proj.capabilities } : {}),
        roles: memberIds.map((id) => ({ label: nameById.get(id) ?? '成员', botId: id })),
        routine: serializedRt ? { name: serializedRt.name, cron: serializedRt.cron, prompt: serializedRt.prompt, newTopic: serializedRt.newTopic } : null,
        createdAt: new Date().toISOString(),
      };
    } else {
      if (!body.name) throw Object.assign(new Error('请填写模板名称'), { statusCode: 400 });
      tpl = {
        id: newId('gtpl'),
        name: body.name,
        description: body.description || '',
        mode: body.mode ?? 'discuss',
        ...(body.workdir ? { workdir: body.workdir } : {}),
        ...(body.sop ? { sop: body.sop } : {}),
        ...(body.capabilities ? { capabilities: body.capabilities } : {}),
        roles: body.roles ?? [],
        routine: body.routine ?? null,
        createdAt: new Date().toISOString(),
      };
    }

    const cur = (await getSetting<GroupTemplate[]>(GROUP_TEMPLATES_KEY(teamId))) ?? [];
    if (cur.length >= 30) throw Object.assign(new Error('最多保存 30 个自定义模板'), { statusCode: 400 });
    await setSetting(GROUP_TEMPLATES_KEY(teamId), [tpl, ...cur]);
    return tpl;
  });

  /** 删除团队自定义产线模板 */
  app.delete<{ Params: { tid: string } }>('/api/group-templates/:tid', async (req) => {
    const { teamId } = tenant(req);
    const cur = (await getSetting<GroupTemplate[]>(GROUP_TEMPLATES_KEY(teamId))) ?? [];
    await setSetting(GROUP_TEMPLATES_KEY(teamId), cur.filter((t) => t.id !== req.params.tid));
    return { ok: true };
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

  /** 全部停止：停掉群里所有发言和派出去的任务，Bot 之间排队的交接不再继续 */
  app.post<{ Params: { id: string } }>('/api/groups/:id/stop', async (req) => {
    const c = await conversationOf(req, req.params.id);
    if (c.kind !== 'group') throw Object.assign(new Error('不是群聊'), { statusCode: 400 });
    const { stopGroup } = await import('../lib/groups.js');
    return { ok: true, ...(await stopGroup(c)) };
  });

  /** 用户直接编辑看板 */
  app.patch<{ Params: { id: string } }>('/api/groups/:id/board', async (req) => {
    const c = await conversationOf(req, req.params.id);
    if (c.kind !== 'group') throw Object.assign(new Error('不是群聊'), { statusCode: 400 });
    const b = boardBody.parse(req.body);
    const { updateBoard } = await import('../lib/groups.js');
    const now = new Date().toISOString();
    let before: BoardTask[] = [];
    const board = await updateBoard(c.id, (old) => (before = old.tasks ?? [], {
      ...old,
      goal: b.goal ?? old.goal,
      notes: b.notes ?? old.notes,
      tasks: b.tasks ? b.tasks.map((t) => ({ ...t, owner: t.owner ?? null, updatedAt: t.updatedAt ?? now })) : old.tasks,
    }));
    // 用户在看板上把任务标为完成 = 目标达成；把已完成的任务重新打开 = 只做到了一部分
    if (b.tasks) {
      const prev = new Map(before.map((t) => [t.id, t.status]));
      const changed = b.tasks.filter((t) => prev.has(t.id) && (t.status === 'done') !== (prev.get(t.id) === 'done'));
      if (changed.length) {
        const { runsOfBoardTasks, recordOutcome } = await import('../lib/outcomes.js');
        const runOf = await runsOfBoardTasks(c.id);
        for (const t of changed) await recordOutcome(runOf.get(t.id), t.status === 'done' ? 'achieved' : 'partial', 'board').catch(() => {});
      }
    }
    return board;
  });
}
