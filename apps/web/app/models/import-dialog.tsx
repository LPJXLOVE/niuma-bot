'use client';

import { useEffect, useMemo, useState } from 'react';
import { Dialog } from '@/components/dialog';
import { api, teamRoleLabel, type ProviderImportResult, type ProviderImportSource } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { pagesMessages } from '@/lib/i18n/locales/pages';

export function ImportFromTeamDialog({
  sources,
  onClose,
  onImported,
}: {
  sources: ProviderImportSource[];
  onClose: () => void;
  onImported: (result: ProviderImportResult) => void;
}) {
  const { t: tc, locale } = useI18n();
  const t = useMessages(pagesMessages);
  const [sourceTeamId, setSourceTeamId] = useState(sources[0]?.teamId ?? '');
  const source = useMemo(() => sources.find((s) => s.teamId === sourceTeamId) ?? sources[0], [sources, sourceTeamId]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [includeWebSearch, setIncludeWebSearch] = useState(false);
  const [onConflict, setOnConflict] = useState<'skip' | 'overwrite'>('skip');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!source) return;
    setSelectedIds(source.providers.filter((p) => !p.conflict).map((p) => p.id));
    setIncludeWebSearch(source.webSearch.configured && !source.webSearch.conflict);
    setOnConflict('skip');
    setError(null);
  }, [source]);

  if (!source) return null;

  const selectedSet = new Set(selectedIds);
  const hasSelectedConflict =
    source.providers.some((p) => selectedSet.has(p.id) && p.conflict) ||
    (includeWebSearch && source.webSearch.configured && source.webSearch.conflict);
  const totalSelected = selectedIds.length + (includeWebSearch && source.webSearch.configured ? 1 : 0);

  function toggleProvider(id: string) {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  async function submit() {
    if (totalSelected === 0 || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api<ProviderImportResult>('/api/providers/import', {
        method: 'POST',
        body: {
          sourceTeamId: source.teamId,
          providerIds: selectedIds,
          includeWebSearch: includeWebSearch && source.webSearch.configured,
          onConflict,
        },
      });
      onImported(result);
    } catch (e: any) {
      setError(e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={t('models.import.title')}
      description={t('models.import.desc')}
      className="max-w-xl"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            {tc('cancel')}
          </button>
          <button type="button" className="btn-primary" disabled={busy || totalSelected === 0} onClick={submit}>
            {busy ? t('models.import.importing') : t('models.import.submit', { n: totalSelected })}
          </button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="space-y-1.5">
          <label htmlFor="import-source-team" className="block text-xs font-medium text-muted">
            {t('models.import.sourceTeam')}
          </label>
          {sources.length > 1 ? (
            <select
              id="import-source-team"
              data-dialog-focus
              className="input text-sm"
              value={source.teamId}
              disabled={busy}
              onChange={(e) => setSourceTeamId(e.target.value)}
            >
              {sources.map((s) => (
                <option key={s.teamId} value={s.teamId}>
                  {s.teamName}（{teamRoleLabel(s.role, locale)}）
                </option>
              ))}
            </select>
          ) : (
            <div className="flex items-center gap-2 rounded-lg border border-line bg-hover/50 px-3 py-2 text-sm">
              <span className="font-medium">{source.teamName}</span>
              <span className="rounded-full bg-active px-2 py-0.5 text-[11px] text-muted">{teamRoleLabel(source.role, locale)}</span>
            </div>
          )}
        </div>

        {source.providers.length > 0 && (
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted">{t('models.import.providersSection')}</span>
              <div className="flex items-center gap-2 text-xs">
                <button
                  type="button"
                  className="text-accent hover:underline"
                  disabled={busy}
                  onClick={() => setSelectedIds(source.providers.map((p) => p.id))}
                >
                  {t('models.import.selectAll')}
                </button>
                <button
                  type="button"
                  className="text-muted hover:text-fg hover:underline"
                  disabled={busy}
                  onClick={() => setSelectedIds(source.providers.filter((p) => !p.conflict).map((p) => p.id))}
                >
                  {t('models.import.selectNew')}
                </button>
              </div>
            </div>
            <div className="space-y-2">
              {source.providers.map((p) => {
                const checked = selectedSet.has(p.id);
                return (
                  <label
                    key={p.id}
                    className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition ${
                      checked ? 'border-accent/50 bg-accent-soft/30' : 'border-line hover:bg-hover/50'
                    }`}
                  >
                    <input
                      type="checkbox"
                      className="mt-0.5 size-4 accent-accent"
                      checked={checked}
                      disabled={busy}
                      onChange={() => toggleProvider(p.id)}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-medium">{p.name}</span>
                        <span className="rounded-full bg-active px-2 py-0.5 text-[11px] text-muted">{t(`models.kind.${p.kind}`)}</span>
                        {p.conflict && (
                          <span className="rounded-full bg-warn/15 px-2 py-0.5 text-[11px] text-warn">
                            {t('models.import.conflictBadge')}
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 truncate font-mono text-xs text-muted">
                        {p.baseUrl ?? t('models.defaultBaseUrl')} · {p.apiKeyMasked ?? t('models.noKey')}
                      </div>
                      <div className="mt-1 text-xs text-muted">
                        {p.imageModelsCount > 0
                          ? t('models.import.modelsSummaryWithImg', { chat: p.modelsCount, img: p.imageModelsCount })
                          : t('models.import.modelsSummary', { chat: p.modelsCount })}
                      </div>
                    </div>
                  </label>
                );
              })}
            </div>
          </div>
        )}

        {source.webSearch.configured && (
          <div className="space-y-2">
            <span className="block text-xs font-medium text-muted">{t('models.import.webSearchSection')}</span>
            <label
              className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition ${
                includeWebSearch ? 'border-accent/50 bg-accent-soft/30' : 'border-line hover:bg-hover/50'
              }`}
            >
              <input
                type="checkbox"
                className="mt-0.5 size-4 accent-accent"
                checked={includeWebSearch}
                disabled={busy}
                onChange={(e) => setIncludeWebSearch(e.target.checked)}
              />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-sm font-medium">{t('models.import.webSearchLabel')}</span>
                  <span className="rounded-full bg-active px-2 py-0.5 text-[11px] text-muted">
                    {source.webSearch.enabled ? t('models.import.webSearchEnabled') : t('models.import.webSearchDisabled')}
                  </span>
                  {source.webSearch.conflict && (
                    <span className="rounded-full bg-warn/15 px-2 py-0.5 text-[11px] text-warn">
                      {t('models.import.conflictBadge')}
                    </span>
                  )}
                </div>
              </div>
            </label>
          </div>
        )}

        {hasSelectedConflict && (
          <div className="space-y-1.5 rounded-xl border border-line bg-hover/40 p-3">
            <div className="text-xs font-medium text-muted">{t('models.import.conflictPolicy')}</div>
            <div className="flex flex-wrap gap-4 pt-0.5 text-xs">
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="radio"
                  name="import-conflict-policy"
                  checked={onConflict === 'skip'}
                  disabled={busy}
                  onChange={() => setOnConflict('skip')}
                />
                <span>{t('models.import.conflictSkip')}</span>
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="radio"
                  name="import-conflict-policy"
                  checked={onConflict === 'overwrite'}
                  disabled={busy}
                  onChange={() => setOnConflict('overwrite')}
                />
                <span>{t('models.import.conflictOverwrite')}</span>
              </label>
            </div>
          </div>
        )}

        <p className="text-xs text-muted">{t('models.import.copyNotice')}</p>
        {error && <div className="rounded-xl bg-err/10 px-3 py-2 text-sm text-err">{error}</div>}
      </div>
    </Dialog>
  );
}
