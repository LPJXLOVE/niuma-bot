/**
 * 本机 / 模型引擎的统一能力声明（Adapter Capabilities）。
 *
 * 借鉴 T3 Code 的适配器边界设计：所有与引擎差异相关的特性（是否支持续接会话、审批卡片、
 * 推理强度、沙箱级别、自定义命令、网页登录等）集中在这里声明，编排层与前端不再散落 if/else。
 */

export const ALL_ENGINES = ['model', 'codex', 'claude-code', 'antigravity', 'deepseek-harness', 'acp'] as const;
export type EngineKind = (typeof ALL_ENGINES)[number];
export type ExternalEngineKind = Exclude<EngineKind, 'model'>;

export interface EngineCapabilities {
  id: EngineKind;
  label: string;
  vendor: string;
  isLocal: boolean;
  /** 是否支持原生会话续接（sessionId / threadId） */
  supportsResume: boolean;
  /** 是否支持把本机 Agent 的权限请求转成 Niuma Bot 审批卡片 */
  supportsApprovalCard: boolean;
  /** 是否支持调节推理强度（reasoningEffort） */
  supportsReasoningEffort: boolean;
  /** 是否支持 Codex 沙箱级别选项 */
  supportsSandboxMode: boolean;
  /** 是否支持通过 MCP 桥使用云电脑 */
  supportsCloudComputer: boolean;
  /** 是否支持在 Web 端拉起官方 CLI OAuth 登录 */
  supportsWebLogin: boolean;
  /** 是否支持自定义启动命令和参数（如通用 ACP） */
  supportsCustomCommand: boolean;
  /** 该引擎实际支持的审批模式 */
  supportedApprovalModes: ('ask' | 'smart' | 'auto')[];
}

export const ENGINE_CAPABILITIES: Record<EngineKind, EngineCapabilities> = {
  model: {
    id: 'model',
    label: '模型 API',
    vendor: 'Niuma Bot',
    isLocal: false,
    supportsResume: true,
    supportsApprovalCard: true,
    supportsReasoningEffort: false,
    supportsSandboxMode: false,
    supportsCloudComputer: true,
    supportsWebLogin: false,
    supportsCustomCommand: false,
    supportedApprovalModes: ['ask', 'smart', 'auto'],
  },
  codex: {
    id: 'codex',
    label: 'Codex',
    vendor: 'OpenAI',
    isLocal: true,
    supportsResume: true,
    supportsApprovalCard: false,
    supportsReasoningEffort: true,
    supportsSandboxMode: true,
    supportsCloudComputer: true,
    supportsWebLogin: true,
    supportsCustomCommand: false,
    supportedApprovalModes: ['ask', 'smart', 'auto'],
  },
  'claude-code': {
    id: 'claude-code',
    label: 'Claude Code',
    vendor: 'Anthropic',
    isLocal: true,
    supportsResume: true,
    supportsApprovalCard: true,
    supportsReasoningEffort: true,
    supportsSandboxMode: false,
    supportsCloudComputer: true,
    supportsWebLogin: true,
    supportsCustomCommand: false,
    supportedApprovalModes: ['ask', 'smart', 'auto'],
  },
  antigravity: {
    id: 'antigravity',
    label: 'Antigravity',
    vendor: 'Google',
    isLocal: true,
    supportsResume: true,
    supportsApprovalCard: true,
    supportsReasoningEffort: false,
    supportsSandboxMode: false,
    supportsCloudComputer: true,
    supportsWebLogin: false,
    supportsCustomCommand: false,
    supportedApprovalModes: ['ask', 'smart', 'auto'],
  },
  'deepseek-harness': {
    id: 'deepseek-harness',
    label: 'DeepSeek Harness',
    vendor: 'DeepSeek',
    isLocal: true,
    supportsResume: true,
    supportsApprovalCard: true,
    supportsReasoningEffort: true,
    supportsSandboxMode: false,
    supportsCloudComputer: true,
    supportsWebLogin: false,
    supportsCustomCommand: false,
    supportedApprovalModes: ['ask', 'smart', 'auto'],
  },
  acp: {
    id: 'acp',
    label: 'ACP 通用引擎',
    vendor: 'ACP Protocol',
    isLocal: true,
    supportsResume: true,
    supportsApprovalCard: true,
    supportsReasoningEffort: false,
    supportsSandboxMode: false,
    supportsCloudComputer: true,
    supportsWebLogin: false,
    supportsCustomCommand: true,
    supportedApprovalModes: ['ask', 'smart', 'auto'],
  },
};

export function getEngineCapabilities(engine: string): EngineCapabilities {
  return (ENGINE_CAPABILITIES as Record<string, EngineCapabilities>)[engine] ?? ENGINE_CAPABILITIES.model;
}

export function engineLabel(engine: string): string {
  return getEngineCapabilities(engine).label;
}
