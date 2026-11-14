'use client';
import { useState } from 'react';
import { api } from '@/lib/api';

export interface Feedback { messageId: string; rating: 'up' | 'down'; note: string }
export interface LearnedMemory { id: string; content: string; source: string }

/** 回复下方的 👍/👎：差评可以写一句为什么，Bot 会复盘并记住 */
export function FeedbackBar({ messageId, initial }: { messageId: string; initial?: Feedback }) {
  const [fb, setFb] = useState<Feedback | undefined>(initial);
  const [writing, setWriting] = useState(false);
  const [note, setNote] = useState('');
  const [sent, setSent] = useState(false);
  const send = async (rating: 'up' | 'down', n = '') => {
    const r = await api<Feedback>(`/api/messages/${messageId}/feedback`, { method: 'POST', body: { rating, note: n } });
    setFb(r);
    if (n || rating === 'down') setSent(true);
  };
  const btn = (on: boolean) => `rounded-md px-1.5 py-0.5 text-xs transition ${on ? 'bg-accent-soft text-accent' : 'text-muted opacity-60 hover:bg-hover hover:opacity-100'}`;
  return (
    <div className="flex flex-wrap items-center gap-1 pl-1">
      <button className={btn(fb?.rating === 'up')} title="有帮助" onClick={() => send('up')}>👍</button>
      <button className={btn(fb?.rating === 'down')} title="不满意：说说哪里不好，它会记住" onClick={() => { setWriting(true); if (fb?.rating !== 'down') void send('down'); }}>👎</button>
      {writing && !sent && (
        <form className="flex items-center gap-1" onSubmit={async (e) => { e.preventDefault(); await send('down', note.trim()); setWriting(false); }}>
          <input autoFocus className="input h-7 w-64 py-0 text-xs" placeholder="哪里不好？以后应该怎么做（可选）" value={note} onChange={(e) => setNote(e.target.value)} />
          <button className="btn h-7 py-0 text-xs" type="submit">提交</button>
        </form>
      )}
      {sent && <span className="text-xs text-muted">收到，会记住的</span>}
      {fb?.note && !writing && <span className="max-w-xs truncate text-xs text-muted">「{fb.note}」</span>}
    </div>
  );
}

/** 对话底部：这个对话里学到了什么（复盘结果），不对的可以直接删 */
export function LearnedStrip({ items, onChange }: { items: LearnedMemory[]; onChange: () => void }) {
  if (!items.length) return null;
  return (
    <div className="mx-auto max-w-[85%] rounded-2xl border border-dashed border-line px-3.5 py-2 text-[13px] text-muted">
      <div className="mb-1 font-medium text-fg">🧠 从这个对话里学到了</div>
      <ul className="space-y-0.5">
        {items.map((m) => (
          <li key={m.id} className="group flex items-start gap-2">
            <span className="flex-1">{m.content}</span>
            <button className="shrink-0 text-xs opacity-0 transition group-hover:opacity-100 hover:text-err" title="这条不对，删掉" onClick={async () => { await api(`/api/memories/${m.id}`, { method: 'DELETE' }); onChange(); }}>删除</button>
          </li>
        ))}
      </ul>
    </div>
  );
}
