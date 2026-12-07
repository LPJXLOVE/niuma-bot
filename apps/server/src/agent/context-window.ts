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
/** 上一步的输入超过窗口的这个比例，开始截短较早的工具输出（小窗口用；大窗口见 compactLine） */
export const COMPACT_AT = 0.7;
/**
 * 留给「下一步新增的内容 + 模型输出」的空间最多这么多。这部分大小和窗口无关（实测单步最多涨约 2.3 万），
 * 按比例留的话，100 万的窗口要空出 30 万，远超需要；所以小窗口按比例，大窗口按固定量，取小的那个。
 * 21.3 万以下的窗口和原来完全一样。
 */
export const COMPACT_HEADROOM_MAX = 64_000;
/** 开始压缩的线：窗口 − min(窗口 × 30%, 6.4 万) */
export function compactLine(window: number): number {
  return window - Math.min(window * (1 - COMPACT_AT), COMPACT_HEADROOM_MAX);
}
/** 触发后只留最近几条工具结果完整，其余截到 COMPACT_LIMIT 字符 */
export const COMPACT_KEEP = 1;
export const COMPACT_LIMIT = 200;
/** 旧 tool-call 里超长字符串入参的折叠上限（如反复粘贴的长文案/脚本） */
export const COMPACT_INPUT_LIMIT = 300;
/** 单轮内裁剪较早步骤时，至少保留最近这么多组完整 assistant+tool */
export const KEEP_RECENT_STEPS = 2;

const MARK = '较早的工具输出已截断，为腾出上下文窗口';
const INPUT_MARK = '较早的调用入参已截断';
const IMG_OMITTED = '[图片已省略，请改用纯文本快照]';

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

/** 带服务端签名的加密推理块不能删除，否则云端 API 会校验失败 */
const isProtectedReasoning = (p: any): boolean =>
  Boolean(p?.providerOptions?.anthropic?.signature || p?.providerOptions?.openai?.reasoningEncryptedContent);

/** 递归折叠 tool-call 入参中过长的字符串，保持幂等 */
function compactInputValue(val: unknown): { value: unknown; changed: boolean } {
  if (typeof val === 'string') {
    if (val.length <= COMPACT_INPUT_LIMIT + 80 || val.includes(INPUT_MARK)) return { value: val, changed: false };
    return { value: `${val.slice(0, COMPACT_INPUT_LIMIT)}…（${INPUT_MARK}；原长 ${val.length} 字符）`, changed: true };
  }
  if (Array.isArray(val)) {
    let changed = false;
    const out = val.map((item) => {
      const r = compactInputValue(item);
      if (r.changed) changed = true;
      return r.value;
    });
    return changed ? { value: out, changed: true } : { value: val, changed: false };
  }
  if (val && typeof val === 'object') {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      const r = compactInputValue(v);
      if (r.changed) changed = true;
      out[k] = r.value;
    }
    return changed ? { value: out, changed: true } : { value: val, changed: false };
  }
  return { value: val, changed: false };
}

