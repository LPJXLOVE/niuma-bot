/**
 * 模拟飞书开放平台（只实现 Niuma Bot 用到的接口），供测试使用。
 *   GET  /_test/sent   查看机器人发出的消息、回复、卡片更新、表情
 *   POST /_test/reset  清空
 * App Secret 为 secret-ok 时凭证有效。
 */
import http from 'node:http';

const PORT = Number(process.env.PORT || 11995);
let sent: any[] = [];
let nextId = 1;

async function body(req: http.IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks);
  if ((req.headers['content-type'] ?? '').includes('application/json')) return raw.length ? JSON.parse(raw.toString()) : {};
  return { size: raw.length };
}
const json = (res: http.ServerResponse, data: unknown, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
};
const parse = (c: string) => {
  try {
    return JSON.parse(c);
  } catch {
    return c;
  }
};

http
  .createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const p = url.pathname;
    if (p === '/_test/health') return json(res, { ok: true });
    if (p === '/_test/sent') return json(res, sent);
    if (p === '/_test/reset') {
      sent = [];
      return json(res, { ok: true });
    }
    const b: any = req.method === 'GET' ? {} : await body(req);
    if (p === '/open-apis/auth/v3/tenant_access_token/internal') {
      if (b.app_secret !== 'secret-ok') return json(res, { code: 10014, msg: 'app secret invalid' });
      return json(res, { code: 0, tenant_access_token: `t-${b.app_id}`, expire: 7200 });
    }
    if (!String(req.headers.authorization ?? '').startsWith('Bearer t-')) return json(res, { code: 99991663, msg: 'invalid token' }, 400);
    if (p === '/open-apis/bot/v3/info') return json(res, { code: 0, bot: { app_name: 'Niuma Bot 测试', open_id: 'ou_bot' } });
    if (p === '/open-apis/im/v1/messages' && req.method === 'POST') {
      const id = `om_${nextId++}`;
      sent.push({ kind: 'send', id, to: b.receive_id, idType: url.searchParams.get('receive_id_type'), msgType: b.msg_type, content: parse(b.content) });
      return json(res, { code: 0, data: { message_id: id } });
    }
    let m = p.match(/^\/open-apis\/im\/v1\/messages\/([^/]+)\/reply$/);
    if (m) {
      const id = `om_${nextId++}`;
      sent.push({ kind: 'reply', id, replyTo: m[1], msgType: b.msg_type, content: parse(b.content) });
      return json(res, { code: 0, data: { message_id: id } });
    }
    m = p.match(/^\/open-apis\/im\/v1\/messages\/([^/]+)\/reactions$/);
    if (m) {
      sent.push({ kind: 'react', messageId: m[1], emoji: b.reaction_type?.emoji_type });
      return json(res, { code: 0, data: {} });
    }
    m = p.match(/^\/open-apis\/im\/v1\/messages\/([^/]+)\/resources\/([^/]+)$/);
    if (m) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      return res.end(Buffer.from(`file:${m[2]}`));
    }
    m = p.match(/^\/open-apis\/im\/v1\/messages\/([^/]+)$/);
    if (m && req.method === 'PATCH') {
      sent.push({ kind: 'update', messageId: m[1], content: parse(b.content) });
      return json(res, { code: 0, data: {} });
    }
    if (p === '/open-apis/im/v1/images') return json(res, { code: 0, data: { image_key: `img_${nextId++}` } });
    json(res, { code: 404, msg: `mock: ${req.method} ${p}` }, 404);
  })
  .listen(PORT, '127.0.0.1');
