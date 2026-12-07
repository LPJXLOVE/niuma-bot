'use client';
import { useEffect, useState } from 'react';
import { LanguageSwitcher } from '@/components/language-switcher';
import { ThemeSwitcher } from '@/components/theme-switcher';
import { PageHeader } from '@/components/shell';
import { PushSettings } from '@/components/push-settings';
import { API_URL, api, teamRoleLabel, type SessionUser } from '@/lib/api';
import { formatDate, useI18n, useMessages } from '@/lib/i18n';
import { shellMessages } from '@/lib/i18n/locales/shell';
import { CopyButton } from '@/components/tool-card';

const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION || '';

export default function AccountPage() {
  const { locale } = useI18n();
  const t = useMessages(shellMessages);
  const [user, setUser] = useState<SessionUser | null>(null);
  const [serverVersion, setServerVersion] = useState<string | null>(null);
  useEffect(() => {
    api<{ user: SessionUser | null }>('/api/auth/state').then((s) => setUser(s.user));
    api<{ ok: boolean; version?: string }>('/api/health').then((h) => setServerVersion(h.version ?? null)).catch(() => {});
  }, []);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title={t('account.title')} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-lg space-y-4 px-4 py-6">
          <div className="card p-4">
            <div className="label">{t('account.currentLogin')}</div>
            <div className="font-medium">{user?.email}</div>
            <div className="text-xs text-muted">{t('account.teamRoleDesc', { role: user ? teamRoleLabel(user.teamRole, locale) : '' })}</div>
          </div>
          <LanguageSwitcher variant="card" />
          <ThemeSwitcher variant="card" />
          <PushSettings />
          <QuickChatSettings />
          <PasswordForm />
          <a href="/team" className="card block p-4 transition hover:bg-hover">
            <div className="font-medium">{t('account.teamLinkTitle')}</div>
            <div className="text-xs text-muted">{t('account.teamLinkDesc')}</div>
          </a>
          <button className="btn-danger w-full" onClick={async () => { await api('/api/auth/logout', { method: 'POST' }); window.location.href = '/login'; }}>{t('account.logout')}</button>
          {(APP_VERSION || serverVersion) && (
            <div className="card flex items-center justify-between px-4 py-3 text-sm">
              <span className="text-muted">{t('account.version')}</span>
              <span className="font-mono text-xs text-muted">
                {APP_VERSION && serverVersion && APP_VERSION !== serverVersion
                  ? `${t('account.versionWeb')} v${APP_VERSION} · ${t('account.versionServer')} v${serverVersion}`
                  : `v${APP_VERSION || serverVersion}`}
              </span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** 快捷对话：页面里按 ⌘K；在 Mac 上任何地方用「快捷指令」绑定全局快捷键 */
function QuickChatSettings() {
  const { locale, t: tc } = useI18n();
  const t = useMessages(shellMessages);
  const [state, setState] = useState<{ exists: boolean; createdAt: string | null } | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [guide, setGuide] = useState(false);
  useEffect(() => { api<{ exists: boolean; createdAt: string | null }>('/api/quick-token').then(setState).catch(() => {}); }, []);
  const endpoint = `${API_URL || window.location.origin}/api/quick`;
  const curl = `curl -s ${endpoint} -H "Authorization: Bearer ${token ?? t('account.tokenPlaceholder')}" -H "content-type: application/json" -d '{"text":"${t('account.curlSampleText')}","wait":true}'`;
  return (
    <div className="card space-y-3 p-4">
      <div>
        <div className="font-medium">{t('account.quickChatTitle')}</div>
        <div className="text-xs text-muted">{t('account.quickChatDescPrefix')}<kbd className="rounded bg-code px-1 font-mono">⌘K</kbd>{t('account.quickChatDescSuffix')}</div>
      </div>
      {token ? (
        <div className="space-y-1.5">
          <div className="text-xs text-warn">{t('account.tokenOnceWarning')}</div>
          <div className="flex items-center gap-1.5">
            <code className="min-w-0 flex-1 truncate rounded-lg bg-code px-2 py-1 text-xs">{token}</code>
            <CopyButton text={token} />
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <button className="btn" onClick={async () => { if (state?.exists && !confirm(t('account.regenConfirm'))) return; setToken((await api<{ token: string }>('/api/quick-token', { method: 'POST' })).token); setState({ exists: true, createdAt: new Date().toISOString() }); }}>
            {state?.exists ? t('account.regenToken') : t('account.genToken')}
          </button>
          {state?.exists && <button className="btn-danger" onClick={async () => { await api('/api/quick-token', { method: 'DELETE' }); setState({ exists: false, createdAt: null }); }}>{tc('disable')}</button>}
          {state?.exists && <span className="text-xs text-muted">{t('account.createdOn', { date: formatDate(state.createdAt!, undefined, locale) })}</span>}
        </div>
      )}
      <button className="text-sm text-accent" onClick={() => setGuide(!guide)}>{guide ? tc('collapse') : t('account.howToShortcut')}</button>
      {guide && (
        <ol className="list-decimal space-y-1.5 pl-5 text-sm">
          <li>{t('account.guideStep1')}</li>
          <li>{t('account.guideStep2')}</li>
          <li>
            {t('account.guideStep3a')}<code className="rounded bg-code px-1 text-xs">{endpoint}</code>{t('account.guideStep3b')}<code className="rounded bg-code px-1 text-xs">Authorization: Bearer {t('account.guideTokenWord')}</code>{t('account.guideStep3c')}<code className="rounded bg-code px-1 text-xs">text</code>{t('account.guideStep3d')}<code className="rounded bg-code px-1 text-xs">wait</code>{t('account.guideStep3e')}
          </li>
          <li>{t('account.guideStep4a')}<code className="rounded bg-code px-1 text-xs">reply</code>{t('account.guideStep4b')}</li>
          <li>{t('account.guideStep5')}</li>
        </ol>
      )}
      <details className="text-xs text-muted">
        <summary className="cursor-pointer">{t('account.tryCli')}</summary>
        <div className="relative mt-1.5">
          <pre className="overflow-x-auto rounded-lg bg-code p-2.5 pr-9 whitespace-pre-wrap">{curl}</pre>
          <div className="absolute top-1 right-1"><CopyButton text={curl} /></div>
        </div>
      </details>
    </div>
  );
}

function PasswordForm() {
  const { t: tc } = useI18n();
  const t = useMessages(shellMessages);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  return (
    <form className="card space-y-3 p-4" onSubmit={async (e) => {
      e.preventDefault();
      setMsg(null);
      try {
        await api('/api/auth/password', { method: 'POST', body: { current, next } });
        setMsg(t('account.passwordChanged'));
        setCurrent(''); setNext('');
      } catch (err: any) { setMsg(`❌ ${err.message}`); }
    }}>
      <div className="font-medium">{t('account.changePassword')}</div>
      <input className="input" type="password" placeholder={t('account.currentPassword')} autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required />
      <input className="input" type="password" placeholder={t('account.newPassword')} autoComplete="new-password" minLength={8} value={next} onChange={(e) => setNext(e.target.value)} required />
      {msg && <div className="text-sm">{msg}</div>}
      <button className="btn">{tc('save')}</button>
    </form>
  );
}

