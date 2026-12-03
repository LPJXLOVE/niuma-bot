/**
 * iMessage：用手机给 Bot 发短信（iMessage），Bot 回复到手机。只在 macOS 上可用。
 *
 * - 收：定期读本机「信息」的数据库 ~/Library/Messages/chat.db（需要给运行 Niuma Bot 的程序开「完全磁盘访问权限」）
 * - 发：用 AppleScript 让「信息」发出去（第一次会请求控制「信息」的权限）
 * - 先绑定：从手机发「link 绑定码」证明号码是你的；没绑定的号码发来的消息直接忽略，不回复陌生人
 * - 审批：发一条文字，回复「允许」或「拒绝」
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { decideApproval } from './approvals.js';
import { audit } from './audit.js';
import { redis } from './redis.js';
import { getSetting, setSetting } from './settings.js';
import { normHandle, textFromAttributed } from './imessage-text.js';
export { normHandle, textFromAttributed } from './imessage-text.js';

const TEST = process.env.NODE_ENV === 'test';
const CHAT_DB = () => (TEST && process.env.OPENBOT_TEST_CHATDB) || path.join(os.homedir(), 'Library', 'Messages', 'chat.db');

export interface ImessageConfig { enabled: boolean; defaultBotId: string | null; links: { handle: string; userId: string }[] }
export const IMSG_KEY = (teamId: string) => `imessage:${teamId}`;
const LINK_CODE = (code: string) => `imsg:link:${code}`;
const LAST = 'imsg:last';
const CHAT = (teamId: string, handle: string) => `imsg:chat:${teamId}:${handle}`;
const ORIGIN = (conversationId: string) => `imsg:conv:${conversationId}`;


// ---------------- 环境检查 ----------------

export function imessageStatus() {
  if (process.platform !== 'darwin' && !TEST) return { supported: false, readable: false, reason: '只能在 macOS 上使用' };
  try {
    const d = new DatabaseSync(CHAT_DB(), { readOnly: true });
    d.prepare('SELECT ROWID FROM message LIMIT 1').all();
    d.close();
    return { supported: true, readable: true, reason: null };
  } catch {
    return {
      supported: true,
      readable: false,
      reason: existsSync(CHAT_DB()) ? '读不到「信息」的数据库：请在 系统设置 → 隐私与安全性 → 完全磁盘访问权限 里加入运行 Niuma Bot 的程序（终端或 node），然后重启 Niuma Bot' : '这台 Mac 上还没有用过「信息」：请先打开「信息」并登录 iMessage',
    };
  }
}

// ---------------- 发 ----------------

const SEND_SCRIPT = `on run argv
  set h to item 1 of argv
  set t to item 2 of argv
  tell application "Messages"
    set s to 1st account whose service type = iMessage
    try
      send t to participant h of s
    on error
      send t to buddy h of s
    end try
  end tell
end run`;

export function sendImessage(handle: string, text: string): Promise<void> {
  // 测试：写到文件里，不真的发
  if (TEST && process.env.OPENBOT_TEST_IMESSAGE_OUT) {
    appendFileSync(process.env.OPENBOT_TEST_IMESSAGE_OUT, JSON.stringify({ handle, text }) + '\n');
    return Promise.resolve();
  }
  return new Promise((resolve, reject) =>
    execFile('osascript', ['-e', SEND_SCRIPT, handle, text.slice(0, 8000)], { timeout: 30_000 }, (err, _o, stderr) => (err ? reject(new Error(`iMessage 发送失败：${stderr || err.message}`)) : resolve())),
  );
}

// ---------------- 收 ----------------

interface Incoming { rowid: number; handle: string; text: string }

/** 读上次之后的新消息（只要别人发来的单聊消息） */
function readNew(after: number): { rows: Incoming[]; last: number } {
  const d = new DatabaseSync(CHAT_DB(), { readOnly: true });
  try {
    const stmt = d.prepare(`SELECT m.ROWID AS rowid, m.text AS text, m.attributedBody AS body, m.is_from_me AS mine, h.id AS handle, m.cache_roomnames AS room
      FROM message m LEFT JOIN handle h ON m.handle_id = h.ROWID WHERE m.ROWID > ? ORDER BY m.ROWID LIMIT 200`);
    const all = stmt.all(after) as any[];
    const last = all.length ? Number(all.at(-1).rowid) : after;
    const rows = all
      .filter((r) => !r.mine && r.handle && !r.room)
      .map((r) => ({ rowid: Number(r.rowid), handle: normHandle(String(r.handle)), text: String(r.text ?? '') || textFromAttributed(r.body) }))
      .filter((r) => r.text.trim());
    return { rows, last };
  } finally {
    d.close();
  }
}

