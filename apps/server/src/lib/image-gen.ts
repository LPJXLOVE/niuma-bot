/**
 * 图片生成（对应 Grok Bot 的 generate_image）：Bot 用 generate_image 工具按描述生成图片，存进工作区并显示在对话里。
 * 用哪个模型由团队在「模型」页里选（任何提供 /images/generations 的 OpenAI 兼容服务：OpenAI gpt-image-1 / dall-e-3、xAI、智谱 CogView、SiliconFlow、OpenRouter 上的图片模型…）。
 */
import { and, eq, gte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { decrypt } from './crypto.js';
import { newId } from './id.js';
import { getSetting, setSetting } from './settings.js';

/** dailyLimit：24 小时内最多生成几张（0 = 不限制，默认 50）；unitPriceUsd：用户填的单张估价，只用来统计 */
export const DEFAULT_DAILY_LIMIT = 50;
/** 模型 ID 看起来是图片模型（拉取模型列表时用来分到「图片模型」里） */
export const isImageModelId = (id: string) => /image|dall-?e|flux|cogview|kolors|stable[-_ ]?diffusion|sdxl|imagen|seedream|wanx|midjourney|recraft/i.test(id);
export interface ImageTarget { provider: typeof schema.providers.$inferSelect; modelId: string }
/** 团队级只有一个设置：24 小时内最多生成几张（0 = 不限制），和每月 token 额度一样放在「用量」页 */
const LIMIT_KEY = (teamId: string) => `image-limit:${teamId}`;
export const getImageLimit = async (teamId: string) => (await getSetting<{ dailyLimit: number }>(LIMIT_KEY(teamId)))?.dailyLimit ?? DEFAULT_DAILY_LIMIT;
export const setImageLimit = (teamId: string, dailyLimit: number) => setSetting(LIMIT_KEY(teamId), { dailyLimit });

export const ASPECTS = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'] as const;
export type Aspect = (typeof ASPECTS)[number];
/** 常见服务商支持的尺寸里最接近的（gpt-image-1：1024×1024 / 1536×1024 / 1024×1536） */
export const sizeFor = (a: Aspect | undefined) => (!a || a === '1:1' ? '1024x1024' : ['16:9', '4:3', '3:2'].includes(a) ? '1536x1024' : '1024x1536');

const bad = (msg: string, statusCode = 400) => Object.assign(new Error(msg), { statusCode });

/** 这个 Bot 选的图片模型：服务商还在、不是不支持图片的 Anthropic、模型还登记在服务商的图片模型里才算数 */
export async function resolveImageTarget(bot: { teamId: string; agentConfig?: { imageModel?: { providerId: string; modelId: string } | null } | null }): Promise<ImageTarget | null> {
  const sel = bot.agentConfig?.imageModel;
  if (!sel?.providerId || !sel.modelId) return null;
  const [provider] = await db.select().from(schema.providers).where(and(eq(schema.providers.id, sel.providerId), eq(schema.providers.teamId, bot.teamId)));
  if (!provider || provider.kind === 'anthropic') return null;
  return { provider, modelId: sel.modelId };
}

export function sniffImage(b: Buffer): { mime: string; ext: string } {
  if (b.length > 4 && b[0] === 0x89 && b[1] === 0x50) return { mime: 'image/png', ext: 'png' };
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8) return { mime: 'image/jpeg', ext: 'jpg' };
  if (b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  return { mime: 'image/png', ext: 'png' };
}

/** 图片宽高（只认 PNG 和 JPEG，其他返回 null） */
export function imageDimensions(b: Buffer): { width: number; height: number } | null {
  if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    for (let i = 2; i + 9 < b.length;) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
      i += 2 + b.readUInt16BE(i + 2);
    }
  }
  return null;
}

/** 最近 24 小时生成了几张（含设置页的试生成） */
export async function imagesLast24h(teamId: string): Promise<number> {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.imageGenerations).where(and(eq(schema.imageGenerations.teamId, teamId), gte(schema.imageGenerations.createdAt, sql`now() - interval '24 hours'`)));
  return r?.n ?? 0;
}

/** 最近 N 天每个图片模型生成了几张（模型页显示用；含设置页的试生成） */
export async function imagesByModel(teamId: string, days = 30): Promise<Record<string, number>> {
  const rows = await db
    .select({ model: schema.imageGenerations.model, n: sql<number>`count(*)::int` })
    .from(schema.imageGenerations)
    .where(and(eq(schema.imageGenerations.teamId, teamId), gte(schema.imageGenerations.createdAt, sql`now() - make_interval(days => ${days})`)))
    .groupBy(schema.imageGenerations.model);
  return Object.fromEntries(rows.map((r) => [r.model, r.n]));
}

/** 每日上限：到了就拒绝（返回给 Bot 的话要说明白，免得它换个法子反复试） */
export async function assertImageQuota(teamId: string) {
  const limit = await getImageLimit(teamId);
  if (!limit) return;
  const used = await imagesLast24h(teamId);
  if (used >= limit) throw bad(`最近 24 小时已经生成了 ${used} 张图片，达到团队设置的上限（${limit} 张）。不要再尝试生成；告诉用户，让管理员在「用量」页调整图片上限。`, 429);
}

