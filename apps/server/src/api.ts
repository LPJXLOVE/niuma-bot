import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import Fastify from 'fastify';
import { ZodError } from 'zod';
import { config } from './config.js';

// 兜底：单个请求/任务里漏掉的异步错误只记录，不让整个进程退出
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
import { runMigrations } from './db/migrate.js';
import { SESSION_COOKIE, userFromSession } from './lib/auth.js';
import { authRoutes } from './routes/auth.js';
import { botRoutes } from './routes/bots.js';
import { skillRoutes } from './routes/skills.js';
import { factoryRoutes } from './routes/factories.js';
import { chatRoutes } from './routes/chat.js';
import { insightRoutes } from './routes/insights.js';
import { telegramRoutes } from './routes/telegram.js';
import { feishuRoutes } from './routes/feishu.js';
import { wecomRoutes } from './routes/wecom.js';
import { chromeImportRoutes } from './routes/chrome-import.js';
import { slackRoutes } from './routes/slack.js';
import { connectorRoutes } from './routes/connectors.js';
import { imessageRoutes } from './routes/imessage.js';
import { quickRoutes } from './routes/quick.js';
import { learningRoutes } from './routes/learning.js';
import { artifactRoutes } from './routes/artifacts.js';
import { groupBoardRoutes, groupRoutes } from './routes/groups.js';
import { internalRoutes } from './routes/internal.js';
import { hookRoutes } from './routes/hooks.js';
import { mediaRoutes } from './routes/media.js';
import { notificationRoutes } from './routes/notifications.js';
import { sandboxRoutes } from './routes/sandbox.js';
import { secretRoutes } from './routes/secrets.js';
import { settingsRoutes } from './routes/settings.js';
import { webSearchRoutes } from './routes/web-search.js';
import { providerRoutes } from './routes/providers.js';
import { pushRoutes } from './routes/push.js';
import { reviewRoutes } from './routes/reviews.js';
import { nodeRoutes } from './routes/nodes.js';
import { mobileRoutes } from './routes/mobile.js';
import { enterpriseRoutes } from './routes/enterprise.js';

if (config.runMigrations) await runMigrations();

// trustProxy：在 Caddy 后面时拿到真实 IP 和协议
const app = Fastify({ logger: { level: 'info' }, trustProxy: true, bodyLimit: 10 * 1024 * 1024 });

await app.register(cookie);
await app.register(cors, { origin: [config.webOrigin], methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], credentials: true });

const PUBLIC = ['/api/health', '/api/branding', '/api/auth/state', '/api/auth/setup', '/api/auth/login', '/api/auth/logout', '/api/nodes/pair/exchange'];

/** 鉴权：登录会话（Cookie）或 ADMIN_TOKEN（给脚本 / 自动化用） */
app.addHook('onRequest', async (req, reply) => {
  const path = req.url.split('?')[0];
  if (PUBLIC.includes(path) || path.startsWith('/api/internal/') || path.startsWith('/api/share/') || path.startsWith('/api/webhooks/') || path.startsWith('/api/hooks/') || path.startsWith('/api/feishu/events/') || path.startsWith('/api/wecom/callback/') || path === '/api/connectors/callback' || path === '/api/quick') return;
  const user = await userFromSession(req.cookies[SESSION_COOKIE]);
  if (user) {
    (req as any).user = user;
    (req as any).tenant = { teamId: user.teamId, teamRole: user.teamRole, userId: user.id };
    return;
  }
  // ADMIN_TOKEN：脚本调用，用 x-openbot-team 头指定团队（默认 default）
  if (config.adminToken) {
    const query = (req.query as Record<string, string> | undefined)?.token;
    if (req.headers.authorization === `Bearer ${config.adminToken}` || query === config.adminToken) {
      (req as any).tenant = { teamId: (req.headers['x-openbot-team'] as string) || 'default', teamRole: 'owner', userId: null };
      return;
    }
  }
  return reply.code(401).send({ error: '请先登录' });
});

app.setErrorHandler((err: any, _req, reply) => {
  if (err instanceof ZodError) return reply.code(400).send({ error: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
  const code = err.statusCode ?? 500;
  if (code >= 500) app.log.error(err);
  reply.code(code).send({ error: err.message });
});

function readAppVersion(): string {
  if (process.env.APP_VERSION) return process.env.APP_VERSION;
  const dir = dirname(fileURLToPath(import.meta.url));
  for (const rel of ['../package.json', '../../../package.json']) {
    try {
      const pkg = JSON.parse(readFileSync(resolve(dir, rel), 'utf8')) as { version?: string };
      if (pkg.version) return pkg.version;
    } catch { /* ignore */ }
  }
  return '0.0.0';
}
const APP_VERSION = readAppVersion();

app.get('/api/health', async () => ({ ok: true, version: APP_VERSION }));
await app.register(authRoutes);
await app.register(providerRoutes);
await app.register(botRoutes);
await app.register(skillRoutes);
await app.register(chatRoutes);
await app.register(factoryRoutes);
await app.register(internalRoutes);
await app.register(hookRoutes);
await app.register(mediaRoutes);
await app.register(notificationRoutes);
await app.register(sandboxRoutes);
await app.register(secretRoutes);
await app.register(settingsRoutes);
await app.register(webSearchRoutes);
await app.register(insightRoutes);
await app.register(telegramRoutes);
await app.register(feishuRoutes);
await app.register(wecomRoutes);
await app.register(chromeImportRoutes);
await app.register(slackRoutes);
await app.register(connectorRoutes);
await app.register(imessageRoutes);
await app.register(quickRoutes);
await app.register(learningRoutes);
await app.register(artifactRoutes);
await app.register(groupRoutes);
await app.register(pushRoutes);
await app.register(reviewRoutes);
await app.register(groupBoardRoutes);
await app.register(nodeRoutes);
await app.register(mobileRoutes);
await app.register(enterpriseRoutes);

await app.listen({ port: config.apiPort, host: config.apiHost });
