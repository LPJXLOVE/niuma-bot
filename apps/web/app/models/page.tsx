'use client';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import { useEffect, useState } from 'react';
import { PageHeader } from '@/components/shell';
import { EditIcon, PlusIcon, RefreshIcon, TrashIcon } from '@/components/icons';
import { api, type AuthState, type Bot, type Provider } from '@/lib/api';
import { Editor, KIND_LABEL, Notice, empty, toDraft, usersOf, type Draft, type Note, type Preset } from './editor';
import { ImageModelsTab } from './image-models';
import { LocalAgentsTab } from './local-agents';
import { WebSearchTab } from './web-search';

type Tab = 'chat' | 'image' | 'search' | 'local';

export default function ModelsPage() {
  const confirmDelete = useDeleteConfirmation();
  const [list, setList] = useState<Provider[] | null>(null);
  const [presets, setPresets] = useState<Preset[]>([]);
  const [bots, setBots] = useState<Bot[]>([]);
  const [isAdmin, setIsAdmin] = useState(false);
  const [localCount, setLocalCount] = useState(0);
  const [tab, setTabState] = useState<Tab>('chat');
  /** 正在编辑：'new' = 新建；'preset:名字' = 从预设新建；否则是服务商 id */
  const [editing, setEditing] = useState<{ key: string; focusImage?: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = () => api<Provider[]>('/api/providers').then(setList).catch((e) => setError(e.message));
  useEffect(() => {
    load();
    api<Preset[]>('/api/provider-presets').then(setPresets).catch(() => {});
    api<Bot[]>('/api/bots').then(setBots).catch(() => {});
    api<AuthState>('/api/auth/state').then((a) => setIsAdmin(a.team?.role === 'owner' || a.team?.role === 'admin')).catch(() => {});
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
    const description = users.length ? `这些 Bot 正在用它，删除后需要重新选择模型：\n${users.map((b) => `· ${b.name}`).join('\n')}` : undefined;
    if (!await confirmDelete({ title: `删除服务商「${p.name}」？`, description })) return;
    try { await api(`/api/providers/${p.id}`, { method: 'DELETE' }); load(); }
    catch (e: any) { setError(e.message); }
  }

  const saved = () => { setEditing(null); load(); };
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
      <PageHeader
        title="模型与服务"
        right={
          tab === 'chat' ? (
            <button className="btn-primary h-8 px-3 text-xs" onClick={() => setEditing({ key: 'new' })}>
              <PlusIcon className="size-3.5" /> 添加服务商
            </button>
          ) : undefined
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl space-y-5 px-4 py-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex w-fit gap-0.5 rounded-full bg-hover p-0.5 text-sm" role="tablist">
              {([['chat', '对话模型', list?.length], ['image', '图片模型', imageCount], ['search', '联网搜索', 0], ['local', '本机引擎', localCount]] as const).map(([k, label, n]) => (
                <button key={k} role="tab" aria-selected={tab === k} className={`rounded-full px-4 py-1.5 transition ${tab === k ? 'bg-panel font-medium shadow-sm' : 'text-muted hover:text-fg'}`} onClick={() => setTab(k)}>
                  {label}{!!n && <span className="ml-1.5 text-xs text-muted">{n}</span>}
                </button>
              ))}
            </div>
            <p className="text-xs text-muted">{tab === 'local' ? '复用本机官方 CLI 登录态' : '全团队共享 · API Key 服务端加密存储'}</p>
          </div>

          {error && <div className="rounded-xl bg-err/10 px-3 py-2 text-sm text-err">{error}</div>}
          {tab === 'search' && <WebSearchTab isAdmin={isAdmin} />}
          {tab === 'local' && <LocalAgentsTab isAdmin={isAdmin} onCount={setLocalCount} />}
          {tab !== 'search' && tab !== 'local' && list === null && <div className="card p-6 text-center text-muted">加载中…</div>}

          {list && tab === 'image' && (
            <ImageModelsTab providers={list} bots={bots} presets={presets} isAdmin={isAdmin} onReload={load} onBotsChanged={setBots} />
          )}

          {list && tab === 'chat' && (
            <>
              {list.length === 0 && (
                <div className="card space-y-3 p-8 text-center">
                  <div className="text-sm font-medium">还没有接入任何模型服务商</div>
                  <p className="mx-auto max-w-sm text-xs text-muted">选一家常用服务商填入 API Key 即可使用，也支持接入本机 Ollama 或任意 OpenAI 兼容接口。</p>
                  <div className="flex flex-wrap justify-center gap-1.5 pt-1">
                    {presets.map((pr) => <button key={pr.name} className="btn h-8 px-3 text-xs" onClick={() => setEditing({ key: `preset:${pr.name}` })}>{pr.name}</button>)}
                    <button className="btn-primary h-8 px-3.5 text-xs" onClick={() => setEditing({ key: 'new' })}>＋ 自定义接入</button>
                  </div>
                </div>
              )}
              <div className="space-y-3">
                {list.map((p) => (
                  <ProviderCard key={p.id} p={p} users={usersOf(p, bots)} onEdit={() => setEditing({ key: p.id })} onImages={() => setTab('image')} onChanged={load} onRemove={() => remove(p)} />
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
    </div>
  );
}

function ProviderCard({ p, users, onEdit, onImages, onChanged, onRemove }: { p: Provider; users: Bot[]; onEdit: () => void; onImages: () => void; onChanged: () => void; onRemove: () => void }) {
  const [model, setModel] = useState(p.models[0] ?? '');
  useEffect(() => { if (!p.models.includes(model)) setModel(p.models[0] ?? ''); }, [p.models, model]);
  const images = p.imageModels ?? [];
  const [busy, setBusy] = useState<'test' | 'fetch' | null>(null);
  const [note, setNote] = useState<Note | null>(null);

  async function test() {
    setBusy('test'); setNote(null);
    try {
      const r = await api<{ ok: boolean; reply?: string; error?: string; latencyMs: number }>(`/api/providers/${p.id}/test`, { method: 'POST', body: { modelId: model } });
      setNote(r.ok ? { tone: 'ok', text: `${model} 可用（${r.latencyMs}ms）：${r.reply}` } : { tone: 'err', text: r.error ?? '失败' });
    } catch (e: any) { setNote({ tone: 'err', text: e.message }); }
    finally { setBusy(null); }
  }
  async function fetchModels() {
    setBusy('fetch'); setNote({ tone: 'info', text: '正在拉取模型列表…' });
    try {
      const u = await api<Provider>(`/api/providers/${p.id}/fetch-models`, { method: 'POST' });
      setNote({ tone: 'ok', text: `已获取 ${u.models.length} 个对话模型${u.imageModels.length ? `、${u.imageModels.length} 个图片模型` : ''}` });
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
            <span className="rounded-full bg-active px-2 py-0.5 text-[11px] text-muted">{KIND_LABEL[p.kind]}</span>
            {users.length > 0 && <span className="rounded-full bg-accent/10 px-2 py-0.5 text-[11px] text-accent" title={users.map((b) => b.name).join('、')}>{users.length} 个 Bot 在用</span>}
            {!p.apiKeyMasked && !p.baseUrl?.includes('localhost') && <span className="rounded-full bg-err/10 px-2 py-0.5 text-[11px] text-err">未填 Key</span>}
          </div>
          <div className="mt-0.5 truncate font-mono text-xs text-muted">{p.baseUrl ?? '官方默认地址'} · {p.apiKeyMasked ?? '无 Key'}</div>
        </div>
        <div className="flex shrink-0 gap-0.5">
          <button className="icon-btn" onClick={onEdit} title="编辑" aria-label="编辑"><EditIcon className="size-4" /></button>
          <button className="icon-btn" onClick={fetchModels} disabled={busy === 'fetch'} title="从服务商拉取模型列表" aria-label="拉取模型"><RefreshIcon className={`size-4 ${busy === 'fetch' ? 'animate-spin' : ''}`} /></button>
          <button className="icon-btn hover:text-err" onClick={onRemove} title="删除" aria-label="删除"><TrashIcon className="size-4" /></button>
        </div>
      </div>

      <div className="mt-4 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          {p.models.length ? (
            <>
              <select className="input w-auto min-w-0 max-w-full py-1 font-mono text-xs" value={model} onChange={(e) => { setModel(e.target.value); setNote(null); }}>
                {p.models.map((m) => <option key={m}>{m}</option>)}
              </select>
              <button className="btn text-xs" disabled={!model || busy === 'test'} onClick={test}>{busy === 'test' ? '测试中…' : '测试连接'}</button>
              <span className="text-xs text-muted">共 {p.models.length} 个对话模型</span>
            </>
          ) : (
            <>
              <span className="text-xs text-muted">还没有对话模型</span>
              <button className="btn text-xs" onClick={fetchModels} disabled={busy === 'fetch'}>自动拉取</button>
              <button className="btn text-xs" onClick={onEdit}>手动添加</button>
            </>
          )}
          {p.kind !== 'anthropic' && images.length > 0 && (
            <button className="ml-auto text-xs text-muted hover:text-fg hover:underline" onClick={onImages}>{images.length} 个图片模型 →</button>
          )}
        </div>
        {note && <Notice tone={note.tone}>{note.text}</Notice>}
      </div>
    </div>
  );
}
