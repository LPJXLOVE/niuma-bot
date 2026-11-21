/**
 * 判断一次本机 Agent（Codex / Claude Code / Antigravity / ACP）失败是不是因为
 * 「续接的会话 ID 在该 CLI 里已不存在」（会话文件被删、ID 来自别的引擎……）。
 * 这种失败重开一个新会话就能恢复，不应该直接报给用户。
 */
const STALE_PATTERNS = [
  /no conversation found/i, // Claude Code --resume
  /(session|conversation|thread)[^\n]{0,60}(not found|does not exist|doesn't exist|no longer exists|unknown)/i,
  /(not found|unknown|invalid)[^\n]{0,40}(session|conversation|thread)/i,
  /找不到[^\n]{0,20}(会话|对话)|(会话|对话)[^\n]{0,10}(不存在|已失效)/,
];

export function isStaleSessionFailure(o: { resumed: boolean; stderr?: string; failure?: string | null; engine?: string; turns?: number | null }): boolean {
  if (!o.resumed) return false;
  const text = `${o.stderr ?? ''}\n${o.failure ?? ''}`;
  if (STALE_PATTERNS.some((re) => re.test(text))) return true;
  // Claude Code 找不到会话时 result 里没有文字，只有 error_during_execution 且一轮都没跑
  return o.engine === 'claude-code' && /error_during_execution/.test(o.failure ?? '') && (o.turns ?? 0) === 0;
}
