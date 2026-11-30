import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

/**
 * 从访达 / Dock / 开机自启打开的应用拿不到终端里的 PATH（只有 /usr/bin:/bin:/usr/sbin:/sbin），
 * 于是 npm -g、nvm、volta、bun、~/.local/bin 里装的 codex、claude、agy 都找不到；
 * 即使找到了，它们是 `#!/usr/bin/env node` 脚本，node 也不在 PATH 里，照样跑不起来。
 * 做法和 VS Code 一样：用用户自己的登录 shell 读一次真实的 PATH，读不到再退回常见安装目录。
 */

const MARK = '__NIUMA_PATH__';
const TIMEOUT_MS = 5000;
let cached: string[] | null = null;
let pending: Promise<string[]> | null = null;

function shellCommand(): { shell: string; args: string[]; env: NodeJS.ProcessEnv } {
  const shell = process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
  return {
    shell,
    // -i -l：和打开终端时一样读 .zprofile / .zshrc / .bash_profile；前后加标记，避开 rc 文件自己打印的内容
    args: ['-ilc', `printf '${MARK}%s${MARK}' "$PATH"`],
    // oh-my-zsh 等不要在这里提示更新、检查权限
    env: { ...process.env, DISABLE_AUTO_UPDATE: 'true', ZSH_DISABLE_COMPFIX: 'true' },
  };
}

function parse(stdout: string | null | undefined): string[] {
  const m = stdout ? new RegExp(`${MARK}([\\s\\S]*?)${MARK}`).exec(stdout) : null;
  return m ? m[1].split(':').map((s) => s.trim()).filter(Boolean) : [];
}

function supported(): boolean {
  return process.platform === 'darwin' || process.platform === 'linux';
}

/** 启动时在后台先读好（不阻塞窗口）；之后的 buildSpawnEnv 直接用缓存 */
export function primeLoginShellPath(): Promise<string[]> {
  if (cached) return Promise.resolve(cached);
  if (!supported()) return Promise.resolve((cached = []));
  if (pending) return pending;
  pending = new Promise((resolve) => {
    const { shell, args, env } = shellCommand();
    let out = '';
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(shell, args, { env, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      resolve((cached = []));
      return;
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => (out += d));
    child.on('error', () => {
      clearTimeout(timer);
      resolve((cached = cached ?? []));
    });
    child.on('close', () => {
      clearTimeout(timer);
      resolve((cached = cached ?? parse(out)));
    });
  });
  return pending;
}

/** 同步版本：后台还没读完时直接读一次（只发生在启动后极短时间内就要启动子进程的情况） */
export function loginShellPath(): string[] {
  if (cached) return cached;
  if (!supported()) return (cached = []);
  const { shell, args, env } = shellCommand();
  const r = spawnSync(shell, args, { env, encoding: 'utf8', timeout: TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] });
  return (cached = parse(r.stdout));
}

/** 读不到登录 shell 时的兜底：各种常见的安装位置 */
function fallbackDirs(): string[] {
  const home = os.homedir();
  return [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    `${home}/.local/bin`, // Claude Code、Antigravity 的安装脚本
    `${home}/.npm-global/bin`, // npm -g 自定义前缀
    `${home}/.bun/bin`,
    `${home}/.volta/bin`,
    `${home}/.nodenv/shims`,
    `${home}/.asdf/shims`,
    `${home}/.cargo/bin`,
    // Docker Desktop 的命令行工具
    '/Applications/Docker.app/Contents/Resources/bin',
    `${home}/.docker/bin`,
  ];
}

/** 给子进程用的环境变量：登录 shell 的 PATH 在前，再补常见目录和当前 PATH */
export function buildSpawnEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: '0' };
  if (!supported()) return env;
  const current = (env.PATH ?? '').split(':').filter(Boolean);
  env.PATH = Array.from(new Set([...loginShellPath(), ...fallbackDirs(), ...current])).join(':');
  // Docker Desktop 新版默认不再创建 /var/run/docker.sock，只有 ~/.docker/run/docker.sock
  const userSock = `${os.homedir()}/.docker/run/docker.sock`;
  if (!env.DOCKER_HOST && !fs.existsSync('/var/run/docker.sock') && fs.existsSync(userSock)) env.DOCKER_HOST = `unix://${userSock}`;
  return env;
}
