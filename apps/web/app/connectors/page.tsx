'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { PageHeader } from '@/components/shell';
import { SearchIcon } from '@/components/icons';
import { api } from '@/lib/api';

interface CatalogItem { id: string; name: string; url: string; auth: 'oauth' | 'token' | 'none'; description: string; category: string; color: string; tokenHint?: string }
interface Connector { id: string; name: string; url: string; catalogId: string | null; auth: 'oauth' | 'token' | 'none'; secret?: string; status: 'pending' | 'connected' | 'error'; error?: string | null }

const STATUS: Record<Connector['status'], { label: string; dot: string }> = {
  connected: { label: '已连接', dot: 'bg-ok' },
  pending: { label: '等待授权', dot: 'bg-warn' },
  error: { label: '需要处理', dot: 'bg-err' },
};
const AUTH: Record<CatalogItem['auth'], string> = { oauth: '一键授权', token: '需要令牌', none: '免登录' };
const CATEGORY_ORDER = ['文档与知识', '项目管理', '开发', '业务', '设计与自动化'];

/** 应用图标：名字首字母 + 品牌色（不用对方的商标图片） */
function Tile({ name, color, size = 36 }: { name: string; color: string; size?: number }) {
  return (
    <span className="flex shrink-0 items-center justify-center rounded-xl font-semibold text-white" style={{ background: color, width: size, height: size, fontSize: size * 0.42 }}>
      {name === '+' ? '+' : (name.replace(/[^A-Za-z0-9一-龥]/g, '')[0]?.toUpperCase() ?? '?')}
    </span>
  );
}

/** 在新窗口打开授权页；授权完成后那个窗口会通知这里 */
function openAuth(url: string, done: () => void) {
  const w = window.open(url, 'openbot-connector', 'width=560,height=720');
  const onMsg = (e: MessageEvent) => {
    if (e.data?.type === 'connector-done') finish();
  };
  const t = setInterval(() => (!w || w.closed) && finish(), 1000);
  function finish() {
    clearInterval(t);
    window.removeEventListener('message', onMsg);
    done();
  }
  window.addEventListener('message', onMsg);
}

