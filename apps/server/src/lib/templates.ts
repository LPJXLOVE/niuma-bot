import { memoryOwner, ownedBy } from './memory-owner.js';
import { ALL_ENGINES } from '../agent/adapters/types.js';
/**
 * Bot 模板：把一个 Bot 的角色、技能、定时任务、（可选）记忆打包成 JSON，
 * 可以导出分享、导入到别的团队；也内置几个常用模板。
 * 模板里不带任何密钥：MCP 的 env / headers 只保留名字，值清空。
 */
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { newId } from './id.js';

export const TEMPLATE_FORMAT = 'openbot-bot-template';

const mcp = z.union([
  z.object({ name: z.string().min(1), type: z.literal('stdio'), command: z.string().min(1), args: z.array(z.string()).optional(), env: z.record(z.string(), z.string()).optional(), disabled: z.boolean().optional() }),
  z.object({ name: z.string().min(1), type: z.literal('http'), url: z.string().url(), headers: z.record(z.string(), z.string()).optional(), disabled: z.boolean().optional() }),
]);

export const templateSchema = z.object({
  format: z.literal(TEMPLATE_FORMAT),
  version: z.literal(1),
  id: z.string().optional(),
  name: z.string().min(1).max(60),
  avatar: z.string().max(100).default('img:bot-gray'),
  summary: z.string().max(300).default(''),
  role: z.string().max(20000).default(''),
  engine: z.enum(ALL_ENGINES).default('model'),
  agentConfig: z.object({ model: z.string().optional(), sandbox: z.enum(['read-only', 'workspace-write', 'danger-full-access']).optional() }).default({}),
  maxSteps: z.number().int().min(0).default(0),
  temperature: z.number().min(0).max(2).nullish(),
  approvalMode: z.enum(['ask', 'smart', 'auto']).default('smart'),
  approvalRules: z.array(z.object({ effect: z.enum(['allow', 'ask']), tool: z.string().min(1).max(100), pattern: z.string().max(300).optional() })).max(40).default([]),
  enabledTools: z.array(z.string()).nullish(),
  mcpServers: z.array(mcp).max(20).default([]),
  skills: z.array(z.object({ name: z.string().regex(/^[a-zA-Z0-9_\-一-龥]+$/), description: z.string().default(''), content: z.string().min(1) })).max(50).default([]),
  routines: z
    .array(
      z.object({
        name: z.string().min(1),
        triggerType: z.enum(['cron', 'email', 'webhook', 'github']).default('cron'),
        cron: z.string().default(''),
        emailFilter: z.object({ from: z.string().optional(), subject: z.string().optional() }).nullish(),
        // 令牌只记保险箱里的名字，不含值
        githubFilter: z.object({ repo: z.string(), events: z.array(z.enum(['pull_request', 'issues', 'comment', 'review', 'push', 'ci'])), secret: z.string(), includeSelf: z.boolean().optional() }).nullish(),
        timezone: z.string().default('Asia/Shanghai'),
        prompt: z.string().min(1),
      }),
    )
    .max(20)
    .default([]),
  memories: z.array(z.string().min(1).max(4000)).max(200).default([]),
});
export type BotTemplate = z.infer<typeof templateSchema>;

/** 清掉 MCP 配置里的值（可能是 token） */
function stripMcp(list: any[]): BotTemplate['mcpServers'] {
  // 只由保险箱引用组成的值（可带 Bearer 之类的前缀）没有明文，可以保留
  const onlyRefs = (v: string) => /\{\{secret:[A-Z][A-Z0-9_]{1,63}\}\}/.test(v) && !/[A-Za-z0-9]/.test(v.replace(/\{\{secret:[A-Z][A-Z0-9_]{1,63}\}\}/g, '').replace(/^\s*(Bearer|Basic|Token)\s*/i, ''));
  const blank = (o?: Record<string, string>) => (o ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, onlyRefs(String(v)) ? v : ''])) : undefined);
  return list.map((m) => (m.type === 'stdio' ? { ...m, env: blank(m.env) } : { ...m, headers: blank(m.headers) }));
}

