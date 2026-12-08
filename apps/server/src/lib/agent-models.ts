/**
 * 本机 Agent 可选的模型：
 * - Codex：读取 Codex 自己缓存的模型列表（~/.codex/models_cache.json，只取 Codex 选择器里显示的）和 config.toml 里的默认模型
 * - Claude Code：没有列出模型的命令，提供它支持的别名（自动指向最新版本），默认模型读 ~/.claude/settings.json
 * - Antigravity：执行 `agy models` 读取可用模型（带短时缓存），默认模型读 ~/.gemini/antigravity-cli/settings.json
 * 都可以在界面上手动输入完整的模型名。
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';
import { resolveCommand } from './command.js';
import { expandedProcessEnv } from './safe-env.js';

const run = promisify(execFile);

export interface AgentModel { id: string; name: string; description: string }
export interface AgentModels { models: AgentModel[]; defaultModel: string | null }

const read = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8') : null);

export function codexModels(home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')): AgentModels {
  let models: AgentModel[] = [];
  try {
    const cache = JSON.parse(read(path.join(home, 'models_cache.json')) ?? '{}');
    models = (Array.isArray(cache.models) ? cache.models : [])
      .filter((m: any) => m?.slug && m.visibility !== 'hide')
      .map((m: any) => ({ id: String(m.slug), name: String(m.display_name ?? m.slug), description: String(m.description ?? '') }));
  } catch {}
  const toml = read(path.join(home, 'config.toml')) ?? '';
  // 只看顶层的 model = "..."（[profiles.x] 等小节里的不算）
  const top = toml.split(/^\s*\[/m)[0];
  const defaultModel = top.match(/^\s*model\s*=\s*"([^"]+)"/m)?.[1] ?? null;
  return { models, defaultModel };
}

const CLAUDE_ALIASES: AgentModel[] = [
  { id: 'fable', name: 'Fable', description: '最新、最强的模型，适合最难的任务' },
  { id: 'opus', name: 'Opus', description: '能力很强，适合复杂的编程和推理' },
  { id: 'sonnet', name: 'Sonnet', description: '速度和能力均衡，适合日常任务' },
  { id: 'haiku', name: 'Haiku', description: '最快、最省，适合简单任务' },
];

export function claudeModels(home = os.homedir()): AgentModels {
  let defaultModel: string | null = null;
  try {
    defaultModel = JSON.parse(read(path.join(home, '.claude', 'settings.json')) ?? '{}').model ?? null;
  } catch {}
  return { models: CLAUDE_ALIASES, defaultModel };
}

/** 解析 `agy models` 的输出（每行 `<slug>\t<display name>`） */
export function parseAntigravityModels(stdout: string): AgentModel[] {
  const seen = new Set<string>();
  const models: AgentModel[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || !line.includes('\t')) continue;
    const [id, ...rest] = line.split('\t');
    const slug = id.trim();
    const name = rest.join('\t').trim();
    if (!slug || !/^[A-Za-z0-9._:-]+$/.test(slug) || seen.has(slug)) continue;
    seen.add(slug);
    models.push({ id: slug, name: name || slug, description: '' });
  }
  return models;
}

let agyCache: { at: number; models: AgentModel[] } | null = null;
const AGY_CACHE_TTL = 60_000;

export async function antigravityModels(opts?: { home?: string; command?: string; skipCli?: boolean }): Promise<AgentModels> {
  const home = opts?.home ?? os.homedir();
  let defaultModel: string | null = null;
  try {
    defaultModel = JSON.parse(read(path.join(home, '.gemini', 'antigravity-cli', 'settings.json')) ?? '{}').model ?? null;
  } catch {}

  if (opts?.skipCli) return { models: [], defaultModel };

  const useCache = !opts?.command;
  if (useCache && agyCache && Date.now() - agyCache.at < AGY_CACHE_TTL) {
    return { models: agyCache.models, defaultModel };
  }
  try {
    const env = expandedProcessEnv();
    const r = resolveCommand(opts?.command ?? 'agy', ['models'], { env });
    const { stdout } = await run(r.command, r.args, { timeout: 10_000, env });
    const models = parseAntigravityModels(stdout);
    if (useCache) agyCache = { at: Date.now(), models };
    return { models, defaultModel };
  } catch {
    return { models: useCache ? (agyCache?.models ?? []) : [], defaultModel };
  }
}

