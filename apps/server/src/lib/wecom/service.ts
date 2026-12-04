/**
 * 企业微信双向对话：
 * - 收：成员在自建应用内发文字、图片、文件、语音，直接交给当前 Bot；按钮模板卡片处理审批、切换 Bot
 * - 发：任务结果以 Markdown（自动按 2048 字节上限分片）+ 图片回到发起成员；通知（审批带交互按钮）推送给已绑定成员
 *
 * 用户身份按企业微信 UserID 绑定到 Niuma Bot 账号。
 */
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { and, asc, desc, eq } from 'drizzle-orm';
import { db, schema } from '../../db/index.js';
import { cancelKey, startRun } from '../../queue/index.js';
import { decideApproval, type Decision } from '../approvals.js';
import { audit } from '../audit.js';
import { readBotFile, replyImages } from '../bot-files.js';
import { decrypt, encrypt } from '../crypto.js';
import { newId } from '../id.js';
import { mimeOf, type Attachment } from '../media.js';
import { uploadsDir } from '../paths.js';
import { redis } from '../redis.js';
import { getSetting, setSetting } from '../settings.js';
import {
  downloadMedia,
  parseXml,
  sendButtonCard,
  sendImage,
  sendMarkdown,
  splitMarkdownByBytes,
  updateTemplateCardButton,
  uploadMedia,
  type WecomCreds,
} from './api.js';

export interface WecomConfig {
  corpId: string;
  agentId: number;
  corpSecretEnc: string;
  tokenEnc: string;
  encodingAesKeyEnc: string;
  appName: string;
  defaultBotId: string | null;
  notify: boolean;
  lastError?: string | null;
}

export const WECOM_KEY = (teamId: string) => `wecom:${teamId}`;
const LINK_CODE = (code: string) => `wclink:${code}`;
const APPROVAL_CARDS = (approvalId: string) => `wcap:${approvalId}`;

export type WecomLoaded = Omit<WecomConfig, 'corpSecretEnc' | 'tokenEnc' | 'encodingAesKeyEnc'> & {
  creds: WecomCreds;
  token: string;
  encodingAesKey: string;
};

export async function getWecomConfig(teamId: string): Promise<WecomLoaded | null> {
  const cfg = await getSetting<WecomConfig>(WECOM_KEY(teamId));
  if (!cfg) return null;
  const { corpSecretEnc, tokenEnc, encodingAesKeyEnc, ...rest } = cfg;
  return {
    ...rest,
    creds: { corpId: cfg.corpId, agentId: cfg.agentId, corpSecret: decrypt(corpSecretEnc) },
    token: decrypt(tokenEnc),
    encodingAesKey: decrypt(encodingAesKeyEnc),
  };
}

export async function saveWecomConfig(
  teamId: string,
  cfg: Omit<WecomConfig, 'corpSecretEnc' | 'tokenEnc' | 'encodingAesKeyEnc'> & {
    corpSecret: string;
    token: string;
    encodingAesKey: string;
  },
) {
  const { corpSecret, token, encodingAesKey, ...rest } = cfg;
  await setSetting(WECOM_KEY(teamId), {
    ...rest,
    corpSecretEnc: encrypt(corpSecret),
    tokenEnc: encrypt(token),
    encodingAesKeyEnc: encrypt(encodingAesKey),
  } satisfies WecomConfig);
}

/** 一次性绑定码（10 分钟有效） */
export async function createWecomLinkCode(teamId: string, userId: string) {
  const code = randomBytes(4).toString('hex').toUpperCase();
  await redis.set(LINK_CODE(code), JSON.stringify({ teamId, userId }), 'EX', 600);
  return code;
}

// ---------------- 发消息 ----------------

async function say(cfg: WecomLoaded, toUser: string, markdown: string) {
  const parts = splitMarkdownByBytes(markdown);
  for (const part of parts) {
    await sendMarkdown(cfg.creds, toUser, part);
  }
}

