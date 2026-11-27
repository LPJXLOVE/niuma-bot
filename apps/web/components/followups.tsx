'use client';
import { useState } from 'react';
import { api, type Attachment, type Followup } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { chatMessages } from '@/lib/i18n/locales/chat';
import { UserBubble } from './messages';
import { RefreshIcon } from './icons';

/**
 * Bot 工作时你又发的消息：显示在当前进度下面，标出它现在的状态。
 * 还没交给 Bot 的可以撤回；已经在交给它的不能撤回。
 */
export function FollowupList({ conversationId, items, steerable }: { conversationId: string; items: Followup[]; steerable: boolean }) {
  const tc = useMessages(chatMessages);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  if (!items.length) return null;
  return (
    <div className="space-y-2">
      {items.map((f) => {
        const label = f.status === 'delivered'
          ? tc('followup.delivered')
          : f.status === 'sending'
            ? tc('followup.sending')
            : steerable && !f.attachments.length
              ? tc('followup.nextStep')
              : tc('followup.afterTurn');
        return (
          <div key={f.id} className={f.status === 'queued' ? 'opacity-70' : ''}>
            <UserBubble text={f.text} attachments={f.attachments as Attachment[]} />
            <div className="flex items-center justify-end gap-2 pt-1 pr-1 text-[11px] text-muted">
              {f.status !== 'delivered' && <span className="size-1.5 animate-pulse rounded-full bg-accent" aria-hidden="true" />}
              <span>{label}</span>
              {f.status === 'queued' && (
                <button
                  type="button"
                  disabled={busy === f.id}
                  className="rounded-full px-1.5 py-0.5 hover:bg-hover hover:text-fg"
                  onClick={async () => {
                    setBusy(f.id);
                    setErr(null);
                    await api(`/api/conversations/${conversationId}/followups/${f.id}`, { method: 'DELETE' }).catch((e) => setErr(e.message));
                    setBusy(null);
                  }}
                >
                  {tc('followup.withdraw')}
                </button>
              )}
            </div>
          </div>
        );
      })}
      {err && <div className="text-right text-xs text-err">{err}</div>}
    </div>
  );
}

/** 没发出去的消息：留在原处，可以重试或放回输入框修改 */
export function FailedSend({ text, attachments, previews, error, onRetry, onEdit, onDiscard }: {
  text: string; attachments: Attachment[]; previews: Record<string, string>; error: string;
  onRetry: () => void; onEdit: () => void; onDiscard: () => void;
}) {
  const { t, isEn } = useI18n();
  const tc = useMessages(chatMessages);
  const colon = isEn ? ': ' : '：';
  return (
    <div>
      <div className="opacity-60"><UserBubble text={text} attachments={attachments} localPreviews={previews} /></div>
      <div className="flex flex-wrap items-center justify-end gap-1 pt-1 pr-1 text-[11px]">
        <span className="text-err" title={error}>{tc('followup.notSent')}{error ? `${colon}${error.slice(0, 60)}` : ''}</span>
        <button type="button" className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 font-medium text-accent hover:bg-hover" onClick={onRetry}>
          <RefreshIcon className="size-3" />{t('retry')}
        </button>
        <button type="button" className="rounded-full px-1.5 py-0.5 text-muted hover:bg-hover hover:text-fg" onClick={onEdit}>{tc('followup.modify')}</button>
        <button type="button" className="rounded-full px-1.5 py-0.5 text-muted hover:bg-hover hover:text-fg" onClick={onDiscard}>{t('delete')}</button>
      </div>
    </div>
  );
}
