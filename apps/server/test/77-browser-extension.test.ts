import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import WebSocket from 'ws';
import { API } from './env.js';
import { Client, newTeam, sleep } from './helpers.js';

process.env.SECRET_KEY ??= 'test-secret-key-0123456789abcdef';
process.env.REDIS_URL ??= 'redis://localhost:6380/1';
process.env.DATABASE_URL ??= 'postgres://openbot:openbot@localhost:5433/openbot_test';

const exchange = (code: string) =>
  fetch(`${API}/api/nodes/pair/exchange`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: '测试扩展' }) });

/** 模拟扩展：连上后按请求回答 browser 调用 */
function fakeExtension(token: string, answer: (params: any) => any) {
  const ws = new WebSocket(`${API.replace(/^http/, 'ws')}/api/nodes/ws?ext=${token}`);
  const seen: any[] = [];
  ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', name: 'Chrome 扩展', platform: 'chrome', allowShell: true, allowWrite: true, allowedRoots: ['/'] })));
  ws.on('message', (raw) => {
    const m = JSON.parse(String(raw));
    if (m.type !== 'req') return;
    seen.push(m.payload);
    const out = answer(m.payload.params);
    ws.send(JSON.stringify({ type: 'res', callId: m.payload.callId, ...(out.error ? { ok: false, error: out.error } : { ok: true, result: out }) }));
  });
  return { ws, seen, ready: new Promise<void>((res, rej) => { ws.on('message', (r) => JSON.parse(String(r)).type === 'welcome' && res()); ws.on('error', rej); ws.on('unexpected-response', (_q, r) => rej(new Error(`HTTP ${r.statusCode}`))); }) };
}

describe('浏览器扩展：配对与节点通道', () => {
  let c: Client, teamId: string, token: string;
  const sockets: WebSocket[] = [];
  before(async () => { ({ c, teamId } = await newTeam('扩展配对')); });
  after(async () => {
    sockets.forEach((s) => s.close());
    // 直接导入了 lib/nodes，它连着 Redis；不断开的话测试进程不会退出
    (await import('../src/lib/redis.js')).redis.disconnect();
  });

  it('配对码一次性，换到的令牌能连上；错误的码和令牌被拒绝', async () => {
    const { code } = await c.ok('POST', '/api/nodes/pair-code');
    assert.match(code, /^[0-9A-F]{10}$/);
    const ok = await exchange(code);
    assert.equal(ok.status, 200);
    const body = await ok.json();
    token = body.token;
    assert.equal(body.teamId, teamId);
    assert.equal((await exchange(code)).status, 400, '配对码用过一次就作废');
    assert.equal((await exchange('NOPE')).status, 400);
    await assert.rejects(fakeExtension('0'.repeat(64), () => ({})).ready, /401/);
  });

  it('扩展作为 browser 节点上线，能收到并回答浏览器调用；桌面端的文件/命令调用不会发给它', async () => {
    const ext = fakeExtension(token, (p) => (p.action === 'navigate' ? { url: p.url, title: 'T', interactiveElements: '[1] a "x"', text: 'hi' } : { error: '不支持' }));
    sockets.push(ext.ws);
    await ext.ready;
    await sleep(200);
    const { nodes } = await c.ok('GET', '/api/nodes');
    assert.equal(nodes.length, 1);
    assert.equal(nodes[0].kind, 'browser');

    await import('./unit-env.js');
    const { callNode, hasBrowserNode } = await import('../src/lib/nodes.js');
    assert.equal(await hasBrowserNode(teamId), true);
    const good = await callNode(teamId, undefined, 'browser', { action: 'navigate', url: 'https://example.com' }, 10_000);
    assert.deepEqual(good, { ok: true, result: { url: 'https://example.com', title: 'T', interactiveElements: '[1] a "x"', text: 'hi' } });
    const bad = await callNode(teamId, undefined, 'browser', { action: 'upload' }, 10_000);
    assert.equal(bad.ok, false);
    assert.match(String(bad.error), /不支持/);
    // 桌面端的方法不能落到扩展上
    const shell = await callNode(teamId, undefined, 'bash', { command: 'id' }, 3_000);
    assert.equal(shell.ok, false);
    assert.match(String(shell.error), /桌面端/);
    assert.equal(ext.seen.every((r) => r.method === 'browser'), true);
  });

  it('撤销后令牌立刻失效', async () => {
    const { extensions } = await c.ok('GET', '/api/nodes/extensions');
    assert.equal(extensions.length, 1);
    await c.ok('DELETE', `/api/nodes/extensions/${extensions[0].id}`);
    assert.equal((await c.ok('GET', '/api/nodes/extensions')).extensions.length, 0);
    await assert.rejects(fakeExtension(token, () => ({})).ready, /401/);
  });

  it('别的团队看不到、也撤销不了这个扩展', async () => {
    const { c: other } = await newTeam('扩展另一队');
    const { code } = await c.ok('POST', '/api/nodes/pair-code');
    const t2 = (await (await exchange(code)).json()).token;
    const ext = fakeExtension(t2, () => ({}));
    sockets.push(ext.ws);
    await ext.ready;
    await sleep(200);
    assert.equal((await other.ok('GET', '/api/nodes')).nodes.length, 0);
    const { extensions } = await c.ok('GET', '/api/nodes/extensions');
    await other.del(`/api/nodes/extensions/${extensions[0].id}`);
    assert.equal((await c.ok('GET', '/api/nodes/extensions')).extensions.length, 1, '别的团队删不掉');
  });
});

