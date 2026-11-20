'use client';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { api, type AuthState, type Bot, type McpServer, type McpToolInfo, type ToolPolicy } from '@/lib/api';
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

const POLICY_OPTS: { value: ToolPolicy | 'default'; label: string }[] = [
  { value: 'default', label: '默认' }, { value: 'allow', label: '自动' }, { value: 'ask', label: '询问' }, { value: 'block', label: '禁用' },
];

/** 一个工具一行：名字 + 四选一（默认 = 跟随 Bot 的审批方式） */
function ToolRows({ tools, policy, codex, onSet }: { tools: McpToolInfo[]; policy: Policy; codex: boolean; onSet: (key: string, v: ToolPolicy | null) => void }) {
  return (
    <div className="max-h-64 divide-y divide-line/60 overflow-y-auto">
      {tools.map((t) => {
        const cur = policy[t.key] ?? 'default';
        return (
          <div key={t.key || t.name} className="py-1.5 first:pt-0 last:pb-0">
            <div className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate font-mono text-xs text-fg">{t.name}</span>
              <div className="flex shrink-0 rounded-full bg-hover p-0.5 text-[11px]" role="group" aria-label={`${t.name} 的权限`}>
                {POLICY_OPTS.map((o) => {
                  const off = codex && o.value === 'ask';
                  return (
                    <button key={o.value} type="button" disabled={off || !t.key} aria-pressed={cur === o.value}
                      title={off ? 'Codex 后台运行模式不支持交互式询问' : undefined}
                      className={`rounded-full px-2 py-0.5 transition ${cur === o.value ? (o.value === 'block' ? 'bg-err/10 text-err shadow-soft' : 'bg-panel font-medium shadow-soft') : 'text-muted hover:text-fg'} ${off ? 'cursor-not-allowed opacity-40' : ''}`}
                      onClick={() => onSet(t.key, o.value === 'default' ? null : o.value)}>{o.label}</button>
                  );
                })}
              </div>
            </div>
            {t.description && <div className="mt-0.5 line-clamp-2 text-[11px] text-muted">{t.description}</div>}
          </div>
        );
      })}
    </div>
  );
}

/** 测试结果：工具清单或连不上的原因 */
function ProbeResult({ r, policy, codex, onSet }: { r: Probe; policy: Policy; codex: boolean; onSet: (key: string, v: ToolPolicy | null) => void }) {
  if (!r.ok) return <div className="rounded-lg bg-err/10 px-3 py-2 text-xs text-err">连接失败：{r.error}</div>;
  return (
    <div className="rounded-lg bg-accent-soft px-3 py-2 text-xs">
      <div className="mb-1 font-medium text-accent">连接正常 · {r.tools.length} 个工具 · {r.ms} ms</div>
      <p className="mb-1.5 text-muted">默认跟随 Bot 的操作审批设置，也可按工具单独调整。</p>
      <ToolRows tools={r.tools} policy={policy} codex={codex} onSet={onSet} />
    </div>
  );
}

/** 「3 个工具单独设置，1 个已禁用」 */
function policySummary(policy: Policy, match: (key: string) => boolean): string | null {
  const keys = Object.keys(policy).filter(match);
  if (!keys.length) return null;
  const blocked = keys.filter((k) => policy[k] === 'block').length;
  return `${keys.length} 个工具单独设置${blocked ? `，${blocked} 个已禁用` : ''}`;
}

