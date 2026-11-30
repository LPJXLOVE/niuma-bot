import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

// external.js 会加载服务端配置（要求 SECRET_KEY）：和其他单元测试一样，先设环境变量再动态导入（静态 import 会先于这里执行）
process.env.SECRET_KEY ??= 'unit-test-key';
const { antigravityModels, claudeModels, codexModels, parseAntigravityModels } = await import('../src/lib/agent-models.js');
const { agyToolCall, agyToolOutput } = await import('../src/agent/external.js');
const { nativeSkillsDir } = await import('../src/lib/skill-native.js');
const { normalizeUsage } = await import('../src/lib/usage.js');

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

  it('Antigravity：解析 agy models 输出并读取 settings.json 默认模型', async () => {
    const parsed = parseAntigravityModels('Fetching available models...\ngemini-4-neon-medium\tGemini 4 Neon (Medium)\nclaude-opus-5-5-medium\tClaude Opus 5.5 (Medium)\ngemini-4-neon-medium\tDuplicate\n');
    assert.deepEqual(parsed, [
      { id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)', description: '' },
      { id: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)', description: '' },
    ]);

    const home = mkdtempSync(path.join(os.tmpdir(), 'agy-home-'));
    mkdirSync(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    writeFileSync(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({ model: 'gemini-4-neon-medium' }));
    const r = await antigravityModels({ home, skipCli: true });
    assert.equal(r.defaultModel, 'gemini-4-neon-medium');
    assert.deepEqual(r.models, []);
  });

  it('Antigravity：工具调用/输出映射、用量归口与原生技能目录', () => {
    assert.deepEqual(agyToolCall({ tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'ls -la' } } }), {
      name: 'bash',
      input: { command: 'ls -la' },
    });
    assert.deepEqual(agyToolCall({ tool_name: 'call_mcp_tool', tool_info: { name: 'call_mcp_tool', parameters: { ServerName: 'openbot', ToolName: 'cloud_bash', Arguments: { command: 'pwd' } } } }), {
      name: 'cloud_bash',
      input: { command: 'pwd' },
    });
    assert.deepEqual(agyToolCall({ tool_name: 'call_mcp_tool', tool_info: { name: 'call_mcp_tool', parameters: { ServerName: 'linear', ToolName: 'list_issues', Arguments: { team: 'ENG' } } } }), {
      name: 'mcp__linear__list_issues',
      input: { team: 'ENG' },
    });
    assert.deepEqual(agyToolCall({ tool_name: 'write_file', tool_info: { name: 'write_file', parameters: { Path: '/tmp/a.txt' } } }), {
      name: 'Write',
      input: { file_path: '/tmp/a.txt' },
    });
    assert.deepEqual(agyToolOutput({ state: 'DONE', tool_info: { output: '{"ok":true}' } }), { value: { ok: true }, isError: false });
    assert.deepEqual(
      agyToolOutput({ state: 'DONE', tool_info: { output: 'Created At: 2026-11-19T08:29:03-08:00\nCompleted At: 2026-11-19T08:29:03-08:00\n{"files":[{"id":"a1"}]}' } }),
      { value: { files: [{ id: 'a1' }] }, isError: false },
    );
    assert.deepEqual(agyToolOutput({ state: 'ERROR', tool_info: { error: { type: 'TOOL_ERROR', message: 'denied' } } }), { value: 'denied', isError: true });

    assert.deepEqual(normalizeUsage({ input_tokens: 2170, output_tokens: 41, thinking_tokens: 10, cache_read_tokens: 8882, total_tokens: 2211 }), {
      inputTokens: 11052,
      cachedInputTokens: 8882,
      outputTokens: 41,
      costUsd: null,
    });
    assert.equal(nativeSkillsDir('/tmp/work', 'antigravity'), path.join('/tmp/work', '.agents', 'skills'));
  });
});
