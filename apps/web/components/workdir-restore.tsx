'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import { useDeleteConfirmation } from '@/components/delete-confirmation';

interface Changes { available: boolean; createdAt?: number; deleted: string[]; modified: string[]; truncated: boolean }
const SHOW = 20;

/**
 * 本机 Bot 的运行前快照：这一轮运行删掉、改掉了工作目录里哪些文件，可以一键恢复到运行之前。
 * 新建的文件不动；后面的运行又改过的，也会一起恢复成这次运行之前的样子（按快照对比的是「现在」）。
 */
export function WorkdirRestore({ runId }: { runId: string }) {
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
      title: '恢复到这次运行之前？',
      description: `${changes.deleted.length ? `被删除的 ${changes.deleted.length} 个文件会放回来。` : ''}${n ? `被改动的 ${n} 个文件会变回运行前的样子，现在的版本会被覆盖。` : ''}运行里新建的文件不动。`,
      confirmLabel: '恢复',
    })) return;
    setBusy(true);
    setError('');
    try {
      const r = await api<{ restored: string[]; skipped: string[] }>(`/api/runs/${runId}/workdir-restore`, { method: 'POST', body: {} });
      setResult(`已恢复 ${r.restored.length} 个文件${r.skipped.length ? `，跳过 ${r.skipped.length} 个（那个位置现在是新建的目录，或路径指向工作目录外）` : ''}`);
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
      <div className="text-xs text-muted">{title}（{items.length}{changes?.truncated ? '+' : ''}）</div>
      <ul className="mt-0.5 space-y-0.5 font-mono text-xs [overflow-wrap:anywhere]">
        {items.slice(0, SHOW).map((p) => <li key={p}>{p}</li>)}
        {items.length > SHOW && <li className="text-muted">…还有 {items.length - SHOW} 个</li>}
      </ul>
    </div>
  );

  return (
    <div className="pl-0.5">
      <button type="button" onClick={load} aria-expanded={open} className="inline-flex items-center gap-1 rounded-full border border-line px-2.5 py-1 text-xs text-muted transition hover:bg-hover hover:text-fg">
        工作目录的改动
      </button>
      {open && (
        <div className="mt-1.5 w-full max-w-[min(560px,100%)] space-y-2 rounded-2xl border border-line bg-panel p-3 text-sm">
          {!changes && !error && <div className="text-xs text-muted">正在对比…</div>}
          {changes && !changes.available && <div className="text-xs text-muted">这次运行的快照已经过期清理了（只保留最近 5 次、最多 3 天）。</div>}
          {changes?.available && total === 0 && !result && <div className="text-xs text-muted">和这次运行之前相比，没有文件被删除或改动（新建的文件不算）。</div>}
          {changes?.available && total > 0 && (
            <>
              <p className="text-xs text-muted">和这次运行开始前相比。恢复只会把下面的文件变回原样，运行里新建的文件不动。</p>
              {list('被删除的', changes.deleted)}
              {list('被改动的', changes.modified)}
              <div className="flex justify-end">
                <button type="button" onClick={restore} disabled={busy} className="btn-primary h-8 px-3 text-xs disabled:opacity-50">{busy ? '恢复中…' : '恢复到这次运行之前'}</button>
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
