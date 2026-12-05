/** Reviewed reference prices, USD / million tokens; never an assertion about reseller billing. */
export const AUXILIARY_PRICE_CHECKED_AT = '2026-12-05';
export interface AuxiliaryPrice { input: number; output: number; source: string; basis: string }
const PRICES: { match: RegExp; price: AuxiliaryPrice }[] = [
  { match: /^deepseek-(?:v4-)?flash(?:-vision-exp)?$/i, price: { input: .3, output: 1.2, source: 'https://api-docs.deepseek.com/quick_start/pricing/', basis: 'conservative peak reference rate' } },
  { match: /^gpt-6-luna$/i, price: { input: .1, output: .5, source: 'https://developers.openai.com/api/docs/models/gpt-6-luna', basis: 'standard reference rate' } },
  { match: /^gpt-5\.4-mini(?:-\d{4}-\d{2}-\d{2})?$/i, price: { input: .75, output: 4.5, source: 'https://developers.openai.com/api/docs/models/gpt-5.4-mini', basis: 'standard reference rate' } },
  { match: /^claude-haiku-4-5(?:-\d{8})?$/i, price: { input: 1, output: 5, source: 'https://platform.claude.com/docs/en/models/haiku-4-5/overview', basis: 'standard reference rate' } },
  { match: /^claude-haiku-5-5(?:-\d{8})?$/i, price: { input: .1, output: .5, source: 'https://platform.claude.com/docs/en/models/haiku-5-5/overview', basis: 'reference rate for input <= 100k tokens; reseller rates unknown' } },
];
export function auxiliaryPrice(modelId: string): AuxiliaryPrice | null {
  // Only recognize exact documented IDs. A model named "custom-mini" is not evidence of a price.
  return PRICES.find(p => p.match.test(modelId))?.price ?? null;
}
export interface AuxiliaryProvider { id: string; teamId: string; name: string; kind: string; models: string[] }
export interface AuxiliaryBot { teamId: string; providerId?: string | null; agentConfig?: { memoryAuxiliaryEnabled?: boolean; memoryAuxiliaryModel?: { providerId: string; modelId: string } | null } | null }
export interface AuxiliaryCandidate { providerId: string; providerName: string; modelId: string; price: AuxiliaryPrice | null; score: number; reason: 'explicit' | 'same-provider-cheap' | 'team-cheap' }
export function rankAuxiliaryModels(bot: AuxiliaryBot, providers: AuxiliaryProvider[]): AuxiliaryCandidate[] {
  if (bot.agentConfig?.memoryAuxiliaryEnabled === false) return [];
  const own = providers.filter(p => p.teamId === bot.teamId);
  const override = bot.agentConfig?.memoryAuxiliaryModel;
  if (override) {
    const p = own.find(p => p.id === override.providerId && p.models.includes(override.modelId));
    return p ? [{ providerId: p.id, providerName: p.name, modelId: override.modelId, price: auxiliaryPrice(override.modelId), score: 0, reason: 'explicit' }] : [];
  }
  return own.flatMap(p => [...new Set(p.models)].flatMap(modelId => {
    const price = auxiliaryPrice(modelId);
    // Small-task reference ceiling; unknown/expensive models are never a silent fallback.
    if (!price || price.input > 1 || price.output > 5) return [];
    const same = p.id === bot.providerId;
    return [{ providerId: p.id, providerName: p.name, modelId, price, score: price.input * 2000 + price.output * 256,
      reason: same ? 'same-provider-cheap' as const : 'team-cheap' as const }];
  })).sort((a,b) => Number(b.reason === 'same-provider-cheap') - Number(a.reason === 'same-provider-cheap') || a.score-b.score || a.providerId.localeCompare(b.providerId) || a.modelId.localeCompare(b.modelId));
}
