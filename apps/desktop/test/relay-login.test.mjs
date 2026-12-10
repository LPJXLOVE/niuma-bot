import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

const clientFile = new URL('../dist/relay-client.js', import.meta.url);
const require = createRequire(clientFile);

function setup(startPair, pollPair, { directory = '', registration = {}, launchBrowser = async () => {} } = {}) {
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
    localTarget: () => ({ apiBase: 'http://localhost:4000', dataDir: null }),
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
