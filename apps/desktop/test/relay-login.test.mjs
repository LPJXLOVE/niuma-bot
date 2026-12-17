import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

const clientFile = new URL('../dist/relay-client.js', import.meta.url);
const require = createRequire(clientFile);

function setup(startPair, pollPair, { directory = '', registration = {}, launchBrowser = async () => {}, localTarget = () => ({ apiBase: 'http://localhost:4000', dataDir: null }), syncRemotePublicUrl } = {}) {
  const module = { exports: {} };
  const opened = [];
  const timers = [];
  runInNewContext(readFileSync(clientFile, 'utf8'), {
    exports: module.exports,
    process,
    setTimeout: (callback) => timers.push(callback),
    clearTimeout: () => {},
    require: (id) => {
      if (id === 'electron') return {
        shell: { openExternal: async (url) => { opened.push(url); await launchBrowser(); } },
        safeStorage: { isEncryptionAvailable: () => false },
      };
      if (id === './relay-tunnel.js') return { startPair, pollPair, ...registration };
      return require(id);
    },
  });
  const client = new module.exports.RelayClient({
    userDataDir: directory,
    localTarget,
    syncRemotePublicUrl,
    onState: () => {},
  });
  return { client, opened, timers };
}

test('repeated sign-in keeps polling the same browser authorization', async () => {
  const pair = { pairSecret: 'first', loginUrl: 'https://relay.example/login?pair=first', expiresIn: 900 };
  let starts = 0;
  let approved = false;
  const { client, opened, timers } = setup(async () => {
    starts++;
    return pair;
  }, async (_origin, secret) => {
    assert.equal(secret, pair.pairSecret);
    return approved
      ? { status: 'approved', hostnames: [{ name: 'existing' }] }
      : { status: 'pending' };
  });

  await Promise.all([client.login(), client.login()]);
  await client.login();
  assert.equal(starts, 1);
  assert.deepEqual(opened, [pair.loginUrl]);
  assert.equal(client.getState().phase, 'waiting-login');

  approved = true;
  await timers.shift()();
  assert.equal(client.getState().phase, 'choose-address');
  assert.equal(client.getState().hostnames[0].name, 'existing');
});

test('browser approval on a new account publishes its address automatically', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'openbot-relay-login-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const publicUrl = 'https://new-address.example';
  const { client } = setup(
    async () => ({ pairSecret: 'first', loginUrl: 'https://relay.example/login', expiresIn: 900 }),
    async () => ({ status: 'approved', hostnames: [] }),
    {
      directory,
      registration: {
        generateDeviceKey: () => ({ privatePem: 'test-private-key', publicKeyB64: 'test-public-key' }),
        registerDevice: async (_origin, { pairSecret }) => {
          assert.equal(pairSecret, 'first');
          return { deviceId: 'device', hostname: 'new-address', publicUrl };
        },
        RelayTunnel: class { start() {} },
      },
    },
  );

  await client.login();
  await setImmediate();
  assert.equal(client.getState().phase, 'on');
  assert.equal(client.getState().publicUrl, publicUrl);
  assert.equal(JSON.parse(readFileSync(join(directory, 'relay.json'), 'utf8')).publicUrl, publicUrl);
});

test('approval still advances when opening the browser has not returned', async () => {
  let releaseBrowser;
  const browserLaunch = new Promise((resolve) => { releaseBrowser = resolve; });
  const { client } = setup(
    async () => ({ pairSecret: 'first', loginUrl: 'https://relay.example/login', expiresIn: 900 }),
    async () => ({ status: 'approved', hostnames: [{ name: 'existing' }] }),
    { launchBrowser: () => browserLaunch },
  );
  try {
    void client.login();
    await setImmediate();
    assert.equal(client.getState().phase, 'choose-address');
  } finally {
    releaseBrowser();
  }
});

test('a polling failure stops retrying after the pairing deadline', async () => {
  const { client, timers } = setup(async () => ({
    pairSecret: 'first', loginUrl: 'https://relay.example/login', expiresIn: 0,
  }), async () => { throw new Error('network error'); });

  await client.login();
  await setImmediate();
  assert.equal(client.getState().phase, 'signed-out');
  assert.match(client.getState().notice, /已过期/);
  assert.equal(timers.length, 0);
});

