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

it('自定义 Responses 模型支持普通请求和流式请求，并使用服务商自己的 Key', async (t) => {
  const { buildModel } = await import('../src/models/registry.js');
  const { generateText, streamText } = await import('ai');
  const provider = {
    id: 'prov-test', teamId: 'team-test', name: 'Responses 测试', kind: 'openai-responses' as const,
    baseUrl: 'http://gateway.test/v1', apiKeyEnc: null, models: ['gateway-model'], imageModels: [], imagePriceUsd: null, createdAt: new Date(),
  };
  const item = { type: 'message', role: 'assistant', id: 'msg_test' };
  const requests: { url: string; authorization: string | null; body: Record<string, unknown> }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    requests.push({ url, authorization: new Headers(init.headers).get('Authorization'), body });
    if (!body.stream) return Response.json({ output: [{ ...item, content: [{ type: 'output_text', text: 'OK', annotations: [] }] }] });
    const events = [
      { type: 'response.output_item.added', output_index: 0, item },
      { type: 'response.output_text.delta', item_id: item.id, output_index: 0, delta: 'OK' },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: {} },
    ];
    return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  });

  const modelId = provider.models[0];
  assert.equal((await generateText({ model: buildModel({ ...provider, apiKeyEnc: encrypt('sk-test-responses') }, modelId), prompt: '请回复 OK', maxRetries: 0 })).text, 'OK');
  assert.equal(await streamText({ model: buildModel(provider, modelId), prompt: '请回复 OK', maxRetries: 0 }).text, 'OK');
  assert.deepEqual(requests.map((r) => [r.url, r.authorization, r.body.model, r.body.store]), [
    ['http://gateway.test/v1/responses', 'Bearer sk-test-responses', modelId, false],
    ['http://gateway.test/v1/responses', null, modelId, false],
  ]);
  assert.ok(requests.every((r) => Array.isArray(r.body.input) && !('messages' in r.body)));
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
