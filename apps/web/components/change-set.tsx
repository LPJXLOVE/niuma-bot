'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useMessages } from '@/lib/i18n';
import { chatMessages } from '@/lib/i18n/locales/chat';
import { useDeleteConfirmation } from '@/components/delete-confirmation';

/**
 * 改动单（见服务端 lib/change-sets.ts）：
 * - ChangeSetPicker：审批卡片里逐条勾选要改的条目
 * - ChangeSetCard：对话里的执行回执（每条的结果），做成功的条目可以一键按改前的值回滚
 */

export interface ChangeItem { id: string; target: string; field?: string; before?: string; after: string; note?: string; selected?: boolean; result?: 'done' | 'failed' | 'skipped'; error?: string }
interface ChangeSetRow {
  id: string; title: string; status: 'pending' | 'approved' | 'denied' | 'expired' | 'done';
  scope: { kind: 'site_actions' | 'connector_write'; where: string };
  items: ChangeItem[]; rollbackOf?: string | null; rollbacks?: { id: string; status: string }[];
}

const SHOW = 12;

function useScopeText() {
  const tc = useMessages(chatMessages);
  return (s?: ChangeSetRow['scope']) => (!s ? '' : s.kind === 'site_actions' ? tc('changeSet.scopeSite', { where: s.where }) : tc('changeSet.scopeConnector', { where: s.where }));
}

function Change({ item }: { item: ChangeItem }) {
  const tc = useMessages(chatMessages);
  return (
    <span className="[overflow-wrap:anywhere]">
      <span className="text-muted line-through decoration-muted/50">{item.before || tc('changeSet.empty')}</span>
      <span className="px-1 text-muted">→</span>
      <span className="font-medium">{item.after}</span>
    </span>
  );
}