function maxRowid() {
  const d = new DatabaseSync(CHAT_DB(), { readOnly: true });
  try {
    return Number((d.prepare('SELECT MAX(ROWID) AS m FROM message').get() as any)?.m ?? 0);
  } finally {
    d.close();
  }
}

export const getImessageConfig = async (teamId: string) => getSetting<ImessageConfig>(IMSG_KEY(teamId));
const teamsWithImessage = async () =>
  (await db.select({ key: schema.settings.key }).from(schema.settings)).map((r) => r.key).filter((k) => k.startsWith('imessage:')).map((k) => k.slice('imessage:'.length));

export async function createImessageLinkCode(teamId: string, userId: string) {
  const code = randomBytes(3).toString('hex').toUpperCase();
  await redis.set(LINK_CODE(code), JSON.stringify({ teamId, userId }), 'EX', 600);
  return code;
}

const HELP = '直接发消息给我，我会交给 Bot 处理并把结果发回来。\n「新对话」开始新对话　「停止」停止当前任务\n有需要确认的操作时，回复「允许」或「拒绝」。';

/** 检查新消息（worker 每几秒一次） */
export async function pollImessage() {
  if (!imessageStatus().readable) return;
  const lastRaw = await redis.get(LAST);
  // 第一次能读到数据库时就记下当前位置（不处理以前的消息）。
  // 不能等到有团队开启之后再记：开启后马上发来的绑定消息会被当成“以前的”跳过
  if (lastRaw === null) {
    await redis.set(LAST, String(maxRowid()));
    return;
  }
  const teams = await teamsWithImessage();
  if (!teams.length) {
    await redis.set(LAST, String(maxRowid()));
    return;
  }
  const { rows, last } = readNew(Number(lastRaw));
  await redis.set(LAST, String(last));
  for (const m of rows) {
    await handleIncoming(teams, m).catch((e) => console.error('[imessage]', e?.message ?? e));
  }
}

