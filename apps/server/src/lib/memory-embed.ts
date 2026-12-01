/**
 * 轻量语义向量计算：支持混合检索（BM25 + 余弦相似度），零外部向量库依赖。
 *
 * 优先级：
 * 1. 环境变量 MEMORY_EMBEDDING_URL / MEMORY_EMBEDDING_MODEL / MEMORY_EMBEDDING_API_KEY
 * 2. 团队内已配置的 OpenAI 服务商（自动使用 text-embedding-3-small）
 * 如果未配置或服务商不支持 /embeddings，自动按 teamId 冷却 1 小时并静默回退到纯 BM25，绝不阻塞主流程。
 */
import { createHash } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { decrypt } from './crypto.js';
import { redis } from './redis.js';

const CACHE_TTL_SEC = 7 * 86_400;
const DISABLED_TTL_SEC = 3600;
const EMBED_TIMEOUT_MS = 4_000;

const cacheKey = (model: string, text: string) => `mememb:v1:${createHash('sha1').update(`${model}\n${text}`).digest('hex')}`;
const disabledKey = (teamId: string) => `mememb:off:${teamId}`;

interface EmbedTarget {
  url: string;
  model: string;
  apiKey?: string;
}

async function resolveEmbedTarget(teamId: string): Promise<EmbedTarget | null> {
  if (process.env.MEMORY_EMBEDDING_DISABLED === '1') return null;
  if (process.env.MEMORY_EMBEDDING_URL && process.env.MEMORY_EMBEDDING_MODEL) {
    return {
      url: process.env.MEMORY_EMBEDDING_URL.replace(/\/+$/, ''),
      model: process.env.MEMORY_EMBEDDING_MODEL,
      apiKey: process.env.MEMORY_EMBEDDING_API_KEY || undefined,
    };
  }
  if (await redis.exists(disabledKey(teamId)).catch(() => 0)) return null;
  const providers = await db.select().from(schema.providers).where(eq(schema.providers.teamId, teamId)).orderBy(asc(schema.providers.createdAt));
  // 优先使用显式 OpenAI 服务商（支持 text-embedding-3-small）
  const openai = providers.find((p) => p.kind === 'openai' && p.apiKeyEnc);
  if (openai) {
    return {
      url: `${(openai.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '')}/embeddings`,
      model: process.env.MEMORY_EMBEDDING_MODEL || 'text-embedding-3-small',
      apiKey: decrypt(openai.apiKeyEnc!),
    };
  }
  return null;
}

/** 计算单段文本的语义向量；失败或未配置时返回 null */
export async function computeEmbedding(teamId: string, text: string): Promise<number[] | null> {
  const clean = text.trim().slice(0, 1500);
  if (!clean) return null;
  try {
    const target = await resolveEmbedTarget(teamId);
    if (!target) return null;
    const ck = cacheKey(target.model, clean);
    const cached = await redis.get(ck).catch(() => null);
    if (cached) {
      const parsed = JSON.parse(cached);
      if (Array.isArray(parsed) && parsed.length) return parsed;
    }
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (target.apiKey) headers.authorization = `Bearer ${target.apiKey}`;
    const res = await fetch(target.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: target.model, input: clean }),
      signal: AbortSignal.timeout(EMBED_TIMEOUT_MS),
    });
    if (!res.ok) {
      if (res.status === 404 || res.status === 400 || res.status === 401 || res.status === 403) {
        await redis.set(disabledKey(teamId), '1', 'EX', DISABLED_TTL_SEC).catch(() => {});
      }
      return null;
    }
    const j: any = await res.json();
    const vec = j?.data?.[0]?.embedding;
    if (!Array.isArray(vec) || !vec.length || typeof vec[0] !== 'number') return null;
    await redis.set(ck, JSON.stringify(vec), 'EX', CACHE_TTL_SEC).catch(() => {});
    return vec;
  } catch {
    return null;
  }
}