// ---------------- 收消息与事件 ----------------

const HELP = [
  '直接发文字、图片或文件给我，我会交给当前的 Bot 处理，完成后把结果发回来。',
  '',
  '> **/bots** 切换 Bot',
  '> **/new** 开始新对话',
  '> **/stop** 停止当前任务',
  '> **/help** 帮助',
].join('\n');

async function primaryBot(teamId: string, preferred?: string | null) {
  if (preferred) {
    const [b] = await db.select().from(schema.bots).where(and(eq(schema.bots.id, preferred), eq(schema.bots.teamId, teamId)));
    if (b) return b;
  }
  const [b] = await db.select().from(schema.bots).where(eq(schema.bots.teamId, teamId)).orderBy(desc(schema.bots.isPrimary), asc(schema.bots.createdAt)).limit(1);
  return b ?? null;
}

const teamBots = (teamId: string) =>
  db.select().from(schema.bots).where(eq(schema.bots.teamId, teamId)).orderBy(desc(schema.bots.isPrimary), asc(schema.bots.createdAt));

async function linkOf(teamId: string, wecomUserId: string) {
  const [l] = await db
    .select()
    .from(schema.wecomLinks)
    .where(and(eq(schema.wecomLinks.teamId, teamId), eq(schema.wecomLinks.wecomUserId, wecomUserId)));
  if (!l) return null;
  // 账号被移出团队后，绑定自动失效
  const [m] = await db
    .select()
    .from(schema.memberships)
    .where(and(eq(schema.memberships.teamId, teamId), eq(schema.memberships.userId, l.userId)));
  if (!m) {
    await db.delete(schema.wecomLinks).where(eq(schema.wecomLinks.id, l.id));
    return null;
  }
  const [u] = await db.select({ email: schema.users.email }).from(schema.users).where(eq(schema.users.id, l.userId));
  return { ...l, email: u?.email ?? '' };
}

async function saveMediaAttachment(teamId: string, cfg: WecomLoaded, mediaId: string, kind: 'image' | 'file', fallbackName?: string): Promise<Attachment> {
  const { data, fileName, contentType } = await downloadMedia(cfg.creds, mediaId);
  const id = newId('up');
  const rawName = fileName || fallbackName || `${kind}-${mediaId.slice(-8)}.${kind === 'image' ? 'png' : 'bin'}`;
  const safeName = rawName.replace(/[\\/\0]/g, '_').slice(0, 200);
  await mkdir(path.join(uploadsDir, id), { recursive: true });
  await writeFile(path.join(uploadsDir, id, safeName), data);
  const mediaType = kind === 'image' ? (contentType.startsWith('image/') ? contentType : 'image/png') : mimeOf(safeName);
  const item = { id, name: safeName, mediaType, size: data.length };
  await db.insert(schema.uploads).values({ ...item, teamId });
  return item;
}

/** 企业微信 5 秒未响应会重试，同一条消息只处理一次 */
const firstTime = async (key: string) => (await redis.set(`wcdedup:${key}`, '1', 'EX', 86_400, 'NX')) === 'OK';

