import net from 'node:net';
import type { FastifyInstance } from 'fastify';
import { config } from '../config.js';
import { getVncTarget } from '../sandbox/index.js';

const WS_PATH = '/api/sandbox/vnc/ws';

/** 云电脑的远程画面：返回连接信息，并把浏览器的 WebSocket 转发到容器里的 websockify */
export async function sandboxRoutes(app: FastifyInstance) {
  app.get('/api/sandbox/vnc', async (_req, reply) => {
    const t = await getVncTarget('default');
    if (!t) return reply.code(404).send({ error: '远程画面只在 Docker 云电脑模式下可用' });
    return { wsPath: WS_PATH, password: t.password };
  });

  // WebSocket 升级请求不走 Fastify 路由，在 HTTP server 上直接处理（TCP 透传）
  app.server.on('upgrade', async (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname !== WS_PATH) return;
    const fail = (code: number, msg: string) => {
      socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    if (config.adminToken && url.searchParams.get('token') !== config.adminToken) return fail(401, 'Unauthorized');
    const origin = req.headers.origin;
    if (origin && origin !== config.webOrigin) return fail(403, 'Forbidden');
    const t = await getVncTarget('default').catch(() => null);
    if (!t) return fail(503, 'Sandbox Unavailable');

    const upstream = net.connect(t.port, t.host, () => {
      // 原样转发升级请求（路径改成 websockify 的根路径）
      const headers = Object.entries(req.headers)
        .filter(([k]) => k !== 'host')
        .flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => `${k}: ${x}`) : [`${k}: ${v}`]));
      upstream.write([`GET / HTTP/1.1`, `host: ${t.host}:${t.port}`, ...headers, '', ''].join('\r\n'));
      if (head?.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    const close = () => {
      upstream.destroy();
      socket.destroy();
    };
    upstream.on('error', close);
    socket.on('error', close);
    socket.on('close', close);
  });
}
