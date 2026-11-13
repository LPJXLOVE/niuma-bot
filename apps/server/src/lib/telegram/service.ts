/**
 * Telegram 双向对话：
 * - 收：用户在 Telegram 发消息 / 图片 / 文件 → 交给当前 Bot；按钮回调处理审批、切换 Bot
 * - 发：任务结果回到发起的聊天；通知（含审批按钮）推送给团队里已连接的聊天
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { and, asc, desc, eq, like } from 'drizzle-orm';
import { db, schema } from '../../db/index.js';
import { startRun } from '../../queue/index.js';
import { decideApproval, type Decision } from '../approvals.js';
import { audit } from '../audit.js';
import { decrypt, encrypt } from '../crypto.js';
import { newId } from '../id.js';
import { mimeOf, type Attachment } from '../media.js';
import { defaultAgentCwd, uploadsDir } from '../paths.js';
import { redis } from '../redis.js';
import { getSetting, setSetting } from '../settings.js';
import { splitMessage, tg, tgDownload, tgUpload } from './api.js';
import { cancelKey } from '../../queue/index.js';

export interface TgConfig { tokenEnc: string; botUsername: string; defaultBotId: string | null; notify: boolean; lastError?: string | null }
export const TG_KEY = (teamId: string) => `telegram:${teamId}`;
export const TG_STATE = (teamId: string) => `telegram_state:${teamId}`;
const LINK_CODE = (code: string) => `tglink:${code}`;
const APPROVAL_MSGS = (approvalId: string) => `tgap:${approvalId}`;

export async function getTgConfig(teamId: string) {
  const cfg = await getSetting<TgConfig>(TG_KEY(teamId));
  return cfg ? { ...cfg, token: decrypt(cfg.tokenEnc) } : null;
}

export async function saveTgConfig(teamId: string, cfg: Omit<TgConfig, 'tokenEnc'> & { token: string }) {
  const { token, ...rest } = cfg;
  await setSetting(TG_KEY(teamId), { ...rest, tokenEnc: encrypt(token) });
}

/** 生成一次性连接码（10 分钟有效） */
export async function createLinkCode(teamId: string, userId: string) {
  const code = randomBytes(9).toString('base64url');
  await redis.set(LINK_CODE(code), JSON.stringify({ teamId, userId }), 'EX', 600);
  return code;
}

// ---------------- 收消息 ----------------

const HELP = [
  '可以直接发文字、图片或文件给我，我会交给当前的 Bot 处理，完成后把结果发回这里。',
  '',
  '/bots 切换 Bot',
  '/new 开始新对话',
  '/stop 停止当前任务',
  '/help 帮助',
].join('\n');

async function send(token: string, chatId: string, text: string, extra: Record<string, unknown> = {}) {
  const parts = splitMessage(text);
  let last: any;
  for (let i = 0; i < parts.length; i++) {
    last = await tg(token, 'sendMessage', { chat_id: chatId, text: parts[i], disable_web_page_preview: true, ...(i === parts.length - 1 ? extra : {}) });
  }
  return last;
}

async function primaryBot(teamId: string, preferred?: string | null) {
  if (preferred) {
    const [b] = await db.select().from(schema.bots).where(and(eq(schema.bots.id, preferred), eq(schema.bots.teamId, teamId)));
    if (b) return b;
  }
  const [b] = await db.select().from(schema.bots).where(eq(schema.bots.teamId, teamId)).orderBy(desc(schema.bots.isPrimary), asc(schema.bots.createdAt)).limit(1);
  return b ?? null;
}

async function linkOf(teamId: string, chatId: string) {
  const [l] = await db.select().from(schema.telegramLinks).where(and(eq(schema.telegramLinks.teamId, teamId), eq(schema.telegramLinks.chatId, chatId)));
  if (!l) return null;
  // 账号被移出团队后，绑定自动失效
  const [m] = await db.select().from(schema.memberships).where(and(eq(schema.memberships.teamId, teamId), eq(schema.memberships.userId, l.userId)));
  if (!m) {
    await db.delete(schema.telegramLinks).where(eq(schema.telegramLinks.id, l.id));
    return null;
  }
  const [u] = await db.select({ email: schema.users.email }).from(schema.users).where(eq(schema.users.id, l.userId));
  return { ...l, email: u?.email ?? '' };
}

