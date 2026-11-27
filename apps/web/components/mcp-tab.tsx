'use client';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { api, type AuthState, type Bot, type McpServer, type McpToolInfo, type ToolPolicy } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { botSettingsMessages } from '@/lib/i18n/locales/bot-settings';
import { PlusIcon } from './icons';
import { BrandIcon } from './brand-icons';
import { Dialog } from './dialog';
import { WebSearchSetting } from './web-search-setting';
import { Section, Switch } from './settings-ui';

/** 和服务端一致的工具键名前缀：mcp__<名字只留字母数字下划线短横线>__（见 server/src/lib/mcp-keys.ts） */
const toolPrefix = (server: string) => `mcp__${server.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)}__`;

type Pair = { k: string; v: string };
interface Form { index: number | null; name: string; type: 'http' | 'stdio'; url: string; command: string; args: string; pairs: Pair[]; disabled: boolean }
interface Probe { ok: boolean; tools: McpToolInfo[]; error?: string; ms: number }
type Policy = Record<string, ToolPolicy>;
interface Connector { id: string; name: string; status: string; catalogId?: string | null }
interface SecretItem { id: string; name: string; kind: 'login' | 'token' | 'note' }
const REF = /\{\{secret:[^}]+\}\}/;

const toPairs = (o?: Record<string, string>): Pair[] => (o && Object.keys(o).length ? Object.entries(o).map(([k, v]) => ({ k, v })) : [{ k: '', v: '' }]);
const fromPairs = (ps: Pair[]) => Object.fromEntries(ps.filter((p) => p.k.trim()).map((p) => [p.k.trim(), p.v]));

function toServer(f: Form): McpServer {
  return f.type === 'http'
    ? { name: f.name.trim(), type: 'http', url: f.url.trim(), headers: fromPairs(f.pairs), ...(f.disabled ? { disabled: true } : {}) }
    : { name: f.name.trim(), type: 'stdio', command: f.command.trim(), args: f.args.split('\n').map((a) => a.trim()).filter(Boolean), env: fromPairs(f.pairs), ...(f.disabled ? { disabled: true } : {}) };
}

const POLICY_VALUES: (ToolPolicy | 'default')[] = ['default', 'allow', 'ask', 'block'];

/** 一个工具一行：名字 + 四选一（默认 = 跟随 Bot 的审批方式） */
function ToolRows({ tools, policy, codex, onSet }: { tools: McpToolInfo[]; policy: Policy; codex: boolean; onSet: (key: string, v: ToolPolicy | null) => void }) {
  const m = useMessages(botSettingsMessages);
  return (
    <div className="max-h-64 divide-y divide-line/60 overflow-y-auto">
      {tools.map((item) => {
        const cur = policy[item.key] ?? 'default';
        return (
          <div key={item.key || item.name} className="py-1.5 first:pt-0 last:pb-0">
            <div className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate font-mono text-xs text-fg">{item.name}</span>
              <div className="flex shrink-0 rounded-full bg-hover p-0.5 text-[11px]" role="group" aria-label={m('mcp.toolPermAria', { name: item.name })}>
                {POLICY_VALUES.map((val) => {
                  const off = codex && val === 'ask';
                  return (
                    <button key={val} type="button" disabled={off || !item.key} aria-pressed={cur === val}
                      title={off ? m('mcp.codexNoAskTitle') : undefined}
                      className={`rounded-full px-2 py-0.5 transition ${cur === val ? (val === 'block' ? 'bg-err/10 text-err shadow-soft' : 'bg-panel font-medium shadow-soft') : 'text-muted hover:text-fg'} ${off ? 'cursor-not-allowed opacity-40' : ''}`}
                      onClick={() => onSet(item.key, val === 'default' ? null : val)}>{m(`mcp.policy.${val}`)}</button>
                  );
                })}
              </div>
            </div>
            {item.description && <div className="mt-0.5 line-clamp-2 text-[11px] text-muted">{item.description}</div>}
          </div>
        );
      })}
    </div>
  );
}