/** 处理解密后的企业微信 XML 消息/事件 */
export async function handleWecomXml(teamId: string, cfg: WecomLoaded, xml: string) {
  const msg = parseXml(xml);
  const fromUser = msg.FromUserName;
  const msgType = (msg.MsgType || '').toLowerCase();
  if (!fromUser || !msgType) return;

  // 按钮模板卡片回调事件
  if (msgType === 'event') {
    if ((msg.Event || '').toLowerCase() === 'template_card_event') {
      const dedupKey = `ev:${msg.TaskId || ''}:${msg.ResponseCode || ''}:${msg.CreateTime || ''}`;
      if (!(await firstTime(dedupKey))) return;
      await handleWecomCardEvent(teamId, cfg, msg);
    }
    return;
  }

  const dedupId = msg.MsgId || `${fromUser}:${msg.CreateTime}:${msgType}`;
  if (!(await firstTime(dedupId))) return;

  const text = (msgType === 'text' ? msg.Content : msgType === 'voice' ? msg.Recognition : '')?.trim() ?? '';

  // 绑定：发送「绑定 XXXX」
  const bind = text.match(/^\/?(?:绑定|bind)\s+([A-Za-z0-9]{6,12})$/i);
  if (bind) {
    const raw = await redis.getdel(LINK_CODE(bind[1].toUpperCase()));
    const info = raw ? (JSON.parse(raw) as { teamId: string; userId: string }) : null;
    if (!info || info.teamId !== teamId) {
      return say(cfg, fromUser, '绑定码无效或已过期。请在 Niuma Bot 网页的「团队设置 → 企业微信」里重新获取。');
    }
    await db
      .insert(schema.wecomLinks)
      .values({ id: newId('wcl'), teamId, userId: info.userId, wecomUserId: fromUser })
      .onConflictDoUpdate({
        target: [schema.wecomLinks.teamId, schema.wecomLinks.wecomUserId],
        set: { userId: info.userId },
      });
    const [team] = await db.select().from(schema.teams).where(eq(schema.teams.id, teamId));
    const bot = await primaryBot(teamId, cfg.defaultBotId);
    await audit({ teamId, actor: { type: 'user', id: info.userId, name: '企业微信' }, action: 'wecom.link', summary: `绑定企业微信账号（${fromUser}）` });
    return say(cfg, fromUser, `✅ 已绑定 Niuma Bot 团队「${team?.name}」。\n现在和你对话的是「${bot?.name ?? '（还没有 Bot）'}」。\n\n${HELP}`);
  }

  const link = await linkOf(teamId, fromUser);
  if (!link) {
    return say(cfg, fromUser, '还没有绑定 Niuma Bot 账号。请在 Niuma Bot 网页的「团队设置 → 企业微信」里点「绑定我的企业微信」，把绑定码发给我。');
  }

  const cmd = text.toLowerCase();
  if (cmd === '/help' || cmd === '帮助') return say(cfg, fromUser, HELP);
  if (cmd === '/bots' || cmd === '切换') {
    const bots = await teamBots(teamId);
    const current = link.activeBotId ?? (await primaryBot(teamId, cfg.defaultBotId))?.id ?? null;
    if (!bots.length) return say(cfg, fromUser, '团队里还没有 Bot，请先在网页上创建一个。');
    await sendButtonCard(cfg.creds, fromUser, {
      taskId: `sw_${newId('wc')}`,
      title: '选择要对话的 Bot',
      desc: '点击按钮立即切换并开始新对话',
      subTitle: bots
        .slice(0, 6)
        .map((b) => `${b.id === current ? '✅' : '•'} ${b.name}`)
        .join('  '),
      buttons: bots.slice(0, 6).map((b) => ({
        text: b.name,
        key: `sw:${b.id}`,
        style: b.id === current ? 1 : 2,
      })),
    });
    return;
  }
  if (cmd === '/new' || cmd === '新对话') {
    await db.update(schema.wecomLinks).set({ activeConversationId: null }).where(eq(schema.wecomLinks.id, link.id));
    return say(cfg, fromUser, '🆕 已开始新对话。');
  }
  if (cmd === '/stop' || cmd === '停止') {
    if (!link.activeConversationId) return say(cfg, fromUser, '当前没有进行中的任务。');
    const runs = await db.select().from(schema.runs).where(eq(schema.runs.conversationId, link.activeConversationId));
    const active = runs.filter((r) => ['queued', 'running', 'waiting_approval'].includes(r.status));
    for (const r of active) await redis.set(cancelKey(r.id), '1', 'EX', 3600);
    return say(cfg, fromUser, active.length ? '⏹ 正在停止…' : '当前没有进行中的任务。');
  }

  const attachments: Attachment[] = [];
  try {
    if (msgType === 'image' && msg.MediaId) {
      attachments.push(await saveMediaAttachment(teamId, cfg, msg.MediaId, 'image', `image-${msg.MediaId.slice(-6)}.png`));
    } else if (msgType === 'file' && msg.MediaId) {
      attachments.push(await saveMediaAttachment(teamId, cfg, msg.MediaId, 'file', msg.Title || msg.FileName));
    }
  } catch (e: any) {
    return say(cfg, fromUser, `⚠️ 附件下载失败：${e?.message ?? e}`);
  }
  if (!text && !attachments.length) {
    return say(cfg, fromUser, '暂时只支持文字、图片、文件和带识别结果的语音消息。');
  }

  const bot = await primaryBot(teamId, link.activeBotId ?? cfg.defaultBotId);
  if (!bot) return say(cfg, fromUser, '团队里还没有 Bot，请先在网页上创建一个。');

  let conversationId = link.activeConversationId;
  if (conversationId) {
    const [c] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, conversationId));
    if (!c || c.botId !== bot.id) conversationId = null;
  }

  try {
    const r = await startRun({
      botId: bot.id,
      conversationId,
      text,
      trigger: 'user',
      attachments,
      authorUserId: link.userId,
      title: text ? `💼 ${text.slice(0, 26)}` : '💼 企微附件',
    });
    if (r.conversationId !== link.activeConversationId || link.activeBotId !== bot.id) {
      await db
        .update(schema.wecomLinks)
        .set({ activeConversationId: r.conversationId, activeBotId: bot.id })
        .where(eq(schema.wecomLinks.id, link.id));
    }
    await db
      .insert(schema.wecomConversations)
      .values({ conversationId: r.conversationId, teamId, wecomUserId: fromUser })
      .onConflictDoUpdate({
        target: schema.wecomConversations.conversationId,
        set: { wecomUserId: fromUser },
      });
  } catch (e: any) {
    if (e?.statusCode === 409) {
      return say(cfg, fromUser, '⏳ 上一个任务还在进行中。可以等它完成，或发送 **/stop** 停止，或 **/new** 开始新对话。');
    }
    return say(cfg, fromUser, `⚠️ ${e?.message ?? e}`);
  }
}

