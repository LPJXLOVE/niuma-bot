import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { newId } from '../lib/id.js';
import { pushToUser, removeSubscription, vapidKeys } from '../lib/push.js';
import { getSetting, setSetting } from '../lib/settings.js';
import { tenant } from '../lib/tenant.js';

interface MobilePushDevice {
  platform: 'ios' | 'android';
  token: string;
  environment: 'production' | 'sandbox';
  updatedAt: string;
}

const mobileDevicesKey = (userId: string) => `mobile-push-devices:${userId}`;

const subBody = z.object({ endpoint: z.string().url().max(2000), keys: z.object({ p256dh: z.string().min(10).max(200), auth: z.string().min(8).max(100) }) });
const mobileRegBody = z.object({
  platform: z.enum(['ios', 'android']),
  token: z.string().trim().min(16).max(512),
  environment: z.enum(['production', 'sandbox']).default('production'),
});

function userOf(req: any) {
  const { userId } = tenant(req);
  if (!userId) throw Object.assign(new Error('需要用账号登录'), { statusCode: 400 });
  return userId;
}

/** 系统推送：浏览器订阅 / 取消 / 测试 */
export async function pushRoutes(app: FastifyInstance) {
  app.get('/api/push/key', async () => ({ publicKey: (await vapidKeys()).publicKey }));

  app.post('/api/push/subscribe', async (req) => {
    const userId = userOf(req);
    const b = subBody.parse(req.body);
    const ua = String(req.headers['user-agent'] ?? '').slice(0, 300);
    // 同一个浏览器重新订阅（或换了账号登录）：覆盖原来的
    await db
      .insert(schema.pushSubscriptions)
      .values({ id: newId('push'), userId, endpoint: b.endpoint, p256dh: b.keys.p256dh, auth: b.keys.auth, userAgent: ua })
      .onConflictDoUpdate({ target: schema.pushSubscriptions.endpoint, set: { userId, p256dh: b.keys.p256dh, auth: b.keys.auth, userAgent: ua } });
    return { ok: true };
  });

  app.post('/api/push/unsubscribe', async (req) => {
    const { endpoint } = z.object({ endpoint: z.string() }).parse(req.body);
    await removeSubscription(userOf(req), endpoint);
    return { ok: true };
  });

  app.post('/api/push/test', async (req) => {
    const userId = userOf(req);
    const r = await pushToUser(userId, tenant(req).teamId, { title: 'Niuma Bot', body: '系统通知已开启：Bot 完成任务、需要你确认时会提醒你。', url: '/', tag: 'test' });
    return r;
  });

  app.get('/api/push/mobile/status', async (req) => {
    const userId = userOf(req);
    const list = (await getSetting<MobilePushDevice[]>(mobileDevicesKey(userId))) ?? [];
    return { count: list.length, platforms: [...new Set(list.map((d) => d.platform))] };
  });

  app.post('/api/push/mobile/register', async (req) => {
    const userId = userOf(req);
    const b = mobileRegBody.parse(req.body);
    const current = (await getSetting<MobilePushDevice[]>(mobileDevicesKey(userId))) ?? [];
    const next: MobilePushDevice[] = [
      ...current.filter((d) => d.token !== b.token),
      { platform: b.platform, token: b.token, environment: b.environment, updatedAt: new Date().toISOString() },
    ].slice(-20);
    await setSetting(mobileDevicesKey(userId), next);
    return { ok: true, count: next.length };
  });

  app.post('/api/push/mobile/unregister', async (req) => {
    const userId = userOf(req);
    const { token } = z.object({ token: z.string().trim().min(1).max(512) }).parse(req.body);
    const current = (await getSetting<MobilePushDevice[]>(mobileDevicesKey(userId))) ?? [];
    const next = current.filter((d) => d.token !== token);
    await setSetting(mobileDevicesKey(userId), next);
    return { ok: true, count: next.length };
  });
}
