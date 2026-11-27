'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { api, type EventFilter, type EventSourceConfig } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { botSettingsMessages } from '@/lib/i18n/locales/bot-settings';
import { Field, Segmented } from '@/components/settings-ui';

interface ConnectorRow { id: string; name: string; status: string }
interface ToolRow { name: string; description: string; readOnly: boolean; inputSchema?: { required?: string[]; properties?: Record<string, { description?: string }> } }

const OP_KEYS: EventFilter['op'][] = ['eq', 'ne', 'contains', 'in', 'gt', 'gte', 'lt', 'lte', 'exists', 'older_than'];
const EVERY = [5, 10, 15, 30, 60, 120, 360, 1440];
const COOLDOWN = [0, 15, 60, 360, 1440];

export const emptyEventSource = (): EventSourceConfig => ({ everyMinutes: 15, connectorId: '', tool: '', fireOn: 'new', filter: [] });
export const eventSourceReady = (c?: EventSourceConfig | null) => !!c?.connectorId && !!c.tool && (c.filter ?? []).every((f) => f.field.trim() && (f.op === 'exists' || (f.value !== undefined && f.value !== '')));

/** 条件触发：每隔一段时间调用连接器的只读工具，只有符合条件的新内容才叫醒 Bot */
export function EventSourceEditor({ value, onChange }: { value: EventSourceConfig; onChange: (v: EventSourceConfig) => void }) {
  const { t } = useI18n();
  const m = useMessages(botSettingsMessages);
  const [connectors, setConnectors] = useState<ConnectorRow[] | null>(null);
  const [tools, setTools] = useState<ToolRow[] | null>(null);
  const [toolError, setToolError] = useState<string | null>(null);
  const [argsText, setArgsText] = useState(value.args ? JSON.stringify(value.args, null, 2) : '');
  const [argsError, setArgsError] = useState<string | null>(null);
  const [advanced, setAdvanced] = useState(!!(value.itemsPath || value.idField));
  const [preview, setPreview] = useState<{ ok: boolean; error?: string; total?: number; matched?: number; sample?: unknown[]; matchedSample?: unknown[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<EventSourceConfig>) => onChange({ ...value, ...p });
  const everyLabel = (mins: number) => (mins < 60 ? m('eventSource.everyMin', { n: mins }) : mins < 1440 ? m('eventSource.everyHour', { n: mins / 60 }) : m('eventSource.everyDay'));

  useEffect(() => {
    api<{ connectors: ConnectorRow[] }>('/api/connectors').then((r) => setConnectors(r.connectors.filter((c) => c.status === 'connected'))).catch(() => setConnectors([]));
  }, []);
  useEffect(() => {
    setTools(null); setToolError(null);
    if (!value.connectorId) return;
    api<{ ok: boolean; tools: ToolRow[]; error?: string }>(`/api/connectors/${value.connectorId}/tools`)
      .then((r) => { setTools(r.tools); if (!r.ok) setToolError(r.error ?? m('eventSource.loadToolsFailed')); })
      .catch((e) => setToolError(e.message));
  }, [value.connectorId, m]);

  const readOnly = (tools ?? []).filter((item) => item.readOnly);
  const tool = readOnly.find((item) => item.name === value.tool);
  const filters = value.filter ?? [];
  const setFilter = (i: number, p: Partial<EventFilter>) => set({ filter: filters.map((f, n) => (n === i ? { ...f, ...p } : f)) });

  function commitArgs(text: string) {
    setArgsText(text);
    if (!text.trim()) { setArgsError(null); set({ args: undefined }); return; }
    try {
      const v = JSON.parse(text);
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(m('eventSource.argsObjectErr'));
      setArgsError(null); set({ args: v });
    } catch (e: any) { setArgsError(m('eventSource.argsJsonErr', { error: e.message })); }
  }
  async function runPreview() {
    setBusy(true); setPreview(null);
    try { setPreview(await api('/api/routines/event-source/preview', { method: 'POST', body: { eventSource: value } })); }
    catch (e: any) { setPreview({ ok: false, error: e.message }); }
    finally { setBusy(false); }
  }
  const ready = eventSourceReady(value) && !argsError;

  return (
    <div className="space-y-3.5">
      <div className="grid gap-2 sm:grid-cols-2">
        <Field label={m('eventSource.connectorLabel')}>
          <select className="input" value={value.connectorId} onChange={(e) => set({ connectorId: e.target.value, tool: '', args: undefined })}>
            <option value="">{m('eventSource.connectorPlaceholder')}</option>
            {(connectors ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </Field>
        <Field label={m('eventSource.toolLabel')}>
          <select className="input" value={value.tool} onChange={(e) => set({ tool: e.target.value })} disabled={!value.connectorId || tools === null}>
            <option value="">{!value.connectorId ? m('eventSource.selectConnectorFirst') : tools === null ? t('loading') : m('eventSource.selectTool')}</option>
            {readOnly.map((item) => <option key={item.name} value={item.name}>{item.name}</option>)}
          </select>
        </Field>
      </div>
      {connectors !== null && connectors.length === 0 && (
        <p className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn">
          {m('eventSource.noConnectorsPrefix')}<Link className="underline" href="/connectors">{m('eventSource.noConnectorsLink')}</Link>{m('eventSource.noConnectorsSuffix')}
        </p>
      )}
      {toolError && <p className="rounded-lg bg-err/10 px-3 py-2 text-xs text-err">{toolError}</p>}
      {tools !== null && readOnly.length === 0 && !toolError && <p className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn">{m('eventSource.noReadOnlyTools')}</p>}
      {tool?.description && <p className="text-xs text-muted">{tool.description}</p>}

      {!!value.tool && (
        <Field label={m('eventSource.argsLabel')} hint={tool?.inputSchema?.required?.length ? m('eventSource.argsRequiredHint', { fields: tool.inputSchema.required.join(m('routines.listSep')) }) : undefined}>
          <textarea className="input font-mono text-xs" rows={2} placeholder={m('eventSource.argsPlaceholder')} value={argsText} onChange={(e) => commitArgs(e.target.value)} />
          {argsError && <span className="mt-1 block text-xs text-err">{argsError}</span>}
        </Field>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={m('eventSource.intervalLabel')}>
          <select className="input" value={value.everyMinutes} onChange={(e) => set({ everyMinutes: Number(e.target.value) })}>
            {EVERY.map((mins) => <option key={mins} value={mins}>{everyLabel(mins)}</option>)}
          </select>
        </Field>
        <Field label={m('eventSource.cooldownLabel')}>
          <select className="input" value={value.cooldownMinutes ?? 0} onChange={(e) => set({ cooldownMinutes: Number(e.target.value) || undefined })}>
            {COOLDOWN.map((mins) => <option key={mins} value={mins}>{mins === 0 ? m('eventSource.unlimited') : everyLabel(mins)}</option>)}
          </select>
        </Field>
      </div>

      <div>
        <span className="label">{m('eventSource.fireOnLabel')}</span>
        <Segmented value={value.fireOn} onChange={(fireOn) => set({ fireOn })} options={[{ value: 'new', label: m('eventSource.fireOn.new') }, { value: 'changed', label: m('eventSource.fireOn.changed') }]} />
      </div>

      <div>
        <span className="label">{m('eventSource.filterLabel')}</span>
        <div className="space-y-1.5">
          {filters.map((f, i) => (
            <div key={i} className="flex flex-wrap items-center gap-1.5">
              <input className="input w-36 font-mono text-xs" placeholder={m('eventSource.fieldPlaceholder')} value={f.field} onChange={(e) => setFilter(i, { field: e.target.value })} />
              <select className="input w-auto" value={f.op} onChange={(e) => setFilter(i, { op: e.target.value as EventFilter['op'] })}>
                {OP_KEYS.map((k) => <option key={k} value={k}>{m(`eventSource.op.${k}`)}</option>)}
              </select>
              {f.op !== 'exists' && (
                <input className="input min-w-0 flex-1" placeholder={f.op === 'in' ? m('eventSource.valueMultiPlaceholder') : m('eventSource.valuePlaceholder')} value={Array.isArray(f.value) ? f.value.join(',') : String(f.value ?? '')}
                  onChange={(e) => setFilter(i, { value: f.op === 'in' ? e.target.value.split(',').map((x) => x.trim()).filter(Boolean) : e.target.value })} />
              )}
              <button type="button" className="icon-btn" aria-label={m('eventSource.removeFilterAria')} onClick={() => set({ filter: filters.filter((_, n) => n !== i) })}>✕</button>
            </div>
          ))}
          <button type="button" className="btn py-1 text-xs" onClick={() => set({ filter: [...filters, { field: '', op: 'eq', value: '' }] })}>{m('eventSource.addFilterBtn')}</button>
        </div>
      </div>

      <div className="space-y-1.5">
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" className="size-4 accent-[var(--accent)]" checked={!!value.classify} onChange={(e) => set({ classify: e.target.checked ? { fire: '' } : undefined })} />
          {m('eventSource.classifyToggle')}
        </label>
        {value.classify && (
          <>
            <textarea className="input" rows={2} placeholder={m('eventSource.classifyPlaceholder')} value={value.classify.fire} onChange={(e) => set({ classify: { ...value.classify, fire: e.target.value } })} />
            <p className="text-xs text-muted">{m('eventSource.classifyHint')}</p>
          </>
        )}
      </div>

      <div>
        <button type="button" className="text-xs text-muted underline" onClick={() => setAdvanced(!advanced)}>{advanced ? m('eventSource.hideAdvanced') : m('eventSource.showAdvanced')}</button>
        {advanced && (
          <div className="mt-2 grid gap-2 sm:grid-cols-2">
            <Field label={m('eventSource.itemsPathLabel')} hint={m('eventSource.itemsPathHint')}><input className="input font-mono text-xs" value={value.itemsPath ?? ''} onChange={(e) => set({ itemsPath: e.target.value || undefined })} /></Field>
            <Field label={m('eventSource.idFieldLabel')} hint={m('eventSource.idFieldHint')}><input className="input font-mono text-xs" value={value.idField ?? ''} onChange={(e) => set({ idField: e.target.value || undefined })} /></Field>
          </div>
        )}
      </div>

      <div className="space-y-2">
        <button type="button" className="btn" onClick={runPreview} disabled={!ready || busy} title={m('eventSource.previewTitle')}>{busy ? m('eventSource.previewing') : m('eventSource.previewBtn')}</button>
        {preview && (preview.ok ? (
          <div className="rounded-xl border border-line p-3 text-sm">
            <div>{m('eventSource.previewSummary')}<b>{preview.total}</b>{m('eventSource.previewMid')}<b>{preview.matched}</b>{m('eventSource.previewTail')}{preview.total ? '' : m('eventSource.previewEmpty')}</div>
            {!!preview.sample?.length && <pre className="mt-2 max-h-48 overflow-auto rounded-lg bg-hover p-2 text-[11px] leading-snug break-words whitespace-pre-wrap">{JSON.stringify(preview.matched ? preview.matchedSample : preview.sample, null, 2).slice(0, 1800)}</pre>}
            <p className="mt-1 text-xs text-muted">{preview.matched ? m('eventSource.previewNoteMatched') : m('eventSource.previewNoteSample')}{m('eventSource.previewNoteBaseline')}</p>
          </div>
        ) : <p className="rounded-lg bg-err/10 px-3 py-2 text-xs text-err">{preview.error}</p>)}
      </div>
    </div>
  );
}