/** 从 `codebuddy --help` 兜底解析支持的模型 ID 列表 */
export function parseCodebuddyHelpModels(stdout: string): AgentModel[] {
  const m = stdout.match(/Currently supported:\s*\(([^)]+)\)/i);
  if (!m) return [];
  const seen = new Set<string>();
  const models: AgentModel[] = [];
  for (const raw of m[1].split(',')) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, name: id, description: '' });
  }
  return models;
}

let codebuddyCache: { at: number; result: AgentModels } | null = null;
const CODEBUDDY_CACHE_TTL = 60_000;

async function fetchCodebuddyAcpModels(command: string, env: NodeJS.ProcessEnv): Promise<AgentModels | null> {
  const r = resolveCommand(command, ['--acp'], { env });
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: AgentModels | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rl.close();
      try { child.kill('SIGTERM'); } catch {}
      resolve(val);
    };

    const child = spawn(r.command, r.args, { env, stdio: ['pipe', 'pipe', 'ignore'] });
    const rl = readline.createInterface({ input: child.stdout });
    const timer = setTimeout(() => finish(null), 10_000);

    child.on('error', () => finish(null));
    child.on('exit', () => finish(null));

    rl.on('line', (line) => {
      let msg: any;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg?.id === 1 && msg?.result) {
        child.stdin.write(JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'session/new',
          params: { cwd: os.tmpdir(), mcpServers: [] },
        }) + '\n');
      } else if (msg?.id === 2) {
        const info = msg?.result?.models;
        const rawList = Array.isArray(info?.availableModels) ? info.availableModels : [];
        const models: AgentModel[] = rawList
          .filter((item: any) => item?.modelId)
          .map((item: any) => ({
            id: String(item.modelId),
            name: String(item.name || item.modelId),
            description: String(item.description ?? ''),
          }));
        const defaultModel = typeof info?.currentModelId === 'string' && info.currentModelId ? info.currentModelId : null;
        finish(models.length ? { models, defaultModel } : null);
      }
    });

    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1, clientCapabilities: {} },
    }) + '\n');
  });
}

/**
 * 读取 CodeBuddy Code 可用模型与默认模型（带 60s 缓存）：
 * 优先通过 `codebuddy --acp` 的 `session/new` 获取完整模型列表（含名称、积分倍率与当前默认模型），
 * 失败时兜底解析 `codebuddy --help`。
 */
export async function codebuddyModels(opts?: { command?: string }): Promise<AgentModels> {
  const useCache = !opts?.command;
  if (useCache && codebuddyCache && Date.now() - codebuddyCache.at < CODEBUDDY_CACHE_TTL) {
    return codebuddyCache.result;
  }
  const command = opts?.command ?? 'codebuddy';
  const env = expandedProcessEnv();
  const fromAcp = await fetchCodebuddyAcpModels(command, env).catch(() => null);
  if (fromAcp && fromAcp.models.length > 0) {
    if (useCache) codebuddyCache = { at: Date.now(), result: fromAcp };
    return fromAcp;
  }
  try {
    const r = resolveCommand(command, ['--help'], { env });
    const { stdout } = await run(r.command, r.args, { timeout: 10_000, env });
    const models = parseCodebuddyHelpModels(stdout);
    const result: AgentModels = { models, defaultModel: models[0]?.id ?? null };
    if (useCache && models.length > 0) codebuddyCache = { at: Date.now(), result };
    return result;
  } catch {
    return useCache && codebuddyCache ? codebuddyCache.result : { models: [], defaultModel: null };
  }
}
