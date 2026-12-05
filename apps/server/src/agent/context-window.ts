/**
 * 上下文窗口：运行中的上下文不能撑满模型窗口。
 *
 * 真实案例（2026-12-05，抖音发布任务，本地 Ollama qwen4:35b-a3b，窗口 32768）：
 * 53 个工具定义 + 系统提示一开始就占 1.5 万，每次浏览器操作再加 1～3 千，十几步后输入到 32711、32742，
 * 剩下的空间只够生成一两句话，Ollama 以 finish_reason=length 收尾——没有工具调用。
 * 表面上看是「说了要做下一步，却没做」，其实是被截断。三次「提前停止」最后一步的输入全部贴着窗口上限。
 *
 * 所以两件事：
 * 1. 被截断（finishReason = length）不是正常结束，要如实标记为失败，并记下窗口大小（isTruncated / truncationMessage / learnedWindow）。
 * 2. 接近窗口时提前把较早的工具输出截短，腾出空间（compactForWindow）。
 */
/** 上一步的输入超过窗口的这个比例，开始截短较早的工具输出 */
export const COMPACT_AT = 0.7;
/** 触发后只留最近几条工具结果完整，其余截到 COMPACT_LIMIT 字符 */
export const COMPACT_KEEP = 1;
export const COMPACT_LIMIT = 200;

const MARK = '较早的工具输出已截断，为腾出上下文窗口';

/** 报错类结果的原因常出现在很靠后的位置（browser_run 的入参校验错误在第 380～680 个字符），截断后保留这一小段 */
export const COMPACT_REASON_LIMIT = 160;
const REASON_RE = /"(?:error|message|stderr|reason)"\s*:\s*"((?:[^"\\]|\\.){8,}?)"/;

/**
 * 截断一条工具结果时，如果它是报错、而报错原因落在保留的开头之外，把原因补在后面。
 * 回放数据（120 条大于 320 字符的报错结果）：原因在前 200 字符内 83 条，不在 12 条，其余没有这类字段。
 * 不是整条保留，那样每条要多占约 1.3k 字符；也不按工具名排除：需要人决定的几类工具结果最大只有 248 字符，本来就不会被截。
 */
export function errorReasonBeyond(s: string, limit: number): string | null {
  const m = REASON_RE.exec(s);
  if (!m || m.index + m[0].length <= limit) return null;
  const reason = m[1].replace(/\\n/g, ' ').slice(0, COMPACT_REASON_LIMIT);
  return reason;
}

export function isTruncated(finishReason: string | undefined | null): boolean {
  return finishReason === 'length';
}

export function truncationMessage(usage: { inputTokens?: number; outputTokens?: number } | undefined, window: number | null): string {
  const used = usage?.inputTokens != null ? `，这一步输入 ${usage.inputTokens} + 输出 ${usage.outputTokens ?? 0} token` : '';
  const win = window ? `（已知窗口 ${window}）` : '';
  return `模型的输出被截断（finish_reason=length）${used}${win}：多半是上下文窗口已满。可以在 Bot 设置里换用窗口更大的模型，或把任务拆小后重试。`;
}

/** 从一次被截断的响应推断窗口：输入很大、输出只有寥寥几个 token，说明是被窗口挡住而不是输出长度上限 */
export function learnedWindow(usage: { inputTokens?: number; outputTokens?: number } | undefined): number | null {
  const i = usage?.inputTokens ?? 0;
  const o = usage?.outputTokens ?? 0;
  if (i < 4096 || o > 512) return null;
  return i + o + 1;
}

/** 已经折叠过的结果：折叠结果会随消息带到后面的步骤，再遇到时不能重复截 */
const isCompacted = (p: any): boolean => p?.output?.type === 'text' && typeof p.output.value === 'string' && p.output.value.includes(MARK);

/**
 * 上一步的输入已经接近窗口时，把较早的工具输出一次折到位：只留最近 COMPACT_KEEP 条完整，其余截到 COMPACT_LIMIT 字符。
 * 返回的消息会作为后面步骤的输入（AI SDK 把 prepareStep 返回的 messages 延续下去）。
 *
 * 为什么必须一次折到位（2026-12-05 实测，Ollama，未命中的提示词只有约 280 token/秒）：
 * 原来「留最近 3 条」是滚动的——输入一直在 70% 以上时，每走一步就有一条滑出最近 3 条、被截短一次，
 * 被改的位置正是最近几页的起点，往后约 7～9k token 的缓存每步都作废，10 个步骤各多花 20～30 秒，占模型总耗时的一半以上。
 * 只留 1 条，折叠后输入回到约 60%，之后要涨回 70% 才会再动，缓存失效的次数从每步一次降到每几步一次。
 * 用录下的真实轨迹离线重放：重算量 74.6k → 39.9k token（-46%），大量未命中的步 8 → 1。
 *
 * 没到阈值 / 不知道窗口 → 原样返回，不影响大窗口的模型。
 *
 * 没有做 Claude API 的 clear_at_least（折叠腾不出足够空间就不折）：用 60 步的真实轨迹离线重放（2026-12-05），
 * 任何下限都让折叠次数变少（27 → 20～22），但重算量反而略升（+2%～+3%，在模拟误差内），没有收益。
 */
export function compactForWindow<T extends { role: string; content: any }>(messages: T[], lastInputTokens: number | null | undefined, window: number | null): T[] {
  if (!window || !lastInputTokens) return messages;
  if (lastInputTokens / window < COMPACT_AT) return messages;
  const toolIdx = messages.map((m, i) => (m.role === 'tool' ? i : -1)).filter((i) => i >= 0);
  const old = new Set(toolIdx.slice(0, Math.max(0, toolIdx.length - COMPACT_KEEP)));
  if (!old.size) return messages;
  let any = false;
  const out = messages.map((m, i) => {
    if (!old.has(i) || !Array.isArray(m.content)) return m;
    let changed = false;
    const content = m.content.map((p: any) => {
      if (p?.type !== 'tool-result' || isCompacted(p)) return p;
      const s = JSON.stringify(p.output?.value ?? p.output) ?? '';
      // 已经截短过的（长度只比上限多出说明文字）不再动，保证重复执行不变
      if (s.length <= COMPACT_LIMIT + 120) return p;
      changed = true;
      const reason = errorReasonBeyond(s, COMPACT_LIMIT);
      return { ...p, output: { type: 'text', value: `${s.slice(0, COMPACT_LIMIT)}…${reason ? `［报错原因：${reason}］` : ''}（${MARK}；原长 ${s.length} 字符）` } };
    });
    if (!changed) return m;
    any = true;
    return { ...m, content } as T;
  });
  return any ? out : messages;
}

/** 最近一次 update_plan 里还没完成的项（没有计划返回 null）。只用来观察，不用来决定要不要继续 */
export function openPlanItems(messages: Array<{ role: string; content: any }>): string[] | null {
  let items: any[] | null = null;
  for (const m of messages) {
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
    for (const p of m.content) {
      if (p?.type === 'tool-call' && p.toolName === 'update_plan' && Array.isArray(p.input?.items) && p.input.items.length) items = p.input.items;
    }
  }
  if (!items) return null;
  return items.filter((i) => i?.status !== 'completed').map((i) => String(i?.title ?? '').trim()).filter(Boolean);
}