/** 处理企业微信模板卡片按钮点击事件 */
async function handleWecomCardEvent(teamId: string, cfg: WecomLoaded, ev: Record<string, string>) {
  const fromUser = ev.FromUserName;
  const eventKey = ev.EventKey || '';
  const responseCode = ev.ResponseCode || '';
  const link = await linkOf(teamId, fromUser);
  if (!link) {
    return say(cfg, fromUser, '请先绑定 Niuma Bot 账号后再操作。');
  }

  if (eventKey.startsWith('sw:')) {
    const botId = eventKey.slice(3);
    const [b] = await db.select().from(schema.bots).where(and(eq(schema.bots.id, botId), eq(schema.bots.teamId, teamId)));
    if (!b) return say(cfg, fromUser, '⚠️ Bot 不存在。');
    await db
      .update(schema.wecomLinks)
      .set({ activeBotId: b.id, activeConversationId: null })
      .where(eq(schema.wecomLinks.id, link.id));
    if (responseCode) {
      await updateTemplateCardButton(cfg.creds, { userIds: [fromUser], responseCode, replaceName: `已切至${b.name.slice(0, 6)}` }).catch(() => {});
    }
    return say(cfg, fromUser, `✅ 已切换到 **${b.name}**（新对话）。`);
  }

  if (eventKey.startsWith('pf:go:')) {
    const { acceptFindingFromIm } = await import('../patrol.js');
    const msg = await acceptFindingFromIm(teamId, eventKey.slice('pf:go:'.length), { type: 'user', id: link.userId, name: `${link.email}（企业微信）` });
    if (responseCode) await updateTemplateCardButton(cfg.creds, { userIds: [fromUser], responseCode, replaceName: msg.startsWith('已开始') ? '已开始处理' : '已处理过' }).catch(() => {});
    return say(cfg, fromUser, msg.startsWith('已开始') ? `✅ ${msg}` : `⚠️ ${msg}`);
  }

  if (eventKey.startsWith('ap:')) {
    const [, decision, approvalId] = eventKey.split(':');
    if (!approvalId || !['approve', 'deny', 'always'].includes(decision)) return;
    const [row] = await db
      .select({ a: schema.approvals })
      .from(schema.approvals)
      .innerJoin(schema.bots, eq(schema.bots.id, schema.approvals.botId))
      .where(and(eq(schema.approvals.id, approvalId), eq(schema.bots.teamId, teamId)));
    if (!row) return say(cfg, fromUser, '⚠️ 审批不存在。');
    if (row.a.status !== 'pending') {
      if (responseCode) {
        await updateTemplateCardButton(cfg.creds, { userIds: [fromUser], responseCode, replaceName: '已处理' }).catch(() => {});
      }
      return;
    }
    try {
      await decideApproval(row.a, decision as Decision, { type: 'user', id: link.userId, name: `${link.email}（企业微信）` }, teamId);
    } catch (e: any) {
      if (e?.statusCode === 403) return say(cfg, fromUser, `⚠️ ${e.message}`);
      throw e;
    }
    if (responseCode) {
      await updateTemplateCardButton(cfg.creds, {
        userIds: [fromUser],
        responseCode,
        replaceName: decision === 'deny' ? '已拒绝' : '已允许',
      }).catch(() => {});
    }
  }
}