/** 审批卡片里的改动表：勾选要改的条目（默认全选） */
export function ChangeSetPicker({ input, selected, onChange }: { input: any; selected: Set<string>; onChange: (next: Set<string>) => void }) {
  const tc = useMessages(chatMessages);
  const scopeText = useScopeText();
  const [all, setAll] = useState(false);
  const items: ChangeItem[] = Array.isArray(input?.items) ? input.items : [];
  const shown = all ? items : items.slice(0, SHOW);
  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id); else next.add(id);
    onChange(next);
  };
  return (
    <div className="space-y-2">
      <div>
        {input?.title && <div className="text-sm font-medium">{input.title}</div>}
        <div className="text-xs text-muted">{scopeText(input?.scope)} · {tc('changeSet.count', { n: items.length })}</div>
      </div>
      <p className="text-xs text-muted">{tc('changeSet.hint')}</p>
      <div className="flex items-center gap-3 text-xs">
        <span className="text-muted">{tc('changeSet.selectedCount', { n: selected.size, total: items.length })}</span>
        <button type="button" className="text-accent hover:underline" onClick={() => onChange(new Set(items.map((i) => i.id)))}>{tc('changeSet.selectAll')}</button>
        <button type="button" className="text-accent hover:underline" onClick={() => onChange(new Set())}>{tc('changeSet.selectNone')}</button>
      </div>
      <div className="max-h-80 overflow-auto rounded-xl border border-line bg-panel/70">
        <table className="w-full text-left text-xs">
          <thead className="sticky top-0 bg-panel text-muted">
            <tr><th className="w-8 p-2" /><th className="p-2 font-normal">{tc('changeSet.colTarget')}</th><th className="p-2 font-normal">{tc('changeSet.colField')}</th><th className="p-2 font-normal">{tc('changeSet.colChange')}</th></tr>
          </thead>
          <tbody>
            {shown.map((i) => (
              <tr key={i.id} className={`border-t border-line align-top ${selected.has(i.id) ? '' : 'opacity-50'}`}>
                <td className="p-2"><input type="checkbox" aria-label={i.target} checked={selected.has(i.id)} onChange={() => toggle(i.id)} /></td>
                <td className="p-2 [overflow-wrap:anywhere]">{i.target}{i.note && <div className="mt-0.5 text-muted">{i.note}</div>}</td>
                <td className="p-2 text-muted">{i.field}</td>
                <td className="p-2"><Change item={i} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!all && items.length > SHOW && <button type="button" className="text-xs text-accent hover:underline" onClick={() => setAll(true)}>{tc('changeSet.more', { n: items.length - SHOW })}</button>}
    </div>
  );
}

const RESULT_TONE: Record<string, string> = { done: 'bg-ok/15 text-ok', failed: 'bg-err/10 text-err', skipped: 'bg-hover text-muted', waiting: 'bg-hover text-muted', excluded: 'bg-hover text-muted' };

/** 对话里的执行回执：每条的结果；执行中自动刷新；做成功的可以一键回滚 */
export function ChangeSetCard({ id }: { id: string }) {
  const tc = useMessages(chatMessages);
  const scopeText = useScopeText();
  const confirm = useDeleteConfirmation();
  const [cs, setCs] = useState<ChangeSetRow | null>(null);
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(() => api<ChangeSetRow>(`/api/change-sets/${id}`).then(setCs).catch((e) => setError(e.message)), [id]);
  useEffect(() => { void load(); }, [load]);
  // 还在审批或执行中：定时刷新；对话里有动静（openbot:refresh）也刷新
  useEffect(() => {
    const live = !cs || cs.status === 'pending' || cs.status === 'approved' || cs.rollbacks?.some((r) => r.status === 'pending' || r.status === 'approved');
    const t = live ? setInterval(() => void load(), 4000) : null;
    const onRefresh = () => void load();
    window.addEventListener('openbot:refresh', onRefresh);
    return () => { if (t) clearInterval(t); window.removeEventListener('openbot:refresh', onRefresh); };
  }, [cs, load]);

  if (!cs) return <div className="text-xs text-muted">{error || tc('changeSet.loading')}</div>;
  const resultOf = (i: ChangeItem) => (i.selected === false ? 'excluded' : i.result ?? 'waiting');
  const count = (r: string) => cs.items.filter((i) => resultOf(i) === r).length;
  const done = cs.items.filter((i) => i.selected !== false && i.result === 'done');
  const shown = all ? cs.items : cs.items.slice(0, SHOW);
  const hasRollback = (cs.rollbacks ?? []).length > 0;

  async function rollback() {
    if (busy || !cs) return;
    const lines = done.slice(0, 20).map((i) => `${i.target}${i.field ? ` · ${i.field}` : ''}：${i.after} → ${i.before || tc('changeSet.empty')}`);
    if (!await confirm({
      title: tc('changeSet.confirmTitle', { n: done.length }),
      description: `${lines.join('\n')}${done.length > 20 ? '\n…' : ''}`,
      confirmLabel: tc('changeSet.confirmAction'),
    })) return;
    setBusy(true);
    setError('');
    try {
      const r = await api<{ items: number }>(`/api/change-sets/${cs.id}/rollback`, { method: 'POST', body: {} });
      setNote(tc('changeSet.rollbackStarted', { n: r.items }));
      await load();
      window.dispatchEvent(new Event('openbot:refresh'));
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="w-full max-w-[min(640px,100%)] space-y-2 rounded-2xl border border-line bg-panel p-3 text-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="min-w-0">
          <div className="font-medium [overflow-wrap:anywhere]">{cs.rollbackOf && <span className="mr-1 text-xs text-muted">{tc('changeSet.rollbackOf')}</span>}{cs.title}</div>
          <div className="text-xs text-muted">{scopeText(cs.scope)} · {tc('changeSet.count', { n: cs.items.length })}</div>
        </div>
        <span className="shrink-0 rounded-full bg-hover px-2 py-0.5 text-xs">{tc(`changeSet.status.${cs.status}` as any)}</span>
      </div>
      {(cs.status === 'approved' || cs.status === 'done') && (
        <div className="text-xs text-muted">{tc('changeSet.summary', { done: count('done'), failed: count('failed'), skipped: count('skipped') })}</div>
      )}
      <div className="max-h-80 overflow-auto rounded-xl border border-line">
        <table className="w-full text-left text-xs">
          <thead className="sticky top-0 bg-panel text-muted">
            <tr><th className="p-2 font-normal">{tc('changeSet.colTarget')}</th><th className="p-2 font-normal">{tc('changeSet.colChange')}</th><th className="p-2 font-normal">{tc('changeSet.colResult')}</th></tr>
          </thead>
          <tbody>
            {shown.map((i) => {
              const r = resultOf(i);
              return (
                <tr key={i.id} className={`border-t border-line align-top ${r === 'excluded' ? 'opacity-50' : ''}`}>
                  <td className="p-2 [overflow-wrap:anywhere]">{i.target}{i.field && <span className="text-muted"> · {i.field}</span>}</td>
                  <td className="p-2"><Change item={i} /></td>
                  <td className="p-2">
                    <span className={`rounded-full px-1.5 py-0.5 whitespace-nowrap ${RESULT_TONE[r]}`}>{tc(`changeSet.result.${r}` as any)}</span>
                    {i.error && <div className="mt-0.5 text-err/90 [overflow-wrap:anywhere]">{i.error}</div>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {!all && cs.items.length > SHOW && <button type="button" className="text-xs text-accent hover:underline" onClick={() => setAll(true)}>{tc('changeSet.more', { n: cs.items.length - SHOW })}</button>}
      {!cs.rollbackOf && hasRollback && !note && <div className="text-right text-xs text-muted">{tc('changeSet.rollbackExists')} · {tc(`changeSet.status.${cs.rollbacks!.at(-1)!.status}` as any)}</div>}
      {/* 已经回滚过就不再给按钮：再回滚一次等于把回滚又撤掉 */}
      {!cs.rollbackOf && !hasRollback && done.length > 0 && (
        <div className="flex justify-end">
          <button type="button" onClick={rollback} disabled={busy} className="btn h-8 px-3 text-xs disabled:opacity-50">{busy ? tc('changeSet.rollingBack') : tc('changeSet.rollback')}</button>
        </div>
      )}
      {note && <div className="text-xs text-ok" role="status">{note}</div>}
      {error && <div className="text-xs text-err" role="alert">{error}</div>}
    </div>
  );
}
