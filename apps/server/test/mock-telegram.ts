/**
 * 模拟 Telegram Bot API（只实现 Niuma Bot 用到的部分），供测试使用。
 * 测试用接口：
 *   POST /_test/updates { token, update }  模拟用户发来的消息 / 按钮点击
 *   GET  /_test/sent?token=&chat_id=      查看机器人发出的消息
 *   POST /_test/reset                     清空
 */
import http from 'node:http';

interface Sent { method: string; chat_id?: number | string; text?: string; reply_markup?: any; message_id: number; caption?: string; payload: any }

const PORT = Number(process.env.PORT || 11997);
const queues = new Map<string, any[]>();
const waiters = new Map<string, (() => void)[]>();
const sent = new Map<string, Sent[]>();
const files = new Map<string, { path: string; data: Buffer }>();
let nextUpdate = 1;
let nextMessage = 1000;

const queue = (t: string) => queues.get(t) ?? (queues.set(t, []), queues.get(t)!);
const outbox = (t: string) => sent.get(t) ?? (sent.set(t, []), sent.get(t)!);

async function body(req: http.IncomingMessage): Promise<any> {
  let raw = '';
  for await (const c of req) raw += c;
  const type = req.headers['content-type'] ?? '';
  if (type.includes('application/json')) return raw ? JSON.parse(raw) : {};
  if (type.includes('multipart/form-data')) {
    // 只解析文本字段（chat_id、caption），文件内容记录长度
    const out: Record<string, any> = {};
    for (const m of raw.matchAll(/name="([^"]+)"(?:; filename="([^"]+)")?\r\n(?:Content-Type: [^\r]+\r\n)?\r\n([\s\S]*?)\r\n--/g)) {
      out[m[1]] = m[2] ? { filename: m[2], size: m[3].length } : m[3];
    }
    return out;
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

const send = (res: http.ServerResponse, code: number, obj: unknown) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
};

http
  .createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/_test/health') return send(res, 200, { ok: true });
    if (url.pathname === '/_test/reset') {
      queues.clear();
      sent.clear();
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/_test/updates') {
      const b = await body(req);
      const update = { update_id: nextUpdate++, ...b.update };
      queue(b.token).push(update);
      (waiters.get(b.token) ?? []).splice(0).forEach((w) => w());
      return send(res, 200, { ok: true, update_id: update.update_id });
    }
    if (url.pathname === '/_test/files') {
      const b = await body(req);
      files.set(b.file_id, { path: b.path ?? `files/${b.file_id}`, data: Buffer.from(b.base64, 'base64') });
      return send(res, 200, { ok: true });
    }
    const fm = url.pathname.match(/^\/file\/bot[^/]+\/(.+)$/);
    if (fm) {
      const f = [...files.values()].find((x) => x.path === fm[1]);
      if (!f) return send(res, 404, { ok: false });
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      return res.end(f.data);
    }
    if (url.pathname === '/_test/sent') {
      const list = outbox(url.searchParams.get('token') ?? '').filter((m) => !url.searchParams.get('chat_id') || String(m.chat_id) === url.searchParams.get('chat_id'));
      return send(res, 200, list);
    }

    const m = url.pathname.match(/^\/bot([^/]+)\/(\w+)$/);
    if (!m) return send(res, 404, { ok: false, description: 'Not Found' });
    const [, token, method] = m;
    if (token.startsWith('bad')) return send(res, 401, { ok: false, error_code: 401, description: 'Unauthorized' });
    const b = await body(req);

    switch (method) {
      case 'getMe':
        return send(res, 200, { ok: true, result: { id: 777, is_bot: true, first_name: 'Niuma Bot Test', username: 'openbot_test_bot' } });
      case 'deleteWebhook':
      case 'setMyCommands':
      case 'answerCallbackQuery':
        return send(res, 200, { ok: true, result: true });
      case 'getFile': {
        const f = files.get(b.file_id);
        return f ? send(res, 200, { ok: true, result: { file_id: b.file_id, file_path: f.path } }) : send(res, 400, { ok: false, description: 'file not found' });
      }
      case 'getUpdates': {
        const offset = Number(b.offset ?? 0);
        const q = queue(token);
        // 丢弃已确认的
        while (q.length && q[0].update_id < offset) q.shift();
        if (!q.length) {
          const timeout = Math.min(Number(b.timeout ?? 0), 2) * 1000;
          await new Promise<void>((r) => {
            const t = setTimeout(r, timeout);
            const list = waiters.get(token) ?? (waiters.set(token, []), waiters.get(token)!);
            list.push(() => {
              clearTimeout(t);
              r();
            });
          });
        }
        return send(res, 200, { ok: true, result: queue(token).filter((u) => u.update_id >= offset) });
      }
      case 'sendMessage':
      case 'sendPhoto':
      case 'sendDocument':
      case 'sendVideo':
      case 'editMessageText':
      case 'editMessageReplyMarkup': {
        const message_id = b.message_id ? Number(b.message_id) : nextMessage++;
        const rm = typeof b.reply_markup === 'string' ? JSON.parse(b.reply_markup) : b.reply_markup;
        outbox(token).push({ method, chat_id: b.chat_id, text: b.text, caption: b.caption, reply_markup: rm, message_id, payload: b });
        return send(res, 200, { ok: true, result: { message_id, chat: { id: b.chat_id }, text: b.text } });
      }
      default:
        return send(res, 200, { ok: true, result: true });
    }
  })
  .listen(PORT, '127.0.0.1', () => console.log(`[mock-telegram] http://127.0.0.1:${PORT}`));