async function saveTelegramFile(teamId: string, token: string, fileId: string, name: string, type: string): Promise<Attachment> {
  const { data, path: p } = await tgDownload(token, fileId);
  const id = newId('up');
  const fileName = (name || path.basename(p) || 'file').replace(/[\\/\0]/g, '_').slice(0, 200);
  await mkdir(path.join(uploadsDir, id), { recursive: true });
  await writeFile(path.join(uploadsDir, id, fileName), data);
  const item = { id, name: fileName, mediaType: type || mimeOf(fileName), size: data.length };
  await db.insert(schema.uploads).values({ ...item, teamId });
  return item;
}

export async function handleUpdate(teamId: string, token: string, update: any) {
  if (update.callback_query) return handleCallback(teamId, token, update.callback_query);
  const msg = update.message;
  if (!msg?.chat) return;
  const chatId = String(msg.chat.id);
  const text: string = (msg.text ?? msg.caption ?? '').trim();

  // /start <连接码>：把这个聊天绑定到 OpenBot 账号
  if (text.startsWith('/start')) {
    const code = text.split(/\s+/)[1];
    const raw = code ? await redis.getdel(LINK_CODE(code)) : null;
    const info = raw ? (JSON.parse(raw) as { teamId: string; userId: string }) : null;
    if (!info || info.teamId !== teamId) {
      return send(token, chatId, '连接码无效或已过期。请在 OpenBot 网页的「团队设置 → Telegram」里重新点「连接我的 Telegram」。');
    }
    const cfg = await getTgConfig(teamId);
    const bot = await primaryBot(teamId, cfg?.defaultBotId);
    await db
      .insert(schema.telegramLinks)
      .values({ id: newId('tgl'), teamId, userId: info.userId, chatId, username: msg.from?.username ?? null, activeBotId: bot?.id ?? null })
      .onConflictDoUpdate({ target: [schema.telegramLinks.teamId, schema.telegramLinks.chatId], set: { userId: info.userId, username: msg.from?.username ?? null } });
    const [team] = await db.select().from(schema.teams).where(eq(schema.teams.id, teamId));
    await audit({ teamId, actor: { type: 'user', id: info.userId, name: msg.from?.username ? `@${msg.from.username}` : 'Telegram' }, action: 'telegram.link', summary: '连接 Telegram' });
    return send(token, chatId, `✅ 已连接 OpenBot 团队「${team?.name}」。\n现在和你对话的是「${bot?.name ?? '（还没有 Bot）'}」。\n\n${HELP}`);
  }

  const link = await linkOf(teamId, chatId);
  if (!link) return send(token, chatId, '这个聊天还没有连接 OpenBot。请在 OpenBot 网页的「团队设置 → Telegram」里点「连接我的 Telegram」，按提示操作。');

  if (text === '/help') return send(token, chatId, HELP);
  if (text === '/bots') {
    const bots = await db.select().from(schema.bots).where(eq(schema.bots.teamId, teamId)).orderBy(desc(schema.bots.isPrimary), asc(schema.bots.createdAt));
    return send(token, chatId, '选择要对话的 Bot：', {
      reply_markup: { inline_keyboard: bots.slice(0, 20).map((b) => [{ text: `${b.id === link.activeBotId ? '✅ ' : ''}${b.name}`, callback_data: `sw:${b.id}` }]) },
    });
  }
  if (text === '/new') {
    await db.update(schema.telegramLinks).set({ activeConversationId: null }).where(eq(schema.telegramLinks.id, link.id));
    return send(token, chatId, '🆕 已开始新对话。');
  }
  if (text === '/stop') {
    if (!link.activeConversationId) return send(token, chatId, '当前没有进行中的任务。');
    const runs = await db.select().from(schema.runs).where(eq(schema.runs.conversationId, link.activeConversationId));
    const active = runs.filter((r) => ['queued', 'running', 'waiting_approval'].includes(r.status));
    for (const r of active) await redis.set(cancelKey(r.id), '1', 'EX', 3600);
    return send(token, chatId, active.length ? '⏹ 正在停止…' : '当前没有进行中的任务。');
  }

  // 附件：图片取最大尺寸；文件保留原名
  const attachments: Attachment[] = [];
  try {
    if (msg.photo?.length) attachments.push(await saveTelegramFile(teamId, token, msg.photo.at(-1).file_id, `photo-${msg.message_id}.jpg`, 'image/jpeg'));
    if (msg.document) attachments.push(await saveTelegramFile(teamId, token, msg.document.file_id, msg.document.file_name, msg.document.mime_type));
  } catch (e: any) {
    return send(token, chatId, `⚠️ 附件下载失败：${e.message}`);
  }
  if (!text && !attachments.length) return send(token, chatId, '暂时只支持文字、图片和文件。');

  const bot = await primaryBot(teamId, link.activeBotId);
  if (!bot) return send(token, chatId, '团队里还没有 Bot，请先在网页上创建一个。');
  let conversationId = link.activeConversationId;
  if (conversationId) {
    const [c] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, conversationId));
    if (!c || c.botId !== bot.id) conversationId = null;
  }
  try {
    const r = await startRun({ botId: bot.id, conversationId, text, trigger: 'user', attachments, title: text ? `✈️ ${text.slice(0, 26)}` : '✈️ Telegram 附件' });
    if (r.conversationId !== link.activeConversationId) {
      await db.update(schema.telegramLinks).set({ activeConversationId: r.conversationId, activeBotId: bot.id }).where(eq(schema.telegramLinks.id, link.id));
    }
    await db.insert(schema.telegramConversations).values({ conversationId: r.conversationId, teamId, chatId }).onConflictDoNothing();
    await tg(token, 'sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
  } catch (e: any) {
    if (e?.statusCode === 409) return send(token, chatId, '⏳ 上一个任务还在进行中。可以等它完成，或发送 /stop 停止，或 /new 开始新对话。');
    return send(token, chatId, `⚠️ ${e?.message ?? e}`);
  }
}