/** 测试结果：工具清单或连不上的原因 */
function ProbeResult({ r, policy, codex, onSet }: { r: Probe; policy: Policy; codex: boolean; onSet: (key: string, v: ToolPolicy | null) => void }) {
  const m = useMessages(botSettingsMessages);
  if (!r.ok) return <div className="rounded-lg bg-err/10 px-3 py-2 text-xs text-err">{m('mcp.probeFailed', { error: r.error ?? '' })}</div>;
  return (
    <div className="rounded-lg bg-accent-soft px-3 py-2 text-xs">
      <div className="mb-1 font-medium text-accent">{m('mcp.probeOk', { count: r.tools.length, ms: r.ms })}</div>
      <p className="mb-1.5 text-muted">{m('mcp.probeHint')}</p>
      <ToolRows tools={r.tools} policy={policy} codex={codex} onSet={onSet} />
    </div>
  );
}

/** 「3 个工具单独设置，1 个已禁用」 */
function policySummary(policy: Policy, match: (key: string) => boolean, m: ReturnType<typeof useMessages<typeof botSettingsMessages>>): string | null {
  const keys = Object.keys(policy).filter(match);
  if (!keys.length) return null;
  const blocked = keys.filter((k) => policy[k] === 'block').length;
  return m('mcp.policySummary', { count: keys.length, blocked: blocked ? m('mcp.policyBlocked', { count: blocked }) : '' });
}

/** 团队连接器：开关 + 每个连接器的工具清单 */
function ConnectorsSection({ bot, patch, policy, codex, setTool, onCount }: { bot: Bot; patch: (b: Partial<Bot>) => Promise<boolean>; policy: Policy; codex: boolean; setTool: (k: string, v: ToolPolicy | null) => void; onCount: (n: number) => void }) {
  const { t } = useI18n();
  const m = useMessages(botSettingsMessages);
  const [list, setList] = useState<Connector[] | null>(null);
  const [tools, setTools] = useState<Record<string, Probe | 'loading'>>({});
  const [open, setOpen] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    api<{ connectors: Connector[] }>('/api/connectors').then((r) => setList(r.connectors.filter((c) => c.status === 'connected'))).catch(() => setList([]));
  }, []);
  const sel = bot.agentConfig?.connectors ?? null;
  useEffect(() => { if (list) onCount(sel == null ? list.length : list.filter((c) => sel.includes(c.id)).length); }, [list, sel, onCount]);

  async function toggle(c: Connector, on: boolean) {
    if (!list) return;
    const cur = sel ?? list.map((x) => x.id);
    const next = on ? [...new Set([...cur, c.id])] : cur.filter((x) => x !== c.id);
    const all = list.every((x) => next.includes(x.id));
    setErr(null);
    await patch({ agentConfig: { ...bot.agentConfig, connectors: all ? null : next } }).then((ok) => { if (!ok) setErr(m('mcp.saveFailed')); }).catch((e) => setErr(e.message));
  }
  async function loadTools(c: Connector) {
    if (open === c.id) return setOpen(null);
    setOpen(c.id);
    setTools((prev) => ({ ...prev, [c.id]: 'loading' }));
    try {
      const r = await api<Probe>(`/api/connectors/${c.id}/tools`);
      setTools((prev) => ({ ...prev, [c.id]: { ...r, tools: r.tools ?? [] } }));
    } catch (e: any) {
      setTools((prev) => ({ ...prev, [c.id]: { ok: false, tools: [], error: e.message, ms: 0 } }));
    }
  }

  return (
    <Section title={m('mcp.connectorsTitle')} desc={m('mcp.connectorsDesc')}>
      {list === null ? <p className="text-xs text-muted">{t('loading')}</p> : list.length === 0 ? (
        <p className="text-xs text-muted">
          {m('mcp.connectorsEmptyPrefix')}<Link className="underline" href="/connectors">{m('mcp.connectorsEmptyLink')}</Link>{m('mcp.connectorsEmptySuffix')}
        </p>
      ) : (
        <div className="space-y-2">
          {list.map((c) => {
            const on = sel == null || sel.includes(c.id);
            const probeState = tools[c.id];
            const loaded = probeState && probeState !== 'loading' && probeState.ok ? new Set(probeState.tools.map((x) => x.key)) : null;
            const sum = policySummary(policy, (k) => (loaded ? loaded.has(k) : k.startsWith(toolPrefix(c.name))), m);
            return (
              <div key={c.id} className="space-y-2 rounded-xl border border-line p-3">
                <div className="flex flex-wrap items-center gap-2.5">
                  <BrandIcon id={c.catalogId} name={c.name} size={28} />
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium">{c.name}</div>
                    {sum && <div className="text-xs text-muted">{sum}</div>}
                  </div>
                  <button className="btn py-1 text-xs" disabled={probeState === 'loading'} onClick={() => loadTools(c)}>{probeState === 'loading' ? m('mcp.readingTools') : open === c.id ? t('collapse') : m('mcp.toolsBtn')}</button>
                  <Switch checked={on} onChange={(v) => toggle(c, v)} label={m('mcp.allowConnectorLabel', { name: c.name })} />
                </div>
                {open === c.id && probeState && probeState !== 'loading' && <ProbeResult r={probeState} policy={policy} codex={codex} onSet={setTool} />}
              </div>
            );
          })}
        </div>
      )}
      {err && <div className="text-xs text-err">{err}</div>}
      <Link className="text-xs text-accent hover:underline" href="/connectors">{m('mcp.manageConnectors')}</Link>
    </Section>
  );
}

