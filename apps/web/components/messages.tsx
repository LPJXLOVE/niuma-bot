'use client';
import type { StoredMessage } from '@/lib/api';
import { Markdown } from './markdown';
import { ToolCard } from './tool-card';

/** 把工具结果的 ToolResultOutput 还原成可展示的值 */
function unwrapOutput(o: any): { value: unknown; isError: boolean } {
  if (!o || typeof o !== 'object' || !('type' in o)) return { value: o, isError: false };
  const isError = o.type === 'error-text' || o.type === 'error-json';
  if (o.type === 'content') return { value: (o.value ?? []).map((p: any) => (p.type === 'text' ? p.text : `[${p.mediaType ?? p.type}]`)).join('\n'), isError };
  return { value: o.value, isError };
}

function userText(content: any): string {
  if (typeof content === 'string') return content;
  return (content ?? []).map((p: any) => p.text ?? '').join('');
}

export function MessageList({ messages }: { messages: StoredMessage[] }) {
  const results = new Map<string, { value: unknown; isError: boolean }>();
  for (const m of messages) {
    if (m.role !== 'tool') continue;
    for (const p of m.content.content ?? []) if (p.type === 'tool-result') results.set(p.toolCallId, unwrapOutput(p.output));
  }

  return (
    <>
      {messages.map((m) => {
        if (m.role === 'user') return <UserBubble key={m.id} text={userText(m.content.content)} />;
        if (m.role !== 'assistant') return null;
        const c = m.content.content;
        const parts: any[] = typeof c === 'string' ? [{ type: 'text', text: c }] : (c ?? []);
        return (
          <AssistantBlock key={m.id}>
            {parts.map((p, i) => {
              if (p.type === 'text' && p.text) return <Markdown key={i} text={p.text} />;
              if (p.type === 'reasoning' && p.text) return <Reasoning key={i} text={p.text} />;
              if (p.type === 'tool-call') {
                const r = results.get(p.toolCallId);
                return <ToolCard key={i} name={p.toolName} input={p.input} output={r?.value} isError={r?.isError} />;
              }
              return null;
            })}
          </AssistantBlock>
        );
      })}
    </>
  );
}

export function UserBubble({ text }: { text: string }) {
  return (
    <div className="flex justify-end">
      <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-accent px-3.5 py-2 text-white">{text}</div>
    </div>
  );
}

export function AssistantBlock({ children }: { children: React.ReactNode }) {
  return <div className="max-w-full">{children}</div>;
}

export function Reasoning({ text }: { text: string }) {
  return (
    <details className="my-1 text-xs text-muted">
      <summary className="cursor-pointer">思考过程</summary>
      <div className="mt-1 whitespace-pre-wrap border-l-2 border-line pl-2">{text}</div>
    </details>
  );
}