// ---------------- 通知与任务结果推送 ----------------

const ICON = { done: '✅', failed: '⚠️', approval: '🛡️', takeover: '🖐️', suggestion: '💡', stalled: '🔁' } as const;

export async function wecomNotify(
  teamId: string,
  n: { kind: keyof typeof ICON; title: string; body: string; botName: string; conversationId: string | null; approvalId?: string; /** 不给「始终允许」按钮（改动单、任务范围：每次单独审） */ noAlways?: boolean; /** 巡视发现：每条一个「去做」按钮 */ findings?: { id: string; title: string }[] },
) {
  const cfg = await getWecomConfig(teamId).catch(() => null);
  if (!cfg) return;

  let originUser: string | null = null;
  if (n.conversationId) {
    const [wc] = await db.select().from(schema.wecomConversations).where(eq(schema.wecomConversations.conversationId, n.conversationId));
    originUser = wc?.wecomUserId ?? null;
  }

  const isApproval = n.kind === 'approval' || n.kind === 'takeover' || n.kind === 'stalled';
  const links = await db
    .select()
    .from(schema.wecomLinks)
    .where(and(eq(schema.wecomLinks.teamId, teamId), eq(schema.wecomLinks.notify, true)));

  const targets: string[] = [];
  for (const l of links) {
    const own = !!originUser && l.wecomUserId === originUser;
    if (!cfg.notify && !own) continue;
    // 发起者会单独收到完整回复，非审批类通知跳过避免重复
    if (!isApproval && own) continue;
    targets.push(l.wecomUserId);
  }
  if (!targets.length) return;

  for (const toUser of targets) {
    try {
      if (n.kind === 'approval' && n.approvalId) {
        const res = await sendButtonCard(cfg.creds, toUser, {
          taskId: `ap_${n.approvalId}_${toUser}`.slice(0, 128),
          title: `${ICON.approval} ${n.botName} 请求审批`,
          desc: n.title,
          subTitle: (n.body || '请确认是否允许执行此操作').replace(/[#*`]/g, '').slice(0, 150),
          buttons: [
            { text: '允许', key: `ap:approve:${n.approvalId}`, style: 1 },
            ...(n.noAlways ? [] : [{ text: '始终允许', key: `ap:always:${n.approvalId}`, style: 2 as const }]),
            { text: '拒绝', key: `ap:deny:${n.approvalId}`, style: 3 },
          ],
        });
        if (res.response_code) {
          await redis.rpush(APPROVAL_CARDS(n.approvalId), JSON.stringify({ toUser, responseCode: res.response_code }));
          await redis.expire(APPROVAL_CARDS(n.approvalId), 3600);
        }
      } else if (n.findings?.length) {
        // 先发完整的发现列表，再发一张带「去做第 N 条」按钮的卡片（卡片字数有限）
        await say(cfg, toUser, `**${ICON[n.kind]} ${n.botName}：${n.title}**\n\n${(n.body || '').slice(0, 1500)}`);
        await sendButtonCard(cfg.creds, toUser, {
          taskId: `pf_${n.findings[0].id}_${toUser}`.slice(0, 128),
          title: `${ICON.suggestion} ${n.title}`.slice(0, 36),
          subTitle: '点「去做」才会开始处理',
          buttons: n.findings.slice(0, 6).map((f, i) => ({ text: `去做第${i + 1}条`, key: `pf:go:${f.id}`, style: i === 0 ? 1 : 2 })),
        });
      } else {
        const extra = n.kind === 'takeover' ? '\n\n> 请在 Niuma Bot 网页上打开云电脑画面完成操作。' : '';
        await say(cfg, toUser, `**${ICON[n.kind]} ${n.botName}：${n.title}**\n\n${(n.body || '').slice(0, 1500)}${extra}`);
      }
    } catch (e: any) {
      console.error('[wecom] notify failed', e?.message ?? e);
    }
  }
}

/** 审批在其他端处理完后，同步把企业微信卡片按钮置灰 */
export async function wecomApprovalResolved(teamId: string, approvalId: string, status: string) {
  const items = await redis.lrange(APPROVAL_CARDS(approvalId), 0, -1);
  if (!items.length) return;
  const cfg = await getWecomConfig(teamId).catch(() => null);
  if (!cfg) return;
  const replaceName = status === 'approved' ? '已允许' : status === 'denied' ? '已拒绝' : '已超时';
  for (const raw of items) {
    const { toUser, responseCode } = JSON.parse(raw) as { toUser: string; responseCode: string };
    await updateTemplateCardButton(cfg.creds, { userIds: [toUser], responseCode, replaceName }).catch(() => {});
  }
  await redis.del(APPROVAL_CARDS(approvalId));
}

/** 从企业微信发起的对话：任务结束后把结果（和图片）发回去 */
export async function wecomRunEnded(
  conversationId: string,
  bot: typeof schema.bots.$inferSelect,
  status: string,
  reply: string,
  error?: string,
) {
  const [wc] = await db.select().from(schema.wecomConversations).where(eq(schema.wecomConversations.conversationId, conversationId));
  if (!wc) return;
  const cfg = await getWecomConfig(wc.teamId).catch(() => null);
  if (!cfg) return;
  try {
    if (status === 'cancelled') return void (await say(cfg, wc.wecomUserId, '⏹ 已停止。'));
    if (status !== 'succeeded') return void (await say(cfg, wc.wecomUserId, `⚠️ 任务失败：${error ?? '未知错误'}`));
    await say(cfg, wc.wecomUserId, `${reply || '（完成，没有文字结果）'}\n\n> ${bot.name}`);
    for (const p of replyImages(reply)) {
      const data = await readBotFile(bot, p);
      if (!data) continue;
      const mediaId = await uploadMedia(cfg.creds, 'image', path.basename(p), data, mimeOf(p)).catch(() => null);
      if (mediaId) await sendImage(cfg.creds, wc.wecomUserId, mediaId).catch(() => {});
    }
  } catch (e: any) {
    console.error('[wecom] send result failed', e?.message ?? e);
  }
}