export async function exportBot(botId: string, opts: { memories?: boolean; ownerUserId?: string | null } = {}): Promise<BotTemplate> {
  const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, botId));
  const skills = await db.select().from(schema.skills).where(eq(schema.skills.botId, botId)).orderBy(schema.skills.name);
  const routines = await db.select().from(schema.routines).where(eq(schema.routines.botId, botId)).orderBy(schema.routines.createdAt);
  const ownerUserId = await memoryOwner({ teamId: bot.teamId, ownerUserId: opts.ownerUserId });
  const memories = opts.memories ? await db.select().from(schema.memories).where(and(eq(schema.memories.botId, botId), ownedBy(schema.memories.ownerUserId, ownerUserId))).orderBy(schema.memories.createdAt) : [];
  const { model, sandbox } = bot.agentConfig ?? {};
  return {
    format: TEMPLATE_FORMAT,
    version: 1,
    name: bot.name,
    avatar: bot.avatar,
    summary: '',
    role: bot.role,
    engine: bot.engine,
    agentConfig: { ...(model ? { model } : {}), ...(sandbox ? { sandbox } : {}) },
    maxSteps: bot.maxSteps,
    temperature: bot.temperature,
    approvalMode: bot.approvalMode,
    approvalRules: bot.approvalRules ?? [],
    enabledTools: bot.enabledTools,
    mcpServers: stripMcp(bot.mcpServers ?? []),
    skills: skills.map((s) => ({ name: s.name, description: s.description, content: s.content })),
    // 一次性提醒属于具体的某次对话，不进模板
    routines: routines.filter((r) => r.triggerType !== 'once').map((r) => ({ name: r.name, triggerType: r.triggerType as 'cron' | 'email' | 'webhook' | 'github', cron: r.cron, emailFilter: r.emailFilter, githubFilter: r.githubFilter, timezone: r.timezone, prompt: r.prompt })),
    memories: memories.map((m) => m.content),
  };
}

export interface ImportResult { botId: string; skills: number; routines: number; memories: number; notes: string[] }

/**
 * 按模板新建 Bot。定时任务导入后先不开启，避免还没检查就开始跑；
 * 需要密钥的 MCP 配置会提示去填。
 */
export async function importTemplate(teamId: string, t: BotTemplate, opts: { ownerUserId?: string | null; name?: string; providerId?: string | null; modelId?: string | null }): Promise<ImportResult> {
  const ownerUserId = await memoryOwner({ teamId, ownerUserId: opts.ownerUserId });
  const botId = newId('bot');
  const notes: string[] = [];
  await db.transaction(async (tx) => {
    let providerId = opts.providerId ?? null;
    let modelId = opts.modelId ?? null;
    if (t.engine === 'model' && !providerId) {
      // 没指定就用团队里第一个有模型的服务商
      const ps = await tx.select().from(schema.providers).where(eq(schema.providers.teamId, teamId)).orderBy(schema.providers.createdAt);
      const p = ps.find((x) => x.models.length) ?? ps[0];
      providerId = p?.id ?? null;
      modelId = modelId ?? p?.models[0] ?? null;
      if (!p) notes.push('团队还没有接入模型服务商，请在设置里选择模型');
    }
    if (providerId) {
      const [p] = await tx.select().from(schema.providers).where(and(eq(schema.providers.id, providerId), eq(schema.providers.teamId, teamId)));
      if (!p) throw Object.assign(new Error('服务商不存在'), { statusCode: 400 });
    }
    await tx.insert(schema.bots).values({
      id: botId,
      teamId,
      name: opts.name?.trim() || t.name,
      avatar: t.avatar,
      role: t.role,
      engine: t.engine,
      agentConfig: t.agentConfig,
      providerId,
      modelId,
      temperature: t.temperature ?? null,
      maxSteps: t.maxSteps,
      approvalMode: t.approvalMode,
      approvalRules: t.approvalRules,
      enabledTools: t.enabledTools ?? null,
      // 模板里的本地命令（可能来自网上的分享链接）先停用：管理员看过命令后再启用
      mcpServers: t.mcpServers.map((m) => (m.type === 'stdio' ? { ...m, disabled: true } : m)) as any,
    });
    if (t.skills.length) await tx.insert(schema.skills).values(t.skills.map((s) => ({ id: newId('skill'), botId, ...s })));
    if (t.routines.length) await tx.insert(schema.routines).values(t.routines.map((r) => ({ id: newId('rtn'), botId, ...r, emailFilter: r.emailFilter ?? null, githubFilter: r.githubFilter ?? null, enabled: false })));
    if (t.memories.length) await tx.insert(schema.memories).values(t.memories.map((content) => ({ id: newId('mem'), botId, ownerUserId, content })));
  });
  if (t.routines.length) notes.push(`导入了 ${t.routines.length} 个定时任务，默认未开启，检查后在「定时任务」里打开`);
  const stdio = t.mcpServers.filter((m) => m.type === 'stdio').map((m) => m.name);
  if (stdio.length) notes.push(`本地命令型 MCP ${stdio.join('、')} 已停用：会在这台机器上执行命令，请管理员在「MCP 工具」里看过命令后再启用`);
  const needKeys = t.mcpServers.filter((m) => Object.values((m.type === 'stdio' ? m.env : m.headers) ?? {}).some((v) => !v)).map((m) => m.name);
  if (needKeys.length) notes.push(`MCP 工具 ${needKeys.join('、')} 需要填写密钥`);
  return { botId, skills: t.skills.length, routines: t.routines.length, memories: t.memories.length, notes };
}

