'use client';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { KeyIcon, XIcon } from '@/components/icons';
import { PageHeader } from '@/components/shell';
import { api, relTime } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { pagesMessages } from '@/lib/i18n/locales/pages';

type Kind = 'login' | 'token' | 'note';
interface Secret {
  id: string;
  name: string;
  kind: Kind;
  description: string;
  domain: string | null;
  username: string | null;
  hasPassword: boolean;
  hasValue: boolean;
  passwordIsOpRef?: boolean;
  valueIsOpRef?: boolean;
  passwordRef?: string | null;
  valueRef?: string | null;
  updatedAt: string;
  useCount30d?: number;
  lastUsedAt?: string | null;
  usedBy?: string[];
}
interface Draft { id?: string; name: string; kind: Kind; description: string; domain: string; username: string; existingUsername?: string | null; password: string; value: string }

const KIND_PLACEHOLDER: Record<Kind, string> = {
  login: 'XHS_LOGIN',
  token: 'GITHUB_TOKEN',
  note: 'SHIPPING_ADDRESS',
};
const KINDS: Kind[] = ['login', 'token', 'note'];
const empty: Draft = { name: '', kind: 'login', description: '', domain: '', username: '', password: '', value: '' };

export default function VaultPage() {
  const { locale, t: tc } = useI18n();
  const t = useMessages(pagesMessages);
  const confirmDelete = useDeleteConfirmation();
  const [list, setList] = useState<Secret[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [query, setQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<Kind | 'all'>('all');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [opTesting, setOpTesting] = useState(false);
  const [opTestMsg, setOpTestMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const load = () => api<Secret[]>('/api/secrets').then(setList).catch((e) => setError(e.message));
  useEffect(() => { load(); }, []);

  useEffect(() => {
    if (!draft) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setDraft(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [draft]);

  const openDraft = (d: Draft) => { setFormError(null); setOpTestMsg(null); setDraft(d); };

  async function testOpReference(ref: string) {
    const clean = ref.trim();
    if (!clean) return;
    setOpTesting(true);
    setOpTestMsg(null);
    try {
      const res = await api<{ ok: boolean; masked?: string; error?: string }>('/api/secrets/test-op', { method: 'POST', body: { ref: clean } });
      setOpTestMsg({ ok: true, text: t('vault.opTestOk', { masked: res.masked ?? '***' }) });
    } catch (err: any) {
      setOpTestMsg({ ok: false, text: err?.message || t('vault.opTestFail') });
    } finally {
      setOpTesting(false);
    }
  }

  const q = query.trim().toLowerCase();
  const visible = list.filter((s) => {
    if (kindFilter !== 'all' && s.kind !== kindFilter) return false;
    if (!q) return true;
    return (
      s.name.toLowerCase().includes(q) ||
      s.description.toLowerCase().includes(q) ||
      (s.domain ?? '').toLowerCase().includes(q) ||
      (s.usedBy ?? []).some((u) => u.toLowerCase().includes(q))
    );
  });

  function copyRef(s: Secret) {
    navigator.clipboard?.writeText(`{{secret:${s.name}}}`).catch(() => {});
    setCopiedId(s.id);
    window.setTimeout(() => setCopiedId((cur) => (cur === s.id ? null : cur)), 1500);
  }

  async function save(e?: React.FormEvent) {
    e?.preventDefault();
    if (!draft || saving) return;
    setFormError(null);
    setSaving(true);
    const body: Record<string, unknown> = { name: draft.name, kind: draft.kind, description: draft.description, domain: draft.domain || null };
    if (draft.kind === 'login') {
      if (draft.username || !draft.id) body.username = draft.username;
      if (draft.password) body.password = draft.password;
    } else if (draft.value) body.value = draft.value;
    try {
      await api(draft.id ? `/api/secrets/${draft.id}` : '/api/secrets', { method: draft.id ? 'PATCH' : 'POST', body });
      setDraft(null);
      load();
    } catch (err: any) {
      setFormError(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function remove(s: Secret) {
    if (!await confirmDelete({ title: t('vault.deleteTitle', { name: s.name }), description: t('vault.deleteDesc') })) return;
    await api(`/api/secrets/${s.id}`, { method: 'DELETE' });
    load();
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title={t('vault.title')} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-2xl space-y-5 px-4 py-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted">{t('vault.subtitle')}</p>
            <button className="btn-primary h-8 px-3 text-xs" onClick={() => openDraft({ ...empty })}>{t('vault.addBtn')}</button>
          </div>

          {error && <div className="rounded-xl bg-err/10 px-3 py-2 text-sm text-err">{error}</div>}

          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-xs font-medium text-muted">{t('vault.savedHeader')}{list.length > 0 ? ` · ${list.length}` : ''}</h2>
              {list.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    className="input h-8 w-44 py-1 text-xs sm:w-52"
                    placeholder={t('vault.searchPlaceholder')}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                  <div className="flex gap-0.5 rounded-full bg-hover p-0.5 text-xs">
                    {(['all', 'login', 'token', 'note'] as const).map((k) => (
                      <button
                        key={k}
                        type="button"
                        onClick={() => setKindFilter(k)}
                        className={`rounded-full px-2.5 py-1 transition ${kindFilter === k ? 'bg-panel font-medium text-fg shadow-soft' : 'text-muted hover:text-fg'}`}
                      >
                        {k === 'all' ? tc('all') : t(`vault.kind.${k}.label`)}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {list.length === 0 && (
              <div className="card space-y-3 p-8 text-center">
                <div className="text-sm text-muted">{t('vault.emptyTitle')}</div>
                <p className="mx-auto max-w-sm text-xs text-muted/80">{t('vault.emptyDesc')}</p>
                <button className="btn-primary h-8 px-4 text-xs" onClick={() => openDraft({ ...empty })}>{t('vault.addFirstBtn')}</button>
              </div>
            )}
            {list.length > 0 && visible.length === 0 && (
              <div className="card p-6 text-center text-sm text-muted">{t('vault.noMatches')}</div>
            )}
            {visible.length > 0 && (
              <div className="card divide-y divide-line">
                {visible.map((s) => (
                  <div key={s.id} className="flex items-start gap-3 px-4 py-3.5 transition hover:bg-hover/40">
                    <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent"><KeyIcon className="size-4" /></span>
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-sm font-medium">{s.name}</span>
                        <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] text-muted">{t(`vault.kind.${s.kind}.label`)}</span>
                        {(s.passwordIsOpRef || s.valueIsOpRef) && (
                          <span className="rounded-full bg-ok/15 px-2 py-0.5 text-[11px] font-medium text-ok" title={s.passwordRef ?? s.valueRef ?? t('vault.opRefTitle')}>
                            1Password
                          </span>
                        )}
                        {s.domain && <span className="rounded-full bg-accent-soft/70 px-2 py-0.5 text-[11px] text-accent" title={t('vault.domainTitle')}>{s.domain}</span>}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted">
                        <span>
                          {s.kind === 'login'
                            ? t('vault.accountPrefix', { user: s.username ?? t('vault.accountEmpty') })
                            : s.valueIsOpRef
                              ? t('vault.refPrefix', { ref: s.valueRef ?? '' })
                              : t('vault.encrypted')}
                        </span>
                        {s.description && <span className="truncate">· {s.description}</span>}
                        <span className="text-muted/75">
                          · {s.lastUsedAt ? t('vault.usedAgo', { rel: relTime(s.lastUsedAt, locale), n: s.useCount30d ?? 0 }) : t('vault.unused30d')}
                        </span>
                        {(s.usedBy?.length ?? 0) > 0 && (
                          <span className="truncate text-muted/75">{t('vault.usedBy', { bots: s.usedBy!.join(tc('activity.listSep')) })}</span>
                        )}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-3 pt-0.5 text-xs">
                      <button
                        className={`transition ${copiedId === s.id ? 'text-ok' : 'text-muted hover:text-fg'}`}
                        title={t('vault.copyRefTitle', { ref: `{{secret:${s.name}}}` })}
                        onClick={() => copyRef(s)}
                      >
                        {copiedId === s.id ? tc('copied') : t('vault.copyRef')}
                      </button>
                      <button
                        className="text-muted transition hover:text-fg"
                        onClick={() => openDraft({ id: s.id, name: s.name, kind: s.kind, description: s.description, domain: s.domain ?? '', username: '', existingUsername: s.username, password: '', value: '' })}
                      >
                        {tc('edit')}
                      </button>
                      <button className="text-muted transition hover:text-err" onClick={() => remove(s)}>{tc('delete')}</button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <p className="pt-1 text-xs text-muted">
            {locale === 'en' ? 'Browser profiles and Chrome login import have moved to ' : '云电脑浏览器身份与本机 Chrome 登录导入已移至 '}
            <Link href="/mobile?tab=cloud" className="text-accent hover:underline">
              {locale === 'en' ? 'Cloud & Devices →' : '云电脑与设备 →'}
            </Link>
          </p>
        </div>
      </div>

      {draft && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          aria-label={draft.id ? t('vault.dialogAriaEdit', { name: draft.name }) : t('vault.dialogAdd')}
          onClick={(e) => { if (e.target === e.currentTarget) setDraft(null); }}
        >
          <form onSubmit={save} className="w-full max-w-lg space-y-4 rounded-2xl border border-line bg-panel p-5 shadow-soft">
            <div className="flex items-center justify-between gap-2">
              <div className="text-base font-semibold">{draft.id ? t('vault.dialogEdit', { name: draft.name }) : t('vault.dialogAdd')}</div>
              <button type="button" className="icon-btn" onClick={() => setDraft(null)} aria-label={tc('close')}>
                <XIcon className="size-4" />
              </button>
            </div>

            <div className="space-y-2">
              <div className="flex w-fit gap-1 rounded-full bg-hover p-1 text-xs">
                {KINDS.map((k) => (
                  <button
                    key={k}
                    type="button"
                    disabled={!!draft.id}
                    className={`rounded-full px-3 py-1 transition ${draft.kind === k ? 'bg-panel font-medium text-fg shadow-soft' : 'text-muted hover:text-fg'} disabled:opacity-60`}
                    onClick={() => setDraft({ ...draft, kind: k })}
                  >
                    {t(`vault.kind.${k}.label`)}
                  </button>
                ))}
              </div>
              <p className="text-xs text-muted">{t(`vault.kind.${draft.kind}.hint`)}</p>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <label>
                <span className="label">{t('vault.refNameLabel')}</span>
                <input
                  autoFocus={!draft.id}
                  className="input font-mono uppercase"
                  placeholder={KIND_PLACEHOLDER[draft.kind]}
                  value={draft.name}
                  disabled={!!draft.id}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_') })}
                />
              </label>
              <label>
                <span className="label">{t('vault.domainLabel')}</span>
                <input
                  className="input"
                  placeholder={draft.kind === 'login' ? 'xiaohongshu.com' : 'api.example.com'}
                  value={draft.domain}
                  onChange={(e) => setDraft({ ...draft, domain: e.target.value })}
                />
              </label>
            </div>
            {draft.kind !== 'login' && (
              <p className="-mt-2 text-xs text-muted">{t('vault.domainTokenHint')}</p>
            )}

            <label className="block">
              <span className="label">{t('vault.descLabel')}</span>
              <input className="input" placeholder={t('vault.descPlaceholder')} value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
            </label>

            {draft.kind === 'login' ? (
              <div className="space-y-2">
                <div className="grid gap-3 sm:grid-cols-2">
                  <label>
                    <span className="label">{t('vault.usernameLabel')}{draft.id && t('models.editor.keepKeyHint')}</span>
                    <input className="input" autoComplete="off" placeholder={draft.existingUsername ? t('vault.currentUser', { user: draft.existingUsername }) : t('vault.usernamePlaceholder')} value={draft.username} onChange={(e) => setDraft({ ...draft, username: e.target.value })} />
                  </label>
                  <label>
                    <span className="label">{t('vault.passwordLabel')}{draft.id && t('models.editor.keepKeyHint')}</span>
                    <input
                      className="input font-mono text-xs"
                      type={draft.password.trim().startsWith('op://') ? 'text' : 'password'}
                      autoComplete="new-password"
                      placeholder={draft.id ? '••••••' : t('vault.passwordPlaceholder')}
                      value={draft.password}
                      onChange={(e) => { setOpTestMsg(null); setDraft({ ...draft, password: e.target.value }); }}
                    />
                  </label>
                </div>
                {draft.password.trim().startsWith('op://') && (
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-muted">{t('vault.opHint')}</span>
                    <button type="button" disabled={opTesting} onClick={() => testOpReference(draft.password)} className="btn-ghost h-7 px-2.5 text-xs">
                      {opTesting ? t('models.testing') : t('vault.testRead')}
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-2">
                <label className="block">
                  <span className="label">{t('vault.valueLabel')}{draft.id && t('models.editor.keepKeyHint')}</span>
                  <textarea
                    className="input font-mono text-xs"
                    rows={3}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={draft.id ? '••••••' : t('vault.valuePlaceholder')}
                    value={draft.value}
                    onChange={(e) => { setOpTestMsg(null); setDraft({ ...draft, value: e.target.value }); }}
                  />
                </label>
                {draft.value.trim().startsWith('op://') && (
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-muted">{t('vault.opHint')}</span>
                    <button type="button" disabled={opTesting} onClick={() => testOpReference(draft.value)} className="btn-ghost h-7 px-2.5 text-xs">
                      {opTesting ? t('models.testing') : t('vault.testRead')}
                    </button>
                  </div>
                )}
              </div>
            )}

            {opTestMsg && <div className={`rounded-xl px-3 py-2 text-xs ${opTestMsg.ok ? 'bg-ok/10 text-ok' : 'bg-err/10 text-err'}`}>{opTestMsg.text}</div>}
            {formError && <div className="rounded-xl bg-err/10 px-3 py-2 text-xs text-err">{formError}</div>}

            <div className="flex justify-end gap-2 pt-1">
              <button type="button" className="btn h-8 px-3.5 text-xs" onClick={() => setDraft(null)}>{tc('cancel')}</button>
              <button type="submit" className="btn-primary h-8 px-4 text-xs" disabled={!draft.name || saving}>
                {saving ? tc('saving') : tc('save')}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
