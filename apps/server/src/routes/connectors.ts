import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { mcpToolKey } from '../lib/mcp-keys.js';
import { auditReq } from '../lib/audit.js';
import { addConnector, CATALOG, connectorTransport, deleteGoogleOAuthApp, finishOAuth, listConnectors, publicConnector, publicGoogleOAuthApp, removeConnector, saveGoogleOAuthApp, startOAuth, testConnector } from '../lib/connectors.js';
import { requireTeamAdmin, tenant } from '../lib/tenant.js';

/** 授权完成后跳回的地址：用浏览器访问 API 时的地址（经过网页代理时看 x-forwarded-*） */
function callbackUrl(req: FastifyRequest) {
  const proto = String(req.headers['x-forwarded-proto'] ?? req.protocol).split(',')[0];
  const host = String(req.headers['x-forwarded-host'] ?? req.headers.host).split(',')[0];
  return `${proto}://${host}/api/connectors/callback`;
}

const page = (title: string, text: string, ok: boolean) =>
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>
<body style="font-family:-apple-system,system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;color:#17171a">
<div style="text-align:center"><div style="font-size:40px">${ok ? '✅' : '⚠️'}</div><h2>${title}</h2><p style="color:#8a8a90">${text}</p></div>
<script>try{window.opener&&window.opener.postMessage({type:'connector-done',ok:${ok}},'*')}catch(e){}${ok ? 'setTimeout(()=>window.close(),1200)' : ''}</script></body>`;
const esc = (s: string) => s.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]!);

export async function connectorRoutes(app: FastifyInstance) {
  app.get('/api/connectors', async (req) => {
    const { teamId } = tenant(req);
    const [connectors, googleApp] = await Promise.all([listConnectors(teamId), publicGoogleOAuthApp(teamId)]);
    return { catalog: CATALOG, connectors: connectors.map(publicConnector), oauthApps: { google: googleApp } };
  });

  /** 保存团队预注册的 Google OAuth 凭据（Gmail / Drive / Calendar / Docs / Sheets / Slides 共用） */
  app.put('/api/connectors/oauth-apps/google', async (req) => {
    const { teamId } = requireTeamAdmin(req);
    const b = z.object({ clientId: z.string().trim().min(1), clientSecret: z.string().trim().min(1) }).parse(req.body);
    await saveGoogleOAuthApp(teamId, b.clientId, b.clientSecret);
    await auditReq(req, { action: 'connector.oauth-app.save', summary: '配置 Google OAuth 应用凭据', detail: { provider: 'google', clientId: b.clientId } });
    return publicGoogleOAuthApp(teamId);
  });

  app.delete('/api/connectors/oauth-apps/google', async (req) => {
    const { teamId } = requireTeamAdmin(req);
    await deleteGoogleOAuthApp(teamId);
    await auditReq(req, { action: 'connector.oauth-app.remove', summary: '清除团队 Google OAuth 应用凭据', detail: { provider: 'google' } });
    return publicGoogleOAuthApp(teamId);
  });

  app.post('/api/connectors', async (req, reply) => {
    const { teamId } = requireTeamAdmin(req);
    const b = z.object({ catalogId: z.string().nullish(), name: z.string().trim().max(40).optional(), url: z.string().trim().optional(), auth: z.enum(['oauth', 'token', 'none']).optional(), secret: z.string().optional() }).parse(req.body);
    try {
      const r = await addConnector(teamId, b, callbackUrl(req));
      await auditReq(req, { action: 'connector.add', summary: `添加连接器「${r.connector.name}」`, detail: { url: r.connector.url } });
      return { connector: publicConnector(r.connector), authorizeUrl: r.authorizeUrl };
    } catch (e: any) {
      return reply.code(e?.statusCode ?? 400).send({ error: `连接失败：${e?.message ?? e}` });
    }
  });

  /** 重新授权（令牌失效、换账号） */
  app.post<{ Params: { id: string } }>('/api/connectors/:id/reconnect', async (req, reply) => {
    const { teamId } = requireTeamAdmin(req);
    const c = (await listConnectors(teamId)).find((x) => x.id === req.params.id);
    if (!c) return reply.code(404).send({ error: '连接器不存在' });
    if (c.auth !== 'oauth') return testConnector(teamId, c);
    try {
      return { authorizeUrl: await startOAuth(teamId, { ...c, tokensEnc: undefined, redirectUrl: callbackUrl(req) }) };
    } catch (e: any) {
      return reply.code(400).send({ error: `连接失败：${e?.message ?? e}` });
    }
  });

  app.post<{ Params: { id: string } }>('/api/connectors/:id/test', async (req, reply) => {
    const { teamId } = tenant(req);
    const c = (await listConnectors(teamId)).find((x) => x.id === req.params.id);
    if (!c) return reply.code(404).send({ error: '连接器不存在' });
    return testConnector(teamId, c);
  });

  /** 列出连接器提供的工具（「连接与工具」里给每个工具设置处理方式） */
  app.get<{ Params: { id: string } }>('/api/connectors/:id/tools', async (req, reply) => {
    const { teamId } = tenant(req);
    const c = (await listConnectors(teamId)).find((x) => x.id === req.params.id);
    if (!c) return reply.code(404).send({ error: '连接器不存在' });
    const started = Date.now();
    const client = new Client({ name: 'openbot', version: '0.1.0' });
    try {
      const t = await connectorTransport(teamId, c);
      const transport = new StreamableHTTPClientTransport(new URL(c.url), { requestInit: { headers: t.headers }, ...(t.authProvider ? { authProvider: t.authProvider } : {}) });
      await client.connect(transport, { timeout: 20_000 });
      const { tools } = await client.listTools(undefined, { timeout: 20_000 });
      return { ok: true, tools: tools.map((x) => ({ name: x.name, description: (x.description ?? '').slice(0, 300), key: mcpToolKey(c.name, x.name), readOnly: x.annotations?.readOnlyHint === true, inputSchema: x.inputSchema })), ms: Date.now() - started };
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      const error = /401|unauthori[sz]ed/i.test(msg) || e?.name === 'UnauthorizedError' ? `${c.name} 需要重新授权` : /timed? ?out|timeout/i.test(msg) ? '20 秒内没有响应' : `连接失败：${msg.slice(0, 200)}`;
      return { ok: false, tools: [], error, ms: Date.now() - started };
    } finally {
      await client.close().catch(() => {});
    }
  });

  app.delete<{ Params: { id: string } }>('/api/connectors/:id', async (req) => {
    const { teamId } = requireTeamAdmin(req);
    const c = (await listConnectors(teamId)).find((x) => x.id === req.params.id);
    await removeConnector(teamId, req.params.id);
    if (c) await auditReq(req, { action: 'connector.remove', summary: `删除连接器「${c.name}」` });
    return { ok: true };
  });

  /** OAuth 回调（浏览器跳转过来；用 state 找到是哪个连接器，不需要登录） */
  app.get<{ Querystring: { code?: string; state?: string; error?: string; error_description?: string } }>('/api/connectors/callback', async (req, reply) => {
    reply.type('text/html; charset=utf-8');
    const q = req.query;
    if (q.error || !q.code || !q.state) return reply.code(400).send(page('授权没有完成', esc(q.error_description || q.error || '缺少授权码'), false));
    try {
      const { connector } = await finishOAuth(q.state, q.code);
      return page(connector.status === 'connected' ? `已连接 ${esc(connector.name)}` : `${esc(connector.name)} 授权成功，但连接失败`, connector.status === 'connected' ? '可以关闭这个窗口，回到 Niuma Bot。' : esc(connector.error ?? ''), connector.status === 'connected');
    } catch (e: any) {
      return reply.code(400).send(page('授权没有完成', esc(String(e?.message ?? e)), false));
    }
  });
}
