/**
 * 外网回调（Niuma Relay）联调：本地 wrangler dev 跑 Relay + 测试环境的真实 API 和假模型 + 桌面端隧道模块。
 * 不在 npm test 里（要装 relay/ 的依赖、要起 wrangler）。运行：
 *   cd apps/server && node --import tsx --test --test-concurrency=1 --test-timeout=300000 \
 *     --test-global-setup=test/global-setup.ts test/relay-real.manual.ts
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { generateDeviceKey, logoutDevice, pollPair, registerDevice, RelayTunnel, startPair } from '../../desktop/src/relay-tunnel.ts';
import { API } from './env.js';
import { Client, mockBot, newTeam, sleep } from './helpers.js';
import { dataDir } from '../src/lib/paths.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const relayDir = path.resolve(here, '../../../relay');
const PORT = 18950;
const ORIGIN = `http://localhost:${PORT}`;
const publicUrlFile = path.join(dataDir, 'relay', 'public-url.json');

let wrangler: ChildProcess;
let logs = '';
const persist = mkdtempSync(path.join(tmpdir(), 'relay-real-'));
const tunnels: RelayTunnel[] = [];

async function until(fn: () => Promise<boolean> | boolean, ms: number, what: string) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(200);
  }
  throw new Error(`等待超时：${what}`);
}

before(async () => {
  await new Promise<void>((res, rej) => spawn('npx', ['wrangler', 'd1', 'migrations', 'apply', 'niuma-relay', '--local', '--persist-to', persist], { cwd: relayDir, stdio: 'ignore' })
    .on('exit', (c) => (c === 0 ? res() : rej(new Error('迁移失败')))));
  wrangler = spawn('npx', ['wrangler', 'dev', '--local', '--port', String(PORT), '--local-upstream', 'localhost', '--persist-to', persist,
    '--var', 'DEV_MODE:1', '--var', 'RELAY_HOST:localhost', '--var', 'USER_DOMAIN:niuma-user.localhost'], { cwd: relayDir, detached: true });
  wrangler.stdout!.on('data', (d) => { logs += d; });
  wrangler.stderr!.on('data', (d) => { logs += d; });
  await until(async () => { try { return (await fetch(`${ORIGIN}/health`)).ok; } catch { return false; } }, 60_000, 'Relay 启动');
});

after(async () => {
  for (const t of tunnels) t.stop();
  rmSync(publicUrlFile, { force: true });
  try { process.kill(-wrangler.pid!, 'SIGTERM'); } catch { /* 已退出 */ }
  await sleep(300);
  rmSync(persist, { recursive: true, force: true });
});

