// 内置 Redis 的正常关闭（SHUTDOWN 命令）：用假的 TCP 服务模拟 Redis 的几种回应
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { redisShutdown } = require('../dist/redis-shutdown.js');

function fakeRedis(onCommand) {
  return new Promise((resolve) => {
    const received = [];
    const server = net.createServer((sock) => sock.on('data', (d) => { received.push(d.toString()); onCommand(sock); }));
    server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, received, close: () => server.close() }));
  });
}

test('Redis 接受关闭（不回复、直接断开）：返回 true，发出的是 RESP 格式的 SHUTDOWN', async () => {
  const r = await fakeRedis((sock) => sock.destroy());
  assert.equal(await redisShutdown(r.port, 2000), true);
  assert.equal(r.received.join(''), '*1\r\n$8\r\nSHUTDOWN\r\n');
  r.close();
});

test('Redis 拒绝关闭（回错误，比如写 RDB 失败）：返回 false，调用方退回强制结束', async () => {
  const r = await fakeRedis((sock) => sock.write('-ERR Errors trying to SHUTDOWN. Check logs.\r\n'));
  assert.equal(await redisShutdown(r.port, 2000), false);
  r.close();
});

test('连不上（Redis 已经退出）：返回 false', async () => {
  const r = await fakeRedis(() => {});
  const port = r.port;
  r.close();
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(await redisShutdown(port, 2000), false);
});

test('一直没有反应：超时返回 false，不会卡住退出', async () => {
  const r = await fakeRedis(() => {});
  const t = Date.now();
  assert.equal(await redisShutdown(r.port, 300), false);
  assert.ok(Date.now() - t < 1500);
  r.close();
});
