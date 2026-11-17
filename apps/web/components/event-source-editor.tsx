'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { api, type EventFilter, type EventSourceConfig } from '@/lib/api';
import { Field, Segmented } from '@/components/settings-ui';

interface ConnectorRow { id: string; name: string; status: string }
interface ToolRow { name: string; description: string; readOnly: boolean; inputSchema?: { required?: string[]; properties?: Record<string, { description?: string }> } }

const OPS: [EventFilter['op'], string][] = [['eq', '等于'], ['ne', '不等于'], ['contains', '包含'], ['in', '是其中之一'], ['gt', '大于'], ['gte', '大于等于'], ['lt', '小于'], ['lte', '小于等于'], ['exists', '有值'], ['older_than', '距今超过（分钟）']];
const EVERY = [5, 10, 15, 30, 60, 120, 360, 1440];
const COOLDOWN = [0, 15, 60, 360, 1440];
const everyLabel = (m: number) => (m < 60 ? `${m} 分钟` : m < 1440 ? `${m / 60} 小时` : '每天');

export const emptyEventSource = (): EventSourceConfig => ({ everyMinutes: 15, connectorId: '', tool: '', fireOn: 'new', filter: [] });
export const eventSourceReady = (c?: EventSourceConfig | null) => !!c?.connectorId && !!c.tool && (c.filter ?? []).every((f) => f.field.trim() && (f.op === 'exists' || (f.value !== undefined && f.value !== '')));