export async function recordImage(teamId: string, o: { botId?: string | null; runId?: string | null; model: string; costUsd?: number | null }) {
  await db.insert(schema.imageGenerations).values({ id: newId('img'), teamId, botId: o.botId ?? null, runId: o.runId ?? null, model: o.model, costUsd: o.costUsd ?? null });
}

/** 服务商返回的错误 → 给用户和 Bot 看得懂的话；内容被安全策略拦截要单独说明（换描述，不要重试同一个） */
export function explainImageError(status: number, body: string): string {
  let msg = body.slice(0, 300);
  let code = '';
  try {
    const j = JSON.parse(body);
    msg = String(j?.error?.message ?? j?.message ?? j?.error ?? msg);
    code = String(j?.error?.code ?? j?.code ?? j?.error?.type ?? '');
  } catch { /* 不是 JSON，按原文 */ }
  if (/content_policy|moderation|safety|sensitive|policy_violation|blocked/i.test(`${code} ${msg}`)) return `图片被服务商的内容安全策略拦截了（${msg.slice(0, 120)}）。换一个描述再试，不要原样重试。`;
  // 有的服务商（比如 xAI）Key 错了返回的是 400
  if (status === 401 || status === 403 || /api[ _-]?key|invalid.{0,12}(token|key)|unauthori[sz]ed|令牌|authentication/i.test(msg)) return `服务商拒绝了请求（${status}）：检查 API Key 是否正确、是否有图片生成权限。${msg ? `原话：${msg.slice(0, 100)}` : ''}`;
  if (status === 404) return '这个服务商没有图片生成接口（/images/generations），或者模型名不对';
  if (status === 429) return '服务商限流了，稍后再试';
  return `图片生成失败（${status}）：${msg.slice(0, 200)}`;
}

async function post(url: string, headers: Record<string, string>, body: BodyInit, json: boolean) {
  const res = await fetch(url, { method: 'POST', headers: { ...(json ? { 'content-type': 'application/json' } : {}), ...headers }, body, signal: AbortSignal.timeout(180_000) });
  const text = await res.text();
  return { ok: res.ok, status: res.status, text };
}

async function pick(text: string): Promise<Buffer> {
  const j = JSON.parse(text);
  const item = j?.data?.[0];
  if (item?.b64_json) return Buffer.from(item.b64_json, 'base64');
  if (item?.url) {
    const r = await fetch(item.url, { signal: AbortSignal.timeout(60_000) });
    if (!r.ok) throw new Error(`下载生成的图片失败（${r.status}）`);
    return Buffer.from(await r.arrayBuffer());
  }
  throw new Error('服务商没有返回图片');
}

/** 生成一张图。reference：参考图（走 /images/edits，要服务商支持） */
export async function generateImage(target: ImageTarget, opts: { prompt: string; aspectRatio?: Aspect; reference?: { data: Buffer; mime: string; name: string }[] }): Promise<{ bytes: Buffer; mime: string; ext: string; model: string; costUsd: number | null }> {
  const p = target.provider;
  const cfg = { modelId: target.modelId };
  const base = (p.baseUrl || (p.kind === 'openai' ? 'https://api.openai.com/v1' : '')).replace(/\/$/, '');
  if (!base) throw bad(`服务商 ${p.name} 缺少 Base URL`);
  const headers: Record<string, string> = p.apiKeyEnc ? { authorization: `Bearer ${decrypt(p.apiKeyEnc)}` } : {};
  const size = sizeFor(opts.aspectRatio);
  const prompt = opts.prompt.trim().slice(0, 4000);

  const call = (withSize: string | null) => {
    if (opts.reference?.length) {
      const fd = new FormData();
      fd.set('model', cfg.modelId);
      fd.set('prompt', prompt);
      if (withSize) fd.set('size', withSize);
      for (const r of opts.reference.slice(0, 4)) fd.append(opts.reference.length > 1 ? 'image[]' : 'image', new Blob([new Uint8Array(r.data)], { type: r.mime }), r.name);
      return post(`${base}/images/edits`, headers, fd, false);
    }
    return post(`${base}/images/generations`, headers, JSON.stringify({ model: cfg.modelId, prompt, n: 1, ...(withSize ? { size: withSize } : {}) }), true);
  };
  // 有的服务商不认某些尺寸（或根本没有 size 参数）：换成 1024×1024，再不行就不传
  let r = await call(size);
  if (!r.ok && r.status === 400 && /size|dimension|resolution/i.test(r.text)) r = await call(size === '1024x1024' ? null : '1024x1024');
  if (!r.ok && r.status === 400 && /size|dimension|resolution/i.test(r.text)) r = await call(null);
  if (!r.ok) throw bad(explainImageError(r.status, r.text), r.status === 429 ? 429 : 502);
  const bytes = await pick(r.text).catch((e) => { throw bad(e.message, 502); });
  const kind = sniffImage(bytes);
  return { bytes, ...kind, model: cfg.modelId, costUsd: p.imagePriceUsd ?? null };
}
