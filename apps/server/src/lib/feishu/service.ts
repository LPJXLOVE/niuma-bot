/**
 * 飞书双向对话：
 * - 收：单聊直接发，群聊里 @机器人；文字、富文本、图片、文件交给当前 Bot；卡片按钮处理审批、切换 Bot
 * - 发：任务结果以 Markdown 卡片回到发起的聊天（群聊里回复那条消息）；通知（审批带按钮）推送给已绑定的成员
 *
 * 用户身份按 open_id 绑定到 Niuma Bot 账号，所以群聊里也能分清是谁说的。
 * 两种接收方式共用这里的处理逻辑：长连接（worker 里，不需要公网地址）和事件回调地址（routes/feishu.ts）。
 */
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { and, asc, desc, eq, like } from 'drizzle-orm';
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
import { card, downloadResource, messageText, postImages, react, replyMessage, sendMessage, splitMarkdown, updateCard, uploadImage, type FeishuCreds, type FeishuDomain } from './api.js';

export interface FsConfig {
  appId: string;
  appSecretEnc: string;
  domain: FeishuDomain;
  /** ws：长连接（不需要公网地址）；webhook：事件回调地址 */
  mode: 'ws' | 'webhook';
  verificationTokenEnc?: string | null;
  encryptKeyEnc?: string | null;
  botName: string;
  botOpenId: string;
  defaultBotId: string | null;
  notify: boolean;
  lastError?: string | null;
}
export const FS_KEY = (teamId: string) => `feishu:${teamId}`;
/** 长连接状态（worker 写，网页读） */
export const FS_STATE = (teamId: string) => `feishu_state:${teamId}`;
const LINK_CODE = (code: string) => `fslink:${code}`;
const APPROVAL_MSGS = (approvalId: string) => `fsap:${approvalId}`;

export type FsLoaded = Omit<FsConfig, 'appSecretEnc' | 'verificationTokenEnc' | 'encryptKeyEnc'> & { creds: FeishuCreds; verificationToken: string; encryptKey: string };

const dec = (v?: string | null) => (v ? decrypt(v) : '');

export async function getFsConfig(teamId: string): Promise<FsLoaded | null> {
  const cfg = await getSetting<FsConfig>(FS_KEY(teamId));
  if (!cfg) return null;
  const { appSecretEnc, verificationTokenEnc, encryptKeyEnc, ...rest } = cfg;
  return { ...rest, creds: { appId: cfg.appId, appSecret: decrypt(appSecretEnc), domain: cfg.domain }, verificationToken: dec(verificationTokenEnc), encryptKey: dec(encryptKeyEnc) };
}

export async function saveFsConfig(teamId: string, cfg: Omit<FsConfig, 'appSecretEnc' | 'verificationTokenEnc' | 'encryptKeyEnc'> & { appSecret: string; verificationToken?: string; encryptKey?: string }) {
  const { appSecret, verificationToken, encryptKey, ...rest } = cfg;
  await setSetting(FS_KEY(teamId), {
    ...rest,
    appSecretEnc: encrypt(appSecret),
    verificationTokenEnc: verificationToken ? encrypt(verificationToken) : null,
    encryptKeyEnc: encryptKey ? encrypt(encryptKey) : null,
  } satisfies FsConfig);
}

export const listFeishuTeams = async () =>
  (await db.select({ key: schema.settings.key }).from(schema.settings).where(like(schema.settings.key, 'feishu:%'))).map((r) => r.key.slice('feishu:'.length));

/** 一次性绑定码（10 分钟有效） */
export async function createFsLinkCode(teamId: string, userId: string) {
  const code = randomBytes(4).toString('hex').toUpperCase();
  await redis.set(LINK_CODE(code), JSON.stringify({ teamId, userId }), 'EX', 600);
  return code;
}

// ---------------- 发消息 ----------------