/** 团队连接器：开关 + 每个连接器的工具清单 */
function ConnectorsSection({ bot, patch, policy, codex, setTool, onCount }: { bot: Bot; patch: (b: Partial<Bot>) => Promise<boolean>; policy: Policy; codex: boolean; setTool: (k: string, v: ToolPolicy | null) => void; onCount: (n: number) => void }) {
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
    await patch({ agentConfig: { ...bot.agentConfig, connectors: all ? null : next } }).then((ok) => { if (!ok) setErr('保存失败'); }).catch((e) => setErr(e.message));
  }
  async function loadTools(c: Connector) {
    if (open === c.id) return setOpen(null);
    setOpen(c.id);
    setTools((t) => ({ ...t, [c.id]: 'loading' }));
    try {
      const r = await api<Probe>(`/api/connectors/${c.id}/tools`);
      setTools((t) => ({ ...t, [c.id]: { ...r, tools: r.tools ?? [] } }));
    } catch (e: any) {
      setTools((t) => ({ ...t, [c.id]: { ok: false, tools: [], error: e.message, ms: 0 } }));
    }
  }

  return (
    <Section title="团队连接器" desc="团队已授权的应用，决定这个 Bot 能用哪些">
      {list === null ? <p className="text-xs text-muted">加载中…</p> : list.length === 0 ? (
        <p className="text-xs text-muted">团队还没有连接器。到 <Link className="underline" href="/connectors">连接器</Link> 页面接入 Notion、Linear、GitHub 等应用。</p>
      ) : (
        <div className="space-y-2">
          {list.map((c) => {
            const on = sel == null || sel.includes(c.id);
            const t = tools[c.id];
            const loaded = t && t !== 'loading' && t.ok ? new Set(t.tools.map((x) => x.key)) : null;
            const sum = policySummary(policy, (k) => (loaded ? loaded.has(k) : k.startsWith(toolPrefix(c.name))));
            return (
              <div key={c.id} className="space-y-2 rounded-xl border border-line p-3">
                <div className="flex flex-wrap items-center gap-2.5">
                  <BrandIcon id={c.catalogId} name={c.name} size={28} />
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium">{c.name}</div>
                    {sum && <div className="text-xs text-muted">{sum}</div>}
                  </div>
                  <button className="btn py-1 text-xs" disabled={t === 'loading'} onClick={() => loadTools(c)}>{t === 'loading' ? '读取中…' : open === c.id ? '收起' : '工具'}</button>
                  <Switch checked={on} onChange={(v) => toggle(c, v)} label={`让这个 Bot 使用 ${c.name}`} />
                </div>
                {open === c.id && t && t !== 'loading' && <ProbeResult r={t} policy={policy} codex={codex} onSet={setTool} />}
              </div>
            );
          })}
        </div>
      )}
      {err && <div className="text-xs text-err">{err}</div>}
      <Link className="text-xs text-accent hover:underline" href="/connectors">管理连接器</Link>
    </Section>
  );
}

