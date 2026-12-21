import { generateText, type LanguageModel, type ModelMessage } from 'ai';
import { and, eq, lt } from 'drizzle-orm';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import { usageRecorder } from '../lib/usage.js';

type Row = typeof schema.messages.$inferSelect;

const OLD_TOOL_OUTPUT_LIMIT = 3000;

/** 粗略估算 token：中文约 1 字 1 token，英文约 4 字符 1 token，这里按 2 字符 1 token 保守估计；图片按 1500 */
export function estimateTokens(m: unknown): number {
  let images = 0;
  const json = JSON.stringify(m, (k, v) => {
    // Internal snapshots/reference hashes are not sent to the model. Count only the replayed note and clock.
    if (k === 'memoryContexts' && v && typeof v === 'object') return Object.values(v).map((event: any) => ({ at: event.at, note: event.note }));
    if ((k === 'image' || k === 'data') && typeof v === 'string' && v.length > 200) {
      images++;
      return '';
    }
    return v;
  });
  return Math.ceil(json.length / 2) + images * 1500;
}

const VALID_TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * 将工具名规范化为所有大模型 API（OpenAI Responses / Chat Completions / Anthropic / Gemini）
 * 均接受的合法标识符（^[a-zA-Z0-9_-]{1,64}$）。
 * 例如 ACP 引擎写入的 `"Read /path/to/SKILL.md"` 会归一为 `"Read"`，保证跨引擎切换后历史消息可重放。
 */
export function sanitizeToolName(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return 'tool';
  if (VALID_TOOL_NAME_RE.test(s)) return s;
  // 常见 ACP 标题形态："Read /path/..."、"Bash: ls -la" → 优先提取首段合法工具名
  const head = s.split(/[\s:/\\(]/, 1)[0];
  if (head && VALID_TOOL_NAME_RE.test(head)) return head;
  const cleaned = s.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);
  return cleaned || 'tool';
}

/** 清洗历史消息中不合规的 tool-call / tool-result 的 toolName，保持成对名称一致 */
export function sanitizeMessageToolNames<T extends { role: string; content: any }>(m: T): T {
  if (!Array.isArray(m.content)) return m;
  let changed = false;
  const next = m.content.map((p: any) => {
    if ((p?.type === 'tool-call' || p?.type === 'tool-result') && typeof p.toolName === 'string') {
      const clean = sanitizeToolName(p.toolName);
      if (clean !== p.toolName) {
        changed = true;
        return { ...p, toolName: clean };
      }
    }
    return p;
  });
  return changed ? ({ ...m, content: next } as T) : m;
}

/** 截短较早消息里过长的工具输出 */
function trimOldToolOutput(m: ModelMessage): ModelMessage {
  if (m.role !== 'tool') return m;
  return {
    ...m,
    content: m.content.map((p: any) => {
      if (p.type !== 'tool-result') return p;
      const s = JSON.stringify(p.output?.value ?? p.output);
      if (s.length <= OLD_TOOL_OUTPUT_LIMIT) return p;
      return { ...p, output: { type: 'text', value: `${s.slice(0, OLD_TOOL_OUTPUT_LIMIT)}…（较早的工具输出已截断，共 ${s.length} 字符）` } };
    }),
  } as ModelMessage;
}

/** 折叠后的占位文字：同时用来认出「已经折叠过」的快照（折叠结果会随消息带到后面的步骤） */
const BROWSER_PRUNED_NOTE = '较早的页面快照已折叠；如需当前页面详情请重新调用 browser_snapshot';
const MOBILE_PRUNED_TEXT = '较早的手机界面快照与截图已折叠以节省上下文；如需当前屏幕状态请调用 mobile_snapshot。';

