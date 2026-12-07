'use client';
import { useCallback, useEffect, useState } from 'react';
import { api, type BrowserProfile } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { useDeleteConfirmation } from './delete-confirmation';
import { Dialog } from './dialog';
import { PlusIcon } from './icons';

interface ProxyForm {
  server: string;
  username: string;
  password: string;
  bypass: string;
}

interface ProxyTestResult {
  ok: boolean;
  ip?: string;
  location?: string;
  isp?: string;
  latencyMs?: number;
  viaProxy?: boolean;
  error?: string;
}

const EMPTY_PROXY: ProxyForm = { server: '', username: '', password: '', bypass: '' };

/** 团队级云电脑浏览器身份管理（支持多账号隔离与按身份弹窗配置独立代理 IP） */
export function BrowserProfiles({ onChange }: { onChange?: (list: BrowserProfile[]) => void }) {
  const { locale, t: tc } = useI18n();
  const isEn = locale === 'en';
  const confirmDelete = useDeleteConfirmation();
  const [list, setList] = useState<BrowserProfile[]>([]);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [desc, setDesc] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [proxyTarget, setProxyTarget] = useState<BrowserProfile | null>(null);
  const [proxyForm, setProxyForm] = useState<ProxyForm>(EMPTY_PROXY);
  const [proxyHasPass, setProxyHasPass] = useState(false);
  const [proxyTesting, setProxyTesting] = useState(false);
  const [proxyTest, setProxyTest] = useState<ProxyTestResult | null>(null);
  const [proxyErr, setProxyErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await api<BrowserProfile[]>('/api/sandbox/browser-profiles');
      setList(data);
      onChange?.(data);
    } catch {
      /* ignore */
    }
  }, [onChange]);

  useEffect(() => {
    void load();
  }, [load]);

  function buildProxyPayload(f: ProxyForm) {
    const server = f.server.trim();
    if (!server) return null;
    return {
      server,
      ...(f.username.trim() ? { username: f.username.trim() } : { username: '' }),
      ...(f.password ? { password: f.password } : {}),
      ...(f.bypass.trim() ? { bypass: f.bypass.trim() } : { bypass: '' }),
    };
  }

  async function create(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    setErr(null);
    try {
      await api('/api/sandbox/browser-profiles', {
        method: 'POST',
        body: { name: name.trim(), description: desc.trim() || undefined },
      });
      setName('');
      setDesc('');
      setCreating(false);
      await load();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function saveEdit(id: string) {
    if (!editName.trim() || busy) return;
    setBusy(true);
    setErr(null);
    try {
      await api(`/api/sandbox/browser-profiles/${id}`, {
        method: 'PATCH',
        body: { name: editName.trim(), description: editDesc.trim() },
      });
      setEditingId(null);
      await load();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  function openProxyDialog(p: BrowserProfile) {
    setProxyTarget(p);
    setProxyForm({
      server: p.proxy?.server ?? '',
      username: p.proxy?.username ?? '',
      password: '',
      bypass: p.proxy?.bypass ?? '',
    });
    setProxyHasPass(!!p.proxy?.hasPassword);
    setProxyTest(null);
    setProxyErr(null);
  }

  async function saveProxy() {
    if (!proxyTarget || busy) return;
    setBusy(true);
    setProxyErr(null);
    try {
      await api(`/api/sandbox/browser-profiles/${proxyTarget.id}`, {
        method: 'PATCH',
        body: { proxy: buildProxyPayload(proxyForm) },
      });
      setProxyTarget(null);
      await load();
    } catch (e: any) {
      setProxyErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function runProxyTest() {
    if (!proxyTarget || proxyTesting) return;
    setProxyTesting(true);
    setProxyTest(null);
    setProxyErr(null);
    try {
      const res = await api<ProxyTestResult>(`/api/sandbox/browser-profiles/${proxyTarget.id}/test-proxy`, {
        method: 'POST',
        body: { proxy: buildProxyPayload(proxyForm) },
      });
      setProxyTest(res);
    } catch (e: any) {
      setProxyTest({ ok: false, error: e?.message ?? String(e) });
    } finally {
      setProxyTesting(false);
    }
  }

  async function remove(p: BrowserProfile) {
    const ok = await confirmDelete({
      title: isEn ? `Delete browser profile "${p.name}"?` : `删除浏览器身份「${p.name}」？`,
      description: isEn
        ? 'Its saved cookies and login sessions in the cloud browser will be cleared, and bots using it will fall back to Default Shared.'
        : '该身份在云电脑浏览器里保存的登录态将被清空，绑定它的 Bot 会自动回退到「默认共享」。',
    });
    if (!ok) return;
    setErr(null);
    try {
      await api(`/api/sandbox/browser-profiles/${p.id}`, { method: 'DELETE' });
      await load();
    } catch (e: any) {
      setErr(e.message);
    }
  }

  if (!list.length) return null;

  return (
    <section className="card space-y-4 p-4 sm:p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="font-semibold">{isEn ? 'Browser Profiles' : '浏览器身份'}</h2>
          <p className="mt-0.5 text-xs text-muted">
            {isEn
              ? 'Isolate cookies and logins by account, with optional dedicated HTTP / SOCKS5 proxy per profile.'
              : '按账号隔离登录态，可为每个身份绑定独立 HTTP / SOCKS5 代理 IP。'}
          </p>
        </div>
        <button type="button" className="btn h-8 shrink-0 px-3 text-xs" onClick={() => { setCreating(true); setErr(null); }}>
          <PlusIcon className="size-3.5" />
          {isEn ? 'New profile' : '新建身份'}
        </button>
      </div>

      {err && !creating && <div className="rounded-lg bg-err/10 px-3 py-2 text-xs text-err">{err}</div>}

      <div className="divide-y divide-line overflow-hidden rounded-xl border border-line">
        {list.map((p) => (
          <div key={p.id} className="flex items-start justify-between gap-3 px-3.5 py-2.5">
            {editingId === p.id ? (
              <div className="flex flex-1 flex-wrap items-center gap-2">
                <input className="input h-8 min-w-36 flex-1 text-xs" value={editName} onChange={(e) => setEditName(e.target.value)} maxLength={40} />
                <input className="input h-8 min-w-40 flex-1 text-xs" value={editDesc} onChange={(e) => setEditDesc(e.target.value)} placeholder={isEn ? 'Note' : '备注'} maxLength={120} />
                <button className="btn-primary h-8 px-2.5 text-xs" disabled={!editName.trim() || busy} onClick={() => void saveEdit(p.id)}>{tc('save')}</button>
                <button className="btn h-8 px-2.5 text-xs" onClick={() => setEditingId(null)}>{tc('cancel')}</button>
              </div>
            ) : (
              <>
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-sm font-medium">{p.isDefault ? (isEn ? 'Default Shared' : p.name) : p.name}</span>
                    {p.isDefault && <span className="rounded-full bg-hover px-2 py-0.5 text-[10px] text-muted">{isEn ? 'Default' : '默认'}</span>}
                    {p.proxy?.server && (
                      <span className="rounded-full bg-accent-soft px-2 py-0.5 font-mono text-[10px] text-accent">
                        {isEn ? 'Proxy' : '代理'} {p.proxy.server}
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted">
                    {p.description && <span>{p.description}</span>}
                    <span>
                      {p.usedBy.length > 0
                        ? (isEn ? `Assigned to: ${p.usedBy.map((b) => b.name).join(', ')}` : `已分配给：${p.usedBy.map((b) => b.name).join('、')}`)
                        : (isEn ? 'No bots assigned yet' : '暂未分配给 Bot')}
                    </span>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-3 pt-0.5 text-xs">
                  <button
                    type="button"
                    className="text-muted transition hover:text-accent"
                    onClick={() => openProxyDialog(p)}
                  >
                    {p.proxy?.server ? (isEn ? 'Proxy' : '代理设置') : (isEn ? 'Set proxy' : '配置代理')}
                  </button>
                  {!p.isDefault && (
                    <>
                      <button
                        type="button"
                        className="text-muted transition hover:text-fg"
                        onClick={() => { setEditingId(p.id); setEditName(p.name); setEditDesc(p.description ?? ''); }}
                      >
                        {tc('edit')}
                      </button>
                      <button type="button" className="text-muted transition hover:text-err" onClick={() => void remove(p)}>
                        {tc('delete')}
                      </button>
                    </>
                  )}
                </div>
              </>
            )}
          </div>
        ))}
      </div>

      {creating && (
        <Dialog
          title={isEn ? 'New Browser Profile' : '新建浏览器身份'}
          description={
            isEn
              ? 'Each profile keeps its own cookies and login sessions. You can bind a dedicated proxy after creating it.'
              : '每个身份拥有独立的 Cookie 与登录态，创建后可在列表中为其绑定独立代理 IP。'
          }
          className="max-w-md"
          busy={busy}
          dismissOnBackdrop
          onClose={() => { setCreating(false); setName(''); setDesc(''); setErr(null); }}
          footer={
            <>
              <button
                type="button"
                className="btn h-8 px-3 text-xs"
                disabled={busy}
                onClick={() => { setCreating(false); setName(''); setDesc(''); setErr(null); }}
              >
                {tc('cancel')}
              </button>
              <button
                type="submit"
                form="new-browser-profile-form"
                className="btn-primary h-8 px-3 text-xs"
                disabled={!name.trim() || busy}
              >
                {busy ? tc('saving') : tc('save')}
              </button>
            </>
          }
        >
          <form id="new-browser-profile-form" onSubmit={create} className="space-y-3">
            {err && <div className="rounded-lg bg-err/10 px-3 py-2 text-xs text-err">{err}</div>}
            <label className="block">
              <span className="label">{isEn ? 'Profile name' : '身份名称'}</span>
              <input
                data-dialog-focus
                className="input w-full text-sm"
                placeholder={isEn ? 'e.g. Store A, XHS Main' : '如：抖店-1号店、小红书主号'}
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={40}
              />
            </label>
            <label className="block">
              <span className="label">{isEn ? 'Note (optional)' : '备注（可选）'}</span>
              <input
                className="input w-full text-sm"
                placeholder={isEn ? 'Usage or account note' : '用途或账号说明'}
                value={desc}
                onChange={(e) => setDesc(e.target.value)}
                maxLength={120}
              />
            </label>
          </form>
        </Dialog>
      )}

      {proxyTarget && (
        <Dialog
          title={
            isEn
              ? `Proxy Settings · ${proxyTarget.isDefault ? 'Default Shared' : proxyTarget.name}`
              : `配置代理 · ${proxyTarget.name}`
          }
          description={
            isEn
              ? 'Bind a dedicated HTTP / HTTPS / SOCKS5 proxy to this browser profile. Leave the server URL empty for direct connection. Saving restarts this profile browser while keeping all cookies.'
              : '为该浏览器身份绑定独立的 HTTP / HTTPS / SOCKS5 代理。代理地址留空表示直连；保存后会自动重启该身份浏览器，磁盘上的登录态完整保留。'
          }
          busy={busy}
          dismissOnBackdrop
          onClose={() => setProxyTarget(null)}
          footer={
            <div className="flex w-full flex-wrap items-center justify-between gap-2">
              <div>
                {proxyForm.server.trim() && (
                  <button
                    type="button"
                    className="btn h-8 px-2.5 text-xs text-err hover:bg-err/10"
                    disabled={busy || proxyTesting}
                    onClick={() => { setProxyForm(EMPTY_PROXY); setProxyHasPass(false); setProxyTest(null); }}
                  >
                    {isEn ? 'Clear proxy' : '清空代理'}
                  </button>
                )}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="btn h-8 px-3 text-xs"
                  disabled={busy || proxyTesting}
                  onClick={() => void runProxyTest()}
                >
                  {proxyTesting ? (isEn ? 'Testing…' : '检测中…') : (isEn ? 'Test Exit IP' : '检测出口 IP')}
                </button>
                <button type="button" className="btn h-8 px-3 text-xs" disabled={busy} onClick={() => setProxyTarget(null)}>
                  {tc('cancel')}
                </button>
                <button type="button" className="btn-primary h-8 px-3.5 text-xs" disabled={busy} onClick={() => void saveProxy()}>
                  {busy ? tc('saving') : tc('save')}
                </button>
              </div>
            </div>
          }
        >
          <div className="space-y-3">
            <div className="space-y-1">
              <label className="label">{isEn ? 'Proxy URL' : '代理地址'}</label>
              <input
                data-dialog-focus
                className="input font-mono text-xs"
                placeholder={isEn ? 'http://1.2.3.4:8080 or socks5://user:pass@host:1080' : '如 http://1.2.3.4:8080 或 socks5://user:pass@host:1080'}
                value={proxyForm.server}
                onChange={(e) => setProxyForm({ ...proxyForm, server: e.target.value })}
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label className="label">{isEn ? 'Username (optional)' : '用户名（可选）'}</label>
                <input
                  className="input font-mono text-xs"
                  placeholder={isEn ? 'Proxy username' : '代理用户名'}
                  value={proxyForm.username}
                  onChange={(e) => setProxyForm({ ...proxyForm, username: e.target.value })}
                />
              </div>
              <div className="space-y-1">
                <label className="label">{isEn ? 'Password (optional)' : '密码（可选）'}</label>
                <input
                  className="input font-mono text-xs"
                  type="password"
                  autoComplete="off"
                  placeholder={
                    proxyHasPass
                      ? (isEn ? 'Saved, leave blank to keep' : '已保存，留空表示不修改')
                      : (isEn ? 'Proxy password' : '代理密码')
                  }
                  value={proxyForm.password}
                  onChange={(e) => setProxyForm({ ...proxyForm, password: e.target.value })}
                />
              </div>
            </div>

            <div className="space-y-1">
              <label className="label">{isEn ? 'Bypass Domains (optional)' : '直连域名例外（可选）'}</label>
              <input
                className="input font-mono text-xs"
                placeholder="localhost,127.0.0.1,.local"
                value={proxyForm.bypass}
                onChange={(e) => setProxyForm({ ...proxyForm, bypass: e.target.value })}
              />
            </div>

            {proxyErr && <div className="rounded-lg bg-err/10 px-3 py-2 text-xs text-err">{proxyErr}</div>}

            {proxyTest && (
              <div className={`rounded-lg px-3 py-2 text-xs ${proxyTest.ok ? 'bg-ok/10 text-ok' : 'bg-err/10 text-err'}`}>
                {proxyTest.ok ? (
                  <span>
                    {isEn ? 'Exit IP: ' : '当前出口 IP：'}
                    <span className="font-mono font-medium">{proxyTest.ip}</span>
                    {proxyTest.location ? ` · ${proxyTest.location}` : ''}
                    {proxyTest.isp ? ` · ${proxyTest.isp}` : ''}
                    {proxyTest.latencyMs ? ` (${proxyTest.latencyMs}ms)` : ''}
                    {proxyTest.viaProxy === false ? (isEn ? ' · Direct' : ' · 直连') : ''}
                  </span>
                ) : (
                  <span>{proxyTest.error}</span>
                )}
              </div>
            )}
          </div>
        </Dialog>
      )}
    </section>
  );
}