/** 发一张或几张 Markdown 卡片（太长时切开）；replyTo 时作为回复 */
async function sendCard(cfg: FsLoaded, to: { chatId?: string; openId?: string; replyTo?: string | null }, opts: Parameters<typeof card>[0]) {
  const parts = splitMarkdown(opts.markdown);
  let last: { message_id: string } | undefined;
  for (let i = 0; i < parts.length; i++) {
    const c = card({ ...opts, markdown: parts[i], title: i === 0 ? opts.title : undefined, buttons: i === parts.length - 1 ? opts.buttons : undefined, note: i === parts.length - 1 ? opts.note : undefined });
    last = to.replyTo ? await replyMessage(cfg.creds, to.replyTo, 'interactive', c) : await sendMessage(cfg.creds, (to.chatId ?? to.openId)!, 'interactive', c);
  }
  return last;
}

const say = (cfg: FsLoaded, chatId: string, markdown: string, replyTo?: string | null) => sendCard(cfg, { chatId, replyTo }, { markdown });

// ---------------- 收消息 ----------------

const HELP = [
  '直接发文字、图片或文件给我（群聊里请 @我），我会交给当前的 Bot 处理，完成后把结果发回来。',
  '',
  '**/bots** 切换 Bot',
  '**/new** 开始新对话',
  '**/stop** 停止当前任务',
  '**/help** 帮助',
].join('\n');

async function primaryBot(teamId: string, preferred?: string | null) {
  if (preferred) {
    const [b] = await db.select().from(schema.bots).where(and(eq(schema.bots.id, preferred), eq(schema.bots.teamId, teamId)));
    if (b) return b;
  }
  const [b] = await db.select().from(schema.bots).where(eq(schema.bots.teamId, teamId)).orderBy(desc(schema.bots.isPrimary), asc(schema.bots.createdAt)).limit(1);
  return b ?? null;
}

async function linkOf(teamId: string, openId: string) {
  const [l] = await db.select().from(schema.feishuLinks).where(and(eq(schema.feishuLinks.teamId, teamId), eq(schema.feishuLinks.openId, openId)));
  if (!l) return null;
  // 账号被移出团队后，绑定自动失效
  const [m] = await db.select().from(schema.memberships).where(and(eq(schema.memberships.teamId, teamId), eq(schema.memberships.userId, l.userId)));
  if (!m) {
    await db.delete(schema.feishuLinks).where(eq(schema.feishuLinks.id, l.id));
    return null;
  }
  const [u] = await db.select({ email: schema.users.email }).from(schema.users).where(eq(schema.users.id, l.userId));
  return { ...l, email: u?.email ?? '' };
}

async function chatOf(teamId: string, chatId: string, chatType: string) {
  const [c] = await db.select().from(schema.feishuChats).where(and(eq(schema.feishuChats.teamId, teamId), eq(schema.feishuChats.chatId, chatId)));
  if (c) return c;
  const [n] = await db.insert(schema.feishuChats).values({ id: newId('fsc'), teamId, chatId, chatType }).onConflictDoNothing().returning();
  return n ?? (await db.select().from(schema.feishuChats).where(and(eq(schema.feishuChats.teamId, teamId), eq(schema.feishuChats.chatId, chatId))))[0];
}

async function saveFile(teamId: string, cfg: FsLoaded, messageId: string, key: string, type: 'image' | 'file', name: string): Promise<Attachment> {
  const data = await downloadResource(cfg.creds, messageId, key, type);
  const id = newId('up');
  const fileName = (name || `${type}-${key.slice(-8)}`).replace(/[\\/\0]/g, '_').slice(0, 200);
  await mkdir(path.join(uploadsDir, id), { recursive: true });
  await writeFile(path.join(uploadsDir, id, fileName), data);
  const item = { id, name: fileName, mediaType: type === 'image' ? 'image/png' : mimeOf(fileName), size: data.length };
  await db.insert(schema.uploads).values({ ...item, teamId });
  return item;
}

/** 飞书会重试推送：同一条消息只处理一次 */
const firstTime = async (key: string) => (await redis.set(`fsdedup:${key}`, '1', 'EX', 86_400, 'NX')) === 'OK';

/**
 * im.message.receive_v1。ev 是事件里的 { sender, message }（长连接模式下 SDK 会把头部字段也平铺进来，不影响）。
 */
