import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { getSetting } from './settings.js';

/** 把不同引擎的用量格式统一成 输入 / 输出 token + 费用 */
export function normalizeUsage(u: any): { inputTokens: number; outputTokens: number; costUsd: number | null } {
  if (!u || typeof u !== 'object') return { inputTokens: 0, outputTokens: 0, costUsd: null };
  const n = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
  // AI SDK：inputTokens / outputTokens
  if ('inputTokens' in u || 'outputTokens' in u) return { inputTokens: n(u.inputTokens), outputTokens: n(u.outputTokens), costUsd: null };
  // Claude Code：input_tokens + 缓存读写，另有 costUsd；Codex：input_tokens（已含缓存命中）
  const input = n(u.input_tokens) + n(u.cache_read_input_tokens) + n(u.cache_creation_input_tokens);
  return { inputTokens: input, outputTokens: n(u.output_tokens), costUsd: typeof u.costUsd === 'number' ? u.costUsd : null };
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
