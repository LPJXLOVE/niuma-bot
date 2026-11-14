import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { chat, Client, mockBot, newTeam, sleep, waitRun } from './helpers.js';

/** 模拟浏览器的推送订阅：自己持有密钥，能解开推送内容（RFC 8291 aes128gcm） */
function makeSubscriber() {
  const ecdh = crypto.createECDH('prime256v1');
  const pub = ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  const hmac = (key: Buffer, data: Buffer) => crypto.createHmac('sha256', key).update(data).digest();
  return {
    keys: { p256dh: pub.toString('base64url'), auth: auth.toString('base64url') },
    decrypt(body: Buffer) {
      const salt = body.subarray(0, 16);
      const idlen = body[20];
      const asPub = body.subarray(21, 21 + idlen);
      const ct = body.subarray(21 + idlen);
      const shared = ecdh.computeSecret(asPub);
      const ikm = hmac(hmac(auth, shared), Buffer.concat([Buffer.from('WebPush: info\0'), pub, asPub, Buffer.from([1])])).subarray(0, 32);
      const prk = hmac(salt, ikm);
      const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
      const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
      const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
      d.setAuthTag(ct.subarray(ct.length - 16));
      const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
      return JSON.parse(plain.subarray(0, plain.lastIndexOf(2)).toString('utf8'));
    },
  };
}

describe('系统推送（Web Push）', () => {
  let c: Client, teamId: string, bot: string, server: http.Server, base: string;
  const got: { path: string; headers: http.IncomingHttpHeaders; body: Buffer }[] = [];
  const sub = makeSubscriber();

  before(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (d) => chunks.push(d));
      req.on('end', () => {
        got.push({ path: req.url!, headers: req.headers, body: Buffer.concat(chunks) });
        res.writeHead(req.url!.startsWith('/gone') ? 410 : 201).end();
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as any).port}`;
    ({ c, teamId } = await newTeam('推送测试'));
    bot = (await mockBot(c, { name: '推送助理' })).id;
  });
  after(() => server.close());

  const waitPush = async (n: number) => {
    for (let i = 0; i < 50 && got.length < n; i++) await sleep(200);
    assert.ok(got.length >= n, `只收到 ${got.length} 条推送`);
  };

  it('订阅后，Bot 完成任务时收到加密推送', async () => {
    const { publicKey } = await c.ok('GET', '/api/push/key');
    assert.ok(publicKey.length > 80);
    await c.ok('POST', '/api/push/subscribe', { endpoint: `${base}/ok/1`, keys: sub.keys });
    const t = await c.ok('POST', '/api/push/test');
    assert.equal(t.sent, 1);
    await waitPush(1);
    assert.equal(got[0].headers['content-encoding'], 'aes128gcm');
    assert.match(String(got[0].headers.authorization), new RegExp(`^vapid t=.+, k=${publicKey}$`));
    assert.match(sub.decrypt(got[0].body).body, /系统通知已开启/);

    got.length = 0;
    await waitRun(c, (await chat(c, bot, '你好')).conversationId);
    await waitPush(1);
    const p = sub.decrypt(got[0].body);
    assert.equal(p.title, '推送助理：任务完成');
    assert.equal(p.teamId, teamId);
    assert.match(p.url, new RegExp(`^/b/${bot}\\?c=`));
  });

  it('失效的订阅（410）自动删除；取消订阅后不再推送', async () => {
    await c.ok('POST', '/api/push/subscribe', { endpoint: `${base}/gone/2`, keys: makeSubscriber().keys });
    got.length = 0;
    const r1 = await c.ok('POST', '/api/push/test');
    assert.equal(r1.sent, 2);
    const r2 = await c.ok('POST', '/api/push/test');
    assert.equal(r2.sent, 1, '410 的订阅已经删除');
    await c.ok('POST', '/api/push/unsubscribe', { endpoint: `${base}/ok/1` });
    assert.equal((await c.ok('POST', '/api/push/test')).sent, 0);
  });

  it('参数校验', async () => {
    assert.equal((await c.req('POST', '/api/push/subscribe', { endpoint: 'not a url', keys: sub.keys })).status, 400);
  });
});