export async function handleFeishuMessage(teamId: string, cfg: FsLoaded, ev: any) {
  const msg = ev?.message;
  const openId: string | undefined = ev?.sender?.sender_id?.open_id;
  if (!msg?.chat_id || !msg.message_id || !openId || ev.sender?.sender_type === 'app') return;
  if (!(await firstTime(msg.message_id))) return;
  const chatId: string = msg.chat_id;
  const isGroup = msg.chat_type !== 'p2p';
  const mentions: any[] = msg.mentions ?? [];
  const botKeys = mentions.filter((m) => m.id?.open_id && m.id.open_id === cfg.botOpenId).map((m) => m.key);
  // 群聊只处理 @机器人 的消息（没拿到机器人 open_id 时，任何 @ 都算）
  if (isGroup && !botKeys.length && !(cfg.botOpenId === '' && mentions.length)) return;
  const replyTo = isGroup ? msg.message_id : null;
  const text = messageText(msg.message_type, msg.content, mentions, botKeys.length ? botKeys : mentions.map((m) => m.key));

  // 绑定：发送「绑定 XXXX」
  const bind = text.match(/^\/?(?:绑定|bind)\s+([A-Za-z0-9]{6,12})$/i);
  if (bind) {
    if (isGroup) return say(cfg, chatId, '请在和我的**单聊**里发送绑定码，不要发在群里。', replyTo);
    const raw = await redis.getdel(LINK_CODE(bind[1].toUpperCase()));
    const info = raw ? (JSON.parse(raw) as { teamId: string; userId: string }) : null;
    if (!info || info.teamId !== teamId) return say(cfg, chatId, '绑定码无效或已过期。请在 Niuma Bot 网页的「团队设置 → 飞书」里重新获取。');
    await db
      .insert(schema.feishuLinks)
      .values({ id: newId('fsl'), teamId, userId: info.userId, openId, p2pChatId: chatId })
      .onConflictDoUpdate({ target: [schema.feishuLinks.teamId, schema.feishuLinks.openId], set: { userId: info.userId, p2pChatId: chatId } });
    const [team] = await db.select().from(schema.teams).where(eq(schema.teams.id, teamId));
    const bot = await primaryBot(teamId, (await chatOf(teamId, chatId, 'p2p')).activeBotId ?? cfg.defaultBotId);
    await audit({ teamId, actor: { type: 'user', id: info.userId, name: '飞书' }, action: 'feishu.link', summary: '绑定飞书账号' });
    return say(cfg, chatId, `✅ 已绑定 Niuma Bot 团队「${team?.name}」。\n现在和你对话的是「${bot?.name ?? '（还没有 Bot）'}」。\n\n${HELP}`);
  }

  const link = await linkOf(teamId, openId);
  if (!link) {
    return say(cfg, chatId, isGroup ? '你还没有绑定 Niuma Bot 账号。请先在和我的单聊里完成绑定（在 Niuma Bot 网页「团队设置 → 飞书」里获取绑定码）。' : '还没有绑定 Niuma Bot 账号。请在 Niuma Bot 网页的「团队设置 → 飞书」里点「绑定我的飞书」，把绑定码发给我。', replyTo);
  }
  if (!isGroup && link.p2pChatId !== chatId) await db.update(schema.feishuLinks).set({ p2pChatId: chatId }).where(eq(schema.feishuLinks.id, link.id));
  const chat = await chatOf(teamId, chatId, isGroup ? 'group' : 'p2p');

  const cmd = text.toLowerCase();
  if (cmd === '/help' || cmd === '帮助') return say(cfg, chatId, HELP, replyTo);
  if (cmd === '/bots' || cmd === '切换') return sendCard(cfg, { chatId, replyTo }, botPicker(await teamBots(teamId), chat.activeBotId ?? (await primaryBot(teamId, cfg.defaultBotId))?.id ?? null));
  if (cmd === '/new' || cmd === '新对话') {
    await db.update(schema.feishuChats).set({ activeConversationId: null }).where(eq(schema.feishuChats.id, chat.id));
    return say(cfg, chatId, '🆕 已开始新对话。', replyTo);
  }
  if (cmd === '/stop' || cmd === '停止') {
    if (!chat.activeConversationId) return say(cfg, chatId, '当前没有进行中的任务。', replyTo);
    const runs = await db.select().from(schema.runs).where(eq(schema.runs.conversationId, chat.activeConversationId));
    const active = runs.filter((r) => ['queued', 'running', 'waiting_approval'].includes(r.status));
    for (const r of active) await redis.set(cancelKey(r.id), '1', 'EX', 3600);
    return say(cfg, chatId, active.length ? '⏹ 正在停止…' : '当前没有进行中的任务。', replyTo);
  }

  const attachments: Attachment[] = [];
  try {
    const c = JSON.parse(msg.content || '{}');
    if (msg.message_type === 'image' && c.image_key) attachments.push(await saveFile(teamId, cfg, msg.message_id, c.image_key, 'image', `image-${msg.message_id.slice(-6)}.png`));
    if (msg.message_type === 'file' && c.file_key) attachments.push(await saveFile(teamId, cfg, msg.message_id, c.file_key, 'file', c.file_name));
    if (msg.message_type === 'post') for (const k of postImages(msg.content).slice(0, 5)) attachments.push(await saveFile(teamId, cfg, msg.message_id, k, 'image', `image-${k.slice(-6)}.png`));
  } catch (e: any) {
    return say(cfg, chatId, `⚠️ 附件下载失败：${e.message}（需要给应用开通“获取消息中的资源文件”权限）`, replyTo);
  }
  if (!text && !attachments.length) return say(cfg, chatId, '暂时只支持文字、富文本、图片和文件。', replyTo);

  const bot = await primaryBot(teamId, chat.activeBotId ?? cfg.defaultBotId);
  if (!bot) return say(cfg, chatId, '团队里还没有 Bot，请先在网页上创建一个。', replyTo);
  let conversationId = chat.activeConversationId;
  if (conversationId) {
    const [c] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, conversationId));
    if (!c || c.botId !== bot.id) conversationId = null;
  }
  try {
    const r = await startRun({ botId: bot.id, conversationId, text, trigger: 'user', attachments, authorUserId: link.userId, title: text ? `🪶 ${text.slice(0, 26)}` : '🪶 飞书附件' });
    if (r.conversationId !== chat.activeConversationId || chat.activeBotId !== bot.id) {
      await db.update(schema.feishuChats).set({ activeConversationId: r.conversationId, activeBotId: bot.id }).where(eq(schema.feishuChats.id, chat.id));
    }
    await db
      .insert(schema.feishuConversations)
      .values({ conversationId: r.conversationId, teamId, chatId, replyTo })
      .onConflictDoUpdate({ target: schema.feishuConversations.conversationId, set: { chatId, replyTo } });
    // 表情回应：告诉用户已经收到、在处理了
    await react(cfg.creds, msg.message_id, 'OnIt').catch(() => {});
  } catch (e: any) {
    if (e?.statusCode === 409) return say(cfg, chatId, '⏳ 上一个任务还在进行中。可以等它完成，或发送 **/stop** 停止，或 **/new** 开始新对话。', replyTo);
    return say(cfg, chatId, `⚠️ ${e?.message ?? e}`, replyTo);
  }
}

