'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import { Tooltip } from './tooltip';

export interface Feedback { messageId: string; rating: 'up' | 'down'; note: string }
export interface LearnedMemory { id: string; content: string; source: string; botId?: string; botName?: string }

/** 回复下方的 👍/👎：差评可以写一句为什么，Bot 会复盘并记住 */
export function FeedbackBar({ messageId, initial }: { messageId: string; initial?: Feedback }) {
  const [fb, setFb] = useState<Feedback | undefined>(initial);
  const [writing, setWriting] = useState(false);
  const [note, setNote] = useState('');
  const [sent, setSent] = useState(false);
  const send = async (rating: 'up' | 'down', n = '', finish = false) => {
    const r = await api<Feedback>(`/api/messages/${messageId}/feedback`, { method: 'POST', body: { rating, note: n } });
    setFb(r);
    if (finish || n) setSent(true);
  };
  const btn = (on: boolean) => `rounded-md px-1.5 py-0.5 text-xs transition ${on ? 'bg-accent-soft text-accent' : 'text-muted opacity-60 hover:bg-hover hover:opacity-100'}`;
  return (
    <div className="flex flex-wrap items-center gap-1 pl-1">
      <Tooltip label="有帮助">
        <button type="button" aria-label="有帮助" className={btn(fb?.rating === 'up')} onClick={() => { setWriting(false); void send('up', '', true); }}>👍</button>
      </Tooltip>
      <Tooltip label="不满意，反馈原因">
        <button
          type="button"
          aria-label="不满意，反馈原因"
          className={btn(fb?.rating === 'down')}
          onClick={() => {
            setSent(false);
            setNote(fb?.note ?? '');
            setWriting(true);
            if (fb?.rating !== 'down') void send('down');
          }}
        >
          👎
        </button>
      </Tooltip>
      {writing && (
        <form
          className="flex items-center gap-1"
          onSubmit={async (e) => {
            e.preventDefault();
            await send('down', note.trim(), true);
            setWriting(false);
          }}
        >
          <input autoFocus className="input h-7 w-64 py-0 text-xs" placeholder="哪里不好？以后应该怎么做（可选）" value={note} onChange={(e) => setNote(e.target.value)} />
          <button className="btn h-7 py-0 text-xs" type="submit">提交</button>
          <button className="px-1.5 text-xs text-muted hover:text-fg" type="button" onClick={() => { setWriting(false); setSent(true); }}>跳过</button>
        </form>
      )}
      {!writing && sent && <span className="text-xs text-muted">收到，会记住的</span>}
      {!writing && fb?.note && <span className="max-w-xs truncate text-xs text-muted">「{fb.note}」</span>}
    </div>
  );
}

/** 对话底部：这个对话里学到了什么（复盘结果），不对的可以直接删 */
export function LearnedStrip({ items, showBot = false, onChange }: { items: LearnedMemory[]; showBot?: boolean; onChange: () => void }) {
  if (!items.length) return null;
  return (
    <details className="group/learned mx-auto max-w-[min(680px,85%)] text-[13px] text-muted">
      <summary className="mx-auto flex w-fit max-w-full cursor-pointer list-none items-center gap-2 rounded-md px-1.5 py-1 text-xs hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden">
        <span className="min-w-0 truncate">🧠 从这个对话里学到了</span>
        <span className="shrink-0">{items.length} 条</span>
        <span className="shrink-0 text-accent group-open/learned:hidden">查看</span>
        <span className="hidden shrink-0 text-accent group-open/learned:inline">收起</span>
      </summary>
      <ul className="mt-1 space-y-1 border-l border-line pl-3">
        {items.map((m) => (
          <li key={m.id} className="group flex items-start gap-2">
            {showBot && m.botName && (
              <span className="mt-0.5 shrink-0 rounded bg-hover px-1.5 py-0.2 text-[11px] font-medium text-fg/80">
                {m.botName}
              </span>
            )}
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{m.content}</span>
            <button type="button" className="shrink-0 text-xs hover:text-err focus-visible:outline-2 focus-visible:outline-accent" title="这条不对，删掉" onClick={async () => { await api(`/api/memories/${m.id}`, { method: 'DELETE' }); onChange(); }}>删除</button>
          </li>
        ))}
      </ul>
    </details>
  );
}
