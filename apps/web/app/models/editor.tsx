'use client';
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import { CheckIcon, KeyIcon, RefreshIcon, XIcon } from '@/components/icons';
import { api, type Bot, type Provider, type ProviderKind } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { pagesMessages } from '@/lib/i18n/locales/pages';

export interface Preset { name: string; kind: ProviderKind; baseUrl: string; models: string[]; imageModels?: string[] }
export interface Draft { id?: string; name: string; kind: ProviderKind; baseUrl: string; apiKey: string; models: string[]; imageModels: string[]; imagePrice: string; hasKey: boolean }
export interface Probe { ok: boolean; error?: string; latencyMs: number; models?: string[]; imageModels?: string[] }
export interface ImageTest { ok: boolean; error?: string; model?: string; latencyMs: number; width?: number; height?: number; bytes?: number; dataUrl?: string }
export type Note = { tone: 'ok' | 'err' | 'info'; text: string };

export const PROVIDER_KINDS: ProviderKind[] = ['openai-compatible', 'openai-responses', 'anthropic', 'openai'];
export const empty: Draft = { name: '', kind: 'openai-compatible', baseUrl: '', apiKey: '', models: [], imageModels: [], imagePrice: '', hasKey: false };
export const toDraft = (p: Provider): Draft => ({ id: p.id, name: p.name, kind: p.kind, baseUrl: p.baseUrl ?? '', apiKey: '', models: p.models, imageModels: p.imageModels ?? [], imagePrice: p.imagePriceUsd == null ? '' : String(p.imagePriceUsd), hasKey: !!p.apiKeyMasked });
export const uniq = (a: string[]) => [...new Set(a.map((s) => s.trim()).filter(Boolean))];

/** 哪些 Bot 在用这个服务商（对话模型 / 云端委派 / 图片模型） */
export function usersOf(p: Provider, bots: Bot[]) {
  return bots.filter((b) => b.providerId === p.id || b.agentConfig?.cloudDelegate?.providerId === p.id || b.agentConfig?.imageModel?.providerId === p.id || b.agentConfig?.fallbackModel?.providerId === p.id);
}

/* ───────────────────────── 编辑 / 新建 ───────────────────────── */