/** 请求头 / 环境变量的一行：值可以从保险箱取，或把明文存进保险箱 */
function PairRow({ p, http, onChange, onRemove }: { p: Pair; http: boolean; onChange: (p: Pair) => void; onRemove: () => void }) {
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
    if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(name)) return setErr('名字用大写字母、数字和下划线，比如 NOTION_TOKEN');
    // Authorization: Bearer xxx 只存 xxx，前缀留在值里
    const m = p.k.trim().toLowerCase() === 'authorization' ? p.v.match(/^(Bearer\s+)(.+)$/i) : null;
    try {
      await api('/api/secrets', { method: 'POST', body: { name, kind: 'token', value: (m ? m[2] : p.v).trim() } });
      onChange({ ...p, v: `${m ? m[1] : ''}{{secret:${name}}}` });
      setSecrets(null);
      setMode(null);
    } catch (e: any) {
      setErr(/409|exist|重复|已/.test(e.message) ? '这个名字已经有了，换一个' : e.message);
    }
  }

  return (
    <div className="space-y-1">
      <div className="flex gap-1.5">
        <input className="input w-2/5 font-mono text-xs" placeholder={http ? 'Authorization' : 'API_KEY'} value={p.k} onChange={(e) => onChange({ ...p, k: e.target.value })} />
        <input className="input min-w-0 flex-1 font-mono text-xs" placeholder="值" value={p.v} onChange={(e) => onChange({ ...p, v: e.target.value })} />
        <button type="button" className="btn shrink-0 px-2 py-0 text-xs" onClick={openPick}>保险箱</button>
        <button type="button" className="icon-btn size-8 shrink-0" onClick={onRemove} aria-label="删除这一行">✕</button>
      </div>
      {canSave && mode === null && <button type="button" className="text-xs text-accent hover:underline" onClick={openSave}>存到保险箱</button>}
      {mode === 'pick' && (
        <div className="rounded-lg bg-hover px-3 py-2 text-xs">
          {secrets === null ? <span className="text-muted">加载中…</span> : secrets.length === 0 ? (
            <span className="text-muted">保险箱里还没有密钥。<Link className="underline" href="/vault">去添加</Link>{canSave ? '，或把这一行的值直接存进去' : ''}</span>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {secrets.map((x) => <button key={x.id} type="button" className="rounded-full border border-line px-2.5 py-0.5 font-mono hover:bg-panel" onClick={() => insert(x.name)}>{x.name}</button>)}
            </div>
          )}
        </div>
      )}
      {mode === 'save' && (
        <div className="space-y-1 rounded-lg bg-hover px-3 py-2 text-xs">
          <div className="text-muted">给这个密钥起个名字，存好后这一行会换成引用：</div>
          <div className="flex gap-1.5">
            <input className="input flex-1 font-mono text-xs" value={name} onChange={(e) => setName(e.target.value.toUpperCase())} />
            <button type="button" className="btn-primary py-1 text-xs" onClick={save}>存入</button>
            <button type="button" className="btn py-1 text-xs" onClick={() => setMode(null)}>取消</button>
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
    if (list.some((x, i) => x.name === s.name && i !== form.index)) return setError('服务名称已存在');
    const next = form.index === null ? [...list, s] : list.map((x, i) => (i === form.index ? s : x));
    setSaving(true);
    try {
      if (await saveList(next)) closeForm();
    } finally {
      setSaving(false);
    }
  }

  const engineNote = bot.engine === 'codex' && bot.approvalMode !== 'auto'
    ? 'Codex 后台运行模式不支持交互式确认，需确认的外部工具调用将失败。如需直接调用，请将操作审批设为「自动执行」。'
    : null;

  return (
    <div className="space-y-3">
      <WebSearchSetting bot={bot} patch={patch} />
      <ConnectorsSection bot={bot} patch={patch} policy={policy} codex={codex} setTool={setTool} onCount={onConnectorCount ?? (() => {})} />
      <section className="card p-4 sm:p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="font-semibold">自定义 MCP 服务</h2>
            <p className="mt-0.5 text-xs text-muted">
              接入自定义 MCP 服务扩展工具；Notion、Linear 等常用应用建议前往 <Link className="underline" href="/connectors">连接器</Link> 一键授权。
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
                <PlusIcon className="size-3.5" /> 添加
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
                  try { parsed = JSON.parse(json); } catch (e: any) { return setError(`JSON 格式错误：${e.message}`); }
                  if (await saveList(parsed)) setJson(null);
                }}>保存</button>
                <button className="btn h-8 px-3 text-xs" onClick={() => { setJson(null); setError(null); }}>取消</button>
              </div>
            </div>
          ) : list.length === 0 ? (
            <div className="rounded-xl bg-hover/40 px-3 py-4 text-center text-xs text-muted">暂无自定义 MCP 服务</div>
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
                          <span className="rounded-full bg-hover px-1.5 text-[10px] text-muted">{s.type === 'http' ? '远程 HTTP' : '本地命令'}</span>
                          {s.disabled && <span className="rounded-full bg-warn-soft px-1.5 text-[10px] text-warn">已停用</span>}
                        </div>
                        <div className="truncate font-mono text-xs text-muted">{s.type === 'http' ? s.url : [s.command, ...(s.args ?? [])].join(' ')}</div>
                        {(() => { const sum = policySummary(policy, (k) => k.startsWith(toolPrefix(s.name))); return sum ? <div className="text-[11px] text-muted">{sum}</div> : null; })()}
                      </div>
                      {s.disabled && s.type === 'stdio' && (
                        isAdmin
                          ? <button className="btn h-7 px-2 text-xs" onClick={() => { if (confirm(`启用后将在本机执行：\n\n${[s.command, ...(s.args ?? [])].join(' ')}\n\n确认该命令可信？`)) saveList(list.map((x, j) => (j === i ? { ...x, disabled: false } : x))); }}>确认并启用</button>
                          : <span className="text-xs text-muted">需管理员启用</span>
                      )}
                      {(s.type === 'http' || isAdmin) && (
                        <button className="btn h-7 px-2 text-xs" disabled={r === 'loading'} onClick={() => test(key, s)}>{r === 'loading' ? '测试中…' : '测试'}</button>
                      )}
                      {(s.type === 'http' || isAdmin) && (
                        <button className="btn h-7 px-2 text-xs" aria-haspopup="dialog" onClick={() => { setError(null); setForm({ index: i, name: s.name, type: s.type, url: s.url ?? '', command: s.command ?? '', args: (s.args ?? []).join('\n'), pairs: toPairs(s.type === 'http' ? s.headers : s.env), disabled: !!s.disabled }); }}>编辑</button>
                      )}
                      <button className="px-1.5 text-xs text-muted hover:text-err" onClick={async () => { if (await confirmDelete({ title: `删除 MCP 服务「${s.name}」？` })) saveList(list.filter((_, j) => j !== i)); }}>删除</button>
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
          title={form.index === null ? '添加 MCP 服务' : '编辑 MCP 服务'}
          onClose={closeForm}
          busy={saving}
          footer={<>
            <button type="button" className="btn" disabled={saving} onClick={closeForm}>取消</button>
            <button type="button" className="btn" disabled={saving || probe.form === 'loading' || (form.type === 'http' ? !form.url.trim() : !isAdmin || !form.command.trim())} onClick={() => test('form', toServer({ ...form, name: form.name || 'test' }))}>
              {probe.form === 'loading' ? '连接中…' : '测试连接'}
            </button>
            <button type="button" className="btn-primary" disabled={saving || !form.name.trim() || (form.type === 'http' ? !form.url.trim() : !isAdmin || !form.command.trim())} onClick={saveForm}>{saving ? '保存中…' : '保存'}</button>
          </>}
        >
          <fieldset className="space-y-3" disabled={saving}>
            <label className="block">
              <span className="label">服务名称</span>
              <input className="input" data-dialog-focus placeholder="例如：团队知识库" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </label>
            <div className="flex w-fit rounded-full bg-hover p-0.5 text-sm" role="group" aria-label="连接类型">
              {(['http', 'stdio'] as const).map((t) => (
                <button key={t} type="button" aria-pressed={form.type === t} className={`rounded-full px-3 py-1 ${form.type === t ? 'bg-panel shadow-soft' : 'text-muted'}`} onClick={() => setForm({ ...form, type: t, pairs: [{ k: '', v: '' }] })}>
                  {t === 'http' ? '远程 HTTP' : '本地命令'}
                </button>
              ))}
            </div>
            {form.type === 'http' ? (
              <label className="block">
                <span className="label">服务地址</span>
                <input className="input font-mono" placeholder="https://…/mcp" value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} />
              </label>
            ) : !isAdmin ? (
              <div className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn">本地命令将在本机执行，仅团队管理员可添加。请联系管理员，或改用远程 HTTP。</div>
            ) : (
              <>
                <input className="input font-mono" placeholder="命令，例如 npx 或 uvx" value={form.command} onChange={(e) => setForm({ ...form, command: e.target.value })} />
                <textarea className="input font-mono text-xs" rows={3} placeholder={'参数，每行一个\n-y\n@modelcontextprotocol/server-fetch'} value={form.args} onChange={(e) => setForm({ ...form, args: e.target.value })} />
                <p className="text-xs text-muted">仅传入 PATH、HOME 等基础变量与下方配置，不包含服务端密钥。</p>
              </>
            )}
            {(form.type === 'http' || isAdmin) && (
              <div className="space-y-1.5">
                <div className="text-xs text-muted">{form.type === 'http' ? '请求头（例如 Authorization: Bearer …）' : '环境变量'}</div>
                {form.pairs.map((p, i) => (
                  <PairRow key={i} p={p} http={form.type === 'http'} onChange={(np) => setForm({ ...form, pairs: form.pairs.map((x, j) => (j === i ? np : x)) })} onRemove={() => setForm({ ...form, pairs: form.pairs.length > 1 ? form.pairs.filter((_, j) => j !== i) : [{ k: '', v: '' }] })} />
                ))}
                <button type="button" className="text-xs text-accent hover:underline" onClick={() => setForm({ ...form, pairs: [...form.pairs, { k: '', v: '' }] })}>＋ 添加一行</button>
                <p className="text-xs text-muted">值填写 {'{{secret:名称}}'} 可在运行时从凭据读取，避免明文存储。</p>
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
