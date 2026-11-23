import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { and, eq, like } from 'drizzle-orm';
import { ImapFlow } from 'imapflow';
import { simpleParser, type ParsedMail } from 'mailparser';
import { db, schema } from '../db/index.js';
import { fireRoutine } from './routines.js';
import { alertBot, alertRoutine } from './routine-alerts.js';
import { isRetryableTrigger } from './trigger-errors.js';
import { redis } from './redis.js';
import { aliasOf, botAlias, deliverToBot } from './bot-email.js';
import { decrypt, encrypt } from './crypto.js';
import { newId } from './id.js';
import type { Attachment } from './media.js';
import { uploadsDir } from './paths.js';
import { getSetting, setSetting } from './settings.js';

/** smtp*：发信用（不填按收信服务器推断：imap.x → smtp.x:465） */
export interface MailboxConfig { host: string; port: number; secure: boolean; user: string; passwordEnc: string; folder: string; address?: string; smtpHost?: string; smtpPort?: number; smtpSecure?: boolean }
export interface MailboxState { uidValidity?: string; lastUid?: number; lastCheckedAt?: string; lastError?: string | null; processed?: number; /** 这封邮件因为「每小时次数已满」没能触发，正在等次数恢复后重试；超过 MAIL_RETRY_MINUTES 就放弃 */ stuck?: { uid: number; since: string } }

/** 邮件触发因为每小时次数已满失败时，最多等这么久（次数每小时恢复）再放弃 */
export const MAIL_RETRY_MINUTES = 75

/** 每个团队一个邮箱 */
export const MAILBOX_KEY = (teamId: string) => `mailbox:${teamId}`;
export const MAILBOX_STATE_KEY = (teamId: string) => `mailbox_state:${teamId}`;

export const sealPassword = (pw: string) => encrypt(pw);

function client(cfg: MailboxConfig) {
  return new ImapFlow({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: { user: cfg.user, pass: decrypt(cfg.passwordEnc) },
    logger: false,
    socketTimeout: 60_000,
  });
}

/** 测试连接：返回文件夹里的邮件数 */
export async function testMailbox(cfg: MailboxConfig) {
  const c = client(cfg);
  await c.connect();
  try {
    const st = await c.status(cfg.folder, { messages: true, uidNext: true });
    if (!st) throw new Error(`找不到文件夹 ${cfg.folder}`);
    return { ok: true, messages: st.messages ?? 0 };
  } finally {
    await c.logout().catch(() => {});
  }
}

const includes = (hay: string, needle?: string) => !needle?.trim() || hay.toLowerCase().includes(needle.trim().toLowerCase());

/** 保存邮件附件到上传目录，作为任务附件 */
async function saveAttachments(mail: ParsedMail, teamId: string): Promise<Attachment[]> {
  const out: Attachment[] = [];
  for (const a of (mail.attachments ?? []).slice(0, 10)) {
    if (a.size > 50 * 1024 * 1024) continue;
    const id = newId('up');
    const name = (a.filename || 'attachment').replace(/[\\/\0]/g, '_').slice(0, 200);
    await mkdir(path.join(uploadsDir, id), { recursive: true });
    await writeFile(path.join(uploadsDir, id, name), a.content);
    const item = { id, name, mediaType: a.contentType || 'application/octet-stream', size: a.size };
    await db.insert(schema.uploads).values({ ...item, teamId });
    out.push(item);
  }
  return out;
}

/** 检查所有团队的邮箱 */
export async function pollAllMailboxes() {
  const rows = await db.select({ key: schema.settings.key }).from(schema.settings).where(like(schema.settings.key, 'mailbox:%'));
  for (const r of rows) {
    const teamId = r.key.slice('mailbox:'.length);
    await pollMailbox(teamId).catch((e) => console.error(`[mail] team ${teamId}:`, e?.message ?? e));
  }
}

