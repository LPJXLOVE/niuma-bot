'use client';
import { useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import { LanguageSwitcher } from '@/components/language-switcher';
import { api } from '@/lib/api';
import { getDesktopBridge } from '@/lib/desktop';
import { useBranding } from '@/lib/branding';
import { useI18n, useMessages } from '@/lib/i18n';
import { shellMessages } from '@/lib/i18n/locales/shell';

export default function LoginPage() {
  return (
    <Suspense>
      <Login />
    </Suspense>
  );
}

function Login() {
  const params = useSearchParams();
  const { t: tc } = useI18n();
  const t = useMessages(shellMessages);
  const { branding } = useBranding();
  const [state, setState] = useState<{ needsSetup: boolean } | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [teamName, setTeamName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [canResetLocal, setCanResetLocal] = useState(false);
  const [resetMode, setResetMode] = useState(false);

  useEffect(() => {
    api<{ needsSetup: boolean; user: unknown }>('/api/auth/state')
      .then((s) => (s.user ? go() : setState(s)))
      .catch((e) => setError(t('login.connectFailed', { error: e.message })));
    void getDesktopBridge()?.canResetLocalPassword?.().then((ok) => setCanResetLocal(!!ok)).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function go() {
    const next = params.get('next');
    window.location.href = next && next.startsWith('/') && !next.startsWith('//') ? next : '/';
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if ((state?.needsSetup || resetMode) && password !== confirm) return setError(t('login.passwordMismatch'));
    setBusy(true);
    try {
      if (resetMode) {
        const res = await getDesktopBridge()?.resetLocalPassword?.({ email: email.trim() || undefined, password });
        if (!res?.ok) {
          setError(res?.error || t('login.connectFailed', { error: 'reset failed' }));
          return;
        }
        const targetEmail = res.email || email.trim();
        if (targetEmail) {
          setEmail(targetEmail);
          await api('/api/auth/login', { method: 'POST', body: { email: targetEmail, password } });
          go();
          return;
        }
        setResetMode(false);
        return;
      }
      await api(state?.needsSetup ? '/api/auth/setup' : '/api/auth/login', { method: 'POST', body: state?.needsSetup ? { email, password, teamName: teamName || undefined } : { email, password } });
      go();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="relative flex min-h-dvh items-center justify-center bg-sidebar p-4 pt-[max(1rem,env(safe-area-inset-top))] pr-[max(1rem,env(safe-area-inset-right))] pb-[max(1rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))]">
      <div className="absolute top-[max(1rem,env(safe-area-inset-top))] right-[max(1rem,env(safe-area-inset-right))]">
        <LanguageSwitcher variant="compact" />
      </div>
      <div className="w-full max-w-sm">
        <form onSubmit={submit} className="w-full rounded-3xl border border-line bg-panel p-7 shadow-soft">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={branding.logoUrl || '/logo.png'} alt={branding.appName} className="mx-auto size-14 rounded-2xl object-contain" />
          <h1 className="mt-4 text-center text-xl font-semibold">
            {state?.needsSetup ? t('login.setupTitle') : resetMode ? t('login.resetTitle') : t('login.loginTitle', { brand: branding.appName })}
          </h1>
          <p className="mt-1 text-center text-sm text-muted">
            {state?.needsSetup ? t('login.setupSubtitle') : resetMode ? t('login.resetSubtitle') : (branding.loginSubtitle || t('login.loginSubtitle'))}
          </p>
          <div className="mt-6 space-y-3">
            <label className="block">
              <span className="label">{t('login.email')}{resetMode && t('login.emailOptionalHint')}</span>
              <input className="input" type="email" autoComplete="username" required={!resetMode} value={email} onChange={(e) => setEmail(e.target.value)} />
            </label>
            <label className="block">
              <span className="label">
                {resetMode ? t('login.newPassword') : t('login.password')}{(state?.needsSetup || resetMode) && t('login.passwordMinHint')}
              </span>
              <input className="input" type="password" autoComplete={state?.needsSetup || resetMode ? 'new-password' : 'current-password'} required minLength={state?.needsSetup || resetMode ? 8 : 1} value={password} onChange={(e) => setPassword(e.target.value)} />
            </label>
            {state?.needsSetup && (
              <label className="block">
                <span className="label">{t('login.teamNameOptional')}</span>
                <input className="input" placeholder={t('login.teamNamePlaceholder')} value={teamName} onChange={(e) => setTeamName(e.target.value)} />
              </label>
            )}
            {(state?.needsSetup || resetMode) && (
              <label className="block">
                <span className="label">{t('login.confirmPassword')}</span>
                <input className="input" type="password" autoComplete="new-password" required value={confirm} onChange={(e) => setConfirm(e.target.value)} />
              </label>
            )}
          </div>
          {error && <div className="mt-3 rounded-xl bg-err/10 px-3 py-2 text-sm text-err">{error}</div>}
          <button className="btn-primary mt-5 w-full py-2.5" disabled={busy || !state}>
            {busy ? tc('pleaseWait') : state?.needsSetup ? t('login.createAndEnter') : resetMode ? t('login.resetBtn') : t('login.signIn')}
          </button>
          {canResetLocal && !state?.needsSetup && (
            <button
              type="button"
              onClick={() => { setResetMode((v) => !v); setError(null); setPassword(''); setConfirm(''); }}
              className="mt-3 block w-full text-center text-xs text-muted hover:text-accent hover:underline"
            >
              {resetMode ? t('login.backToLogin') : t('login.forgotLocal')}
            </button>
          )}
        </form>
        {!branding.hidePoweredBy && (
          <p className="mt-4 text-center text-[11px] text-muted">Powered by Niuma Bot · AGPL-3.0</p>
        )}
      </div>
    </div>
  );
}
