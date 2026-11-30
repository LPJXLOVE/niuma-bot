// 从访达打开的应用拿不到终端的 PATH：桌面端用登录 shell 读一次真实 PATH（shell-env.ts）。
// 每个用例在单独的子进程里跑（模块里有缓存），用假的 shell 模拟各种情况。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'shell-env.js');
const skip = process.platform === 'win32' ? 'Windows 不读登录 shell' : false;

function fakeShell(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'niuma-shell-'));
  const file = path.join(dir, 'sh');
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

/** 在「从访达打开」的环境（PATH 只有系统目录）里调用 buildSpawnEnv，返回 PATH 列表和用时 */
function spawnEnvWith(shell) {
  const code = `const t=Date.now();const p=require(${JSON.stringify(dist)}).buildSpawnEnv().PATH;console.log(JSON.stringify({path:p.split(':'),ms:Date.now()-t}))`;
  const r = spawnSync(process.execPath, ['-e', code], {
    env: { HOME: os.homedir(), SHELL: shell, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('用登录 shell 的 PATH，并排在最前面', { skip }, () => {
  const { path: p } = spawnEnvWith(fakeShell(`printf '__NIUMA_PATH__%s__NIUMA_PATH__' "/fake/npm-global/bin:/fake/node/bin"`));
  assert.deepEqual(p.slice(0, 2), ['/fake/npm-global/bin', '/fake/node/bin']);
  assert.ok(p.includes('/usr/bin'), '原来的系统目录还在');
});

test('rc 文件打印的欢迎语、提示不会混进 PATH', { skip }, () => {
  const { path: p } = spawnEnvWith(fakeShell(`echo "Welcome! 今日提示: a:b:c"\nprintf '__NIUMA_PATH__%s__NIUMA_PATH__' "/fake/bin"\necho "bye:x"`));
  assert.equal(p[0], '/fake/bin');
  assert.ok(!p.some((d) => d.includes('Welcome') || d.includes('bye')));
});

test('shell 读不出来时退回常见安装目录（~/.local/bin、~/.npm-global/bin 等）', { skip }, () => {
  const { path: p } = spawnEnvWith(fakeShell('exit 1'));
  assert.ok(p.includes(path.join(os.homedir(), '.local/bin')));
  assert.ok(p.includes(path.join(os.homedir(), '.npm-global/bin')));
  assert.ok(p.includes('/usr/bin'));
});

test('shell 卡住时不会一直等：超时后退回常见目录', { skip }, () => {
  const { path: p, ms } = spawnEnvWith(fakeShell('sleep 30'));
  assert.ok(ms < 8000, `等了 ${ms}ms`);
  assert.ok(p.includes(path.join(os.homedir(), '.local/bin')));
});