test('pollNow immediately checks approval when returning to desktop window', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'openbot-relay-focus-'));
  t.after(() => rmSync(directory, { recursive: true }));
  let approved = false;
  const publicUrl = 'https://focus-refresh.example';
  const { client, timers } = setup(
    async () => ({ pairSecret: 'first', loginUrl: 'https://relay.example/login', expiresIn: 900 }),
    async () => (approved ? { status: 'approved', email: 'u@example.com', hostnames: [] } : { status: 'pending' }),
    {
      directory,
      registration: {
        generateDeviceKey: () => ({ privatePem: 'test-private-key', publicKeyB64: 'test-public-key' }),
        registerDevice: async () => ({ deviceId: 'device', hostname: 'focus-refresh', publicUrl }),
        RelayTunnel: class { start() {} },
      },
    },
  );

  await client.login();
  await setImmediate();
  assert.equal(client.getState().phase, 'waiting-login');
  assert.equal(timers.length, 1);

  approved = true;
  client.pollNow();
  await setImmediate();
  assert.equal(client.getState().phase, 'on');
  assert.equal(client.getState().publicUrl, publicUrl);
});

test('saved relay address is synced to dataDir once localTarget becomes available', (t) => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'openbot-relay-sync-user-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'openbot-relay-sync-data-'));
  t.after(() => {
    rmSync(userDataDir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  });
  const publicUrl = 'https://saved-account.example';
  writeFileSync(join(userDataDir, 'relay.json'), JSON.stringify({
    origin: 'https://relay.niumabots.com',
    deviceId: 'dev_saved',
    hostname: 'saved-account',
    publicUrl,
    email: 'u@example.com',
    keyPlain: 'test-private-key',
  }));

  let target = null;
  const { client } = setup(
    async () => { throw new Error('unused'); },
    async () => { throw new Error('unused'); },
    {
      directory: userDataDir,
      localTarget: () => target,
      registration: {
        RelayTunnel: class { start() {} stop() {} },
      },
    },
  );

  // 启动时还没连上本机服务，init 写不了 public-url.json
  client.init();
  assert.equal(client.getState().phase, 'unavailable');

  // 连上本机服务后，getState / syncPublicUrl 应立即补写 relay/public-url.json
  target = { apiBase: 'http://127.0.0.1:4000', dataDir };
  const state = client.getState();
  assert.equal(state.phase, 'on');
  assert.equal(state.publicUrl, publicUrl);
  assert.deepEqual(
    JSON.parse(readFileSync(join(dataDir, 'relay', 'public-url.json'), 'utf8')),
    { url: publicUrl },
  );
});

test('falls back to syncRemotePublicUrl when dataDir is null, retries after failure, and clears on logout', async (t) => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'openbot-relay-remote-sync-'));
  t.after(() => rmSync(userDataDir, { recursive: true, force: true }));
  const publicUrl = 'https://remote-sync.example';
  writeFileSync(join(userDataDir, 'relay.json'), JSON.stringify({
    origin: 'https://relay.niumabots.com',
    deviceId: 'dev_remote',
    hostname: 'remote-sync',
    publicUrl,
    email: 'u@example.com',
    keyPlain: 'test-private-key',
  }));

  let allowOk = false;
  const calls = [];
  const { client } = setup(
    async () => { throw new Error('unused'); },
    async () => { throw new Error('unused'); },
    {
      directory: userDataDir,
      localTarget: () => ({ apiBase: 'http://127.0.0.1:4000', sessionApiBase: 'http://localhost:4000', dataDir: null }),
      syncRemotePublicUrl: async (apiBase, url) => {
        calls.push({ apiBase, url });
        return allowOk;
      },
      registration: {
        RelayTunnel: class { start() {} stop() {} },
        logoutDevice: async () => ({ ok: true }),
      },
    },
  );

  // 第一次失败（例如用户尚未登录 Niuma Bot）
  client.init();
  await setImmediate();
  assert.deepEqual(calls, [{ apiBase: 'http://localhost:4000', url: publicUrl }]);

  // 失败后再次查询状态会自动重试，成功后不再重复请求
  allowOk = true;
  client.getState();
  await setImmediate();
  client.getState();
  await setImmediate();
  assert.equal(calls.length, 2);

  // 退出登录时同步清除
  await client.logout();
  await setImmediate();
  assert.deepEqual(calls[2], { apiBase: 'http://localhost:4000', url: null });
});
