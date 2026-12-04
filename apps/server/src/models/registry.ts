import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { defaultSettingsMiddleware, wrapLanguageModel, type LanguageModel } from 'ai';
import { and, eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { decrypt } from '../lib/crypto.js';
import { createResilientFetch, type ResilientFetchOptions } from './resilient-fetch.js';

type Provider = typeof schema.providers.$inferSelect;

/** 常用服务商预设，前端“添加服务商”时一键填充 */
export const providerPresets = [
  { name: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1', models: ['gpt-5', 'gpt-5-mini'], imageModels: ['gpt-image-1', 'gpt-image-1-mini', 'dall-e-3'] },
  { name: 'Anthropic', kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'] },
  { name: 'DeepSeek', kind: 'openai-compatible', baseUrl: 'https://api.deepseek.com/v1', models: ['deepseek-chat', 'deepseek-reasoner'] },
  { name: 'MiniMax（国内）', kind: 'anthropic', baseUrl: 'https://api.minimaxi.com/anthropic/v1', models: ['MiniMax-M4', 'MiniMax-M3.1-Flash', 'MiniMax-M3'] },
  { name: 'MiniMax（国际）', kind: 'anthropic', baseUrl: 'https://api.minimax.io/anthropic/v1', models: ['MiniMax-M4', 'MiniMax-M3.1-Flash', 'MiniMax-M3'] },
  { name: '通义千问', kind: 'openai-compatible', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', models: ['qwen-max', 'qwen-plus'] },
  { name: 'Kimi', kind: 'openai-compatible', baseUrl: 'https://api.moonshot.cn/v1', models: ['kimi-k2-turbo-preview'] },
  { name: '智谱 GLM', kind: 'openai-compatible', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', models: ['glm-4.6'], imageModels: ['cogview-4-250304', 'cogview-3-flash'] },
  { name: 'OpenRouter', kind: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1', models: [] },
  { name: 'xAI Grok', kind: 'openai-compatible', baseUrl: 'https://api.x.ai/v1', models: ['grok-4'], imageModels: ['grok-2-image'] },
  { name: '硅基流动', kind: 'openai-compatible', baseUrl: 'https://api.siliconflow.cn/v1', models: [], imageModels: ['black-forest-labs/FLUX.1-schnell', 'Kwai-Kolors/Kolors', 'Qwen/Qwen-Image'] },
  { name: 'Ollama（本地）', kind: 'openai-compatible', baseUrl: 'http://localhost:11434/v1', models: [] },
] as const;

export type ReasoningEffort = 'low' | 'medium' | 'high' | 'max';

const ANTHROPIC_THINKING_BUDGET: Record<ReasoningEffort, number> = {
  low: 2048,
  medium: 8192,
  high: 16384,
  max: 32768,
};

export function buildModel(
  p: Provider,
  modelId: string,
  reasoningEffort?: ReasoningEffort | null,
  fetchOpts?: ResilientFetchOptions,
): LanguageModel {
  const apiKey = p.apiKeyEnc ? decrypt(p.apiKeyEnc) : undefined;
  const baseURL = p.baseUrl || undefined;
  const openaiEffort = reasoningEffort === 'max' ? 'high' : reasoningEffort;
  const resilientFetch = createResilientFetch(fetchOpts);
  switch (p.kind) {
    case 'anthropic': {
      const base = createAnthropic({ apiKey, baseURL, fetch: resilientFetch })(modelId);
      if (!reasoningEffort) return base;
      return wrapLanguageModel({
        model: base,
        middleware: defaultSettingsMiddleware({
          settings: {
            providerOptions: {
              anthropic: { thinking: { type: 'enabled', budgetTokens: ANTHROPIC_THINKING_BUDGET[reasoningEffort] } },
            },
          },
        }),
      });
    }
    case 'openai': {
      const base = createOpenAI({ apiKey, baseURL, fetch: resilientFetch }).responses(modelId);
      if (!openaiEffort) return base;
      return wrapLanguageModel({
        model: base,
        middleware: defaultSettingsMiddleware({
          settings: { providerOptions: { openai: { reasoningEffort: openaiEffort } } },
        }),
      });
    }
    case 'openai-responses': {
      if (!baseURL) throw new Error(`服务商 ${p.name} 缺少 Base URL`);
      const provider = createOpenAI({
        baseURL,
        apiKey: apiKey ?? '',
        // 未配置 Key 的本地服务不应收到宿主机的 OpenAI 凭据。
        fetch: createResilientFetch({ ...fetchOpts, stripAuth: !apiKey }),
      });
      return wrapLanguageModel({
        model: provider.responses(modelId),
        middleware: defaultSettingsMiddleware({
          settings: {
            providerOptions: {
              openai: { store: false, ...(openaiEffort ? { reasoningEffort: openaiEffort } : {}) },
            },
          },
        }),
      });
    }
    case 'openai-compatible': {
      if (!baseURL) throw new Error(`服务商 ${p.name} 缺少 Base URL`);
      const base = createOpenAICompatible({ name: p.name, baseURL, apiKey, includeUsage: true, fetch: resilientFetch })(modelId);
      if (!openaiEffort) return base;
      return wrapLanguageModel({
        model: base,
        middleware: defaultSettingsMiddleware({
          settings: { providerOptions: { [p.name]: { reasoningEffort: openaiEffort } } },
        }),
      });
    }
  }
}

export async function getModelForBot(
  bot: typeof schema.bots.$inferSelect,
  fetchOpts?: ResilientFetchOptions,
): Promise<LanguageModel> {
  if (!bot.providerId || !bot.modelId) throw new Error(`Bot「${bot.name}」还没有配置模型，请在 Bot 设置里选择服务商和模型`);
  const [p] = await db.select().from(schema.providers).where(eq(schema.providers.id, bot.providerId));
  if (!p) throw new Error('Bot 绑定的模型服务商已被删除');
  return buildModel(p, bot.modelId, bot.agentConfig?.reasoningEffort, fetchOpts);
}

/** 如果 Bot 配置了备用模型（Fallback），解析并返回备用 LanguageModel 与展示信息；未配置或与主模型相同时返回 null */
export async function getFallbackModelForBot(
  bot: typeof schema.bots.$inferSelect,
  fetchOpts?: ResilientFetchOptions,
): Promise<{ model: LanguageModel; providerName: string; modelId: string } | null> {
  const fb = bot.agentConfig?.fallbackModel;
  if (!fb?.providerId || !fb?.modelId) return null;
  if (fb.providerId === bot.providerId && fb.modelId === bot.modelId) return null;
  const [p] = await db
    .select()
    .from(schema.providers)
    .where(and(eq(schema.providers.id, fb.providerId), eq(schema.providers.teamId, bot.teamId)));
  if (!p) return null;
  return {
    model: buildModel(p, fb.modelId, bot.agentConfig?.reasoningEffort, fetchOpts),
    providerName: p.name,
    modelId: fb.modelId,
  };
}

/**
 * 模型接口能不能在工具结果里接收图片：Anthropic 和 OpenAI Responses 可以；
 * OpenAI 兼容接口（以及 OpenAI Chat Completions）会把图片转成文字，不能。
 */
export function supportsImagesInToolResults(model: LanguageModel): boolean {
  const provider = typeof model === 'string' ? '' : String((model as any).provider ?? '');
  // 精确匹配：OpenAI 兼容服务商的名字是用户起的（比如叫 anthropic-proxy），结尾总是 .chat
  return provider === 'anthropic.messages' || provider === 'openai.responses';
}

/** 能直接读 PDF 附件的接口（Anthropic Messages、OpenAI Responses）；OpenAI 兼容接口大多不支持 */
export function supportsPdfInput(model: LanguageModel): boolean {
  return supportsImagesInToolResults(model);
}

/** 调用服务商的 /models 接口拉取可用模型（OpenAI 兼容格式 & Anthropic） */
export async function fetchRemoteModels(p: Provider): Promise<string[]> {
  return listModels({ kind: p.kind, baseUrl: p.baseUrl, apiKey: p.apiKeyEnc ? decrypt(p.apiKeyEnc) : '' });
}

/** 按「接口类型 + 地址 + Key」拉取 /models（表单里保存前也能用） */
export async function listModels(c: { kind: Provider['kind']; baseUrl: string | null; apiKey: string }): Promise<string[]> {
  const base = (c.baseUrl || (c.kind === 'anthropic' ? 'https://api.anthropic.com/v1' : 'https://api.openai.com/v1')).replace(/\/$/, '');
  const headers: Record<string, string> =
    c.kind === 'anthropic'
      ? { 'x-api-key': c.apiKey, 'anthropic-version': '2023-06-01' }
      : c.apiKey
        ? { Authorization: `Bearer ${c.apiKey}` }
        : {};
  const res = await fetch(`${base}/models`, { headers, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`拉取模型列表失败：HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  const body = (await res.json()) as { data?: { id: string }[] };
  return (body.data ?? []).map((m) => m.id).sort();
}
