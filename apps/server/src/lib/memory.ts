/**
 * 长期记忆：分类 + 索引。
 *
 * 记忆分四类（对应不同的用途和写法）：
 *   user      关于用户本人：身份、角色、偏好、擅长什么
 *   feedback  用户对做法的纠正或确认：写成规则，带上原因和什么时候适用
 *   project   进行中的工作、目标、约束、截止时间（相对日期要换成绝对日期）
 *   reference 外部资源的指针：链接、看板、文档、联系人在哪
 *
 * 放进提示词的方式：不再把所有记忆全文塞进去。
 *   - 行为类（user / feedback）优先全文放入，直到用完字数预算
 *   - 放不下的只放「类型 + 标题」的索引，需要时 Bot 用 recall 工具按 id 或关键词读正文
 * 这样记忆再多也不会悄悄丢掉旧的，提示词也不会越来越贵。
 */
export const MEMORY_KINDS = ['user', 'feedback', 'project', 'reference'] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export const KIND_LABEL: Record<MemoryKind, string> = { user: '关于用户', feedback: '做法反馈', project: '项目进展', reference: '外部资源' };

export const isKind = (x: unknown): x is MemoryKind => typeof x === 'string' && (MEMORY_KINDS as readonly string[]).includes(x);

export interface MemoryRow {
  id: string;
  content: string;
  title?: string | null;
  kind?: string | null;
  updatedAt?: Date | string | null;
}

export const MAX_TITLE = 40;
export const MAX_CONTENT = 500;
/** 全文放进提示词的字数预算 */
export const INLINE_BUDGET = 3000;
/** 提示词里最多列出多少条索引 */
export const MAX_INDEX = 150;

/** 标题：优先用写入时给的，没有就取正文开头 */
export function titleOf(m: Pick<MemoryRow, 'content' | 'title'>): string {
  const t = (m.title ?? '').trim() || m.content.replace(/\s+/g, ' ').trim();
  return t.length > MAX_TITLE ? `${t.slice(0, MAX_TITLE)}…` : t;
}

const PRIORITY: Record<string, number> = { feedback: 0, user: 1, project: 2, reference: 3 };
const rank = (m: MemoryRow) => PRIORITY[m.kind ?? ''] ?? 1; // 旧数据（无类型）按「关于用户」处理
const time = (m: MemoryRow) => (m.updatedAt ? +new Date(m.updatedAt) : 0);

/** 哪些全文放入，哪些只放索引 */
export function splitMemories(all: MemoryRow[], budget = INLINE_BUDGET): { inline: MemoryRow[]; indexed: MemoryRow[] } {
  const sorted = [...all].sort((a, b) => rank(a) - rank(b) || time(b) - time(a));
  const inline: MemoryRow[] = [];
  const indexed: MemoryRow[] = [];
  let used = 0;
  for (const m of sorted) {
    if (indexed.length === 0 && used + m.content.length <= budget) {
      inline.push(m);
      used += m.content.length;
    } else indexed.push(m);
  }
  // 全文部分保持「最近更新在前」，读起来更自然
  inline.sort((a, b) => time(b) - time(a));
  indexed.sort((a, b) => time(b) - time(a));
  return { inline, indexed };
}

const tag = (m: MemoryRow) => (isKind(m.kind) ? `[${KIND_LABEL[m.kind]}] ` : '');

/** 提示词里的「长期记忆」一节；没有记忆返回空串 */
export function renderMemories(all: MemoryRow[]): string {
  if (!all.length) return '';
  const { inline, indexed } = splitMemories(all);
  const parts = [`## 你的长期记忆（可用 forget 删除过时的条目）\n${inline.map((m) => `- (${m.id}) ${tag(m)}${m.content}`).join('\n') || '（正文放不下，见下面的索引）'}`];
  if (indexed.length) {
    const shown = indexed.slice(0, MAX_INDEX);
    parts.push(
      `### 更多记忆（只列标题；任务可能用到时，先用 recall 按 id 或关键词读正文，再动手）\n${shown.map((m) => `- (${m.id}) ${tag(m)}${titleOf(m)}`).join('\n')}${indexed.length > shown.length ? `\n- …还有 ${indexed.length - shown.length} 条，用 recall 的 query 搜索` : ''}`,
    );
  }
  return parts.join('\n\n');
}

/** 按关键词搜索：每个词命中标题或正文就加分，标题命中权重更高 */
export function searchMemories<T extends MemoryRow>(all: T[], query: string, limit = 8): T[] {
  const words = query.toLowerCase().split(/[\s,，、;；]+/).filter(Boolean);
  if (!words.length) return [];
  return all
    .map((m) => {
      const title = (m.title ?? '').toLowerCase();
      const body = m.content.toLowerCase();
      const score = words.reduce((n, w) => n + (title.includes(w) ? 3 : 0) + (body.includes(w) ? 1 : 0), 0);
      return { m, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || time(b.m) - time(a.m))
    .slice(0, limit)
    .map((x) => x.m);
}

/** remember / 复盘 / 手动添加共用的清理 */
export function cleanMemory(input: { content?: unknown; title?: unknown; kind?: unknown }): { content: string; title: string | null; kind: MemoryKind | null } | null {
  const content = typeof input.content === 'string' ? input.content.trim().slice(0, MAX_CONTENT) : '';
  if (!content) return null;
  const title = typeof input.title === 'string' ? input.title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE) : '';
  return { content, title: title || null, kind: isKind(input.kind) ? input.kind : null };
}

/** 写进记忆之前挡掉明显不该存的：密钥、验证码这类 */
const SENSITIVE = /(?:sk-[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:密码|password|passwd|验证码|token|secret)\s*[:：=是为]\s*\S{4,})/i;
export const looksSensitive = (text: string) => SENSITIVE.test(text);