export function Editor({ initial, presets, focusImage, onCancel, onSaved }: { initial: Draft; presets: Preset[]; focusImage?: boolean; onCancel: () => void; onSaved: () => void }) {
  const { t: tc } = useI18n();
  const t = useMessages(pagesMessages);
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
    const onWinKey = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') onCancel(); };
    window.addEventListener('keydown', onWinKey);
    if (focusImage) setTimeout(() => { imageInput.current?.scrollIntoView({ block: 'center', behavior: 'smooth' }); imageInput.current?.focus(); }, 50);
    else if (!initial.id) firstInput.current?.focus();
    return () => window.removeEventListener('keydown', onWinKey);
  }, [focusImage, initial.id, onCancel]);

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
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-label={d.id ? t('models.editor.ariaEdit', { name: initial.name }) : t('models.addProvider')}
      onClick={(e) => { if (e.target === e.currentTarget) onCancel(); }}
    >
      <div ref={root} className="flex max-h-[85vh] w-full max-w-xl flex-col rounded-2xl border border-line bg-panel shadow-soft" onKeyDown={onKey}>
        <div className="flex items-center justify-between gap-2 border-b border-line px-5 py-4">
          <h2 className="text-base font-semibold">{d.id ? t('models.editor.titleEdit', { name: initial.name }) : initial.name ? t('models.editor.titleConnect', { name: initial.name }) : t('models.addProvider')}</h2>
          <button type="button" className="icon-btn" onClick={onCancel} aria-label={tc('close')}><XIcon className="size-4" /></button>
        </div>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
          {showPresets && (
            <Step n={1} title={t('models.editor.stepPresetTitle')} hint={t('models.editor.stepPresetHint')}>
              <div className="flex flex-wrap gap-1.5">
                {presets.map((pr) => {
                  const on = d.name === pr.name && d.baseUrl === pr.baseUrl;
                  return <button key={pr.name} type="button" className={`btn h-8 px-2.5 text-xs ${on ? 'border-accent bg-accent/10 text-accent' : ''}`} onClick={() => applyPreset(pr)}>{on && <CheckIcon className="size-3.5" />}{pr.name}</button>;
                })}
                <button type="button" className={`btn h-8 px-2.5 text-xs ${!presets.some((pr) => d.name === pr.name && d.baseUrl === pr.baseUrl) ? 'border-accent bg-accent/10 text-accent' : ''}`} onClick={() => { setProbe(null); set({ ...empty }); firstInput.current?.focus(); }}>{t('models.editor.custom')}</button>
              </div>
            </Step>
          )}

          <Step n={step(1)} title={t('models.editor.stepConnTitle')}>
            <div className="grid gap-3 sm:grid-cols-2">
              <label><span className="label">{t('models.editor.nameLabel')}</span><input ref={firstInput} className="input" placeholder={t('models.editor.namePlaceholder')} value={d.name} onChange={(e) => set({ name: e.target.value })} /></label>
              <label>
                <span className="label">{t('models.editor.protocolLabel')}</span>
                <select className="input" value={d.kind} onChange={(e) => { setProbe(null); set({ kind: e.target.value as ProviderKind }); }}>
                  {PROVIDER_KINDS.map((k) => <option key={k} value={k}>{t(`models.kind.${k}`)}</option>)}
                </select>
              </label>
            </div>
            <label className="block">
              <span className="label">Base URL{!needsUrl && t('models.editor.baseUrlDefaultHint')}</span>
              <input className={`input font-mono text-xs ${urlBad && d.baseUrl ? 'border-err' : ''}`} placeholder="https://api.example.com/v1" value={d.baseUrl} onChange={(e) => set({ baseUrl: e.target.value })} />
              {urlBad && d.baseUrl && <span className="mt-1 block text-xs text-err">{t('models.editor.urlInvalid')}</span>}
              {isResponses && <span className="mt-1 block text-xs text-muted">{t('models.editor.responsesHint')}</span>}
            </label>
            <label className="block">
              <span className="label">API Key{d.id && d.hasKey && t('models.editor.keepKeyHint')}</span>
              <div className="relative">
                <KeyIcon className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" />
                <input className="input pl-9 pr-16 font-mono text-xs" type={showKey ? 'text' : 'password'} autoComplete="off" placeholder={d.id && d.hasKey ? t('models.editor.keySavedPlaceholder') : d.baseUrl.includes('localhost') ? t('models.editor.keyLocalPlaceholder') : 'sk-…'} value={d.apiKey} onChange={(e) => set({ apiKey: e.target.value })} />
                {d.apiKey && <button type="button" className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full px-2 py-0.5 text-xs text-muted hover:bg-hover" onClick={() => setShowKey(!showKey)}>{showKey ? t('models.editor.hide') : t('models.editor.show')}</button>}
              </div>
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className="btn h-8 px-3 text-xs" disabled={probing || (needsUrl && urlBad)} onClick={runProbe}><RefreshIcon className={`size-3.5 ${probing ? 'animate-spin' : ''}`} />{probing ? t('models.editor.probing') : t('models.editor.probeBtn')}</button>
              {probe && (probe.ok
                ? <span className="text-xs text-accent">{probe.imageModels?.length ? t('models.editor.probeOkWithImg', { ms: probe.latencyMs, chat: probe.models?.length ?? 0, img: probe.imageModels.length }) : t('models.editor.probeOk', { ms: probe.latencyMs, chat: probe.models?.length ?? 0 })}</span>
                : <span className="min-w-0 break-words text-xs text-err">✕ {probe.error}</span>)}
            </div>
          </Step>

          <Step n={step(2)} title={t('models.editor.stepModelsTitle')} hint={isResponses ? t('models.editor.stepModelsHintResponses') : t('models.editor.stepModelsHintDefault')}>
            <ChipInput values={d.models} onChange={(models) => set({ models })} placeholder={t('models.editor.modelsPlaceholder')} />
          </Step>

          {d.kind !== 'anthropic' && (
            <details open={!!focusImage || d.imageModels.length > 0 || d.imagePrice !== ''} className="rounded-xl border border-line/80 px-3.5 py-2.5">
              <summary className="cursor-pointer text-xs font-medium text-muted hover:text-fg">
                {d.imageModels.length ? t('models.editor.imageSummaryCount', { n: d.imageModels.length }) : t('models.editor.imageSummary')}
              </summary>
              <div className="mt-3 space-y-2.5">
                <p className="text-xs text-muted">{t('models.editor.imageDesc')}</p>
                <ChipInput inputRef={imageInput} values={d.imageModels} onChange={(imageModels) => set({ imageModels })} placeholder={t('models.editor.imagePlaceholder')} />
                <label className="flex flex-wrap items-center gap-2 text-xs text-muted">
                  {t('models.editor.imagePrice')}
                  <span className="relative">
                    <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2">$</span>
                    <input className={`input w-28 py-1 pl-6 text-sm ${priceBad ? 'border-err' : ''}`} type="number" min="0" step="0.001" placeholder="0.04" value={d.imagePrice} onChange={(e) => set({ imagePrice: e.target.value })} />
                  </span>
                  {t('models.editor.imagePriceHint')}
                </label>
              </div>
            </details>
          )}

          {error && <div className="rounded-xl bg-err/10 px-3 py-2 text-xs text-err">{error}</div>}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-line px-5 py-3.5">
          <span className="hidden text-xs text-muted sm:inline">{t('models.editor.shortcutHint')}</span>
          <div className="ml-auto flex gap-2">
            <button type="button" className="btn h-8 px-3.5 text-xs" onClick={onCancel}>{tc('cancel')}</button>
            <button type="button" className="btn-primary h-8 px-4 text-xs" onClick={save} disabled={!canSave}>{saving ? tc('saving') : tc('save')}</button>
          </div>
        </div>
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
  const t = useMessages(pagesMessages);
  const [text, setText] = useState('');
  const add = (raw: string) => { const next = uniq([...values, ...raw.split(/[\n,，\s]+/)]); if (next.length !== values.length) onChange(next); setText(''); };
  return (
    <div className="flex min-h-10 flex-wrap items-center gap-1.5 rounded-xl border border-line bg-panel px-2 py-1.5 transition focus-within:border-accent focus-within:ring-3 focus-within:ring-accent/15">
      {values.map((v) => (
        <span key={v} className="inline-flex max-w-full items-center gap-1 rounded-full bg-active py-0.5 pl-2.5 pr-1 font-mono text-xs">
          <span className="truncate">{v}</span>
          <button type="button" className="rounded-full p-0.5 text-muted hover:bg-hover hover:text-fg" onClick={() => onChange(values.filter((x) => x !== v))} aria-label={t('models.chip.removeAria', { v })}><XIcon className="size-3" /></button>
        </span>
      ))}
      <input
        ref={inputRef}
        className="min-w-32 flex-1 bg-transparent px-1 py-0.5 font-mono text-sm outline-none"
        placeholder={values.length ? t('models.chip.addMore') : placeholder}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if ((e.key === 'Enter' && !e.metaKey && !e.ctrlKey) || e.key === ',') { e.preventDefault(); if (text.trim()) add(text); }
          else if (e.key === 'Backspace' && !text && values.length) onChange(values.slice(0, -1));
        }}
        onPaste={(e) => { const t = e.clipboardData.getData('text'); if (/[\n,]/.test(t)) { e.preventDefault(); add(t); } }}
        onBlur={() => text.trim() && add(text)}
      />
      {values.length > 1 && <button type="button" className="ml-auto px-1 text-xs text-muted hover:text-fg" onClick={() => onChange([])}>{t('models.chip.clear')}</button>}
    </div>
  );
}

export function Notice({ tone, children }: { tone: Note['tone']; children: ReactNode }) {
  const cls = tone === 'ok' ? 'bg-accent/10 text-accent' : tone === 'err' ? 'bg-err/10 text-err' : 'bg-active text-muted';
  return <div className={`break-words rounded-xl px-3 py-2 text-xs ${cls}`}>{typeof children === 'string' ? (tone === 'ok' ? '✓ ' : tone === 'err' ? '✕ ' : '') : ''}{children}</div>;
}