/** 检查一个团队的新邮件，匹配该团队“邮件触发”的定时任务并启动 */
export async function pollMailbox(teamId: string): Promise<{ checked: number; triggered: number } | null> {
  const cfg = await getSetting<MailboxConfig>(MAILBOX_KEY(teamId));
  if (!cfg) return null;
  const state = (await getSetting<MailboxState>(MAILBOX_STATE_KEY(teamId))) ?? {};
  const routines = (
    await db
      .select({ r: schema.routines })
      .from(schema.routines)
      .innerJoin(schema.bots, eq(schema.bots.id, schema.routines.botId))
      .where(and(eq(schema.routines.triggerType, 'email'), eq(schema.routines.enabled, true), eq(schema.bots.teamId, teamId)))
  ).map((x) => x.r);

  const c = client(cfg);
  let checked = 0;
  let triggered = 0;
  try {
    await c.connect();
    const lock = await c.getMailboxLock(cfg.folder);
    try {
      const mb = c.mailbox as { uidValidity: bigint; uidNext: number };
      const validity = String(mb.uidValidity);
      // 首次配置或邮箱重建：从当前最新位置开始，不处理历史邮件
      if (state.uidValidity !== validity || state.lastUid === undefined) {
        await setSetting(MAILBOX_STATE_KEY(teamId), { ...state, uidValidity: validity, lastUid: mb.uidNext - 1, lastCheckedAt: new Date().toISOString(), lastError: null });
        return { checked: 0, triggered: 0 };
      }
      let lastUid = state.lastUid;
      // 有一封邮件因为次数已满卡住了：这一轮卡在它这里，后面的先不处理（次数恢复后按顺序补上）
      let stuck: MailboxState['stuck'];
      if (mb.uidNext - 1 > lastUid) {
        for await (const msg of c.fetch(`${lastUid + 1}:*`, { uid: true, source: true }, { uid: true })) {
          if (stuck) continue; // 不中途 break：ImapFlow 的 fetch 在遍历时不能插别的命令
          if (msg.uid <= lastUid || !msg.source) continue;
          checked++;
          const mail = await simpleParser(msg.source);
          const from = mail.from?.text ?? '';
          const subject = mail.subject ?? '（无主题）';
          const matched = routines.filter((r) => includes(from, r.emailFilter?.from) && includes(subject, r.emailFilter?.subject));
          const alias = aliasOf(mail);
          // 这封邮件有哪些投递因为「等一等还有希望」的错误没成功：等一等再试，不要把邮件丢掉
          const pending: { botId: string; id: string; title: string; why: string; routine?: (typeof routines)[number] }[] = [];
          const subjectShort = subject.slice(0, 30);
          if (alias) {
            // 重试时已经交给 Bot 的不再交一次
            const firedKey = `mail-fired:${teamId}:${validity}:${msg.uid}:alias:${alias}`;
            if (!(await redis.exists(firedKey))) {
              try {
                const res = await deliverToBot(teamId, alias, mail, await saveAttachments(mail, teamId));
                if (res) {
                  await redis.set(firedKey, '1', 'EX', 2 * 86400);
                  triggered++;
                }
              } catch (e: any) {
                const [bot] = await db.select({ id: schema.bots.id, name: schema.bots.name }).from(schema.bots).where(eq(schema.bots.teamId, teamId)).then((bs) => bs.filter((b) => botAlias(b.id) === alias));
                const title = 'Bot 专属邮箱：有邮件没能处理';
                if (!bot) console.warn(`[mail → bot ${alias}] skipped: ${e.message}`);
                else if (isRetryableTrigger(e)) pending.push({ botId: bot.id, id: `alias:${bot.id}`, title, why: e.message });
                else {
                  console.warn(`[mail → bot ${alias}] skipped: ${e.message}`);
                  await alertBot(bot.id, `alias:${bot.id}:mail-skip`, title, `${bot.name} 收到邮件「${subjectShort}」，但没能交给它处理：${e.message}`);
                }
              }
            }
          }
          if (matched.length) {
            const body = (mail.text || (typeof mail.html === 'string' ? mail.html.replace(/<[^>]+>/g, ' ') : '') || '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 8000);
            const attachments = await saveAttachments(mail, teamId);
            for (const r of matched) {
              // 重试时已经触发过的任务不再触发一次
              const firedKey = `mail-fired:${teamId}:${validity}:${msg.uid}:${r.id}`;
              if (await redis.exists(firedKey)) continue;
              try {
                await fireRoutine(r, {
                  source: 'email',
                  extra: `发件人：${from}\n主题：${subject}\n时间：${mail.date?.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) ?? ''}\n\n${body}`,
                  title: `📧 ${subject.slice(0, 26)}`,
                  attachments,
                });
              } catch (e: any) {
                if (isRetryableTrigger(e)) {
                  pending.push({ botId: r.botId, id: r.id, title: `定时任务「${r.name}」没有执行`, why: e.message, routine: r });
                } else {
                  // 等也没用的错误（Bot 被删了、任务被改坏了、团队每月额度用完……）：跳过这个任务，但要让用户知道，且不能堵住后面的邮件
                  console.warn(`[mail routine ${r.name}] skipped: ${e.message}`);
                  await alertRoutine(r, 'mail-skip', `收到邮件「${subjectShort}」，但没能触发：${e.message}`);
                }
                continue;
              }
              await redis.set(firedKey, '1', 'EX', 2 * 86400);
              triggered++;
            }
          }
          if (pending.length) {
            const since = state.stuck?.uid === msg.uid ? state.stuck.since : new Date().toISOString();
            const waited = Date.now() - new Date(since).getTime();
            const keep = waited < MAIL_RETRY_MINUTES * 60_000;
            // 提醒用户：先说暂时没成功会自动重试；等够了就说已经放弃
            for (const p of pending) {
              const text = keep
                ? `收到邮件「${subjectShort}」，暂时没能处理（${p.why}），会自动重试（最多等 ${MAIL_RETRY_MINUTES} 分钟）。`
                : `收到邮件「${subjectShort}」，等了 ${MAIL_RETRY_MINUTES} 分钟仍没能处理（${p.why}），已跳过这封邮件。`;
              await alertBot(p.botId, `${p.id}:${keep ? 'mail-limit' : 'mail-drop'}`, p.title, text);
            }
            if (keep) {
              stuck = { uid: msg.uid, since };
              checked--; // 这封还没处理完，不算进「已处理」
              continue;
            }
            // 等够了还是不行：放弃这封（后面的邮件不能一直被它堵住）
          }
          lastUid = msg.uid;
        }
      } else {
        lastUid = Math.max(lastUid, mb.uidNext - 1);
      }
      await setSetting(MAILBOX_STATE_KEY(teamId), {
        ...state,
        uidValidity: validity,
        lastUid,
        lastCheckedAt: new Date().toISOString(),
        lastError: null,
        processed: (state.processed ?? 0) + checked,
        stuck,
      });
    } finally {
      lock.release();
    }
  } catch (e: any) {
    await setSetting(MAILBOX_STATE_KEY(teamId), { ...state, lastCheckedAt: new Date().toISOString(), lastError: e?.message ?? String(e) });
    throw e;
  } finally {
    await c.logout().catch(() => {});
  }
  return { checked, triggered };
}
