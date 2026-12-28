import './unit-env.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LOOP_MAX_RETRIES, mergePromptCacheOptions, promptCacheKey } from '../src/agent/model-loop.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const agentDir = path.resolve(here, '../src/agent');

describe('model-loop（统一多步执行内核）', () => {
  it('promptCacheKey 生成稳定且带会话、Bot 与作用域的缓存键', () => {
    assert.equal(
      promptCacheKey({ conversationId: 'conv_1', botId: 'bot_1', scope: 'primary' }),
      'conv_1:bot_1:primary',
    );
    assert.equal(
      promptCacheKey({ conversationId: 'conv_1', botId: 'bot_1', scope: 'subtask:browser' }),
      'conv_1:bot_1:subtask:browser',
    );
  });

  it('mergePromptCacheOptions 注入 openai.promptCacheKey 且不覆盖已有 providerOptions', () => {
    const merged = mergePromptCacheOptions('conv_1:bot_1:cloud:gpt-6.2', {
      openai: { store: false, reasoningEffort: 'high' },
      anthropic: { thinking: { type: 'enabled' } },
    });
    assert.deepEqual(merged, {
      openai: { store: false, reasoningEffort: 'high', promptCacheKey: 'conv_1:bot_1:cloud:gpt-6.2' },
      anthropic: { thinking: { type: 'enabled' } },
    });
    assert.equal(DEFAULT_LOOP_MAX_RETRIES, 2);
  });

  it('架构防回归：agent 目录下除 model-loop.ts 外禁止裸调 streamText(', () => {
    const offenders: string[] = [];
    for (const entry of readdirSync(agentDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.ts') || entry.name === 'model-loop.ts') continue;
      const src = readFileSync(path.join(agentDir, entry.name), 'utf8');
      if (/\bstreamText\s*\(/.test(src)) offenders.push(entry.name);
    }
    assert.deepEqual(
      offenders,
      [],
      `以下文件绕过 model-loop.ts 直接调用 streamText()，可能遗漏 promptCacheKey / compactForWindow / maxRetries：${offenders.join(', ')}`,
    );
  });
});
