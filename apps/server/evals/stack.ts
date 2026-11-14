/** 启动 / 关闭评测用的独立服务（API + Worker + 假模型） */
import { execSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, openSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { Redis } from 'ioredis';
import { API, E, evalEnv } from './env.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(here, '..');
export const logDir = path.join(here, '.logs');
const procs: ChildProcess[] = [];

function start(name: string, args: string[], env: Record<string, string>) {
  mkdirSync(logDir, { recursive: true });
  const out = openSync(path.join(logDir, `${name}.log`), 'w');
  procs.push(spawn(process.execPath, args, { cwd: serverDir, env, stdio: ['ignore', out, out] }));
}

async function waitFor(url: string, ms = 60_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`等待 ${url} 超时，日志见 evals/.logs`);
}

const sh = (c: string) => {
  try {
    return execSync(c, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return '';
  }
};

export function cleanupSandboxes() {
  const cs = sh(`docker ps -aq --filter name=${E.sandboxPrefix}-`);
  if (cs) sh(`docker rm -f ${cs.split('\n').join(' ')}`);
  const vs = sh(`docker volume ls -q --filter name=${E.sandboxPrefix}-ws-`);
  if (vs) sh(`docker volume rm ${vs.split('\n').join(' ')}`);
}

export async function startStack() {
  cleanupSandboxes();
  const admin = new pg.Client({ connectionString: 'postgres://openbot:openbot@localhost:5433/openbot' });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${E.db} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${E.db}`);
  await admin.end();
  const r = new Redis(`redis://localhost:6380/${E.redisDb}`);
  await r.flushdb();
  r.disconnect();

  const env = evalEnv();
  start('mock-llm', ['scripts/mock-llm.mjs'], { ...env, PORT: String(E.mockPort), HOST: '127.0.0.1' });
  start('api', ['--import', 'tsx', 'src/api.ts'], env);
  await waitFor(`${API}/api/health`);
  start('worker', ['--import', 'tsx', 'src/worker.ts'], env);
  await waitFor(`http://127.0.0.1:${E.mockPort}/v1/models`);
  const res = await fetch(`${API}/api/auth/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...E.owner, teamName: '评测' }),
  });
  if (!res.ok) throw new Error(`创建评测账号失败：${await res.text()}`);
  await new Promise((r) => setTimeout(r, 1500));
}

export async function stopStack(keepSandbox = false) {
  for (const p of procs) p.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 1000));
  for (const p of procs) if (p.exitCode === null) p.kill('SIGKILL');
  if (!keepSandbox) cleanupSandboxes();
}
