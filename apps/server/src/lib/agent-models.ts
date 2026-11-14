/**
 * 本机 Agent 可选的模型：
 * - Codex：读取 Codex 自己缓存的模型列表（~/.codex/models_cache.json，只取 Codex 选择器里显示的）和 config.toml 里的默认模型
 * - Claude Code：没有列出模型的命令，提供它支持的别名（自动指向最新版本），默认模型读 ~/.claude/settings.json
 * 都可以在界面上手动输入完整的模型名。
 */
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