/** 条件触发：每隔一段时间调用连接器的只读工具，只有符合条件的新内容才叫醒 Bot */
export function EventSourceEditor({ value, onChange }: { value: EventSourceConfig; onChange: (v: EventSourceConfig) => void }) {
  const [connectors, setConnectors] = useState<ConnectorRow[] | null>(null);
  const [tools, setTools] = useState<ToolRow[] | null>(null);
  const [toolError, setToolError] = useState<string | null>(null);
  const [argsText, setArgsText] = useState(value.args ? JSON.stringify(value.args, null, 2) : '');
  const [argsError, setArgsError] = useState<string | null>(null);
  const [advanced, setAdvanced] = useState(!!(value.itemsPath || value.idField));
  const [preview, setPreview] = useState<{ ok: boolean; error?: string; total?: number; matched?: number; sample?: unknown[]; matchedSample?: unknown[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<EventSourceConfig>) => onChange({ ...value, ...p });

  useEffect(() => {
    api<{ connectors: ConnectorRow[] }>('/api/connectors').then((r) => setConnectors(r.connectors.filter((c) => c.status === 'connected'))).catch(() => setConnectors([]));
  }, []);
  useEffect(() => {
    setTools(null); setToolError(null);
    if (!value.connectorId) return;
    api<{ ok: boolean; tools: ToolRow[]; error?: string }>(`/api/connectors/${value.connectorId}/tools`)
      .then((r) => { setTools(r.tools); if (!r.ok) setToolError(r.error ?? '读取工具失败'); })
      .catch((e) => setToolError(e.message));
  }, [value.connectorId]);

  const readOnly = (tools ?? []).filter((t) => t.readOnly);
  const tool = readOnly.find((t) => t.name === value.tool);
  const filters = value.filter ?? [];
  const setFilter = (i: number, p: Partial<EventFilter>) => set({ filter: filters.map((f, n) => (n === i ? { ...f, ...p } : f)) });

  function commitArgs(text: string) {
    setArgsText(text);
    if (!text.trim()) { setArgsError(null); set({ args: undefined }); return; }
    try {
      const v = JSON.parse(text);
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('要写成 { "名字": 值 } 的形式');
      setArgsError(null); set({ args: v });
    } catch (e: any) { setArgsError(`参数不是有效的 JSON：${e.message}`); }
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
        <Field label="从哪个连接器查">
          <select className="input" value={value.connectorId} onChange={(e) => set({ connectorId: e.target.value, tool: '', args: undefined })}>
            <option value="">选择连接器</option>
            {(connectors ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </Field>
        <Field label="查什么（只读工具）">
          <select className="input" value={value.tool} onChange={(e) => set({ tool: e.target.value })} disabled={!value.connectorId || tools === null}>
            <option value="">{!value.connectorId ? '先选连接器' : tools === null ? '加载中…' : '选择工具'}</option>
            {readOnly.map((t) => <option key={t.name} value={t.name}>{t.name}</option>)}
          </select>
        </Field>
      </div>
      {connectors !== null && connectors.length === 0 && (
        <p className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn">还没有连接好的连接器：到 <Link className="underline" href="/connectors">连接器</Link> 页接入 Notion、Linear、Sentry 等。</p>
      )}
      {toolError && <p className="rounded-lg bg-err/10 px-3 py-2 text-xs text-err">{toolError}</p>}
      {tools !== null && readOnly.length === 0 && !toolError && <p className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn">这个连接器里没有标明「只读」的工具。轮询会每隔几分钟自动执行，只允许只读工具。</p>}
      {tool?.description && <p className="text-xs text-muted">{tool.description}</p>}

      {!!value.tool && (
        <Field label="工具参数（可选，JSON）" hint={tool?.inputSchema?.required?.length ? `这个工具需要：${tool.inputSchema.required.join('、')}` : undefined}>
          <textarea className="input font-mono text-xs" rows={2} placeholder='例如 { "query": "status:open" }' value={argsText} onChange={(e) => commitArgs(e.target.value)} />
          {argsError && <span className="mt-1 block text-xs text-err">{argsError}</span>}
        </Field>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="多久查一次">
          <select className="input" value={value.everyMinutes} onChange={(e) => set({ everyMinutes: Number(e.target.value) })}>
            {EVERY.map((m) => <option key={m} value={m}>{everyLabel(m)}</option>)}
          </select>
        </Field>
        <Field label="触发后多久内不再触发">
          <select className="input" value={value.cooldownMinutes ?? 0} onChange={(e) => set({ cooldownMinutes: Number(e.target.value) || undefined })}>
            {COOLDOWN.map((m) => <option key={m} value={m}>{m === 0 ? '不限制' : everyLabel(m)}</option>)}
          </select>
        </Field>
      </div>

      <div>
        <span className="label">什么算「有事」</span>
        <Segmented value={value.fireOn} onChange={(fireOn) => set({ fireOn })} options={[{ value: 'new', label: '出现新的符合条件的' }, { value: 'changed', label: '新的，或者内容变了' }]} />
      </div>

      <div>
        <span className="label">条件（全部满足才算，不写就是所有新内容）</span>
        <div className="space-y-1.5">
          {filters.map((f, i) => (
            <div key={i} className="flex flex-wrap items-center gap-1.5">
              <input className="input w-36 font-mono text-xs" placeholder="字段，如 severity" value={f.field} onChange={(e) => setFilter(i, { field: e.target.value })} />
              <select className="input w-auto" value={f.op} onChange={(e) => setFilter(i, { op: e.target.value as EventFilter['op'] })}>{OPS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
              {f.op !== 'exists' && (
                <input className="input min-w-0 flex-1" placeholder={f.op === 'in' ? '用逗号分隔多个值' : '值'} value={Array.isArray(f.value) ? f.value.join(',') : String(f.value ?? '')}
                  onChange={(e) => setFilter(i, { value: f.op === 'in' ? e.target.value.split(',').map((x) => x.trim()).filter(Boolean) : e.target.value })} />
              )}
              <button type="button" className="icon-btn" aria-label="删除条件" onClick={() => set({ filter: filters.filter((_, n) => n !== i) })}>✕</button>
            </div>
          ))}
          <button type="button" className="btn py-1 text-xs" onClick={() => set({ filter: [...filters, { field: '', op: 'eq', value: '' }] })}>+ 添加条件</button>
        </div>
      </div>

      <div className="space-y-1.5">
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" className="size-4 accent-[var(--accent)]" checked={!!value.classify} onChange={(e) => set({ classify: e.target.checked ? { fire: '' } : undefined })} />
          条件说不清楚，让模型判断
        </label>
        {value.classify && (
          <>
            <textarea className="input" rows={2} placeholder="一句话：什么情况下要叫醒 Bot？例如「只有影响用户付款的才算」" value={value.classify.fire} onChange={(e) => set({ classify: { ...value.classify, fire: e.target.value } })} />
            <p className="text-xs text-muted">只有符合上面字段条件的新内容才会交给模型判断，不确定时按「不触发」处理（置信度低于 80%）。每次有新内容才会调用一次模型。</p>
          </>
        )}
      </div>

      <div>
        <button type="button" className="text-xs text-muted underline" onClick={() => setAdvanced(!advanced)}>{advanced ? '收起高级设置' : '高级设置'}</button>
        {advanced && (
          <div className="mt-2 grid gap-2 sm:grid-cols-2">
            <Field label="结果里列表的位置" hint="点号路径，如 data.items；不填自动找"><input className="input font-mono text-xs" value={value.itemsPath ?? ''} onChange={(e) => set({ itemsPath: e.target.value || undefined })} /></Field>
            <Field label="用哪个字段区分条目" hint="不填自动找 id、key、url 等"><input className="input font-mono text-xs" value={value.idField ?? ''} onChange={(e) => set({ idField: e.target.value || undefined })} /></Field>
          </div>
        )}
      </div>

      <div className="space-y-2">
        <button type="button" className="btn" onClick={runPreview} disabled={!ready || busy} title="现在查一次，看看查到什么、哪些符合条件（不会触发 Bot）">{busy ? '查询中…' : '预览：现在查一次'}</button>
        {preview && (preview.ok ? (
          <div className="rounded-xl border border-line p-3 text-sm">
            <div>查到 <b>{preview.total}</b> 条，其中 <b>{preview.matched}</b> 条符合条件。{preview.total ? '' : '结果是空的，检查一下参数或列表位置。'}</div>
            {!!preview.sample?.length && <pre className="mt-2 max-h-48 overflow-auto rounded-lg bg-hover p-2 text-[11px] leading-snug break-words whitespace-pre-wrap">{JSON.stringify(preview.matched ? preview.matchedSample : preview.sample, null, 2).slice(0, 1800)}</pre>}
            <p className="mt-1 text-xs text-muted">{preview.matched ? '上面是符合条件的前几条。' : '上面是查到的前几条（都不符合条件）。'}保存后第一次检查只记下现状，不会把这些存量都触发一遍。</p>
          </div>
        ) : <p className="rounded-lg bg-err/10 px-3 py-2 text-xs text-err">{preview.error}</p>)}
      </div>
    </div>
  );
}
