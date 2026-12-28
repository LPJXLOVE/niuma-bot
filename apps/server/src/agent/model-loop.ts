/**
 * 统一的多步模型执行内核：把主循环与子循环（run_subtask / cloud_task / mobile_task）
 * 共享的生产级护栏收口到一处，避免新增子 Agent 入口时漏掉缓存键、窗口压缩、快照折叠或重试。
 */
import { stepCountIs, streamText, type LanguageModel, type ModelMessage, type ToolSet } from 'ai';
import { compactForWindow } from './context-window.js';
import { contextWindowOf } from './context-window-store.js';
import { pruneOldBrowserSnapshots } from './context.js';
import { stallStep, type createProgressGuard } from './progress.js';
import { inspectScreen } from './visual-check.js';

export const DEFAULT_LOOP_MAX_RETRIES = 2;

/**
 * 构造跨步共享的提示词缓存键（供多后端服务商/中转站粘性路由）。
 * - 主循环：scope = modelTag（如 primary / fallback）
 * - 子任务：scope = subtask:${profile}（同会话同档位并行/连续子任务共享系统提示与工具定义前缀缓存）
 * - 云电脑/手机助手：scope = cloud:${modelId} / mobile:${modelId}
 */
export function promptCacheKey(opts: { conversationId: string; botId: string; scope: string }): string {
  return `${opts.conversationId}:${opts.botId}:${opts.scope}`;
}

export function mergePromptCacheOptions(
  cacheKey: string,
  providerOptions?: Record<string, Record<string, unknown>>,
): Record<string, Record<string, unknown>> {
  return {
    ...providerOptions,
    openai: {
      ...(providerOptions?.openai ?? {}),
      promptCacheKey: cacheKey,
    },
  };
}

type StreamTextParams<TOOLS extends ToolSet> = Parameters<typeof streamText<TOOLS>>[0];

/**
 * 所有多步模型调用的唯一底层入口：
 * 统一注入 promptCacheKey 与默认 maxRetries，避免各调用点各自拼装导致护栏遗漏。
 */
export function streamModelLoop<TOOLS extends ToolSet>(
  params: StreamTextParams<TOOLS> & { cacheKey: string },
) {
  const { cacheKey, maxRetries = DEFAULT_LOOP_MAX_RETRIES, providerOptions, ...rest } = params;
  return streamText({
    ...rest,
    maxRetries,
    providerOptions: mergePromptCacheOptions(cacheKey, providerOptions as Record<string, Record<string, unknown>> | undefined),
  } as unknown as StreamTextParams<TOOLS>);
}

export type SubloopWrapUpResult = {
  toolChoice: 'none';
  messages: ModelMessage[];
};

export interface StreamSubloopOptions<TOOLS extends ToolSet> {
  model: LanguageModel;
  system: string;
  prompt: string;
  tools: TOOLS;
  maxSteps: number;
  abortSignal: AbortSignal;
  cacheKey: string;
  progress: ReturnType<typeof createProgressGuard>;
  onLanguageModelCallEnd?: StreamTextParams<TOOLS>['onLanguageModelCallEnd'];
  /** 已知或可自动探测上下文窗口的模型信息；传入后会启用 compactForWindow 防窗口撑爆 */
  windowTarget?: { providerId?: string | null; modelId?: string | null; agentConfig?: { contextWindow?: number | null } };
  /** 是否允许在卡住时调用 inspectScreen 查看工具返回中的截图 */
  allowVisualInspect?: boolean;
  /** 可选软收尾钩子（例如步数上限或超时前禁掉工具要求总结）；返回非空时跳过 stallStep */
  beforeStall?: (ctx: { stepNumber: number; messages: ModelMessage[] }) => SubloopWrapUpResult | null;
  maxRetries?: number;
}

/**
 * 子循环（run_subtask / cloud_task / mobile_task）共享执行内核：
 * 自动串联 promptCacheKey + maxRetries + 快照分批折叠 + 窗口压缩 + 卡死守卫（含视觉自检）+ 共享用量回调。
 */
export async function streamSubloop<TOOLS extends ToolSet>(opts: StreamSubloopOptions<TOOLS>) {
  let ctxWindow = opts.windowTarget ? await contextWindowOf(opts.windowTarget).catch(() => null) : null;
  let windowRechecked = false;

  return streamModelLoop({
    cacheKey: opts.cacheKey,
    maxRetries: opts.maxRetries ?? DEFAULT_LOOP_MAX_RETRIES,
    onLanguageModelCallEnd: opts.onLanguageModelCallEnd,
    model: opts.model,
    system: opts.system,
    prompt: opts.prompt,
    tools: opts.tools,
    prepareStep: async ({ stepNumber, messages, steps }) => {
      const lastIn = (steps.at(-1) as any)?.usage?.inputTokens as number | undefined;
      // 本地 Ollama 等首步加载后才能报出运行时窗口，第一步后补查一次
      if (!ctxWindow && !windowRechecked && stepNumber >= 1 && opts.windowTarget) {
        windowRechecked = true;
        ctxWindow = await contextWindowOf(opts.windowTarget).catch(() => null);
      }
      const pruned = compactForWindow(pruneOldBrowserSnapshots(messages), lastIn, ctxWindow);
      const wrapUp = opts.beforeStall?.({ stepNumber, messages: pruned });
      if (wrapUp) return wrapUp;
      const { stall: _stall, ...r } = await stallStep(opts.progress, steps, messages, pruned, {
        inspect: opts.allowVisualInspect
          ? (img) =>
              inspectScreen(opts.model, img, {
                abortSignal: opts.abortSignal,
                onLanguageModelCallEnd: opts.onLanguageModelCallEnd as any,
              })
          : undefined,
      });
      return r;
    },
    stopWhen: stepCountIs(opts.maxSteps),
    abortSignal: opts.abortSignal,
  });
}