/** 请求头 / 环境变量的一行：值可以从保险箱取，或把明文存进保险箱 */
function PairRow({ p, http, onChange, onRemove }: { p: Pair; http: boolean; onChange: (p: Pair) => void; onRemove: () => void }) {
  const { t } = useI18n();
  const m = useMessages(botSettingsMessages);
  const [mode, setMode] = useState<null | 'pick' | 'save'>(null);
  const [secrets, setSecrets] = useState<SecretItem[] | null>(null);
  const [name, setName] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const isRef = REF.test(p.v);
  const canSave = !!p.v.trim() && !isRef;

  function openPick() {
    setErr(null);
    setMode(mode === 'pick' ? null : 'pick');
    if (!secrets) api<SecretItem[]>('/api/secrets').then((r) => setSecrets(r.filter((x) => x.kind === 'token' || x.kind === 'login'))).catch(() => setSecrets([]));
  }
  function insert(n: string) {
    const ref = `{{secret:${n}}}`;
    onChange({ ...p, v: p.k.trim().toLowerCase() === 'authorization' && !p.v.trim() ? `Bearer ${ref}` : ref });
    setMode(null);
  }
  function openSave() {
    setErr(null);
    setName(p.k.trim() ? p.k.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^AUTHORIZATION$/, 'API_TOKEN').replace(/^([^A-Z])/, 'X$1') : 'API_TOKEN');
    setMode(mode === 'save' ? null : 'save');
  }
  async function save() {
    if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(name)) return setErr(m('mcp.secretNameInvalid'));
    // Authorization: Bearer xxx 只存 xxx，前缀留在值里
    const match = p.k.trim().toLowerCase() === 'authorization' ? p.v.match(/^(Bearer\s+)(.+)$/i) : null;
    try {
      await api('/api/secrets', { method: 'POST', body: { name, kind: 'token', value: (match ? match[2] : p.v).trim() } });
      onChange({ ...p, v: `${match ? match[1] : ''}{{secret:${name}}}` });
      setSecrets(null);
      setMode(null);
    } catch (e: any) {
      setErr(/409|exist|重复|已/.test(e.message) ? m('mcp.secretNameExists') : e.message);
    }
  }

  return (
    <div className="space-y-1">
      <div className="flex gap-1.5">
        <input className="input w-2/5 font-mono text-xs" placeholder={http ? 'Authorization' : 'API_KEY'} value={p.k} onChange={(e) => onChange({ ...p, k: e.target.value })} />
        <input className="input min-w-0 flex-1 font-mono text-xs" placeholder={m('mcp.valuePlaceholder')} value={p.v} onChange={(e) => onChange({ ...p, v: e.target.value })} />
        <button type="button" className="btn shrink-0 px-2 py-0 text-xs" onClick={openPick}>{m('mcp.vaultBtn')}</button>
        <button type="button" className="icon-btn size-8 shrink-0" onClick={onRemove} aria-label={m('mcp.removeRowAria')}>✕</button>
      </div>
      {canSave && mode === null && <button type="button" className="text-xs text-accent hover:underline" onClick={openSave}>{m('mcp.saveToVault')}</button>}
      {mode === 'pick' && (
        <div className="rounded-lg bg-hover px-3 py-2 text-xs">
          {secrets === null ? <span className="text-muted">{t('loading')}</span> : secrets.length === 0 ? (
            <span className="text-muted">{m('mcp.vaultEmptyPrefix')}<Link className="underline" href="/vault">{m('mcp.vaultEmptyLink')}</Link>{canSave ? m('mcp.vaultEmptyCanSave') : ''}</span>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {secrets.map((x) => <button key={x.id} type="button" className="rounded-full border border-line px-2.5 py-0.5 font-mono hover:bg-panel" onClick={() => insert(x.name)}>{x.name}</button>)}
            </div>
          )}
        </div>
      )}
      {mode === 'save' && (
        <div className="space-y-1 rounded-lg bg-hover px-3 py-2 text-xs">
          <div className="text-muted">{m('mcp.vaultSaveHint')}</div>
          <div className="flex gap-1.5">
            <input className="input flex-1 font-mono text-xs" value={name} onChange={(e) => setName(e.target.value.toUpperCase())} />
            <button type="button" className="btn-primary py-1 text-xs" onClick={save}>{m('mcp.vaultSaveBtn')}</button>
            <button type="button" className="btn py-1 text-xs" onClick={() => setMode(null)}>{t('cancel')}</button>
          </div>
        </div>
      )}
      {err && <div className="text-xs text-err">{err}</div>}
    </div>
  );
}

