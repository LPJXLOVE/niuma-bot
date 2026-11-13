'use client';
import { useEffect, useState } from 'react';
import { PageHeader } from '@/components/shell';
import { api, type Provider, type ProviderKind } from '@/lib/api';

interface Preset { name: string; kind: ProviderKind; baseUrl: string; models: string[] }
interface Draft { id?: string; name: string; kind: ProviderKind; baseUrl: string; apiKey: string; models: string }

const KIND_LABEL: Record<ProviderKind, string> = { 'openai-compatible': 'OpenAI 兼容接口', anthropic: 'Anthropic 原生', openai: 'OpenAI 官方' };
const empty: Draft = { name: '', kind: 'openai-compatible', baseUrl: '', apiKey: '', models: '' };

export default function ModelsPage() {
  const [list, setList] = useState<Provider[]>([]);
  const [presets, setPresets] = useState<Preset[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [msg, setMsg] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  const load = () => api<Provider[]>('/api/providers').then(setList).catch((e) => setError(e.message));
  useEffect(() => {
    load();
    api<Preset[]>('/api/provider-presets').then(setPresets).catch(() => {});
  }, []);

  async function save() {
    if (!draft) return;
    setError(null);
    const body: any = {
      name: draft.name,
      kind: draft.kind,
      baseUrl: draft.baseUrl || null,
      models: draft.models.split(/[\n,]/).map((s) => s.trim()).filter(Boolean),
    };
    if (draft.apiKey || !draft.id) body.apiKey = draft.apiKey || null;
    try {
      await api(draft.id ? `/api/providers/${draft.id}` : '/api/providers', { method: draft.id ? 'PATCH' : 'POST', body });
      setDraft(null);
      load();
    } catch (e: any) {
      setError(e.message);
    }
  }

  async function fetchModels(p: Provider) {
    setMsg((m) => ({ ...m, [p.id]: '正在拉取模型列表…' }));
    try {
      const u = await api<Provider>(`/api/providers/${p.id}/fetch-models`, { method: 'POST' });
      setMsg((m) => ({ ...m, [p.id]: `已获取 ${u.models.length} 个模型` }));
      load();
    } catch (e: any) {
      setMsg((m) => ({ ...m, [p.id]: `❌ ${e.message}` }));
    }
  }

  async function test(p: Provider, modelId: string) {
    setMsg((m) => ({ ...m, [p.id]: `正在测试 ${modelId}…` }));
    const r = await api<{ ok: boolean; reply?: string; error?: string; latencyMs: number }>(`/api/providers/${p.id}/test`, { method: 'POST', body: { modelId } });
    setMsg((m) => ({ ...m, [p.id]: r.ok ? `✅ ${modelId} 可用（${r.latencyMs}ms）：${r.reply}` : `❌ ${r.error}` }));
  }

  async function remove(p: Provider) {
    if (!confirm(`删除服务商「${p.name}」？使用它的 Bot 需要重新选择模型。`)) return;
    await api(`/api/providers/${p.id}`, { method: 'DELETE' });
    load();
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title="模型服务商" />
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-3xl space-y-4 px-4 py-6">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-xl font-semibold">模型服务商</h1>
            <p className="text-muted">接入任意 OpenAI 兼容接口、Anthropic 或本地模型。API Key 加密存储，不会返回给浏览器。</p>
          </div>
          <button className="btn-primary shrink-0" onClick={() => setDraft({ ...empty })}>＋ 添加</button>
        </div>
        {error && <div className="text-err">{error}</div>}

        {draft && (
          <div className="card space-y-3 p-4">
            {!draft.id && (
              <div>
                <div className="label">快速填充</div>
                <div className="flex flex-wrap gap-1.5">
                  {presets.map((p) => (
                    <button key={p.name} className="btn text-xs" onClick={() => setDraft({ ...draft, name: p.name, kind: p.kind, baseUrl: p.baseUrl, models: p.models.join('\n') })}>{p.name}</button>
                  ))}
                </div>
              </div>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <label><span className="label">名称</span><input className="input" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
              <label>
                <span className="label">接口类型</span>
                <select className="input" value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as ProviderKind })}>
                  {Object.entries(KIND_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
              </label>
            </div>
            <label><span className="label">Base URL</span><input className="input font-mono" placeholder="https://api.example.com/v1" value={draft.baseUrl} onChange={(e) => setDraft({ ...draft, baseUrl: e.target.value })} /></label>
            <label>
              <span className="label">API Key {draft.id && '（留空表示不修改）'}</span>
              <input className="input font-mono" type="password" autoComplete="off" value={draft.apiKey} onChange={(e) => setDraft({ ...draft, apiKey: e.target.value })} />
            </label>
            <label>
              <span className="label">模型列表（每行一个；保存后也可以点「拉取模型」自动获取）</span>
              <textarea className="input font-mono" rows={4} value={draft.models} onChange={(e) => setDraft({ ...draft, models: e.target.value })} />
            </label>
            <div className="flex gap-2">
              <button className="btn-primary" onClick={save} disabled={!draft.name}>保存</button>
              <button className="btn" onClick={() => setDraft(null)}>取消</button>
            </div>
          </div>
        )}

        {list.length === 0 && !draft && <div className="card p-6 text-center text-muted">还没有服务商，点击右上角「添加」。</div>}

        {list.map((p) => (
          <ProviderCard key={p.id} p={p} msg={msg[p.id]} onEdit={() => setDraft({ id: p.id, name: p.name, kind: p.kind, baseUrl: p.baseUrl ?? '', apiKey: '', models: p.models.join('\n') })} onFetch={() => fetchModels(p)} onTest={(m) => test(p, m)} onRemove={() => remove(p)} />
        ))}
      </div>
    </div>
    </div>
  );
}

function ProviderCard({ p, msg, onEdit, onFetch, onTest, onRemove }: { p: Provider; msg?: string; onEdit: () => void; onFetch: () => void; onTest: (m: string) => void; onRemove: () => void }) {
  const [model, setModel] = useState(p.models[0] ?? '');
  useEffect(() => { if (!p.models.includes(model)) setModel(p.models[0] ?? ''); }, [p.models, model]);
  return (
    <div className="card space-y-2 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="font-semibold">{p.name}</div>
        <span className="rounded bg-bg px-1.5 py-0.5 text-xs text-muted">{KIND_LABEL[p.kind]}</span>
        <div className="ml-auto flex gap-1.5">
          <button className="btn text-xs" onClick={onEdit}>编辑</button>
          <button className="btn text-xs" onClick={onFetch}>拉取模型</button>
          <button className="btn-danger text-xs" onClick={onRemove}>删除</button>
        </div>
      </div>
      <div className="font-mono text-xs text-muted">{p.baseUrl ?? '默认地址'} · Key: {p.apiKeyMasked ?? '无'}</div>
      <div className="flex flex-wrap items-center gap-2">
        <select className="input w-auto max-w-full font-mono text-xs" value={model} onChange={(e) => setModel(e.target.value)}>
          {p.models.length === 0 && <option value="">（无模型，请编辑或拉取）</option>}
          {p.models.map((m) => <option key={m}>{m}</option>)}
        </select>
        <button className="btn text-xs" disabled={!model} onClick={() => onTest(model)}>测试连接</button>
        <span className="text-xs text-muted">共 {p.models.length} 个模型</span>
      </div>
      {msg && <div className="text-xs">{msg}</div>}
    </div>
  );
}