/**
 * 上一步的输入已经接近窗口时，把较早的工具输出一次折到位：只留最近 COMPACT_KEEP 条完整，其余截到 COMPACT_LIMIT 字符；
 * 同时顺手剥离较早 assistant 消息中的普通 reasoning 块，并截短旧 tool-call 中的超长字符串入参（同一刀完成，不额外破坏 KV Cache）。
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
  if (lastInputTokens < compactLine(window)) return messages;
  const toolIdx = messages.map((m, i) => (m.role === 'tool' ? i : -1)).filter((i) => i >= 0);
  const oldTools = toolIdx.slice(0, Math.max(0, toolIdx.length - COMPACT_KEEP));
  if (!oldTools.length) return messages;
  const old = new Set(oldTools);
  const lastOldTool = oldTools[oldTools.length - 1];
  let any = false;
  const out = messages.map((m, i) => {
    if (old.has(i) && Array.isArray(m.content)) {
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
    }
    if (m.role === 'assistant' && i < lastOldTool && Array.isArray(m.content)) {
      let changed = false;
      const filtered: any[] = [];
      for (const p of m.content) {
        if (p?.type === 'reasoning' && !isProtectedReasoning(p)) {
          changed = true;
          continue;
        }
        if (p?.type === 'tool-call' && p.input !== undefined) {
          const r = compactInputValue(p.input);
          if (r.changed) {
            changed = true;
            filtered.push({ ...p, input: r.value });
            continue;
          }
        }
        filtered.push(p);
      }
      if (!changed || !filtered.length) return m;
      any = true;
      return { ...m, content: filtered } as T;
    }
    return m;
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

// ---------------- 发送前保证放得下（2026-12-05） ----------------
//
// 请求超过窗口时 Ollama 不报错：只留系统提示和最后一条消息，其余全部丢掉，done_reason 仍是 stop。
// 实测约 4 万 token 的请求只计入 57 个，模型照常回答（答案是编的）。对 Agent 来说就是任务说明和之前的步骤全没了，运行照样记成成功。
// 上面的 compactForWindow 只看上一步的输入，挡不住「这一步新加的内容一下子撑爆」和「一开始历史就太长」，所以每一步发送前再算一次。

/**
 * 预计输入超过窗口的这个比例：先强制截短较早的工具输出，再丢最早的历史，再截短最新的工具结果。
 * 0.85 而不是 0.9：估算在校准前会少算（2026-12-05 真实运行：第一步 -7%，第一次遇到密集的数字输出 -10%），
 * 卡在 0.9 时实际会到窗口的约 99%；0.85 时最坏约 94%。
 */
export const FIT_AT = 0.85;
/**
 * 发送上限的余量最多这么多。它防的是估算误差，而估算以上一步的真实输入为基准、只估新增的部分，
 * 误差跟着新增内容走，不跟着窗口走；按比例留，100 万的窗口要空出 15 万，没有必要。
 */
export const FIT_HEADROOM_MAX = 32_000;
/** 发送上限：窗口 − min(窗口 × 15%, 3.2 万)。总在 compactLine 之上 */
export function fitLine(window: number): number {
  return window - Math.min(window * (1 - FIT_AT), FIT_HEADROOM_MAX);
}
/** 新增内容按偏多的 token 估算：纯中文约 1.3～1.5 字符 / token，英文和 JSON 约 3～4 */
export const CHARS_PER_TOKEN_NEW = 1.5;
/** 工具定义和系统提示：实测 42892 字符 ≈ 15912 token（2.7）。删掉的内容也按这个算，宁可少算腾出的空间 */
export const CHARS_PER_TOKEN_FIXED = 2.7;
/** 一张图片按这么多 token 算 */
const IMAGE_TOKENS = 1500;

/** 消息的「字符量」：图片的 base64 不按长度算，换算成同等 token 的字符 */
export function charsOf(messages: unknown): number {
  let images = 0;
  const json = JSON.stringify(messages, (k, v) => {
    if ((k === 'image' || k === 'data') && typeof v === 'string' && v.length > 200) {
      images++;
      return '';
    }
    return v;
  }) ?? '';
  return json.length + Math.round(images * IMAGE_TOKENS * CHARS_PER_TOKEN_NEW);
}

/**
 * 预计这一步的输入 token。有上一步的真实输入时以它为基准，只估算变化的部分（误差不会逐步累积）；
 * 第一步没有真实值：工具定义和系统提示按 2.7、消息按 1.5 字符 / token。
 */
export function predictInput(o: { chars: number; fixedChars: number; last?: { inputTokens?: number | null; chars: number; fixedChars: number } | null; charsPerToken?: number }): number {
  const cpt = o.charsPerToken ?? CHARS_PER_TOKEN_NEW;
  const lastIn = o.last?.inputTokens;
  if (o.last && lastIn) {
    const delta = o.chars + o.fixedChars - (o.last.chars + o.last.fixedChars);
    return Math.round(lastIn + (delta > 0 ? delta / cpt : delta / CHARS_PER_TOKEN_FIXED));
  }
  return Math.round(o.fixedChars / CHARS_PER_TOKEN_FIXED + o.chars / cpt);
}

/** 新增内容实测的密度下限：再密也按 1 字符 1 token 算 */
export const CHARS_PER_TOKEN_MIN = 1.0;

