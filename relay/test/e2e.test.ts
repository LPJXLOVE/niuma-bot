/**
 * 端到端：本地 wrangler dev 跑 Relay（Worker + DO + D1 都是本地模拟）+ 桌面端隧道模块 + 一个假的本机 API。
 * 覆盖：邮箱验证码登录 → 配对 → 注册设备 → 实时转发 → 离线暂存与按顺序补发 → 4xx 丢弃 → 限流 → 退出 → 沿用地址。
 * 运行：npm test（需要先 npm install）
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  generateDeviceKey, logoutDevice, pollPair, registerDevice, RelayTunnel, signDevice, startPair, type TunnelState,
} from '../../apps/desktop/src/relay-tunnel.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const relayDir = path.resolve(here, '..');
const PORT = 18000 + Math.floor(Math.random() * 1000);
const ORIGIN = `http://localhost:${PORT}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let wrangler: ChildProcess;
let persist: string;
let logs = '';

// 假的本机 API：记录收到的请求，按 behavior 决定怎么回
interface Seen { path: string; headers: http.IncomingHttpHeaders; body: string }
const seen: Seen[] = [];
let behavior: (s: Seen) => { status: number; body: unknown } = () => ({ status: 200, body: { ok: true, runId: 'run_1' } });
const api = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const s: Seen = { path: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString() };
    seen.push(s);
    const r = behavior(s);
    res.writeHead(r.status, { 'content-type': 'application/json', 'set-cookie': 'evil=1' });
    res.end(JSON.stringify(r.body));
  });
});
let apiBase = '';

async function run(cmd: string, args: string[]) {
  await new Promise<void>((resolve, reject) => {
    const p = spawn(cmd, args, { cwd: relayDir, stdio: 'ignore' });
    p.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(`${cmd} ${args.join(' ')} exit ${c}`))));
  });
}

async function waitFor(fn: () => boolean | Promise<boolean>, ms = 20_000, what = '条件') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(100);
  }
  throw new Error(`等待超时：${what}`);
}

async function login(email: string): Promise<string> {
  const before = logs.length;
  let r = await fetch(`${ORIGIN}/api/auth/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email }) });
  assert.equal(r.status, 200, await r.clone().text());
  let code = '';
  await waitFor(() => {
    const m = logs.slice(before).match(new RegExp(`验证码 ${email.replace('.', '\\.')}: (\\d{6})`));
    if (m) code = m[1];
    return !!m;
  }, 10_000, '验证码日志');
  r = await fetch(`${ORIGIN}/api/auth/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, code }) });
  assert.equal(r.status, 200, await r.clone().text());
  const cookie = r.headers.get('set-cookie')!.split(';')[0];
  assert.match(cookie, /^nr_session=/);
  return cookie;
}

async function pairAndRegister(cookie: string, reuseHostname?: string) {
  const key = generateDeviceKey();
  const pair = await startPair(ORIGIN, '测试 Mac', 'darwin');
  assert.equal((await pollPair(ORIGIN, pair.pairSecret)).status, 'pending');
  const r = await fetch(`${ORIGIN}/api/pair/${pair.pairId}/approve`, { method: 'POST', headers: { cookie } });
  assert.equal(r.status, 200, await r.clone().text());
  const polled = await pollPair(ORIGIN, pair.pairSecret);
  assert.equal(polled.status, 'approved');
  const reg = await registerDevice(ORIGIN, { pairSecret: pair.pairSecret, publicKey: key.publicKeyB64, name: '测试 Mac', platform: 'darwin', reuseHostname });
  return { key, reg, polled };
}

function hook(hostname: string, routine: string, body: unknown, extra: RequestInit = {}) {
  return fetch(`${ORIGIN}/__h/${hostname}/api/webhooks/routines/${routine}?key=k1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: 'should=drop', 'x-forwarded-for': '6.6.6.6' },
    body: JSON.stringify(body),
    ...extra,
  });
}

const allTunnels: RelayTunnel[] = [];
function tunnelFor(deviceId: string, privatePem: string) {
  const states: TunnelState[] = [];
  const t = new RelayTunnel({ relayOrigin: ORIGIN, deviceId, privatePem, apiBase: () => apiBase, onState: (s) => states.push(s), noJitter: true });
  allTunnels.push(t);
  t.start();
  return { t, states, online: () => waitFor(() => t.state.state === 'online', 15_000, '隧道上线') };
}

before(async () => {
  await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()));
  apiBase = `http://127.0.0.1:${(api.address() as any).port}`;
  persist = mkdtempSync(path.join(tmpdir(), 'relay-e2e-'));
  await run('npx', ['wrangler', 'd1', 'migrations', 'apply', 'niuma-relay', '--local', '--persist-to', persist]);
  wrangler = spawn('npx', ['wrangler', 'dev', '--local', '--port', String(PORT), '--local-upstream', 'localhost', '--persist-to', persist,
    '--var', 'DEV_MODE:1', '--var', 'RELAY_HOST:localhost', '--var', 'USER_DOMAIN:niuma-user.localhost'], { cwd: relayDir, detached: true });
  wrangler.stdout!.on('data', (d) => { logs += String(d); });
  wrangler.stderr!.on('data', (d) => { logs += String(d); });
  await waitFor(async () => {
    try { return (await fetch(`${ORIGIN}/health`)).ok; } catch { return false; }
  }, 60_000, 'wrangler dev 启动');
});

after(async () => {
  for (const t of allTunnels) t.stop();
  api.closeAllConnections();
  api.close();
  if (wrangler?.pid) {
    try { process.kill(-wrangler.pid, 'SIGTERM'); } catch { /* 已退出 */ }
  }
  await sleep(500);
  rmSync(persist, { recursive: true, force: true });
});

