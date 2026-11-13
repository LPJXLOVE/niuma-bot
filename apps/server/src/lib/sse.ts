import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config.js';

/** 开始一个 SSE 响应（hijack 后需要自己补上 CORS 头，带 Cookie 时必须允许凭据） */
export function startSse(req: FastifyRequest, reply: FastifyReply) {
  reply.hijack();
  const res = reply.raw;
  const origin = req.headers.origin;
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    ...(origin && origin === config.webOrigin ? { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', vary: 'Origin' } : {}),
  });
  res.write(': connected\n\n');
  return res;
}