/**
 * 用本次运行的实测校准新增内容的密度：两步之间新增的字符 ÷ 实际多出的 token。
 * 只在新增够多（≥ 2000 字符）、而且这一步我们没删内容时才算；返回到目前为止见过的最密值（只往小调，不超过 1.5）。
 * 为什么要校准（2026-12-05 真实运行）：seq 输出的纯数字约 1.26 字符 / token，按 1.5 估少算了约 10%，只剩窗口 90% 这一道余量。
 */
export function calibrateCharsPerToken(current: number, prev: { inputTokens: number; chars: number; fixedChars: number } | null, cur: { inputTokens: number; chars: number; fixedChars: number } | null, weRemovedContent: boolean): number {
  if (!prev || !cur || weRemovedContent) return current;
  const dChars = cur.chars + cur.fixedChars - (prev.chars + prev.fixedChars);
  const dTokens = cur.inputTokens - prev.inputTokens;
  if (dChars < 2000 || dTokens <= 0) return current;
  return Math.max(CHARS_PER_TOKEN_MIN, Math.min(current, dChars / dTokens));
}

const CUT_NOTE = '输出过长，为放进模型的上下文窗口已截短';

/**
 * 最新一条工具消息里过大的结果：截到刚好放得下（fits 判定），保留开头和结尾（结尾常是结论、报错或最后一行）。
 * 放不下时最少留 600 字符；那样还放不下就返回 null，由调用方报错。
 * 是在源头限制单条工具输出（Claude Code、Codex 等的做法），而不是因为一条结果太大就让整个运行失败。
 */
export function truncateNewestToolResult<T extends { role: string; content: any }>(messages: T[], fits: (ms: T[]) => boolean): T[] | null {
  const idx = messages.map((m) => m.role).lastIndexOf('tool');
  if (idx < 0 || !Array.isArray(messages[idx].content)) return null;
  const parts = messages[idx].content as any[];
  const sizes = parts.map((p) => (p?.type === 'tool-result' ? charsOf(p.output?.value ?? p.output) : 0));
  const biggest = sizes.indexOf(Math.max(...sizes));
  if (biggest < 0 || sizes[biggest] <= 600) return null;
  // 序列化时先剥离内嵌图片的 base64，既释放 1500 token 又不挤掉有效文本
  let strippedImages = 0;
  const full = JSON.stringify(parts[biggest].output?.value ?? parts[biggest].output, (k, v) => {
    if ((k === 'image' || k === 'data') && typeof v === 'string' && v.length > 200) {
      strippedImages++;
      return IMG_OMITTED;
    }
    return v;
  }) ?? '';
  const build = (keep: number) => {
    const value =
      keep >= full.length
        ? full
        : `${full.slice(0, Math.ceil(keep * 0.6))}\n…（${CUT_NOTE}：原长 ${full.length} 字符，中间省略 ${full.length - keep} 字符；需要中间的内容时请分段读取或缩小范围）…\n${full.slice(full.length - (keep - Math.ceil(keep * 0.6)))}`;
    const content = parts.map((p, j) => (j === biggest ? { ...p, output: { type: 'text', value } } : p));
    return messages.map((m, i) => (i === idx ? ({ ...m, content } as T) : m));
  };
  // 若仅剥离图片就放得下，优先保留完整文本
  if (strippedImages > 0 && fits(build(full.length))) return build(full.length);
  // 二分找能放下的最大保留长度
  let lo = Math.min(600, full.length);
  let hi = full.length - 1;
  if (!fits(build(lo))) return null;
  while (hi - lo > 200) {
    const mid = Math.floor((lo + hi) / 2);
    if (fits(build(mid))) lo = mid;
    else hi = mid;
  }
  return build(lo);
}

const DROP_NOTE = '为放进模型的上下文窗口，较早的对话已省略';

const RESUME_RE = /上一轮任务中途中断|从断点继续/;

function messageText(m: { content: any } | undefined): string {
  if (!m) return '';
  if (typeof m.content === 'string') return m.content;
  if (Array.isArray(m.content)) return m.content.filter((p: any) => p?.type === 'text').map((p: any) => String(p.text ?? '')).join('\n');
  return '';
}

