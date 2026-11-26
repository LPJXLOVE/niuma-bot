/**
 * 便携式上下文交接（Portable Context Handoff）。
 *
 * 借鉴 T3 Code 的 ContextHandoffServiceV2：当用户在对话中途切换引擎或模型
 * （例如 Claude Code ↔ Codex ↔ ACP ↔ 云端模型 API）时，不依赖无法跨引擎迁移的原生 session，
 * 而是从 Niuma Bot 持久化的消息记录中提取紧凑、结构化的工作交接摘要：
 * - 用户请求与助手回复（压缩空白并截断到合理长度）
 * - 执行过的关键命令及成功/失败状态
 * - 修改/创建过的文件路径汇总
 */

export interface HandoffMessageRow {
  seq: number;
  role: 'user' | 'assistant' | 'tool';
  authorBotId?: string | null;
  content: unknown;
}

export interface PortableHandoffOptions {
  botName: string;
  /** 群聊场景下 authorBotId → 成员名称映射，避免把其他成员的发言标成当前 Bot */
  authorNames?: Map<string, string>;
  fromLabel?: string;
  /** 只包含 seq < beforeSeq 的历史消息（通常排除当前刚发出的这条用户消息） */
  beforeSeq?: number;
  /** 可选增量起点：只包含 seq > afterSeq 的消息 */
  afterSeq?: number;
  maxItems?: number;
  maxChars?: number;
}

/** 群聊本机 CLI 会话自动滚动阈值：上轮输入超过 4M tokens 时重开会话并注入摘要，防止长群聊滚雪球膨胀 */
export const GROUP_CLI_SESSION_ROLLOVER_INPUT_TOKENS = 4_000_000;

export function shouldRolloverGroupSession(
  lastInputTokens: number | null | undefined,
  threshold = GROUP_CLI_SESSION_ROLLOVER_INPUT_TOKENS,
): boolean {
  return typeof lastInputTokens === 'number' && Number.isFinite(lastInputTokens) && lastInputTokens >= threshold;
}

const DEFAULT_MAX_ITEMS = 24;
const DEFAULT_MAX_CHARS = 6000;
const ITEM_TEXT_LIMIT = 280;

/** 压缩连续空白并截断到指定长度 */
export function compactHandoffText(raw: string, limit = ITEM_TEXT_LIMIT): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  if (collapsed.length <= limit) return collapsed;
  return `${collapsed.slice(0, Math.max(1, limit - 1)).trimEnd()}…`;
}

function extractText(content: unknown): string {
  const inner = (content as any)?.content ?? content;
  if (typeof inner === 'string') return inner;
  if (!Array.isArray(inner)) return '';
  return inner
    .filter((p: any) => p?.type === 'text' && typeof p.text === 'string')
    .map((p: any) => p.text)
    .join('\n');
}

function extractToolCalls(content: unknown): Array<{ toolCallId: string; toolName: string; input: any }> {
  const inner = (content as any)?.content ?? content;
  if (!Array.isArray(inner)) return [];
  return inner
    .filter((p: any) => p?.type === 'tool-call' && typeof p.toolName === 'string')
    .map((p: any) => ({ toolCallId: String(p.toolCallId ?? ''), toolName: String(p.toolName), input: p.input ?? {} }));
}

function extractToolResults(content: unknown): Array<{ toolCallId: string; isError: boolean }> {
  const inner = (content as any)?.content ?? content;
  if (!Array.isArray(inner)) return [];
  return inner
    .filter((p: any) => p?.type === 'tool-result' && p.toolCallId)
    .map((p: any) => ({
      toolCallId: String(p.toolCallId),
      isError: p.output?.type === 'error-text' || p.isError === true,
    }));
}

function extractEditedPaths(toolName: string, input: any): string[] {
  if (!input || typeof input !== 'object') return [];
  if (toolName === 'edit_files' && Array.isArray(input.changes)) {
    return input.changes.map((c: any) => String(c?.path ?? '')).filter(Boolean);
  }
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'write_file', 'cloud_write_file'].includes(toolName)) {
    const p = input.file_path ?? input.path;
    return p ? [String(p)] : [];
  }
  return [];
}

/** 从对话历史生成便携式上下文交接 Markdown；无有效历史时返回空字符串 */
export function buildPortableHandoff(history: HandoffMessageRow[], opts: PortableHandoffOptions): string {
  const maxItems = opts.maxItems ?? DEFAULT_MAX_ITEMS;
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;

  const eligible = history.filter((m) => {
    if (opts.beforeSeq !== undefined && m.seq >= opts.beforeSeq) return false;
    if (opts.afterSeq !== undefined && m.seq <= opts.afterSeq) return false;
    return true;
  });
  if (!eligible.length) return '';

  // 先建立 toolCallId → 是否失败 的索引
  const toolErrors = new Map<string, boolean>();
  for (const m of eligible) {
    if (m.role === 'tool') {
      for (const r of extractToolResults(m.content)) {
        toolErrors.set(r.toolCallId, r.isError);
      }
    }
  }

  const lines: string[] = [];
  const touchedFiles = new Set<string>();

  for (const m of eligible) {
    if (m.role === 'user') {
      const txt = compactHandoffText(extractText(m.content));
      if (txt) lines.push(`- [用户] ${txt}`);
      continue;
    }

    if (m.role === 'assistant') {
      const speaker = (m.authorBotId && opts.authorNames?.get(m.authorBotId)) || opts.botName;
      const txt = compactHandoffText(extractText(m.content));
      if (txt && !txt.startsWith('⚠️ 任务')) {
        lines.push(`- [${speaker}] ${txt}`);
      }
      for (const tc of extractToolCalls(m.content)) {
        const failed = toolErrors.get(tc.toolCallId) === true;
        const status = failed ? '失败' : '完成';
        if (tc.toolName === 'bash' || tc.toolName === 'cloud_bash') {
          const cmd = compactHandoffText(String(tc.input?.command ?? ''), 140);
          if (cmd) lines.push(`- [命令/${status}] \`${cmd}\``);
        } else {
          const edited = extractEditedPaths(tc.toolName, tc.input);
          if (edited.length) {
            for (const fp of edited) touchedFiles.add(fp);
            lines.push(`- [文件变更/${status}] ${edited.slice(0, 4).join(', ')}${edited.length > 4 ? ` 等 ${edited.length} 个文件` : ''}`);
          }
        }
      }
    }
  }

  if (!lines.length) return '';

  // 从最新记录往前截断，保留最近的关键上下文且不超出字符预算
  const picked: string[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0 && picked.length < maxItems; i--) {
    const line = lines[i];
    if (used + line.length + 1 > maxChars && picked.length > 0) break;
    picked.push(line);
    used += line.length + 1;
  }
  picked.reverse();

  const header = opts.fromLabel
    ? `## 便携式上下文交接（来自 ${opts.fromLabel}）`
    : '## 便携式上下文交接（本对话近期记录）';

  const sections = [
    header,
    '以下是本对话截至目前的精简工作记录（已跨引擎/模型交接），请基于此无缝衔接后续任务，无需重复已完成的工作：',
    picked.join('\n'),
  ];

  if (touchedFiles.size) {
    const fileList = [...touchedFiles].slice(-12);
    sections.push(`涉及文件：${fileList.map((f) => `\`${f}\``).join('、')}`);
  }

  return `\n\n${sections.join('\n')}`;
}