async function handleCallback(teamId: string, token: string, cq: any) {
  const chatId = String(cq.message?.chat?.id ?? '');
  const answer = (text: string) => tg(token, 'answerCallbackQuery', { callback_query_id: cq.id, text }).catch(() => {});
  const link = chatId ? await linkOf(teamId, chatId) : null;
  if (!link) return answer('这个聊天还没有连接 OpenBot');
  const [kind, id, decision] = String(cq.data ?? '').split(':');

  if (kind === 'sw') {
    const [b] = await db.select().from(schema.bots).where(and(eq(schema.bots.id, id), eq(schema.bots.teamId, teamId)));
    if (!b) return answer('Bot 不存在');
    await db.update(schema.telegramLinks).set({ activeBotId: b.id, activeConversationId: null }).where(eq(schema.telegramLinks.id, link.id));
    await answer(`已切换到 ${b.name}`);
    return send(token, chatId, `🔄 现在和你对话的是「${b.name}」（新对话）。`);
  }

  if (kind === 'ap' && ['approve', 'deny', 'always'].includes(decision)) {
    const [row] = await db
      .select({ a: schema.approvals })
      .from(schema.approvals)
      .innerJoin(schema.bots, eq(schema.bots.id, schema.approvals.botId))
      .where(and(eq(schema.approvals.id, id), eq(schema.bots.teamId, teamId)));
    if (!row) return answer('审批不存在');
    if (row.a.status !== 'pending') return answer('这个审批已经处理过了');
    await decideApproval(row.a, decision as Decision, { type: 'user', id: link.userId, name: `${link.email}（Telegram）` }, teamId);
    return answer(decision === 'deny' ? '已拒绝' : '已允许');
  }
  return answer('未知操作');
}

// ---------------- 发消息 ----------------

const ICON = { done: '✅', failed: '⚠️', approval: '🛡️', takeover: '🖐️' } as const;

/** 通知推送到团队里已连接的聊天；审批类附带按钮。发起任务的那个聊天会单独收到结果，这里跳过 */
export async function telegramNotify(
  teamId: string,
  n: { kind: keyof typeof ICON; title: string; body: string; botName: string; conversationId: string | null; approvalId?: string },
) {
  const cfg = await getTgConfig(teamId).catch(() => null);
  if (!cfg) return;
  const links = await db.select().from(schema.telegramLinks).where(and(eq(schema.telegramLinks.teamId, teamId), eq(schema.telegramLinks.notify, true)));
  if (!links.length) return;
  let owner: string | null = null;
  if (n.conversationId) {
    const [tc] = await db.select().from(schema.telegramConversations).where(eq(schema.telegramConversations.conversationId, n.conversationId));
    owner = tc?.chatId ?? null;
  }
  for (const l of links) {
    if (!cfg.notify && l.chatId !== owner) continue;
    const isApproval = n.kind === 'approval' || n.kind === 'takeover';
    if (!isApproval && l.chatId === owner) continue;
    const text = `${ICON[n.kind]} ${n.botName}：${n.title}${n.body ? `\n\n${n.body.slice(0, 1500)}` : ''}`;
    const keyboard =
      n.kind === 'approval' && n.approvalId
        ? { inline_keyboard: [[{ text: '允许', callback_data: `ap:${n.approvalId}:approve` }, { text: '始终允许', callback_data: `ap:${n.approvalId}:always` }, { text: '拒绝', callback_data: `ap:${n.approvalId}:deny` }]] }
        : undefined;
    try {
      const m = await send(cfg.token, l.chatId, n.kind === 'takeover' ? `${text}\n\n请在 OpenBot 网页上打开云电脑画面完成操作。` : text, keyboard ? { reply_markup: keyboard } : {});
      if (n.approvalId && m?.message_id) {
        await redis.rpush(APPROVAL_MSGS(n.approvalId), JSON.stringify({ chatId: l.chatId, messageId: m.message_id, text }));
        await redis.expire(APPROVAL_MSGS(n.approvalId), 3600);
      }
    } catch (e: any) {
      console.error('[telegram] notify failed', e?.message ?? e);
    }
  }
}

