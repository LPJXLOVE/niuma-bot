/**
 * 轻量语义向量计算：支持混合检索（BM25 + 余弦相似度），零外部向量库依赖。
 *
 * 优先级：
 * 1. 环境变量 MEMORY_EMBEDDING_URL / MEMORY_EMBEDDING_MODEL / MEMORY_EMBEDDING_API_KEY
 * 2. 团队内已配置的支持 /embeddings 的服务商，按优先级尝试：
 *    openai → openai-responses → openai-compatible（需要非空 baseUrl）
 *    每个服务商独立冷却（mememb:off:prov:<id>），首个可用服务商缓存 1 小时（mememb:good:<teamId>），
 *    不会因为团队里第一个中转站不支持 /embeddings 就把整个团队一刀切关闭。
 */
import { createHash } from 'node:crypto';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { decrypt } from './crypto.js';
import { redis } from './redis.js';

const CACHE_TTL_SEC = 7 * 86_400;
const DISABLED_TTL_SEC = 3600;
const GOOD_PROVIDER_TTL_SEC = 3600;
const EMBED_TIMEOUT_MS = 4_000;

const cacheKey = (model: string, text: string) => `mememb:v1:${createHash('sha1').update(`${model}\n${text}`).digest('hex')}`;
const disabledProviderKey = (providerId: string) => `mememb:off:prov:${providerId}`;
const goodProviderKey = (teamId: string) => `mememb:good:${teamId}`;

/** Opt-in: ordinary memory use must not silently make paid embedding calls. */
export function embeddingsEnabled(): boolean {
  return process.env.MEMORY_EMBEDDING_DISABLED !== '1' &&
    (process.env.MEMORY_EMBEDDING_ENABLED === '1' || process.env.MEMORY_EMBEDDING_DISABLED === '0');
}

export interface EmbedTarget {
  providerId?: string;
  url: string;
  model: string;
  apiKey?: string;
}

export interface EmbedProviderRow {
  id: string;
  kind: string;
  baseUrl?: string | null;
  apiKeyEnc?: string | null;
}

const KIND_PRIORITY: Record<string, number> = {
  openai: 0,
  'openai-responses': 1,
  'openai-compatible': 2,
};

/** 按兼容性优先级筛选并排序可用于 /embeddings 的服务商（纯函数，便于测试） */
export function orderEmbedProviders<T extends EmbedProviderRow>(providers: T[], preferredId?: string | null): T[] {
  const candidates = providers.filter((p) => {
    if (!p.apiKeyEnc) return false;
    if (p.kind === 'openai' || p.kind === 'openai-responses') return true;
    if (p.kind === 'openai-compatible') return !!(p.baseUrl && p.baseUrl.trim());
    return false;
  });
  return candidates.sort((a, b) => {
    if (preferredId && a.id === preferredId && b.id !== preferredId) return -1;
    if (preferredId && b.id === preferredId && a.id !== preferredId) return 1;
    return (KIND_PRIORITY[a.kind] ?? 9) - (KIND_PRIORITY[b.kind] ?? 9);
  });
}

export function buildEmbedUrl(p: Pick<EmbedProviderRow, 'kind' | 'baseUrl'>): string {
  const raw = (p.baseUrl?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '');
  return raw.endsWith('/embeddings') ? raw : `${raw}/embeddings`;
}

async function resolveEmbedTargets(teamId: string): Promise<EmbedTarget[]> {
  if (!embeddingsEnabled()) return [];
  if (process.env.MEMORY_EMBEDDING_URL && process.env.MEMORY_EMBEDDING_MODEL) {
    return [
      {
        url: process.env.MEMORY_EMBEDDING_URL.replace(/\/+$/, ''),
        model: process.env.MEMORY_EMBEDDING_MODEL,
        apiKey: process.env.MEMORY_EMBEDDING_API_KEY || undefined,
      },
    ];
  }
  const preferredId = await redis.get(goodProviderKey(teamId)).catch(() => null);
  const providers = await db.select().from(schema.providers).where(eq(schema.providers.teamId, teamId)).orderBy(asc(schema.providers.createdAt));
  const ordered = orderEmbedProviders(providers, preferredId);
  if (!ordered.length) return [];

  const model = process.env.MEMORY_EMBEDDING_MODEL || 'text-embedding-3-small';
  const out: EmbedTarget[] = [];
  for (const p of ordered) {
    if (await redis.exists(disabledProviderKey(p.id)).catch(() => 0)) continue;
    try {
      out.push({
        providerId: p.id,
        url: buildEmbedUrl(p),
        model,
        apiKey: decrypt(p.apiKeyEnc!),
      });
    } catch {
      /* 密钥解密失败跳过该服务商 */
    }
  }
  return out;
}