const teamBots = (teamId: string) => db.select().from(schema.bots).where(eq(schema.bots.teamId, teamId)).orderBy(desc(schema.bots.isPrimary), asc(schema.bots.createdAt));

function botPicker(bots: (typeof schema.bots.$inferSelect)[], current: string | null) {
  return {
    title: '选择要对话的 Bot',
    markdown: bots.length ? bots.slice(0, 20).map((b) => `${b.id === current ? '✅' : '•'} **${b.name}**${b.role ? `　${b.role.replace(/\s+/g, ' ').slice(0, 40)}` : ''}`).join('\n') : '团队里还没有 Bot',
    buttons: bots.slice(0, 20).map((b) => ({ text: b.name, value: { k: 'sw', id: b.id }, type: (b.id === current ? 'primary' : 'default') as 'primary' | 'default' })),
  };
}

/**
 * card.action.trigger：卡片按钮。返回值作为回调响应（提示 + 更新后的卡片）。
 * ev：{ operator: { open_id }, action: { value }, context: { open_chat_id, open_message_id } }
 */
export async function handleFeishuCardAction(teamId: string, cfg: FsLoaded, ev: any) {
  const toast = (type: 'success' | 'error' | 'info', content: string, newCard?: unknown) => ({ toast: { type, content }, ...(newCard ? { card: { type: 'raw', data: newCard } } : {}) });
  const openId = ev?.operator?.open_id;
  const v = ev?.action?.value ?? {};
  const chatId = ev?.context?.open_chat_id;
  const link = openId ? await linkOf(teamId, openId) : null;
  if (!link) return toast('error', '请先绑定 Niuma Bot 账号');

  if (v.k === 'sw' && chatId) {
    const [b] = await db.select().from(schema.bots).where(and(eq(schema.bots.id, String(v.id)), eq(schema.bots.teamId, teamId)));
    if (!b) return toast('error', 'Bot 不存在');
    const chat = await chatOf(teamId, chatId, ev?.context?.open_chat_type === 'group' ? 'group' : 'p2p');
    await db.update(schema.feishuChats).set({ activeBotId: b.id, activeConversationId: null }).where(eq(schema.feishuChats.id, chat.id));
    return toast('success', `已切换到 ${b.name}（新对话）`, card(botPicker(await teamBots(teamId), b.id)));
  }

  if (v.k === 'pf') {
    const { acceptFindingFromIm } = await import('../patrol.js');
    const msg = await acceptFindingFromIm(teamId, String(v.id), { type: 'user', id: link.userId, name: `${link.email}（飞书）` });
    return toast(msg.startsWith('已开始') ? 'success' : 'info', msg);
  }

  if (v.k === 'ap' && ['approve', 'deny', 'always'].includes(v.d)) {
    const [row] = await db
      .select({ a: schema.approvals })
      .from(schema.approvals)
      .innerJoin(schema.bots, eq(schema.bots.id, schema.approvals.botId))
      .where(and(eq(schema.approvals.id, String(v.id)), eq(schema.bots.teamId, teamId)));
    if (!row) return toast('error', '审批不存在');
    if (row.a.status !== 'pending') return toast('info', '这个审批已经处理过了');
    try {
      await decideApproval(row.a, v.d as Decision, { type: 'user', id: link.userId, name: `${link.email}（飞书）` }, teamId);
    } catch (e: any) {
      if (e?.statusCode === 403) return toast('error', e.message);
      throw e;
    }
    return toast('success', v.d === 'deny' ? '已拒绝' : '已允许');
  }
  return toast('error', '未知操作');
}

