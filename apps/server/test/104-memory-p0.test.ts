import './unit-env.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildEmbedUrl, computeEmbedding, embeddingsEnabled, orderEmbedProviders } from '../src/lib/memory-embed.js';
import { REFLECT_PROMPT } from '../src/lib/reflect-prompt.js';

describe('记忆 P0：Embedding 多服务商兼容与复盘用户画像引导', () => {
  it('向量默认关闭；只有显式开启才允许调用，禁用开关优先', async () => {
    const enabled = process.env.MEMORY_EMBEDDING_ENABLED;
    const disabled = process.env.MEMORY_EMBEDDING_DISABLED;
    try {
      delete process.env.MEMORY_EMBEDDING_ENABLED;
      delete process.env.MEMORY_EMBEDDING_DISABLED;
      assert.equal(embeddingsEnabled(), false);
      assert.equal(await computeEmbedding('no-database-or-provider-needed', '金额单位'), null);
      process.env.MEMORY_EMBEDDING_ENABLED = '1';
      assert.equal(embeddingsEnabled(), true);
      process.env.MEMORY_EMBEDDING_DISABLED = '1';
      assert.equal(embeddingsEnabled(), false);
    } finally {
      if (enabled === undefined) delete process.env.MEMORY_EMBEDDING_ENABLED; else process.env.MEMORY_EMBEDDING_ENABLED = enabled;
      if (disabled === undefined) delete process.env.MEMORY_EMBEDDING_DISABLED; else process.env.MEMORY_EMBEDDING_DISABLED = disabled;
    }
  });
  it('orderEmbedProviders 按 openai → openai-responses → openai-compatible 排序并过滤不支持的服务商', () => {
    const providers = [
      { id: 'p_ant', kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKeyEnc: 'enc' },
      { id: 'p_comp_no_url', kind: 'openai-compatible', baseUrl: null, apiKeyEnc: 'enc' },
      { id: 'p_comp', kind: 'openai-compatible', baseUrl: 'https://relay.example.com/v1', apiKeyEnc: 'enc' },
      { id: 'p_resp', kind: 'openai-responses', baseUrl: 'https://api.openai.com/v1', apiKeyEnc: 'enc' },
      { id: 'p_no_key', kind: 'openai', baseUrl: null, apiKeyEnc: null },
      { id: 'p_oai', kind: 'openai', baseUrl: null, apiKeyEnc: 'enc' },
    ];
    assert.deepEqual(
      orderEmbedProviders(providers).map((p) => p.id),
      ['p_oai', 'p_resp', 'p_comp'],
    );
    // 命中缓存的可用服务商优先排第一
    assert.deepEqual(
      orderEmbedProviders(providers, 'p_comp').map((p) => p.id),
      ['p_comp', 'p_oai', 'p_resp'],
    );
  });

  it('buildEmbedUrl 正确拼接 /embeddings 且不重复', () => {
    assert.equal(buildEmbedUrl({ kind: 'openai', baseUrl: null }), 'https://api.openai.com/v1/embeddings');
    assert.equal(buildEmbedUrl({ kind: 'openai-responses', baseUrl: 'https://api.openai.com/v1/' }), 'https://api.openai.com/v1/embeddings');
    assert.equal(buildEmbedUrl({ kind: 'openai-compatible', baseUrl: 'https://relay.example.com/v1/embeddings' }), 'https://relay.example.com/v1/embeddings');
  });

  it('REFLECT_PROMPT 明确区分 scope=user（跨 Bot 用户画像）与 scope=bot', () => {
    assert.match(REFLECT_PROMPT, /scope/);
    assert.match(REFLECT_PROMPT, /跨所有 Bot 通用的用户画像/);
  });
});
