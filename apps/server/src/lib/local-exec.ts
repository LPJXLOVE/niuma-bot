/**
 * 没有云电脑时，模型 Bot 在本机工作目录里执行命令（目前只在 macOS 上开放）。
 *
 * 审批按「效果落在哪里」判断（policy.ts 的 assessLocalBounded），但审批看不出程序运行起来写到了哪里，
 * 所以每条命令都套在系统沙箱（sandbox-exec）里，由系统兜底：
 * - 写：只能写工作目录和 /tmp（TMPDIR 指到工作目录里；系统的 /var/folders 里有各个应用的缓存，不放开）
 * - 读：家目录里只能读工作目录和工具链（PATH 里的、常见的 nvm / pyenv 等）；数据目录里只能读自己的工作目录
 * - 网络：只能连本机的出口代理，代理按这次对话授权过的域名放行（和云电脑同一个代理：sandbox/egress-proxy.mjs）
 * - 不能打开别的应用（open、osascript、AppleEvent），不能给沙箱外的进程发信号
 * - 环境变量重新给：不带服务端自己的密钥、数据库地址；HOME 和 TMPDIR 指到工作目录里
 *
 * Windows / Linux 没有对应的系统沙箱，不开放（bash 工具不提供）。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { mkdir, realpath } from 'node:fs/promises';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dataDir } from './paths.js';

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const MAX_OUTPUT = 60_000;
const clip = (s: string) => (s.length > MAX_OUTPUT ? s.slice(0, MAX_OUTPUT / 2) + `\n…[已截断 ${s.length - MAX_OUTPUT} 字符]…\n` + s.slice(-MAX_OUTPUT / 2) : s);

/** 这台机器能不能在本机执行命令（有系统沙箱才行）；OPENBOT_LOCAL_EXEC=0 可以关掉 */
export const localExecSupported = () => process.env.OPENBOT_LOCAL_EXEC !== '0' && process.platform === 'darwin' && existsSync(SANDBOX_EXEC);

// ---------------- 沙箱规则 ----------------

/** 家目录里常见的工具链位置（只读）：命令要能找到 node、python、ffmpeg 这些 */
const TOOLCHAIN_DIRS = ['.nvm', '.volta', '.fnm', '.pyenv', '.rbenv', '.cargo', '.rustup', '.bun', '.deno', '.asdf', '.npm-global', '.local/bin', '.local/lib', '.local/nodejs', '.local/share/mise', '.local/share/uv', '.local/share/pnpm', 'Library/Python', 'Library/pnpm', 'go/bin'];

const realOr = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};
const within = (p: string, dir: string) => p === dir || p.startsWith(dir + path.sep);

/**
 * PATH 目录里指向别处的命令（像 ~/.local/bin/ffmpeg → ~/.local/ffmpeg/node_modules/…/ffmpeg）：
 * 目标所在的目录也要能读，不然 bash 连这个命令都找不到。按目录缓存，每个目录最多看 300 个。
 */
const linkTargets = new Map<string, string[]>();
function linkedDirs(dir: string): string[] {
  let hit = linkTargets.get(dir);
  if (!hit) {
    const out = new Set<string>();
    try {
      for (const e of readdirSync(dir, { withFileTypes: true }).slice(0, 300)) {
        if (!e.isSymbolicLink()) continue;
        const target = realOr(path.join(dir, e.name));
        if (target !== path.join(dir, e.name)) out.add(path.dirname(target));
      }
    } catch {}
    hit = [...out];
    linkTargets.set(dir, hit);
  }
  return hit;
}