// ---------------- 通知和结果 ----------------

const goLabel = (i: number, title: string) => `去做 ${i + 1}：${title.length > 16 ? `${title.slice(0, 16)}…` : title}`;
const ICON = { done: '✅', failed: '⚠️', approval: '🛡️', takeover: '🖐️', suggestion: '💡', stalled: '🔁' } as const;
const TEMPLATE = { done: 'green', failed: 'red', approval: 'orange', takeover: 'orange', suggestion: 'blue', stalled: 'orange' } as const;

/** 通知推送给已绑定、开了通知的成员；审批带按钮。发起任务的聊天会单独收到结果，这里跳过 */
export async function feishuNotify(
  teamId: string,
  n: { kind: keyof typeof ICON; title: string; body: string; botName: string; conversationId: string | null; approvalId?: string; /** 不给「始终允许」按钮（改动单、任务范围：每次单独审） */ noAlways?: boolean; /** 巡视发现：每条一个「去做」按钮 */ findings?: { id: string; title: string }[] },
) {
  const cfg = await getFsConfig(teamId).catch(() => null);
  if (!cfg) return;
  let origin: { chatId: string; replyTo: string | null } | null = null;
  if (n.conversationId) {
    const [fc] = await db.select().from(schema.feishuConversations).where(eq(schema.feishuConversations.conversationId, n.conversationId));
    origin = fc ? { chatId: fc.chatId, replyTo: fc.replyTo } : null;
  }
  const isApproval = n.kind === 'approval' || n.kind === 'takeover' || n.kind === 'stalled';
  const links = await db.select().from(schema.feishuLinks).where(and(eq(schema.feishuLinks.teamId, teamId), eq(schema.feishuLinks.notify, true)));
  const targets: { chatId?: string; openId?: string; replyTo?: string | null }[] = [];
  for (const l of links) {
    const own = !!origin && l.p2pChatId === origin.chatId;
    if (!cfg.notify && !own) continue;
    if (!isApproval && own) continue;
    targets.push(own ? { chatId: origin!.chatId } : { openId: l.openId });
  }
  // 从群聊发起的任务：审批卡片也发回群里
  if (isApproval && origin && !links.some((l) => l.p2pChatId === origin!.chatId)) targets.push({ chatId: origin.chatId, replyTo: origin.replyTo });
  if (!targets.length) return;

  const opts = {
    title: `${ICON[n.kind]} ${n.botName}：${n.title}`,
    template: TEMPLATE[n.kind],
    markdown: (n.body || ' ').slice(0, 1500) + (n.kind === 'takeover' ? '\n\n请在 Niuma Bot 网页上打开云电脑画面完成操作。' : ''),
    buttons:
      n.kind === 'approval' && n.approvalId
        ? [
            { text: '允许', value: { k: 'ap', id: n.approvalId, d: 'approve' }, type: 'primary' as const },
            ...(n.noAlways ? [] : [{ text: '始终允许', value: { k: 'ap', id: n.approvalId, d: 'always' } }]),
            { text: '拒绝', value: { k: 'ap', id: n.approvalId, d: 'deny' }, type: 'danger' as const },
          ]
        : n.findings?.length
        ? n.findings.map((f, i) => ({ text: goLabel(i, f.title), value: { k: 'pf', id: f.id }, type: (i === 0 ? 'primary' : 'default') as 'primary' | 'default' }))
        : undefined,
  };
  for (const t of targets) {
    try {
      const m = await sendCard(cfg, t, opts);
      if (n.approvalId && m?.message_id) {
        await redis.rpush(APPROVAL_MSGS(n.approvalId), JSON.stringify({ messageId: m.message_id, title: opts.title, markdown: opts.markdown }));
        await redis.expire(APPROVAL_MSGS(n.approvalId), 3600);
      }
    } catch (e: any) {
      console.error('[feishu] notify failed', e?.message ?? e);
    }
  }
}

