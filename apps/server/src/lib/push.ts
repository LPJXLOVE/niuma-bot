/**
 * 系统推送（Web Push）：浏览器关掉后也能在手机 / 电脑上收到 Bot 的通知。
 * VAPID 密钥第一次用时自动生成，私钥加密存在设置里。
 */
import { and, eq, inArray } from 'drizzle-orm';
import webpush from 'web-push';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import { decrypt, encrypt } from './crypto.js';
import { getSetting, setSetting } from './settings.js';

const VAPID_KEY = 'vapid';
let cached: { publicKey: string; privateKey: string } | null = null;

export async function vapidKeys() {
  if (cached) return cached;
  const s = await getSetting<{ publicKey: string; privateKeyEnc: string }>(VAPID_KEY);
  if (s) return (cached = { publicKey: s.publicKey, privateKey: decrypt(s.privateKeyEnc) });
  const k = webpush.generateVAPIDKeys();
  await setSetting(VAPID_KEY, { publicKey: k.publicKey, privateKeyEnc: encrypt(k.privateKey) });
  return (cached = k);
}

export interface PushPayload { title: string; body: string; url: string; tag?: string; teamId: string }

/** 发一条推送到一个订阅；订阅失效（404/410）时删除 */
async function sendOne(sub: typeof schema.pushSubscriptions.$inferSelect, payload: PushPayload) {
  const keys = await vapidKeys();
  const subject = config.webUrl.startsWith('https:') ? config.webUrl : 'mailto:openbot@localhost';
  // 自己发请求（web-push 只负责加密和签名），这样测试里可以用 http 的推送服务
  const req = webpush.generateRequestDetails({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, JSON.stringify(payload), {
    vapidDetails: { subject, publicKey: keys.publicKey, privateKey: keys.privateKey },
    TTL: 24 * 3600,
    urgency: 'normal',
    topic: payload.tag?.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || undefined,
  });
  const res = await fetch(req.endpoint, { method: req.method, headers: req.headers as Record<string, string>, body: req.body as any, signal: AbortSignal.timeout(10_000) });
  if (res.status === 404 || res.status === 410) await db.delete(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.id, sub.id));
  else if (!res.ok) throw new Error(`push ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.status;
}

/** 推送给团队里所有开启了系统通知的成员 */
export async function pushToTeam(teamId: string, payload: Omit<PushPayload, 'teamId'>, from: { botId?: string; conversationId?: string | null } = {}) {
  let members = await db.select({ userId: schema.memberships.userId }).from(schema.memberships).where(eq(schema.memberships.teamId, teamId));
  // 设了免打扰的人不推送（收件箱里照样有）
  if (from.botId || from.conversationId) {
    const { isMuted } = await import('./sidebar-prefs.js');
    const muted = await Promise.all(members.map((m) => isMuted(m.userId, teamId, [from.botId, from.conversationId])));
    members = members.filter((_, i) => !muted[i]);
  }
  if (!members.length) return 0;
  const subs = await db.select().from(schema.pushSubscriptions).where(inArray(schema.pushSubscriptions.userId, members.map((m) => m.userId)));
  const results = await Promise.allSettled(subs.map((s) => sendOne(s, { ...payload, teamId })));
  for (const r of results) if (r.status === 'rejected') console.warn('[push]', r.reason?.message ?? r.reason);
  return results.filter((r) => r.status === 'fulfilled').length;
}

export async function pushToUser(userId: string, teamId: string, payload: Omit<PushPayload, 'teamId'>) {
  const subs = await db.select().from(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.userId, userId));
  const results = await Promise.allSettled(subs.map((s) => sendOne(s, { ...payload, teamId })));
  return { sent: results.filter((r) => r.status === 'fulfilled').length, failed: results.filter((r) => r.status === 'rejected').map((r: any) => String(r.reason?.message ?? r.reason)) };
}

export const removeSubscription = (userId: string, endpoint: string) =>
  db.delete(schema.pushSubscriptions).where(and(eq(schema.pushSubscriptions.userId, userId), eq(schema.pushSubscriptions.endpoint, endpoint)));
