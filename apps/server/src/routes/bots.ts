import { ownedBy } from '../lib/memory-owner.js';
import { ALL_ENGINES } from '../agent/adapters/types.js';
import type { McpServerConfig } from '../db/schema.js';
import { cleanMemory, looksSensitive, MAX_CONTENT, MEMORY_CONTENT_ERROR } from '../lib/memory.js';
import { rememberMemory, updateMemory } from '../lib/memory-service.js';
import { randomBytes } from 'node:crypto';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { auditReq } from '../lib/audit.js';
import { deleteSetting, getSetting, setSetting } from '../lib/settings.js';
import { newId } from '../lib/id.js';
import { removeRoutineSchedule } from '../queue/index.js';
import { checkCron, nextRunTimes } from '../lib/cron.js';
import { createBot } from '../lib/create-bot.js';
import { adaptGrokBot } from '../lib/grok-bot-import.js';
import { fetchGrokSharePreview, parseGrokShareLink } from '../lib/grok-share-link.js';
import { readLocalGrokBots, requireLocalRosterAccess } from '../lib/grok-local-roster.js';
import { eventSourceSchema, eventSourceStatus, pollEventSource, previewEventSource } from '../lib/event-source.js';
import { createRoutine, deleteRoutine, fireRoutine, getRoutineWebhookFilter, listBotRoutines, rotateWebhookKey, routineBody, routineHistory, routinePatch, serializeRoutine, serializeRoutineWithOpts, updateRoutine, webhookKeyOf, webhookPublicBaseUrl } from '../lib/routines.js';
import { getWebhookDelivery, getWebhookDeliveryByRunId, listWebhookDeliveries, recordWebhookDelivery } from '../lib/webhook-deliveries.js';
import { formatWebhookPayload, matchesWebhookFilter, pickEventHeaders } from '../lib/webhook-rules.js';
import { enqueueWebhook } from '../lib/webhook-queue.js';
import { botOf, childOf, providerOf, requireTeamAdmin, tenant } from '../lib/tenant.js';
import { setRoutineGrants } from '../lib/routine-grants.js';
import { describeGrant, GRANT_KINDS } from '../lib/task-grants.js';
import { listFiles, replaceDir, skillDir } from '../lib/skill-files.js';
import { purgeSkill } from '../lib/skills.js';
import { toolTitle } from '../agent/tool-names.js';
import { BUILTIN_TEMPLATES, exportBot, importTemplate, templateSchema } from '../lib/templates.js';
import { sanitizeAgentModelForEngine } from '../lib/bot-health.js';
import { assertMayLoosen, clampForMember, looseningChanges, NEW_BOT_BASELINE, type GuardedBotFields } from '../lib/bot-guard.js';

const mcpServer = z.union([
  z.object({ name: z.string().min(1), type: z.literal('stdio'), command: z.string().min(1), args: z.array(z.string()).optional(), env: z.record(z.string(), z.string()).optional(), disabled: z.boolean().optional() }),
  z.object({ name: z.string().min(1), type: z.literal('http'), url: z.string().url(), headers: z.record(z.string(), z.string()).optional(), disabled: z.boolean().optional() }),
]);

/**
 * 本地命令型（stdio）MCP 会在服务器 / 本机上执行命令：新增或修改只有团队管理员能做（删除不限）。
 */
function guardStdio(req: FastifyRequest, before: McpServerConfig[] | null | undefined, after: McpServerConfig[] | undefined) {
  if (!after) return;
  const sig = (s: McpServerConfig) => (s.type === 'stdio' ? JSON.stringify([s.name, s.command, s.args ?? [], s.env ?? {}, !!s.disabled]) : '');
  const prev = new Set((before ?? []).filter((s) => s.type === 'stdio').map(sig));
  if (after.some((s) => s.type === 'stdio' && !prev.has(sig(s)))) {
    const t = tenant(req);
    if (t.teamRole !== 'owner' && t.teamRole !== 'admin') throw Object.assign(new Error('本地命令型 MCP 会在这台机器上执行命令，只有团队管理员可以添加、修改或启用'), { statusCode: 403 });
  }
}

const botBody = z.object({
  name: z.string().min(1),
  avatar: z.string().optional(),
  role: z.string().optional(),
  engine: z.enum(ALL_ENGINES).optional(),
  agentConfig: z
    .object({
      cwd: z.string().refine((v) => !v || v.startsWith('/'), '工作目录必须是绝对路径').optional(),
      model: z.string().optional(),
      reasoningEffort: z.enum(['low', 'medium', 'high', 'max']).nullish(),
      sandbox: z.enum(['read-only', 'workspace-write', 'danger-full-access']).optional(),
      cloudComputer: z.boolean().optional(),
      browserProfileId: z.string().trim().max(64).nullish(),
      deliveryLocation: z.enum(['local', 'cloud']).optional(),
      cloudDelegate: z.object({ providerId: z.string().min(1), modelId: z.string().min(1) }).nullish(),
      connectors: z.array(z.string()).nullish(),
      webSearchEnabled: z.boolean().optional(),
      oneAtATime: z.boolean().optional(),
      notifyOnUpdates: z.boolean().optional(),
      imageModel: z.object({ providerId: z.string().min(1), modelId: z.string().trim().min(1).max(120) }).nullish(),
      memoryAuxiliaryEnabled: z.boolean().optional(),
      memoryAuxiliaryModel: z.object({ providerId: z.string().min(1), modelId: z.string().trim().min(1).max(120) }).nullish(),
      fallbackModel: z.object({ providerId: z.string().min(1), modelId: z.string().trim().min(1).max(120) }).nullish(),
      mcpToolPolicy: z.record(z.string().max(120), z.enum(['allow', 'ask', 'block'])).refine((r) => Object.keys(r).length <= 500, '最多 500 个工具').nullish(),
      acpCommand: z.string().trim().max(300).optional(),
      acpArgs: z.array(z.string().max(300)).max(30).optional(),
      acpEnv: z.record(z.string().max(120), z.string().max(2000)).optional(),
    })
    .optional(),
  providerId: z.string().nullish(),
  modelId: z.string().nullish(),
  temperature: z.number().min(0).max(2).nullish(),
  maxSteps: z.number().int().min(0).optional(),
  isPrimary: z.boolean().optional(),
  approvalMode: z.enum(['ask', 'smart', 'auto']).optional(),
  approvalRules: z
    .array(z.object({ effect: z.enum(['allow', 'ask']), tool: z.string().min(1).max(100), pattern: z.string().max(300).optional() }))
    .refine((rs) => rs.filter((r) => r.effect === 'allow').length <= 20 && rs.filter((r) => r.effect === 'ask').length <= 20, '允许和询问规则各最多 20 条')
    .optional(),
  allowInstructions: z.array(z.string().max(1000)).max(20).optional(),
  blockInstructions: z.array(z.string().max(1000)).max(20).optional(),
  alwaysAllow: z.array(z.string()).optional(),
  mcpServers: z.array(mcpServer).optional(),
  enabledTools: z.array(z.string()).nullish(),
});