/** 审批处理完（不管在哪里处理的）：把飞书里的审批卡片换成结果，去掉按钮 */
export async function feishuApprovalResolved(teamId: string, approvalId: string, status: string) {
  const items = await redis.lrange(APPROVAL_MSGS(approvalId), 0, -1);
  if (!items.length) return;
  const cfg = await getFsConfig(teamId).catch(() => null);
  if (!cfg) return;
  const label = status === 'approved' ? '✅ 已允许' : status === 'denied' ? '❌ 已拒绝' : '⌛ 已超时';
  for (const raw of items) {
    const { messageId, title, markdown } = JSON.parse(raw);
    await updateCard(cfg.creds, messageId, card({ title, template: status === 'approved' ? 'green' : 'grey', markdown: `${markdown}\n\n**${label}**` })).catch(() => {});
  }
  await redis.del(APPROVAL_MSGS(approvalId));
}

/** 从飞书发起的对话：任务结束后把结果（和图片）发回去 */
export async function feishuRunEnded(conversationId: string, bot: typeof schema.bots.$inferSelect, status: string, reply: string, error?: string) {
  const [fc] = await db.select().from(schema.feishuConversations).where(eq(schema.feishuConversations.conversationId, conversationId));
  if (!fc) return;
  const cfg = await getFsConfig(fc.teamId).catch(() => null);
  if (!cfg) return;
  const to = { chatId: fc.chatId, replyTo: fc.replyTo };
  try {
    if (status === 'cancelled') return void (await sendCard(cfg, to, { markdown: '⏹ 已停止。' }));
    if (status !== 'succeeded') return void (await sendCard(cfg, to, { markdown: `⚠️ 任务失败：${error ?? '未知错误'}`, template: 'red' }));
    await sendCard(cfg, to, { markdown: reply || '（完成，没有文字结果）', note: bot.name });
    for (const p of replyImages(reply)) {
      const data = await readBotFile(bot, p);
      if (!data) continue;
      const key = await uploadImage(cfg.creds, path.basename(p), data, mimeOf(p)).catch(() => null);
      if (key) await (to.replyTo ? replyMessage(cfg.creds, to.replyTo, 'image', { image_key: key }) : sendMessage(cfg.creds, to.chatId, 'image', { image_key: key })).catch(() => {});
    }
  } catch (e: any) {
    console.error('[feishu] send result failed', e?.message ?? e);
  }
}
