import fs from 'node:fs';
import path from 'node:path';

/**
 * 启动本机 CLI（codex、claude、agy、dsh、ACP 命令……）时把命令名解析成真正能执行的程序。
 *
 * macOS / Linux：原样返回，交给 PATH。
 * Windows：npm 装的 CLI 是 `codex.cmd` 这种包装脚本，Node 不允许不经过 shell 直接执行 .cmd（会报 EINVAL / ENOENT）；
 * 而经过 cmd.exe 又不行：提示词、JSON 配置是作为参数传的，cmd.exe 传不了换行，引号和 % 也会被改写甚至当成命令执行。
 * 所以解析 npm 的包装脚本，找到它实际要运行的 JS 文件，直接用 node 跑；.exe 直接执行；认不出来的 .cmd / .bat 明确报错，不经过 shell。
 */

export interface ResolvedCommand {
  command: string;
  args: string[];
}

export class UnsupportedCommandError extends Error {}

/** 在 PATH 里按 PATHEXT 找命令（Windows）；找不到返回 null */
export function findOnPath(cmd: string, env: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = fileExists): string | null {
  const exts = (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => e.toLowerCase());
  const hasExt = exts.includes(path.win32.extname(cmd).toLowerCase());
  const candidates = (dir: string) => (hasExt ? [path.win32.join(dir, cmd)] : exts.map((e) => path.win32.join(dir, cmd + e)));
  if (/[\\/]/.test(cmd)) {
    for (const c of hasExt ? [cmd] : exts.map((e) => cmd + e)) if (exists(c)) return c;
    return null;
  }
  const dirs = (env.Path ?? env.PATH ?? '').split(';').map((d) => d.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
  for (const dir of dirs) for (const c of candidates(dir)) if (exists(c)) return c;
  return null;
}

/**
 * 解析 npm（cmd-shim）生成的 .cmd：找出它要运行的目标和解释器。
 * 典型内容：`"%_prog%"  "%dp0%\node_modules\@openai\codex\bin\codex.js" %*`，
 * _prog 是同目录的 node.exe 或 PATH 里的 node。目标是 .exe 时没有 _prog，直接运行目标。
 * 匹配规则和 npm 自己的 read-cmd-shim 一致。
 */
export function parseNpmCmdShim(content: string, shimPath: string): { target: string; interpreter: 'node' | null; localNode: string } | null {
  const dir = path.win32.dirname(shimPath);
  const localNode = path.win32.join(dir, 'node.exe');
  // 1) Node.js 自带的 npm.cmd / npx.cmd：SET "NPM_CLI_JS=%~dp0\node_modules\npm\bin\npm-cli.js" + "%NODE_EXE%" "%NPM_CLI_JS%" %*
  const nodeCli = /"%NODE_EXE%"\s+"%(NPM_CLI_JS|NPX_CLI_JS)%"\s+%[*]/i.exec(content);
  if (nodeCli) {
    const varName = nodeCli[1];
    const def = new RegExp(`SET\\s+"?${varName}=%~dp0\\\\?([^"\\r\\n]+)"?`, 'i').exec(content);
    if (def) return { target: path.win32.join(dir, def[1].trim()), interpreter: 'node', localNode };
  }
  // 2) npm（cmd-shim）生成的 CLI 包装脚本
  const m = /"%(?:~dp0|dp0%)\\?([^"]+?)"\s+%[*]/.exec(content);
  if (!m) return null;
  const target = path.win32.join(dir, m[1]);
  if (/\.(exe|com)$/i.test(target)) return { target, interpreter: null, localNode };
  // 只接受 node 作为解释器（_prog=...node.exe / NODE_EXE=...node.exe / node）；python、sh 之类的不处理
  const prog = (/SET\s+"?(?:_prog|NODE_EXE)=([^"\r\n]+)"?/i.exec(content)?.[1] ?? '').trim();
  if (!/(^|\\)node(\.exe)?$/i.test(prog.replace(/%(?:~dp0|dp0%)\\?/i, ''))) return null;
  return { target, interpreter: 'node', localNode };
}

export function resolveCommand(cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; exists?: (p: string) => boolean; read?: (p: string) => string } = {}): ResolvedCommand {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') return { command: cmd, args };
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? fileExists;
  const read = opts.read ?? ((p: string) => fs.readFileSync(p, 'utf8'));

  const found = findOnPath(cmd, env, exists);
  if (!found) return { command: cmd, args }; // 让 spawn 报 ENOENT，调用方已有「没有找到命令」的提示
  const ext = path.win32.extname(found).toLowerCase();
  if (ext === '.exe' || ext === '.com') return { command: found, args };

  const shim = parseNpmCmdShim(read(found), found);
  if (!shim) {
    throw new UnsupportedCommandError(`${found} 不是 npm 生成的 node 命令包装脚本，Niuma Bot 不会经过 cmd.exe 运行它（提示词里的换行、引号会被改写）。请安装这个 CLI 的 .exe 版本，或用 npm 安装。`);
  }
  if (!shim.interpreter) return { command: shim.target, args };
  const node = exists(shim.localNode) ? shim.localNode : findOnPath('node', env, exists) ?? 'node';
  return { command: node, args: [shim.target, ...args] };
}

function fileExists(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Windows 上查命令位置用 where，其他平台用 which */
export const WHICH = process.platform === 'win32' ? 'where' : 'which';