/** 有附带文件的技能名（模板不含这些文件） */
async function skillsWithFiles(botId: string) {
  const rows = await db.select().from(schema.skills).where(eq(schema.skills.botId, botId));
  const out: string[] = [];
  for (const s of rows) if ((await listFiles(skillDir(s.id))).length) out.push(s.name);
  return out;
}

async function clearOtherPrimary(id: string, teamId: string) {
  await db.update(schema.bots).set({ isPrimary: false }).where(and(eq(schema.bots.isPrimary, true), eq(schema.bots.teamId, teamId)));
  await db.update(schema.bots).set({ isPrimary: true }).where(eq(schema.bots.id, id));
}

/** 模板链接或分享 ID → 模板。别的 Niuma Bot 的链接只接受 https，大小有限制 */
async function templateFromLink(link: string): Promise<unknown> {
  const m = /(?:\/api\/share\/templates\/)?([A-Za-z0-9_-]{8,40})\/?$/.exec(link);
  if (!m) throw Object.assign(new Error('不是有效的模板链接或分享 ID'), { statusCode: 400 });
  const local = await getSetting<{ template: unknown }>(`tpl_share:${m[1]}`);
  if (local) return local.template;
  if (!/^https:\/\/[^/]+\/api\/share\/templates\/[A-Za-z0-9_-]+\/?$/.test(link)) throw Object.assign(new Error('找不到这个分享（可能已停止分享）'), { statusCode: 404 });
  // 不去请求本机和内网地址
  const host = new URL(link).hostname;
  if (/^(localhost|.*\.local|.*\.internal)$/i.test(host) || /^[\d.]+$|^\[|:/.test(host)) throw Object.assign(new Error('不支持这个地址'), { statusCode: 400 });
  const res = await fetch(link, { signal: AbortSignal.timeout(15_000), redirect: 'error' }).catch(() => null);
  const text = res?.ok ? await res.text() : '';
  if (!text || text.length > 2_000_000) throw Object.assign(new Error('没能读取这个模板链接'), { statusCode: 400 });
  return JSON.parse(text);
}

/** 图片模型：服务商要属于这个团队、不能是 Anthropic（它没有图片接口） */
async function checkImageModel(req: any, sel: { providerId: string; modelId: string }) {
  const p = await providerOf(req, sel.providerId);
  if (p.kind === 'anthropic') throw Object.assign(new Error('Anthropic 原生接口不提供图片生成，请选 OpenAI 或 OpenAI 兼容的服务商'), { statusCode: 400 });
}

export async function botRoutes(app: FastifyInstance) {
  // ---------- Bots ----------
  app.get('/api/bots', async (req) =>
    db.select().from(schema.bots).where(eq(schema.bots.teamId, tenant(req).teamId)).orderBy(desc(schema.bots.isPrimary), schema.bots.createdAt),
  );

  /** 侧栏用：每个 Bot + 最近对话 + 最后一条消息预览 */
  app.get('/api/bots/overview', async (req) => {
    const teamId = tenant(req).teamId;
    const rows = await db.execute(sql`
      select b.*, c.id as conv_id, c.updated_at as conv_updated_at, m.content as last_content, m.role as last_role,
        g.title as group_title, g.updated_at as group_updated_at,
        ar.conversation_id as active_conv_id, ar.conv_kind as active_conv_kind, ar.root_group_id as active_root_group_id,
        (ar.conversation_id is not null) as busy,
        exists(select 1 from approvals a join runs r on r.id = a.run_id
          where r.bot_id = b.id and r.status in ('queued','running','waiting_approval') and a.status = 'pending') as waiting,
        (select count(*)::int from notifications n
          left join conversations nc on nc.id = n.conversation_id
          where n.bot_id = b.id and n.read = false and (nc.kind is null or nc.kind <> 'group')) as unread
      from bots b
      left join lateral (select id, updated_at from conversations where bot_id = b.id and kind = 'direct' order by updated_at desc limit 1) c on true
      left join lateral (select content, role from messages where conversation_id = c.id and role <> 'tool' order by seq desc limit 1) m on true
      left join lateral (select title, updated_at from conversations where kind = 'group' and parent_conversation_id is null and members @> jsonb_build_array(b.id) order by updated_at desc limit 1) g on true
      left join lateral (
        select r.conversation_id, ac.kind as conv_kind, coalesce(ac.parent_conversation_id, ac.id) as root_group_id
        from runs r
        join conversations ac on ac.id = r.conversation_id
        where r.bot_id = b.id and r.status in ('queued','running','waiting_approval')
        order by r.created_at desc limit 1
      ) ar on true
      where b.team_id = ${teamId}
      order by coalesce(c.updated_at, g.updated_at, b.created_at) desc`);
    // 预览里去掉 markdown 符号和代码块
    const stripMd = (t: string) =>
      t
        .replace(/```[\s\S]*?(```|$)/g, ' ')
        .replace(/`([^`]*)`/g, '$1')
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/^[#>\-*\d.\s]+/gm, '')
        // 去掉强调符号，但保留单词里的下划线（snake_case 的名字不能被吃掉）
        .replace(/\*+|~~|(?<!\w)_+|_+(?!\w)/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    const endsMidWork = (content: any) => content?.role === 'tool' || (Array.isArray(content?.content) && !content.content.some((p: any) => p.type === 'text' && p.text?.trim()) && content.content.some((p: any) => p.type === 'tool-call'));
    const preview = (content: any): string => {
      const c = content?.content;
      if (typeof c === 'string') return c;
      if (!Array.isArray(c)) return '';
      const text = c.filter((p: any) => p.type === 'text').map((p: any) => p.text).join(' ');
      if (text) return text;
      const tool = c.find((p: any) => p.type === 'tool-call');
      return tool ? `正在${toolTitle(tool.toolName)}` : '';
    };
    return rows.rows.map((r: any) => {
      const directPreview = stripMd(!r.busy && endsMidWork(r.last_content) ? '没有给出最终回复（可能中途停止）' : preview(r.last_content)).slice(0, 80);
      return {
        id: r.id,
        name: r.name,
        avatar: r.avatar,
        isPrimary: r.is_primary,
        modelId: r.model_id,
        engine: r.engine,
        busy: r.busy,
        waiting: r.waiting,
        unread: r.unread,
        lastConversationId: r.conv_id,
        activeConversationId: r.active_conv_id ?? null,
        activeConversationKind: r.active_conv_kind ?? null,
        activeRootGroupId: r.active_root_group_id ?? null,
        lastActivityAt: r.conv_updated_at ?? r.group_updated_at ?? r.created_at,
        preview: directPreview,
        // 只在群里协作、没有单聊时，前端用这个群名拼本地化的说明（不在服务端写死中文）
        groupTitle: directPreview ? null : (r.group_title ?? null),
      };
    });
  });

  /** AI 同事工位聚合视图：跨群看板待办、实时活跃状态与最近学到的规矩 */
  app.get<{ Params: { id: string } }>('/api/bots/:id/workstation', async (req) => {
    const bot = await botOf(req, req.params.id);
    const [groupConvs, recentMemories, activeRuns] = await Promise.all([
      db.execute(sql`
        select c.id, c.title, c.parent_conversation_id, c.board, c.updated_at,
          coalesce(p.title, c.title) as root_title
        from conversations c
        left join conversations p on p.id = c.parent_conversation_id
        where c.kind = 'group' and c.members @> ${JSON.stringify([bot.id])}::jsonb
        order by c.updated_at desc
        limit 60
      `),
      db
        .select({
          id: schema.memories.id,
          title: schema.memories.title,
          content: schema.memories.content,
          kind: schema.memories.kind,
          source: schema.memories.source,
          updatedAt: schema.memories.updatedAt,
        })
        .from(schema.memories)
        .where(and(eq(schema.memories.botId, bot.id), eq(schema.memories.trust, 'trusted'), ownedBy(schema.memories.ownerUserId, tenant(req).userId)))
        .orderBy(desc(schema.memories.updatedAt))
        .limit(6),
      db
        .select({ id: schema.runs.id, status: schema.runs.status, conversationId: schema.runs.conversationId })
        .from(schema.runs)
        .where(and(eq(schema.runs.botId, bot.id), inArray(schema.runs.status, ['queued', 'running', 'waiting_approval'])))
        .limit(10),
    ]);

    const ORDER: Record<string, number> = { doing: 0, blocked: 1, todo: 2 };
    const tasks: {
      id: string;
      title: string;
      status: 'todo' | 'doing' | 'blocked';
      result?: string;
      updatedAt: string;
      conversationId: string;
      rootGroupId: string;
      groupTitle: string;
      topicTitle: string | null;
    }[] = [];

    for (const row of groupConvs.rows as any[]) {
      const board = row.board as schema.GroupBoard | null;
      if (!Array.isArray(board?.tasks)) continue;
      const rootGroupId = (row.parent_conversation_id ?? row.id) as string;
      const isTopic = !!row.parent_conversation_id;
      for (const t of board.tasks) {
        const owner = t.owner?.trim().replace(/^@/, '');
        if (!owner || (owner !== bot.id && owner !== bot.name) || t.status === 'done') continue;
        tasks.push({
          id: t.id,
          title: t.title,
          status: t.status,
          result: t.result,
          updatedAt: t.updatedAt ?? row.updated_at,
          conversationId: row.id as string,
          rootGroupId,
          groupTitle: row.root_title as string,
          topicTitle: isTopic ? (row.title as string) : null,
        });
      }
    }
    tasks.sort((a, b) => (ORDER[a.status] ?? 9) - (ORDER[b.status] ?? 9) || +new Date(b.updatedAt) - +new Date(a.updatedAt));

    return {
      activeRuns: activeRuns.length,
      waitingApproval: activeRuns.some((r) => r.status === 'waiting_approval'),
      tasks: tasks.slice(0, 12),
      recentMemories,
    };
  });

  app.get<{ Params: { id: string } }>('/api/bots/:id', async (req) => botOf(req, req.params.id));

  app.post('/api/bots', async (req) => {
    const b = botBody.parse(req.body);
    const { teamId, teamRole } = tenant(req);
    guardStdio(req, [], b.mcpServers as McpServerConfig[] | undefined);
    assertMayLoosen(teamRole, NEW_BOT_BASELINE, b as GuardedBotFields);
    if (b.providerId) await providerOf(req, b.providerId);
    if (b.agentConfig?.cloudDelegate) await providerOf(req, b.agentConfig.cloudDelegate.providerId);
    if (b.agentConfig?.imageModel) await checkImageModel(req, b.agentConfig.imageModel);
    if (b.agentConfig?.fallbackModel) await providerOf(req, b.agentConfig.fallbackModel.providerId);
    if (b.agentConfig?.memoryAuxiliaryModel) {
      const p = await providerOf(req, b.agentConfig.memoryAuxiliaryModel.providerId);
      if (!p.models.includes(b.agentConfig.memoryAuxiliaryModel.modelId)) throw Object.assign(new Error('辅助模型未登记在该服务商中'), { statusCode: 400 });
    }
    const { bot } = await createBot(teamId, b);
    await auditReq(req, { action: 'bot.create', target: { type: 'bot', id: bot.id }, summary: `创建 Bot「${bot.name}」` });
    return bot;
  });

  // ---------- 模板：导出 / 导入 / 内置 ----------
  app.get('/api/templates', async () => BUILTIN_TEMPLATES.map(({ id, name, avatar, summary, role, engine, skills, routines }) => ({ id, name, avatar, summary, role, engine, skills: skills.length, routines: routines.length })));

  app.get<{ Params: { id: string }; Querystring: { memories?: string } }>('/api/bots/:id/export', async (req, reply) => {
    const bot = await botOf(req, req.params.id);
    const t = await exportBot(bot.id, { ownerUserId: tenant(req).userId, memories: req.query.memories === '1' });
    await auditReq(req, { action: 'bot.export', target: { type: 'bot', id: bot.id }, summary: `导出 Bot「${bot.name}」为模板${req.query.memories === '1' ? '（含记忆）' : ''}` });
    reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`${bot.name}.openbot.json`)}`);
    // 模板只含技能文字，附带的文件不会导出
    const withFiles = await skillsWithFiles(bot.id);
    if (withFiles.length) reply.header('x-openbot-note', encodeURIComponent(`技能 ${withFiles.join('、')} 的附带文件不包含在模板里`));
    return t;
  });

  // ---------- 模板分享链接 ----------
  /** 生成（或更新）分享链接：保存一份当时的模板快照，不含密钥；默认不含记忆 */
  app.post<{ Params: { id: string } }>('/api/bots/:id/share-template', async (req) => {
    const bot = await botOf(req, req.params.id);
    const b = z.object({ memories: z.boolean().default(false) }).parse(req.body ?? {});
    const t = await exportBot(bot.id, { memories: b.memories, ownerUserId: tenant(req).userId });
    const old = await getSetting<{ token: string }>(`tpl_share_bot:${bot.id}`);
    const token = old?.token ?? randomBytes(9).toString('base64url');
    await setSetting(`tpl_share:${token}`, { template: t, botId: bot.id, teamId: bot.teamId, updatedAt: new Date().toISOString() });
    await setSetting(`tpl_share_bot:${bot.id}`, { token, memories: b.memories });
    await auditReq(req, { action: 'bot.share', target: { type: 'bot', id: bot.id }, summary: `${old ? '更新' : '生成'} Bot「${bot.name}」的模板分享链接${b.memories ? '（含记忆）' : ''}` });
    const withFiles = await skillsWithFiles(bot.id);
    return { token, path: `/api/share/templates/${token}`, memories: b.memories, ...(withFiles.length ? { note: `技能 ${withFiles.join('、')} 的附带文件不包含在模板里` } : {}) };
  });
  /** 公开：任何拿到链接的人都能读（不需要登录；模板里没有密钥） */
  app.get<{ Params: { token: string } }>('/api/share/templates/:token', async (req, reply) => {
    const s = await getSetting<{ template: unknown }>(`tpl_share:${req.params.token}`);
    if (!s) return reply.code(404).send({ error: '这个模板已停止分享' });
    reply.header('access-control-allow-origin', '*');
    return s.template;
  });
  app.get<{ Params: { id: string } }>('/api/bots/:id/share-template', async (req) => {
    const bot = await botOf(req, req.params.id);
    const s = await getSetting<{ token: string; memories: boolean }>(`tpl_share_bot:${bot.id}`);
    return s ? { token: s.token, path: `/api/share/templates/${s.token}`, memories: s.memories } : null;
  });
  app.delete<{ Params: { id: string } }>('/api/bots/:id/share-template', async (req) => {
    const bot = await botOf(req, req.params.id);
    const s = await getSetting<{ token: string }>(`tpl_share_bot:${bot.id}`);
    if (s) {
      await deleteSetting(`tpl_share:${s.token}`);
      await deleteSetting(`tpl_share_bot:${bot.id}`);
      await auditReq(req, { action: 'bot.share', target: { type: 'bot', id: bot.id }, summary: `停止分享 Bot「${bot.name}」的模板` });
    }
    return { ok: true };
  });

  // ---------- 从其他 AI 助手导入记忆 ----------
  app.post<{ Params: { id: string } }>('/api/bots/:id/memories/import', async (req) => {
    const bot = await botOf(req, req.params.id);
    const b = z.object({ items: z.array(z.string().trim().min(2).max(2000)).min(1).max(200) }).parse(req.body);
    const have = new Set((await db.select({ content: schema.memories.content }).from(schema.memories).where(and(eq(schema.memories.botId, bot.id), ownedBy(schema.memories.ownerUserId, tenant(req).userId)))).map((m) => m.content));
    const fresh = [...new Set(b.items)].filter((x) => !have.has(x));
    if (fresh.length) await db.insert(schema.memories).values(fresh.map((content) => ({ id: newId('mem'), botId: bot.id, content, ownerUserId: tenant(req).userId, source: 'user' as const })));
    await auditReq(req, { action: 'memory.import', target: { type: 'bot', id: bot.id }, summary: `给「${bot.name}」导入 ${fresh.length} 条记忆` });
    return { added: fresh.length, skipped: b.items.length - fresh.length };
  });

  app.post('/api/bots/import/grok-local', async (req, reply) => {
    requireLocalRosterAccess(req);
    reply.header('Cache-Control', 'no-store');
    return (await readLocalGrokBots()).map(({ id, name }) => ({ id, name }));
  });

  app.post('/api/bots/import', async (req) => {
    const b = z
      .object({ templateId: z.string().optional(), template: z.unknown().optional(), grokBotId: z.string().min(1).max(128).optional(), link: z.string().trim().optional(), name: z.string().optional(), providerId: z.string().nullish(), modelId: z.string().nullish() })
      .parse(req.body);
    const { teamId } = tenant(req);
    if (b.grokBotId) {
      requireLocalRosterAccess(req);
      if (b.link || b.templateId || b.template !== undefined) throw Object.assign(new Error('请只选择一个导入来源'), { statusCode: 400 });
      const bot = (await readLocalGrokBots()).find(({ id }) => id === b.grokBotId);
      if (!bot) throw Object.assign(new Error('这个 Bot 已不在当前本地名单中，请重新读取名单'), { statusCode: 404 });
      b.template = { source: 'grok-bot-roster', name: bot.name, title: bot.title, description: bot.description };
    }
    const grokShareId = b.link ? parseGrokShareLink(b.link) : null;
    if (b.link) b.template = grokShareId ? await fetchGrokSharePreview(grokShareId) : await templateFromLink(b.link);
    let t;
    let migrationNotes: string[] = [];
    if (b.templateId) {
      t = BUILTIN_TEMPLATES.find((x) => x.id === b.templateId);
      if (!t) throw Object.assign(new Error('模板不存在'), { statusCode: 404 });
    } else {
      const parsed = templateSchema.safeParse(b.template);
      if (parsed.success) {
        t = parsed.data;
      } else {
        const grok = (!b.link || grokShareId) && adaptGrokBot(b.template);
        if (!grok) throw Object.assign(new Error(`不是有效的 Niuma Bot 模板或 Grok Bot 数据：${parsed.error.issues[0]?.path.join('.')} ${parsed.error.issues[0]?.message}`), { statusCode: 400 });
        t = grok.template;
        migrationNotes = grok.notes;
      }
    }
    if (b.providerId) await providerOf(req, b.providerId);
    // 普通成员导入的模板（可能来自网上的分享链接）：放宽安全边界的设置先关掉
    const role = tenant(req).teamRole;
    if (role !== 'owner' && role !== 'admin') {
      const c = clampForMember(t as GuardedBotFields);
      t = c.value as typeof t;
      migrationNotes = [...migrationNotes, ...c.notes];
    }
    const count = await db.$count(schema.bots, eq(schema.bots.teamId, teamId));
    const r = await importTemplate(teamId, t, { ...b, ownerUserId: tenant(req).userId });
    if (count === 0) await clearOtherPrimary(r.botId, teamId);
    const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, r.botId));
    await auditReq(req, { action: 'bot.import', target: { type: 'bot', id: bot.id }, summary: `从模板「${t.name}」创建 Bot「${bot.name}」` });
    return { bot, ...r, notes: [...migrationNotes, ...r.notes] };
  });

  app.patch<{ Params: { id: string } }>('/api/bots/:id', async (req) => {
    const current = await botOf(req, req.params.id);
    const b = botBody.partial().parse(req.body);
    guardStdio(req, current.mcpServers, b.mcpServers as McpServerConfig[] | undefined);
    assertMayLoosen(tenant(req).teamRole, current as GuardedBotFields, b as GuardedBotFields);
    // 放宽安全边界的改动（管理员做的）记进审计日志
    const loosened = looseningChanges(current as GuardedBotFields, b as GuardedBotFields);
    const nextEngine = b.engine ?? current.engine;
    if (b.providerId && (nextEngine === 'model' || b.providerId !== current.providerId)) await providerOf(req, b.providerId);
    if (b.agentConfig?.cloudDelegate && (b.agentConfig.cloudDelegate.providerId !== current.agentConfig.cloudDelegate?.providerId || b.agentConfig.cloudDelegate.modelId !== current.agentConfig.cloudDelegate?.modelId)) {
      await providerOf(req, b.agentConfig.cloudDelegate.providerId);
    }
    if (b.agentConfig?.imageModel) await checkImageModel(req, b.agentConfig.imageModel);
    if (b.agentConfig?.fallbackModel) await providerOf(req, b.agentConfig.fallbackModel.providerId);
    if (b.agentConfig?.memoryAuxiliaryModel) {
      const p = await providerOf(req, b.agentConfig.memoryAuxiliaryModel.providerId);
      if (!p.models.includes(b.agentConfig.memoryAuxiliaryModel.modelId)) throw Object.assign(new Error('辅助模型未登记在该服务商中'), { statusCode: 400 });
    }
    const { isPrimary, ...rest } = b;
    // 切换引擎或更新模型时，自动清洗明显跨引擎残留的 agentConfig.model（例如 claude-code 残留 gpt-*）
    const engineChanged = b.engine !== undefined && b.engine !== current.engine;
    if (engineChanged || b.agentConfig !== undefined) {
      const mergedCfg = { ...(current.agentConfig ?? {}), ...(b.agentConfig ?? {}) };
      const explicitModel = b.agentConfig?.model;
      const rawModel = engineChanged && explicitModel === undefined ? undefined : mergedCfg.model;
      const cleanedModel = sanitizeAgentModelForEngine(nextEngine, rawModel);
      if (cleanedModel !== mergedCfg.model) {
        if (cleanedModel === undefined) delete mergedCfg.model;
        else mergedCfg.model = cleanedModel;
        (rest as any).agentConfig = mergedCfg;
      }
    }
    if (Object.keys(rest).length) await db.update(schema.bots).set(rest as any).where(eq(schema.bots.id, req.params.id));
    if (isPrimary) await clearOtherPrimary(req.params.id, tenant(req).teamId);
    const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, req.params.id));
    if (loosened.length) await auditReq(req, { action: 'bot.loosen', target: { type: 'bot', id: bot.id }, summary: `放宽 Bot「${bot.name}」的安全设置：${loosened.join('、')}`, detail: { changes: loosened } });
    return bot;
  });

  app.delete<{ Params: { id: string } }>('/api/bots/:id', async (req) => {
    const gone = await botOf(req, req.params.id);
    await auditReq(req, { action: 'bot.delete', target: { type: 'bot', id: gone.id }, summary: `删除 Bot「${gone.name}」` });
    const rs = await db.select().from(schema.routines).where(eq(schema.routines.botId, req.params.id));
    await Promise.all(rs.map((r) => removeRoutineSchedule(r.id)));
    const sk = await db.select({ id: schema.skills.id }).from(schema.skills).where(eq(schema.skills.botId, req.params.id));
    await Promise.all(sk.map((x) => purgeSkill(x.id).catch(() => {})));
    await db.delete(schema.bots).where(eq(schema.bots.id, req.params.id));
    return { ok: true };
  });

  /** 预览审批判断：某个工具调用会被直接执行还是需要确认 */
  app.post<{ Params: { id: string } }>('/api/bots/:id/approval-check', async (req) => {
    const bot = await botOf(req, req.params.id);
    const b = z.object({ tool: z.string(), input: z.unknown(), labels: z.record(z.string(), z.string()).optional() }).parse(req.body);
    const { decide } = await import('../lib/policy.js');
    return decide(bot, b.tool, b.input, b.labels ? new Map(Object.entries(b.labels)) : undefined);
  });

  /** 审批的效果：最近 N 天弹了多少卡片、批了多少，按原因分类；总是被批准的那几类单独列出来。
   *  给调审批策略用（界面上不显示：卡片总被批准是策略的问题，不该让用户去补规则） */
  app.get<{ Params: { id: string }; Querystring: { days?: string } }>('/api/bots/:id/approval-stats', async (req) => {
    await botOf(req, req.params.id);
    const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
    const rows = await db
      .select({ toolName: schema.approvals.toolName, status: schema.approvals.status, reason: schema.approvals.reason })
      .from(schema.approvals)
      .where(and(eq(schema.approvals.botId, req.params.id), sql`${schema.approvals.createdAt} > now() - make_interval(days => ${days})`));
    const { summarizeApprovals } = await import('../lib/approval-stats.js');
    return { days, ...summarizeApprovals(rows) };
  });

  app.get<{ Params: { id: string } }>('/api/bots/:id/memory-model', async req => {
    const bot = await botOf(req, req.params.id);
    return (await import('../lib/memory-auxiliary.js')).memoryAuxiliaryStatus(bot);
  });

  // ---------- 记忆 ----------
  app.get<{ Params: { id: string } }>('/api/bots/:id/memories', async (req) => {
    await botOf(req, req.params.id);
    return db.select().from(schema.memories).where(and(eq(schema.memories.botId, req.params.id), ownedBy(schema.memories.ownerUserId, tenant(req).userId))).orderBy(desc(schema.memories.updatedAt));
  });
  app.post<{ Params: { id: string } }>('/api/bots/:id/memories', async (req) => {
    const bot = await botOf(req, req.params.id);
    const b = z.object({ content: z.string().min(1).max(MAX_CONTENT), kind: z.enum(['user', 'feedback', 'project', 'reference']).optional(), title: z.string().max(100).optional() }).parse(req.body);
    const res = await rememberMemory({ botId: bot.id, teamId: bot.teamId, ownerUserId: tenant(req).userId, source: 'user' }, { content: b.content, title: b.title, type: b.kind, ttlDays: 0 });
    if (!res.ok) throw Object.assign(new Error(res.error), { statusCode: 400 });
    const [m] = await db.select().from(schema.memories).where(and(eq(schema.memories.id, res.id), eq(schema.memories.botId, bot.id)));
    return m;
  });
  /** 手动整理记忆：合并重复、清掉过时的（手动添加的不动）；改动写进审计日志 */
  app.post<{ Params: { id: string } }>('/api/bots/:id/memories/consolidate', async (req) => {
    const bot = await botOf(req, req.params.id);
    const { consolidateMemories } = await import('../lib/memory-consolidate.js');
    return consolidateMemories(bot, { manual: true, ownerUserId: tenant(req).userId });
  });
  /** 用户确认一条「读过外部内容之后写的」记忆，从此生效（支持顺手编辑正文或标题后生效） */
  app.post<{ Params: { mid: string } }>('/api/memories/:mid/approve', async (req, reply) => {
    const existing = await childOf(req, schema.memories, req.params.mid, '记忆');
    const body = z.object({ content: z.string().optional(), title: z.string().optional() }).parse(req.body ?? {});
    if (body.content !== undefined || body.title !== undefined) {
      const clean = cleanMemory({ content: body.content ?? existing.content, title: body.title ?? existing.title, kind: existing.kind });
      if (!clean) return reply.code(400).send({ error: MEMORY_CONTENT_ERROR });
      if (looksSensitive(clean.content)) return reply.code(400).send({ error: '看起来包含密码或密钥，不能写进长期记忆' });
      const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, existing.botId));
      const res = await updateMemory({ botId: existing.botId, teamId: bot.teamId, ownerUserId: tenant(req).userId, source: 'user' }, { id: existing.id, content: clean.content, title: clean.title, expectedVersion: existing.version });
      if (!res.ok) return reply.code(409).send({ error: res.error });
      await db.update(schema.memories).set({ trust: 'trusted', trustNote: null }).where(eq(schema.memories.id, req.params.mid));
    } else {
      await db.update(schema.memories).set({ trust: 'trusted', trustNote: null, updatedAt: new Date() }).where(eq(schema.memories.id, req.params.mid));
    }
    return { ok: true };
  });
  app.delete<{ Params: { mid: string } }>('/api/memories/:mid', async (req) => {
    const m = await childOf(req, schema.memories, req.params.mid, '记忆');
    await db.delete(schema.memories).where(eq(schema.memories.id, req.params.mid));
    await (await import('../lib/memory-context-store.js')).purgeMemoryContextReferences(m.id);
    // 用户自己删除 = 真的忘记：回收站里这条记忆的副本一并清掉
    const { purgeTrash } = await import('../lib/memory-trash.js');
    await purgeTrash(m.botId, m.id).catch(() => {});
    return { ok: true };
  });
  /** 回收站：最近 7 天被自动整理、复盘、文件回写改写或删除的记忆（原文），想找回的话自己再添加一条 */
  app.get<{ Params: { id: string } }>('/api/bots/:id/memories/trash', async (req) => {
    await botOf(req, req.params.id);
    const { listTrash } = await import('../lib/memory-trash.js');
    return listTrash(req.params.id, tenant(req).userId);
  });
  /** 把一条 Bot 私有记忆一键提升为全团队共享共识 */
  app.post<{ Params: { mid: string } }>('/api/memories/:mid/promote', async (req) => {
    const m = await childOf(req, schema.memories, req.params.mid, '记忆');
    const { teamId } = tenant(req);
    const existing = await db.select().from(schema.teamMemories).where(eq(schema.teamMemories.teamId, teamId));
    const dup = existing.find((x) => x.content.trim() === m.content.trim());
    if (dup) return { ...dup, existed: true };
    const [created] = await db
      .insert(schema.teamMemories)
      .values({ id: newId('tmem'), teamId, content: m.content, title: m.title, kind: m.kind })
      .returning();
    return { ...created, existed: false };
  });

  // ---------------- 团队共享记忆（全团队所有 Bot 只读共享） ----------------
  app.get('/api/team-memories', async (req) => {
    const { teamId } = tenant(req);
    return db.select().from(schema.teamMemories).where(eq(schema.teamMemories.teamId, teamId)).orderBy(desc(schema.teamMemories.updatedAt));
  });
  app.post('/api/team-memories', async (req) => {
    const { teamId } = tenant(req);
    const body = z.object({ content: z.string().min(1), kind: z.enum(['user', 'feedback', 'project', 'reference']).optional(), title: z.string().optional() }).parse(req.body);
    const clean = cleanMemory(body);
    if (!clean) throw Object.assign(new Error(MEMORY_CONTENT_ERROR), { statusCode: 400 });
    if (looksSensitive(clean.content)) throw Object.assign(new Error('看起来包含密码或密钥，请存进保险箱而不是共享记忆'), { statusCode: 400 });
    const existing = await db.select().from(schema.teamMemories).where(eq(schema.teamMemories.teamId, teamId));
    const dup = existing.find((x) => x.content.trim() === clean.content);
    if (dup) return dup;
    const [m] = await db
      .insert(schema.teamMemories)
      .values({ id: newId('tmem'), teamId, content: clean.content, title: clean.title, kind: clean.kind })
      .returning();
    return m;
  });
  app.patch<{ Params: { mid: string } }>('/api/team-memories/:mid', async (req) => {
    const { teamId } = tenant(req);
    const body = z.object({ content: z.string().min(1), kind: z.enum(['user', 'feedback', 'project', 'reference']).nullable().optional(), title: z.string().nullable().optional() }).parse(req.body);
    const clean = cleanMemory({ content: body.content, kind: body.kind ?? undefined, title: body.title ?? undefined });
    if (!clean) throw Object.assign(new Error(MEMORY_CONTENT_ERROR), { statusCode: 400 });
    if (looksSensitive(clean.content)) throw Object.assign(new Error('看起来包含密码或密钥，请存进保险箱而不是共享记忆'), { statusCode: 400 });
    const [updated] = await db
      .update(schema.teamMemories)
      .set({ content: clean.content, title: clean.title, kind: clean.kind, embedding: null, updatedAt: new Date() })
      .where(and(eq(schema.teamMemories.id, req.params.mid), eq(schema.teamMemories.teamId, teamId)))
      .returning();
    if (!updated) throw Object.assign(new Error('团队共享记忆不存在'), { statusCode: 404 });
    return updated;
  });
  app.delete<{ Params: { mid: string } }>('/api/team-memories/:mid', async (req) => {
    const { teamId } = tenant(req);
    const removed = await db.delete(schema.teamMemories).where(and(eq(schema.teamMemories.id, req.params.mid), eq(schema.teamMemories.teamId, teamId))).returning({ id: schema.teamMemories.id });
    if (removed.length) await (await import('../lib/memory-context-store.js')).purgeMemoryContextReferences(req.params.mid);
    return { ok: true };
  });

  // ---------- MCP：测试连接（列出工具） ----------
  app.post<{ Params: { id: string } }>('/api/bots/:id/mcp/test', async (req) => {
    const bot = await botOf(req, req.params.id);
    const { server } = z.object({ server: mcpServer }).parse(req.body);
    // 本地命令会在这台机器上执行：只有管理员能测
    guardStdio(req, [], [{ ...server, disabled: false } as McpServerConfig]);
    const { probeMcpServer } = await import('../agent/tools/mcp.js');
    return probeMcpServer(bot.teamId, server as McpServerConfig);
  });

  /** Bot 的专属邮箱地址（团队连了邮箱才有） */
  app.get<{ Params: { id: string } }>('/api/bots/:id/email', async (req) => {
    const bot = await botOf(req, req.params.id);
    const { botEmailAddress } = await import('../lib/bot-email.js');
    return { address: await botEmailAddress(bot.teamId, bot.id) };
  });

  // ---------- 定时任务 ----------
  const withWebhook = serializeRoutine;

  /** 全团队自动化总览（汇总所有 Bot 与协作群的定时/触发任务） */
  app.get('/api/routines', async (req) => {
    const { teamId } = tenant(req);
    const rows = await db
      .select({
        routine: schema.routines,
        botName: schema.bots.name,
        botAvatar: schema.bots.avatar,
        convKind: schema.conversations.kind,
        convTitle: schema.conversations.title,
        convParentId: schema.conversations.parentConversationId,
      })
      .from(schema.routines)
      .innerJoin(schema.bots, eq(schema.bots.id, schema.routines.botId))
      .leftJoin(schema.conversations, eq(schema.conversations.id, schema.routines.conversationId))
      .where(eq(schema.bots.teamId, teamId))
      .orderBy(desc(schema.routines.enabled), desc(schema.routines.createdAt));

    const rids = rows.map((x) => x.routine.id);
    const lastByRoutine = new Map<string, { status: string; error: string | null }>();
    if (rids.length) {
      const recentRuns = await db
        .select({ routineId: schema.runs.routineId, status: schema.runs.status, error: schema.runs.error })
        .from(schema.runs)
        .where(inArray(schema.runs.routineId, rids))
        .orderBy(desc(schema.runs.createdAt))
        .limit(Math.min(rids.length * 4, 200));
      for (const rr of recentRuns) {
        if (rr.routineId && !lastByRoutine.has(rr.routineId)) {
          lastByRoutine.set(rr.routineId, { status: rr.status, error: rr.error });
        }
      }
    }

    return Promise.all(
      rows.map(async (x) => {
        const base = await serializeRoutineWithOpts(x.routine);
        const isGroup = x.convKind === 'group' && !!x.routine.conversationId;
        const last = lastByRoutine.get(x.routine.id);
        return {
          ...base,
          targetKind: isGroup ? ('group' as const) : ('bot' as const),
          targetId: isGroup ? (x.convParentId ?? x.routine.conversationId!) : x.routine.botId,
          targetName: isGroup ? (x.convTitle || '未命名群聊') : x.botName,
          targetAvatar: isGroup ? null : x.botAvatar,
          lastStatus: last?.status ?? null,
          lastError: last?.error ?? null,
        };
      }),
    );
  });

  /** 条件触发：试跑一次（不触发、不改状态），看看查到什么、哪些符合条件 */
  app.post('/api/routines/event-source/preview', async (req, reply) => {
    const { eventSource } = z.object({ eventSource: eventSourceSchema }).parse(req.body);
    const { teamId } = tenant(req);
    try {
      return { ok: true, ...(await previewEventSource(teamId, eventSource)) };
    } catch (e: any) {
      return reply.code(200).send({ ok: false, error: String(e?.message ?? e).slice(0, 300) });
    }
  });
  /** 条件触发：现在就检查一次（真的会触发）和最近一次检查的情况 */
  app.post<{ Params: { rid: string } }>('/api/routines/:rid/poll', async (req, reply) => {
    const r = await childOf(req, schema.routines, req.params.rid, '定时任务');
    if (r.triggerType !== 'event_source') return reply.code(400).send({ error: '只有条件触发可以这样检查' });
    await pollEventSource(r, { force: true });
    return eventSourceStatus(r.id);
  });
  app.get<{ Params: { rid: string } }>('/api/routines/:rid/event-status', async (req) => {
    const r = await childOf(req, schema.routines, req.params.rid, '定时任务');
    return eventSourceStatus(r.id);
  });
  /** 编辑时实时检查：表达式对不对、间隔够不够，接下来几次什么时候跑 */
  app.post('/api/routines/preview', async (req) => {
    const b = z.object({ cron: z.string().max(200), timezone: z.string().max(64).default('Asia/Shanghai') }).parse(req.body);
    try {
      checkCron(b.cron, b.timezone);
    } catch (e: any) {
      return { ok: false, error: e.message as string, next: [] };
    }
    return { ok: true, next: nextRunTimes(b.cron, b.timezone, 3) };
  });
  app.get<{ Params: { id: string } }>('/api/bots/:id/routines', async (req) => {
    await botOf(req, req.params.id);
    const rows = await listBotRoutines(req.params.id);
    return Promise.all(rows.map((r) => serializeRoutineWithOpts(r)));
  });
  app.post<{ Params: { id: string } }>('/api/bots/:id/routines', async (req) => {
    await botOf(req, req.params.id);
    return serializeRoutineWithOpts(await createRoutine(req.params.id, routineBody.parse(req.body)));
  });
  app.patch<{ Params: { rid: string } }>('/api/routines/:rid', async (req) => {
    const r = await childOf(req, schema.routines, req.params.rid, '定时任务');
    return serializeRoutineWithOpts(await updateRoutine(r, routinePatch.parse(req.body)));
  });
  /** 常驻授权：定时任务没人在场时，用户事先批准的范围（见 lib/routine-grants.ts）。只有团队管理员能改，Bot 改不了 */
  app.get<{ Params: { rid: string } }>('/api/routines/:rid/grants', async (req) => {
    const r = await childOf(req, schema.routines, req.params.rid, '定时任务');
    return { kinds: GRANT_KINDS, grants: (r.grants ?? []).map((g) => ({ ...g, text: describeGrant(g) })) };
  });
  app.put<{ Params: { rid: string } }>('/api/routines/:rid/grants', async (req) => {
    requireTeamAdmin(req);
    const r = await childOf(req, schema.routines, req.params.rid, '定时任务');
    const grants = await setRoutineGrants(r, (req.body as any)?.grants);
    await auditReq(req, { action: 'routine.grants', target: { type: 'routine', id: r.id }, summary: `${grants.length ? '设置' : '清空'}定时任务「${r.name}」的常驻授权`, detail: { grants } });
    return { grants: grants.map((g) => ({ ...g, text: describeGrant(g) })) };
  });
  app.delete<{ Params: { rid: string } }>('/api/routines/:rid', async (req) => {
    await childOf(req, schema.routines, req.params.rid, '定时任务');
    await deleteRoutine(req.params.rid);
    return { ok: true };
  });
  /** 测试或重试：立即运行一次（带 retryRunId 时留在原对话并恢复原 Webhook/事件数据） */
  app.post<{ Params: { rid: string }; Body: { retryRunId?: string } | null }>('/api/routines/:rid/run', async (req) => {
    const r = await childOf(req, schema.routines, req.params.rid, '定时任务');
    const retryRunId = typeof req.body?.retryRunId === 'string' ? req.body.retryRunId.trim() : '';
    if (!retryRunId) return fireRoutine(r, { source: 'test' });

    const [failedRun] = await db
      .select()
      .from(schema.runs)
      .where(and(eq(schema.runs.id, retryRunId), eq(schema.runs.routineId, r.id)));
    if (!failedRun) return fireRoutine(r, { source: 'test' });

    const source: 'test' | 'webhook' | 'email' | 'github' | 'event' =
      r.triggerType === 'webhook' ? 'webhook' : r.triggerType === 'email' ? 'email' : r.triggerType === 'github' ? 'github' : r.triggerType === 'event_source' ? 'event' : 'test';
    let extra: string | undefined;
    let delivery: Awaited<ReturnType<typeof getWebhookDeliveryByRunId>> = null;

    if (r.triggerType === 'webhook') {
      delivery = await getWebhookDeliveryByRunId(r.id, retryRunId);
      if (delivery) {
        const rawBody = delivery.replayBody ?? delivery.bodyPreview ?? '';
        extra = formatWebhookPayload(delivery.headers, rawBody);
      }
    }
    // 兜底（Redis 投递日志过期，或邮件/GitHub/条件触发任务）：从原对话失败前的触发消息里提取 --- 后面的原始事件载荷
    if (!extra && failedRun.conversationId) {
      const userMsgs = await db
        .select({ content: schema.messages.content, createdAt: schema.messages.createdAt })
        .from(schema.messages)
        .where(and(eq(schema.messages.conversationId, failedRun.conversationId), eq(schema.messages.role, 'user')))
        .orderBy(desc(schema.messages.seq))
        .limit(10);
      const cutoff = failedRun.createdAt.getTime() + 5_000;
      const picked = userMsgs.find((m) => m.createdAt.getTime() <= cutoff) ?? userMsgs[0];
      const c: any = (picked?.content as any)?.content;
      const rawText = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p: any) => p?.type === 'text').map((p: any) => p.text).join('\n') : '';
      const sep = rawText.indexOf('\n\n---\n');
      if (sep >= 0) extra = rawText.slice(sep + '\n\n---\n'.length);
    }

    const res = await fireRoutine(r, { source, extra, conversationId: failedRun.conversationId });
    if (r.triggerType === 'webhook' && delivery) {
      const rawBody = delivery.replayBody ?? delivery.bodyPreview ?? '';
      await recordWebhookDelivery(r.id, {
        status: 200,
        outcome: 'triggered',
        runId: res.runId,
        conversationId: res.conversationId,
        reason: `重试 ${retryRunId}`,
        headers: delivery.headers,
        rawBody,
      });
    }
    return res;
  });
  /** 最近 20 次运行记录 */
  app.get<{ Params: { rid: string } }>('/api/routines/:rid/runs', async (req) => {
    await childOf(req, schema.routines, req.params.rid, '定时任务');
    return routineHistory(req.params.rid);
  });
  /** Webhook 的地址、公网基址、密钥和前置过滤配置（只有团队成员能看） */
  app.get<{ Params: { rid: string } }>('/api/routines/:rid/webhook', async (req) => {
    const r = await childOf(req, schema.routines, req.params.rid, '定时任务');
    if (r.triggerType !== 'webhook') throw Object.assign(new Error('这个定时任务不是 Webhook 触发'), { statusCode: 400 });
    return {
      path: `/api/webhooks/routines/${r.id}`,
      publicUrl: webhookPublicBaseUrl(),
      key: webhookKeyOf(r) ?? (await rotateWebhookKey(r)),
      filter: await getRoutineWebhookFilter(r.id),
    };
  });
  app.post<{ Params: { rid: string } }>('/api/routines/:rid/webhook/rotate', async (req) => {
    const r = await childOf(req, schema.routines, req.params.rid, '定时任务');
    if (r.triggerType !== 'webhook') throw Object.assign(new Error('这个定时任务不是 Webhook 触发'), { statusCode: 400 });
    return {
      path: `/api/webhooks/routines/${r.id}`,
      publicUrl: webhookPublicBaseUrl(),
      key: await rotateWebhookKey(r),
      filter: await getRoutineWebhookFilter(r.id),
    };
  });
  /** 最近 20 条 Webhook 投递日志（含过滤、去重、排队、失败记录） */
  app.get<{ Params: { rid: string } }>('/api/routines/:rid/webhook/deliveries', async (req) => {
    const r = await childOf(req, schema.routines, req.params.rid, '定时任务');
    if (r.triggerType !== 'webhook') throw Object.assign(new Error('这个定时任务不是 Webhook 触发'), { statusCode: 400 });
    return listWebhookDeliveries(r.id);
  });
  /** 模拟发送带自定义 Payload 的 Webhook（用于页面内调试过滤规则和提示词） */
  app.post<{ Params: { rid: string }; Body: { body?: unknown; headers?: Record<string, string>; bypassFilter?: boolean } }>('/api/routines/:rid/webhook/test', async (req, reply) => {
    const r = await childOf(req, schema.routines, req.params.rid, '定时任务');
    if (r.triggerType !== 'webhook') throw Object.assign(new Error('这个定时任务不是 Webhook 触发'), { statusCode: 400 });
    const rawBody = req.body?.body === undefined || req.body?.body === null
      ? ''
      : typeof req.body.body === 'string'
        ? req.body.body
        : JSON.stringify(req.body.body, null, 2);
    const headers: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(req.body?.headers ?? {})) headers[k.toLowerCase()] = v;
    const safeHeaders = pickEventHeaders(headers);
    if (!req.body?.bypassFilter) {
      const match = matchesWebhookFilter(await getRoutineWebhookFilter(r.id), headers, rawBody);
      if (!match.matched) {
        await recordWebhookDelivery(r.id, { status: 200, outcome: 'ignored', reason: `测试未命中过滤：${match.reason}`, headers: safeHeaders, rawBody });
        return { ok: true, ignored: true, reason: match.reason };
      }
    }
    const extra = formatWebhookPayload(headers, rawBody);
    try {
      const res = await fireRoutine(r, { source: 'webhook', extra });
      await recordWebhookDelivery(r.id, { status: 200, outcome: 'triggered', runId: res.runId, conversationId: res.conversationId, reason: '手动模拟测试', headers: safeHeaders, rawBody });
      return { ok: true, runId: res.runId, conversationId: res.conversationId };
    } catch (e: any) {
      if (e.statusCode === 409 && (await enqueueWebhook(r.id, extra).catch(() => false))) {
        await recordWebhookDelivery(r.id, { status: 202, outcome: 'queued', reason: '手动模拟测试（对话忙，已排队）', headers: safeHeaders, rawBody });
        return reply.code(202).send({ ok: true, queued: true });
      }
      throw e;
    }
  });
  /** 一键重放某条历史 Webhook 投递 */
  app.post<{ Params: { rid: string; did: string } }>('/api/routines/:rid/webhook/deliveries/:did/replay', async (req, reply) => {
    const r = await childOf(req, schema.routines, req.params.rid, '定时任务');
    if (r.triggerType !== 'webhook') throw Object.assign(new Error('这个定时任务不是 Webhook 触发'), { statusCode: 400 });
    const d = await getWebhookDelivery(r.id, req.params.did);
    if (!d) throw Object.assign(new Error('这条投递记录不存在或已过期'), { statusCode: 404 });
    const rawBody = d.replayBody ?? d.bodyPreview ?? '';
    const extra = formatWebhookPayload(d.headers, rawBody);
    try {
      const res = await fireRoutine(r, { source: 'webhook', extra });
      await recordWebhookDelivery(r.id, { status: 200, outcome: 'triggered', runId: res.runId, conversationId: res.conversationId, reason: `重放 ${d.id}`, headers: d.headers, rawBody });
      return { ok: true, runId: res.runId, conversationId: res.conversationId };
    } catch (e: any) {
      if (e.statusCode === 409 && (await enqueueWebhook(r.id, extra).catch(() => false))) {
        await recordWebhookDelivery(r.id, { status: 202, outcome: 'queued', reason: `重放 ${d.id}（对话忙，已排队）`, headers: d.headers, rawBody });
        return reply.code(202).send({ ok: true, queued: true });
      }
      throw e;
    }
  });

  // ---------- 复制 Bot：设置、技能、定时任务和头像，不含对话和记忆 ----------
  app.post<{ Params: { id: string }; Body: { name?: string } }>('/api/bots/:id/duplicate', async (req) => {
    const bot = await botOf(req, req.params.id);
    const t = await exportBot(bot.id, { memories: false });
    const res = await importTemplate(bot.teamId, { ...t, mcpServers: bot.mcpServers ?? [] } as any, {
      name: req.body?.name?.trim() || `${bot.name}（副本）`,
      providerId: bot.providerId,
      modelId: bot.modelId,
    });
    // 导出时去掉了 MCP 密钥，复制时原样保留；保留始终允许的工具
    // 复制的是本团队已经在用的 MCP 配置：原样保留（导入模板时本地命令会先停用，这里不需要）
    await db.update(schema.bots).set({ alwaysAllow: bot.alwaysAllow, agentConfig: bot.agentConfig, mcpServers: bot.mcpServers }).where(eq(schema.bots.id, res.botId));
    // 技能附带的文件：按技能名对应复制
    const [from, to] = await Promise.all([
      db.select().from(schema.skills).where(eq(schema.skills.botId, bot.id)),
      db.select().from(schema.skills).where(eq(schema.skills.botId, res.botId)),
    ]);
    for (const f of from) {
      const t = to.find((x) => x.name === f.name);
      if (t) await replaceDir(skillDir(f.id), skillDir(t.id)).catch(() => {});
    }
    await auditReq(req, { action: 'bot.duplicate', target: { type: 'bot', id: res.botId }, summary: `复制 Bot「${bot.name}」` });
    return { ...res, notes: res.notes.filter((n) => !n.includes('MCP')) };
  });
}