export default function ConnectorsPage() {
  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [list, setList] = useState<Connector[]>([]);
  const [tokens, setTokens] = useState<string[]>([]);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  // 正在填写的：目录里需要令牌的应用，或自定义
  const [form, setForm] = useState<{ catalog?: CatalogItem; name: string; url: string; auth: Connector['auth']; secret: string } | null>(null);
  const load = useCallback(() => api<{ catalog: CatalogItem[]; connectors: Connector[] }>('/api/connectors').then((r) => { setCatalog(r.catalog); setList(r.connectors); }), []);
  useEffect(() => {
    load().catch((e) => setMsg({ ok: false, text: e.message }));
    api<{ name: string; kind: string }[]>('/api/secrets').then((l) => setTokens(l.filter((x) => x.kind === 'token').map((x) => x.name))).catch(() => {});
  }, [load]);

  async function add(body: object, key: string) {
    setBusy(key);
    setMsg(null);
    try {
      const r = await api<{ connector: Connector; authorizeUrl: string | null }>('/api/connectors', { method: 'POST', body });
      if (r.authorizeUrl) {
        setMsg({ ok: true, text: `请在弹出的窗口里登录 ${r.connector.name} 并授权` });
        openAuth(r.authorizeUrl, () => { setMsg(null); load(); });
      } else setMsg({ ok: r.connector.status === 'connected', text: r.connector.status === 'connected' ? `已连接 ${r.connector.name}` : `${r.connector.name}：${r.connector.error ?? '连接失败'}` });
      setForm(null);
      await load();
    } catch (e: any) {
      setMsg({ ok: false, text: e.message });
    } finally {
      setBusy(null);
    }
  }
  const connect = (x: CatalogItem) => (x.auth === 'token' ? setForm({ catalog: x, name: x.name, url: x.url, auth: 'token', secret: '' }) : add({ catalogId: x.id }, x.id));

  const added = useMemo(() => new Map(list.filter((c) => c.catalogId).map((c) => [c.catalogId!, c])), [list]);
  const groups = useMemo(() => {
    const k = q.trim().toLowerCase();
    const shown = catalog.filter((x) => !added.has(x.id) && (!k || `${x.name} ${x.description} ${x.category}`.toLowerCase().includes(k)));
    return CATEGORY_ORDER.map((c) => [c, shown.filter((x) => x.category === c)] as const).filter(([, l]) => l.length);
  }, [catalog, added, q]);
  const colorOf = (c: Connector) => catalog.find((x) => x.id === c.catalogId)?.color ?? '#6b7280';

  const Form = form && (
    <div className="card space-y-3 border-accent/40 p-4">
      <div className="flex items-center gap-3">
        {form.catalog ? <Tile name={form.catalog.name} color={form.catalog.color} /> : <Tile name="+" color="#6b7280" />}
        <div className="font-medium">{form.catalog ? `连接 ${form.catalog.name}` : '自定义 MCP 服务'}</div>
      </div>
      {!form.catalog && (
        <div className="grid gap-2 sm:grid-cols-2">
          <input className="input" placeholder="名字（消息里用 @名字 点名）" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <input className="input font-mono" placeholder="https://…/mcp" value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value.trim() })} />
          <select className="input" value={form.auth} onChange={(e) => setForm({ ...form, auth: e.target.value as Connector['auth'] })}>
            <option value="oauth">OAuth 授权</option>
            <option value="token">令牌（保险箱）</option>
            <option value="none">不需要登录</option>
          </select>
        </div>
      )}
      {form.auth === 'token' && (
        <>
          {form.catalog?.tokenHint && <p className="text-xs text-muted">{form.catalog.tokenHint}</p>}
          {tokens.length ? (
            <select className="input" value={form.secret} onChange={(e) => setForm({ ...form, secret: e.target.value })}>
              <option value="">选择保险箱里的令牌</option>
              {tokens.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          ) : (
            <p className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn">保险箱里还没有令牌：先到 <a className="underline" href="/vault">保险箱</a> 添加一个「API 密钥 / 令牌」。</p>
          )}
        </>
      )}
      <div className="flex gap-2">
        <button
          className="btn-primary"
          disabled={busy === 'form' || (!form.catalog && !form.url) || (form.auth === 'token' && !form.secret)}
          onClick={() => add(form.catalog ? { catalogId: form.catalog.id, secret: form.secret } : { name: form.name || undefined, url: form.url, auth: form.auth, secret: form.secret || undefined }, 'form')}
        >
          {busy === 'form' ? '连接中…' : '连接'}
        </button>
        <button className="btn" onClick={() => setForm(null)}>取消</button>
      </div>
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title="连接器" />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl space-y-6 px-4 py-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-muted">让 Bot 直接读写你的工作应用；消息里输入 <code className="rounded bg-code px-1">@名字</code> 点名使用</p>
            <label className="relative w-full sm:w-56">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" />
              <input className="input pl-9" placeholder="搜索应用" value={q} onChange={(e) => setQ(e.target.value)} />
            </label>
          </div>
          {msg && <div className={`rounded-lg px-3 py-2 text-sm ${msg.ok ? 'bg-accent-soft text-accent' : 'bg-err/10 text-err'}`}>{msg.text}</div>}
          {form && Form}

          {list.length > 0 && (
            <section className="space-y-2">
              <h2 className="text-sm font-medium text-muted">已添加 · {list.length}</h2>
              <div className="card divide-y divide-line">
                {list.map((c) => (
                  <div key={c.id} className="flex items-center gap-3 px-4 py-3">
                    <Tile name={c.name} color={colorOf(c)} />
                    <div className="min-w-0 flex-1">
                      <div className="font-medium">{c.name}</div>
                      <div className={`truncate text-xs ${c.status === 'error' ? 'text-err' : 'text-muted'}`}>{c.error ?? c.url}</div>
                    </div>
                    <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted"><span className={`size-2 rounded-full ${STATUS[c.status].dot}`} />{STATUS[c.status].label}</span>
                    <div className="flex shrink-0 gap-1">
                      {c.status !== 'connected' && c.auth === 'oauth' && (
                        <button className="btn py-1 text-xs" onClick={async () => {
                          const r = await api<{ authorizeUrl: string | null }>(`/api/connectors/${c.id}/reconnect`, { method: 'POST' }).catch((e) => (setMsg({ ok: false, text: e.message }), null));
                          if (r?.authorizeUrl) openAuth(r.authorizeUrl, () => load());
                          else load();
                        }}>重新授权</button>
                      )}
                      <button className="btn py-1 text-xs" onClick={async () => {
                        const r = await api<{ ok: boolean; tools: number; error: string | null }>(`/api/connectors/${c.id}/test`, { method: 'POST' });
                        setMsg({ ok: r.ok, text: r.ok ? `${c.name} 正常，有 ${r.tools} 个工具` : `${c.name}：${r.error}` });
                        load();
                      }}>测试</button>
                      <button className="rounded-full px-2 text-xs text-muted hover:text-err" onClick={async () => { if (confirm(`删除连接器「${c.name}」？`)) { await api(`/api/connectors/${c.id}`, { method: 'DELETE' }); load(); } }}>删除</button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {groups.map(([cat, items]) => (
            <section key={cat} className="space-y-2">
              <h2 className="text-sm font-medium text-muted">{cat}</h2>
              <div className="grid gap-2 sm:grid-cols-2">
                {items.map((x) => (
                  <div key={x.id} className="card flex items-center gap-3 p-3">
                    <Tile name={x.name} color={x.color} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="font-medium">{x.name}</span>
                        <span className="rounded-full bg-hover px-1.5 py-0.5 text-[10px] text-muted">{AUTH[x.auth]}</span>
                      </div>
                      <div className="truncate text-xs text-muted">{x.description}</div>
                    </div>
                    <button className="btn shrink-0 py-1 text-sm" disabled={busy === x.id} onClick={() => connect(x)}>{busy === x.id ? '…' : '连接'}</button>
                  </div>
                ))}
              </div>
            </section>
          ))}
          {!groups.length && q && <p className="text-center text-sm text-muted">没有找到「{q}」，可以用下面的自定义连接</p>}

          <button className="card flex w-full items-center gap-3 border-dashed p-3 text-left transition hover:bg-hover" onClick={() => setForm({ name: '', url: '', auth: 'oauth', secret: '' })}>
            <Tile name="+" color="#9ca3af" />
            <span className="min-w-0 flex-1">
              <span className="block font-medium">自定义 MCP 服务</span>
              <span className="block text-xs text-muted">任何支持远程 MCP 的服务都能接入</span>
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