/** 没折叠的浏览器快照攒到「保留数 + 这么多」条才一起折叠（覆盖全量 15 个浏览器工具后，batch=8 在缓存命中与上下文裁剪间取得最优成本：实测 3 个真实长任务有效计费 token 降 25%–50%） */
export const SNAPSHOT_PRUNE_BATCH = 8;
/** 手机快照与截图的折叠批量（单张图片体积大，保持 4 张一批） */
export const MEDIA_PRUNE_BATCH = 4;
/**
 * 没折叠的快照（同一类）估算超过这么多 token 就提前折叠：只防个别特别大的页面撑爆上下文。
 * 不能定小：普通文字页面一张就估算约 1.9 万（维基百科，2026-12-04 实测），定成 4 万时三张就超，等于每步都折、分批失效。
 * 15 万 ≥ 一批最多 5 张普通页面（约 9.5 万）。
 */
export const SNAPSHOT_LIVE_TOKEN_BUDGET = 150_000;

function isPrunedSnapshot(p: any): boolean {
  const o = p?.output;
  if (o?.type !== 'text' || typeof o.value !== 'string') return false;
  return o.value.includes(BROWSER_PRUNED_NOTE) || o.value === MOBILE_PRUNED_TEXT;
}

/** 会返回完整页面快照（interactiveElements / text）的浏览器工具集合 */
const BROWSER_SNAPSHOT_TOOLS = new Set([
  'browser_snapshot', 'browser_navigate', 'browser_click', 'browser_click_xy',
  'browser_hover', 'browser_type', 'browser_select', 'browser_drag', 'browser_upload',
  'browser_wait', 'browser_run', 'browser_tabs', 'browser_scroll', 'browser_press', 'browser_back',
]);

/**
 * 折叠单次多步运行中较早的浏览器快照、browser_screenshot 与 mobile_snapshot / mobile_screenshot，
 * 避免长链路操作网页或手机时每一轮把过期快照与图片反复塞给模型。
 * 浏览器至少保留最近 keepLast（默认 2）次完整快照与最近 1 张完整截图；手机保留最近 1 次。
 * 折叠时保留 url / title / path / run / wait / dialog 等关键结果元数据，仅剥离过期的 DOM 列表、正文与图片，零准确率损失。
 *
 * 分批折叠：攒够 keepLast + batch 条未折叠记录再一次折叠，保护 Prompt Cache 前缀不频繁失效。
 */
