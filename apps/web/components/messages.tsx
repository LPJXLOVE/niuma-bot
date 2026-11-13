'use client';
import type { StoredMessage } from '@/lib/api';
import { ClockIcon, BoltIcon } from './icons';
import { Markdown } from './markdown';
import { ToolCard } from './tool-card';

function unwrapOutput(o: any): { value: unknown; isError: boolean } {
  if (!o || typeof o !== 'object' || !('type' in o)) return { value: o, isError: false };
  const isError = o.type === 'error-text' || o.type === 'error-json';
  if (o.type === 'content') return { value: (o.value ?? []).map((p: any) => (p.type === 'text' ? p.text : `[${p.mediaType ?? p.type}]`)).join('\n'), isError };
  return { value: o.value, isError };
}

const userText = (content: any): string => (typeof content === 'string' ? content : (content ?? []).map((p: any) => p.text ?? '').join(''));

export function timeLabel(iso: string) {
  const d = new Date(iso);
  const now = new Date();
  const t = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  const days = Math.floor((new Date(now.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 86400000);
  if (days === 0) return `今天 ${t}`;
  if (days === 1) return `昨天 ${t}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${t}`;
}

export function TimeDivider({ iso }: { iso: string }) {
  return <div className="py-2 text-center text-xs text-muted">{timeLabel(iso)}</div>;
}

export function SystemLine({ icon, children }: { icon?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-center gap-1.5 py-1 text-xs text-muted">
      {icon}
      <span className="truncate">{children}</span>
    </div>
  );
}

export function MessageList({ messages }: { messages: StoredMessage[] }) {
  const results = new Map<string, { value: unknown; isError: boolean }>();
  for (const m of messages) {
    if (m.role !== 'tool') continue;
    for (const p of m.content.content ?? []) if (p.type === 'tool-result') results.set(p.toolCallId, unwrapOutput(p.output));
  }

  let lastTime = 0;
  return (
    <>
      {messages.map((m) => {
        if (m.role === 'tool') return null;
        const t = new Date(m.createdAt).getTime();
        const divider = t - lastTime > 15 * 60 * 1000 ? <TimeDivider iso={m.createdAt} /> : null;
        lastTime = t;

        if (m.role === 'user') {
          const text = userText(m.content.content);
          const routine = text.match(/^【定时任务：(.+?)】\n?([\s\S]*)$/);
          const delegated = text.match(/^【来自 (.+?) 的委派任务】\n?([\s\S]*)$/);
          if (routine || delegated) {
            return (
              <div key={m.id}>
                {divider}
                <SystemLine icon={routine ? <ClockIcon className="size-3.5" /> : <BoltIcon className="size-3.5" />}>
                  {routine ? `定时任务 · ${routine[1]}` : `${delegated![1]} 委派了一个任务`}
                </SystemLine>
                <div className="mx-auto mt-1 max-w-[80%] rounded-2xl border border-dashed border-line px-3.5 py-2 text-center text-[13px] text-muted">{(routine ?? delegated)![2]}</div>
              </div>
            );
          }
          return (
            <div key={m.id}>
              {divider}
              <UserBubble text={text.replace(/^【用户调用了技能 \/(\S+)，[^】]*】\n?/, '/$1 ')} />
            </div>
          );
        }

        const c = m.content.content;
        const parts: any[] = typeof c === 'string' ? [{ type: 'text', text: c }] : (c ?? []);
        return (
          <div key={m.id} className="space-y-1.5">
            {divider}
            {parts.map((p, i) => {
              if (p.type === 'text' && p.text?.trim()) return <BotBubble key={i} text={p.text} />;
              if (p.type === 'reasoning' && p.text) return <Reasoning key={i} text={p.text} />;
              if (p.type === 'tool-call') {
                const r = results.get(p.toolCallId);
                return <ToolCard key={i} name={p.toolName} input={p.input} output={r?.value} isError={r?.isError} />;
              }
              return null;
            })}
          </div>
        );
      })}
    </>
  );
}

export function UserBubble({ text }: { text: string }) {
  return (
    <div className="flex justify-end">
      <div className="max-w-[min(560px,80%)] rounded-[20px] rounded-br-md bg-accent px-3.5 py-2 whitespace-pre-wrap text-white">{text}</div>
    </div>
  );
}

export function BotBubble({ text, streaming }: { text: string; streaming?: boolean }) {
  return (
    <div className="flex">
      <div className={`max-w-[min(680px,85%)] rounded-[20px] rounded-bl-md bg-bubble px-3.5 py-2 ${streaming ? 'after:ml-0.5 after:inline-block after:h-3.5 after:w-1.5 after:animate-pulse after:rounded-sm after:bg-fg/40' : ''}`}>
        <Markdown text={text} />
      </div>
    </div>
  );
}

export function Reasoning({ text }: { text: string }) {
  return (
    <details className="max-w-[min(680px,85%)] text-[13px] text-muted">
      <summary className="cursor-pointer py-1 select-none">💭 思考过程</summary>
      <div className="mt-1 border-l-2 border-line pl-3 whitespace-pre-wrap">{text}</div>
    </details>
  );
}

export function TypingDots() {
  return (
    <div className="flex">
      <div className="flex gap-1 rounded-[20px] rounded-bl-md bg-bubble px-4 py-3">
        {[0, 150, 300].map((d) => (
          <span key={d} className="size-1.5 animate-bounce rounded-full bg-muted" style={{ animationDelay: `${d}ms` }} />
        ))}
      </div>
    </div>
  );
}
