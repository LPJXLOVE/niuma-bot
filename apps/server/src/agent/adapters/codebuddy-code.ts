import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { mcpEnv } from '../../lib/safe-env.js';

export const CODEBUDDY_CODE_COMMAND = 'codebuddy';
export const CODEBUDDY_CODE_ARGS = ['--acp'];
export const CODEBUDDY_CODE_NPM_PACKAGE = '@tencent-ai/codebuddy-code';
export const CODEBUDDY_CODE_INSTALL_CMD = `npm install -g ${CODEBUDDY_CODE_NPM_PACKAGE}`;

export function codebuddyCodeEnv() {
  const env = mcpEnv();
  for (const key of [
    'CODEBUDDY_HOME',
    'CODEBUDDY_API_KEY',
    'CODEBUDDY_BASE_URL',
    'CODEBUDDY_MODEL',
    'CODEBUDDY_BIG_SLOW_MODEL',
    'CODEBUDDY_SMALL_FAST_MODEL',
    'CODEBUDDY_INTERNET_ENVIRONMENT',
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

export interface CodebuddyTurnUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  calls: number;
}

/** 从 CodeBuddy 会话 JSONL 文本中汇总本轮（按 conversationRequestId 或时间戳）token 用量 */
export function parseCodebuddySessionUsage(
  jsonl: string,
  opts: { requestId?: string | null; sinceMs?: number } = {},
): CodebuddyTurnUsage | null {
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let calls = 0;

  for (const rawLine of jsonl.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.role !== 'assistant') continue;
    const pd = entry.providerData ?? {};
    if (opts.requestId) {
      const reqId = pd.conversationRequestId ?? entry._meta?.['codebuddy.ai/conversationRequestId'] ?? entry._meta?.['codebuddy.ai/requestId'];
      if (reqId && reqId !== opts.requestId) continue;
      if (!reqId && typeof opts.sinceMs === 'number' && typeof entry.timestamp === 'number' && entry.timestamp < opts.sinceMs) continue;
    } else if (typeof opts.sinceMs === 'number' && typeof entry.timestamp === 'number' && entry.timestamp < opts.sinceMs) {
      continue;
    }

    const msgUsage = entry.message?.usage ?? {};
    const pdUsage = pd.usage ?? {};
    const raw = pd.rawUsage ?? {};

    const inp = num(msgUsage.input_tokens) || num(pdUsage.inputTokens) || num(raw.prompt_tokens);
    const out = num(msgUsage.output_tokens) || num(pdUsage.outputTokens) || num(raw.completion_tokens);
    const cached = num(raw.cache_read_input_tokens) || num(raw.cached_tokens) || num(raw.prompt_cache_hit_tokens) || num(pdUsage.inputTokensDetails?.[0]?.cached_tokens);
    const reasoning = num(raw.completion_thinking_tokens) || num(raw.completion_tokens_details?.reasoning_tokens) || num(pdUsage.outputTokensDetails?.[0]?.reasoning_tokens);

    if (inp === 0 && out === 0) continue;
    inputTokens += inp;
    cachedInputTokens += cached;
    outputTokens += out;
    reasoningTokens += reasoning;
    calls += 1;
  }

  return calls > 0 ? { inputTokens, cachedInputTokens, outputTokens, reasoningTokens, calls } : null;
}

/**
 * 读取 CodeBuddy ACP 落盘会话记录（~/.codebuddy/projects/<project>/<sessionId>.jsonl）里的精确 token 统计。
 * 原因：codebuddy --acp 的 session/prompt 响应不带 usage 字段，但本地会话 JSONL 记录了每步完整 rawUsage。
 */
export async function readCodebuddyTurnUsage(opts: {
  sessionId: string;
  cwd?: string;
  requestId?: string | null;
  sinceMs?: number;
  home?: string;
}): Promise<CodebuddyTurnUsage | null> {
  if (!opts.sessionId || !/^[A-Za-z0-9._-]+$/.test(opts.sessionId)) return null;
  const base = opts.home || process.env.CODEBUDDY_HOME || path.join(homedir(), '.codebuddy');
  const projectsDir = path.join(base, 'projects');
  const fileName = `${opts.sessionId}.jsonl`;

  const candidates: string[] = [];
  if (opts.cwd) {
    const slug = opts.cwd.replace(/^[/\\]+/, '').replace(/[/\\:]+/g, '-');
    if (slug) candidates.push(path.join(projectsDir, slug, fileName));
  }

  for (const filePath of candidates) {
    try {
      const content = await readFile(filePath, 'utf8');
      return parseCodebuddySessionUsage(content, opts);
    } catch {
      // 未命中直接路径，回退扫描 projects 目录（兼容 /var 与 /private/var 等符号链接差异）
    }
  }

  try {
    const dirs = await readdir(projectsDir, { withFileTypes: true });
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const filePath = path.join(projectsDir, d.name, fileName);
      try {
        const content = await readFile(filePath, 'utf8');
        return parseCodebuddySessionUsage(content, opts);
      } catch {
        // continue
      }
    }
  } catch {
    // projects 目录不存在
  }
  return null;
}
