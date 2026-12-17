'use client';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import { useEffect, useState } from 'react';
import { PageHeader } from '@/components/shell';
import { CopyIcon, EditIcon, PlusIcon, RefreshIcon, TrashIcon } from '@/components/icons';
import { api, type AuthState, type Bot, type Provider, type ProviderImportResult, type ProviderImportSource } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { pagesMessages } from '@/lib/i18n/locales/pages';
import { Editor, Notice, empty, toDraft, usersOf, type Draft, type Note, type Preset } from './editor';
import { ImageModelsTab } from './image-models';
import { ImportFromTeamDialog } from './import-dialog';
import { LocalAgentsTab } from './local-agents';
import { WebSearchTab } from './web-search';

type Tab = 'chat' | 'image' | 'search' | 'local';

export default function ModelsPage() {
  const { t: tc } = useI18n();
  const t = useMessages(pagesMessages);
  const confirmDelete = useDeleteConfirmation();
  const [list, setList] = useState<Provider[] | null>(null);
  const [presets, setPresets] = useState<Preset[]>([]);
  const [bots, setBots] = useState<Bot[]>([]);
  const [isAdmin, setIsAdmin] = useState(false);
  const [importSources, setImportSources] = useState<ProviderImportSource[]>([]);
  const [importing, setImporting] = useState(false);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [searchVersion, setSearchVersion] = useState(0);
  const [localCount, setLocalCount] = useState(0);
  const [tab, setTabState] = useState<Tab>('chat');
  /** 正在编辑：'new' = 新建；'preset:名字' = 从预设新建；否则是服务商 id */
  const [editing, setEditing] = useState<{ key: string; focusImage?: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = () => api<Provider[]>('/api/providers').then(setList).catch((e) => setError(e.message));
  const loadImportSources = () => api<ProviderImportSource[]>('/api/providers/import-sources').then(setImportSources).catch(() => setImportSources([]));
  useEffect(() => {
    load();
    api<Preset[]>('/api/provider-presets').then(setPresets).catch(() => {});
    api<Bot[]>('/api/bots').then(setBots).catch(() => {});
    api<AuthState>('/api/auth/state')
      .then((a) => {
        const admin = a.team?.role === 'owner' || a.team?.role === 'admin';
        setIsAdmin(admin);
        if (admin) loadImportSources();
      })
      .catch(() => {});
    const initial = new URLSearchParams(location.search).get('tab');
    if (initial === 'image' || initial === 'search' || initial === 'local') setTabState(initial);
  }, []);

  function setTab(t: Tab) {
    setTabState(t); setEditing(null);
    const u = new URL(location.href);
    if (t !== 'chat') u.searchParams.set('tab', t); else u.searchParams.delete('tab');
    history.replaceState(null, '', u);
  }

  async function remove(p: Provider) {
    const users = usersOf(p, bots);
    const description = users.length ? t('models.deleteUsedDesc', { bots: users.map((b) => `· ${b.name}`).join('\n') }) : undefined;
    if (!await confirmDelete({ title: t('models.deleteTitle', { name: p.name }), description })) return;
    try { await api(`/api/providers/${p.id}`, { method: 'DELETE' }); load(); }
    catch (e: any) { setError(e.message); }
  }

  const saved = () => {
    setEditing(null);
    load();
    if (isAdmin) loadImportSources();
  };

  function handleImported(res: ProviderImportResult) {
    setImporting(false);
    setError(null);
    load();
    loadImportSources();
    if (res.webSearch === 'imported' || res.webSearch === 'overwritten') {
      setSearchVersion((v) => v + 1);
    }
    const parts: string[] = [];
    if (res.imported > 0) parts.push(t('models.import.partImported', { n: res.imported }));
    if (res.overwritten > 0) parts.push(t('models.import.partOverwritten', { n: res.overwritten }));
    if (res.skipped > 0) parts.push(t('models.import.partSkipped', { n: res.skipped }));
    if (res.webSearch === 'imported') parts.push(t('models.import.partWebSearchImported'));
    else if (res.webSearch === 'overwritten') parts.push(t('models.import.partWebSearchOverwritten'));
    else if (res.webSearch === 'skipped') parts.push(t('models.import.partWebSearchSkipped'));
    setImportNotice(
      parts.length > 0 && (res.imported > 0 || res.overwritten > 0 || res.webSearch === 'imported' || res.webSearch === 'overwritten')
        ? t('models.import.doneSummary', { parts: parts.join(tc('activity.listSep')) })
        : t('models.import.nothingChanged'),
    );
  }
  const activeDraft: Draft | null = (() => {
    if (!editing) return null;
    if (editing.key === 'new') return { ...empty };
    if (editing.key.startsWith('preset:')) {
      const pr = presets.find((x) => `preset:${x.name}` === editing.key);
      return pr ? { ...empty, name: pr.name, kind: pr.kind, baseUrl: pr.baseUrl, models: [...pr.models], imageModels: [...(pr.imageModels ?? [])] } : null;
    }
    const found = (list ?? []).find((p) => p.id === editing.key);
    return found ? toDraft(found) : null;
  })();
  const imageCount = (list ?? []).filter((p) => p.kind !== 'anthropic').reduce((n, p) => n + (p.imageModels ?? []).length, 0);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title={t('models.title')} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl space-y-5 px-4 py-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex w-fit gap-0.5 rounded-full bg-hover p-0.5 text-sm" role="tablist">
              {([['chat', t('models.tab.chat'), list?.length], ['image', t('models.tab.image'), imageCount], ['search', t('models.tab.search'), 0], ['local', t('models.tab.local'), localCount]] as const).map(([k, label, n]) => (
                <button key={k} role="tab" aria-selected={tab === k} className={`rounded-full px-4 py-1.5 transition ${tab === k ? 'bg-panel font-medium shadow-sm' : 'text-muted hover:text-fg'}`} onClick={() => setTab(k)}>
                  {label}{!!n && <span className="ml-1.5 text-xs text-muted">{n}</span>}
                </button>
              ))}
            </div>
            {tab === 'chat' && isAdmin ? (
              <div className="flex flex-wrap items-center gap-2">
                {importSources.length > 0 && (
                  <button className="btn h-8 px-3 text-xs" onClick={() => setImporting(true)}>
                    <CopyIcon className="size-3.5" /> {t('models.import.btn')}
                  </button>
                )}
                <button className="btn-primary h-8 px-3 text-xs" onClick={() => setEditing({ key: 'new' })}>
                  <PlusIcon className="size-3.5" /> {t('models.addProvider')}
                </button>
              </div>
            ) : tab === 'search' && isAdmin && importSources.length > 0 ? (
              <button className="btn h-8 px-3 text-xs" onClick={() => setImporting(true)}>
                <CopyIcon className="size-3.5" /> {t('models.import.btn')}
              </button>
            ) : tab === 'local' ? (
              <p className="text-xs text-muted">{t('models.localHint')}</p>
            ) : null}
          </div>

          {error && <div className="rounded-xl bg-err/10 px-3 py-2 text-sm text-err">{error}</div>}
          {importNotice && (
            <div className="flex items-center justify-between gap-2 rounded-xl bg-accent-soft px-3 py-2 text-sm text-accent">
              <span>{importNotice}</span>
              <button type="button" className="text-xs opacity-70 hover:opacity-100" onClick={() => setImportNotice(null)}>
                ✕
              </button>
            </div>
          )}
          {tab === 'search' && <WebSearchTab key={searchVersion} isAdmin={isAdmin} />}
          {tab === 'local' && <LocalAgentsTab isAdmin={isAdmin} onCount={setLocalCount} />}
          {tab !== 'search' && tab !== 'local' && list === null && <div className="card p-6 text-center text-muted">{tc('loading')}</div>}

          {list && tab === 'image' && (
            <ImageModelsTab providers={list} bots={bots} presets={presets} isAdmin={isAdmin} onReload={load} onBotsChanged={setBots} />
          )}

          {list && tab === 'chat' && (
            <>
              {list.length === 0 && (
                <div className="card space-y-3 p-8 text-center">
                  <div className="text-sm font-medium">{t('models.emptyTitle')}</div>
                  <p className="mx-auto max-w-sm text-xs text-muted">{t('models.emptyDesc')}</p>
                  {isAdmin && (
                    <div className="flex flex-wrap justify-center gap-1.5 pt-1">
                      {importSources.length > 0 && (
                        <button className="btn-primary h-8 px-3.5 text-xs" onClick={() => setImporting(true)}>
                          <CopyIcon className="size-3.5" /> {t('models.import.btn')}
                        </button>
                      )}
                      {presets.map((pr) => <button key={pr.name} className="btn h-8 px-3 text-xs" onClick={() => setEditing({ key: `preset:${pr.name}` })}>{pr.name}</button>)}
                      <button className={importSources.length > 0 ? 'btn h-8 px-3.5 text-xs' : 'btn-primary h-8 px-3.5 text-xs'} onClick={() => setEditing({ key: 'new' })}>{t('models.customConnect')}</button>
                    </div>
                  )}
                </div>
              )}
              <div className="space-y-3">
                {list.map((p) => (
                  <ProviderCard key={p.id} p={p} isAdmin={isAdmin} users={usersOf(p, bots)} onEdit={() => setEditing({ key: p.id })} onImages={() => setTab('image')} onChanged={load} onRemove={() => remove(p)} />
                ))}
              </div>
            </>
          )}
        </div>
      </div>

      {activeDraft && (
        <Editor
          key={editing?.key ?? 'new'}
          initial={activeDraft}
          presets={presets}
          focusImage={editing?.focusImage}
          onCancel={() => setEditing(null)}
          onSaved={saved}
        />
      )}

      {importing && importSources.length > 0 && (
        <ImportFromTeamDialog
          sources={importSources}
          onClose={() => setImporting(false)}
          onImported={handleImported}
        />
      )}
    </div>
  );
}