describe('浏览器扩展：免配对码（凭登录状态）', () => {
  let c: Client, teamId: string;
  const sockets: WebSocket[] = [];
  const EXT = { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' };
  before(async () => { ({ c, teamId } = await newTeam('扩展免码')); });
  after(() => sockets.forEach((s) => s.close()));

  it('没登录：被拒绝（不会发出令牌）', async () => {
    const res = await fetch(`${API}/api/nodes/extension-token`, { method: 'POST', headers: { 'content-type': 'application/json', ...EXT }, body: '{}' });
    assert.equal(res.status, 401);
  });

  it('登录了但请求不是从扩展来的（没有 chrome-extension:// 的 Origin）：被拒绝', async () => {
    const noOrigin = await c.req('POST', '/api/nodes/extension-token', {});
    assert.equal(noOrigin.status, 403);
    const fromWeb = await c.req('POST', '/api/nodes/extension-token', {}, { headers: { origin: 'https://evil.example' } });
    assert.equal(fromWeb.status, 403);
    assert.equal((await c.ok('GET', '/api/nodes/extensions')).extensions.length, 0, '被拒绝时没有留下任何令牌');
  });

  it('管理员登录状态 + 扩展的 Origin：发出令牌，令牌能连上，在列表里能看到并能撤销', async () => {
    const r = await c.req('POST', '/api/nodes/extension-token', { name: '我的 Chrome' }, { headers: EXT });
    assert.equal(r.status, 200);
    assert.equal(r.json.teamId, teamId);
    const ext = fakeExtension(r.json.token, () => ({}));
    sockets.push(ext.ws);
    await ext.ready;
    await sleep(200);
    assert.equal((await c.ok('GET', '/api/nodes')).nodes.some((n: any) => n.kind === 'browser'), true);
    const { extensions } = await c.ok('GET', '/api/nodes/extensions');
    assert.equal(extensions.length, 1);
    assert.equal(extensions[0].name, '我的 Chrome');
    await c.ok('DELETE', `/api/nodes/extensions/${extensions[0].id}`);
    await assert.rejects(fakeExtension(r.json.token, () => ({})).ready, /401/);
  });

  it('审计日志里有一条「连接了 Chrome 扩展」', async () => {
    const logs = await c.ok<any>('GET', '/api/audit?limit=50');
    const list = Array.isArray(logs) ? logs : logs.items ?? logs.logs ?? [];
    assert.ok(list.some((l: any) => l.action === 'node.pair'), JSON.stringify(list.slice(0, 3)));
  });
});

describe('浏览器扩展：在用户自己的 Chrome 里审批更严', () => {
  it('输入并提交：云电脑里直接做，在用户自己的 Chrome 里先问', async () => {
    await import('./unit-env.js');
    const { decide } = await import('../src/lib/policy.js');
    const bot = { approvalMode: 'smart', alwaysAllow: [] as string[] };
    const labels = new Map([['3', '搜索框']]);
    const input = { ref: '3', text: 'hello', submit: true };
    assert.equal(decide(bot, 'browser_type', input, labels).action, 'allow');
    const local = decide(bot, 'browser_type', input, labels, undefined, { localBrowser: true });
    assert.equal(local.action, 'ask');
    assert.match(local.reason, /真实账号/);
    // 只输入不提交、读页面都不受影响
    assert.equal(decide(bot, 'browser_type', { ref: '3', text: 'x' }, labels, undefined, { localBrowser: true }).action, 'allow');
    assert.equal(decide(bot, 'browser_snapshot', {}, labels, undefined, { localBrowser: true }).action, 'allow');
  });
});

describe('稳定的元素编号：审批标签的合并规则', () => {
  it('云电脑（没有 refEpoch）：每次快照都清空重建，编号被复用时不会用到旧文字', async () => {
    const { learnLabels } = await import('../src/agent/labels.js');
    const st = { labels: new Map<string, string>() } as { labels: Map<string, string>; epoch?: string };
    learnLabels(st, { interactiveElements: '[1] button "搜索"\n[2] a "首页"' });
    learnLabels(st, { interactiveElements: '[1] button "删除账号"' });
    // 元素类型另存在 t:<编号>（巡视用），同样每次清空重建
    assert.deepEqual([...st.labels], [['1', '删除账号'], ['t:1', 'button']]);
  });

  it('扩展（同一个页面文档）：旧编号不在新快照里也保留文字，所以点「删除」仍会被拦', async () => {
    const { learnLabels } = await import('../src/agent/labels.js');
    const { decide } = await import('../src/lib/policy.js');
    const st = { labels: new Map<string, string>() } as { labels: Map<string, string>; epoch?: string };
    learnLabels(st, { refEpoch: 'doc1', interactiveElements: '[3] button "删除账号"\n[4] a "首页"' });
    // 页面滚动后，新快照里不再列出编号 3
    learnLabels(st, { refEpoch: 'doc1', interactiveElements: '[4] a "首页"\n[9] button "加载更多"' });
    assert.equal(st.labels.get('3'), '删除账号');
    const bot = { approvalMode: 'smart', alwaysAllow: [] as string[] };
    assert.equal(decide(bot, 'browser_click', { ref: '3' }, st.labels, undefined, { localBrowser: true }).action, 'ask', '用旧编号点「删除账号」必须先问');
    assert.equal(decide(bot, 'browser_click', { ref: '4' }, st.labels, undefined, { localBrowser: true }).action, 'allow');
    // 同一个编号的文字变了：以最新快照为准
    learnLabels(st, { refEpoch: 'doc1', interactiveElements: '[3] button "取消"' });
    assert.equal(st.labels.get('3'), '取消');
  });

  it('扩展（页面刷新或跳转，refEpoch 变了）：旧编号全部作废，不会拿上一个页面的文字去套新页面', async () => {
    const { learnLabels } = await import('../src/agent/labels.js');
    const st = { labels: new Map<string, string>() } as { labels: Map<string, string>; epoch?: string };
    learnLabels(st, { refEpoch: 'doc1', interactiveElements: '[3] button "删除账号"' });
    learnLabels(st, { refEpoch: 'doc2', interactiveElements: '[1] a "首页"' });
    assert.deepEqual([...st.labels], [['1', '首页'], ['t:1', 'a']]);
    // 新页面没有任何可交互元素：也要清空
    learnLabels(st, { refEpoch: 'doc3', interactiveElements: '' });
    assert.equal(st.labels.size, 0);
  });

  it('不是快照的结果（报错、截图）不改动已有标签', async () => {
    const { learnLabels } = await import('../src/agent/labels.js');
    const st = { labels: new Map([['3', '删除账号']]) } as { labels: Map<string, string>; epoch?: string };
    assert.equal(learnLabels(st, { }), false);
    assert.equal(learnLabels(st, null), false);
    assert.equal(st.labels.get('3'), '删除账号');
  });
});
