'use client';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { BotFile } from './media';
import { useI18n, useMessages } from '@/lib/i18n';
import { chatMessages } from '@/lib/i18n/locales/chat';

interface Review {
  id: string; botId: string; title: string; summary: string; pageId: string | null; path: string | null; url: string | null;
  status: 'pending' | 'approved' | 'changes_requested' | 'cancelled'; feedback: string | null; decidedByName: string | null;
}

/** 「请你审阅」卡片：通过，或写下修改意见退回给 Bot */
export function ReviewCard({ id }: { id: string }) {
  const { t } = useI18n();
  const tc = useMessages(chatMessages);
  const [r, setR] = useState<Review | null>(null);
  const [mode, setMode] = useState<'idle' | 'changes'>('idle');
  const [feedback, setFeedback] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api<Review>(`/api/reviews/${id}`).then(setR).catch(() => {}), [id]);
  useEffect(() => { load(); }, [load]);

  const decide = async (decision: 'approve' | 'changes' | 'cancel') => {
    setBusy(true);
    setErr(null);
    try {
      setR({ ...r!, ...(await api<Review>(`/api/reviews/${id}`, { method: 'POST', body: { decision, feedback } })) });
      setMode('idle');
    } catch (e: any) {
      setErr(e.message);
      load();
    }
    setBusy(false);
  };

  if (!r) return null;
  const done = r.status !== 'pending';
  return (
    <div className={`mt-1 mb-1 ml-6 max-w-md rounded-2xl border p-3.5 text-sm ${done ? 'border-line' : 'border-accent/40 bg-accent-soft/40'}`}>
      <div className="flex items-center gap-2">
        <span className="text-xs font-medium text-accent">{tc('review.badge')}</span>
        {done && (
          <span className={`ml-auto rounded-full px-2 py-0.5 text-xs ${r.status === 'approved' ? 'bg-ok/10 text-ok' : r.status === 'cancelled' ? 'bg-line/60 text-muted' : 'bg-warn/10 text-warn'}`}>
            {r.status === 'approved' ? tc('review.approved') : r.status === 'cancelled' ? tc('review.cancelled') : tc('review.changesRequested')}{r.decidedByName ? ` · ${r.decidedByName}` : ''}
          </span>
        )}
      </div>
      <div className="mt-1 font-medium">{r.title}</div>
      {r.summary && <p className="mt-1 whitespace-pre-wrap text-[13px] text-muted">{r.summary}</p>}
      {(r.pageId || r.url) && (
        <div className="mt-1.5 text-[13px]">
          {r.pageId && <Link className="text-accent hover:underline" href={`/pages/${r.pageId}`}>{tc('review.openPageArrow')}</Link>}
          {r.url && <a className="ml-3 text-accent hover:underline" href={r.url} target="_blank" rel="noreferrer">{tc('review.openLinkArrow')}</a>}
        </div>
      )}
      {r.path && (
        <div className="mt-1.5">
          <BotFile path={r.path} ownerId={r.botId} compact />
        </div>
      )}
      {done && r.feedback && <p className="mt-2 border-l-2 border-line pl-2 text-[13px] whitespace-pre-wrap text-muted">{r.feedback}</p>}
      {!done && mode === 'idle' && (
        <div className="mt-3 flex gap-2">
          <button className="btn-primary" disabled={busy} onClick={() => decide('approve')}>{tc('review.approve')}</button>
          <button className="btn" disabled={busy} onClick={() => setMode('changes')}>{tc('review.requestChanges')}</button>
          <button className="btn text-muted" disabled={busy} onClick={() => decide('cancel')}>{tc('review.cancel')}</button>
        </div>
      )}
      {!done && mode === 'changes' && (
        <div className="mt-3 space-y-2">
          <textarea className="input min-h-20 w-full" autoFocus placeholder={tc('review.feedbackPlaceholder')} value={feedback} onChange={(e) => setFeedback(e.target.value)} />
          <div className="flex gap-2">
            <button className="btn-primary" disabled={busy || !feedback.trim()} onClick={() => decide('changes')}>{tc('review.sendBack')}</button>
            <button className="btn" onClick={() => setMode('idle')}>{t('cancel')}</button>
          </div>
        </div>
      )}
      {err && <p className="mt-2 text-xs text-err">{err}</p>}
    </div>
  );
}