async function handleIncoming(teams: string[], m: Incoming) {
  const text = m.text.trim();
  const bind = /^(?:link|绑定)\s+([A-Za-z0-9]{6})$/i.exec(text);
  if (bind) {
    const raw = await redis.getdel(LINK_CODE(bind[1].toUpperCase()));
    if (!raw) return; // 不认识的码：不回复（可能是陌生人乱发）
    const { teamId, userId } = JSON.parse(raw);
    const cfg = (await getImessageConfig(teamId)) ?? { enabled: true, defaultBotId: null, links: [] };
    cfg.links = [...cfg.links.filter((l) => l.handle !== m.handle), { handle: m.handle, userId }];
    await setSetting(IMSG_KEY(teamId), cfg);
    await audit({ teamId, actor: { type: 'user', id: userId, name: 'iMessage' }, action: 'imessage.link', summary: `绑定 iMessage ${m.handle}` });
    return sendImessage(m.handle, `✅ 已绑定。\n${HELP}`);
  }
  // 找到绑定了这个号码的团队；没绑定的号码：忽略
  let found: { teamId: string; cfg: ImessageConfig; userId: string } | null = null;
  for (const teamId of teams) {
    const cfg = await getImessageConfig(teamId);
    const l = cfg?.enabled ? cfg.links.find((x) => x.handle === m.handle) : null;
    if (cfg && l) {
      found = { teamId, cfg, userId: l.userId };
      break;
    }
  }
  if (!found) return;
  const { teamId, cfg, userId } = found;
  // 成员被移出团队：绑定失效
  const [mem] = await db.select().from(schema.memberships).where(and(eq(schema.memberships.teamId, teamId), eq(schema.memberships.userId, userId)));
  if (!mem) return;
  const state = JSON.parse((await redis.get(CHAT(teamId, m.handle))) ?? '{}') as { conversationId?: string | null };

  // 审批：回复「允许 / 拒绝」处理这个号码对话里最早的待审批
  if (/^(允许|同意|批准|ok|yes|拒绝|不行|no)$/i.test(text) && state.conversationId) {
    const [a] = await db.select().from(schema.approvals).where(and(eq(schema.approvals.conversationId, state.conversationId), eq(schema.approvals.status, 'pending'))).orderBy(asc(schema.approvals.createdAt)).limit(1);
    if (a) {
      const yes = /^(允许|同意|批准|ok|yes)$/i.test(text);
      const [u] = await db.select({ email: schema.users.email }).from(schema.users).where(eq(schema.users.id, userId));
      try {
        await decideApproval(a, yes ? 'approve' : 'deny', { type: 'user', id: userId, name: `${u?.email ?? ''}（iMessage）` }, teamId);
      } catch (e: any) {
        if (e?.statusCode === 403) return sendImessage(m.handle, `⚠️ ${e.message}`);
        throw e;
      }
      return sendImessage(m.handle, yes ? '✅ 已允许' : '❌ 已拒绝');
    }
  }
  if (['帮助', 'help'].includes(text.toLowerCase())) return sendImessage(m.handle, HELP);
  if (['新对话', 'new'].includes(text.toLowerCase())) {
    await redis.set(CHAT(teamId, m.handle), JSON.stringify({ conversationId: null }));
    return sendImessage(m.handle, '🆕 已开始新对话。');
  }
  if (['停止', 'stop'].includes(text.toLowerCase())) {
    const runs = state.conversationId ? await db.select().from(schema.runs).where(and(eq(schema.runs.conversationId, state.conversationId), inArray(schema.runs.status, ['queued', 'running', 'waiting_approval']))) : [];
    const { cancelKey } = await import('../queue/index.js');
    for (const r of runs) await redis.set(cancelKey(r.id), '1', 'EX', 3600);
    return sendImessage(m.handle, runs.length ? '⏹ 正在停止…' : '当前没有进行中的任务。');
  }
  const bots = await db.select().from(schema.bots).where(eq(schema.bots.teamId, teamId)).orderBy(desc(schema.bots.isPrimary), asc(schema.bots.createdAt));
  const bot = bots.find((b) => b.id === cfg.defaultBotId) ?? bots[0];
  if (!bot) return sendImessage(m.handle, '团队里还没有 Bot。');
  let conversationId = state.conversationId ?? null;
  if (conversationId) {
    const [c] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, conversationId));
    if (!c || c.botId !== bot.id) conversationId = null;
  }
  const { startRun } = await import('../queue/index.js');
  try {
    const r = await startRun({ botId: bot.id, conversationId, text, trigger: 'user', authorUserId: userId, title: `📱 ${text.slice(0, 26)}` });
    await redis.set(CHAT(teamId, m.handle), JSON.stringify({ conversationId: r.conversationId }));
    await redis.set(ORIGIN(r.conversationId), JSON.stringify({ teamId, handle: m.handle }), 'EX', 30 * 86400);
  } catch (e: any) {
    await sendImessage(m.handle, e?.statusCode === 409 ? '⏳ 上一个任务还在进行中，可以等它完成，或回复「停止」「新对话」。' : `⚠️ ${e?.message ?? e}`);
  }
}

// ---------------- 通知和结果 ----------------

/** 从 iMessage 发起的对话：审批发到手机，回复「允许 / 拒绝」 */
export async function imessageNotify(n: { kind: string; title: string; body: string; botName: string; conversationId: string | null }) {
  if (!n.conversationId || (n.kind !== 'approval' && n.kind !== 'takeover' && n.kind !== 'stalled')) return;
  const origin = JSON.parse((await redis.get(ORIGIN(n.conversationId))) ?? 'null');
  if (!origin) return;
  const tail = n.kind === 'approval' ? '\n\n回复「允许」或「拒绝」' : n.kind === 'stalled' ? '' : '\n\n请在 Niuma Bot 网页上打开云电脑画面完成操作';
  await sendImessage(origin.handle, `${n.kind === 'stalled' ? '🔁' : '🛡️'} ${n.botName}：${n.title}\n${(n.body || '').slice(0, 800)}${tail}`).catch((e) => console.error('[imessage] notify', e?.message ?? e));
}

/** 任务结束：把结果发回手机（纯文字，去掉 Markdown 记号） */
export async function imessageRunEnded(conversationId: string, bot: typeof schema.bots.$inferSelect, status: string, reply: string, error?: string) {
  const origin = JSON.parse((await redis.get(ORIGIN(conversationId))) ?? 'null');
  if (!origin) return;
  const plain = reply.replace(/```[\s\S]*?```/g, (m) => m.replace(/```\w*\n?/g, '')).replace(/\*\*(.+?)\*\*/g, '$1').replace(/^#{1,6}\s+/gm, '').replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 $2');
  const text = status === 'cancelled' ? '⏹ 已停止。' : status !== 'succeeded' ? `⚠️ 任务失败：${error ?? '未知错误'}` : `${plain || '（完成，没有文字结果）'}\n— ${bot.name}`;
  await sendImessage(origin.handle, text).catch((e) => console.error('[imessage] result', e?.message ?? e));
}
