import { eq, sql } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { newId } from './id.js';
import { getSetting, setSetting } from './settings.js';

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
export async function monthTokens(teamId: string, reader: Pick<typeof db, 'execute'> = db): Promise<number> {
  const r = await reader.execute(sql`
    select coalesce(sum(r.input_tokens + r.output_tokens), 0)::bigint as t
    from runs r join bots b on b.id = r.bot_id
    where b.team_id = ${teamId} and r.created_at >= (date_trunc('month', now() at time zone 'Asia/Shanghai') at time zone 'Asia/Shanghai')
      and r.created_at <= now()`);
  return Number((r.rows[0] as any).t);
}

/** Persist each provider response while tools may still be waiting, so cancellation does not erase reported usage.
 * Replayed call IDs replace their snapshot instead of adding tokens twice. Writes are serialized.
 * Background calls reuse the existing reflect category and never count as user tasks.
 */
export function usageRecorder(target: { runId: string } | { botId: string; conversationId: string; kind: string; parentRunId?: string; providerId?: string; modelId?: string }) {
  const calls = new Map<string, ReturnType<typeof normalizeUsage>>();
  const id = 'runId' in target ? target.runId : newId('run');
  const startedAt = new Date();
  let pending = Promise.resolve();
  const computeTotals = () =>
    [...calls.values()].reduce((a, b) => ({
      inputTokens: a.inputTokens + b.inputTokens, cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
      outputTokens: a.outputTokens + b.outputTokens, costUsd: a.costUsd === null && b.costUsd === null ? null : (a.costUsd ?? 0) + (b.costUsd ?? 0),
    }), { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: null } as ReturnType<typeof normalizeUsage>);
  const record = (event: { callId: string; usage: unknown }) => {
    calls.set(event.callId, normalizeUsage(event.usage));
    const totals = computeTotals();
    const usage = { ...totals, calls: calls.size, checkpoint: true,
      ...('runId' in target ? {} : { background: target.kind, parentRunId: target.parentRunId }) };
    const save = async () => {
      if ('runId' in target) await db.update(schema.runs).set({ ...totals, usage }).where(eq(schema.runs.id, id));
      else await db.insert(schema.runs).values({ id, botId: target.botId, conversationId: target.conversationId,
        trigger: 'reflect', status: 'succeeded', providerId: target.providerId, modelId: target.modelId, ...totals, usage, createdAt: startedAt, finishedAt: new Date() })
        .onConflictDoUpdate({ target: schema.runs.id, set: { ...totals, usage, finishedAt: new Date() } });
    };
    pending = pending.then(save);
    return pending;
  };
  record.totals = () => ({ ...computeTotals(), calls: calls.size });
  record.flush = () => pending;
  return record;
}