/** 家目录里允许读的目录：常见工具链 + PATH 里落在家目录下的目录（bin 的上一级也算，像 ~/.local/nodejs/current）+ 它们里面的软链接指向的目录 */
export function toolchainReadDirs(home: string, pathEnv: string): string[] {
  const out = new Set<string>();
  const add = (p: string) => {
    out.add(p);
    out.add(realOr(p));
  };
  for (const d of TOOLCHAIN_DIRS) add(path.join(home, d));
  for (const d of pathEnv.split(path.delimiter).filter(Boolean)) {
    const abs = path.resolve(d);
    if (!within(abs, home) || abs === home) continue;
    add(abs);
    // bin 的上一级（lib、share 在那里）；但不放开 ~ 本身和 ~/.local 这种大目录
    const parent = path.dirname(abs);
    if (path.basename(abs) === 'bin' && path.relative(home, parent).split(path.sep).length >= 2) add(parent);
    for (const t of linkedDirs(abs)) add(t);
  }
  return [...out].filter((p) => within(p, home) && p !== home);
}

const q = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** 生成 sandbox-exec 的规则（后面的规则优先） */
export function sandboxProfile(opts: { root: string; home: string; dataDir: string; proxyPort: number; readDirs: string[] }) {
  const { root, home, proxyPort, readDirs } = opts;
  const data = realOr(opts.dataDir);
  return [
    '(version 1)',
    '(allow default)',
    // 写：工作目录、临时目录、几个设备文件
    '(deny file-write*)',
    `(allow file-write* (subpath ${q(root)}) (subpath "/private/tmp") (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper") (regex #"^/dev/fd/") (regex #"^/dev/ttys"))`,
    // 系统自带的 python3 / git 是 xcrun 转发的，会往系统临时目录写一个缓存文件；只放开这一种
    '(allow file-write* (regex #"^/private/var/folders/[^/]+/[^/]+/T/xcrun_db"))',
    // 读：家目录和数据目录（别的 Bot、上传的附件、快照）都不让读，再放开工作目录和工具链
    `(deny file-read* (subpath ${q(home)}) (subpath ${q(data)}))`,
    `(allow file-read* (literal ${q(home)}) (subpath ${q(root)})${readDirs.map((d) => ` (subpath ${q(d)})`).join('')})`,
    // 网络：只能连出口代理；可以在本机监听端口（自己起的服务连不上，这是已知限制）
    '(deny network*)',
    `(allow network-outbound (remote ip "localhost:${proxyPort}"))`,
    '(allow network-bind (local ip "localhost:*"))',
    '(allow network-inbound (local ip "localhost:*"))',
    // 不能操作别的应用、不能给沙箱外的进程发信号
    '(deny appleevent-send)',
    '(deny process-exec (literal "/usr/bin/open") (literal "/usr/bin/osascript") (literal "/usr/bin/shortcuts"))',
    '(deny signal)',
    '(allow signal (target same-sandbox))',
  ].join('\n');
}

// ---------------- 出口代理（每个 worker 进程一个） ----------------

type EgressProxy = { setPolicy(key: string, hosts: string[]): void; takeBlocked(key: string): string[]; envFor(key: string, port: number): Record<string, string> };
let proxy: Promise<{ api: EgressProxy; port: number; server: Server }> | null = null;

function egressProxy() {
  if (!proxy) {
    proxy = (async () => {
      // 和云电脑里的是同一份代码（安装包里也带着 sandbox/ 目录）
      const here = path.dirname(fileURLToPath(import.meta.url));
      const mod = await import(pathToFileURL(path.resolve(here, '../../../../sandbox/egress-proxy.mjs')).href);
      const api = mod.createEgressProxy({ secret: randomBytes(32).toString('hex') });
      const server: Server = api.server;
      await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', () => resolve()));
      server.unref();
      return { api, server, port: (server.address() as { port: number }).port };
    })().catch((e) => {
      proxy = null;
      throw e;
    });
  }
  return proxy;
}

// ---------------- 执行 ----------------

/** 运行 tag → 它启动的进程组（用户点「停止」时连后台进程一起结束） */
const groups = new Map<string, Set<number>>();
const running = new Map<string, Set<ChildProcess & { stoppedByUser?: boolean }>>();
let seq = 0;

const killGroup = (pid: number) => {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {}
};

