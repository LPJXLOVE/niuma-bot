/**
 * 全局准备：建测试库 → 启动假模型、测试邮件服务器 → 启动 API（自动执行迁移）和 Worker → 创建所有者账号。
 * 全局清理：停进程、删除测试用的云电脑容器和数据卷、停邮件服务器。
 */
import { execSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, openSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { Redis } from 'ioredis';
import { API, serverEnv, T } from './env.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(here, '..');
const logDir = path.join(here, '.logs');
const procs: ChildProcess[] = [];

function start(name: string, cmd: string, args: string[], env: Record<string, string>) {
  mkdirSync(logDir, { recursive: true });
  const out = openSync(path.join(logDir, `${name}.log`), 'w');
  const p = spawn(cmd, args, { cwd: serverDir, env, stdio: ['ignore', out, out] });
  procs.push(p);
  return p;
}

async function waitFor(url: string, ms = 60_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`等待 ${url} 超时，日志见 test/.logs`);
}

function cleanupDocker() {
  const sh = (c: string) => {
    try {
      return execSync(c, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    } catch {
      return '';
    }
  };
  const containers = sh(`docker ps -aq --filter name=${T.sandboxPrefix}-`);
  if (containers) sh(`docker rm -f ${containers.split('\n').join(' ')}`);
  const vols = sh(`docker volume ls -q --filter name=${T.sandboxPrefix}-ws-`);
  if (vols) sh(`docker volume rm ${vols.split('\n').join(' ')}`);
  sh('docker rm -f openbot-test-greenmail');
}

export async function globalSetup() {
  cleanupDocker();
  // 全新的测试数据库（迁移由 API 启动时执行，也就顺带测试了迁移文件）
  const admin = new pg.Client({ connectionString: 'postgres://openbot:openbot@localhost:5433/openbot' });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${T.db} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${T.db}`);
  await admin.end();
  const r = new Redis('redis://localhost:6380/1');
  await r.flushdb();
  r.disconnect();

  execSync(
    `docker run -d --name openbot-test-greenmail -p 127.0.0.1:${T.smtpPort}:3025 -p 127.0.0.1:${T.imapPort}:3143 -e GREENMAIL_OPTS='-Dgreenmail.setup.test.smtp -Dgreenmail.setup.test.imap -Dgreenmail.hostname=0.0.0.0 -Dgreenmail.users=bot:botpass@test.local'  greenmail/standalone:2.1.2`,
    { stdio: 'ignore' },
  );

  const env = serverEnv();
  start('mock-llm', process.execPath, ['scripts/mock-llm.mjs'], { ...env, PORT: String(T.mockPort), HOST: '127.0.0.1' });
  start('mock-telegram', process.execPath, ['--import', 'tsx', 'test/mock-telegram.ts'], { ...env, PORT: String(T.telegramPort) });
  start('mock-feishu', process.execPath, ['--import', 'tsx', 'test/mock-feishu.ts'], { ...env, PORT: String(T.feishuPort) });
  start('api', process.execPath, ['--import', 'tsx', 'src/api.ts'], env);
  await waitFor(`${API}/api/health`);
  start('worker', process.execPath, ['--import', 'tsx', 'src/worker.ts'], env);
  await waitFor(`http://127.0.0.1:${T.mockPort}/v1/models`);
  await waitFor(`http://127.0.0.1:${T.telegramPort}/_test/health`);
  await waitFor(`http://127.0.0.1:${T.feishuPort}/_test/health`);

  const res = await fetch(`${API}/api/auth/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...T.owner, teamName: '测试主团队' }),
  });
  if (!res.ok) throw new Error(`创建所有者失败：${await res.text()}`);
  // 等 worker 就绪（它会打印 started）
  await new Promise((r) => setTimeout(r, 1500));
}

export async function globalTeardown() {
  for (const p of procs) p.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 1000));
  for (const p of procs) if (p.exitCode === null) p.kill('SIGKILL');
  cleanupDocker();
}
