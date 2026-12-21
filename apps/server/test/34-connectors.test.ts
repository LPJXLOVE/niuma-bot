import './unit-env.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { buildGoogleAuthUrl, CATALOG } from '../src/lib/connectors.js';
import { API } from './env.js';
import { addMember, chat, Client, mockBot, newTeam, waitRun } from './helpers.js';

describe('连接器目录：Google Workspace 预注册 OAuth', () => {
  it('包含 6 个 Google Workspace 远程 MCP，且授权地址带 PKCE 与离线刷新参数', () => {
    const ids = ['google-gmail', 'google-drive', 'google-calendar', 'google-docs', 'google-sheets', 'google-slides'];
    for (const id of ids) {
      const item = CATALOG.find((x) => x.id === id);
      assert.ok(item, `missing ${id}`);
      assert.equal(item.oauthProvider, 'google');
      assert.ok(item.oauthScopes && item.oauthScopes.length > 0, `missing scopes for ${id}`);
      assert.match(item.url, /^https:\/\/[a-z]+mcp\.googleapis\.com\/mcp\/v1$/);
    }
    const authUrl = new URL(buildGoogleAuthUrl({
      clientId: 'cid.apps.googleusercontent.com',
      redirectUrl: 'https://bot.example.com/api/connectors/callback',
      scopes: ['https://www.googleapis.com/auth/drive'],
      state: 'st123',
      codeChallenge: 'chal456',
    }));
    assert.equal(authUrl.origin, 'https://accounts.google.com');
    assert.equal(authUrl.searchParams.get('client_id'), 'cid.apps.googleusercontent.com');
    assert.equal(authUrl.searchParams.get('access_type'), 'offline');
    assert.equal(authUrl.searchParams.get('prompt'), 'consent');
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(authUrl.searchParams.get('code_challenge'), 'chal456');
    assert.equal(authUrl.searchParams.get('state'), 'st123');
  });
});

describe('连接器目录：VividAI 默认排第一', () => {
  it('VividAI 走标准 MCP OAuth（动态注册），排在目录最前', () => {
    const item = CATALOG[0];
    assert.equal(item.id, 'vividai');
    assert.equal(item.url, 'https://vividai.space/api/mcp');
    assert.equal(item.auth, 'oauth');
    assert.equal(item.oauthProvider, undefined);
  });
});

