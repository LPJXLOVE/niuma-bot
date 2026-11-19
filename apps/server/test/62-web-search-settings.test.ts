import './unit-env.js';
import assert from 'node:assert/strict';
import { it, mock } from 'node:test';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { eq } from 'drizzle-orm';
import { db, pool, schema } from '../src/db/index.js';
import { webSearchRoutes } from '../src/routes/web-search.js';
import { decrypt } from '../src/lib/crypto.js';
import { deleteSetting, getSetting } from '../src/lib/settings.js';
import { WEB_SEARCH_KEY, type WebSearchConfig } from '../src/lib/web-search.js';
import { webSearchTools } from '../src/agent/tools/web-search.js';
import type { RunContext } from '../src/agent/approval.js';

it('团队配置隔离、管理员权限、加密与密钥沿用、Bot 开关及删除生效', async () => {
  const teamId = `web-test-${randomUUID()}`;
  const otherId = `web-test-${randomUUID()}`;
  const app = Fastify();
  app.addHook('preHandler', async (req) => {
    (req as any).tenant = { teamId: req.headers['x-other'] ? otherId : teamId, teamRole: req.headers['x-member'] ? 'member' : 'owner', userId: null };
  });
  await app.register(webSearchRoutes);
  await db.insert(schema.teams).values([{ id: teamId, name: 'Search Test' }, { id: otherId, name: 'Other Search Test' }]);
  const req = (method: 'GET' | 'PUT' | 'DELETE' | 'POST', payload?: any, headers?: any) => app.inject({ method, url: '/api/settings/web-search', payload, headers });
  const ctx = { bot: { teamId, agentConfig: {} } } as RunContext;
  const external = mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.ok(String(url).startsWith('https://api.tavily.com/'));
    assert.ok((init.headers as any).Authorization.startsWith('Bearer '));
    return Response.json({ results: [{ title: 'Example', url: 'https://example.com/', content: 'Search content', raw_content: 'Page content' }] });
  });
  try {
    assert.equal((await req('PUT', { apiKey: 'test-key' }, { 'x-member': '1' })).statusCode, 403);
    assert.equal((await req('PUT', {})).statusCode, 400);
    const saved = await req('PUT', { apiKey: 'test-key' });
    assert.equal(saved.statusCode, 200);
    assert.deepEqual(saved.json(), { configured: true, provider: 'tavily', enabled: true });
    const stored = (await getSetting<WebSearchConfig>(WEB_SEARCH_KEY(teamId)))!;
    assert.notEqual(stored.apiKeyEnc, 'test-key');
    assert.equal(decrypt(stored.apiKeyEnc), 'test-key');
    assert.equal((await req('GET')).body.includes('test-key'), false);
    assert.equal((await req('GET', undefined, { 'x-other': '1' })).json().configured, false);
    assert.equal((await req('GET', undefined, { 'x-member': '1' })).json().configured, true);
    const tools = await webSearchTools(ctx);
    assert.deepEqual(Object.keys(tools), ['web_search', 'web_fetch']);
    const result = await (tools.web_search.execute as any)({ query: 'example' });
    assert.equal(result.results[0].url, 'https://example.com/');
    assert.equal((await (tools.web_fetch.execute as any)({ url: 'https://example.com/' })).content, 'Page content');
    assert.equal((await app.inject({ method: 'POST', url: '/api/settings/web-search/test', payload: {}, headers: { 'x-member': '1' } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/settings/web-search/test', payload: { apiKey: 'temporary-test-key' } })).json().ok, true);
    assert.equal((await getSetting<WebSearchConfig>(WEB_SEARCH_KEY(teamId)))!.apiKeyEnc, stored.apiKeyEnc);
    ctx.bot.agentConfig.webSearchEnabled = false;
    assert.deepEqual(await webSearchTools(ctx), {});
    ctx.bot.agentConfig.webSearchEnabled = true;
    await req('PUT', { enabled: false });
    await assert.rejects((tools.web_search.execute as any)({ query: 'example' }), /尚未开启/);
    assert.equal((await getSetting<WebSearchConfig>(WEB_SEARCH_KEY(teamId)))!.apiKeyEnc, stored.apiKeyEnc);
    assert.deepEqual(await webSearchTools(ctx), {});
    assert.equal((await req('DELETE', undefined, { 'x-member': '1' })).statusCode, 403);
    await req('DELETE');
    assert.equal((await req('GET')).json().configured, false);
    assert.deepEqual(await webSearchTools(ctx), {});
  } finally {
    external.mock.restore();
    await deleteSetting(WEB_SEARCH_KEY(teamId));
    await db.delete(schema.teams).where(eq(schema.teams.id, teamId));
    await db.delete(schema.teams).where(eq(schema.teams.id, otherId));
    await app.close();
    await pool.end();
  }
});