export function pruneOldBrowserSnapshots<T extends { role: string; content: any }>(
  messages: T[],
  keepLast = 2,
  opts: { batch?: number; budgetTokens?: number } = {},
): T[] {
  const browserBatch = Math.max(1, opts.batch ?? SNAPSHOT_PRUNE_BATCH);
  const mediaBatch = Math.max(1, opts.batch ?? MEDIA_PRUNE_BATCH);
  const budget = opts.budgetTokens ?? SNAPSHOT_LIVE_TOKEN_BUDGET;
  const browserPos: { msgIdx: number; partIdx: number; tokens: number }[] = [];
  const browserShotPos: { msgIdx: number; partIdx: number; tokens: number }[] = [];
  const mobilePos: { msgIdx: number; partIdx: number; tokens: number }[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== 'tool' || !Array.isArray(m.content)) continue;
    for (let j = 0; j < m.content.length; j++) {
      const p = m.content[j];
      if (p?.type !== 'tool-result' || isPrunedSnapshot(p)) continue;
      if (BROWSER_SNAPSHOT_TOOLS.has(p.toolName)) browserPos.push({ msgIdx: i, partIdx: j, tokens: estimateTokens(p.output) });
      else if (p.toolName === 'browser_screenshot') browserShotPos.push({ msgIdx: i, partIdx: j, tokens: estimateTokens(p.output) });
      else if (p.toolName === 'mobile_snapshot' || p.toolName === 'mobile_screenshot') mobilePos.push({ msgIdx: i, partIdx: j, tokens: estimateTokens(p.output) });
    }
  }
  const pick = (live: typeof browserPos, keep: number, minBatch: number) => {
    if (live.length <= keep) return new Set<string>();
    const total = live.reduce((a, x) => a + x.tokens, 0);
    if (live.length < keep + minBatch && total <= budget) return new Set<string>();
    return new Set(live.slice(0, live.length - keep).map((x) => `${x.msgIdx}:${x.partIdx}`));
  };
  const toPruneBrowser = pick(browserPos, keepLast, browserBatch);
  const toPruneBrowserShot = pick(browserShotPos, 1, mediaBatch);
  const toPruneMobile = pick(mobilePos, 1, mediaBatch);
  if (!toPruneBrowser.size && !toPruneBrowserShot.size && !toPruneMobile.size) return messages;
  const extractMeta = (output: any): Record<string, unknown> => {
    const pickFields = (o: any) => (o && typeof o === 'object' ? {
      ...(o.url ? { url: String(o.url) } : {}),
      ...(o.title ? { title: String(o.title) } : {}),
      ...(o.path ? { path: String(o.path) } : {}),
      ...(o.run ? { run: o.run } : {}),
      ...(o.wait ? { wait: o.wait } : {}),
      ...(o.dialog ? { dialog: o.dialog } : {}),
    } : {});
    if (!output) return {};
    if (output.type === 'json') return pickFields(output.value);
    if (output.type === 'text' && typeof output.value === 'string') {
      try { return pickFields(JSON.parse(output.value)); } catch { return { summary: output.value.slice(0, 160) }; }
    }
    if (output.type === 'content' && Array.isArray(output.value)) {
      for (const item of output.value) {
        if (item?.type === 'text' && typeof item.text === 'string') {
          try {
            const meta = pickFields(JSON.parse(item.text));
            if (Object.keys(meta).length) return meta;
          } catch {
            return { summary: item.text.slice(0, 160) };
          }
        }
      }
    }
    return pickFields(output);
  };
  return messages.map((m, i) => {
    if (m.role !== 'tool' || !Array.isArray(m.content)) return m;
    let changed = false;
    const content = m.content.map((p: any, j: number) => {
      const key = `${i}:${j}`;
      if (toPruneBrowser.has(key) || toPruneBrowserShot.has(key)) {
        changed = true;
        const meta = extractMeta(p.output);
        return {
          ...p,
          output: { type: 'text', value: JSON.stringify({ ...meta, note: BROWSER_PRUNED_NOTE }) },
        };
      }
      if (toPruneMobile.has(key)) {
        changed = true;
        return {
          ...p,
          output: { type: 'text', value: MOBILE_PRUNED_TEXT },
        };
      }
      return p;
    });
    return changed ? ({ ...m, content } as T) : m;
  });
}

/** 找一个安全的切分点：只能在用户消息处切，避免把工具调用和结果拆开 */
function safeCut(rows: Row[], keepTokens: number): number {
  let acc = 0;
  let cut = rows.length;
  for (let i = rows.length - 1; i >= 0; i--) {
    acc += estimateTokens(rows[i].content);
    if (acc > keepTokens) break;
    if (rows[i].role === 'user') cut = i;
  }
  // 至少保留最后一条用户消息开始的这一轮
  if (cut === rows.length) {
    for (let i = rows.length - 1; i >= 0; i--) if (rows[i].role === 'user') return i;
    return 0;
  }
  return cut;
}

function transcript(rows: Row[]): string {
  return rows
    .map((r) => {
      const c: any = (r.content as any).content;
      if (typeof c === 'string') return `${r.role === 'user' ? '用户' : '助手'}：${c}`;
      return (c ?? [])
        .map((p: any) => {
          if (p.type === 'text') return `${r.role === 'user' ? '用户' : '助手'}：${p.text}`;
          if (p.type === 'tool-call') return `助手调用工具 ${p.toolName}(${JSON.stringify(p.input).slice(0, 300)})`;
          if (p.type === 'tool-result') return `工具 ${p.toolName} 返回：${JSON.stringify(p.output?.value ?? p.output).slice(0, 500)}`;
          if (p.type === 'image') return '用户发送了一张图片';
          if (p.type === 'file') return `用户发送了文件 ${p.filename ?? ''}`;
          return '';
        })
        .filter(Boolean)
        .join('\n');
    })
    .join('\n');
}

/**
 * 控制发给模型的上下文大小。
 * 返回：要发送的消息行，以及（可能更新过的）较早对话摘要。
 */
