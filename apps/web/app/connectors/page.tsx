'use client';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { Dialog } from '@/components/dialog';
import { BrandIcon } from '@/components/brand-icons';
import { PageHeader } from '@/components/shell';
import { PlugIcon, SearchIcon } from '@/components/icons';
import { API_URL, api, type AuthState } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { pagesMessages } from '@/lib/i18n/locales/pages';

interface CatalogItem { id: string; name: string; url: string; auth: 'oauth' | 'token' | 'none'; oauthProvider?: 'google'; description: string; category: string; color: string; tokenHint?: string }
interface Connector { id: string; name: string; url: string; catalogId: string | null; auth: 'oauth' | 'token' | 'none'; secret?: string; status: 'pending' | 'connected' | 'error'; error?: string | null }
interface GoogleOAuthApp { configured: boolean; clientId?: string }

const STATUS_DOT: Record<Connector['status'], string> = {
  connected: 'bg-ok',
  pending: 'bg-warn',
  error: 'bg-err',
};
const CATEGORY_DEFS = [
  { raw: '\u6587\u6863\u4e0e\u77e5\u8bc6', key: 'connectors.cat.docs' as const },
  { raw: '\u9879\u76ee\u7ba1\u7406', key: 'connectors.cat.pm' as const },
  { raw: '\u5f00\u53d1', key: 'connectors.cat.dev' as const },
  { raw: '\u4e1a\u52a1', key: 'connectors.cat.biz' as const },
  { raw: '\u8bbe\u8ba1\u4e0e\u81ea\u52a8\u5316', key: 'connectors.cat.design' as const },
];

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
  const { t: tc } = useI18n();
  const t = useMessages(pagesMessages);
  const confirmDelete = useDeleteConfirmation();
  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [list, setList] = useState<Connector[]>([]);
  const [tokens, setTokens] = useState<string[]>([]);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const formId = useId();
  const googleFormId = useId();
  const [isAdmin, setIsAdmin] = useState(false);
  const [googleApp, setGoogleApp] = useState<GoogleOAuthApp>();
  const [googleForm, setGoogleForm] = useState<{ clientId: string; clientSecret: string } | null>(null);
  // 正在填写的：目录里需要令牌的应用，或自定义
  const [form, setForm] = useState<{ catalog?: CatalogItem; name: string; url: string; auth: Connector['auth']; secret: string } | null>(null);
  const load = useCallback(() => api<{ catalog: CatalogItem[]; connectors: Connector[]; oauthApps?: { google: GoogleOAuthApp } }>('/api/connectors').then((r) => {
    setCatalog(r.catalog);
    setList(r.connectors);
    setGoogleApp(r.oauthApps?.google);
  }), []);
  useEffect(() => {
    load().catch((e) => setMsg({ ok: false, text: e.message }));
    api<AuthState>('/api/auth/state').then((s) => setIsAdmin(s.team?.role === 'owner' || s.team?.role === 'admin')).catch(() => {});
    api<{ name: string; kind: string }[]>('/api/secrets').then((l) => setTokens(l.filter((x) => x.kind === 'token').map((x) => x.name))).catch(() => {});
  }, [load]);

  function openGoogleForm() {
    setFormError(null);
    setGoogleForm({ clientId: googleApp?.clientId ?? '', clientSecret: '' });
  }

  async function saveGoogleApp() {
    if (!googleForm || busy || !googleForm.clientId.trim() || !googleForm.clientSecret.trim()) return;
    setBusy('google');
    setFormError(null);
    try {
      setGoogleApp(await api<GoogleOAuthApp>('/api/connectors/oauth-apps/google', { method: 'PUT', body: googleForm }));
      setGoogleForm(null);
      setMsg({ ok: true, text: t('connectors.googleSaved') });
    } catch (e) {
      setFormError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function add(body: object, key: string) {
    setBusy(key);
    setMsg(null);
    setFormError(null);
    try {
      const r = await api<{ connector: Connector; authorizeUrl: string | null }>('/api/connectors', { method: 'POST', body });
      if (r.authorizeUrl) {
        setMsg({ ok: true, text: t('connectors.oauthPopupMsg', { name: r.connector.name }) });
        openAuth(r.authorizeUrl, () => { setMsg(null); load(); });
      } else setMsg({ ok: r.connector.status === 'connected', text: r.connector.status === 'connected' ? t('connectors.connectedMsg', { name: r.connector.name }) : t('connectors.connectFailMsg', { name: r.connector.name, error: r.connector.error ?? t('connectors.connectFailed') }) });
      if (key === 'form') setForm(null);
      await load().catch((e) => setMsg({ ok: false, text: e.message }));
    } catch (e: any) {
      if (key === 'form') setFormError(e.message);
      else setMsg({ ok: false, text: e.message });
    } finally {
      setBusy(null);
    }
  }
  function openForm(catalog?: CatalogItem) {
    setFormError(null);
    setForm(catalog ? { catalog, name: catalog.name, url: catalog.url, auth: 'token', secret: '' } : { name: '', url: '', auth: 'oauth', secret: '' });
  }
  function connect(x: CatalogItem) {
    if (x.oauthProvider === 'google' && isAdmin && googleApp && !googleApp.configured) return openGoogleForm();
    if (x.auth === 'token') return openForm(x);
    return add({ catalogId: x.id }, x.id);
  }

  const added = useMemo(() => new Map(list.filter((c) => c.catalogId).map((c) => [c.catalogId!, c])), [list]);
  const groups = useMemo(() => {
    const k = q.trim().toLowerCase();
    const catLabelMap = new Map(CATEGORY_DEFS.map((c) => [c.raw, t(c.key)]));
    const shown = catalog.filter((x) => !added.has(x.id) && (!k || `${x.name} ${x.description} ${x.category} ${catLabelMap.get(x.category) ?? ''}`.toLowerCase().includes(k)));
    return CATEGORY_DEFS.map((c) => [t(c.key), shown.filter((x) => x.category === c.raw)] as const).filter(([, l]) => l.length);
  }, [catalog, added, q, t]);
  const colorOf = (c: Connector) => catalog.find((x) => x.id === c.catalogId)?.color ?? '#6b7280';

  const canConnect = form && busy === null && (form.catalog || form.url.trim()) && (form.auth !== 'token' || form.secret);
  const formDialog = form && (
    <Dialog
      title={form.catalog ? t('connectors.connectTitle', { name: form.catalog.name }) : t('connectors.customTitle')}
      description={form.catalog ? undefined : t('connectors.customDesc')}
      icon={form.catalog ? <BrandIcon id={form.catalog.id} name={form.catalog.name} color={form.catalog.color} /> : (
        <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent" aria-hidden="true"><PlugIcon className="size-5" /></span>
      )}
      busy={busy === 'form'}
      onClose={() => setForm(null)}
      footer={<>
        <button type="button" className="btn" disabled={busy === 'form'} onClick={() => setForm(null)}>{tc('cancel')}</button>
        <button type="submit" form={formId} className="btn-primary" disabled={!canConnect}>{busy === 'form' ? t('connectors.connecting') : t('connectors.connect')}</button>
      </>}
    >
      <form id={formId} onSubmit={(event) => {
        event.preventDefault();
        if (!canConnect) return;
        add(form.catalog ? { catalogId: form.catalog.id, secret: form.secret } : { name: form.name.trim() || undefined, url: form.url.trim(), auth: form.auth, secret: form.secret || undefined }, 'form');
      }}>
        <fieldset className="space-y-4" disabled={busy === 'form'}>
          {!form.catalog && (
            <>
              <label className="block">
                <span className="label">{t('connectors.nameOptional')}</span>
                <input className="input" data-dialog-focus placeholder={t('connectors.namePlaceholder')} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
              </label>
              <label className="block">
                <span className="label">{t('connectors.urlLabel')}</span>
                <input className="input font-mono" type="url" required placeholder="https://…/mcp" value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} />
              </label>
              <label className="block">
                <span className="label">{t('connectors.authMethod')}</span>
                <select className="input" value={form.auth} onChange={(e) => setForm({ ...form, auth: e.target.value as Connector['auth'] })}>
                  <option value="oauth">{t('connectors.authOptOauth')}</option>
                  <option value="token">{t('connectors.authOptToken')}</option>
                  <option value="none">{t('connectors.authOptNone')}</option>
                </select>
              </label>
            </>
          )}
          {form.auth === 'token' && (
            <>
              {form.catalog?.tokenHint && <p className="text-xs text-muted">{form.catalog.tokenHint}</p>}
              {tokens.length ? (
                <label className="block">
                  <span className="label">{t('connectors.vaultTokenLabel')}</span>
                  <select className="input" data-dialog-focus={form.catalog ? '' : undefined} value={form.secret} onChange={(e) => setForm({ ...form, secret: e.target.value })}>
                    <option value="">{t('connectors.selectVaultToken')}</option>
                    {tokens.map((tk) => <option key={tk} value={tk}>{tk}</option>)}
                  </select>
                </label>
              ) : (
                <p className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn">{t('connectors.noVaultTokenBefore')}<a className="underline" href="/vault">{t('connectors.noVaultTokenLink')}</a>{t('connectors.noVaultTokenAfter')}</p>
              )}
            </>
          )}
        </fieldset>
        {formError && <p role="alert" className="mt-4 rounded-lg bg-err/10 px-3 py-2 text-sm text-err">{formError}</p>}
      </form>
    </Dialog>
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title={t('connectors.title')} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl space-y-6 px-4 py-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-muted">{t('connectors.subtitleBefore')}<code className="rounded bg-code px-1">{t('connectors.subtitleMention')}</code>{t('connectors.subtitleAfter')}</p>
            <label className="relative w-full sm:w-56">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" />
              <input className="input pl-9" placeholder={t('connectors.searchPlaceholder')} value={q} onChange={(e) => setQ(e.target.value)} />
            </label>
          </div>
          {msg && <div className={`rounded-lg px-3 py-2 text-sm ${msg.ok ? 'bg-accent-soft text-accent' : 'bg-err/10 text-err'}`}>{msg.text}</div>}
          {isAdmin && googleApp && (
            <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line p-4">
              <div>
                <h2 className="text-sm font-semibold">{t('connectors.googleCredentials')}</h2>
                <p className="text-xs text-muted">{t(googleApp.configured ? 'connectors.googleConfigured' : 'connectors.googleUnconfigured')}</p>
              </div>
              <button type="button" className="btn" disabled={busy !== null} onClick={openGoogleForm}>
                {t(googleApp.configured ? 'connectors.googleUpdate' : 'connectors.googleConfigure')}
              </button>
            </section>
          )}

          {list.length > 0 && (
            <section className="space-y-2">
              <h2 className="text-sm font-medium text-muted">{t('connectors.addedHeader', { n: list.length })}</h2>
              <div className="card divide-y divide-line">
                {list.map((c) => (
                  <div key={c.id} className="flex items-center gap-3 px-4 py-3">
                    <BrandIcon id={c.catalogId} name={c.name} color={colorOf(c)} />
                    <div className="min-w-0 flex-1">
                      <div className="font-medium">{c.name}</div>
                      <div className={`truncate text-xs ${c.status === 'error' ? 'text-err' : 'text-muted'}`}>{c.error ?? c.url}</div>
                    </div>
                    <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted"><span className={`size-2 rounded-full ${STATUS_DOT[c.status]}`} />{t(`connectors.status.${c.status}`)}</span>
                    <div className="flex shrink-0 gap-1">
                      {c.status !== 'connected' && c.auth === 'oauth' && (
                        <button className="btn py-1 text-xs" onClick={async () => {
                          const r = await api<{ authorizeUrl: string | null }>(`/api/connectors/${c.id}/reconnect`, { method: 'POST' }).catch((e) => (setMsg({ ok: false, text: e.message }), null));
                          if (r?.authorizeUrl) openAuth(r.authorizeUrl, () => load());
                          else load();
                        }}>{t('connectors.reauth')}</button>
                      )}
                      <button className="btn py-1 text-xs" onClick={async () => {
                        const r = await api<{ ok: boolean; tools: number; error: string | null }>(`/api/connectors/${c.id}/test`, { method: 'POST' });
                        setMsg({ ok: r.ok, text: r.ok ? t('connectors.testOk', { name: c.name, n: r.tools }) : t('connectors.connectFailMsg', { name: c.name, error: r.error ?? '' }) });
                        load();
                      }}>{t('connectors.test')}</button>
                      <button className="rounded-full px-2 text-xs text-muted hover:text-err" onClick={async () => { if (await confirmDelete({ title: t('connectors.deleteTitle', { name: c.name }) })) { await api(`/api/connectors/${c.id}`, { method: 'DELETE' }); load(); } }}>{tc('delete')}</button>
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
                    <BrandIcon id={x.id} name={x.name} color={x.color} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="font-medium">{x.name}</span>
                        <span className="rounded-full bg-hover px-1.5 py-0.5 text-[10px] text-muted">{t(`connectors.auth.${x.auth}`)}</span>
                      </div>
                      <div className="truncate text-xs text-muted">{x.description}</div>
                    </div>
                    <button className="btn shrink-0 py-1 text-sm" disabled={busy === x.id} onClick={() => connect(x)}>{busy === x.id ? '…' : t('connectors.connect')}</button>
                  </div>
                ))}
              </div>
            </section>
          ))}
          {!groups.length && q && <p className="text-center text-sm text-muted">{t('connectors.notFound', { q })}</p>}

          <button className="card flex w-full items-center gap-3 border-dashed p-3 text-left transition hover:bg-hover" aria-haspopup="dialog" onClick={() => openForm()}>
            <BrandIcon name="+" color="#9ca3af" />
            <span className="min-w-0 flex-1">
              <span className="block font-medium">{t('connectors.customTitle')}</span>
              <span className="block text-xs text-muted">{t('connectors.customCardDesc')}</span>
            </span>
          </button>
        </div>
      </div>
      {formDialog}
      {googleForm && (
        <Dialog
          title={t('connectors.googleCredentials')}
          description={t('connectors.googleSetup')}
          busy={busy === 'google'}
          onClose={() => setGoogleForm(null)}
          footer={<>
            <button type="button" className="btn" disabled={busy === 'google'} onClick={() => setGoogleForm(null)}>{tc('cancel')}</button>
            <button type="submit" form={googleFormId} className="btn-primary" disabled={busy !== null || !googleForm.clientId.trim() || !googleForm.clientSecret.trim()}>{tc('save')}</button>
          </>}
        >
          <form id={googleFormId} onSubmit={(event) => { event.preventDefault(); void saveGoogleApp(); }}>
            <fieldset className="space-y-4" disabled={busy === 'google'}>
              <label className="block">
                <span className="label">{t('connectors.googleRedirect')}</span>
                <input className="input" readOnly value={new URL('/api/connectors/callback', new URL(API_URL || window.location.origin, window.location.origin)).href} onFocus={(e) => e.currentTarget.select()} />
              </label>
              <label className="block">
                <span className="label">Client ID</span>
                <input className="input" required data-dialog-focus value={googleForm.clientId} onChange={(e) => setGoogleForm({ ...googleForm, clientId: e.target.value })} />
              </label>
              <label className="block">
                <span className="label">Client Secret</span>
                <input className="input" type="password" autoComplete="off" required value={googleForm.clientSecret} onChange={(e) => setGoogleForm({ ...googleForm, clientSecret: e.target.value })} />
              </label>
              {formError && <p role="alert" className="text-sm text-err">{formError}</p>}
            </fieldset>
          </form>
        </Dialog>
      )}
    </div>
  );
}