describe('外网回调联调：Relay → 隧道 → 真实 API', () => {
  let c: Client;
  let routineId = '';
  let key = '';
  let hostname = '';
  let publicUrl = '';
  let deviceId = '';
  let privatePem = '';
  const runs = async () => (await c.ok<any[]>('GET', `/api/routines/${routineId}/runs`)).length;
  const viaRelay = (body: unknown) => fetch(`${ORIGIN}/__h/${hostname}/api/webhooks/routines/${routineId}`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(body) });
  const githubPush = (body: string, signedBody = body) => fetch(`${ORIGIN}/__h/${hostname}/api/webhooks/routines/${routineId}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'push',
      'x-hub-signature-256': `sha256=${createHmac('sha256', key).update(signedBody).digest('hex')}`,
    },
    body,
  });

  before(async () => {
    ({ c } = await newTeam('外网回调联调'));
    const bot = (await mockBot(c, { approvalMode: 'auto' })).id;
    const rt = await c.ok<any>('POST', `/api/bots/${bot}/routines`, { name: '外网回调', triggerType: 'webhook', prompt: '收到外部事件，简单回复一句' });
    routineId = rt.id;
    key = (await c.ok<any>('GET', `/api/routines/${routineId}/webhook`)).key;

    const before = logs.length;
    await fetch(`${ORIGIN}/api/auth/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'real@example.com' }) });
    let code = '';
    await until(() => !!(code = logs.slice(before).match(/验证码 real@example\.com: (\d{6})/)?.[1] ?? ''), 10_000, '验证码');
    const v = await fetch(`${ORIGIN}/api/auth/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'real@example.com', code }) });
    const cookie = v.headers.get('set-cookie')!.split(';')[0];
    const pair = await startPair(ORIGIN, '联调 Mac', 'darwin');
    await fetch(`${ORIGIN}/api/pair/${pair.pairId}/approve`, { method: 'POST', headers: { cookie } });
    assert.equal((await pollPair(ORIGIN, pair.pairSecret)).status, 'approved');
    const k = generateDeviceKey();
    const reg = await registerDevice(ORIGIN, { pairSecret: pair.pairSecret, publicKey: k.publicKeyB64, name: '联调 Mac', platform: 'darwin' });
    ({ hostname, publicUrl, deviceId } = reg);
    privatePem = k.privatePem;
  });

  const online = async () => {
    const t = new RelayTunnel({ relayOrigin: ORIGIN, deviceId, privatePem, apiBase: () => API, noJitter: true });
    tunnels.push(t);
    t.start();
    await until(() => t.state.state === 'online', 15_000, '隧道上线');
    return t;
  };

  it('桌面端写入地址后，定时任务的 Webhook 地址变成公网地址', async () => {
    mkdirSync(path.dirname(publicUrlFile), { recursive: true });
    writeFileSync(publicUrlFile, JSON.stringify({ url: publicUrl }));
    try {
      assert.equal((await c.ok<any>('GET', `/api/routines/${routineId}/webhook`)).publicUrl, publicUrl);
    } finally {
      rmSync(publicUrlFile, { force: true });
    }
    assert.equal((await c.ok<any>('GET', `/api/routines/${routineId}/webhook`)).publicUrl, null, '删掉文件就恢复成本机地址');
  });

  it('在线：GitHub 签名请求实时触发运行，修改请求体或使用错误密钥均返回 401', async (t) => {
    const tunnel = await online();
    t.after(() => tunnel.stop());
    const payload = '{ "ref" : "refs/heads/main", "event": "live" }\n';
    const r = await githubPush(payload);
    const body = await r.json() as any;
    assert.equal(r.status, 200, JSON.stringify(body));
    assert.match(body.runId, /^run_/);
    await until(async () => (await runs()) === 1, 30_000, '运行记录 1 条');
    assert.equal((await githubPush(payload.trim(), payload)).status, 401);
    const bad = await fetch(`${ORIGIN}/__h/${hostname}/api/webhooks/routines/${routineId}`, { method: 'POST', headers: { authorization: 'Bearer wrong' }, body: '{}' });
    assert.equal(bad.status, 401);
  });

  it('离线：暂存并回 202；上线后补发到真实 API，触发运行', async (t) => {
    const before = await runs();
    const r = await githubPush('{ "ref" : "refs/heads/main", "event": "while-offline" }\n');
    assert.equal(r.status, 202);
    assert.equal(await runs(), before, '离线时还没有运行');
    const tunnel = await online();
    t.after(() => tunnel.stop());
    await until(async () => (await runs()) === before + 1, 60_000, '补发后多一次运行');
  });

  it('同一个中转编号到达两次（确认丢失后的重复补发），只执行一次', async () => {
    const before = await runs();
    const send = () => fetch(`${API}/api/webhooks/routines/${routineId}`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'x-relay-delivery-id': 'rd_dupcheck0000000000000001' },
      body: JSON.stringify({ event: 'dup' }) });
    const first = await (await send()).json() as any;
    assert.ok(first.runId || first.queued, JSON.stringify(first));
    const second = await (await send()).json() as any;
    assert.equal(second.duplicate, true, JSON.stringify(second));
    await sleep(2000);
    assert.equal(await runs(), before + 1);
  });

  it('退出登录后地址失效', async () => {
    await logoutDevice(ORIGIN, deviceId, privatePem);
    assert.equal((await viaRelay({})).status, 404);
  });
});
