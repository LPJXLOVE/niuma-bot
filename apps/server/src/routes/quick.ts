/**
 * 快捷对话：在 Mac 上任何地方用快捷键给 Bot 发一句话（配合「快捷指令」App 绑定全局快捷键）。
 * 用的是“快捷对话令牌”：只能调用 POST /api/quick，不能做别的。
 */
import { createHash, randomBytes } from 'node:crypto';
import { and, asc, desc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import { auditReq } from '../lib/audit.js';
import { fullReply } from '../lib/notify.js';
import { deleteSetting, getSetting, setSetting } from '../lib/settings.js';
import { tenant } from '../lib/tenant.js';
import { startRun } from '../queue/index.js';

const hash = (t: string) => createHash('sha256').update(t).digest('hex');
const TOKEN = (h: string) => `quick_token:${h}`;
const MINE = (userId: string, teamId: string) => `quick_token_of:${userId}:${teamId}`;

export async function quickRoutes(app: FastifyInstance) {
  /** 生成（会替换掉旧的）；令牌只显示这一次 */
  app.post('/api/quick-token', async (req) => {
    const { teamId, userId } = tenant(req);
    if (!userId) throw Object.assign(new Error('请用账号登录'), { statusCode: 400 });
    const old = await getSetting<{ hash: string }>(MINE(userId, teamId));
    if (old) await deleteSetting(TOKEN(old.hash));
    const token = `obq_${randomBytes(24).toString('base64url')}`;
    await setSetting(TOKEN(hash(token)), { userId, teamId, createdAt: new Date().toISOString() });
    await setSetting(MINE(userId, teamId), { hash: hash(token), createdAt: new Date().toISOString() });
    await auditReq(req, { action: 'quick.token', summary: '生成快捷对话令牌' });
    return { token };
  });
  app.get('/api/quick-token', async (req) => {
    const { teamId, userId } = tenant(req);
    const s = userId ? await getSetting<{ createdAt: string }>(MINE(userId, teamId)) : null;
    return { exists: !!s, createdAt: s?.createdAt ?? null };
  });
  app.delete('/api/quick-token', async (req) => {
    const { teamId, userId } = tenant(req);
    const s = userId ? await getSetting<{ hash: string }>(MINE(userId, teamId)) : null;
    if (s && userId) {
      await deleteSetting(TOKEN(s.hash));
      await deleteSetting(MINE(userId, teamId));
    }
    return { ok: true };
  });

  /** 发一句话：wait=true 时等它做完，直接返回回复（给快捷指令显示） */
  app.post('/api/quick', async (req, reply) => {
    const m = /^Bearer (obq_[A-Za-z0-9_-]{20,})$/.exec(String(req.headers.authorization ?? ''));
    const rec = m ? await getSetting<{ userId: string; teamId: string }>(TOKEN(hash(m[1]))) : null;
    // 只存令牌的哈希：按哈希查到记录就是有效令牌
    if (!rec) return reply.code(401).send({ error: '快捷对话令牌无效，请在 Niuma Bot 网页的「账号」页面重新生成' });
    const [member] = await db.select().from(schema.memberships).where(and(eq(schema.memberships.teamId, rec.teamId), eq(schema.memberships.userId, rec.userId)));
    if (!member) return reply.code(401).send({ error: '你已经不在这个团队里了' });
    const b = z.object({ text: z.string().trim().min(1).max(8000), botId: z.string().optional(), wait: z.boolean().optional() }).parse(req.body);
    const bots = await db.select().from(schema.bots).where(eq(schema.bots.teamId, rec.teamId)).orderBy(desc(schema.bots.isPrimary), asc(schema.bots.createdAt));
    const bot = bots.find((x) => x.id === b.botId) ?? bots[0];
    if (!bot) return reply.code(400).send({ error: '团队里还没有 Bot' });
    const r = await startRun({ botId: bot.id, text: b.text, trigger: 'user', authorUserId: rec.userId, title: `⚡ ${b.text.slice(0, 26)}` });
    const url = `${config.webOrigin}/b/${bot.id}?c=${r.conversationId}`;
    if (!b.wait) return { bot: bot.name, conversationId: r.conversationId, url };
    // 等它做完（最多 2 分钟；需要审批时直接返回，请用户去网页处理）
    req.raw.setTimeout?.(0);
    const end = Date.now() + 120_000;
    while (Date.now() < end) {
      const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, r.runId));
      if (run?.status === 'waiting_approval') return { bot: bot.name, url, status: 'waiting_approval', reply: `有一步需要你确认，请打开 Niuma Bot：${url}` };
      if (run && ['succeeded', 'failed', 'cancelled'].includes(run.status)) {
        const msgs = await db.select().from(schema.messages).where(and(eq(schema.messages.conversationId, r.conversationId), eq(schema.messages.role, 'assistant'))).orderBy(asc(schema.messages.seq));
        const text = run.status === 'succeeded' ? fullReply(msgs.map((x) => x.content)) : `任务${run.status === 'failed' ? '失败' : '已停止'}：${run.error ?? ''}`;
        return { bot: bot.name, url, status: run.status, reply: text };
      }
      await new Promise((res) => setTimeout(res, 700));
    }
    return { bot: bot.name, url, status: 'running', reply: `还在处理，完成后可以在 Niuma Bot 里查看：${url}` };
  });
}
