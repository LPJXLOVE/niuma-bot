import { generateText, type LanguageModel, type ModelMessage } from 'ai';
import { eq } from 'drizzle-orm';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';

type Row = typeof schema.messages.$inferSelect;

const OLD_TOOL_OUTPUT_LIMIT = 3000;

/** 粗略估算 token：中文约 1 字 1 token，英文约 4 字符 1 token，这里按 2 字符 1 token 保守估计；图片按 1500 */
export function estimateTokens(m: unknown): number {
  let images = 0;
  const json = JSON.stringify(m, (k, v) => {
    if ((k === 'image' || k === 'data') && typeof v === 'string' && v.length > 200) {
      images++;
      return '';
    }
    return v;
  });
  return Math.ceil(json.length / 2) + images * 1500;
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
        prompt: `请把下面这段对话压缩成一份简洁的中文工作摘要，供你之后继续工作时参考。保留：用户的目标和要求、已做出的决定、已完成的步骤和关键结果（文件路径、数据、链接）、还没完成的事项。不要编造。\n\n${summary ? `【更早的摘要】\n${summary}\n\n` : ''}【对话】\n${transcript(old).slice(0, budget * 2)}`,
      });
      summary = r.text.trim();
      rows = rows.slice(cut);
      await db
        .update(schema.conversations)
        .set({ contextSummary: summary, contextSummarySeq: old[old.length - 1].seq })
        .where(eq(schema.conversations.id, conv.id));
    }
  }

  const lastUserIdx = rows.map((r) => r.role).lastIndexOf('user');
  const messages = rows.map((r, i) => (i < lastUserIdx ? trimOldToolOutput(r.content as ModelMessage) : (r.content as ModelMessage)));
  return { messages, summary };
}