/** 假的「需要 OAuth 的远程 MCP 服务」：受保护资源元数据、授权服务器元数据、动态注册、授权、换令牌 */
const PORT = 11992;
const BASE = `http://127.0.0.1:${PORT}`;
const o = { registered: 0, tokens: 0, codes: new Map<string, string>(), lastAuth: '' };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url!, BASE);
  let raw = '';
  for await (const ch of req) raw += ch;
  const json = (code: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(code, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) return json(200, { resource: `${BASE}/mcp`, authorization_servers: [BASE] });
  if (url.pathname === '/.well-known/oauth-authorization-server')
    return json(200, { issuer: BASE, authorization_endpoint: `${BASE}/authorize`, token_endpoint: `${BASE}/token`, registration_endpoint: `${BASE}/register`, response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'] });
  if (url.pathname === '/register') {
    o.registered++;
    return json(201, { ...JSON.parse(raw), client_id: `client-${o.registered}` });
  }
  if (url.pathname === '/authorize') {
    // 用户在授权页点了「允许」
    const code = `code-${Date.now()}`;
    o.codes.set(code, url.searchParams.get('code_challenge') ?? '');
    const back = new URL(url.searchParams.get('redirect_uri')!);
    back.searchParams.set('code', code);
    back.searchParams.set('state', url.searchParams.get('state') ?? '');
    res.writeHead(302, { location: back.toString() });
    return res.end();
  }
  if (url.pathname === '/token') {
    const form = new URLSearchParams(raw);
    if (form.get('grant_type') === 'authorization_code' && !o.codes.has(form.get('code') ?? '')) return json(400, { error: 'invalid_grant' });
    o.tokens++;
    return json(200, { access_token: `tok-${o.tokens}`, token_type: 'Bearer', expires_in: 3600, refresh_token: `ref-${o.tokens}` });
  }
  if (url.pathname === '/mcp') {
    o.lastAuth = String(req.headers.authorization ?? '');
    if (!/^Bearer tok-\d+$/.test(o.lastAuth)) return json(401, { error: 'unauthorized' }, { 'www-authenticate': `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource"` });
    const mcp = new McpServer({ name: 'wiki', version: '1.0.0' });
    mcp.registerTool('search_pages', { description: '搜索页面', inputSchema: { query: z.string() } }, async ({ query }) => ({ content: [{ type: 'text', text: `找到页面「${query} 2027」：Q1 发布连接器市场` }] }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcp.connect(transport);
    return transport.handleRequest(req, res, raw ? JSON.parse(raw) : undefined);
  }
  json(404, {});
});

describe('连接器（OAuth MCP）', () => {
  let c: Client, member: Client, bot: string, id: string;
  before(async () => {
    await new Promise<void>((r) => server.listen(PORT, '127.0.0.1', r));
    const t = await newTeam('连接器');
    c = t.c;
    member = await addMember(c, t.teamId, `cm${Date.now()}@test.local`);
    bot = (await mockBot(c, { approvalMode: 'auto' })).id;
  });
  after(() => server.close());

  it('目录里有常用的官方服务', async () => {
    const r = await c.ok<any>('GET', '/api/connectors');
    for (const n of ['Notion', 'Linear', 'GitHub']) assert.ok(r.catalog.some((x: any) => x.name === n), n);
  });

  it('普通成员不能添加', async () => {
    assert.equal((await member.req('POST', '/api/connectors', { url: `${BASE}/mcp`, name: 'Wiki' })).status, 403);
  });

  it('添加：自动发现、动态注册、跳转授权、回调换令牌，然后能列出工具', async () => {
    const r = await c.ok<any>('POST', '/api/connectors', { url: `${BASE}/mcp`, name: 'Wiki', auth: 'oauth' });
    assert.equal(r.connector.status, 'pending');
    assert.ok(r.authorizeUrl.startsWith(`${BASE}/authorize`));
    assert.equal(o.registered, 1);
    // 浏览器打开授权页 → 跳回 Niuma Bot 的回调地址
    const toCallback = await fetch(r.authorizeUrl, { redirect: 'manual' });
    const cb = toCallback.headers.get('location')!;
    assert.ok(cb.startsWith(`${API}/api/connectors/callback`), cb);
    const done = await fetch(cb);
    assert.equal(done.status, 200);
    assert.match(await done.text(), /已连接 Wiki/);
    const list = await c.ok<any>('GET', '/api/connectors');
    const con = list.connectors.find((x: any) => x.name === 'Wiki');
    id = con.id;
    assert.equal(con.status, 'connected');
    assert.ok(!JSON.stringify(list).includes('tok-'), '令牌不能下发给网页');
    const t = await c.ok<any>('POST', `/api/connectors/${id}/test`);
    assert.equal(t.ok, true);
    assert.equal(t.tools, 1);
  });

  it('回调的 state 只能用一次', async () => {
    const r = await fetch(`${API}/api/connectors/callback?code=x&state=nope`);
    assert.equal(r.status, 400);
  });

  it('对话里 @Wiki：Bot 用连接器的工具，令牌自动带上', async () => {
    const r = await chat(c, bot, '@Wiki 看看明年的路线图');
    const d = await waitRun(c, r.conversationId);
    const tool = d.messages.find((m: any) => m.role === 'tool');
    assert.match(JSON.stringify(tool.content), /Q1 发布连接器市场/);
    assert.match(o.lastAuth, /^Bearer tok-/);
  });

  it('Bot 设置里不选这个连接器，就用不到', async () => {
    await c.ok('PATCH', `/api/bots/${bot}`, { agentConfig: { connectors: [] } });
    const r = await chat(c, bot, '@Wiki 再看看');
    const d = await waitRun(c, r.conversationId);
    assert.ok(!d.messages.some((m: any) => m.role === 'tool'));
  });

  it('删除', async () => {
    await c.ok('DELETE', `/api/connectors/${id}`);
    assert.equal((await c.ok<any>('GET', '/api/connectors')).connectors.length, 0);
  });
});