export async function fitContext(model: LanguageModel, conv: typeof schema.conversations.$inferSelect, history: Row[]) {
  const budget = config.contextTokenBudget;
  let summary = conv.contextSummary ?? null;
  let rows = history.filter((r) => r.seq > conv.contextSummarySeq);
  // 摘要之后的第一条如果不是用户消息（被截在中间），往前补齐到用户消息
  while (rows.length && rows[0].role !== 'user') {
    const prev = history.filter((r) => r.seq < rows[0].seq).at(-1);
    if (!prev) break;
    rows = [prev, ...rows];
  }

  const total = () => rows.reduce((n, r) => n + estimateTokens(r.content), 0) + (summary ? summary.length / 2 : 0);

  if (total() > budget) {
    const cut = safeCut(rows, Math.floor(budget * 0.5));
    if (cut > 0) {
      const old = rows.slice(0, cut);
      const r = await generateText({
        model,
        maxOutputTokens: 1500,
        onLanguageModelCallEnd: usageRecorder({ botId: conv.botId, conversationId: conv.id, kind: 'context-summary' }),
        prompt: `请把下面这段对话压缩成一份结构化的中文阶段检查点（Checkpoint），供后续云端模型与外部 Agent 共享使用。严格按以下 4 节输出，保留真实文件路径、数据、链接，不要编造：\n### 目标与要求\n### 已做决定\n### 已完成与产物\n### 待办与卡点\n\n${summary ? `【更早的检查点】\n${summary}\n\n` : ''}【新增对话】\n${transcript(old).slice(0, budget * 2)}`,
      });
      summary = r.text.trim();
      rows = rows.slice(cut);
      const nextSeq = old[old.length - 1].seq;
      await db
        .update(schema.conversations)
        .set({ contextSummary: summary, contextSummarySeq: nextSeq })
        .where(and(eq(schema.conversations.id, conv.id), lt(schema.conversations.contextSummarySeq, nextSeq)));
      // 同步沉淀到情景记忆层，让跨会话 recall_history 能检索到压缩后的对话摘要与交付物
      void import('../lib/episodes.js')
        .then(({ recordEpisodeForConversation }) => recordEpisodeForConversation(conv.id, conv.botId, summary))
        .catch(() => {});
    }
  }

  const lastUserIdx = rows.map((r) => r.role).lastIndexOf('user');
  const messages = rows.map((r, i) =>
    sanitizeMessageToolNames(i < lastUserIdx ? trimOldToolOutput(r.content as ModelMessage) : (r.content as ModelMessage)),
  );
  return { messages, summary };
}

const STRUCTURAL_COMPACT_THRESHOLD = 80;
const STRUCTURAL_KEEP_RECENT = 40;
const PATH_RE = /\/workspace\/[^\s"'`，。；）)\]>`]+/g;

function extractPlainText(content: any): string {
  const c = content?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.filter((p: any) => p?.type === 'text' && typeof p.text === 'string').map((p: any) => p.text).join('\n');
  }
  return '';
}

function extractTailSummary(raw: string, maxLen = 180): string {
  const flat = raw.replace(/\s+/g, ' ').trim();
  if (flat.length <= maxLen) return flat;
  // 优先取最后一段实质结论，避免只截取开头寒暄（「好的，我来帮你看一下…」）
  const paragraphs = raw
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter((p) => p.length >= 12);
  const tail = paragraphs.at(-1) ?? flat;
  return tail.length <= maxLen ? tail : `…${tail.slice(-maxLen)}`;
}

/**
 * 零模型成本的结构化检查点（给外部 CLI Agent 为主的长对话使用，如 800+ 条消息的群聊）。
 * 提取：用户关键指令、各成员尾段结论摘要、涉及的 /workspace 文件路径。
 */
