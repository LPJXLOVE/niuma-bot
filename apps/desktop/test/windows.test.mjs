// Windows 相关的纯逻辑：端口占用查询（netstat 输出解析）。在 macOS / Linux 上也能跑。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseNetstatListener, EMBEDDED_PG_PORT, EMBEDDED_REDIS_PORT } = require('../dist/local-services.js');
const { BUNDLED_PORTS } = require('../dist/ports.js');

const NETSTAT = `
Active Connections

  Proto  Local Address          Foreign Address        State           PID
  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1032
  TCP    127.0.0.1:38930        0.0.0.0:0              LISTENING       7420
  TCP    127.0.0.1:38930        127.0.0.1:51123        ESTABLISHED     7420
  TCP    127.0.0.1:51123        127.0.0.1:38930        ESTABLISHED     9100
  TCP    127.0.0.1:138940       0.0.0.0:0              LISTENING       5555
  TCP    [::]:54329             [::]:0                 LISTENING       3300
`.replace(/\n/g, '\r\n');

test('netstat：找到监听这个端口的进程号', () => {
  assert.equal(parseNetstatListener(NETSTAT, 38930), 7420);
  assert.equal(parseNetstatListener(NETSTAT, 54329), 3300);
});

test('netstat：只看 LISTENING，不把连到这个端口的客户端当成占用者；端口号不能只匹配后缀', () => {
  assert.equal(parseNetstatListener(NETSTAT, 51123), null);
  assert.equal(parseNetstatListener(NETSTAT, 38940), null);
});

test('内置服务端口都在 Windows 动态端口段（49152–65535）之外，避开 Hyper-V / WSL2 预留', () => {
  for (const p of [EMBEDDED_PG_PORT, EMBEDDED_REDIS_PORT, BUNDLED_PORTS.web, BUNDLED_PORTS.api]) {
    assert.ok(p >= 1024 && p < 49152, `端口 ${p} 落在 Windows 动态端口段`);
  }
  assert.equal(new Set([EMBEDDED_PG_PORT, EMBEDDED_REDIS_PORT, BUNDLED_PORTS.web, BUNDLED_PORTS.api]).size, 4);
});
