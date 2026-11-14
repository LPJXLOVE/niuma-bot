import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { claudeModels, codexModels } from '../src/lib/agent-models.js';

describe('本机 Agent 的模型列表', () => {
  it('Codex：读取模型缓存（不含隐藏的）和顶层默认模型', () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'codex-home-'));
    writeFileSync(
      path.join(home, 'models_cache.json'),
      JSON.stringify({ models: [{ slug: 'm-a', display_name: 'Model A', description: '快', visibility: 'list' }, { slug: 'm-hidden', visibility: 'hide' }, { slug: 'm-b' }] }),
    );
    writeFileSync(path.join(home, 'config.toml'), 'model = "m-a"\napproval_policy = "never"\n\n[profiles.fast]\nmodel = "m-b"\n');
    const r = codexModels(home);
    assert.deepEqual(r.models.map((m) => m.id), ['m-a', 'm-b']);
    assert.equal(r.models[0].name, 'Model A');
    assert.equal(r.defaultModel, 'm-a', '小节里的 model 不算默认');
  });

  it('Codex：没有缓存和配置时返回空列表', () => {
    const r = codexModels(mkdtempSync(path.join(os.tmpdir(), 'codex-empty-')));
    assert.deepEqual(r, { models: [], defaultModel: null });
  });

  it('Claude Code：提供别名，默认模型来自 settings.json', () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'claude-home-'));
    mkdirSync(path.join(home, '.claude'));
    writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'sonnet' }));
    const r = claudeModels(home);
    assert.deepEqual(r.models.map((m) => m.id), ['fable', 'opus', 'sonnet', 'haiku']);
    assert.equal(r.defaultModel, 'sonnet');
    assert.equal(claudeModels(mkdtempSync(path.join(os.tmpdir(), 'claude-empty-'))).defaultModel, null);
  });
});