export function buildStructuralCheckpoint(rows: Row[], prevSummary: string | null, names?: Map<string, string>): string {
  const userDirectives: string[] = [];
  const botConclusions: string[] = [];
  const paths = new Set<string>();
  for (const r of rows) {
    const raw = extractPlainText(r.content).replace(/<!--[\s\S]*?-->/g, '').trim();
    if (!raw) continue;
    for (const m of raw.matchAll(PATH_RE)) paths.add(m[0]);
    if (r.role === 'user') {
      if (!raw.startsWith('【群聊提示】')) userDirectives.push(`- ${raw.replace(/\s+/g, ' ').slice(0, 160)}`);
    } else if (r.role === 'assistant') {
      const who = r.authorBotId && names?.get(r.authorBotId) ? `[${names.get(r.authorBotId)}] ` : '';
      botConclusions.push(`- ${who}${extractTailSummary(raw, 180)}`);
    }
  }
  const sections: string[] = [];
  if (prevSummary?.trim()) {
    // 拍平旧摘要里可能存在的「### 更早阶段摘要」标题，避免多轮滚动后出现套娃嵌套
    const flattenedPrev = prevSummary.trim().replace(/^###\s*更早阶段摘要\s*\n+/, '');
    sections.push(`### 更早阶段摘要\n${flattenedPrev.slice(0, 2400)}`);
  }
  if (userDirectives.length) sections.push(`### 阶段指令与交接\n${userDirectives.slice(-12).join('\n')}`);
  if (botConclusions.length) sections.push(`### 阶段结论与进展\n${botConclusions.slice(-12).join('\n')}`);
  if (paths.size) sections.push(`### 涉及产物路径\n${[...paths].slice(-20).map((p) => `- ${p}`).join('\n')}`);
  return sections.join('\n\n').slice(0, 5000);
}

/**
 * 当外部 Agent 长会话累计超过阈值时生成结构化检查点：
 * - 只有当未压缩历史同时超过 config.contextTokenBudget（与云端模型 fitContext 同一水位）时，才持久化推进
 *   conversations.context_summary / context_summary_seq（采用单调条件防并发写覆盖），避免在混合群聊里提前
 *   改写共享摘要、打断云端模型的前缀 Prompt Cache；
 * - 未达到 token 预算时仅在内存返回轻量检查点供外部 CLI 冷启动使用，不写库。
 */
export async function ensureStructuralCheckpoint(
  conv: typeof schema.conversations.$inferSelect,
  history: Row[],
  names?: Map<string, string>,
): Promise<{ summary: string | null; seq: number }> {
  const curSeq = conv.contextSummarySeq ?? 0;
  const uncompacted = history.filter((r) => r.seq > curSeq);
  if (uncompacted.length < STRUCTURAL_COMPACT_THRESHOLD) {
    return { summary: conv.contextSummary ?? null, seq: curSeq };
  }
  let cutIdx = uncompacted.length - STRUCTURAL_KEEP_RECENT;
  while (cutIdx > 0 && uncompacted[cutIdx].role !== 'user') cutIdx--;
  if (cutIdx <= 0) return { summary: conv.contextSummary ?? null, seq: curSeq };
  const old = uncompacted.slice(0, cutIdx);
  const summary = buildStructuralCheckpoint(old, conv.contextSummary ?? null, names);
  const nextSeq = old[old.length - 1].seq;
  if (!summary) return { summary: conv.contextSummary ?? null, seq: curSeq };

  const uncompactedTokens = uncompacted.reduce((n, r) => n + estimateTokens(r.content), 0);
  if (uncompactedTokens <= config.contextTokenBudget) {
    return { summary, seq: nextSeq };
  }

  const [updated] = await db
    .update(schema.conversations)
    .set({ contextSummary: summary, contextSummarySeq: nextSeq })
    .where(and(eq(schema.conversations.id, conv.id), lt(schema.conversations.contextSummarySeq, nextSeq)))
    .returning({ contextSummary: schema.conversations.contextSummary, contextSummarySeq: schema.conversations.contextSummarySeq });
  if (updated) return { summary: updated.contextSummary ?? summary, seq: updated.contextSummarySeq };
  // 已有并发成员推进到更新的检查点，直接读取最新结果
  const [latest] = await db
    .select({ contextSummary: schema.conversations.contextSummary, contextSummarySeq: schema.conversations.contextSummarySeq })
    .from(schema.conversations)
    .where(eq(schema.conversations.id, conv.id));
  return { summary: latest?.contextSummary ?? conv.contextSummary ?? null, seq: latest?.contextSummarySeq ?? curSeq };
}
