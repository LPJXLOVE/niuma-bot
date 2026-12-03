import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'smol-toml';
import { dataDir } from './paths.js';

/**
 * OpenBot 自己的 Codex 配置：只在 OpenBot 调用 Codex（codex 引擎的 Bot）时生效，
 * 每项转成一个 `-c 键=值` 参数传给 codex，不会读写用户的 ~/.codex/config.toml。
 * 登录状态和会话记录仍然用 ~/.codex 里的，所以续接对话不受影响。
 */
export function codexConfigPath(): string {
  return process.env.OPENBOT_CODEX_CONFIG ? path.resolve(process.env.OPENBOT_CODEX_CONFIG) : path.join(dataDir, 'codex.toml');
}

export const CODEX_CONFIG_TEMPLATE = `# OpenBot 调用 Codex 时额外使用的配置（只影响 codex 引擎的 Bot）。
# 写法和 ~/.codex/config.toml 一样；每项会变成一个 \`codex -c 键=值\` 参数，
# 不会改动你自己的 ~/.codex/config.toml。改完保存即可，下次运行 Bot 时生效。
#
# 由 OpenBot 按每次运行决定、这里写了也不生效的项：
#   sandbox_mode（Bot 设置里选；回答别的 Bot 时固定只读）、approval_policy、mcp_servers.niuma_bot

# Codex 默认的 workspace-write 沙箱完全不能联网（npm install、pip、curl、git push 都会失败）。
# 这里放开网络；文件写入仍然只限 Bot 的工作目录。
[sandbox_workspace_write]
network_access = true

# 需要让 Bot 写工作目录以外的目录时，在这里列出（绝对路径）：
# writable_roots = ["/Users/you/projects/shared"]
`;

/** OpenBot 每次运行自己设置的项：配置文件不能覆盖 */
const RESERVED = [/^sandbox_mode$/, /^approval_policy$/, /^mcp_servers\.niuma_bot(\.|$)/];

type Loaded = { args: string[]; ignored: string[]; error: string | null; path: string };

/** TOML 值 → `-c` 能解析的 TOML 片段 */
function tomlValue(v: unknown): string {
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return `[${v.map(tomlValue).join(', ')}]`;
  if (v && typeof v === 'object') return `{ ${Object.entries(v).map(([k, x]) => `${tomlKey(k)} = ${tomlValue(x)}`).join(', ')} }`;
  return JSON.stringify(String(v));
}

const tomlKey = (k: string) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));

const isTable = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);

/** 把嵌套表展开成点号路径：{a:{b:1}} → [['a.b', 1]]；数组和其中的表原样作为值 */
function flatten(obj: Record<string, unknown>, prefix = ''): [string, unknown][] {
  return Object.entries(obj).flatMap(([k, v]) => {
    const key = prefix ? `${prefix}.${tomlKey(k)}` : tomlKey(k);
    return isTable(v) && Object.keys(v).length ? flatten(v, key) : [[key, v] as [string, unknown]];
  });
}

export function codexArgsFromToml(text: string): { args: string[]; ignored: string[] } {
  const args: string[] = [];
  const ignored: string[] = [];
  for (const [key, value] of flatten(parse(text) as Record<string, unknown>)) {
    if (RESERVED.some((r) => r.test(key))) {
      ignored.push(key);
      continue;
    }
    args.push('-c', `${key}=${tomlValue(value)}`);
  }
  return { args, ignored };
}

let cache: { key: string; loaded: Loaded } | null = null;

/** 读取（必要时先生成）OpenBot 的 Codex 配置。文件写坏了就用默认值并记录原因，不让 Bot 跑不起来。 */
export function loadCodexConfig(file = codexConfigPath()): Loaded {
  let text: string;
  let key: string;
  try {
    const st = statSync(file);
    key = `${file}:${st.mtimeMs}:${st.size}`;
    if (cache?.key === key) return cache.loaded;
    text = readFileSync(file, 'utf8');
  } catch {
    // 第一次用：生成带说明的默认文件，方便以后直接改
    text = CODEX_CONFIG_TEMPLATE;
    key = `${file}:template`;
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, CODEX_CONFIG_TEMPLATE, { flag: 'wx' });
    } catch {
      /* 只读目录或并发创建：用内置默认值 */
    }
  }
  let loaded: Loaded;
  try {
    loaded = { ...codexArgsFromToml(text), error: null, path: file };
    if (loaded.ignored.length) console.warn(`[codex-config] ${file}: 这些项由 OpenBot 决定，已忽略：${loaded.ignored.join(', ')}`);
  } catch (e) {
    const error = e instanceof Error ? e.message.split('\n')[0] : String(e);
    console.warn(`[codex-config] ${file} 解析失败，改用默认配置：${error}`);
    loaded = { ...codexArgsFromToml(CODEX_CONFIG_TEMPLATE), error, path: file };
  }
  cache = { key, loaded };
  return loaded;
}

export function codexConfigArgs(): string[] {
  return loadCodexConfig().args;
}
