import { auditReq } from '../lib/audit.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { MAILBOX_KEY, MAILBOX_STATE_KEY, sealPassword, testMailbox, type MailboxConfig, type MailboxState } from '../lib/mailbox.js';
import { deleteSetting, getSetting, setSetting } from '../lib/settings.js';
import { mailQueue } from '../queue/index.js';
import { requireTeamAdmin, tenant } from '../lib/tenant.js';
import { getImageLimit, imagesByModel, imagesLast24h, setImageLimit } from '../lib/image-gen.js';
import { DIGEST_KEY, digestConfig, getDigestConfig, sendDigest, syncDigest } from '../lib/digest.js';


const mailboxBody = z.object({
  host: z.string().trim().min(1),
  port: z.number().int().min(1).max(65535).default(993),
  secure: z.boolean().default(true),
  user: z.string().trim().min(1),
  password: z.string().optional(),
  folder: z.string().trim().min(1).default('INBOX'),
  // 邮件地址：账号不是邮件地址时（比如只填了用户名）用来生成 Bot 的专属地址
  address: z.string().trim().email().optional(),
  // 发信（Bot 专属邮箱回信用）：不填按收信服务器推断
  smtpHost: z.string().trim().optional(),
  smtpPort: z.number().int().min(1).max(65535).optional(),
  smtpSecure: z.boolean().optional(),
});

export async function settingsRoutes(app: FastifyInstance) {
  // ---------- 每日简报 ----------
  app.get('/api/settings/digest', async (req) => {
    const { conversationId, lastSentAt, ...c } = await getDigestConfig(tenant(req).teamId);
    return { ...c, conversationId: conversationId ?? null, lastSentAt: lastSentAt ?? null };
  });
  app.put('/api/settings/digest', async (req) => {
    const { teamId } = requireTeamAdmin(req);
    const b = digestConfig.parse(req.body);
    try {
      Intl.DateTimeFormat('en', { timeZone: b.timezone });
    } catch {
      throw Object.assign(new Error('时区无效'), { statusCode: 400 });
    }
    const old = await getDigestConfig(teamId);
    await setSetting(DIGEST_KEY(teamId), { ...old, ...b });
    await syncDigest(teamId);
    await auditReq(req, { action: 'settings.digest', summary: b.enabled ? `开启每日简报（${b.weekdaysOnly ? '工作日' : '每天'} ${b.time}）` : '关闭每日简报' });
    return { ok: true };
  });
  /** 立即发一份（预览效果） */
  app.post('/api/settings/digest/send', async (req, reply) => {
    const r = await sendDigest(tenant(req).teamId);
    if (!r) return reply.code(400).send({ error: '团队里还没有 Bot' });
    return r;
  });

  app.get('/api/settings/mailbox', async (req) => {
    const { teamId } = tenant(req);
    const cfg = await getSetting<MailboxConfig>(MAILBOX_KEY(teamId));
    const state = await getSetting<MailboxState>(MAILBOX_STATE_KEY(teamId));
    if (!cfg) return { configured: false };
    const { passwordEnc, ...rest } = cfg;
    return { configured: true, ...rest, lastCheckedAt: state?.lastCheckedAt ?? null, lastError: state?.lastError ?? null, processed: state?.processed ?? 0 };
  });

  /** 保存前先测试连接，保证配置可用 */
  app.put('/api/settings/mailbox', async (req, reply) => {
    const { teamId } = requireTeamAdmin(req);
    const b = mailboxBody.parse(req.body);
    const old = await getSetting<MailboxConfig>(MAILBOX_KEY(teamId));
    if (!b.password && !old) return reply.code(400).send({ error: '请填写邮箱密码（建议使用授权码 / 应用专用密码）' });
    const cfg: MailboxConfig = { host: b.host, port: b.port, secure: b.secure, user: b.user, folder: b.folder, passwordEnc: b.password ? sealPassword(b.password) : old!.passwordEnc, ...(b.address ? { address: b.address } : {}), ...(b.smtpHost ? { smtpHost: b.smtpHost, smtpPort: b.smtpPort, smtpSecure: b.smtpSecure } : {}) };
    try {
      const t = await testMailbox(cfg);
      await setSetting(MAILBOX_KEY(teamId), cfg);
      // 换了邮箱：重新从最新位置开始
      if (!old || old.host !== cfg.host || old.user !== cfg.user || old.folder !== cfg.folder) await deleteSetting(MAILBOX_STATE_KEY(teamId));
      await mailQueue.add('poll', {}, { removeOnComplete: true, removeOnFail: true });
      await auditReq(req, { action: 'settings.mailbox', summary: `连接邮箱 ${cfg.user}@${cfg.host}` });
      return { ok: true, messages: t.messages };
    } catch (e: any) {
      return reply.code(400).send({ error: `连接邮箱失败：${e?.responseText ?? e?.message ?? e}` });
    }
  });

  app.delete('/api/settings/mailbox', async (req, reply) => {
    const { teamId } = requireTeamAdmin(req);
    await deleteSetting(MAILBOX_KEY(teamId));
    await deleteSetting(MAILBOX_STATE_KEY(teamId));
    await auditReq(req, { action: 'settings.mailbox', summary: '断开邮箱' });
    return { ok: true };
  });

  /** 立即检查一次新邮件 */
  app.post('/api/settings/mailbox/check', async () => {
    await mailQueue.add('poll', {}, { removeOnComplete: true, removeOnFail: true });
    return { ok: true };
  });

  // ---------- 图片生成的每日上限（和每月 token 额度一样，团队级、放在「用量」页） ----------
  app.get('/api/settings/image-limit', async (req) => {
    const { teamId } = tenant(req);
    return { dailyLimit: await getImageLimit(teamId), last24h: await imagesLast24h(teamId), byModel30d: await imagesByModel(teamId) };
  });
  app.put('/api/settings/image-limit', async (req) => {
    const { teamId } = requireTeamAdmin(req);
    const { dailyLimit } = z.object({ dailyLimit: z.number().int().min(0).max(100_000) }).parse(req.body);
    await setImageLimit(teamId, dailyLimit);
    await auditReq(req, { action: 'settings.image-limit', summary: dailyLimit ? `图片生成上限设为 24 小时 ${dailyLimit} 张` : '取消图片生成的每日上限' });
    return { dailyLimit, last24h: await imagesLast24h(teamId) };
  });
}
