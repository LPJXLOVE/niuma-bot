/**
 * 本机 Agent 可选的模型：
 * - Codex：读取 Codex 自己缓存的模型列表（~/.codex/models_cache.json，只取 Codex 选择器里显示的）和 config.toml 里的默认模型
 * - Claude Code：没有列出模型的命令，提供它支持的别名（自动指向最新版本），默认模型读 ~/.claude/settings.json
 * - Antigravity：执行 `agy models` 读取可用模型（带短时缓存），默认模型读 ~/.gemini/antigravity-cli/settings.json
 * 都可以在界面上手动输入完整的模型名。
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveCommand } from './command.js';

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
    const r = resolveCommand(opts?.command ?? 'agy', ['models']);
    const { stdout } = await run(r.command, r.args, { timeout: 10_000 });
    const models = parseAntigravityModels(stdout);
    if (useCache) agyCache = { at: Date.now(), models };
    return { models, defaultModel };
  } catch {
    return { models: useCache ? (agyCache?.models ?? []) : [], defaultModel };
  }
}