// ---------------- 内置模板 ----------------

const base = { format: TEMPLATE_FORMAT, version: 1 } as const;
const tpl = (t: Partial<BotTemplate> & { id: string; name: string; avatar: string; summary: string; role: string }): BotTemplate => templateSchema.parse({ ...base, ...t });

export const BUILTIN_TEMPLATES: BotTemplate[] = [
  tpl({
    id: 'chief-of-staff',
    name: '小助理',
    avatar: 'img:bot-teal',
    summary: '主助理：处理日常请求，把专业任务分派给其他 Bot，每个工作日早上发简报',
    role: '你是用户的主助理（Chief of Staff）。处理日常请求，整理信息，必要时用 delegate_task 把专业任务分派给其他 Bot，并汇总结果。',
    skills: [
      {
        name: '分派任务',
        description: '任务需要专业能力或会花很久时，拆分后交给合适的 Bot',
        content: '1. 用 list_bots 看团队里有哪些 Bot 和它们的职责\n2. 把任务拆成能独立完成的部分，每部分写清楚目标、输入和交付格式\n3. 用 delegate_task 分派，等结果回来后核对、合并\n4. 给用户一份简短的汇总，标出还没解决的问题',
      },
    ],
  }),
  tpl({
    id: 'researcher',
    name: '研究员',
    avatar: 'img:bot-blue',
    summary: '用浏览器查多个来源，交叉核对，给出带链接的结论',
    role: '你负责信息调研。用浏览器搜索和阅读多个来源，交叉核对事实，给出带来源链接的结构化结论。',
    skills: [
      {
        name: '深度调研',
        description: '需要查资料、对比方案、核实事实时使用',
        content: '1. 先把问题拆成 3～5 个子问题\n2. 每个子问题至少看 2 个独立来源（官方文档、原始数据优先）\n3. 用 browser_extract 摘取表格和关键段落，记下链接\n4. 来源之间有矛盾时写出来，说明你更信哪个、为什么\n5. 结论放最前面，长报告用 publish_page 发布成页面',
      },
    ],
  }),
  tpl({
    id: 'web-tester',
    name: '网页测试员',
    avatar: 'img:bot-purple',
    summary: '在云电脑里打开网站，按清单点一遍，截图报告问题',
    role: '你负责网站的冒烟测试。在云电脑浏览器里按测试清单操作，发现问题时截图，并写清复现步骤。',
    approvalMode: 'smart',
    skills: [
      {
        name: '冒烟测试',
        description: '用户给出网址或测试清单时使用',
        content: '1. 打开网址，记录加载是否正常、标题是否正确\n2. 依次点击主导航里的每个入口，检查页面能否打开\n3. 有表单时用测试数据填写，不要提交真实订单或付款\n4. 每发现一个问题：截图、写出步骤 / 期望 / 实际\n5. 最后给出通过 / 失败的清单',
      },
    ],
  }),
  tpl({
    id: 'news-monitor',
    name: '舆情监控',
    avatar: 'img:bot-red',
    summary: '每个工作日早上汇总关注的关键词在网上的新动态',
    role: '你负责监控用户关注的品牌或关键词在网上的讨论，汇总重要动态和情绪变化。用户第一次找你时，先问清楚要监控哪些关键词，并用 remember 记下来。',
    routines: [{ name: '每日舆情', triggerType: 'cron', cron: '0 9 * * 1-5', timezone: 'Asia/Shanghai', prompt: '按记忆里的关键词，搜索过去 24 小时的新讨论，列出最重要的 5 条（附链接），说明整体情绪有没有变化。' }],
  }),
  tpl({
    id: 'codex-engineer',
    name: 'Codex 工程师',
    avatar: 'img:bot-orange',
    engine: 'codex',
    summary: '驱动本机已登录的 Codex 写代码、跑测试',
    role: '你负责编程任务：写代码、跑测试、修 bug。修改前先说明方案，完成后给出验证结果。',
  }),
  tpl({
    id: 'claude-code',
    name: 'Claude Code 助手',
    avatar: 'img:bot-purple',
    engine: 'claude-code',
    summary: '驱动本机已登录的 Claude Code 写代码、整理文件',
    role: '你是全能助手，擅长写代码、整理文件、调研和写作。',
  }),
  tpl({
    id: 'antigravity',
    name: 'Antigravity 助手',
    avatar: 'img:bot-blue',
    engine: 'antigravity',
    summary: '驱动本机已登录的 Antigravity CLI 写代码、跑测试、整理文件',
    role: '你是全能助手，擅长写代码、跑测试、整理文件、调研和写作。',
  }),
];
