import './unit-env.js';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { TavilyClient, publicWebUrl } from '../src/lib/tavily.js';

it('搜索使用固定官方接口、基础深度，限制内容长度并保留可引用来源', async () => {
  const client = new TavilyClient('test-secret', (async (url, init) => {
    assert.equal(url, 'https://api.tavily.com/search');
    assert.equal((init!.headers as any).Authorization, 'Bearer test-secret');
    const body = JSON.parse(String(init!.body));
    assert.equal(body.max_results, 2);
    assert.equal(body.search_depth, 'basic');
    assert.equal(body.auto_parameters, false);
    assert.equal(body.include_raw_content, false);
    return Response.json({ results: [{ title: '来源', url: 'https://example.com/a', content: 'a'.repeat(4000) }, { url: 'javascript:alert(1)' }] });
  }) as typeof fetch);
  const result = await client.search({ query: '测试', maxResults: 2 });
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].url, 'https://example.com/a');
  assert.equal(result.results[0].content.length, 2500);
});

it('网页读取明确标记截断，拒绝非公开地址且不发请求', async () => {
  let requests = 0;
  const client = new TavilyClient('test', (async (url, init) => {
    requests++;
    assert.equal(url, 'https://api.tavily.com/extract');
    assert.deepEqual(JSON.parse(String(init!.body)).urls, ['https://example.com/']);
    return Response.json({ results: [{ url: 'https://example.com/', raw_content: 'x'.repeat(15000) }] });
  }) as typeof fetch);
  const r = await client.extract({ url: 'https://example.com' });
  assert.equal(r.content.length, 12000);
  assert.equal(r.truncated, true);
  for (const url of ['file:///etc/passwd', 'http://localhost/a', 'http://127.0.0.1', 'http://192.168.1.1', 'http://[::1]', 'https://user:password@example.com', 'https://service.local']) {
    assert.throws(() => publicWebUrl(url));
    await assert.rejects(client.extract({ url }));
  }
  assert.equal(requests, 1);
});

it('服务失败、网页不可读、无效返回、取消均可诊断，错误不暴露密钥', async () => {
  for (const status of [401, 429, 500]) {
    const client = new TavilyClient('private-key', (async () => new Response('private-key', { status })) as typeof fetch);
    await assert.rejects(client.search({ query: 'test' }), (e: Error) => !e.message.includes('private-key') && /Tavily|联网搜索/.test(e.message));
  }
  const malformed = new TavilyClient('key', (async () => Response.json({})) as typeof fetch);
  await assert.rejects(malformed.search({ query: 'test' }), /无效数据/);
  await assert.rejects(malformed.extract({ url: 'https://example.com' }), /无法读取/);
  const cancelled = new AbortController(); cancelled.abort();
  const client = new TavilyClient('key', (async (_url, init) => { init!.signal!.throwIfAborted(); throw new Error('secret'); }) as typeof fetch);
  await assert.rejects(client.search({ query: 'test' }, cancelled.signal), /已取消/);
});
