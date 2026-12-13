/**
 * 本机 / 模型引擎的统一能力声明（Adapter Capabilities）。
 *
 * 借鉴 T3 Code 的适配器边界设计：所有与引擎差异相关的特性（是否支持续接会话、审批卡片、
 * 推理强度、沙箱级别、自定义命令、网页登录等）集中在这里声明，编排层与前端不再散落 if/else。
 */

import type { ApprovalMode, EngineKind, ExternalEngineKind } from '@openbot/contracts';

export type { EngineKind, ExternalEngineKind } from '@openbot/contracts';

export const ALL_ENGINES = ['model', 'codex', 'claude-code', 'antigravity', 'deepseek-harness', 'minimax-code', 'codebuddy-code', 'acp'] as const satisfies readonly EngineKind[];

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
  supportedApprovalModes: ApprovalMode[];
  /** 该引擎怎么向用户提问（把问题显示成对话里的表单，答案交回给模型） */
  question: QuestionSupport;
}

/**
 * 向用户提问的三种接法（统一的问题格式就是 lib/user-form-fields 里的表单字段，翻译在 lib/question-adapters.ts）：
 * - builtin：模型 API 引擎，自带 request_user_form 工具
 * - native：引擎自带提问工具（tool 是它的名字），由我们接住它的调用、转成表单，把答案按它要的方式交回去（都是阻塞等待用户）
 * - bridge：引擎没有提问工具，通过 MCP 桥提供 request_user_form，靠指令引导模型使用（不保证模型一定会用）
 * 实测：Codex 的 exec 模式里 MCP 标准的 elicitation 会被自动 decline，所以走不通，只能用 bridge。
 */
export interface QuestionSupport {
  via: 'builtin' | 'native' | 'bridge';
  tool?: string;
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
    question: { via: 'builtin' },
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
    question: { via: 'bridge' },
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
    question: { via: 'native', tool: 'AskUserQuestion' },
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
    question: { via: 'native', tool: 'ask_question' },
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
    question: { via: 'bridge' },
  },
  'minimax-code': {
    id: 'minimax-code',
    label: 'MiniMax Code',
    vendor: 'MiniMax',
    isLocal: true,
    supportsResume: true,
    supportsApprovalCard: true,
    supportsReasoningEffort: true,
    supportsSandboxMode: false,
    supportsCloudComputer: true,
    supportsWebLogin: false,
    supportsCustomCommand: false,
    supportedApprovalModes: ['ask', 'smart', 'auto'],
    question: { via: 'bridge' },
  },
  'codebuddy-code': {
    id: 'codebuddy-code',
    label: 'CodeBuddy Code',
    vendor: 'Tencent',
    isLocal: true,
    supportsResume: true,
    supportsApprovalCard: true,
    supportsReasoningEffort: false,
    supportsSandboxMode: false,
    supportsCloudComputer: true,
    supportsWebLogin: false,
    supportsCustomCommand: false,
    supportedApprovalModes: ['ask', 'smart', 'auto'],
    question: { via: 'bridge' },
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
    question: { via: 'bridge' },
  },
};

export function getEngineCapabilities(engine: string): EngineCapabilities {
  return (ENGINE_CAPABILITIES as Record<string, EngineCapabilities>)[engine] ?? ENGINE_CAPABILITIES.model;
}

export function engineLabel(engine: string): string {
  return getEngineCapabilities(engine).label;
}