/** 计算单段文本的语义向量；支持多服务商自动降级尝试，失败或未配置时返回 null */
export async function computeEmbedding(teamId: string, text: string): Promise<number[] | null> {
  if (!embeddingsEnabled()) return null;
  const clean = text.trim().slice(0, 1500);
  if (!clean) return null;
  try {
    const targets = await resolveEmbedTargets(teamId);
    if (!targets.length) return null;

    // 先查缓存（按第一个可用目标的 model 命中）
    const ck = cacheKey(targets[0].model, clean);
    const cached = await redis.get(ck).catch(() => null);
    if (cached) {
      const parsed = JSON.parse(cached);
      if (Array.isArray(parsed) && parsed.length) return parsed;
    }

    for (const target of targets) {
      try {
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (target.apiKey) headers.authorization = `Bearer ${target.apiKey}`;
        const res = await fetch(target.url, {
          method: 'POST',
          headers,
          body: JSON.stringify({ model: target.model, input: clean }),
          signal: AbortSignal.timeout(EMBED_TIMEOUT_MS),
        });
        if (!res.ok) {
          if (target.providerId && [400, 401, 403, 404, 405, 422, 501].includes(res.status)) {
            await redis.set(disabledProviderKey(target.providerId), '1', 'EX', DISABLED_TTL_SEC).catch(() => {});
          }
          continue;
        }
        const j: any = await res.json();
        const vec = j?.data?.[0]?.embedding;
        if (!Array.isArray(vec) || !vec.length || typeof vec[0] !== 'number') {
          if (target.providerId) await redis.set(disabledProviderKey(target.providerId), '1', 'EX', DISABLED_TTL_SEC).catch(() => {});
          continue;
        }
        if (target.providerId) await redis.set(goodProviderKey(teamId), target.providerId, 'EX', GOOD_PROVIDER_TTL_SEC).catch(() => {});
        await redis.set(cacheKey(target.model, clean), JSON.stringify(vec), 'EX', CACHE_TTL_SEC).catch(() => {});
        return vec;
      } catch {
        continue;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** 增量回填团队下缺失向量的记忆（memories / user_profiles / team_memories）；首次返回 null 立刻停手，不浪费请求 */
export async function backfillTeamEmbeddings(teamId: string, limit = 30): Promise<{ updated: number; attempted: number }> {
  let remaining = Math.max(0, limit);
  let updated = 0;
  let attempted = 0;
  if (!remaining || !embeddingsEnabled()) return { updated, attempted };

  const bots = await db.select({ id: schema.bots.id }).from(schema.bots).where(eq(schema.bots.teamId, teamId));
  const botIds = bots.map((b) => b.id);
  if (botIds.length) {
    const rows = await db
      .select({ id: schema.memories.id, title: schema.memories.title, content: schema.memories.content })
      .from(schema.memories)
      .where(and(inArray(schema.memories.botId, botIds), isNull(schema.memories.embedding)))
      .limit(remaining);
    for (const r of rows) {
      attempted++;
      const vec = await computeEmbedding(teamId, `${r.title ?? ''}\n${r.content}`);
      if (!vec) return { updated, attempted };
      await db.update(schema.memories).set({ embedding: vec }).where(eq(schema.memories.id, r.id));
      updated++;
      remaining--;
      if (!remaining) return { updated, attempted };
    }
  }

  const profiles = await db
    .select({ id: schema.userProfiles.id, title: schema.userProfiles.title, content: schema.userProfiles.content })
    .from(schema.userProfiles)
    .where(and(eq(schema.userProfiles.teamId, teamId), isNull(schema.userProfiles.embedding)))
    .limit(remaining);
  for (const r of profiles) {
    attempted++;
    const vec = await computeEmbedding(teamId, `${r.title ?? ''}\n${r.content}`);
    if (!vec) return { updated, attempted };
    await db.update(schema.userProfiles).set({ embedding: vec }).where(eq(schema.userProfiles.id, r.id));
    updated++;
    remaining--;
    if (!remaining) return { updated, attempted };
  }

  const shared = await db
    .select({ id: schema.teamMemories.id, title: schema.teamMemories.title, content: schema.teamMemories.content })
    .from(schema.teamMemories)
    .where(and(eq(schema.teamMemories.teamId, teamId), isNull(schema.teamMemories.embedding)))
    .limit(remaining);
  for (const r of shared) {
    attempted++;
    const vec = await computeEmbedding(teamId, `${r.title ?? ''}\n${r.content}`);
    if (!vec) return { updated, attempted };
    await db.update(schema.teamMemories).set({ embedding: vec }).where(eq(schema.teamMemories.id, r.id));
    updated++;
    remaining--;
    if (!remaining) return { updated, attempted };
  }

  return { updated, attempted };
}