/**
 * 丢掉最早的对话历史，直到 fits 判定放得下：只在用户消息处切（不拆开工具调用和结果），
 * 系统消息和本次任务（keepFrom 及之后）不动。从最早的切点往后试，取第一个放得下的，尽量多留最近的历史；
 * 都放不下就切到 keepFrom 为止。没有可切的位置时原样返回。
 *
 * 特殊保护：当 keepFrom 是「断点继续」消息时，优先保留对话第一条原始 user 任务消息（如 Webhook 载荷），
 * 只丢弃中间失败轮次的步骤，避免续跑时丢失原始标题/参数而去猜其他目录的文件。
 */
export function dropOldHistory<T extends { role: string; content: any }>(messages: T[], keepFrom: number, fits: (ms: T[]) => boolean): { messages: T[]; dropped: number } {
  const start = messages.findIndex((m) => m.role !== 'system');
  if (start < 0 || keepFrom <= start) return { messages, dropped: 0 };

  const preserveFirstUser = messages[start]?.role === 'user' && RESUME_RE.test(messageText(messages[keepFrom]));
  if (preserveFirstUser && keepFrom > start + 1) {
    const note = { role: 'system', content: `（${DROP_NOTE}：省略了中间失败轮次的 ${keepFrom - (start + 1)} 条消息，已保留原始任务说明。）` } as unknown as T;
    const candidate = [...messages.slice(0, start + 1), note, ...messages.slice(keepFrom)];
    if (fits(candidate)) return { messages: candidate, dropped: keepFrom - (start + 1) };
  }

  const build = (cut: number) => {
    const dropped = cut - start;
    const note = { role: 'system', content: `（${DROP_NOTE}：省略了 ${dropped} 条消息。需要其中的内容时可以用 recall_history 检索，或请用户重新说明。）` } as unknown as T;
    return { messages: [...messages.slice(0, start), note, ...messages.slice(cut)], dropped };
  };
  let last: ReturnType<typeof build> | null = null;
  for (let i = start + 1; i <= keepFrom && i < messages.length; i++) {
    if (messages[i].role !== 'user') continue;
    last = build(i);
    if (fits(last.messages)) return last;
  }
  return last ?? { messages, dropped: 0 };
}

const DROP_STEPS_NOTE = '为放进模型的上下文窗口，已省略本轮较早的步骤';

/**
 * 单轮超长运行兜底：在保留系统提示、本轮原始任务（0..keepFrom）和最近 KEEP_RECENT_STEPS 组完整 assistant+tool 的前提下，
 * 按完整步骤边界成对丢弃本轮最早的已完成步骤，并插入一条确定性进度摘要（含工具统计与最近一次 update_plan 的未完成项）。
 */
export function dropOldStepsInTurn<T extends { role: string; content: any }>(
  messages: T[],
  keepFrom: number,
  fits: (ms: T[]) => boolean,
  keepRecent = KEEP_RECENT_STEPS,
): { messages: T[]; droppedSteps: number } {
  if (keepFrom < 0 || keepFrom >= messages.length - 1) return { messages, droppedSteps: 0 };
  // 找出本轮（keepFrom 之后）每一组完整步骤的起点（每个 assistant 消息）
  const stepStarts: number[] = [];
  for (let i = keepFrom + 1; i < messages.length; i++) {
    if (messages[i].role === 'assistant') stepStarts.push(i);
  }
  if (stepStarts.length <= keepRecent) return { messages, droppedSteps: 0 };
  const plan = openPlanItems(messages);
  const maxDrop = stepStarts.length - keepRecent;

  const summarizeDropped = (from: number, to: number, droppedSteps: number) => {
    const counts = new Map<string, number>();
    for (let i = from; i < to; i++) {
      const m = messages[i];
      if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
      for (const p of m.content) {
        if (p?.type === 'tool-call' && p.toolName) counts.set(p.toolName, (counts.get(p.toolName) ?? 0) + 1);
      }
    }
    const toolsText = counts.size ? `（${[...counts.entries()].map(([k, v]) => `${k} ×${v}`).join('、')}）` : '';
    const planText = plan?.length ? `；当前未完成计划：${plan.join('、')}` : '';
    return {
      role: 'system',
      content: `（${DROP_STEPS_NOTE}：共 ${droppedSteps} 步${toolsText}${planText}。请直接基于下方最近步骤的结果继续完成任务，避免重复已做过或反复失败的操作。）`,
    } as unknown as T;
  };

  const head = messages.slice(0, keepFrom + 1);
  let last: { messages: T[]; droppedSteps: number } | null = null;
  for (let dropCount = 1; dropCount <= maxDrop; dropCount++) {
    const cutIdx = stepStarts[dropCount];
    const note = summarizeDropped(keepFrom + 1, cutIdx, dropCount);
    const candidate = [...head, note, ...messages.slice(cutIdx)];
    last = { messages: candidate, droppedSteps: dropCount };
    if (fits(candidate)) return last;
  }
  return last ?? { messages, droppedSteps: 0 };
}