/**
 * Bot 的 MCP 工具：表单添加远程 HTTP / 本地命令服务，测试连接时列出工具。
 * 本地命令会在这台机器上执行，只有团队管理员能添加、修改或启用。
 */
export function McpTab({ bot, patch, onConnectorCount }: { bot: Bot; patch: (b: Partial<Bot>) => Promise<boolean>; onConnectorCount?: (n: number) => void }) {
  const { t } = useI18n();
  const m = useMessages(botSettingsMessages);
  const confirmDelete = useDeleteConfirmation();
  // 当前账号在这个团队里是不是管理员（本地命令只有管理员能加）
  const [isAdmin, setIsAdmin] = useState(false);
  useEffect(() => {
    api<AuthState>('/api/auth/state').then((s) => setIsAdmin(s.user?.teamRole === 'owner' || s.user?.teamRole === 'admin')).catch(() => {});
  }, []);
  const list = bot.mcpServers ?? [];
  const [form, setForm] = useState<Form | null>(null);
  const [probe, setProbe] = useState<Record<string, Probe | 'loading'>>({});
  const [json, setJson] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const formSession = useRef(0);

  async function test(key: string, server: McpServer) {
    const session = formSession.current;
    setProbe((p) => ({ ...p, [key]: 'loading' }));
    let result: Probe;
    try {
      result = await api<Probe>(`/api/bots/${bot.id}/mcp/test`, { method: 'POST', body: { server } });
    } catch (e: any) {
      result = { ok: false, tools: [], error: e.message, ms: 0 };
    }
    if (key !== 'form' || session === formSession.current) setProbe((p) => ({ ...p, [key]: result }));
  }

  const policy: Policy = bot.agentConfig?.mcpToolPolicy ?? {};
  const codex = bot.engine === 'codex';
  async function setTool(key: string, v: ToolPolicy | null) {
    if (!key) return;
    setError(null);
    const next: Policy = { ...policy };
    if (v) next[key] = v; else delete next[key];
    await patch({ agentConfig: { ...bot.agentConfig, mcpToolPolicy: Object.keys(next).length ? next : null } }).catch((e) => setError(e.message));
  }

  async function saveList(next: McpServer[]) {
    setError(null);
    const ok = await patch({ mcpServers: next }).catch((e) => { setError(e.message); return false; });
    return ok;
  }

  function closeForm() {
    formSession.current++;
    setForm(null);
    setProbe(({ form: _formProbe, ...rest }) => rest);
    setError(null);
  }

  async function saveForm() {
    if (!form || saving) return;
    const s = toServer(form);
    if (list.some((x, i) => x.name === s.name && i !== form.index)) return setError(m('mcp.serverNameExists'));
    const next = form.index === null ? [...list, s] : list.map((x, i) => (i === form.index ? s : x));
    setSaving(true);
    try {
      if (await saveList(next)) closeForm();
    } finally {
      setSaving(false);
    }
  }

  const engineNote = bot.engine === 'codex' && bot.approvalMode !== 'auto'
    ? m('mcp.codexEngineNote')
    : null;

  return (
    <div className="space-y-3">
      <WebSearchSetting bot={bot} patch={patch} />
      <ConnectorsSection bot={bot} patch={patch} policy={policy} codex={codex} setTool={setTool} onCount={onConnectorCount ?? (() => {})} />
      <section className="card p-4 sm:p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="font-semibold">{m('mcp.customTitle')}</h2>
            <p className="mt-0.5 text-xs text-muted">
              {m('mcp.customDescPrefix')}<Link className="underline" href="/connectors">{m('mcp.customDescLink')}</Link>{m('mcp.customDescSuffix')}
            </p>
          </div>
          {json === null && (
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                className="btn h-8 px-2.5 text-xs"
                onClick={() => { setForm(null); setJson(JSON.stringify(list, null, 2)); }}
              >
                JSON
              </button>
              <button
                type="button"
                className="btn-primary h-8 px-2.5 text-xs"
                aria-haspopup="dialog"
                onClick={() => { setError(null); setForm({ index: null, name: '', type: 'http', url: '', command: '', args: '', pairs: [{ k: '', v: '' }], disabled: false }); }}
              >
                <PlusIcon className="size-3.5" /> {t('add')}
              </button>
            </div>
          )}
        </div>

        <div className="mt-4 space-y-3">
          {engineNote && <div className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn">{engineNote}</div>}
          {!form && error && <div className="rounded-lg bg-err/10 px-3 py-2 text-xs text-err">{error}</div>}

          {json !== null ? (
            <div className="space-y-2">
              <textarea className="input font-mono text-xs" rows={14} value={json} onChange={(e) => setJson(e.target.value)} />
              <div className="flex gap-2">
                <button className="btn-primary h-8 px-3 text-xs" onClick={async () => {
                  let parsed;
                  try { parsed = JSON.parse(json); } catch (e: any) { return setError(m('mcp.jsonInvalid', { error: e.message })); }
                  if (await saveList(parsed)) setJson(null);
                }}>{t('save')}</button>
                <button className="btn h-8 px-3 text-xs" onClick={() => { setJson(null); setError(null); }}>{t('cancel')}</button>
              </div>
            </div>
          ) : list.length === 0 ? (
            <div className="rounded-xl bg-hover/40 px-3 py-4 text-center text-xs text-muted">{m('mcp.customEmpty')}</div>
          ) : (
            <div className="space-y-2">
              {list.map((s, i) => {
                const key = `s${i}`;
                const r = probe[key];
                return (
                  <div key={`${s.name}-${i}`} className="space-y-2 rounded-xl border border-line p-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="text-sm font-medium">{s.name}</span>
                          <span className="rounded-full bg-hover px-1.5 text-[10px] text-muted">{s.type === 'http' ? m('mcp.typeHttp') : m('mcp.typeStdio')}</span>
                          {s.disabled && <span className="rounded-full bg-warn-soft px-1.5 text-[10px] text-warn">{t('disabled')}</span>}
                        </div>
                        <div className="truncate font-mono text-xs text-muted">{s.type === 'http' ? s.url : [s.command, ...(s.args ?? [])].join(' ')}</div>
                        {(() => { const sum = policySummary(policy, (k) => k.startsWith(toolPrefix(s.name)), m); return sum ? <div className="text-[11px] text-muted">{sum}</div> : null; })()}
                      </div>
                      {s.disabled && s.type === 'stdio' && (
                        isAdmin
                          ? <button className="btn h-7 px-2 text-xs" onClick={() => { if (confirm(m('mcp.enableStdioConfirm', { cmd: [s.command, ...(s.args ?? [])].join(' ') }))) saveList(list.map((x, j) => (j === i ? { ...x, disabled: false } : x))); }}>{m('mcp.enableStdioBtn')}</button>
                          : <span className="text-xs text-muted">{m('mcp.adminRequired')}</span>
                      )}
                      {(s.type === 'http' || isAdmin) && (
                        <button className="btn h-7 px-2 text-xs" disabled={r === 'loading'} onClick={() => test(key, s)}>{r === 'loading' ? m('mcp.testing') : m('mcp.testBtn')}</button>
                      )}
                      {(s.type === 'http' || isAdmin) && (
                        <button className="btn h-7 px-2 text-xs" aria-haspopup="dialog" onClick={() => { setError(null); setForm({ index: i, name: s.name, type: s.type, url: s.url ?? '', command: s.command ?? '', args: (s.args ?? []).join('\n'), pairs: toPairs(s.type === 'http' ? s.headers : s.env), disabled: !!s.disabled }); }}>{t('edit')}</button>
                      )}
                      <button className="px-1.5 text-xs text-muted hover:text-err" onClick={async () => { if (await confirmDelete({ title: m('mcp.deleteServerTitle', { name: s.name }) })) saveList(list.filter((_, j) => j !== i)); }}>{t('delete')}</button>
                    </div>
                    {r && r !== 'loading' && <ProbeResult r={r} policy={policy} codex={codex} onSet={setTool} />}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {form && (
        <Dialog
          title={form.index === null ? m('mcp.addDialogTitle') : m('mcp.editDialogTitle')}
          onClose={closeForm}
          busy={saving}
          footer={<>
            <button type="button" className="btn" disabled={saving} onClick={closeForm}>{t('cancel')}</button>
            <button type="button" className="btn" disabled={saving || probe.form === 'loading' || (form.type === 'http' ? !form.url.trim() : !isAdmin || !form.command.trim())} onClick={() => test('form', toServer({ ...form, name: form.name || 'test' }))}>
              {probe.form === 'loading' ? m('mcp.connecting') : m('mcp.testConnBtn')}
            </button>
            <button type="button" className="btn-primary" disabled={saving || !form.name.trim() || (form.type === 'http' ? !form.url.trim() : !isAdmin || !form.command.trim())} onClick={saveForm}>{saving ? t('saving') : t('save')}</button>
          </>}
        >
          <fieldset className="space-y-3" disabled={saving}>
            <label className="block">
              <span className="label">{m('mcp.serverNameLabel')}</span>
              <input className="input" data-dialog-focus placeholder={m('mcp.serverNamePlaceholder')} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </label>
            <div className="flex w-fit rounded-full bg-hover p-0.5 text-sm" role="group" aria-label={m('mcp.connTypeAria')}>
              {(['http', 'stdio'] as const).map((connType) => (
                <button key={connType} type="button" aria-pressed={form.type === connType} className={`rounded-full px-3 py-1 ${form.type === connType ? 'bg-panel shadow-soft' : 'text-muted'}`} onClick={() => setForm({ ...form, type: connType, pairs: [{ k: '', v: '' }] })}>
                  {connType === 'http' ? m('mcp.typeHttp') : m('mcp.typeStdio')}
                </button>
              ))}
            </div>
            {form.type === 'http' ? (
              <label className="block">
                <span className="label">{m('mcp.serverUrlLabel')}</span>
                <input className="input font-mono" placeholder="https://…/mcp" value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} />
              </label>
            ) : !isAdmin ? (
              <div className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn">{m('mcp.stdioAdminOnly')}</div>
            ) : (
              <>
                <input className="input font-mono" placeholder={m('mcp.commandPlaceholder')} value={form.command} onChange={(e) => setForm({ ...form, command: e.target.value })} />
                <textarea className="input font-mono text-xs" rows={3} placeholder={m('mcp.argsPlaceholder')} value={form.args} onChange={(e) => setForm({ ...form, args: e.target.value })} />
                <p className="text-xs text-muted">{m('mcp.stdioEnvHint')}</p>
              </>
            )}
            {(form.type === 'http' || isAdmin) && (
              <div className="space-y-1.5">
                <div className="text-xs text-muted">{form.type === 'http' ? m('mcp.headersLabel') : m('mcp.envLabel')}</div>
                {form.pairs.map((p, i) => (
                  <PairRow key={i} p={p} http={form.type === 'http'} onChange={(np) => setForm({ ...form, pairs: form.pairs.map((x, j) => (j === i ? np : x)) })} onRemove={() => setForm({ ...form, pairs: form.pairs.length > 1 ? form.pairs.filter((_, j) => j !== i) : [{ k: '', v: '' }] })} />
                ))}
                <button type="button" className="text-xs text-accent hover:underline" onClick={() => setForm({ ...form, pairs: [...form.pairs, { k: '', v: '' }] })}>{m('mcp.addRowBtn')}</button>
                <p className="text-xs text-muted">{m('mcp.secretRefHint')}</p>
              </div>
            )}
            {probe.form && probe.form !== 'loading' && <ProbeResult r={probe.form} policy={policy} codex={codex} onSet={setTool} />}
            {error && <div role="alert" className="rounded-lg bg-err/10 px-3 py-2 text-xs text-err">{error}</div>}
          </fieldset>
        </Dialog>
      )}
    </div>
  );
}
