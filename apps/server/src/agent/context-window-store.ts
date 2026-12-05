/** 窗口大小的读写（要访问数据库和网络，所以和纯函数的 context-window.ts 分开，测试才不用起数据库） */
import { eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { getSetting, setSetting } from '../lib/settings.js';

const windowKey = (providerId: string, modelId: string) => `ctxwin:${providerId}:${modelId}`;

/** Ollama 的根地址：服务商登记的是 OpenAI 兼容地址（…/v1），/api/ps 在根上 */
export function ollamaRoot(baseUrl: string | null | undefined): string | null {
  if (!baseUrl) return null;
  try {
    const u = new URL(baseUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    u.pathname = u.pathname.replace(/\/+$/, '').replace(/\/v1$/, '') || '/';
    return u.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/** 从 /api/ps 的返回里找模型当前加载时的窗口（context_length）。没加载、或不是 Ollama → null */
export function windowFromPs(ps: unknown, modelId: string): number | null {
  const models = (ps as any)?.models;
  if (!Array.isArray(models)) return null;
  const norm = (s: unknown) => String(s ?? '').replace(/:latest$/, '');
  const m = models.find((x: any) => norm(x?.name) === norm(modelId) || norm(x?.model) === norm(modelId));
  const n = m?.context_length;
  return typeof n === 'number' && n > 0 ? n : null;
}

/** 按根地址缓存 /api/ps：加载中的模型几秒内不会变；不是 Ollama 的地址记一小时，免得每次运行都去问 */
const psCache = new Map<string, { at: number; ps: unknown | null }>();
const PS_TTL_MS = 15_000;
const NOT_OLLAMA_TTL_MS = 3_600_000;

/**
 * Ollama 运行时的实际窗口（模型加载时的 num_ctx）。
 * 不能用 /api/show 的 context_length：那是模型训练时支持的最大长度（qwen4:35b-a3b 报 1048576），实际窗口是 32768。
 * 窗口有多要紧：请求超过窗口时 Ollama 不报错，只留系统提示和最后一条消息、其余全部丢掉，done_reason 仍是 stop
 * （2026-12-05 实测：约 4 万 token 的请求只计入 57 个，模型照常回答、答案是编的）。所以必须在发送前就知道窗口。
 */
export async function liveOllamaWindow(baseUrl: string | null | undefined, modelId: string, fetchImpl: typeof fetch = fetch): Promise<number | null> {
  const root = ollamaRoot(baseUrl);
  if (!root) return null;
  const hit = psCache.get(root);
  const now = Date.now();
  if (hit && now - hit.at < (hit.ps === null ? NOT_OLLAMA_TTL_MS : PS_TTL_MS)) return windowFromPs(hit.ps, modelId);
  let ps: unknown | null = null;
  try {
    const res = await fetchImpl(`${root}/api/ps`, { signal: AbortSignal.timeout(1500) });
    if (res.ok) {
      const j = await res.json().catch(() => null);
      ps = Array.isArray((j as any)?.models) ? j : null;
    }
  } catch {
    // 连不上：不当成「不是 Ollama」，下次再问
    return hit ? windowFromPs(hit.ps, modelId) : null;
  }
  psCache.set(root, { at: now, ps });
  return windowFromPs(ps, modelId);
}

/** 测试用 */
export function clearPsCache() {
  psCache.clear();
}

/**
 * 窗口大小：Bot 设置里写明的优先；其次是 Ollama 报的运行时窗口；再次是以前被截断时学到的；都没有就不处理（大窗口的云端模型不需要）。
 * 未知时不猜一个默认值：猜大了等于没防护，猜小了会无谓地截掉上下文。
 */
export async function contextWindowOf(bot: { providerId?: string | null; modelId?: string | null; agentConfig?: { contextWindow?: number | null } }): Promise<number | null> {
  const set = bot.agentConfig?.contextWindow;
  if (typeof set === 'number' && set > 0) return set;
  if (!bot.providerId || !bot.modelId) return null;
  const [p] = await db.select({ kind: schema.providers.kind, baseUrl: schema.providers.baseUrl }).from(schema.providers).where(eq(schema.providers.id, bot.providerId)).catch(() => []);
  if (p?.kind === 'openai-compatible') {
    const live = await liveOllamaWindow(p.baseUrl, bot.modelId);
    if (live) return live;
  }
  const v = await getSetting<number>(windowKey(bot.providerId, bot.modelId)).catch(() => null);
  return typeof v === 'number' && v > 0 ? v : null;
}

/**
 * 这个 Bot 的服务商会不会在超窗时悄悄丢消息：只有 OpenAI 兼容接口（Ollama、llama.cpp 等本地服务）会。
 * Anthropic / OpenAI Responses 超窗直接报错；而且 Anthropic 开启思考时，遇到新的用户消息会去掉之前的思考内容，
 * 输入本来就会变少，用「输入变少」判断截断会误杀正常运行。
 */
export async function mayTruncateSilently(bot: { providerId?: string | null }): Promise<boolean> {
  if (!bot.providerId) return false;
  const [p] = await db.select({ kind: schema.providers.kind }).from(schema.providers).where(eq(schema.providers.id, bot.providerId)).catch(() => []);
  return p?.kind === 'openai-compatible';
}

export async function rememberWindow(bot: { providerId?: string | null; modelId?: string | null }, window: number) {
  if (!bot.providerId || !bot.modelId) return;
  await setSetting(windowKey(bot.providerId, bot.modelId), window).catch(() => {});
}
