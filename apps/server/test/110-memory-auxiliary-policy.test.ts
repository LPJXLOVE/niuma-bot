import assert from 'node:assert/strict';
import { it } from 'node:test';
import { auxiliaryPrice, rankAuxiliaryModels, type AuxiliaryProvider } from '../src/lib/memory-auxiliary-policy.js';
import { selectorModelSettings } from '../src/lib/memory-selector.js';
const p = (id: string, models: string[], teamId = 'team'): AuxiliaryProvider => ({ id, models, teamId, name: id, kind: 'openai-compatible' });
it('picks the cheapest reviewed registered model on the current provider, keeping provider affinity explicit', () => {
  const rows = [p('own', ['gpt-5.4-mini', 'gpt-6-luna', 'gpt-6-astra']), p('other', ['claude-haiku-5-5'])];
  const ranked = rankAuxiliaryModels({ teamId: 'team', providerId: 'own' }, rows);
  assert.equal(ranked[0].modelId, 'gpt-6-luna'); assert.equal(ranked[0].reason, 'same-provider-cheap');
  assert.equal(ranked.some(r => r.modelId === 'gpt-6-astra'), false);
});
it('finds cheap team candidates without Flash; filters other teams, unknown prices and name-only heuristics', () => {
  const ranked = rankAuxiliaryModels({ teamId: 'team', providerId: 'expensive' }, [p('expensive', ['claude-opus-5-5']), p('cheap', ['gpt-5.4-mini']), p('foreign', ['deepseek-flash'], 'another'), p('custom', ['custom-super-mini', 'embedding-flash'])]);
  assert.deepEqual(ranked.map(r => r.modelId), ['gpt-5.4-mini']);
  assert.equal(auxiliaryPrice('gpt-5.4-mini-audio'), null);
  assert.equal(auxiliaryPrice('gpt-5.4-mini-2026-03-17')?.input, .75);
  assert.equal(auxiliaryPrice('my/deepseek-flash'), null);
});
it('honors an explicit model only inside its team and registry; expensive explicit choices are not automatic', () => {
  const providers = [p('own', ['custom-model', 'deepseek-flash']), p('foreign', ['custom-model'], 'elsewhere')];
  const bot = { teamId: 'team', agentConfig: { memoryAuxiliaryModel: { providerId: 'own', modelId: 'custom-model' } } };
  assert.equal(rankAuxiliaryModels(bot, providers)[0].reason, 'explicit');
  assert.equal(rankAuxiliaryModels(bot, providers)[0].price, null);
  assert.deepEqual(rankAuxiliaryModels({ ...bot, agentConfig: { memoryAuxiliaryModel: { providerId: 'foreign', modelId: 'custom-model' } } }, providers), []);
  assert.deepEqual(rankAuxiliaryModels({ ...bot, agentConfig: { memoryAuxiliaryEnabled: false } }, providers), []);
  assert.deepEqual(rankAuxiliaryModels({ teamId: 'team' }, [p('own', ['claude-opus-5-5'])]), []);
});
it('uses provider-specific short-output settings instead of inheriting expensive reasoning', () => {
  const openai = selectorModelSettings({ modelId: 'gpt-6-luna', provider: 'openai.responses' } as any);
  assert.equal(openai.providerOptions?.openai.reasoningEffort, 'none'); assert.equal(openai.temperature, undefined);
  const haiku = selectorModelSettings({ modelId: 'claude-haiku-5-5', provider: 'anthropic.messages' } as any);
  assert.deepEqual(haiku.providerOptions?.anthropic.thinking, { type: 'disabled' }); assert.equal(haiku.temperature, undefined);
});
