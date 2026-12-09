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
  const entries: any[] = [];
  for (const rawLine of jsonl.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      continue;
    }
  }

  const aggregate = (filter: { requestId?: string | null; sinceMs?: number }): CodebuddyTurnUsage | null => {
    let inputTokens = 0;
    let cachedInputTokens = 0;
    let outputTokens = 0;
    let reasoningTokens = 0;
    let calls = 0;
    const seenSteps = new Set<string>();

    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      // CodeBuddy 会把每次模型调用的 usage 挂在该步最后一条输出记录上：
      // 纯文本收尾时是 type:"message", role:"assistant"；触发工具调用时是 type:"function_call"（无 role 字段）
      if (entry.role === 'user' || entry.type === 'context-usage') continue;

      const pd = entry.providerData ?? {};
      if (filter.requestId) {
        const reqId = pd.conversationRequestId ?? entry._meta?.['codebuddy.ai/conversationRequestId'] ?? entry._meta?.['codebuddy.ai/requestId'];
        if (reqId && reqId !== filter.requestId) continue;
        if (!reqId && typeof filter.sinceMs === 'number' && typeof entry.timestamp === 'number' && entry.timestamp < filter.sinceMs) continue;
      } else if (typeof filter.sinceMs === 'number' && typeof entry.timestamp === 'number' && entry.timestamp < filter.sinceMs) {
        continue;
      }

      const msgUsage = entry.message?.usage ?? {};
      const pdUsage = pd.usage ?? {};
      const raw = pd.rawUsage ?? {};

      const inp = num(msgUsage.input_tokens) || num(pdUsage.inputTokens) || num(raw.prompt_tokens);
      const out = num(msgUsage.output_tokens) || num(pdUsage.outputTokens) || num(raw.completion_tokens);
      const cached =
        num(msgUsage.cache_read_input_tokens) ||
        num(raw.cache_read_input_tokens) ||
        num(raw.cached_tokens) ||
        num(raw.prompt_cache_hit_tokens) ||
        num(raw.prompt_tokens_details?.cached_tokens) ||
        num(pdUsage.inputTokensDetails?.[0]?.cached_tokens);
      const reasoning =
        num(raw.completion_thinking_tokens) ||
        num(raw.completion_tokens_details?.reasoning_tokens) ||
        num(pdUsage.outputTokensDetails?.[0]?.reasoning_tokens);

      if (inp === 0 && out === 0) continue;

      const stepKey = typeof pd.messageId === 'string' && pd.messageId
        ? `msg:${pd.messageId}`
        : pd.conversationRequestId && pd.stepSeq != null
          ? `step:${pd.conversationRequestId}:${pd.stepSeq}`
          : null;
      if (stepKey) {
        if (seenSteps.has(stepKey)) continue;
        seenSteps.add(stepKey);
      }

      inputTokens += inp;
      cachedInputTokens += cached;
      outputTokens += out;
      reasoningTokens += reasoning;
      calls += 1;
    }

    return calls > 0 ? { inputTokens, cachedInputTokens, outputTokens, reasoningTokens, calls } : null;
  };

  const byReq = aggregate(opts);
  if (byReq) return byReq;
  // 若 ACP _meta 返回的 requestId 字段与 JSONL 内的 conversationRequestId 不一致，回退按时间戳窗口汇总
  if (opts.requestId && typeof opts.sinceMs === 'number') {
    return aggregate({ sinceMs: opts.sinceMs });
  }
  return null;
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
