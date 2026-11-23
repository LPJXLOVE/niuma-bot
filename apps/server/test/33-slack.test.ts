import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { WebSocketServer, type WebSocket } from 'ws';
import { Client, mockBot, newTeam, sleep } from './helpers.js';

/** 假 Slack：Web API 记录发出的消息；Socket Mode 由测试推送事件，记录回执 */
const sl = { sent: [] as any[], updates: [] as any[], acks: [] as string[], sockets: new Set<WebSocket>(), ts: 1000 };
const server = http.createServer(async (req, res) => {
  let raw = '';
  for await (const ch of req) raw += ch;
  const body = raw ? JSON.parse(raw) : {};
  const ok = (x: object = {}) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, ...x }));
  };
  const auth = String(req.headers.authorization ?? '');
  switch (req.url) {
    case '/api/auth.test':
      return auth === 'Bearer xoxb-good' ? ok({ user_id: 'UBOT', team: 'Acme' }) : res.end(JSON.stringify({ ok: false, error: 'invalid_auth' }));
    case '/api/apps.connections.open':
      return auth === 'Bearer xapp-good' ? ok({ url: 'ws://127.0.0.1:11993/socket' }) : res.end(JSON.stringify({ ok: false, error: 'invalid_auth' }));
    case '/api/chat.postMessage':
      sl.sent.push(body);
      return ok({ ts: String(++sl.ts) });
    case '/api/chat.update':
      sl.updates.push(body);
      return ok();
    case '/api/reactions.add':
      return ok();
    default:
      res.writeHead(404);
      res.end();
  }
});
const wss = new WebSocketServer({ server, path: '/socket' });
wss.on('connection', (ws) => {
  sl.sockets.add(ws);
  ws.send(JSON.stringify({ type: 'hello' }));
  ws.on('message', (m) => sl.acks.push(JSON.parse(String(m)).envelope_id));
  ws.on('close', () => sl.sockets.delete(ws));
});

let envN = 0;
function push(type: 'events_api' | 'interactive', payload: unknown) {
  const id = `env-${++envN}`;
  for (const ws of sl.sockets) ws.send(JSON.stringify({ envelope_id: id, type, payload }));
  return id;
}
const event = (ev: object) => push('events_api', { event: ev });
async function until<T>(fn: () => T | undefined | null | false, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await sleep(150);
  }
  throw new Error('等待超时');
}
const sentTo = (channel: string, re: RegExp) => sl.sent.find((m) => m.channel === channel && re.test(JSON.stringify(m)));

describe('Slack', () => {
  let c: Client;
  before(async () => {
    await new Promise<void>((r) => server.listen(11993, '127.0.0.1', r));
    ({ c } = await newTeam('Slack 测试'));
    await mockBot(c, { approvalMode: 'ask' });
  });
  after(async () => {
    await c.req('DELETE', '/api/slack');
    for (const ws of sl.sockets) ws.terminate();
    wss.close();
    server.close();
  });

  it('令牌不对时拒绝保存；对了才连上', async () => {
    assert.equal((await c.req('PUT', '/api/slack', { botToken: 'xoxb-bad', appToken: 'xapp-good' })).status >= 400, true);
    assert.equal((await c.req('PUT', '/api/slack', { botToken: 'nope', appToken: 'xapp-good' })).status, 400);
    const r = await c.ok<any>('PUT', '/api/slack', { botToken: 'xoxb-good', appToken: 'xapp-good' });
    assert.equal(r.teamName, 'Acme');
    await until(() => sl.sockets.size > 0);
    await until(async () => (await c.ok<any>('GET', '/api/slack')).connected);
  });

  it('没绑定时提示绑定；私聊发绑定码后绑定成功', async () => {
    const e1 = event({ type: 'message', channel_type: 'im', channel: 'D1', user: 'U1', text: '你好', ts: '1.1' });
    await until(() => sentTo('D1', /还没有绑定/));
    assert.ok(sl.acks.includes(e1), '事件要回执');
    const { code } = await c.ok<any>('POST', '/api/slack/link-code');
    event({ type: 'message', channel_type: 'im', channel: 'D1', user: 'U1', text: `link ${code}`, ts: '1.2' });
    await until(() => sentTo('D1', /已绑定 Niuma Bot 团队/));
    const s = await c.ok<any>('GET', '/api/slack');
    assert.equal(s.links.length, 1);
    assert.equal(s.links[0].mine, true);
  });

  it('私聊对话：结果发回私聊；同一条消息只处理一次', async () => {
    event({ type: 'message', channel_type: 'im', channel: 'D1', user: 'U1', text: '早上好', ts: '1.3' });
    event({ type: 'message', channel_type: 'im', channel: 'D1', user: 'U1', text: '早上好', ts: '1.3' });
    await until(() => sentTo('D1', /收到：早上好/));
    await sleep(1500);
    assert.equal(sl.sent.filter((m) => m.channel === 'D1' && /收到：早上好/.test(m.text)).length, 1);
  });

  it('频道里 @它：审批按钮发在消息串里，点允许后继续，结果回到消息串', async () => {
    event({ type: 'app_mention', channel: 'C1', user: 'U1', text: '<@UBOT> 运行命令', ts: '2.1' });
    const card = await until(() => sl.sent.find((m) => m.channel === 'C1' && m.thread_ts === '2.1' && m.blocks));
    const approve = card.blocks.find((b: any) => b.type === 'actions').elements.find((e: any) => e.action_id === 'ap:approve');
    push('interactive', { type: 'block_actions', user: { id: 'U1' }, actions: [approve], channel: { id: 'C1' }, message: { ts: '1001', thread_ts: '2.1' } });
    await until(() => sl.sent.find((m) => m.channel === 'C1' && m.thread_ts === '2.1' && /hello from sandbox/.test(m.text)), 60_000);
    await until(() => sl.updates.find((u) => /已允许/.test(u.text)));
  });

  it('别人点按钮（没绑定）不能审批', async () => {
    event({ type: 'app_mention', channel: 'C1', user: 'U1', text: '<@UBOT> 运行命令', ts: '3.1' });
    const card = await until(() => sl.sent.find((m) => m.channel === 'C1' && m.thread_ts === '3.1' && m.blocks));
    const approve = card.blocks.find((b: any) => b.type === 'actions').elements.find((e: any) => e.action_id === 'ap:approve');
    push('interactive', { type: 'block_actions', user: { id: 'U9' }, actions: [approve], channel: { id: 'C1' }, message: { ts: '1', thread_ts: '3.1' } });
    await until(() => sentTo('C1', /请先绑定/));
    const convs = await c.ok<any[]>('GET', '/api/conversations');
    const conv = await c.ok<any>('GET', `/api/conversations/${convs[0].id}`);
    assert.equal(conv.pendingApprovals.length, 1, '审批还在等');
    await c.ok('POST', `/api/approvals/${conv.pendingApprovals[0].id}`, { decision: 'deny' });
  });
});
