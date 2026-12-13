/**
 * @openbot/contracts — 前后端与多端共享的纯类型契约（零运行时依赖，编译期完全擦除）。
 *
 * 修改此处类型会同时校验 @openbot/server 与 @openbot/web，防止跨端 DTO 手工同步漂移。
 */

// ---------------- 团队与鉴权 ----------------

export type TeamRole = 'owner' | 'admin' | 'member';
export type UserRole = 'owner' | 'member';

// ---------------- 模型与执行引擎 ----------------

export type ProviderKind = 'openai-compatible' | 'openai-responses' | 'anthropic' | 'openai';

export type EngineKind =
  | 'model'
  | 'codex'
  | 'claude-code'
  | 'antigravity'
  | 'deepseek-harness'
  | 'minimax-code'
  | 'codebuddy-code'
  | 'acp';

export type ExternalEngineKind = Exclude<EngineKind, 'model'>;

export type ReasoningEffort = 'low' | 'medium' | 'high' | 'max';
export type ApprovalMode = 'ask' | 'smart' | 'auto';
export type ApprovalEffect = 'allow' | 'ask';
export type ToolPolicy = 'allow' | 'ask' | 'block';

export interface ApprovalRule {
  effect: ApprovalEffect;
  tool: string;
  pattern?: string;
}

export interface ApprovalEvidence {
  intent?: string;
  screenshot?: { id: string; name: string };
}

export type McpServerConfig =
  | { name: string; type: 'stdio'; command: string; args?: string[]; env?: Record<string, string>; disabled?: boolean }
  | { name: string; type: 'http'; url: string; headers?: Record<string, string>; disabled?: boolean };

export interface AgentConfig {
  webSearchEnabled?: boolean;
  /** 模型的上下文窗口（token）；留空则只在被截断后自动学习 */
  contextWindow?: number | null;
  /** 工作目录（绝对路径），默认 data/agents/<botId> */
  cwd?: string;
  /** 同一时间只做一件事，其余任务排队 */
  oneAtATime?: boolean;
  /** 交给 Agent 的模型名，留空用 Agent 自己的默认值 */
  model?: string;
  /** 推理强度：留空/null 表示跟随模型或 CLI 默认值 */
  reasoningEffort?: ReasoningEffort | null;
  /** Codex 沙箱级别 */
  sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access';
  /** 让 Agent 通过 MCP 使用云电脑（默认开启） */
  cloudComputer?: boolean;
  /** 云电脑浏览器使用的身份（Profile ID）；留空或 default 使用团队默认共享身份 */
  browserProfileId?: string | null;
  /** 绑定的手机设备 ID（mobile_devices.id） */
  mobileDeviceId?: string | null;
  deliveryLocation?: 'local' | 'cloud';
  /** 云电脑上的操作交给这个模型（cloud_task） */
  cloudDelegate?: { providerId: string; modelId: string } | null;
  /** 手机上的操作交给这个模型（mobile_task） */
  mobileDelegate?: { providerId: string; modelId: string } | null;
  /** 能用哪些团队连接器（ID）；不设置就是全部 */
  connectors?: string[] | null;
  /** 每个 MCP 工具（mcp__服务__工具）的处理方式 */
  mcpToolPolicy?: Record<string, ToolPolicy> | null;
  /** 接收「完成」「建议」类通知；设为 false 就是静音 */
  notifyOnUpdates?: boolean;
  /** 这个 Bot 用哪个图片模型生成图片 */
  imageModel?: { providerId: string; modelId: string } | null;
  /** 主模型连续不可用时自动切换的备用对话模型 */
  fallbackModel?: { providerId: string; modelId: string } | null;
  /** 记忆查询改写与重排开关与辅助模型 */
  memoryAuxiliaryEnabled?: boolean;
  memoryAuxiliaryModel?: { providerId: string; modelId: string } | null;
  /** 通用 ACP 引擎的可执行命令与参数 */
  acpCommand?: string;
  acpArgs?: string[];
  acpEnv?: Record<string, string>;
}

/** 单条对话中临时切换的引擎/模型配置（便携式上下文交接） */
export interface ConversationOverride {
  engine: EngineKind;
  providerId?: string | null;
  modelId?: string | null;
  agentModel?: string | null;
  switchedAt?: string;
  handoffFromSeq?: number;
  handoffFromLabel?: string;
}

// ---------------- 浏览器身份 ----------------

export interface BrowserProxy {
  server: string;
  username?: string;
  hasPassword: boolean;
  bypass?: string;
}

export interface BrowserKeepaliveState {
  status: 'ok' | 'expired' | 'error' | 'skipped';
  checkedAt: string;
  finalUrl?: string;
  reason?: string;
  alertedAt?: string;
}

export interface BrowserKeepalive {
  enabled: boolean;
  cron: string;
  timezone: string;
  urls: string[];
  expectedUrlPrefix?: string;
  nextRunAt: string | null;
  state: BrowserKeepaliveState | null;
}

export interface BrowserProfile {
  id: string;
  name: string;
  description?: string;
  proxy?: BrowserProxy | null;
  keepalive?: BrowserKeepalive | null;
  isDefault: boolean;
  createdAt: string;
  usedBy: { id: string; name: string }[];
}

// ---------------- 触发器、群聊看板与改动单 ----------------

export interface EventFilter {
  field: string;
  op: 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains' | 'in' | 'exists' | 'older_than';
  value?: string | number | boolean | (string | number)[];
}

export interface EventSourceConfig {
  everyMinutes: number;
  connectorId: string;
  tool: string;
  args?: Record<string, unknown>;
  itemsPath?: string;
  idField?: string;
  fireOn: 'new' | 'changed';
  filter?: EventFilter[];
  classify?: { fire: string; minConfidence?: number };
  cooldownMinutes?: number;
}

export interface GroupProject {
  workdir?: string;
  sop?: string;
  capabilities?: string;
  mode?: 'discuss' | 'relay';
}

export interface BoardTask {
  id: string;
  title: string;
  owner?: string | null;
  status: 'todo' | 'doing' | 'done' | 'blocked';
  result?: string;
  updatedAt: string;
}

export interface GroupBoard {
  goal?: string;
  tasks: BoardTask[];
  notes?: string;
  project?: GroupProject;
}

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

export interface MobileDeviceMeta {
  model?: string;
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

// ---------------- 运行与通知枚举 ----------------

export type RunStatus = 'queued' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled';
export type NotificationKind = 'done' | 'failed' | 'approval' | 'takeover' | 'suggestion' | 'stalled';
export type MemoryKind = 'user' | 'feedback' | 'project' | 'reference';
export type MemorySource = 'user' | 'bot' | 'reflection';
export type MemoryTrust = 'trusted' | 'pending';