/**
 * 运行中被悄悄截断：消息只会往后追加，我们没删内容时，这一步的真实输入不该比上一步少。
 * 明显变少（< 90%），说明服务端丢掉了消息（Ollama 超窗时的行为）。不需要知道窗口。
 * 第一步就超窗的情况看不出来（没有上一步可比），只能靠发送前的估算挡住。
 */
export function silentlyTruncated(prevInput: number | null | undefined, input: number | null | undefined, weRemovedContent: boolean): boolean {
  if (weRemovedContent || !prevInput || !input || prevInput < 4000) return false;
  return input < prevInput * 0.9;
}

export function silentTruncationMessage(prevInput: number, input: number, window: number | null): string {
  return `模型这一步实际只收到了 ${input} token 的输入，上一步是 ${prevInput}${window ? `（窗口 ${window}）` : ''}：请求超过了模型的上下文窗口，服务端悄悄丢掉了之前的消息（Ollama 超窗时不报错）。模型已看不到任务说明，为避免继续盲目操作，运行已停止。可以在 Bot 设置里填写模型窗口（agentConfig.contextWindow）或换用窗口更大的模型。`;
}

export function overWindowMessage(predicted: number, window: number): string {
  return `这一步的请求预计约 ${predicted} token，压缩工具输出、省略较早的对话、截短最新的工具结果之后仍超过模型窗口 ${window}。发出去模型会看不到任务说明，所以没有发送，运行已停止。可以换用窗口更大的模型，或把任务拆小后重试。`;
}

// ---------------- 撑爆后自动修复（2026-12-05） ----------------

/**
 * 云端超窗时整个请求被拒，那一步没有执行，没有副作用，可以压缩后安全地重做。这里决定学到的窗口：
 * - 报错里有数字就用数字（DeepSeek、Anthropic 官方）。
 * - 原来就知道窗口、还是撑爆了：说明记的值偏大，缩小 10%，但不低于上一步成功的输入（真实窗口一定比它大）。
 *   不直接降到上一步的输入：压缩后的那一步可能只有窗口的 60%，会把窗口永久记小；多撑爆几次就会逼近真实值。
 * - 不知道窗口：用上一步成功的输入（保守）；第一步就撑爆、没有成功过的步骤时，用这一步预计大小的 75%。
 */
export function windowAfterOverflow(o: { parsed: number | null; lastOkInput: number | null; failedPredicted: number | null; current: number | null }): { window: number; source: 'error' | 'shrink' | 'last-ok' | 'predicted' } | null {
  if (o.parsed) return { window: o.parsed, source: 'error' };
  if (o.current) return { window: Math.max(o.lastOkInput ?? 0, Math.round(o.current * 0.9)), source: 'shrink' };
  if (o.lastOkInput) return { window: o.lastOkInput, source: 'last-ok' };
  if (o.failedPredicted) return { window: Math.round(o.failedPredicted * 0.75), source: 'predicted' };
  return null;
}

/** 撑爆后最多自动修复几次：还放不下说明压缩已经腾不出空间，如实失败 */
export const MAX_OVERFLOW_RECOVERIES = 2;
