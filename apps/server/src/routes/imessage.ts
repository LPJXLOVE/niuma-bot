import type { FastifyInstance } from 'fastify';
import { inArray } from 'drizzle-orm';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { auditReq } from '../lib/audit.js';
import { createImessageLinkCode, getImessageConfig, IMSG_KEY, imessageStatus, normHandle } from '../lib/imessage.js';
import { setSetting } from '../lib/settings.js';
import { requireTeamAdmin, tenant } from '../lib/tenant.js';

export async function imessageRoutes(app: FastifyInstance) {
  app.get('/api/imessage', async (req) => {
    const { teamId, userId } = tenant(req);
    const cfg = (await getImessageConfig(teamId)) ?? { enabled: false, defaultBotId: null, links: [] };
    const users = cfg.links.length ? await db.select({ id: schema.users.id, email: schema.users.email }).from(schema.users).where(inArray(schema.users.id, cfg.links.map((l) => l.userId))) : [];
    return { ...imessageStatus(), enabled: cfg.enabled, defaultBotId: cfg.defaultBotId, links: cfg.links.map((l) => ({ handle: l.handle, email: users.find((u) => u.id === l.userId)?.email ?? '', mine: l.userId === userId })) };
  });
  app.put('/api/imessage', async (req) => {
    const { teamId } = requireTeamAdmin(req);
    const b = z.object({ enabled: z.boolean(), defaultBotId: z.string().nullish() }).parse(req.body);
    const cfg = (await getImessageConfig(teamId)) ?? { enabled: false, defaultBotId: null, links: [] };
    await setSetting(IMSG_KEY(teamId), { ...cfg, enabled: b.enabled, defaultBotId: b.defaultBotId ?? null });
    await auditReq(req, { action: 'settings.imessage', summary: b.enabled ? '开启 iMessage' : '关闭 iMessage' });
    return { ok: true };
  });
  app.post('/api/imessage/link-code', async (req) => {
    const { teamId, userId } = tenant(req);
    if (!userId) throw Object.assign(new Error('请用账号登录后再绑定'), { statusCode: 400 });
    const cfg = await getImessageConfig(teamId);
    if (!cfg?.enabled) throw Object.assign(new Error('团队还没有开启 iMessage'), { statusCode: 400 });
    return { code: await createImessageLinkCode(teamId, userId) };
  });
  app.delete<{ Params: { handle: string } }>('/api/imessage/links/:handle', async (req, reply) => {
    const { teamId, userId, teamRole } = tenant(req);
    const cfg = await getImessageConfig(teamId);
    const h = normHandle(decodeURIComponent(req.params.handle));
    const l = cfg?.links.find((x) => x.handle === h);
    if (!cfg || !l) return reply.code(404).send({ error: '没有这个绑定' });
    if (l.userId !== userId && teamRole === 'member') return reply.code(403).send({ error: '只能解绑自己的号码' });
    await setSetting(IMSG_KEY(teamId), { ...cfg, links: cfg.links.filter((x) => x.handle !== h) });
    return { ok: true };
  });
}