/** 审批处理完：把 Telegram 里的按钮换成结果 */
export async function telegramApprovalResolved(teamId: string, approvalId: string, status: string) {
  const items = await redis.lrange(APPROVAL_MSGS(approvalId), 0, -1);
  if (!items.length) return;
  const cfg = await getTgConfig(teamId).catch(() => null);
  if (!cfg) return;
  const label = status === 'approved' ? '✅ 已允许' : status === 'denied' ? '❌ 已拒绝' : '⌛ 已超时';
  for (const raw of items) {
    const { chatId, messageId, text } = JSON.parse(raw);
    await tg(cfg.token, 'editMessageText', { chat_id: chatId, message_id: messageId, text: `${text}\n\n${label}` }).catch(() => {});
  }
  await redis.del(APPROVAL_MSGS(approvalId));
}

/** 读取 Bot 产出的文件（云电脑或本机 Agent 工作目录），用于发图片 */
async function readBotFile(bot: typeof schema.bots.$inferSelect, p: string): Promise<Buffer | null> {
  try {
    if (bot.engine === 'model') {
      const norm = path.posix.normalize(p.startsWith('/') ? p : `/workspace/${p}`);
      if (!norm.startsWith('/workspace/')) return null;
      const { getSandbox } = await import('../../sandbox/index.js');
      const res = await (await getSandbox(bot.teamId)).raw(norm);
      return res.ok ? Buffer.from(await res.arrayBuffer()) : null;
    }
    const root = await realpath(bot.agentConfig?.cwd || defaultAgentCwd(bot.id));
    const abs = await realpath(path.resolve(root, p));
    return abs.startsWith(root + path.sep) ? await readFile(abs) : null;
  } catch {
    return null;
  }
}

const IMG = /(?:`([^`\n]+?\.(?:png|jpe?g|gif|webp))`)|(\/[^\s`'"()<>（）【】，。；、]+?\.(?:png|jpe?g|gif|webp))(?=[\s`'"()<>（）【】，。；、:：]|$)|!?\[[^\]]*\]\(([^)\s]+\.(?:png|jpe?g|gif|webp))\)/gi;

/** 从 Telegram 发起的对话：任务结束后把结果（和图片）发回去 */
export async function telegramRunEnded(conversationId: string, bot: typeof schema.bots.$inferSelect, status: string, reply: string, error?: string) {
  const [tc] = await db.select().from(schema.telegramConversations).where(eq(schema.telegramConversations.conversationId, conversationId));
  if (!tc) return;
  const cfg = await getTgConfig(tc.teamId).catch(() => null);
  if (!cfg) return;
  try {
    if (status === 'cancelled') return void (await send(cfg.token, tc.chatId, '⏹ 已停止。'));
    if (status !== 'succeeded') return void (await send(cfg.token, tc.chatId, `⚠️ 任务失败：${error ?? '未知错误'}`));
    await send(cfg.token, tc.chatId, reply || '（完成，没有文字结果）');
    const images = [...new Set([...reply.matchAll(IMG)].map((m) => m[1] ?? m[2] ?? m[3]).filter((x) => x && !/^https?:/i.test(x)))].slice(0, 5);
    for (const p of images) {
      const data = await readBotFile(bot, p);
      if (data) await tgUpload(cfg.token, 'sendPhoto', tc.chatId, 'photo', { name: path.basename(p), data, type: mimeOf(p) }, path.basename(p)).catch(() => {});
    }
  } catch (e: any) {
    console.error('[telegram] send result failed', e?.message ?? e);
  }
}

export const listTelegramTeams = async () =>
  (await db.select({ key: schema.settings.key }).from(schema.settings).where(like(schema.settings.key, 'telegram:%'))).map((r) => r.key.slice('telegram:'.length));
