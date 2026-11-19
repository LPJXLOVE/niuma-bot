import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { getSetting } from './settings.js';

/** 把不同引擎的用量格式统一成 输入（含缓存命中）/ 其中缓存命中 / 输出 token + 费用 */
export function normalizeUsage(u: any): { inputTokens: number; cachedInputTokens: number; outputTokens: number; costUsd: number | null } {
  if (!u || typeof u !== 'object') return { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: null };
  const n = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
  // AI SDK：inputTokens（含缓存）+ inputTokenDetails.cacheReadTokens
  if ('inputTokens' in u || 'outputTokens' in u)
    return { inputTokens: n(u.inputTokens), cachedInputTokens: n(u.inputTokenDetails?.cacheReadTokens ?? u.cachedInputTokens), outputTokens: n(u.outputTokens), costUsd: null };
  // Claude Code：input_tokens 不含缓存，缓存读写另算，另有 costUsd
  if ('cache_read_input_tokens' in u || 'cache_creation_input_tokens' in u) {
    const input = n(u.input_tokens) + n(u.cache_read_input_tokens) + n(u.cache_creation_input_tokens);
    return { inputTokens: input, cachedInputTokens: n(u.cache_read_input_tokens), outputTokens: n(u.output_tokens), costUsd: typeof u.costUsd === 'number' ? u.costUsd : null };
  }
  // Antigravity：input_tokens 不含缓存，cache_read_tokens 另算
  if ('cache_read_tokens' in u) {
    return { inputTokens: n(u.input_tokens) + n(u.cache_read_tokens), cachedInputTokens: n(u.cache_read_tokens), outputTokens: n(u.output_tokens), costUsd: null };
  }
  // Codex：input_tokens 已含缓存命中，cached_input_tokens 是其中命中的部分
  return { inputTokens: n(u.input_tokens), cachedInputTokens: n(u.cached_input_tokens), outputTokens: n(u.output_tokens), costUsd: typeof u.costUsd === 'number' ? u.costUsd : null };
}

export interface Limits { monthlyTokens: number | null }
export const LIMITS_KEY = (teamId: string) => `limits:${teamId}`;

/** 本月（自然月）已用 token */
export async function monthTokens(teamId: string): Promise<number> {
  const r = await db.execute(sql`
    select coalesce(sum(r.input_tokens + r.output_tokens), 0)::bigint as t
    from runs r join bots b on b.id = r.bot_id
    where b.team_id = ${teamId} and r.created_at >= date_trunc('month', now())`);
  return Number((r.rows[0] as any).t);
}

/** 超出团队额度时抛 429 */
export async function assertWithinLimit(teamId: string) {
  const limits = await getSetting<Limits>(LIMITS_KEY(teamId));
  if (!limits?.monthlyTokens) return;
  const used = await monthTokens(teamId);
  if (used >= limits.monthlyTokens) {
    throw Object.assign(new Error(`本月 token 用量已达团队上限（${used.toLocaleString()} / ${limits.monthlyTokens.toLocaleString()}），请联系团队管理员调整额度`), { statusCode: 429 });
  }
}
