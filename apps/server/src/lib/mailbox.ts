import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { ImapFlow } from 'imapflow';
import { simpleParser, type ParsedMail } from 'mailparser';
import { db, schema } from '../db/index.js';
import { startRun } from '../queue/index.js';
import { decrypt, encrypt } from './crypto.js';
import { newId } from './id.js';
import type { Attachment } from './media.js';
import { uploadsDir } from './paths.js';
import { getSetting, setSetting } from './settings.js';

export interface MailboxConfig { host: string; port: number; secure: boolean; user: string; passwordEnc: string; folder: string }
export interface MailboxState { uidValidity?: string; lastUid?: number; lastCheckedAt?: string; lastError?: string | null; processed?: number }

export const MAILBOX_KEY = 'mailbox';
export const MAILBOX_STATE_KEY = 'mailbox_state';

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
async function saveAttachments(mail: ParsedMail): Promise<Attachment[]> {
  const out: Attachment[] = [];
  for (const a of (mail.attachments ?? []).slice(0, 10)) {
    if (a.size > 50 * 1024 * 1024) continue;
    const id = newId('up');
    const name = (a.filename || 'attachment').replace(/[\\/\0]/g, '_').slice(0, 200);
    await mkdir(path.join(uploadsDir, id), { recursive: true });
    await writeFile(path.join(uploadsDir, id, name), a.content);
    out.push({ id, name, mediaType: a.contentType || 'application/octet-stream', size: a.size });
  }
  return out;
}

/** 检查新邮件，匹配“邮件触发”的定时任务并启动 */
export async function pollMailbox(): Promise<{ checked: number; triggered: number } | null> {
  const cfg = await getSetting<MailboxConfig>(MAILBOX_KEY);
  if (!cfg) return null;
  const state = (await getSetting<MailboxState>(MAILBOX_STATE_KEY)) ?? {};
  const routines = await db
    .select()
    .from(schema.routines)
    .where(and(eq(schema.routines.triggerType, 'email'), eq(schema.routines.enabled, true)));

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
        await setSetting(MAILBOX_STATE_KEY, { ...state, uidValidity: validity, lastUid: mb.uidNext - 1, lastCheckedAt: new Date().toISOString(), lastError: null });
        return { checked: 0, triggered: 0 };
      }
      let lastUid = state.lastUid;
      if (mb.uidNext - 1 > lastUid && routines.length) {
        for await (const msg of c.fetch(`${lastUid + 1}:*`, { uid: true, source: true }, { uid: true })) {
          if (msg.uid <= lastUid || !msg.source) continue;
          checked++;
          const mail = await simpleParser(msg.source);
          const from = mail.from?.text ?? '';
          const subject = mail.subject ?? '（无主题）';
          const matched = routines.filter((r) => includes(from, r.emailFilter?.from) && includes(subject, r.emailFilter?.subject));
          if (matched.length) {
            const body = (mail.text || (typeof mail.html === 'string' ? mail.html.replace(/<[^>]+>/g, ' ') : '') || '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 8000);
            const attachments = await saveAttachments(mail);
            for (const r of matched) {
              await startRun({
                botId: r.botId,
                text: `【定时任务：${r.name}】（收到邮件）\n${r.prompt}\n\n---\n发件人：${from}\n主题：${subject}\n时间：${mail.date?.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) ?? ''}\n\n${body}`,
                trigger: 'routine',
                routineId: r.id,
                title: `📧 ${subject.slice(0, 26)}`,
                attachments,
              });
              await db.update(schema.routines).set({ lastRunAt: new Date() }).where(eq(schema.routines.id, r.id));
              triggered++;
            }
          }
          lastUid = msg.uid;
        }
      } else {
        lastUid = Math.max(lastUid, mb.uidNext - 1);
      }
      await setSetting(MAILBOX_STATE_KEY, {
        ...state,
        uidValidity: validity,
        lastUid,
        lastCheckedAt: new Date().toISOString(),
        lastError: null,
        processed: (state.processed ?? 0) + checked,
      });
    } finally {
      lock.release();
    }
  } catch (e: any) {
    await setSetting(MAILBOX_STATE_KEY, { ...state, lastCheckedAt: new Date().toISOString(), lastError: e?.message ?? String(e) });
    throw e;
  } finally {
    await c.logout().catch(() => {});
  }
  return { checked, triggered };
}
