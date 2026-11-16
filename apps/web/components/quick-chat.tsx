'use client';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { api, refreshSidebar, type BotOverview } from '@/lib/api';
import { Avatar } from './avatar';

/** ⌘K（Windows 上 Ctrl+K）：在任何页面弹出一个输入框，发给选中的 Bot，然后打开那个对话 */
export function QuickChat({ bots }: { bots: BotOverview[] | null }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [botId, setBotId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen((o) => !o);
      }
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => {
    if (open) setTimeout(() => ref.current?.focus(), 0);
    else setErr(null);
  }, [open]);

  const list = bots ?? [];
  const current = list.find((b) => b.id === botId) ?? list.find((b) => b.isPrimary) ?? list[0];

  async function send() {
    if (!text.trim() || !current || busy) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ conversationId: string }>('/api/chat', { method: 'POST', body: { botId: current.id, text: text.trim() } });
      setText('');
      setOpen(false);
      refreshSidebar();
      router.push(`/b/${current.id}?c=${r.conversationId}`);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 px-4 pt-[15vh]" onClick={() => setOpen(false)}>
      <div className="w-full max-w-xl rounded-2xl border border-line bg-panel p-3 shadow-soft" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="快捷对话">
        <div className="mb-2 flex gap-1.5 overflow-x-auto">
          {list.slice(0, 8).map((b) => (
            <button key={b.id} onClick={() => setBotId(b.id)} className={`flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-1 text-sm ${current?.id === b.id ? 'border-accent bg-accent-soft' : 'border-line hover:bg-hover'}`}>
              <Avatar id={b.id} emoji={b.avatar} size={18} />
              {b.name}
            </button>
          ))}
        </div>
        <textarea
          ref={ref}
          className="input min-h-20 resize-none"
          placeholder={current ? `让 ${current.name} 做点什么…（Enter 发送，Shift+Enter 换行）` : '还没有 Bot'}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
        />
        <div className="mt-2 flex items-center justify-between text-xs text-muted">
          <span>{err ? <span className="text-err">{err}</span> : 'Esc 关闭'}</span>
          <button className="btn-primary py-1 text-sm" disabled={!text.trim() || !current || busy} onClick={send}>{busy ? '发送中…' : '发送'}</button>
        </div>
      </div>
    </div>
  );
}