function ProviderCard({ p, isAdmin, users, onEdit, onImages, onChanged, onRemove }: { p: Provider; isAdmin: boolean; users: Bot[]; onEdit: () => void; onImages: () => void; onChanged: () => void; onRemove: () => void }) {
  const { t: tc } = useI18n();
  const t = useMessages(pagesMessages);
  const [model, setModel] = useState(p.models[0] ?? '');
  useEffect(() => { if (!p.models.includes(model)) setModel(p.models[0] ?? ''); }, [p.models, model]);
  const images = p.imageModels ?? [];
  const [busy, setBusy] = useState<'test' | 'fetch' | null>(null);
  const [note, setNote] = useState<Note | null>(null);

  async function test() {
    setBusy('test'); setNote(null);
    try {
      const r = await api<{ ok: boolean; reply?: string; error?: string; latencyMs: number }>(`/api/providers/${p.id}/test`, { method: 'POST', body: { modelId: model } });
      setNote(r.ok ? { tone: 'ok', text: t('models.testOk', { model, ms: r.latencyMs, reply: r.reply ?? '' }) } : { tone: 'err', text: r.error ?? t('models.testFail') });
    } catch (e: any) { setNote({ tone: 'err', text: e.message }); }
    finally { setBusy(null); }
  }
  async function fetchModels() {
    setBusy('fetch'); setNote({ tone: 'info', text: t('models.fetchingModels') });
    try {
      const u = await api<Provider>(`/api/providers/${p.id}/fetch-models`, { method: 'POST' });
      setNote({ tone: 'ok', text: u.imageModels.length ? t('models.fetchedModelsWithImg', { chat: u.models.length, img: u.imageModels.length }) : t('models.fetchedModels', { chat: u.models.length }) });
      onChanged();
    } catch (e: any) { setNote({ tone: 'err', text: e.message }); }
    finally { setBusy(null); }
  }

  return (
    <div className="card p-4 sm:p-5">
      <div className="flex flex-wrap items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold">{p.name}</span>
            <span className="rounded-full bg-active px-2 py-0.5 text-[11px] text-muted">{t(`models.kind.${p.kind}`)}</span>
            {users.length > 0 && <span className="rounded-full bg-accent/10 px-2 py-0.5 text-[11px] text-accent" title={users.map((b) => b.name).join(tc('activity.listSep'))}>{t('models.botsUsing', { n: users.length })}</span>}
            {!p.apiKeyMasked && !p.baseUrl?.includes('localhost') && <span className="rounded-full bg-err/10 px-2 py-0.5 text-[11px] text-err">{t('models.noKeyBadge')}</span>}
          </div>
          <div className="mt-0.5 truncate font-mono text-xs text-muted">{p.baseUrl ?? t('models.defaultBaseUrl')} · {p.apiKeyMasked ?? t('models.noKey')}</div>
        </div>
        <div className="flex shrink-0 gap-0.5">
          {isAdmin && <button className="icon-btn" onClick={onEdit} title={tc('edit')} aria-label={tc('edit')}><EditIcon className="size-4" /></button>}
          <button className="icon-btn" onClick={fetchModels} disabled={busy === 'fetch'} title={t('models.fetchModelsTitle')} aria-label={t('models.fetchModelsAria')}><RefreshIcon className={`size-4 ${busy === 'fetch' ? 'animate-spin' : ''}`} /></button>
          {isAdmin && <button className="icon-btn hover:text-err" onClick={onRemove} title={tc('delete')} aria-label={tc('delete')}><TrashIcon className="size-4" /></button>}
        </div>
      </div>

      <div className="mt-4 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          {p.models.length ? (
            <>
              <select className="input w-auto min-w-0 max-w-full py-1 font-mono text-xs" value={model} onChange={(e) => { setModel(e.target.value); setNote(null); }}>
                {p.models.map((m) => <option key={m}>{m}</option>)}
              </select>
              <button className="btn text-xs" disabled={!model || busy === 'test'} onClick={test}>{busy === 'test' ? t('models.testing') : t('models.testConnection')}</button>
              <span className="text-xs text-muted">{t('models.chatModelCount', { n: p.models.length })}</span>
            </>
          ) : (
            <>
              <span className="text-xs text-muted">{t('models.noChatModels')}</span>
              <button className="btn text-xs" onClick={fetchModels} disabled={busy === 'fetch'}>{t('models.autoFetch')}</button>
              <button className="btn text-xs" onClick={onEdit}>{t('models.manualAdd')}</button>
            </>
          )}
          {p.kind !== 'anthropic' && images.length > 0 && (
            <button className="ml-auto text-xs text-muted hover:text-fg hover:underline" onClick={onImages}>{t('models.imageModelsLink', { n: images.length })}</button>
          )}
        </div>
        {note && <Notice tone={note.tone}>{note.text}</Notice>}
      </div>
    </div>
  );
}
