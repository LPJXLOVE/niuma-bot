/** 从数据库里的对话记录还原进展检测要的工具事件（evals/replay-progress.ts 和分析脚本共用） */
import type { ToolEvent } from '../src/agent/progress.ts';

/**
 * 数据库里存的是模型看到的工具结果（toModelOutput 之后），不是工具的原始返回：
 * 手机界面是一段文字，浏览器是 JSON 文字。还原成检测器在运行时拿到的形状。
 */
export function eventsOf(messages: { content: any }[]): ToolEvent[] {
  const inputs = new Map<string, unknown>();
  const out: ToolEvent[] = [];
  for (const m of messages) {
    const parts = Array.isArray(m.content?.content) ? m.content.content : [];
    for (const p of parts) {
      if (p.type === 'tool-call') inputs.set(p.toolCallId, p.input);
      if (p.type !== 'tool-result') continue;
      let v = p.output?.value;
      if (p.output?.type === 'content' && Array.isArray(v)) {
        const text = v.filter((x: any) => x.type === 'text').map((x: any) => x.text).join('\n');
        if (p.toolName === 'mobile_snapshot') v = { textTree: text };
        else {
          try {
            v = JSON.parse(text);
          } catch {
            v = { text };
          }
        }
      } else if (p.output?.type === 'error-text' || p.output?.type === 'error-json') v = { error: p.output.value };
      out.push({ toolName: p.toolName, input: inputs.get(p.toolCallId), output: v });
    }
  }
  return out;
}

/** 用户在下一条消息里抱怨在打转：最强的「卡住」信号（2026-11-30 的用户原话：「为什么在一直循环」「为什么操作手机的页面一直在重复」） */
export const COMPLAINT = /为什么.{0,16}(?:循环|重复|卡住|卡在|一直)|一直在(?:循环|重复|转|打开|点)|(?:又|还)在(?:循环|重复)|死循环|原地打转|卡住了|卡在这|怎么还在|\b(?:stuck|in a loop|keeps? (?:repeating|looping))\b/i;