/** 命令的环境变量：只给需要的，不继承服务端的（里面有数据库地址、密钥） */
function commandEnv(root: string, extra: Record<string, string>) {
  const base: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: path.join(root, '.home'),
    TMPDIR: path.join(root, '.tmp'),
    LANG: process.env.LANG || 'en_US.UTF-8',
    TERM: 'dumb',
    USER: process.env.USER ?? '',
    OPENBOT_WORKDIR: root,
    // 和云电脑里一致：私有文件放这里
    OPENBOT_PRIVATE_DIR: root,
  };
  return { ...base, ...extra };
}

export interface LocalExecResult { exitCode: number | null; timedOut: boolean; stopped?: true; stdout: string; stderr: string; egressBlocked?: string[] }

export async function localExec(opts: { root: string; command: string; cwd?: string; timeoutMs?: number; env?: Record<string, string>; tag?: string; egress: string[] }): Promise<LocalExecResult> {
  if (!localExecSupported()) throw new Error('这台电脑不支持在本机执行命令');
  await mkdir(opts.root, { recursive: true });
  const root = await realpath(opts.root);
  await mkdir(path.join(root, '.home'), { recursive: true });
  await mkdir(path.join(root, '.tmp'), { recursive: true });
  const { mapLocalPath } = await import('./workspace.js');
  const cwd = mapLocalPath(root, opts.cwd ?? '.');
  await mkdir(cwd, { recursive: true });

  const { api, port } = await egressProxy();
  const key = `${opts.tag ?? 'cmd'}~${++seq}`;
  api.setPolicy(key, opts.egress);
  const home = realOr(os.homedir());
  const profile = sandboxProfile({ root, home, dataDir, proxyPort: port, readDirs: toolchainReadDirs(home, process.env.PATH ?? '') });
  const env = commandEnv(root, { ...(opts.env ?? {}), ...api.envFor(key, port) });
  const timeoutMs = opts.timeoutMs ?? 120_000;

  return new Promise((resolve) => {
    // detached：自成一个进程组，结束时能连带它启动的后台进程
    const child: ChildProcess & { stoppedByUser?: boolean } = spawn(SANDBOX_EXEC, ['-p', profile, '/bin/bash', '-c', opts.command], { cwd, env, detached: true });
    const tag = opts.tag;
    if (tag && child.pid) {
      if (!groups.has(tag)) groups.set(tag, new Set());
      groups.get(tag)!.add(child.pid);
      if (!running.has(tag)) running.set(tag, new Set());
      running.get(tag)!.add(child);
    }
    let stdout = '', stderr = '', timedOut = false, done = false, exitCode: number | null = null;
    let grace: NodeJS.Timeout | undefined;
    child.stdout?.on('data', (d) => (stdout += d));
    child.stderr?.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) killGroup(child.pid);
    }, timeoutMs);
    const finish = (code: number | null = exitCode) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(grace);
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (tag) running.get(tag)?.delete(child);
      const blocked = api.takeBlocked(key);
      resolve({ exitCode: code, timedOut, ...(child.stoppedByUser ? { stopped: true as const } : {}), stdout: clip(stdout), stderr: clip(stderr), ...(blocked.length ? { egressBlocked: blocked } : {}) });
    };
    child.on('error', (e) => {
      stderr += String(e?.message ?? e);
      finish(null);
    });
    // bash 退出后再等一会儿收完输出就返回：后台进程可能一直拿着输出管道
    child.on('exit', (code) => {
      exitCode = code;
      grace = setTimeout(() => finish(), 300);
    });
    child.on('close', (code) => finish(code));
  });
}

/** 结束一次运行在本机启动的所有命令（包括后台进程） */
export function localExecKill(tag: string) {
  for (const c of running.get(tag) ?? []) c.stoppedByUser = true;
  let killed = 0;
  for (const pid of groups.get(tag) ?? []) {
    killGroup(pid);
    killed++;
  }
  groups.delete(tag);
  running.delete(tag);
  return { killed };
}