describe('Niuma Relay 端到端', () => {
  let cookie = '';
  let hostname = '';
  let deviceId = '';
  let privatePem = '';

  it('登录页能打开，邮箱验证码登录，配对并注册设备', async () => {
    const page = await fetch(`${ORIGIN}/login?pair=x`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /发送验证码/);
    cookie = await login('alice@example.com');
    const me = await fetch(`${ORIGIN}/api/me`, { headers: { cookie } });
    assert.deepEqual(await me.json(), { email: 'alice@example.com' });
    const { key, reg, polled } = await pairAndRegister(cookie);
    assert.deepEqual(polled.hostnames, [], '新账号没有可以沿用的地址');
    assert.match(reg.hostname, /^[a-km-np-z2-9]{8}$/);
    assert.equal(reg.publicUrl, `https://${reg.hostname}.niuma-user.localhost`);
    hostname = reg.hostname;
    deviceId = reg.deviceId;
    privatePem = key.privatePem;
  });

  it('验证码错误次数、一次性邮箱、重复发送都有限制', async () => {
    const r1 = await fetch(`${ORIGIN}/api/auth/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'x@mailinator.com' }) });
    assert.equal(r1.status, 400);
    const r2 = await fetch(`${ORIGIN}/api/auth/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'alice@example.com' }) });
    assert.equal(r2.status, 200);
    const r3 = await fetch(`${ORIGIN}/api/auth/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'alice@example.com' }) });
    assert.equal(r3.status, 429, '60 秒内不能重发');
    for (let i = 0; i < 5; i++) {
      await fetch(`${ORIGIN}/api/auth/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'alice@example.com', code: '000000' }) });
    }
    const m = [...logs.matchAll(/验证码 alice@example\.com: (\d{6})/g)].pop()!;
    const r4 = await fetch(`${ORIGIN}/api/auth/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'alice@example.com', code: m[1] }) });
    assert.equal(r4.status, 400, '错 5 次后正确的验证码也失效');
  });

  it('隧道上线后实时转发：保留公网 Host、覆盖访客 IP、带投递编号、去掉 Cookie', async () => {
    const { t, online } = tunnelFor(deviceId, privatePem);
    await online();
    assert.equal(t.state.state === 'online' && t.state.publicUrl, `https://${hostname}.niuma-user.localhost`);
    seen.length = 0;
    const r = await hook(hostname, 'r1', { n: 1 });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true, runId: 'run_1' });
    assert.equal(r.headers.get('set-cookie'), null, '本机响应里的 Cookie 不能传出去');
    assert.equal(r.headers.get('content-security-policy'), 'sandbox');
    assert.equal(seen.length, 1);
    const s = seen[0];
    assert.equal(s.path, '/api/webhooks/routines/r1?key=k1');
    assert.equal(s.headers.host, `${hostname}.niuma-user.localhost`);
    assert.notEqual(s.headers['x-forwarded-for'], '6.6.6.6', '访客伪造的 IP 要被覆盖');
    assert.equal(s.headers['x-forwarded-proto'], 'https');
    assert.match(String(s.headers['x-relay-delivery-id']), /^rd_[0-9a-f]{24}$/);
    assert.equal(s.headers.cookie, undefined);
    assert.equal(s.body, '{"n":1}');
    t.stop();
  });

  it('只放行定时任务 Webhook：别的路径、GET、未知地址都是 404', async () => {
    assert.equal((await fetch(`${ORIGIN}/__h/${hostname}/api/bots`, { method: 'POST' })).status, 404);
    assert.equal((await fetch(`${ORIGIN}/__h/${hostname}/api/webhooks/routines/r1`)).status, 404);
    assert.equal((await fetch(`${ORIGIN}/__h/${hostname}/api/webhooks/feishu/t1`, { method: 'POST' })).status, 404);
    assert.equal((await hook('zzzzzzzz', 'r1', {})).status, 404);
  });

  it('离线时暂存并回 202，上线后按顺序补发，编号不变', async () => {
    seen.length = 0;
    for (let i = 1; i <= 3; i++) {
      const r = await hook(hostname, 'r1', { seq: i });
      assert.equal(r.status, 202);
      assert.deepEqual(await r.json(), { ok: true, queued: true, relay: true });
    }
    assert.equal(seen.length, 0);
    const { t, online } = tunnelFor(deviceId, privatePem);
    await online();
    await waitFor(() => seen.length === 3, 15_000, '补发 3 条');
    assert.deepEqual(seen.map((s) => JSON.parse(s.body).seq), [1, 2, 3], '按收到的顺序');
    const stats = await t.stats();
    assert.equal(stats?.held, 0);
    assert.deepEqual(stats?.recent.slice(0, 3).map((x) => x.outcome), ['replayed', 'replayed', 'replayed']);
    assert.ok(!stats!.recent.some((x) => x.path.includes('key=')), '记录里不能有 URL 里的密钥');
    t.stop();
  });

  it('补发时本机回 4xx（密钥改了、任务删了）就丢弃，不再重试', async () => {
    behavior = () => ({ status: 401, body: { error: '地址或密钥不对' } });
    seen.length = 0;
    assert.equal((await hook(hostname, 'gone', { x: 1 })).status, 202);
    const { t, online } = tunnelFor(deviceId, privatePem);
    await online();
    await waitFor(() => seen.length === 1, 15_000, '补发 1 条');
    await sleep(300);
    const stats = await t.stats();
    assert.equal(stats?.held, 0);
    assert.equal(stats?.recent[0].outcome, 'rejected');
    // 在线时直接把 401 返回给调用方
    const r = await hook(hostname, 'gone', { x: 2 });
    assert.equal(r.status, 401);
    behavior = () => ({ status: 200, body: { ok: true, runId: 'run_1' } });
    t.stop();
  });

  it('本机 Niuma Bot 没开时先暂存（不算重试次数），恢复后自动补发', async () => {
    const saved = apiBase;
    apiBase = 'http://127.0.0.1:1';
    const { t, online } = tunnelFor(deviceId, privatePem);
    try {
      await online();
      seen.length = 0;
      for (let i = 1; i <= 2; i++) assert.equal((await hook(hostname, 'r1', { down: i })).status, 202, '本机没开时先暂存');
      await sleep(500);
      assert.equal((await t.stats())?.held, 2, '暂停补发，两条都还在');
      apiBase = saved;
      const hooks = () => seen.filter((x) => x.path.startsWith('/api/webhooks/'));
      await waitFor(() => hooks().length === 2, 20_000, '本机恢复后补发');
      assert.ok(seen.some((x) => x.path === '/api/auth/state'), '设备探测到本机恢复');
      assert.deepEqual(hooks().map((x) => JSON.parse(x.body).down), [1, 2]);
    } finally {
      apiBase = saved;
      t.stop();
    }
  });

  it('签名不能重放；退出后隧道断开、地址失效；重新登录可以沿用原地址', async () => {
    const s = signDevice(privatePem, 'tunnel', deviceId);
    const q = new URLSearchParams({ device: deviceId, ts: s.ts, nonce: s.nonce, sig: s.sig });
    const { default: WebSocket } = await import('ws');
    const codes: number[] = [];
    for (let i = 0; i < 2; i++) {
      await new Promise<void>((resolve) => {
        const ws = new WebSocket(`ws://localhost:${PORT}/tunnel?${q}`);
        ws.on('open', () => { codes.push(101); ws.close(); resolve(); });
        ws.on('unexpected-response', (_r, res) => { codes.push(res.statusCode!); resolve(); });
        ws.on('error', () => {});
      });
    }
    assert.deepEqual(codes, [101, 401], '同一个签名第二次用被拒绝');

    const { t, online } = tunnelFor(deviceId, privatePem);
    await online();
    await logoutDevice(ORIGIN, deviceId, privatePem);
    await waitFor(() => t.state.state === 'revoked', 10_000, '隧道收到退出');
    assert.equal((await hook(hostname, 'r1', {})).status, 404, '退出后地址失效');

    const { reg, polled, key } = await pairAndRegister(cookie, hostname);
    assert.deepEqual(polled.hostnames, [{ name: hostname, inUseBy: null }]);
    assert.equal(reg.hostname, hostname, '沿用原来的地址');
    const again = tunnelFor(reg.deviceId, key.privatePem);
    await again.online();
    seen.length = 0;
    assert.equal((await hook(hostname, 'r1', { back: 1 })).status, 200);
    again.t.stop();
    deviceId = reg.deviceId;
    privatePem = key.privatePem;
  });

  it('每分钟最多 30 次，超出回 429', async () => {
    const { t, online } = tunnelFor(deviceId, privatePem);
    await online();
    const statuses: number[] = [];
    for (let i = 0; i < 32; i++) statuses.push((await hook(hostname, 'r1', { i })).status);
    assert.ok(statuses.includes(429), `应该出现 429：${statuses.join(',')}`);
    assert.ok(statuses.filter((x) => x === 200).length <= 30);
    t.stop();
  });

  it('每个账号最多 3 台电脑', async () => {
    const c = await login('bob@example.com');
    for (let i = 0; i < 3; i++) await pairAndRegister(c);
    await assert.rejects(pairAndRegister(c), /最多 3 台/);
  });
});
