import { boolean, index, integer, jsonb, pgTable, primaryKey, real, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

import { ALL_ENGINES, type EngineKind } from '../agent/adapters/types.js';

const id = () => text('id').primaryKey();
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

/** 团队：数据和云电脑的隔离单位 */
export const teams = pgTable('teams', {
  id: id(),
  name: text('name').notNull(),
  createdAt: createdAt(),
});

const teamId = () => text('team_id').notNull().references(() => teams.id, { onDelete: 'cascade' });

export const providerKinds = ['openai-compatible', 'openai-responses', 'anthropic', 'openai'] as const;

/** 模型服务商 */
export const providers = pgTable('providers', {
  id: id(),
  teamId: teamId(),
  name: text('name').notNull(),
  kind: text('kind', { enum: providerKinds }).notNull(),
  baseUrl: text('base_url'),
  /** AES-GCM 加密后的 API Key */
  apiKeyEnc: text('api_key_enc'),
  /** 可选模型列表，供界面下拉选择 */
  models: jsonb('models').$type<string[]>().notNull().default([]),
  /** 图片生成模型（和对话模型分开登记；Bot 在设置里选用）。需要服务商提供 /images/generations */
  imageModels: jsonb('image_models').$type<string[]>().notNull().default([]),
  /** 单张图片的估价（美元，用户自己填，只用来在用量页估算花费） */
  imagePriceUsd: real('image_price_usd'),
  createdAt: createdAt(),
});

export type McpServerConfig =
  | { name: string; type: 'stdio'; command: string; args?: string[]; env?: Record<string, string>; disabled?: boolean }
  | { name: string; type: 'http'; url: string; headers?: Record<string, string>; disabled?: boolean };

/** 本机 Agent 引擎的配置 */
export interface AgentConfig {
  webSearchEnabled?: boolean;
  /** 模型的上下文窗口（token）。本地模型（Ollama 等）的窗口通常只有 3 万多，写明后运行中会提前截短较早的工具输出；留空则只在被截断后自动学习 */
  contextWindow?: number | null;
  /** 工作目录（绝对路径），默认 data/agents/<botId> */
  cwd?: string;
  /** 同一时间只做一件事，其余任务排队。本机 Agent 始终如此；模型 Bot 可以单独开启 */
  oneAtATime?: boolean;
  /** 交给 Agent 的模型名，留空用 Agent 自己的默认值 */
  model?: string;
  /** 推理强度：留空/null 表示跟随模型或 CLI 默认值 */
  reasoningEffort?: 'low' | 'medium' | 'high' | 'max' | null;
  /** Codex 沙箱级别 */
  sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access';
  /** 让 Agent 通过 MCP 使用云电脑（终端、浏览器、保险箱）；默认开启。Agent 本身始终在本机运行 */
  cloudComputer?: boolean;
  /** 云电脑浏览器使用的身份（Profile ID）；留空或 default 使用团队默认共享身份 */
  browserProfileId?: string | null;
  /** 绑定的手机设备 ID（mobile_devices.id）；留空时默认使用团队第一台可用手机 */
  mobileDeviceId?: string | null;
  deliveryLocation?: 'local' | 'cloud';
  /** 云电脑上的操作交给这个模型（cloud_task）；不设置就是 Agent 自己操作 */
  cloudDelegate?: { providerId: string; modelId: string } | null;
  /** 手机上的操作交给这个模型（mobile_task，建议选多模态视觉模型）；不设置就是主模型自己操作 */
  mobileDelegate?: { providerId: string; modelId: string } | null;
  /** 能用哪些团队连接器（ID）；不设置就是全部 */
  connectors?: string[] | null;
  /** 每个 MCP 工具（mcp__服务__工具）的处理方式：自动执行 / 每次询问 / 禁用；没写的按审批模式 */
  mcpToolPolicy?: Record<string, 'allow' | 'ask' | 'block'> | null;
  /** 接收「完成」「建议」类通知；设为 false 就是静音（需要你处理的审批、接管、失败照常通知）。默认接收 */
  notifyOnUpdates?: boolean;
  /** 这个 Bot 用哪个图片模型生成图片（服务商 + 模型）；不设置就没有 generate_image 工具 */
  imageModel?: { providerId: string; modelId: string } | null;
  /** 主模型连续不可用（限流/5xx/断网/超时）时自动切换的备用对话模型 */
  fallbackModel?: { providerId: string; modelId: string } | null;
  /** 记忆查询改写与重排：默认自动选择已登记的低价模型；可手动指定或禁用。 */
  memoryAuxiliaryEnabled?: boolean;
  memoryAuxiliaryModel?: { providerId: string; modelId: string } | null;
  /** 通用 ACP 引擎的可执行命令（如 opencode、cursor-agent、dsh、kiro-cli 等） */
  acpCommand?: string;
  /** 通用 ACP 引擎的启动参数（如 ['acp'] 或 ['--profile', 'acp']） */
  acpArgs?: string[];
  /** 通用 ACP 引擎的额外环境变量（支持 {{secret:NAME}}） */
  acpEnv?: Record<string, string>;
}

/** 单条对话中临时切换的引擎/模型配置（支持便携式上下文交接） */
export interface ConversationOverride {
  engine: EngineKind;
  providerId?: string | null;
  modelId?: string | null;
  agentModel?: string | null;
  switchedAt?: string;
  handoffFromSeq?: number;
  handoffFromLabel?: string;
}

/** 条件触发（对应 Grok Bot 的 event_source）：每隔一段时间调用连接器的只读工具，按条件过滤，有符合的新内容才叫醒 Bot；没有就什么都不发生（不调用模型、不留消息） */
export interface EventFilter { field: string; op: 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains' | 'in' | 'exists' | 'older_than'; value?: string | number | boolean | (string | number)[] }
export interface EventSourceConfig {
  everyMinutes: number;
  connectorId: string;
  /** 只能是标明「只读」的工具 */
  tool: string;
  args?: Record<string, unknown>;
  /** 结果里条目列表的位置（点号路径）；不填自动找 */
  itemsPath?: string;
  /** 用哪个字段区分条目；不填自动找 id / key / number / url / name / title */
  idField?: string;
  /** new：新出现的符合条件的条目；changed：新出现，或者内容变了 */
  fireOn: 'new' | 'changed';
  /** 全部满足才算 */
  filter?: EventFilter[];
  /** 条件不好写成字段比较时，让模型判断：fire 是一句话描述「什么情况下要叫醒 Bot」，置信度低于 minConfidence（默认 0.8）不触发 */
  classify?: { fire: string; minConfidence?: number };
  /** 触发后多久内不再触发 */
  cooldownMinutes?: number;
}

export interface GroupProject {
  /** 共享工作目录，例如 /workspace/projects/jason-wechat-assistant */
  workdir?: string;
  /** 群级 SOP / 协作规范（每次发言自动注入所有成员） */
  sop?: string;
  /** 已就绪能力、API 与凭据说明（避免重复试错） */
  capabilities?: string;
  /** 协作模式：discuss（默认，协调者自由调度）| relay（按成员顺序自动接力，收口原流水线能力） */
  mode?: 'discuss' | 'relay';
}
export interface BoardTask { id: string; title: string; owner?: string | null; status: 'todo' | 'doing' | 'done' | 'blocked'; result?: string; updatedAt: string }
export interface GroupBoard { goal?: string; tasks: BoardTask[]; notes?: string; project?: GroupProject }

export const bots = pgTable(
  'bots',
  {
    id: id(),
    teamId: teamId(),
    name: text('name').notNull(),
    avatar: text('avatar').notNull().default('🤖'),
    /** 角色说明，会进入系统提示词 */
    role: text('role').notNull().default(''),
    /** model: 通过模型 API 运行内置智能体；其余引擎直接驱动本机 Agent CLI */
    engine: text('engine', { enum: ALL_ENGINES }).notNull().default('model'),
    agentConfig: jsonb('agent_config').$type<AgentConfig>().notNull().default({}),
    providerId: text('provider_id').references(() => providers.id, { onDelete: 'set null' }),
    modelId: text('model_id'),
    temperature: real('temperature'),
    /** 单次任务最多几步（模型调用工具的轮数）；0 = 不限制（默认） */
    maxSteps: integer('max_steps').notNull().default(0),
    isPrimary: boolean('is_primary').notNull().default(false),
    /** ask: 敏感工具都要审批；smart: 按风险判断；auto: 全部自动执行 */
    approvalMode: text('approval_mode', { enum: ['ask', 'smart', 'auto'] }).notNull().default('ask'),
    /** 审批规则：允许 / 询问，可以细到命令或网址（询问优先） */
    approvalRules: jsonb('approval_rules').$type<{ effect: 'allow' | 'ask'; tool: string; pattern?: string }[]>().notNull().default([]),
    /** 用自然语言写的审批规则（≤1000 字符 × ≤20 条）：由分类器对照每次操作判断，「允许」可以免审批，「禁止」会强制询问 */
    allowInstructions: jsonb('allow_instructions').$type<string[]>().notNull().default([]),
    blockInstructions: jsonb('block_instructions').$type<string[]>().notNull().default([]),
    /** 用户点过“始终允许”的工具 */
    alwaysAllow: jsonb('always_allow').$type<string[]>().notNull().default([]),
    mcpServers: jsonb('mcp_servers').$type<McpServerConfig[]>().notNull().default([]),
    enabledTools: jsonb('enabled_tools').$type<string[] | null>(),
    createdAt: createdAt(),
  },
  (t) => [index('bots_team_idx').on(t.teamId)],
);

export const conversations = pgTable(
  'conversations',
  {
    id: id(),
    botId: text('bot_id').notNull().references(() => bots.id, { onDelete: 'cascade' }),
    title: text('title').notNull().default('新对话'),
    /** direct：和一个 Bot 的对话；group：群聊（botId 为协调者）；thread：群聊里并行子任务的子线程 */
    /** exchange：两个 Bot 之间的问答（ask_bot），parentConversationId 是提问方的对话 */
    kind: text('kind', { enum: ['direct', 'group', 'thread', 'exchange'] }).notNull().default('direct'),
    /** 子线程所属的群聊 */
    parentConversationId: text('parent_conversation_id'),
    /** 群聊看板：目标、任务、备注 */
    board: jsonb('board').$type<GroupBoard>(),
    /** 群聊成员（Bot ID，按顺序，第一个是协调者） */
    members: jsonb('members').$type<string[]>(),
    /** 群聊里本机 Agent 成员各自的会话 ID */
    agentSessions: jsonb('agent_sessions').$type<Record<string, string>>().notNull().default({}),
    /** 复盘到哪条消息了（seq）：之后的消息还没复盘 */
    reflectedSeq: integer('reflected_seq').notNull().default(0),
    /** 本机 Agent 的会话 ID（Codex thread / Claude Code session），用于续接上下文 */
    agentSessionId: text('agent_session_id'),
    /** 长对话压缩：较早消息的摘要，以及它覆盖到的消息序号 */
    contextSummary: text('context_summary'),
    contextSummarySeq: integer('context_summary_seq').notNull().default(0),
    /** 对话中途切换的引擎/模型覆盖（便携式上下文交接） */
    engineOverride: jsonb('engine_override').$type<ConversationOverride | null>(),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('conv_bot_idx').on(t.botId)],
);

/** 存的是 AI SDK 的 ModelMessage，可以直接回放给模型 */
export const messages = pgTable(
  'messages',
  {
    id: id(),
    conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
    runId: text('run_id'),
    role: text('role', { enum: ['user', 'assistant', 'tool'] }).notNull(),
    /** 群聊里是哪个 Bot 说的（assistant / tool 消息） */
    authorBotId: text('author_bot_id'),
    /** 群聊里是哪位成员发的（user 消息；多人协作时区分是谁说的） */
    authorUserId: text('author_user_id'),
    content: jsonb('content').notNull(),
    seq: integer('seq').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('msg_conv_idx').on(t.conversationId, t.seq)],
);

export const runs = pgTable(
  'runs',
  {
    id: id(),
    teamId: text('team_id'),
    conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
    botId: text('bot_id').notNull(),
    /** 本次运行实际使用的服务商和模型（Bot 换模型后历史账单依然准确） */
    providerId: text('provider_id'),
    modelId: text('model_id'),
    /** user: 用户消息；routine: 定时/邮件触发；delegate: 被其他 Bot 委派；callback: 委派结果回流；group: 群聊里轮到它发言 */
    trigger: text('trigger', { enum: ['user', 'routine', 'delegate', 'callback', 'group', 'reflect', 'cloud', 'email', 'exchange', 'factory'] }).notNull(),
    /** 属于哪次并行分派 */
    fanoutId: text('fanout_id'),
    /** 委派链：这个任务是谁委派的、委派深度 */
    parentRunId: text('parent_run_id'),
    parentConversationId: text('parent_conversation_id'),
    parentBotId: text('parent_bot_id'),
    delegationDepth: integer('delegation_depth').notNull().default(0),
    /** 这个任务要独占的资源（'browser'、'workspace:/路径'）：声明了冲突资源的任务排队，一个做完再做下一个 */
    resources: jsonb('resources').$type<string[]>().notNull().default([]),
    /** 转交：对方做完的结果直接作为回复放进原对话，不再唤醒原来的 Bot 重新整理 */
    transfer: boolean('transfer').notNull().default(false),
    routineId: text('routine_id'),
    status: text('status', { enum: ['queued', 'running', 'waiting_approval', 'succeeded', 'failed', 'cancelled'] })
      .notNull()
      .default('queued'),
    error: text('error'),
    usage: jsonb('usage'),
    /** 归一化后的用量（不同引擎的原始格式不同） */
    inputTokens: integer('input_tokens').notNull().default(0),
    /** 输入里命中缓存的部分（多数服务商按很低的价格计费） */
    cachedInputTokens: integer('cached_input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    costUsd: real('cost_usd'),
    /** 返工：这次运行是在重做 / 纠正同一对话里上一次运行的结果。regenerate = 用户点了重新生成（确定）；correction = 上一次完成后很快收到纠正式的跟进消息（按措辞判断，可能误判） */
    reworkOfRunId: text('rework_of_run_id'),
    reworkKind: text('rework_kind', { enum: ['regenerate', 'correction'] }),
    /** 目标是否达成：来自用户的明确信号，不是推断。achieved = 👍 或看板任务被标为完成；failed = 👎；partial = 已完成的看板任务被重新打开 */
    outcome: text('outcome', { enum: ['achieved', 'partial', 'failed'] }),
    outcomeSource: text('outcome_source', { enum: ['feedback', 'board'] }),
    outcomeAt: timestamp('outcome_at', { withTimezone: true }),
    createdAt: createdAt(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    index('runs_bot_created_idx').on(t.botId, t.createdAt),
    index('runs_team_created_idx').on(t.teamId, t.createdAt),
    index('runs_conv_created_idx').on(t.conversationId, t.createdAt),
    index('runs_status_idx').on(t.status),
  ],
);

/** 改动单里的一条：对象、字段、改前、改后；selected 是审批时有没有勾上，result 是执行后 Bot 回报的结果 */
export interface ChangeItem {
  id: string;
  target: string;
  field: string;
  before: string;
  after: string;
  note?: string;
  selected: boolean;
  result?: 'done' | 'failed' | 'skipped';
  error?: string;
}
export type ChangeScope = { kind: 'site_actions' | 'connector_write'; where: string };

/**
 * 改动单：批量修改业务数据前，Bot 把要改的逐条列出来（改前 → 改后），用户审一次（可以去掉个别条目），批准后按单执行并逐条回报。
 * 回滚单（rollbackOf）由已完成的条目按改前的值反向生成。见 lib/change-sets.ts
 */
export const changeSets = pgTable(
  'change_sets',
  {
    id: id(),
    teamId: teamId(),
    botId: text('bot_id').notNull(),
    conversationId: text('conversation_id').notNull(),
    /** 提出这张单子的运行（回滚单是执行它的那次运行） */
    runId: text('run_id').notNull(),
    approvalId: text('approval_id'),
    title: text('title').notNull(),
    scope: jsonb('scope').$type<ChangeScope>().notNull(),
    items: jsonb('items').$type<ChangeItem[]>().notNull(),
    /** pending：等审批；approved：执行中；done：选中的条目都回报了；denied / expired：没批 */
    status: text('status', { enum: ['pending', 'approved', 'denied', 'expired', 'done'] }).notNull().default('pending'),
    rollbackOf: text('rollback_of'),
    decidedBy: text('decided_by'),
    createdAt: createdAt(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
  },
  (t) => [index('change_sets_conv_idx').on(t.conversationId)],
);

export const approvals = pgTable(
  'approvals',
  {
    id: id(),
    runId: text('run_id').notNull(),
    conversationId: text('conversation_id').notNull(),
    botId: text('bot_id').notNull(),
    toolName: text('tool_name').notNull(),
    input: jsonb('input'),
    /** 为什么需要确认 */
    reason: text('reason'),
    /** 分类器起草的「允许规则」：用户点「以后都允许」时存进 Bot 的允许规则；替换旧规则时 proposedReplaces 是旧规则原文 */
    proposedRule: text('proposed_rule'),
    proposedReplaces: text('proposed_replaces'),
    /** 审批依据：Bot 动手前说的话、审批那一刻的截图（见 lib/approval-evidence.ts） */
    evidence: jsonb('evidence').$type<{ intent?: string; screenshot?: { id: string; name: string } }>(),
    /** 拒绝时用户写的「改成…」，原样转给 Bot */
    note: text('note'),
    status: text('status', { enum: ['pending', 'approved', 'denied', 'expired'] }).notNull().default('pending'),
    createdAt: createdAt(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
  },
  (t) => [
    index('approvals_run_idx').on(t.runId),
    index('approvals_bot_status_idx').on(t.botId, t.status),
    index('approvals_conv_status_idx').on(t.conversationId, t.status),
  ],
);

export const memories = pgTable(
  'memories',
  {
    id: id(),
    botId: text('bot_id').notNull().references(() => bots.id, { onDelete: 'cascade' }),
    /** 真实成员身份；无法归属的历史记录不自动注入或召回。 */
    ownerUserId: text('owner_user_id'),
    content: text('content').notNull(),
    /** user：用户手动添加；bot：Bot 在对话里用 remember 记的；reflection：对话结束后复盘提炼的 */
    source: text('source', { enum: ['user', 'bot', 'reflection'] }).notNull().default('bot'),
    /** 从哪个对话里学到的 */
    conversationId: text('conversation_id'),
    /** user：关于用户（身份、偏好）；feedback：用户对做法的纠正和确认；project：进行中的工作和约束；reference：外部资源的指针。旧数据为空 */
    kind: text('kind', { enum: ['user', 'feedback', 'project', 'reference'] }),
    /** 一句话标题：记忆多的时候，提示词里只放标题，正文用 recall 按需读取 */
    title: text('title'),
    /** trusted：可以放进提示词；pending：这条是 Bot 读过网页、邮件等外部内容之后写的，用户确认前不生效（防止外部内容变成长期指令） */
    trust: text('trust', { enum: ['trusted', 'pending'] }).notNull().default('trusted'),
    /** pending 的原因，比如「读过 网页浏览 的内容」 */
    trustNote: text('trust_note'),
    /** 每次内容变化加 1：云电脑里的记忆文件带着导出时的版本，回写时版本对不上说明数据库里已经被别处改过（冲突） */
    version: integer('version').notNull().default(1),
    /** 闭环遥测：被召回/命中的次数与最近一次命中时间，用于注入排序和冷记忆清理 */
    hitCount: integer('hit_count').notNull().default(0),
    lastRecalledAt: timestamp('last_recalled_at', { withTimezone: true }),
    /** 有效期（主要用于 project 类易腐烂状态；过期后不进提示词，整理时自动归档） */
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    /** 可选语义向量（配置了 embedding 模型时异步计算，用于混合检索） */
    embedding: jsonb('embedding').$type<number[] | null>(),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('memories_bot_idx').on(t.botId)],
);

/** 团队共享记忆：全团队所有 Bot 只读共享（如用户画像、通用风格规范、公共资料指针），由人工维护或从 Bot 记忆一键提升 */
export const teamMemories = pgTable('team_memories', {
  id: id(),
  teamId: teamId(),
  content: text('content').notNull(),
  kind: text('kind', { enum: ['user', 'feedback', 'project', 'reference'] }),
  title: text('title'),
  hitCount: integer('hit_count').notNull().default(0),
  lastRecalledAt: timestamp('last_recalled_at', { withTimezone: true }),
  embedding: jsonb('embedding').$type<number[] | null>(),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** 用户画像与跨 Bot 通用偏好：归属于用户实体而非单个 Bot，团队内所有 Bot 自动共享，避免换 Bot 重新自我介绍 */
export const userProfiles = pgTable('user_profiles', {
  id: id(),
  teamId: teamId(),
  /** 真实成员身份；无法归属的历史记录不自动注入或召回。 */
  ownerUserId: text('owner_user_id'),
  content: text('content').notNull(),
  title: text('title'),
  kind: text('kind', { enum: ['identity', 'preference', 'style', 'workflow'] }).notNull().default('preference'),
  source: text('source', { enum: ['user', 'bot', 'reflection'] }).notNull().default('bot'),
  trust: text('trust', { enum: ['trusted', 'pending'] }).notNull().default('trusted'),
  trustNote: text('trust_note'),
  hitCount: integer('hit_count').notNull().default(0),
  lastRecalledAt: timestamp('last_recalled_at', { withTimezone: true }),
  embedding: jsonb('embedding').$type<number[] | null>(),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('user_profiles_team_idx').on(t.teamId)]);

/** 情景记忆（Episodic Memory）：按对话沉淀的滚动摘要与交付物索引，支持跨会话 recall_history 检索 */
export const conversationEpisodes = pgTable('conversation_episodes', {
  id: id(),
  teamId: teamId(),
  botId: text('bot_id').notNull().references(() => bots.id, { onDelete: 'cascade' }),
  conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  /** 真实成员身份；无法归属的历史记录不自动注入或召回。 */
  ownerUserId: text('owner_user_id'),
  title: text('title').notNull(),
  summary: text('summary').notNull(),
  deliverables: jsonb('deliverables').$type<string[]>().notNull().default([]),
  keywords: text('keywords').notNull().default(''),
  embedding: jsonb('embedding').$type<number[] | null>(),
  messageCount: integer('message_count').notNull().default(0),
  lastMessageAt: timestamp('last_message_at', { withTimezone: true }).notNull().defaultNow(),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex('conv_episodes_conv_bot_uidx').on(t.conversationId, t.botId),
  index('conv_episodes_bot_time_idx').on(t.botId, t.lastMessageAt),
]);

/** 用户对 Bot 回复的评价：复盘时作为最重要的信号 */
export const feedback = pgTable(
  'feedback',
  {
    id: id(),
    teamId: teamId(),
    botId: text('bot_id').notNull().references(() => bots.id, { onDelete: 'cascade' }),
    conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
    messageId: text('message_id').notNull(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    rating: text('rating', { enum: ['up', 'down'] }).notNull(),
    note: text('note').notNull().default(''),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('feedback_msg_user_idx').on(t.messageId, t.userId)],
);

/**
 * 主动建议：复盘时发现同类请求反复出现，建议做成定时任务或技能；
 * patrol：巡视发现的问题（payload：{ action, routineId, routineName, runId, conversationId }），用户点「去做」才开任务
 */
export const suggestions = pgTable('suggestions', {
  id: id(),
  teamId: teamId(),
  botId: text('bot_id').notNull().references(() => bots.id, { onDelete: 'cascade' }),
  kind: text('kind', { enum: ['routine', 'skill', 'patrol'] }).notNull(),
  title: text('title').notNull(),
  reason: text('reason').notNull().default(''),
  /** routine：{ name, cron, timezone, prompt }；skill：{ name, description, content } */
  payload: jsonb('payload').$type<Record<string, string>>().notNull(),
  /** 去重用：同一件事不反复建议（包括被忽略过的） */
  signature: text('signature').notNull(),
  status: text('status', { enum: ['pending', 'accepted', 'dismissed'] }).notNull().default('pending'),
  createdAt: createdAt(),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
});

export const skills = pgTable(
  'skills',
  {
    id: id(),
    botId: text('bot_id').notNull().references(() => bots.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    content: text('content').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('skills_bot_idx').on(t.botId)],
);

export interface GithubFilter { repo: string; events: ('pull_request' | 'issues' | 'comment' | 'review' | 'push' | 'ci')[]; secret: string; includeSelf?: boolean }

export const routines = pgTable(
  'routines',
  {
    id: id(),
    botId: text('bot_id').notNull().references(() => bots.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** cron：按时间；email：收到符合条件的邮件时；webhook：外部系统调用专属地址时 */
    triggerType: text('trigger_type', { enum: ['cron', 'email', 'webhook', 'once', 'github', 'event_source'] }).notNull().default('cron'),
    /** 一次性（once）：什么时候执行；执行后自动关闭 */
    runAt: timestamp('run_at', { withTimezone: true }),
    /** 标准 cron 表达式，例如 "0 9 * * 1-5"（邮件触发时为空） */
    cron: text('cron').notNull().default(''),
    /** 邮件触发条件：发件人 / 主题包含（都不填表示任意邮件） */
    emailFilter: jsonb('email_filter').$type<{ from?: string; subject?: string }>(),
    /** GitHub 触发：仓库、关心的事件、用保险箱里哪个令牌；默认忽略令牌主人自己的操作 */
    githubFilter: jsonb('github_filter').$type<GithubFilter>(),
    /** 条件触发：轮询连接器的只读工具，符合条件才触发 */
    eventSource: jsonb('event_source').$type<EventSourceConfig>(),
    /** 条件触发「已经见过哪些条目」：Redis 里的状态丢了（被清空、重启）时靠它恢复，否则会重新建立基线、漏掉这段时间的新事件 */
    eventSeen: jsonb('event_seen').$type<{ seen: Record<string, string>; lastFireAt?: number }>(),
    /** GitHub 触发看到哪了（仓库动态的最新事件 id、CI 失败的最新运行 id）：Redis 里的丢了（被清空、重启）时靠它恢复，否则会当成第一次、漏掉这段时间的事件 */
    githubCursor: jsonb('github_cursor').$type<{ last?: string; ci?: string }>(),
    /** Webhook 触发的密钥（加密存储） */
    webhookKey: text('webhook_key'),
    /** 常驻任务授权：用户批准过的范围（网站操作、连接器写入、git push、凭据），每次运行都有效；只能由用户通过专门的接口设置，改了说明或触发方式就清空 */
    grants: jsonb('grants').$type<{ kind: 'site_actions' | 'connector_write' | 'git_push' | 'use_credential'; where: string; detail?: string }[]>(),
    timezone: text('timezone').notNull().default('Asia/Shanghai'),
    prompt: text('prompt').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    /** 巡视：只读运行，发现的问题写成建议（lib/patrol.ts），不改任何东西 */
    patrol: boolean('patrol').notNull().default(false),
    /** 每次运行进同一个对话，便于查看历史 */
    conversationId: text('conversation_id'),
    lastRunAt: timestamp('last_run_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index('routines_bot_idx').on(t.botId)],
);

/** 收件箱：任务完成 / 失败 / 需要审批 等通知 */
export const notifications = pgTable(
  'notifications',
  {
    id: id(),
    teamId: teamId(),
    botId: text('bot_id').notNull().references(() => bots.id, { onDelete: 'cascade' }),
    conversationId: text('conversation_id').references(() => conversations.id, { onDelete: 'cascade' }),
    runId: text('run_id'),
    kind: text('kind', { enum: ['done', 'failed', 'approval', 'takeover', 'suggestion', 'stalled'] }).notNull(),
    title: text('title').notNull(),
    body: text('body').notNull().default(''),
    read: boolean('read').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [index('notif_team_read_idx').on(t.teamId, t.read, t.createdAt)],
);

/** 登录账号。role=owner 表示系统管理员（第一个注册的人）；团队内的权限看 memberships.role */
export const users = pgTable('users', {
  id: id(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  role: text('role', { enum: ['owner', 'member'] }).notNull().default('member'),
  createdAt: createdAt(),
});

/** 团队成员：owner 可管理一切；admin 可管理成员和设置；member 正常使用 */
export const memberships = pgTable(
  'memberships',
  {
    teamId: teamId(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    role: text('role', { enum: ['owner', 'admin', 'member'] }).notNull().default('member'),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.userId] }), index('memberships_user_idx').on(t.userId)],
);

/** 上传的附件：记录归属团队，下载时校验 */
export const uploads = pgTable('uploads', {
  id: id(),
  teamId: teamId(),
  name: text('name').notNull(),
  mediaType: text('media_type').notNull(),
  size: integer('size').notNull(),
  createdAt: createdAt(),
});

/** 登录会话：只存 token 的哈希 */
export const sessions = pgTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    /** 当前所在团队 */
    teamId: text('team_id').references(() => teams.id, { onDelete: 'set null' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('sessions_user_idx').on(t.userId),
    index('sessions_expires_idx').on(t.expiresAt),
  ],
);

/** 凭据保险箱：值加密存储，模型和网页都拿不到明文 */
export const secrets = pgTable(
  'secrets',
  {
  id: id(),
  teamId: teamId(),
  /** 引用名（团队内唯一），例如 GITHUB_TOKEN、XHS_LOGIN */
  name: text('name').notNull(),
  kind: text('kind', { enum: ['login', 'token', 'note'] }).notNull(),
  description: text('description').notNull().default(''),
  /** 登录类凭据适用的网站，例如 xiaohongshu.com */
  domain: text('domain'),
  /** 加密后的 JSON：{ username?, password?, value? } */
  valueEnc: text('value_enc').notNull(),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('secrets_team_name_idx').on(t.teamId, t.name)],
);

/** 系统设置（键值；敏感内容加密）。团队级设置的 key 形如 mailbox:<teamId> */
export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** 审计日志：谁在什么时候做了什么（工具调用、审批、凭据、成员与设置变更） */
export const auditLogs = pgTable(
  'audit_logs',
  {
    id: id(),
    teamId: teamId(),
    actorType: text('actor_type', { enum: ['user', 'bot', 'system'] }).notNull(),
    actorId: text('actor_id'),
    actorName: text('actor_name').notNull(),
    action: text('action').notNull(),
    targetType: text('target_type'),
    targetId: text('target_id'),
    summary: text('summary').notNull(),
    detail: jsonb('detail'),
    status: text('status', { enum: ['ok', 'error', 'denied'] }).notNull().default('ok'),
    createdAt: createdAt(),
  },
  (t) => [index('audit_team_time_idx').on(t.teamId, t.createdAt)],
);

/** Telegram：聊天与 Niuma Bot 账号的绑定（每个团队、每个聊天一条） */
export const telegramLinks = pgTable(
  'telegram_links',
  {
    id: id(),
    teamId: teamId(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    chatId: text('chat_id').notNull(),
    username: text('username'),
    /** 当前对话的 Bot 和对话 */
    activeBotId: text('active_bot_id'),
    activeConversationId: text('active_conversation_id'),
    notify: boolean('notify').notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('tg_team_chat_idx').on(t.teamId, t.chatId)],
);

/** 从 Telegram 发起的对话：结果要发回哪个聊天 */
export const telegramConversations = pgTable('telegram_conversations', {
  conversationId: text('conversation_id')
    .primaryKey()
    .references(() => conversations.id, { onDelete: 'cascade' }),
  teamId: teamId(),
  chatId: text('chat_id').notNull(),
});

/** 飞书：用户（open_id）与 Niuma Bot 账号的绑定 */
export const feishuLinks = pgTable(
  'feishu_links',
  {
    id: id(),
    teamId: teamId(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    openId: text('open_id').notNull(),
    name: text('name'),
    /** 和机器人的单聊（用来判断通知是不是发回同一个聊天） */
    p2pChatId: text('p2p_chat_id'),
    notify: boolean('notify').notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('feishu_team_open_idx').on(t.teamId, t.openId)],
);

/** 飞书聊天（单聊或群聊）当前对话的 Bot 和对话 */
export const feishuChats = pgTable(
  'feishu_chats',
  {
    id: id(),
    teamId: teamId(),
    chatId: text('chat_id').notNull(),
    chatType: text('chat_type').notNull().default('p2p'),
    activeBotId: text('active_bot_id'),
    activeConversationId: text('active_conversation_id'),
  },
  (t) => [uniqueIndex('feishu_team_chat_idx').on(t.teamId, t.chatId)],
);

/** 从飞书发起的对话：结果发回哪个聊天、回复哪条消息 */
export const feishuConversations = pgTable('feishu_conversations', {
  conversationId: text('conversation_id')
    .primaryKey()
    .references(() => conversations.id, { onDelete: 'cascade' }),
  teamId: teamId(),
  chatId: text('chat_id').notNull(),
  replyTo: text('reply_to'),
});

/** 企业微信：成员（UserID）与 Niuma Bot 账号的绑定 */
export const wecomLinks = pgTable(
  'wecom_links',
  {
    id: id(),
    teamId: teamId(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    wecomUserId: text('wecom_user_id').notNull(),
    name: text('name'),
    /** 当前对话的 Bot 和对话 */
    activeBotId: text('active_bot_id'),
    activeConversationId: text('active_conversation_id'),
    notify: boolean('notify').notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('wecom_team_user_idx').on(t.teamId, t.wecomUserId)],
);

/** 从企业微信发起的对话：结果发回哪个成员 */
export const wecomConversations = pgTable('wecom_conversations', {
  conversationId: text('conversation_id')
    .primaryKey()
    .references(() => conversations.id, { onDelete: 'cascade' }),
  teamId: teamId(),
  wecomUserId: text('wecom_user_id').notNull(),
});

/**
 * 成果：Bot 发布的网页报告（page）和产出的文件（file）。
 * 网页内容存在库里（每次发布一个新版本）；文件只记录位置，内容仍在云电脑 / Agent 工作目录。
 */
export const artifacts = pgTable(
  'artifacts',
  {
    id: id(),
    teamId: teamId(),
    botId: text('bot_id').references(() => bots.id, { onDelete: 'set null' }),
    conversationId: text('conversation_id').references(() => conversations.id, { onDelete: 'set null' }),
    kind: text('kind', { enum: ['page', 'file'] }).notNull(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    /** 文件：Bot 视角下的路径 */
    path: text('path'),
    sourcePath: text('source_path'),
    mediaType: text('media_type'),
    size: integer('size'),
    /** 网页：HTML 内容 */
    html: text('html'),
    /** Canvas：React 源码（html 是用它生成的可直接展示的外壳） */
    source: text('source'),
    version: integer('version').notNull().default(1),
    /** 公开分享的令牌（为空表示未分享） */
    shareToken: text('share_token').unique(),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('artifacts_team_time_idx').on(t.teamId, t.updatedAt), uniqueIndex('artifacts_file_idx').on(t.teamId, t.botId, t.path)],
);

/** 网页 / Canvas 的历史版本 */
export const artifactVersions = pgTable(
  'artifact_versions',
  {
    id: id(),
    artifactId: text('artifact_id').notNull().references(() => artifacts.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    title: text('title').notNull(),
    html: text('html'),
    source: text('source'),
    author: text('author', { enum: ['bot', 'user'] }).notNull().default('bot'),
    note: text('note').notNull().default(''),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('artifact_versions_idx').on(t.artifactId, t.version)],
);

/** 图片生成记录：用来统计张数和估算花费、执行每日上限（图片比对话贵得多，无人值守时尤其需要刹车） */
export const imageGenerations = pgTable(
  'image_generations',
  {
    id: id(),
    teamId: teamId(),
    botId: text('bot_id'),
    runId: text('run_id'),
    model: text('model').notNull(),
    /** 估价（用户在设置里填的单张价格；没填就是空） */
    costUsd: real('cost_usd'),
    createdAt: createdAt(),
  },
  (t) => [index('image_generations_team_time_idx').on(t.teamId, t.createdAt)],
);

/** 群聊里的一次并行分派：多个成员同时处理子任务，全部完成后结果一起交回 */
export const fanouts = pgTable('fanouts', {
  id: id(),
  conversationId: text('conversation_id')
    .notNull()
    .references(() => conversations.id, { onDelete: 'cascade' }),
  askerBotId: text('asker_bot_id').notNull(),
  tasks: jsonb('tasks')
    .$type<{ botId: string; task: string; threadId: string; runId: string; boardTaskId: string; status: 'running' | 'done' | 'failed'; result?: string }[]>()
    .notNull(),
  createdAt: createdAt(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
});

/** 系统推送（Web Push）：每个账号的每个浏览器/设备一条 */
export const pushSubscriptions = pgTable('push_subscriptions', {
  id: id(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  endpoint: text('endpoint').notNull().unique(),
  p256dh: text('p256dh').notNull(),
  auth: text('auth').notNull(),
  userAgent: text('user_agent').notNull().default(''),
  createdAt: createdAt(),
});

/** 审阅：Bot 把成果交给用户审阅，用户通过或提出修改意见，结果回到 Bot */
export const reviews = pgTable(
  'reviews',
  {
    id: id(),
    teamId: teamId(),
    conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
    botId: text('bot_id').notNull().references(() => bots.id, { onDelete: 'cascade' }),
    runId: text('run_id'),
    title: text('title').notNull(),
    summary: text('summary').notNull().default(''),
    /** 审阅的内容：页面 / 文件 / 链接 */
    pageId: text('page_id'),
    path: text('path'),
    url: text('url'),
    status: text('status', { enum: ['pending', 'approved', 'changes_requested', 'cancelled'] }).notNull().default('pending'),
    feedback: text('feedback'),
    decidedBy: text('decided_by'),
    createdAt: createdAt(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
  },
  (t) => [
    index('reviews_team_status_idx').on(t.teamId, t.status),
    index('reviews_conv_idx').on(t.conversationId),
  ],
);

export interface MobileDeviceMeta {
  model?: string;
  /** 手机永久硬件序列号（Android ro.serialno），用于无线调试换 IP/换端口时跨 IP 自动匹配自愈 */
  hardwareSerial?: string;
  androidVersion?: string;
  iosVersion?: string;
  width?: number;
  height?: number;
  portalInstalled?: boolean;
  portalEnabled?: boolean;
  wdaUrl?: string;
  cloudProvider?: string;
  cloudEndpoint?: string;
}

/** 手机设备（本地 USB/无线真机 或 远程云真机）：按团队隔离，Bot 可通过原生 mobile_* 工具操控 */
export const mobileDevices = pgTable(
  'mobile_devices',
  {
    id: id(),
    teamId: teamId(),
    name: text('name').notNull(),
    driver: text('driver', { enum: ['adb', 'wda', 'cloud'] }).notNull().default('adb'),
    os: text('os', { enum: ['android', 'ios'] }).notNull().default('android'),
    /** ADB 序列号（USB serial 或 host:port）、iOS WDA 地址/UDID、或云真机实例 ID */
    serial: text('serial').notNull(),
    meta: jsonb('meta').$type<MobileDeviceMeta>().notNull().default({}),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('mobile_devices_team_serial_idx').on(t.teamId, t.serial)],
);
