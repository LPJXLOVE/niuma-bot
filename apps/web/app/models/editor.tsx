'use client';
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import { CheckIcon, KeyIcon, RefreshIcon, XIcon } from '@/components/icons';
import { api, type Bot, type Provider, type ProviderKind } from '@/lib/api';

export interface Preset { name: string; kind: ProviderKind; baseUrl: string; models: string[]; imageModels?: string[] }
export interface Draft { id?: string; name: string; kind: ProviderKind; baseUrl: string; apiKey: string; models: string[]; imageModels: string[]; imagePrice: string; hasKey: boolean }
export interface Probe { ok: boolean; error?: string; latencyMs: number; models?: string[]; imageModels?: string[] }
export interface ImageTest { ok: boolean; error?: string; model?: string; latencyMs: number; width?: number; height?: number; bytes?: number; dataUrl?: string }
export type Note = { tone: 'ok' | 'err' | 'info'; text: string };

export const KIND_LABEL: Record<ProviderKind, string> = { 'openai-compatible': 'OpenAI 兼容（Chat Completions）', 'openai-responses': 'OpenAI 兼容（Responses API）', anthropic: 'Anthropic 原生', openai: 'OpenAI 官方' };
export const empty: Draft = { name: '', kind: 'openai-compatible', baseUrl: '', apiKey: '', models: [], imageModels: [], imagePrice: '', hasKey: false };
export const toDraft = (p: Provider): Draft => ({ id: p.id, name: p.name, kind: p.kind, baseUrl: p.baseUrl ?? '', apiKey: '', models: p.models, imageModels: p.imageModels ?? [], imagePrice: p.imagePriceUsd == null ? '' : String(p.imagePriceUsd), hasKey: !!p.apiKeyMasked });
export const uniq = (a: string[]) => [...new Set(a.map((s) => s.trim()).filter(Boolean))];

/** 哪些 Bot 在用这个服务商（对话模型 / 云端委派 / 图片模型） */
export function usersOf(p: Provider, bots: Bot[]) {
  return bots.filter((b) => b.providerId === p.id || b.agentConfig?.cloudDelegate?.providerId === p.id || b.agentConfig?.imageModel?.providerId === p.id);
}

/* ───────────────────────── 编辑 / 新建 ───────────────────────── */

