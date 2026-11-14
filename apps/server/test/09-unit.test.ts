import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

process.env.SECRET_KEY ??= 'unit-test-key';
const { encrypt, decrypt, maskKey } = await import('../src/lib/crypto.js');
const { scrub } = await import('../src/lib/vault.js');
const { estimateTokens } = await import('../src/agent/context.js');

describe('纯函数', () => {
  it('加解密往返，密文每次不同', () => {
    const a = encrypt('秘密 secret');
    assert.notEqual(a, encrypt('秘密 secret'));
    assert.equal(decrypt(a), '秘密 secret');
    assert.throws(() => decrypt(a.slice(0, -4) + 'AAAA'));
    assert.equal(maskKey('sk-1234567890'), 'sk-…7890');
  });

  it('脱敏：嵌套对象和数组里的敏感值都被替换，Buffer 不受影响', () => {
    const buf = new Uint8Array([1, 2, 3]);
    const out = scrub({ a: 'x sk-abcd y', b: ['sk-abcd'], c: { d: 'ok' }, e: buf, n: 3 }, ['sk-abcd']);
    assert.deepEqual(out, { a: 'x *** y', b: ['***'], c: { d: 'ok' }, e: buf, n: 3 });
  });

  it('token 估算：图片按固定值计算，不按 base64 长度', () => {
    const img = { role: 'user', content: [{ type: 'image', image: 'A'.repeat(100_000) }] };
    assert.ok(estimateTokens(img) < 2000);
    assert.ok(estimateTokens({ text: 'x'.repeat(2000) }) >= 1000);
  });
});

describe('模型能不能在工具结果里看图', async () => {
  const { supportsImagesInToolResults } = await import('../src/models/registry.js');
  const { createAnthropic } = await import('@ai-sdk/anthropic');
  const { createOpenAI } = await import('@ai-sdk/openai');
  const { createOpenAICompatible } = await import('@ai-sdk/openai-compatible');
  it('Anthropic、OpenAI Responses 可以；OpenAI 兼容和 Chat Completions 不行（服务商名字不影响判断）', () => {
    assert.equal(supportsImagesInToolResults(createAnthropic({ apiKey: 'x' })('m')), true);
    assert.equal(supportsImagesInToolResults(createOpenAI({ apiKey: 'x' })('m')), true);
    assert.equal(supportsImagesInToolResults(createOpenAI({ apiKey: 'x' }).chat('m')), false);
    assert.equal(supportsImagesInToolResults(createOpenAICompatible({ name: 'DeepSeek', baseURL: 'https://x' })('m')), false);
    assert.equal(supportsImagesInToolResults(createOpenAICompatible({ name: 'anthropic', baseURL: 'https://x' })('m')), false);
    assert.equal(supportsImagesInToolResults(createOpenAICompatible({ name: 'anthropic-proxy', baseURL: 'https://x' })('m')), false);
  });
});

describe('视觉快照交给模型的内容', async () => {
  const { visualOutput } = await import('../src/agent/tools/builtin.js');
  const output = { title: 't', interactiveElements: '[1] button "OK"', base64: 'iVBORw0KGgo=' };
  it('能看图：文字 + 图片', () => {
    const r: any = visualOutput({ imagesInToolResults: true })({ output });
    assert.equal(r.type, 'content');
    assert.equal(r.value[1].type, 'file');
    assert.equal(r.value[1].data.data, output.base64);
  });
  it('看不到图：只有文字，没有 base64', () => {
    const r: any = visualOutput({ imagesInToolResults: false })({ output });
    assert.equal(r.type, 'json');
    assert.equal(r.value.base64, undefined);
    assert.match(r.value.note, /看不到图片/);
    assert.doesNotMatch(JSON.stringify(r), /iVBORw0KGgo/);
  });
});
