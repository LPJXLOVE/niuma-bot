import type { FastifyInstance } from 'fastify';
import { inArray } from 'drizzle-orm';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { auditReq } from '../lib/audit.js';
import { getSetting } from '../lib/settings.js';
import { createSlackLinkCode, getSlackConfig, removeSlack, saveSlackConfig, SLACK_STATE, slackLinks, unlinkSlack, type SlackState } from '../lib/slack/service.js';
import { requireTeamAdmin, tenant } from '../lib/tenant.js';

export async function slackRoutes(app: FastifyInstance) {
  app.get('/api/slack', async (req) => {
    const { teamId, userId } = tenant(req);
    const cfg = await getSlackConfig(teamId);
    if (!cfg) return { configured: false };
    const state = (await getSetting<SlackState>(SLACK_STATE(teamId))) ?? {};
    const links = await slackLinks(teamId);
    const users = Object.values(links).length ? await db.select({ id: schema.users.id, email: schema.users.email }).from(schema.users).where(inArray(schema.users.id, Object.values(links).map((l) => l.userId))) : [];
    return {
      configured: true,
      teamName: cfg.teamName,
      botUserId: cfg.botUserId,
      defaultBotId: cfg.defaultBotId,
      notify: cfg.notify,
      connected: !!state.connected,
      lastError: state.lastError ?? null,
      links: Object.entries(links).map(([slackUser, l]) => ({ slackUser, email: users.find((u) => u.id === l.userId)?.email ?? '', mine: l.userId === userId })),
    };
  });

  app.put('/api/slack', async (req) => {
    const { teamId } = requireTeamAdmin(req);
    const b = z.object({ botToken: z.string().trim().optional(), appToken: z.string().trim().optional(), defaultBotId: z.string().nullish(), notify: z.boolean().optional() }).parse(req.body);
    const cfg = await saveSlackConfig(teamId, b);
    await auditReq(req, { action: 'settings.slack', summary: `连接 Slack 工作区「${cfg.teamName}」` });
    return { ok: true, teamName: cfg.teamName };
  });

  app.delete('/api/slack', async (req) => {
    const { teamId } = requireTeamAdmin(req);
    await removeSlack(teamId);
    await auditReq(req, { action: 'settings.slack', summary: '断开 Slack' });
    return { ok: true };
  });

  /** 绑定码：在 Slack 里私聊机器人发「link 绑定码」 */
  app.post('/api/slack/link-code', async (req) => {
    const { teamId, userId } = tenant(req);
    if (!userId) throw Object.assign(new Error('请用账号登录后再绑定'), { statusCode: 400 });
    if (!(await getSlackConfig(teamId))) throw Object.assign(new Error('团队还没有连接 Slack'), { statusCode: 400 });
    return { code: await createSlackLinkCode(teamId, userId) };
  });

  app.delete<{ Params: { slackUser: string } }>('/api/slack/links/:slackUser', async (req, reply) => {
    const { teamId, userId, teamRole } = tenant(req);
    const l = (await slackLinks(teamId))[req.params.slackUser];
    if (!l) return reply.code(404).send({ error: '没有这个绑定' });
    if (l.userId !== userId && teamRole === 'member') return reply.code(403).send({ error: '只能解绑自己的账号' });
    await unlinkSlack(teamId, req.params.slackUser);
    return { ok: true };
  });
}
