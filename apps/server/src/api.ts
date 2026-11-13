import cors from '@fastify/cors';
import Fastify from 'fastify';
import { ZodError } from 'zod';
import { config } from './config.js';
import { botRoutes } from './routes/bots.js';
import { chatRoutes } from './routes/chat.js';
import { internalRoutes } from './routes/internal.js';
import { mediaRoutes } from './routes/media.js';
import { notificationRoutes } from './routes/notifications.js';
import { sandboxRoutes } from './routes/sandbox.js';
import { providerRoutes } from './routes/providers.js';

const app = Fastify({ logger: { level: 'info', transport: undefined } });

await app.register(cors, { origin: [config.webOrigin], methods: ['GET', 'POST', 'PATCH', 'DELETE'] });

app.addHook('onRequest', async (req, reply) => {
  if (!config.adminToken || req.url === '/api/health' || req.url.startsWith('/api/internal/')) return;
  const header = req.headers.authorization;
  const query = (req.query as Record<string, string> | undefined)?.token;
  if (header !== `Bearer ${config.adminToken}` && query !== config.adminToken) {
    return reply.code(401).send({ error: 'unauthorized' });
  }
});

app.setErrorHandler((err: any, _req, reply) => {
  if (err instanceof ZodError) return reply.code(400).send({ error: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
  const code = err.statusCode ?? 500;
  if (code >= 500) app.log.error(err);
  reply.code(code).send({ error: err.message });
});

app.get('/api/health', async () => ({ ok: true }));
await app.register(providerRoutes);
await app.register(botRoutes);
await app.register(chatRoutes);
await app.register(internalRoutes);
await app.register(mediaRoutes);
await app.register(notificationRoutes);
await app.register(sandboxRoutes);

await app.listen({ port: config.apiPort, host: config.apiHost });