export function Editor({ initial, presets, focusImage, onCancel, onSaved }: { initial: Draft; presets: Preset[]; focusImage?: boolean; onCancel: () => void; onSaved: () => void }) {
  const [d, setD] = useState<Draft>(initial);
  const [showKey, setShowKey] = useState(false);
  const [probe, setProbe] = useState<Probe | null>(null);
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const firstInput = useRef<HTMLInputElement>(null);
  const set = (patch: Partial<Draft>) => setD((x) => ({ ...x, ...patch }));

  useEffect(() => {
    root.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    if (focusImage) setTimeout(() => { imageInput.current?.scrollIntoView({ block: 'center', behavior: 'smooth' }); imageInput.current?.focus(); }, 50);
    else if (!initial.id) firstInput.current?.focus();
  }, [focusImage, initial.id]);

  const isResponses = d.kind === 'openai-responses';
  const needsUrl = d.kind === 'openai-compatible' || isResponses;
  const showPresets = !d.id && presets.length > 0;
  const step = (n: number) => (showPresets ? n + 1 : n);
  const priceBad = d.imagePrice !== '' && !(Number(d.imagePrice) >= 0);
  const urlBad = needsUrl && !/^https?:\/\/\S+$/.test(d.baseUrl.trim());
  const canSave = !!d.name.trim() && !urlBad && !priceBad && !saving;

  function applyPreset(pr: Preset) {
    setProbe(null);
    set({ name: pr.name, kind: pr.kind, baseUrl: pr.baseUrl, models: [...pr.models], imageModels: [...(pr.imageModels ?? [])] });
  }

  async function runProbe() {
    setProbing(true); setProbe(null);
    try {
      const r = await api<Probe>('/api/providers/probe', { method: 'POST', body: { id: d.id, kind: d.kind, baseUrl: d.baseUrl.trim().replace(/\/+$/, '') || null, apiKey: d.apiKey || null } });
      setProbe(r);
      if (r.ok) set({ models: uniq([...d.models, ...(r.models ?? [])]), imageModels: uniq([...d.imageModels, ...(r.imageModels ?? [])]) });
    } catch (e: any) { setProbe({ ok: false, error: e.message, latencyMs: 0 }); }
    finally { setProbing(false); }
  }

  async function save() {
    if (!canSave) return;
    setSaving(true); setError(null);
    const body: any = {
      name: d.name.trim(),
      kind: d.kind,
      baseUrl: d.baseUrl.trim().replace(/\/+$/, '') || null,
      models: d.models,
      imageModels: d.imageModels,
      imagePriceUsd: d.imagePrice.trim() === '' ? null : Number(d.imagePrice),
    };
    if (d.apiKey || !d.id) body.apiKey = d.apiKey || null;
    try {
      await api(d.id ? `/api/providers/${d.id}` : '/api/providers', { method: d.id ? 'PATCH' : 'POST', body });
      onSaved();
    } catch (e: any) { setError(e.message); setSaving(false); }
  }

  function onKey(e: KeyboardEvent) {
    if (e.key === 'Escape') { e.stopPropagation(); onCancel(); }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); save(); }
  }

  return (
    <div ref={root} className="card space-y-5 p-4 ring-3 ring-accent/15 sm:p-5" onKeyDown={onKey}>
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-semibold">{d.id ? `编辑「${initial.name}」` : initial.name ? `接入 ${initial.name}` : '添加服务商'}</h2>
        <button className="icon-btn" onClick={onCancel} aria-label="取消"><XIcon className="size-4" /></button>
      </div>

      {showPresets && (
        <Step n={1} title="选择服务商" hint="会自动填好接口地址和常用模型，不在列表里就选「自定义」。">
          <div className="flex flex-wrap gap-1.5">
            {presets.map((pr) => {
              const on = d.name === pr.name && d.baseUrl === pr.baseUrl;
              return <button key={pr.name} className={`btn text-xs ${on ? 'border-accent bg-accent/10 text-accent' : ''}`} onClick={() => applyPreset(pr)}>{on && <CheckIcon className="size-3.5" />}{pr.name}</button>;
            })}
            <button className={`btn text-xs ${!presets.some((pr) => d.name === pr.name && d.baseUrl === pr.baseUrl) ? 'border-accent bg-accent/10 text-accent' : ''}`} onClick={() => { setProbe(null); set({ ...empty }); firstInput.current?.focus(); }}>自定义</button>
          </div>
        </Step>
      )}

      <Step n={step(1)} title="连接信息">
        <div className="grid gap-3 sm:grid-cols-2">
          <label><span className="label">名称</span><input ref={firstInput} className="input" placeholder="例如 我的 DeepSeek" value={d.name} onChange={(e) => set({ name: e.target.value })} /></label>
          <label>
            <span className="label">接口类型</span>
            <select className="input" value={d.kind} onChange={(e) => { setProbe(null); set({ kind: e.target.value as ProviderKind }); }}>
              {Object.entries(KIND_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
        </div>
        <label className="block">
          <span className="label">Base URL{!needsUrl && '（可不填，用官方地址）'}</span>
          <input className={`input font-mono ${urlBad && d.baseUrl ? 'border-err' : ''}`} placeholder="https://api.example.com/v1" value={d.baseUrl} onChange={(e) => set({ baseUrl: e.target.value })} />
          {urlBad && d.baseUrl && <span className="mt-1 block text-xs text-err">要以 http:// 或 https:// 开头</span>}
          {isResponses && <span className="mt-1 block text-xs text-muted">可填写基础地址或完整的 /responses 地址。</span>}
        </label>
        <label className="block">
          <span className="label">API Key{d.id && d.hasKey && '（留空表示不修改）'}</span>
          <div className="relative">
            <KeyIcon className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" />
            <input className="input pl-9 pr-16 font-mono" type={showKey ? 'text' : 'password'} autoComplete="off" placeholder={d.id && d.hasKey ? '已保存 · 输入新 Key 可替换' : d.baseUrl.includes('localhost') ? '本地模型一般不需要' : 'sk-…'} value={d.apiKey} onChange={(e) => set({ apiKey: e.target.value })} />
            {d.apiKey && <button type="button" className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full px-2 py-0.5 text-xs text-muted hover:bg-hover" onClick={() => setShowKey(!showKey)}>{showKey ? '隐藏' : '显示'}</button>}
          </div>
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <button className="btn text-xs" disabled={probing || (needsUrl && urlBad)} onClick={runProbe}><RefreshIcon className={`size-3.5 ${probing ? 'animate-spin' : ''}`} />{probing ? '检测中…' : '检测连接并拉取模型'}</button>
          {probe && (probe.ok
            ? <span className="text-xs text-accent">✓ 连接正常（{probe.latencyMs}ms），拉到 {probe.models?.length ?? 0} 个对话模型{probe.imageModels?.length ? `、${probe.imageModels.length} 个图片模型` : ''}，已合并到下面</span>
            : <span className="min-w-0 break-words text-xs text-err">✕ {probe.error}</span>)}
        </div>
      </Step>

      <Step n={step(2)} title="对话模型" hint={isResponses ? '如果服务商未提供 /models，可手动填入模型 ID，保存后测试连接。' : 'Bot 聊天、干活用的模型。回车添加，可以一次粘贴多行；点 × 移除。'}>
        <ChipInput values={d.models} onChange={(models) => set({ models })} placeholder="输入模型名，例如 deepseek-chat" />
      </Step>

      {d.kind !== 'anthropic' && (
        <Step n={step(3)} title="图片模型（可选）" hint="能画图的模型登记在这里（需要服务商提供 /images/generations 接口），Bot 在自己的设置里选用。">
          <ChipInput inputRef={imageInput} values={d.imageModels} onChange={(imageModels) => set({ imageModels })} placeholder="例如 gpt-image-1" />
          <label className="flex flex-wrap items-center gap-2 text-xs text-muted">
            单张估价
            <span className="relative">
              <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2">$</span>
              <input className={`input w-28 py-1 pl-6 text-sm ${priceBad ? 'border-err' : ''}`} type="number" min="0" step="0.001" placeholder="0.04" value={d.imagePrice} onChange={(e) => set({ imagePrice: e.target.value })} />
            </span>
            只用来在「用量」页估算花费，可不填
          </label>
        </Step>
      )}

      {error && <div className="rounded-xl bg-err/10 px-3 py-2 text-sm text-err">{error}</div>}
      <div className="flex flex-wrap items-center gap-2 border-t border-line pt-4">
        <button className="btn-primary" onClick={save} disabled={!canSave}>{saving ? '保存中…' : '保存'}</button>
        <button className="btn" onClick={onCancel}>取消</button>
        <span className="ml-auto hidden text-xs text-muted sm:inline">⌘/Ctrl + Enter 保存 · Esc 取消</span>
      </div>
    </div>
  );
}

export function Step({ n, title, hint, children }: { n: number; title: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-2.5">
      <div className="flex items-baseline gap-2">
        <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-active text-[11px] font-semibold text-muted">{n}</span>
        <div className="min-w-0">
          <div className="text-sm font-medium">{title}</div>
          {hint && <div className="text-xs text-muted">{hint}</div>}
        </div>
      </div>
      <div className="space-y-3 sm:pl-7">{children}</div>
    </section>
  );
}

/** 标签式输入：回车/逗号添加，粘贴多行一次添加，退格删除最后一个 */
export function ChipInput({ values, onChange, placeholder, inputRef }: { values: string[]; onChange: (v: string[]) => void; placeholder?: string; inputRef?: Ref<HTMLInputElement> }) {
  const [text, setText] = useState('');
  const add = (raw: string) => { const next = uniq([...values, ...raw.split(/[\n,，\s]+/)]); if (next.length !== values.length) onChange(next); setText(''); };
  return (
    <div className="flex min-h-10 flex-wrap items-center gap-1.5 rounded-xl border border-line bg-panel px-2 py-1.5 transition focus-within:border-accent focus-within:ring-3 focus-within:ring-accent/15">
      {values.map((v) => (
        <span key={v} className="inline-flex max-w-full items-center gap-1 rounded-full bg-active py-0.5 pl-2.5 pr-1 font-mono text-xs">
          <span className="truncate">{v}</span>
          <button type="button" className="rounded-full p-0.5 text-muted hover:bg-hover hover:text-fg" onClick={() => onChange(values.filter((x) => x !== v))} aria-label={`移除 ${v}`}><XIcon className="size-3" /></button>
        </span>
      ))}
      <input
        ref={inputRef}
        className="min-w-32 flex-1 bg-transparent px-1 py-0.5 font-mono text-sm outline-none"
        placeholder={values.length ? '继续添加…' : placeholder}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if ((e.key === 'Enter' && !e.metaKey && !e.ctrlKey) || e.key === ',') { e.preventDefault(); if (text.trim()) add(text); }
          else if (e.key === 'Backspace' && !text && values.length) onChange(values.slice(0, -1));
        }}
        onPaste={(e) => { const t = e.clipboardData.getData('text'); if (/[\n,]/.test(t)) { e.preventDefault(); add(t); } }}
        onBlur={() => text.trim() && add(text)}
      />
      {values.length > 1 && <button type="button" className="ml-auto px-1 text-xs text-muted hover:text-fg" onClick={() => onChange([])}>清空</button>}
    </div>
  );
}

export function Notice({ tone, children }: { tone: Note['tone']; children: ReactNode }) {
  const cls = tone === 'ok' ? 'bg-accent/10 text-accent' : tone === 'err' ? 'bg-err/10 text-err' : 'bg-active text-muted';
  return <div className={`break-words rounded-xl px-3 py-2 text-xs ${cls}`}>{typeof children === 'string' ? (tone === 'ok' ? '✓ ' : tone === 'err' ? '✕ ' : '') : ''}{children}</div>;
}
