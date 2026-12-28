import type {
  AgentConfig,
  ApprovalEvidence,
  ApprovalMode,
  ApprovalRule,
  BrowserKeepalive,
  BrowserKeepaliveState,
  BrowserProfile,
  BrowserProxy,
  EngineKind as Engine,
  ProviderKind,
  ReasoningEffort,
  TeamRole,
  ToolPolicy,
} from '@openbot/contracts';
import { getLocale, translate, type Locale } from './i18n/core';

export type {
  AgentConfig,
  ApprovalEvidence,
  ApprovalMode,
  ApprovalRule,
  BrowserKeepalive,
  BrowserKeepaliveState,
  BrowserProfile,
  BrowserProxy,
  Engine,
  ProviderKind,
  ReasoningEffort,
  TeamRole,
  ToolPolicy,
};
import { commonMessages } from './i18n/locales/common';

/** API 地址：生产环境和网页同域（Caddy 转发 /api），开发环境是 http://localhost:4000 */
export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? '';

/** WebSocket 地址前缀 */
export const wsBase = () => (API_URL || window.location.origin).replace(/^http/, 'ws');

/** 未登录时跳到登录页 */
function toLogin() {
  if (typeof window !== 'undefined' && !window.location.pathname.startsWith('/login')) {
    window.location.href = `/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`;
  }
}

