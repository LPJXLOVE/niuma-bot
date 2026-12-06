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

/**
 * 只探测本机和局域网地址。云端服务商（DeepSeek、Kimi、通义等）也是 OpenAI 兼容接口，
 * 但探测它们每次约 1.25 秒（2026-12-05 实测 api.deepseek.com/api/ps 返回 401），而且它们不会悄悄截断，没有必要。
 * 部署在公网上的 Ollama 需要在 Bot 设置里填写窗口（agentConfig.contextWindow）。
 */
export function isLocalHost(baseUrl: string | null | undefined): boolean {
  let host: string;
  try {
    host = new URL(baseUrl ?? '').hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return false;
  }
  if (host === 'localhost' || host.endsWith('.local') || host === 'host.docker.internal' || host === '::1') return true;
  if (/^(fc|fd)[0-9a-f]{2}:/.test(host) || host.startsWith('fe80:')) return true;
  const m = host.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

/** 按根地址缓存探测结果：加载中的模型几秒内不会变；确认不是 Ollama 的记一小时；连不上的记一分钟，免得每次运行都等超时 */
type Probe = { at: number; kind: 'ollama' | 'other' | 'down'; ps?: unknown };
const psCache = new Map<string, Probe>();
const TTL_MS: Record<Probe['kind'], number> = { ollama: 15_000, other: 3_600_000, down: 60_000 };

async function probe(root: string, fetchImpl: typeof fetch): Promise<Probe> {
  const hit = psCache.get(root);
  const now = Date.now();
  if (hit && now - hit.at < TTL_MS[hit.kind]) return hit;
  let res: Probe;
  try {
    const r = await fetchImpl(`${root}/api/ps`, { signal: AbortSignal.timeout(1500) });
    const j = r.ok ? await r.json().catch(() => null) : null;
    res = Array.isArray((j as any)?.models) ? { at: now, kind: 'ollama', ps: j } : { at: now, kind: 'other' };
  } catch {
    res = { at: now, kind: 'down' };
  }
  psCache.set(root, res);
  return res;
}

/**
 * Ollama 运行时的实际窗口（模型加载时的 num_ctx）。
 * 不能用 /api/show 的 context_length：那是模型训练时支持的最大长度（qwen4:35b-a3b 报 1048576），实际窗口是 32768。
 * 窗口有多要紧：请求超过窗口时 Ollama 不报错，只留系统提示和最后一条消息、其余全部丢掉，done_reason 仍是 stop
 * （2026-12-05 实测：约 4 万 token 的请求只计入 57 个，模型照常回答、答案是编的）。所以必须在发送前就知道窗口。
 */
export async function liveOllamaWindow(baseUrl: string | null | undefined, modelId: string, fetchImpl: typeof fetch = fetch): Promise<number | null> {
  const root = ollamaRoot(baseUrl);
  if (!root || !isLocalHost(root)) return null;
  const p = await probe(root, fetchImpl);
  return p.kind === 'ollama' ? windowFromPs(p.ps, modelId) : null;
}

/** 这个地址是不是 Ollama（/api/ps 返回了模型列表；和模型有没有加载无关） */
export async function isOllamaServer(baseUrl: string | null | undefined, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const root = ollamaRoot(baseUrl);
  if (!root || !isLocalHost(root)) return false;
  return (await probe(root, fetchImpl)).kind === 'ollama';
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
  const v = await getSetting<unknown>(windowKey(bot.providerId, bot.modelId)).catch(() => null);
  return readStoredWindow(v, Date.now());
}

/**
 * 猜出来的窗口过多久不再用。撑爆时报错里没写窗口，只能拿「上一步成功的输入」等当窗口，它比真实窗口小；
 * 记下之后发送前的检查会把每次请求压在它的 85% 以下，再也看不到更大的请求成功，这个值就永远长不回去。
 * 过期后按窗口未知处理，再撑爆一次就按最新的情况重新学（多一次被拒的请求和一次压缩）。报错里写明的窗口不过期。
 */
export const GUESSED_WINDOW_TTL_MS = 24 * 3600_000;

/** 存的值：旧格式是数字（准确值）；新格式 { window, guess, at } */
export function readStoredWindow(v: unknown, now: number): number | null {
  if (typeof v === 'number') return v > 0 ? v : null;
  if (!v || typeof v !== 'object') return null;
  const o = v as { window?: unknown; guess?: unknown; at?: unknown };
  if (typeof o.window !== 'number' || o.window <= 0) return null;
  if (o.guess && !(typeof o.at === 'number' && now - o.at < GUESSED_WINDOW_TTL_MS)) return null;
  return o.window;
}

/**
 * 这个 Bot 的服务商会不会在超窗时悄悄丢消息：只认确认是 Ollama 的（目前只在它上面实测到）。
 * 按证据开启，而不是按服务商类型排除：DeepSeek 等云端服务也是 OpenAI 兼容接口，超窗时报错；
 * 它们和 Anthropic 的思考模式在新的用户消息之后可能不再计入之前的思考内容，输入会变少，用「输入变少」判断截断会误杀正常运行。
 */
export async function mayTruncateSilently(bot: { providerId?: string | null }, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  if (!bot.providerId) return false;
  const [p] = await db.select({ kind: schema.providers.kind, baseUrl: schema.providers.baseUrl }).from(schema.providers).where(eq(schema.providers.id, bot.providerId)).catch(() => []);
  return p?.kind === 'openai-compatible' && (await isOllamaServer(p.baseUrl, fetchImpl));
}

export async function rememberWindow(bot: { providerId?: string | null; modelId?: string | null }, window: number, opts: { guess?: boolean } = {}) {
  if (!bot.providerId || !bot.modelId) return;
  await setSetting(windowKey(bot.providerId, bot.modelId), opts.guess ? { window, guess: true, at: Date.now() } : window).catch(() => {});
}
