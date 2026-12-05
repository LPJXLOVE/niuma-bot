import { eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { buildModel } from '../models/registry.js';
import { AUXILIARY_PRICE_CHECKED_AT, rankAuxiliaryModels, type AuxiliaryCandidate } from './memory-auxiliary-policy.js';
import { redis } from './redis.js';
import { createHash } from 'node:crypto';

const COOLDOWN_MS = 5 * 60_000;
const cooldownKey = (key: string) => `memaux:cooldown:${key}`;
type Bot = typeof schema.bots.$inferSelect;
const identity = (p: typeof schema.providers.$inferSelect, modelId: string) => createHash('sha256').update(JSON.stringify([p.id, p.kind, p.baseUrl, p.apiKeyEnc, modelId])).digest('hex');

export async function memoryAuxiliaryStatus(bot: Bot) {
  const providers = await db.select().from(schema.providers).where(eq(schema.providers.teamId, bot.teamId));
  const now = Date.now();
  const credentialed = providers.filter(p => {
    if (p.apiKeyEnc) return true;
    if (p.kind !== 'openai-compatible' || !p.baseUrl) return false;
    try { return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(p.baseUrl).hostname); } catch { return false; }
  });
  const ranked = rankAuxiliaryModels(bot, credentialed);
  const keys = ranked.map(c => cooldownKey(identity(providers.find(p => p.id === c.providerId)!, c.modelId)));
  const stored = keys.length ? await redis.mget(...keys).catch(() => []) : [];
  const candidates = ranked.map((candidate, index) => {
    const coolingUntil = Number(stored[index] ?? 0);
    return { ...candidate, coolingUntil: coolingUntil > now ? new Date(coolingUntil).toISOString() : null };
  });
  const selected = candidates.find(c => !c.coolingUntil) ?? null;
  return { enabled: bot.agentConfig?.memoryAuxiliaryEnabled !== false, selection: bot.agentConfig?.memoryAuxiliaryModel ? 'explicit' : 'automatic',
    selected, candidates, referencePricesCheckedAt: AUXILIARY_PRICE_CHECKED_AT,
    note: 'Reference-price ranking only; configured proxies may charge differently. Availability is confirmed only by an actual call.',
    fallback: 'lexical', reason: selected ? selected.reason : bot.agentConfig?.memoryAuxiliaryEnabled === false ? 'disabled' : candidates.length ? 'all-candidates-cooling' : 'no-eligible-registered-model',
  };
}
export interface ResolvedAuxiliary { model: ReturnType<typeof buildModel>; candidate: AuxiliaryCandidate; fail: () => Promise<void> }
export async function resolveMemoryAuxiliary(bot: Bot): Promise<ResolvedAuxiliary | null> {
  const status = await memoryAuxiliaryStatus(bot);
  if (!status.selected) return null;
  const [p] = await db.select().from(schema.providers).where(eq(schema.providers.id, status.selected.providerId));
  if (!p || p.teamId !== bot.teamId || !p.models.includes(status.selected.modelId)) return null;
  const key = identity(p, status.selected.modelId);
  const fail = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([redis.set(cooldownKey(key), String(Date.now() + COOLDOWN_MS), 'PX', COOLDOWN_MS).catch(() => {}), new Promise<void>(resolve => { timer = setTimeout(resolve, 200); })]); }
    finally { clearTimeout(timer); }
  };
  try {
    return { model: buildModel(p, status.selected.modelId, null, { maxNetworkRetries: 0 }), candidate: status.selected, fail };
  } catch { await fail(); return null; }
}