export async function api<T = any>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(API_URL + path, {
    method: init.method ?? 'GET',
    credentials: 'include',
    headers: init.body !== undefined ? { 'content-type': 'application/json' } : {},
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (res.status === 401 && !path.startsWith('/api/auth/')) toLogin();
  if (!res.ok) throw Object.assign(new Error(json?.error ?? `HTTP ${res.status}`), { status: res.status, fields: json?.fields });
  return json as T;
}

/** 实时事件（Cookie 鉴权） */
export const openEvents = (url: string) => new EventSource(url, { withCredentials: true });

export function eventsUrl(conversationId: string) {
  return `${API_URL}/api/conversations/${conversationId}/events`;
}

export interface SessionUser { id: string; email: string; role: 'owner' | 'member'; teamRole: TeamRole }
export interface TeamInfo { id: string; name: string; role: TeamRole }
export interface AuthState { needsSetup: boolean; user: SessionUser | null; team?: TeamInfo | null; teams?: TeamInfo[] }
export const TEAM_ROLE_LABEL: Record<TeamRole, string> = { owner: '所有者', admin: '管理员', member: '成员' };
export const teamRoleLabel = (role: TeamRole, locale: Locale = getLocale()) => translate(commonMessages, `role.${role}`, undefined, locale);

// ---------- 类型（共享核心契约由 @openbot/contracts 提供并在顶部重导出） ----------
export interface Provider { id: string; name: string; kind: ProviderKind; baseUrl: string | null; apiKeyMasked: string | null; models: string[]; /** 图片生成模型（和对话模型分开登记） */ imageModels: string[]; /** 单张图片估价（美元，用户填） */ imagePriceUsd: number | null }
export interface ImportableProviderSummary { id: string; name: string; kind: ProviderKind; baseUrl: string | null; apiKeyMasked: string | null; hasApiKey: boolean; modelsCount: number; imageModelsCount: number; conflict: boolean }
export interface ProviderImportSource { teamId: string; teamName: string; role: TeamRole; providers: ImportableProviderSummary[]; webSearch: { configured: boolean; enabled: boolean; conflict: boolean } }
export interface ProviderImportResult { imported: number; overwritten: number; skipped: number; webSearch: 'imported' | 'overwritten' | 'skipped' | 'none' }
export interface McpServer { name: string; type: 'stdio' | 'http'; command?: string; args?: string[]; env?: Record<string, string>; url?: string; headers?: Record<string, string>; /** 停用（比如从模板导入、还没确认的本地命令） */ disabled?: boolean }
export interface WebSearchStatus { configured: boolean; provider: 'tavily'; enabled: boolean }
export interface McpToolInfo { name: string; description: string; key: string }
export interface AgentModel { id: string; name: string; description: string }
export interface LocalAgentAuth { loggedIn: boolean | null; account: string | null; supportsLogin: boolean }
export interface EngineCapabilities {
  id: Engine;
  label: string;
  vendor: string;
  isLocal: boolean;
  supportsResume: boolean;
  supportsApprovalCard: boolean;
  supportsReasoningEffort: boolean;
  supportsSandboxMode: boolean;
  supportsCloudComputer: boolean;
  supportsWebLogin: boolean;
  supportsCustomCommand: boolean;
  supportedApprovalModes: ('ask' | 'smart' | 'auto')[];
}
export interface LocalAgentInstall { command: string; docsUrl?: string; canAutoInstall: boolean; loginCommand?: string }
export interface LocalAgentInstallJob { jobId: string; agentId: string; status: 'running' | 'succeeded' | 'failed'; logs: string[]; version: string | null; path: string | null; error: string | null }
export interface LocalAgent { id: Exclude<Engine, 'model'>; name: string; vendor: string; installed: boolean; version: string | null; path: string | null; models: AgentModel[]; defaultModel: string | null; auth?: LocalAgentAuth; capabilities?: EngineCapabilities; install?: LocalAgentInstall; installJob?: LocalAgentInstallJob | null }
export const ENGINE_LABEL: Record<Engine, string> = { model: '模型 API', codex: 'Codex', 'claude-code': 'Claude Code', antigravity: 'Antigravity', 'deepseek-harness': 'DeepSeek Harness', 'minimax-code': 'MiniMax Code', 'codebuddy-code': 'CodeBuddy Code', acp: 'ACP 通用引擎' };
export const engineLabel = (engine: Engine, locale: Locale = getLocale()) => translate(commonMessages, `engine.${engine}`, undefined, locale);

export interface Bot {
  id: string; name: string; avatar: string; role: string; engine: Engine; agentConfig: AgentConfig; providerId: string | null; modelId: string | null;
  temperature: number | null; maxSteps: number; isPrimary: boolean; approvalMode: ApprovalMode; approvalRules: ApprovalRule[];
  allowInstructions?: string[]; blockInstructions?: string[]; alwaysAllow: string[]; mcpServers: McpServer[]; enabledTools: string[] | null;
}
export interface Conversation { id: string; botId: string; title: string; updatedAt: string; active?: boolean; /** exchange：这个 Bot 回答别的 Bot 的问答 */ kind?: string }
export interface StoredMessage { id: string; runId: string | null; role: 'user' | 'assistant' | 'tool'; content: any; seq: number; createdAt: string; authorBotId?: string | null; authorUserId?: string | null }
export interface Approval { id: string; runId: string; toolName: string; input: unknown; status: string; reason?: string | null; proposedRule?: string | null; proposedReplaces?: string | null; evidence?: ApprovalEvidence | null }
/** 审批时附带的选择：改动单勾选的条目；拒绝时写给 Bot 的「改成…」 */
export interface DecideOpts { selected?: string[]; note?: string }
export type UserFormValues = Record<string, string | boolean | string[]>;
export type UserFormOption = { label: string; value: string; description?: string };
export type UserFormField = { id: string; label: string; required?: boolean; hint?: string } & (
  | { type: 'text' | 'textarea'; defaultValue?: string }
  | { type: 'select'; options: UserFormOption[]; defaultValue?: string; allowOther?: boolean }
  | { type: 'multiselect'; options: UserFormOption[]; allowOther?: boolean }
  | { type: 'checkbox'; defaultValue?: boolean }
);
export interface UserForm {
  id: string; runId: string; toolCallId: string; title: string; description?: string; fields: UserFormField[];
  status: 'pending' | 'approved' | 'denied' | 'expired'; values?: UserFormValues;
  createdAt?: string; expiresAt?: string; dismissReason?: string;
}
export interface SecretRequest {
  id: string;
  runId: string;
  toolCallId: string;
  name: string;
  kind: 'token' | 'login' | 'note';
  title: string;
  reason: string;
  domain?: string;
  bindDomainOnly?: boolean;
  status: 'pending' | 'approved' | 'denied' | 'expired';
  savedAs?: string;
  isOpRef?: boolean;
  opRefPreview?: string | null;
}
export interface ConversationOverride {
  engine: Engine;
  providerId?: string | null;
  modelId?: string | null;
  agentModel?: string | null;
  switchedAt?: string;
  handoffFromSeq?: number;
  handoffFromLabel?: string;
}
export interface GroupTopicSummary {
  id: string;
  title: string;
  isRoot: boolean;
  busy: boolean;
  taskDone: number;
  taskTotal: number;
  updatedAt: string;
}
export interface GroupInfo {
  id: string;
  title: string;
  members: { id: string; name: string; avatar: string }[];
  updatedAt: string;
  busy: boolean;
  preview: string;
  topicCount?: number;
  latestTopicId?: string;
  topics?: GroupTopicSummary[];
}
export const groupTopicHref = (rootGroupId: string, topicId?: string | null) =>
  topicId && topicId !== rootGroupId ? `/g/${rootGroupId}?t=${topicId}` : `/g/${rootGroupId}`;

export interface Followup { id: string; text: string; attachments: { id: string; name: string; mediaType: string; size: number }[]; status: 'queued' | 'sending' | 'delivered'; step: number | null; createdAt: string }

export interface RunStat {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  durationMs: number | null;
}

export interface RunArtifact {
  id: string;
  kind: 'page' | 'file' | 'link';
  botId: string | null;
  title: string;
  description: string;
  url: string | null;
  path: string | null;
  sourcePath: string | null;
  version?: number;
  canvas?: boolean;
}

export interface ConversationDetail extends Conversation {
  kind?: 'direct' | 'group' | 'thread' | 'exchange';
  members?: string[] | null;
  groupMembers?: { id: string; name: string; avatar: string; engine?: Engine; role?: string; ready?: boolean }[];
  rootGroupId?: string;
  rootGroupTitle?: string;
  groupProject?: GroupProject | null;
  isTopic?: boolean;
  messages: StoredMessage[];
  userForms?: UserForm[];
  secretRequests?: SecretRequest[];
  engineOverride?: ConversationOverride | null;
  runStats?: Record<string, RunStat>;
  /** 按运行 ID 分组的正式交付物（来自 artifacts 表的单一事实源） */
  runArtifacts?: Record<string, RunArtifact[]>;
  /** 本机 Bot：有运行前快照的运行（可以把工作目录恢复到那次运行之前） */
  workdirSnapshots?: string[];
  activeRun: { id: string; botId?: string; status: string; createdAt?: string; reason?: string; statusText?: string } | null;
  /** 群聊多 Bot 并行时，所有正在进行的运行 */
  activeRuns?: { id: string; botId?: string; status: string; createdAt?: string; reason?: string; statusText?: string }[];
  /** 这个对话派出去、还在做的任务 */
  activeDelegations?: { runId: string; botId: string; botName: string; status: string; conversationId: string; waitingForInput?: boolean }[];
  delegatedFrom?: { botId: string; conversationId: string; kind?: string };
  /** 委派子对话中断后尚未成功回传给原委派方 */
  delegationReturn?: {
    parentBotId: string;
    parentBotName: string;
    parentConversationId: string;
    parentKind: string;
    parentRunId: string | null;
    depth: number;
    transfer: boolean;
    state: 'pending_resume' | 'ready_to_send';
    latestSucceededRunId: string | null;
  } | null;
  /** 问答对话（exchange）：提问方的对话 */
  askedFrom?: { botId: string; conversationId: string; kind?: string };
  /** Bot 工作时你又发的消息：在等 / 正在交给 Bot / 已交给 Bot */
  followups?: Followup[];
  pendingApprovals: Approval[];
  /** 发消息的成员：账号 ID → 名字 */
  authors?: Record<string, string>;
}
export interface Memory { id: string; content: string; createdAt: string; updatedAt?: string; source?: 'user' | 'bot' | 'reflection'; conversationId?: string | null; kind?: MemoryKind | null; title?: string | null; trust?: 'trusted' | 'pending'; trustNote?: string | null }
export type MemoryKind = 'user' | 'feedback' | 'project' | 'reference'
export const MEMORY_KIND_LABEL: Record<MemoryKind, string> = { user: '关于用户', feedback: '做法反馈', project: '项目进展', reference: '外部资源' }
export const memoryKindLabel = (kind: MemoryKind, locale: Locale = getLocale()) => translate(commonMessages, `memoryKind.${kind}`, undefined, locale);
export interface SkillFile { path: string; size: number }
export interface Skill {
  id: string; name: string; description: string; content: string; botId?: string; createdAt?: string;
  files?: SkillFile[];
  source?: { teamSkillId: string; version: number; latestVersion: number; required?: boolean } | null;
  usage?: { count: number; lastUsedAt: string | null } | null;
  /** 要求确认、却没写怎么算确认的地方（服务端 lib/skill-lint.ts 检查，只提示） */
  lint?: SkillLintWarning[];
}
export interface SkillLintWarning { excerpt: string; section: string; missing: Array<'evidence' | 'fallback'> }
export interface TeamSkill {
  id: string; name: string; description: string; content: string; files: SkillFile[]; version: number;
  publishedBy: { userId: string; botId: string; botName: string }; updatedAt: string;
  scope?: 'team' | 'private'; required?: boolean;
}
export interface SkillPolicy { memberPublish: boolean; canPublish: boolean; admin: boolean }
export interface SkillHistoryItem { index: number; content: string; description: string; at: string; by: string }
export interface SkillImportCandidate { name: string; description: string; path: string; url: string }
export interface SkillImportPreview { token: string; name: string; description: string; content: string; files: SkillFile[]; warnings: string[]; candidates?: SkillImportCandidate[] }
export interface DiscoveredSkill {
  id: string;
  name: string;
  description: string;
  scope: 'workspace' | 'global';
  source: string;
  path: string;
  activeForEngine: boolean;
  shadowedByBot: boolean;
  disableModelInvocation: boolean;
  fileCount: number;
}
export interface DiscoveredSkillList {
  items: DiscoveredSkill[];
  scannedRoots: string[];
}
export interface DiscoveredSkillContent {
  skill: DiscoveredSkill;
  content: string;
  files: SkillFile[];
}
export type GithubEvent = 'pull_request' | 'issues' | 'comment' | 'review' | 'push' | 'ci';
export interface EventFilter { field: string; op: 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains' | 'in' | 'exists' | 'older_than'; value?: string | number | boolean | (string | number)[] }
export interface EventSourceConfig { everyMinutes: number; connectorId: string; tool: string; args?: Record<string, unknown>; itemsPath?: string; idField?: string; fireOn: 'new' | 'changed'; filter?: EventFilter[]; classify?: { fire: string; minConfidence?: number }; cooldownMinutes?: number }
export interface WebhookFilter { header?: string; path?: string; equals?: string; contains?: string }
export interface Routine { id: string; botId: string; name: string; triggerType: 'cron' | 'email' | 'webhook' | 'once' | 'github' | 'event_source'; eventSource?: EventSourceConfig | null; githubFilter?: { repo: string; events: GithubEvent[]; secret: string; includeSelf?: boolean } | null; webhookFilter?: WebhookFilter | null; runAt?: string | null; webhookPath?: string | null; emailFilter: { from?: string; subject?: string } | null; cron: string; timezone: string; prompt: string; enabled: boolean; newTopic?: boolean; patrol?: boolean; lastRunAt: string | null; nextRunAt?: string | null; conversationId: string | null; grants?: { kind: string; where: string; detail?: string }[] | null }

export const TOOL_LABELS: Record<string, string> = {
  bash: '执行命令', read_file: '读取文件', write_file: '写入文件', list_files: '列出文件',
  send_email: '发邮件', cloud_task: '交给云电脑助手', cloud_bash: '在云电脑执行命令', cloud_read_file: '读取云电脑文件', cloud_write_file: '写入云电脑文件', cloud_list_files: '列出云电脑文件',
  copy_to_cloud: '传文件到云电脑', copy_from_cloud: '从云电脑取回文件',
  browser_navigate: '打开网页', browser_snapshot: '读取页面', browser_click: '点击', browser_type: '输入',
  browser_press: '按键', browser_scroll: '滚动', browser_back: '后退', browser_screenshot: '截图',
  // Claude Code / Codex / Antigravity 的工具
  Bash: '执行命令', Read: '读取文件', Write: '写入文件', Edit: '编辑文件', MultiEdit: '编辑文件', NotebookEdit: '编辑笔记本',
  Glob: '查找文件', Grep: '搜索内容', LS: '列出文件', WebFetch: '抓取网页', WebSearch: '网页搜索', web_search: '网页搜索', web_fetch: '读取网页',
  run_command: '执行命令', edit_file: '编辑文件', search_web: '网页搜索', schedule: '等待后台任务', manage_task: '查看后台任务',
  invoke_subagent: '调用子任务', manage_subagents: '管理子任务', run_workflow: '执行工作流', send_message: '发送消息', ask_question: '请求确认', recall: '检索记忆',
  TodoWrite: '更新待办', todo_list: '更新待办', update_plan: '更新计划', Task: '子任务', Agent: '子任务', edit_files: '修改文件', Skill: '使用技能',
  request_human_takeover: '请你接管', request_network_access: '访问网站', request_task_permissions: '批准任务范围', propose_changes: '提交改动单', report_changes: '回报改动结果', network: '访问网站（域名）', publish_page: '发布网页', canvas_write: '发布 Canvas', generate_image: '生成图片', list_pollable_tools: '查看可轮询的工具', preview_event_source: '试查条件触发', canvas_edit: '修改 Canvas', canvas_read: '读取 Canvas', deliver_files: '交付文件', deliver_link: '登记外部成果', handoff: '交给其他成员', ask_members: '并行分派', board_update: '更新看板', list_secrets: '查看保险箱', browser_fill_secret: '填入凭据', remember: '记住', forget: '忘记', use_skill: '使用技能', list_bots: '查看团队', create_bot: '创建 Bot', create_group: '创建群聊', delegate_task: '委派任务', stop_delegation: '停止委派任务', ask_bot: '问队友', get_current_time: '查看时间', cua_repl: '操作电脑',
  transfer_task: '转交任务', request_user_form: '请求补充信息', AskUserQuestion: '向你提问', request_secret: '请求提供凭据',
  save_skill: '保存技能', list_factories: '查看流水线', save_factory: '保存流水线', run_factory: '运行流水线', delete_factory: '删除流水线', install_skill: '安装技能', list_routines: '查看定时任务', create_routine: '创建定时任务', update_routine: '修改定时任务', delete_routine: '删除定时任务', run_routine: '测试定时任务',
  mobile_list_devices: '查看手机设备', mobile_snapshot: '读取手机界面', mobile_screenshot: '手机截图',
  mobile_task: '交给手机助手',
  mobile_run: '手机连续操作', mobile_tap: '点击手机', mobile_swipe: '滑动手机', mobile_type: '在手机输入', mobile_fill_secret: '在手机填入凭据',
  mobile_press_key: '按手机按键', mobile_open_app: '打开手机应用', mobile_list_apps: '列出手机应用',
  mobile_push_file: '传文件到手机', mobile_pull_file: '从手机取文件',
  update_memory: '更新记忆', recall_history: '查历史对话', save_team_memory: '保存团队记忆', delete_team_memory: '删除团队记忆', update_bot: '修改成员设定',
  browser_click_xy: '按坐标点击', browser_hover: '悬停', browser_select: '选择选项', browser_drag: '拖拽', browser_upload: '上传文件',
  browser_download: '下载文件', browser_wait: '等待', browser_run: '连续操作', browser_run_confirm: '确认网页操作', browser_tabs: '标签页', browser_extract: '提取数据',
  request_review: '请你审阅', enable_tools: '加载工具', report_findings: '报告巡视发现', run_subtask: '派出临时子任务',
  local_list_nodes: '查看本机节点', local_list_files: '列出本机文件', local_read_file: '读取本机文件',
  local_write_file: '写入本机文件', local_bash: '在本机执行命令', local_agent_task: '调用本机 Agent',
  Monitor: '监控后台任务', TaskStop: '停止后台任务', ToolSearch: '搜索工具', update_steps: '更新步骤',
};
export const toolLabel = (n: string, locale: Locale = getLocale()) => {
  const key = `tool.${n}` as keyof typeof commonMessages;
  if (key in commonMessages) return translate(commonMessages, key, undefined, locale);
  return TOOL_LABELS[n] ?? (n.startsWith('mcp__') ? n.split('__').slice(1).join(' · ') : n);
};

export interface BotOverview {
  id: string; name: string; avatar: string; isPrimary: boolean; modelId: string | null; engine: Engine; busy: boolean; waiting: boolean; unread: number;
  lastConversationId: string | null; lastActivityAt: string; preview: string;
  /** 正在运行中的对话（定时任务、委派任务或群聊）：点击侧栏 Bot 时直达该对话 */
  activeConversationId?: string | null;
  activeConversationKind?: string | null;
  activeRootGroupId?: string | null;
  /** 没有单聊消息、只在群里协作时的群名，用来显示「在群聊「X」协作」 */
  groupTitle?: string | null;
}

/** 侧栏点击 Bot 时的目标链接：正在执行任务时直达运行中的那条对话 */
export function botHref(b: Pick<BotOverview, 'id' | 'busy' | 'activeConversationId' | 'activeConversationKind' | 'activeRootGroupId'>): string {
  if (b.busy && b.activeConversationId) {
    if (b.activeConversationKind === 'group') {
      return groupTopicHref(b.activeRootGroupId || b.activeConversationId, b.activeConversationId);
    }
    return `/b/${b.id}?c=${encodeURIComponent(b.activeConversationId)}`;
  }
  return `/b/${b.id}`;
}

/** 通知侧栏刷新（发送消息、任务结束、修改 Bot 后调用） */
export const refreshSidebar = () => window.dispatchEvent(new Event('openbot:refresh'));

export function relTime(iso: string, locale: Locale = getLocale()): string {
  const d = new Date(iso);
  const now = new Date();
  const days = Math.floor((new Date(now.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 86400000);
  if (days === 0) return d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false });
  if (days === 1) return translate(commonMessages, 'yesterday', undefined, locale);
  if (days < 7) return translate(commonMessages, `weekday.${d.getDay()}` as keyof typeof commonMessages, undefined, locale);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

/** Bot 是否已经可以工作（本机 Agent 不需要模型服务商） */
export const botReady = (b: { engine: Engine; modelId: string | null }) => b.engine !== 'model' || !!b.modelId;
export const botSubtitle = (b: { engine: Engine; modelId: string | null }, locale: Locale = getLocale()) =>
  (b.engine === 'model' ? (b.modelId ?? translate(commonMessages, 'noModelConfigured', undefined, locale)) : engineLabel(b.engine, locale));

// ---------- 多媒体 ----------
export interface Attachment { id: string; name: string; mediaType: string; size: number }

const withToken = (url: string) => url;
/** Bot 产出的文件（云电脑 / 本机 Agent 工作目录） */
export const mediaUrl = (botId: string, path: string, download = false) =>
  withToken(`${API_URL}/api/bots/${botId}/media?path=${encodeURIComponent(path)}${download ? '&download=1' : ''}`);
export const uploadUrl = (id: string, name: string, download = false) => withToken(`${API_URL}/api/uploads/${id}/${encodeURIComponent(name)}${download ? '?download=1' : ''}`);

export async function uploadFiles(files: File[]): Promise<Attachment[]> {
  const fd = new FormData();
  for (const f of files) fd.append('file', f, f.name);
  const res = await fetch(`${API_URL}/api/uploads`, { method: 'POST', body: fd, credentials: 'include' });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json?.error ?? translate(commonMessages, 'uploadFailed', { status: res.status }));
  return json;
}

export type MediaKind = 'image' | 'video' | 'audio' | 'pdf' | 'markdown' | 'text' | 'html' | 'file';
const EXT_KIND: Record<string, MediaKind> = {
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', svg: 'image', avif: 'image',
  mp4: 'video', webm: 'video', mov: 'video', m4v: 'video',
  mp3: 'audio', wav: 'audio', m4a: 'audio', ogg: 'audio', flac: 'audio', aac: 'audio', opus: 'audio', weba: 'audio',
  pdf: 'pdf',
  md: 'markdown', markdown: 'markdown',
  html: 'html', htm: 'html',
  txt: 'text', log: 'text', json: 'text', jsonl: 'text', ndjson: 'text',
  csv: 'text', tsv: 'text', yaml: 'text', yml: 'text', toml: 'text', xml: 'text', ini: 'text', conf: 'text', cfg: 'text',
  sh: 'text', bash: 'text', zsh: 'text', py: 'text', js: 'text', jsx: 'text', ts: 'text', tsx: 'text', mjs: 'text', cjs: 'text',
  css: 'text', scss: 'text', sql: 'text', go: 'text', rs: 'text', java: 'text', rb: 'text', php: 'text',
  c: 'text', cpp: 'text', h: 'text', hpp: 'text', swift: 'text', kt: 'text',
};
export const kindOf = (nameOrType: string): MediaKind => {
  if (nameOrType.includes('/')) {
    const [t, sub] = nameOrType.split('/');
    if (t === 'image' || t === 'video' || t === 'audio') return t;
    if (sub === 'pdf') return 'pdf';
    if (t === 'text' && /^(?:x-)?markdown(?:;|$)/i.test(sub)) return 'markdown';
    if (t === 'text' && /^html(?:;|$)/i.test(sub)) return 'html';
    if (t === 'text') return 'text';
    if (t === 'application' && /^(?:json|ld\+json|xml|javascript|x-javascript|x-yaml|yaml|toml|sql)(?:;|$)/i.test(sub)) return 'text';
  }
  return EXT_KIND[nameOrType.split(/[?#]/)[0].split('.').pop()?.toLowerCase() ?? ''] ?? 'file';
};
export const isLocalRef = (href: string) => !/^(https?:|mailto:|data:|blob:|#)/i.test(href);

const MEDIA_EXT = 'png|jpe?g|gif|webp|svg|avif|mp4|webm|mov|m4v|mp3|wav|m4a|ogg|flac|aac|opus|weba|pdf|zip|html?';
/**
 * 从回复里找出可交付的本地文件。跟在 ZIP 路径后的表格通常列的是包内文件，
 * 只有写出路径或显式链接的条目才能单独打开。
 */
/** 文字里的路径模板（YYYY-MM-DD、<名字>、{变量}、*通配）不是真实文件 */
const isPlaceholderPath = (p: string) => /YYYY|MM-DD|\bDD\b|<[^>]*>|\{[^}]*\}|\$\{?\w+|\*|\bxxx+\b|\.\.\./i.test(p);

export function findMediaPaths(text: string): string[] {
  let archiveTable = false;
  const stripped = text.split('\n').map((line) => {
    if (!line.trim()) return line;
    if (archiveTable && line.trimStart().startsWith('|')) {
      return line.replace(/`([^`/\n]+)`/g, ' ');
    }
    archiveTable = /(?:\/|\]\()[^\s`()]+\.zip(?=[`\s()（）：，。]|$)/i.test(line);
    return line;
  }).join('\n').replace(/!?\[[^\]]*\]\([^)]*\)/g, ' ');
  const re = new RegExp(`(?:\`([^\`\\n]+?\\.(?:${MEDIA_EXT}))\`)|((?:~|\\.{0,2})?/[^\\s\`'"()<>（）【】，。；、]+?\\.(?:${MEDIA_EXT}))(?=[\\s\`'"()<>（）【】，。；、:：]|$)`, 'gi');
  const out = new Set<string>();
  for (const m of stripped.matchAll(re)) {
    const p = (m[1] ?? m[2] ?? '').trim();
    if (p && !/^https?:/i.test(p) && !isPlaceholderPath(p)) out.add(p);
  }
  // Markdown 与纯文本还常用相对路径或单独的文件名交付。
  const markdown = /(?:`([^`\n]+?\.(?:md|markdown|txt))`)|(?:^|[\s（(【：])((?![a-z]+:\/\/|\/\/)[^\s`'"()<>（）【】，。；、:：]+?\.(?:md|markdown|txt))(?=[\s`'"()<>（）【】，。；、:：]|$)/gi;
  for (const match of stripped.matchAll(markdown)) {
    const p = (match[1] ?? match[2]).trim();
    if (p && !/^(?:[a-z][\w+.-]*:|\/\/)/i.test(p) && !isPlaceholderPath(p)) out.add(p);
  }
  return [...out];
}

// ---------- 通知 ----------
export interface AppNotification {
  id: string; botId: string; conversationId: string | null; runId: string | null;
  kind: 'done' | 'failed' | 'approval' | 'takeover' | 'suggestion' | 'stalled'; title: string; body: string; read: boolean; createdAt: string;
  botName: string; botAvatar: string;
  conversationKind?: string | null;
  rootGroupId?: string | null;
}
export const globalEventsUrl = () => withToken(`${API_URL}/api/events`);
export const notificationLink = (n: Pick<AppNotification, 'botId' | 'conversationId' | 'conversationKind' | 'rootGroupId'> & { title?: string }) => {
  if (!n.conversationId && n.title === '每日简报') return '/inbox?tab=digest';
  if (n.conversationKind === 'group' && n.conversationId) {
    return groupTopicHref(n.rootGroupId || n.conversationId, n.conversationId);
  }
  return `/b/${n.botId}${n.conversationId ? `?c=${n.conversationId}` : ''}`;
};

// ---------- 成果 ----------
export interface Artifact {
  id: string; teamId: string; botId: string | null; conversationId: string | null; kind: 'page' | 'file' | 'link';
  tier?: 'deliverable' | 'working';
  title: string; description: string; path: string | null; sourcePath?: string | null; url?: string | null; mediaType: string | null; size: number | null;
  version: number; canvas?: boolean; shared: boolean; shareUrl: string | null; createdAt: string; updatedAt: string;
  bot?: { id: string; name: string; avatar: string } | null;
  conversation?: { id: string; title: string; kind: 'chat' | 'group'; rootGroupId: string | null; groupTitle: string | null } | null;
}
export const pageViewUrl = (id: string) => `${API_URL}/api/artifacts/${id}/view`;
export const absoluteShareUrl = (shareUrl: string) => `${API_URL || window.location.origin}${shareUrl}`;

// ---------- 群聊看板 ----------
export interface GroupProject { workdir?: string; sop?: string; capabilities?: string; mode?: 'discuss' | 'relay' }
export interface GroupTopic {
  id: string; title: string; isRoot: boolean; goal: string; taskDone: number; taskTotal: number;
  messageCount: number; busy: boolean; preview: string; createdAt: string; updatedAt: string;
}
export interface GroupTopicsResponse {
  rootGroupId: string; rootTitle: string; project: GroupProject | null; topics: GroupTopic[];
}
export interface BoardTask { id: string; title: string; owner?: string | null; status: 'todo' | 'doing' | 'done' | 'blocked'; result?: string; updatedAt: string }
export interface GroupBoard { goal?: string; tasks: BoardTask[]; notes?: string; project?: GroupProject }
export interface Fanout { id: string; askerBotId: string; createdAt: string; completedAt: string | null; tasks: { botId: string; task: string; threadId: string; status: 'running' | 'done' | 'failed'; result?: string }[] }
export interface GroupLiveFacts {
  members: {
    id: string;
    name: string;
    isCoordinator: boolean;
    engine: string;
    canGenerateImage: boolean;
    skills: string[];
    connectors: string[];
    mcpServers: string[];
  }[];
  secrets: { name: string; kind: string; domain: string | null; description: string }[];
  workdir: {
    path: string;
    status: 'ok' | 'missing' | 'offline';
    dirs: string[];
    files: string[];
    guideFiles: string[];
    total: number;
  } | null;
}
export interface BoardState { board: GroupBoard; project?: GroupProject | null; liveFacts?: GroupLiveFacts | null; fanouts: Fanout[]; outputs: Omit<Artifact, 'shared' | 'shareUrl'>[] }

export interface Suggestion { id: string; botId: string; botName: string; botAvatar: string; kind: 'routine' | 'skill' | 'patrol' | 'proactive'; title: string; reason: string; payload: Record<string, string>; createdAt: string }
