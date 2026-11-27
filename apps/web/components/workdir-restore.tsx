'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { chatMessages } from '@/lib/i18n/locales/chat';
import { useDeleteConfirmation } from '@/components/delete-confirmation';

interface Changes { available: boolean; createdAt?: number; deleted: string[]; modified: string[]; truncated: boolean }
const SHOW = 20;

/**
 * 本机 Bot 的运行前快照：这一轮运行删掉、改掉了工作目录里哪些文件，可以一键恢复到运行之前。
 * 新建的文件不动；后面的运行又改过的，也会一起恢复成这次运行之前的样子（按快照对比的是「现在」）。
 */
export function WorkdirRestore({ runId }: { runId: string }) {
  const { isEn } = useI18n();
  const tc = useMessages(chatMessages);
  const confirm = useDeleteConfirmation();
  const [open, setOpen] = useState(false);
  const [changes, setChanges] = useState<Changes | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState('');
  const [error, setError] = useState('');

  async function load() {
    setOpen((o) => !o);
    if (changes || open) return;
    setError('');
    try { setChanges(await api<Changes>(`/api/runs/${runId}/workdir-changes`)); } catch (e: any) { setError(e.message); }
  }
  async function restore() {
    if (busy || !changes) return;
    // 被改动的文件会被覆盖成运行前的版本：Bot 在这些文件上的新改动会丢，先确认
    const n = changes.modified.length;
    if (!await confirm({
      title: tc('workdir.confirmTitle'),
      description: `${changes.deleted.length ? tc('workdir.confirmDeleted', { n: changes.deleted.length }) : ''}${n ? tc('workdir.confirmModified', { n }) : ''}${tc('workdir.confirmNewUntouched')}`,
      confirmLabel: tc('workdir.confirmAction'),
    })) return;
    setBusy(true);
    setError('');
    try {
      const r = await api<{ restored: string[]; skipped: string[] }>(`/api/runs/${runId}/workdir-restore`, { method: 'POST', body: {} });
      setResult(r.skipped.length
        ? tc('workdir.restoredWithSkipped', { n: r.restored.length, skipped: r.skipped.length })
        : tc('workdir.restored', { n: r.restored.length }));
      setChanges(await api<Changes>(`/api/runs/${runId}/workdir-changes`));
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  const total = changes ? changes.deleted.length + changes.modified.length : 0;
  const list = (title: string, items: string[]) => items.length > 0 && (
    <div>
      <div className="text-xs text-muted">{isEn ? `${title} (${items.length}${changes?.truncated ? '+' : ''})` : `${title}（${items.length}${changes?.truncated ? '+' : ''}）`}</div>
      <ul className="mt-0.5 space-y-0.5 font-mono text-xs [overflow-wrap:anywhere]">
        {items.slice(0, SHOW).map((p) => <li key={p}>{p}</li>)}
        {items.length > SHOW && <li className="text-muted">{tc('workdir.moreItems', { n: items.length - SHOW })}</li>}
      </ul>
    </div>
  );

  return (
    <div className="pl-0.5">
      <button type="button" onClick={load} aria-expanded={open} className="inline-flex items-center gap-1 rounded-full border border-line px-2.5 py-1 text-xs text-muted transition hover:bg-hover hover:text-fg">
        {tc('workdir.button')}
      </button>
      {open && (
        <div className="mt-1.5 w-full max-w-[min(560px,100%)] space-y-2 rounded-2xl border border-line bg-panel p-3 text-sm">
          {!changes && !error && <div className="text-xs text-muted">{tc('workdir.comparing')}</div>}
          {changes && !changes.available && <div className="text-xs text-muted">{tc('workdir.expired')}</div>}
          {changes?.available && total === 0 && !result && <div className="text-xs text-muted">{tc('workdir.noChanges')}</div>}
          {changes?.available && total > 0 && (
            <>
              <p className="text-xs text-muted">{tc('workdir.hint')}</p>
              {list(tc('workdir.deleted'), changes.deleted)}
              {list(tc('workdir.modified'), changes.modified)}
              <div className="flex justify-end">
                <button type="button" onClick={restore} disabled={busy} className="btn-primary h-8 px-3 text-xs disabled:opacity-50">{busy ? tc('tool.restoring') : tc('workdir.restoreButton')}</button>
              </div>
            </>
          )}
          {result && <div className="text-xs text-ok" role="status">{result}</div>}
          {error && <div className="text-xs text-err" role="alert">{error}</div>}
        </div>
      )}
    </div>
  );
}
