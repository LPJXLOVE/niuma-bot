import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { encrypt, decrypt } from '../lib/crypto.js';
import { auditReq } from '../lib/audit.js';
import { requireTeamAdmin, tenant } from '../lib/tenant.js';
import { deleteSetting, setSetting } from '../lib/settings.js';
import { getWebSearchConfig, publicWebSearchConfig, WEB_SEARCH_KEY } from '../lib/web-search.js';
import { TavilyClient } from '../lib/tavily.js';

const body = z.object({ provider: z.literal('tavily').default('tavily'), enabled: z.boolean().default(true), apiKey: z.string().trim().max(500).optional() });
export async function webSearchRoutes(app: FastifyInstance) {
  app.get('/api/settings/web-search', async (req) => publicWebSearchConfig(await getWebSearchConfig(tenant(req).teamId)));
  app.put('/api/settings/web-search', async (req, reply) => {
    const { teamId } = requireTeamAdmin(req);
    const b = body.parse(req.body);
    const old = await getWebSearchConfig(teamId);
    const apiKeyEnc = b.apiKey ? encrypt(b.apiKey) : old?.apiKeyEnc;
    if (!apiKeyEnc) return reply.code(400).send({ error: '请填写 Tavily API Key' });
    const cfg = { provider: b.provider, enabled: b.enabled, apiKeyEnc };
    await setSetting(WEB_SEARCH_KEY(teamId), cfg);
    await auditReq(req, { action: 'settings.web-search', summary: b.enabled ? '开启团队联网搜索' : '关闭团队联网搜索' });
    return publicWebSearchConfig(cfg);
  });
  app.post('/api/settings/web-search/test', async (req, reply) => {
    const { teamId } = requireTeamAdmin(req);
    const b = body.pick({ apiKey: true }).parse(req.body ?? {});
    const cfg = await getWebSearchConfig(teamId);
    const key = b.apiKey || (cfg?.apiKeyEnc ? decrypt(cfg.apiKeyEnc) : '');
    if (!key) return reply.code(400).send({ error: '请先填写 API Key' });
    const start = Date.now();
    try {
      await new TavilyClient(key).search({ query: 'Tavily', maxResults: 1 });
      return { ok: true, latencyMs: Date.now() - start };
    } catch (e: any) { return reply.code(400).send({ error: e.message }); }
  });
  app.delete('/api/settings/web-search', async (req) => {
    const { teamId } = requireTeamAdmin(req);
    await deleteSetting(WEB_SEARCH_KEY(teamId));
    await auditReq(req, { action: 'settings.web-search', summary: '移除团队联网搜索配置' });
    return { ok: true };
  });
}
