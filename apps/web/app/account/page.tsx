'use client';
import { useEffect, useState } from 'react';
import { PageHeader } from '@/components/shell';
import { PushSettings } from '@/components/push-settings';
import { RelayCard } from '@/components/relay-entry';
import { Dialog } from '@/components/dialog';
import { CommandIcon, KeyIcon, LogoutIcon, UserIcon } from '@/components/icons';
import { API_URL, api, teamRoleLabel, type SessionUser } from '@/lib/api';
import { SUPPORTED_LOCALES, formatDate, useI18n, useMessages } from '@/lib/i18n';
import { useTheme, type ThemePreference } from '@/lib/theme';
import { shellMessages } from '@/lib/i18n/locales/shell';
import { CopyButton } from '@/components/tool-card';

const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION || '';
const THEME_OPTIONS: { id: ThemePreference; labelKey: 'theme.system' | 'theme.light' | 'theme.dark' }[] = [
  { id: 'system', labelKey: 'theme.system' },
  { id: 'light', labelKey: 'theme.light' },
  { id: 'dark', labelKey: 'theme.dark' },
];

function SectionTitle({ children }: { children: React.ReactNode }) {
  return <h3 className="px-1 text-[11px] font-medium tracking-wide text-muted">{children}</h3>;
}

export default function AccountPage() {
  const { locale, setLocale, t: tc } = useI18n();
  const { theme, setTheme } = useTheme();
  const t = useMessages(shellMessages);
  const [user, setUser] = useState<SessionUser | null>(null);
  const [serverVersion, setServerVersion] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [pwOpen, setPwOpen] = useState(false);
  const [pwNotice, setPwNotice] = useState<string | null>(null);

  useEffect(() => {
    api<{ user: SessionUser | null }>('/api/auth/state').then((s) => setUser(s.user));
    api<{ ok: boolean; version?: string }>('/api/health').then((h) => setServerVersion(h.version ?? null)).catch(() => {});
  }, []);

  const initial = user?.email?.trim()?.[0]?.toUpperCase();

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title={t('account.title')} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-2xl space-y-6 px-4 py-6">
          {/* 1. 身份与安全 */}
          <div className="space-y-2.5">
            <SectionTitle>{t('account.sectionIdentity')}</SectionTitle>
            <section className="card p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-3">
                  <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-accent-soft text-sm font-semibold text-accent">
                    {initial || <UserIcon className="size-4" />}
                  </span>
                  <div className="min-w-0">
                    <div className="truncate text-sm font-semibold text-fg">{user?.email || '…'}</div>
                    {user && (
                      <div className="mt-0.5 text-xs text-muted">
                        {t('account.teamRoleDesc', { role: teamRoleLabel(user.teamRole, locale) })}
                      </div>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    className="btn h-8 gap-1.5 px-3 text-xs"
                    onClick={() => {
                      setPwNotice(null);
                      setPwOpen(true);
                    }}
                  >
                    <KeyIcon className="size-3.5" />
                    {t('account.changePassword')}
                  </button>
                  <button
                    type="button"
                    disabled={signingOut}
                    className="btn h-8 gap-1.5 px-3 text-xs text-muted hover:border-err/40 hover:bg-err/10 hover:text-err"
                    onClick={async () => {
                      setSigningOut(true);
                      try {
                        await api('/api/auth/logout', { method: 'POST' });
                        window.location.href = '/login';
                      } finally {
                        setSigningOut(false);
                      }
                    }}
                  >
                    <LogoutIcon className="size-3.5" />
                    {t('account.logout')}
                  </button>
                </div>
              </div>
              {pwNotice && (
                <p className="mt-3 rounded-lg bg-ok/10 px-3 py-2 text-xs text-ok">{pwNotice}</p>
              )}
            </section>
          </div>

          {/* 2. 个人偏好（语言 / 外观 / 系统通知合并为统一设置行） */}
          <div className="space-y-2.5">
            <SectionTitle>{t('account.sectionPreferences')}</SectionTitle>
            <section className="card divide-y divide-line">
              {/* 语言 */}
              <div className="flex flex-col gap-2.5 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4 sm:px-5">
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-fg">{tc('language')}</div>
                  <div className="mt-0.5 text-xs text-muted">{tc('languageDesc')}</div>
                </div>
                <div className="inline-flex w-fit shrink-0 items-center rounded-xl border border-line bg-sidebar p-0.5 text-xs">
                  {SUPPORTED_LOCALES.map((item) => {
                    const active = locale === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => setLocale(item.id)}
                        aria-pressed={active}
                        className={`rounded-lg px-2.5 py-1 font-medium transition ${
                          active ? 'bg-panel text-fg shadow-soft' : 'text-muted hover:text-fg'
                        }`}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 外观 */}
              <div className="flex flex-col gap-2.5 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4 sm:px-5">
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-fg">{tc('theme')}</div>
                  <div className="mt-0.5 text-xs text-muted">{tc('themeDesc')}</div>
                </div>
                <div className="inline-flex w-fit shrink-0 items-center rounded-xl border border-line bg-sidebar p-0.5 text-xs">
                  {THEME_OPTIONS.map((item) => {
                    const active = theme === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => setTheme(item.id)}
                        aria-pressed={active}
                        className={`rounded-lg px-2.5 py-1 font-medium transition ${
                          active ? 'bg-panel text-fg shadow-soft' : 'text-muted hover:text-fg'
                        }`}
                      >
                        {tc(item.labelKey)}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 系统通知 */}
              <PushSettings variant="row" />
            </section>
          </div>

          {/* 3. 连接与集成（外网回调 + 可折叠的快捷对话令牌） */}
          <div className="space-y-2.5">
            <SectionTitle>{t('account.sectionIntegrations')}</SectionTitle>
            <RelayCard />
            <QuickChatSettings />
          </div>

          {/* 极简版本行 */}
          {(APP_VERSION || serverVersion) && (
            <div className="flex items-center justify-between px-1 pt-1 text-xs text-muted">
              <span>{t('account.version')}</span>
              <span className="font-mono">
                {APP_VERSION && serverVersion && APP_VERSION !== serverVersion
                  ? `${t('account.versionWeb')} v${APP_VERSION} · ${t('account.versionServer')} v${serverVersion}`
                  : `v${APP_VERSION || serverVersion}`}
              </span>
            </div>
          )}
        </div>
      </div>

      {pwOpen && (
        <PasswordDialog
          onClose={() => setPwOpen(false)}
          onSaved={() => {
            setPwOpen(false);
            setPwNotice(t('account.passwordChanged'));
          }}
        />
      )}
    </div>
  );
}

/** 快捷对话：页面上保持单行紧凑入口，点击「配置」弹出弹窗管理令牌与查看 Mac 快捷指令步骤 */
function QuickChatSettings() {
  const { locale, t: tc } = useI18n();
  const t = useMessages(shellMessages);
  const [state, setState] = useState<{ exists: boolean; createdAt: string | null } | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [guide, setGuide] = useState(false);
  const [confirmRegen, setConfirmRegen] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<{ exists: boolean; createdAt: string | null }>('/api/quick-token').then(setState).catch(() => {});
  }, []);

  const generateToken = async () => {
    setBusy(true);
    try {
      setToken((await api<{ token: string }>('/api/quick-token', { method: 'POST' })).token);
      setState({ exists: true, createdAt: new Date().toISOString() });
    } finally {
      setBusy(false);
      setConfirmRegen(false);
    }
  };

  const closeDialog = () => {
    if (busy) return;
    setOpen(false);
    setConfirmRegen(false);
  };

  const endpoint = `${API_URL || (typeof window !== 'undefined' ? window.location.origin : '')}/api/quick`;
  const curl = `curl -s ${endpoint} -H "Authorization: Bearer ${token ?? t('account.tokenPlaceholder')}" -H "content-type: application/json" -d '{"text":"${t('account.curlSampleText')}","wait":true}'`;

  return (
    <section className="card p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
            <CommandIcon className="size-4" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-fg">{t('account.quickChatTitle')}</h2>
              {state && (
                <span className="inline-flex items-center gap-1 rounded-full border border-line bg-sidebar px-2 py-0.5 text-[11px] text-muted">
                  <span className={`size-1.5 rounded-full ${state.exists ? 'bg-ok' : 'bg-muted/50'}`} />
                  {state.exists ? t('account.tokenConfigured') : t('account.tokenNotConfigured')}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-xs leading-relaxed text-muted">
              {t('account.quickChatDescPrefix')}
              <kbd className="rounded border border-line bg-code px-1.5 py-0.5 font-mono text-[11px] text-fg">⌘K</kbd>
              {t('account.quickChatDescSuffix')}
            </p>
          </div>
        </div>
        <button
          type="button"
          className="btn h-8 shrink-0 px-3 text-xs"
          onClick={() => setOpen(true)}
        >
          {t('account.configure')}
        </button>
      </div>

      {open && (
        <Dialog
          onClose={closeDialog}
          busy={busy}
          dismissOnBackdrop
          title={t('account.quickChatTitle')}
          description={`${t('account.quickChatDescPrefix')}⌘K${t('account.quickChatDescSuffix')}`}
          icon={
            <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
              <CommandIcon className="size-4" />
            </span>
          }
          className="max-w-lg"
          footer={
            <button type="button" className="btn" disabled={busy} onClick={closeDialog}>
              {tc('close')}
            </button>
          }
        >
          <div className="space-y-4">
            {token ? (
              <div className="space-y-2 rounded-xl border border-warn/30 bg-warn-soft p-3">
                <div className="text-xs text-warn">{t('account.tokenOnceWarning')}</div>
                <div className="flex items-center gap-1.5">
                  <code className="min-w-0 flex-1 truncate rounded-lg bg-code px-2.5 py-1.5 font-mono text-xs text-fg">{token}</code>
                  <CopyButton text={token} />
                </div>
              </div>
            ) : confirmRegen ? (
              <div className="space-y-2.5 rounded-xl border border-warn/30 bg-warn-soft p-3">
                <div className="text-xs text-fg">{t('account.regenConfirm')}</div>
                <div className="flex items-center justify-end gap-2">
                  <button type="button" className="btn h-7 px-2.5 text-xs" disabled={busy} onClick={() => setConfirmRegen(false)}>
                    {tc('cancel')}
                  </button>
                  <button type="button" className="btn-primary h-7 px-2.5 text-xs" disabled={busy} onClick={() => void generateToken()}>
                    {t('account.regenToken')}
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={busy}
                  data-dialog-focus
                  className={state?.exists ? 'btn h-8 px-3 text-xs' : 'btn-primary h-8 px-3 text-xs'}
                  onClick={() => {
                    if (state?.exists) setConfirmRegen(true);
                    else void generateToken();
                  }}
                >
                  {state?.exists ? t('account.regenToken') : t('account.genToken')}
                </button>
                {state?.exists && (
                  <button
                    type="button"
                    disabled={busy}
                    className="btn h-8 px-3 text-xs text-muted hover:border-err/40 hover:bg-err/10 hover:text-err"
                    onClick={async () => {
                      setBusy(true);
                      try {
                        await api('/api/quick-token', { method: 'DELETE' });
                        setState({ exists: false, createdAt: null });
                        setToken(null);
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    {tc('disable')}
                  </button>
                )}
                {state?.exists && state.createdAt && (
                  <span className="text-[11px] text-muted">{t('account.createdOn', { date: formatDate(state.createdAt, undefined, locale) })}</span>
                )}
              </div>
            )}

            <div className="space-y-2.5 border-t border-line pt-3">
              <button type="button" className="text-xs font-medium text-accent hover:underline" onClick={() => setGuide(!guide)}>
                {guide ? tc('collapse') : `${t('account.howToShortcut')} ›`}
              </button>

              {guide && (
                <ol className="list-decimal space-y-1.5 rounded-xl border border-line bg-sidebar py-3 pr-3.5 pl-7 text-xs leading-relaxed text-muted">
                  <li>{t('account.guideStep1')}</li>
                  <li>{t('account.guideStep2')}</li>
                  <li>
                    {t('account.guideStep3a')}<code className="rounded bg-code px-1 font-mono text-[11px] text-fg">{endpoint}</code>
                    {t('account.guideStep3b')}<code className="rounded bg-code px-1 font-mono text-[11px] text-fg">Authorization: Bearer {t('account.guideTokenWord')}</code>
                    {t('account.guideStep3c')}<code className="rounded bg-code px-1 font-mono text-[11px] text-fg">text</code>
                    {t('account.guideStep3d')}<code className="rounded bg-code px-1 font-mono text-[11px] text-fg">wait</code>
                    {t('account.guideStep3e')}
                  </li>
                  <li>{t('account.guideStep4a')}<code className="rounded bg-code px-1 font-mono text-[11px] text-fg">reply</code>{t('account.guideStep4b')}</li>
                  <li>{t('account.guideStep5')}</li>
                </ol>
              )}

              <details className="text-xs text-muted">
                <summary className="cursor-pointer select-none hover:text-fg">{t('account.tryCli')}</summary>
                <div className="relative mt-2">
                  <pre className="overflow-x-auto rounded-xl border border-line bg-code p-3 pr-10 font-mono text-[11px] whitespace-pre-wrap text-fg">{curl}</pre>
                  <div className="absolute top-1.5 right-1.5"><CopyButton text={curl} /></div>
                </div>
              </details>
            </div>
          </div>
        </Dialog>
      )}
    </section>
  );
}

function PasswordDialog({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const { t: tc } = useI18n();
  const t = useMessages(shellMessages);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const canSave = !saving && current.length > 0 && next.length >= 8;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSave) return;
    setSaving(true);
    setErr(null);
    try {
      await api('/api/auth/password', { method: 'POST', body: { current, next } });
      onSaved();
    } catch (error: any) {
      setErr(error?.message ?? String(error));
      setSaving(false);
    }
  };

  return (
    <Dialog
      onClose={onClose}
      busy={saving}
      dismissOnBackdrop
      title={t('account.changePassword')}
      description={t('account.changePasswordDesc')}
      icon={
        <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
          <KeyIcon className="size-4" />
        </span>
      }
      className="max-w-md"
      footer={
        <>
          <button type="button" className="btn" disabled={saving} onClick={onClose}>{tc('cancel')}</button>
          <button type="submit" form="account-password-form" className="btn-primary" disabled={!canSave}>
            {saving ? t('account.savingPassword') : tc('save')}
          </button>
        </>
      }
    >
      <form id="account-password-form" className="space-y-3" onSubmit={submit}>
        <input
          className="input"
          type="password"
          data-dialog-focus
          placeholder={t('account.currentPassword')}
          autoComplete="current-password"
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
          required
        />
        <input
          className="input"
          type="password"
          placeholder={t('account.newPassword')}
          autoComplete="new-password"
          minLength={8}
          value={next}
          onChange={(e) => setNext(e.target.value)}
          required
        />
        {err && <p className="rounded-lg bg-err/10 px-3 py-2 text-xs text-err">{err}</p>}
      </form>
    </Dialog>
  );
}