/** 常见文本模型参考单价（美元 / 百万 token：新输入、缓存命中、输出；仅用于未上报费用时的估算） */
const MODEL_PRICING: [RegExp, { input: number; cached: number; output: number }][] = [
  // OpenAI
  [/gpt-5\.4|gpt-5\.3|gpt-5\.2|gpt-5(?![.-](?:mini|nano))/i, { input: 2.5, cached: 0.25, output: 15 }],
  [/gpt-5[.-]mini/i, { input: 0.25, cached: 0.025, output: 2 }],
  [/gpt-5[.-]nano/i, { input: 0.05, cached: 0.005, output: 0.4 }],
  [/gpt-4\.1-nano/i, { input: 0.1, cached: 0.025, output: 0.4 }],
  [/gpt-4\.1-mini/i, { input: 0.4, cached: 0.1, output: 1.6 }],
  [/gpt-4\.1/i, { input: 2, cached: 0.5, output: 8 }],
  [/gpt-4o-mini/i, { input: 0.15, cached: 0.075, output: 0.6 }],
  [/gpt-4o/i, { input: 2.5, cached: 1.25, output: 10 }],
  [/o4-mini|o3-mini/i, { input: 1.1, cached: 0.275, output: 4.4 }],
  [/\bo3(?:\b|-)/i, { input: 2, cached: 0.5, output: 8 }],
  // Anthropic
  [/claude[- .]?(?:opus[- .]?4|4[- .]?opus|3[- .]?opus)/i, { input: 15, cached: 1.5, output: 75 }],
  [/claude[- .]?(?:sonnet[- .]?4|4[- .]?sonnet|3[.-][57][- .]?sonnet)/i, { input: 3, cached: 0.3, output: 15 }],
  [/claude[- .]?(?:haiku[- .]?4|4[- .]?haiku|3[.-]5[- .]?haiku)/i, { input: 0.8, cached: 0.08, output: 4 }],
  // DeepSeek
  [/deepseek[- .]?(?:reasoner|r1)/i, { input: 0.55, cached: 0.14, output: 2.19 }],
  [/deepseek[- .]?(?:chat|v3)/i, { input: 0.27, cached: 0.07, output: 1.1 }],
  // Google Gemini
  [/gemini[- .]?2\.5[- .]?pro/i, { input: 1.25, cached: 0.31, output: 10 }],
  [/gemini[- .]?2\.5[- .]?flash[- .]?lite/i, { input: 0.1, cached: 0.025, output: 0.4 }],
  [/gemini[- .]?2\.5[- .]?flash/i, { input: 0.3, cached: 0.075, output: 2.5 }],
  [/gemini[- .]?2\.0[- .]?flash/i, { input: 0.1, cached: 0.025, output: 0.4 }],
  // xAI Grok
  [/grok[- .]?3[- .]?mini/i, { input: 0.3, cached: 0.075, output: 0.5 }],
  [/grok[- .]?[34]/i, { input: 3, cached: 0.75, output: 15 }],
  // Qwen / Kimi / GLM
  [/qwen[- .]?(?:max|3-max)/i, { input: 1.6, cached: 0.4, output: 6.4 }],
  [/qwen[- .]?(?:plus|3-plus|coder)/i, { input: 0.4, cached: 0.1, output: 1.2 }],
  [/qwen[- .]?(?:turbo|flash)/i, { input: 0.05, cached: 0.015, output: 0.2 }],
  [/kimi[- .]?k2|moonshot/i, { input: 0.6, cached: 0.15, output: 2.5 }],
  [/glm[- .]?4/i, { input: 0.5, cached: 0.1, output: 2 }],
];

export function estimateCostUsd(modelId: string | null | undefined, inputTokens: number, cachedInputTokens: number, outputTokens: number): number | null {
  if (!modelId) return null;
  const clean = modelId.includes('/') ? modelId.slice(modelId.lastIndexOf('/') + 1) : modelId;
  const hit = MODEL_PRICING.find(([re]) => re.test(clean));
  if (!hit) return null;
  const [, p] = hit;
  const cached = Math.min(Math.max(0, cachedInputTokens), Math.max(0, inputTokens));
  const fresh = Math.max(0, inputTokens - cached);
  return (fresh * p.input + cached * p.cached + Math.max(0, outputTokens) * p.output) / 1_000_000;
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

/** 任务结束后检查月额度：当月首次达到 80% 或 100% 时发送一次预警通知 */
export async function maybeNotifyQuota(teamId: string, botId: string, conversationId?: string | null) {
  const limits = await getSetting<Limits>(LIMITS_KEY(teamId));
  if (!limits?.monthlyTokens) return;
  const used = await monthTokens(teamId);
  const pct = (used / limits.monthlyTokens) * 100;
  const level = pct >= 100 ? 100 : pct >= 80 ? 80 : 0;
  if (!level) return;
  const month = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' }).slice(0, 7);
  const key = `quota-alert:${teamId}:${month}`;
  const prev = (await getSetting<{ level: number }>(key))?.level ?? 0;
  if (prev >= level) return;
  await setSetting(key, { level });
  const { notify } = await import('./notify.js');
  await notify({
    botId,
    conversationId,
    kind: level >= 100 ? 'failed' : 'suggestion',
    title: level >= 100 ? '本月 token 额度已用完' : `本月 token 额度已用 ${Math.round(pct)}%`,
    body: `当前已用 ${used.toLocaleString()} / ${limits.monthlyTokens.toLocaleString()} token${level >= 100 ? '，新任务将被暂停，请在「用量统计」中调整额度。' : '，请注意控制定时任务与大对话消耗。'}`,
  });
}
