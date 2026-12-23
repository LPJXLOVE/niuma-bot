'use client';
import { useState } from 'react';
import { KeyIcon } from '@/components/icons';
import { api, type SecretRequest } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { chatMessages } from '@/lib/i18n/locales/chat';

const KIND_KEY: Record<SecretRequest['kind'], 'secret.kind.token' | 'secret.kind.login' | 'secret.kind.note'> = {
  token: 'secret.kind.token',
  login: 'secret.kind.login',
  note: 'secret.kind.note',
};

export function SecretRequestCard({ request }: { request: SecretRequest }) {
  const { t } = useI18n();
  const tc = useMessages(chatMessages);
  const [sent, setSent] = useState<SecretRequest>();
  const current = sent ?? request;
  const [mode, setMode] = useState<'value' | 'op'>('value');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [value, setValue] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [error, setError] = useState('');

  const opCandidate = current.kind === 'login' ? password : value;

  async function testOp() {
    const ref = opCandidate.trim();
    if (!ref) return;
    setTesting(true);
    setTestMsg(null);
    setError('');
    try {
      const res = await api<{ ok: boolean; masked?: string; error?: string }>('/api/secrets/test-op', {
        method: 'POST',
        body: { ref },
      });
      setTestMsg({ ok: true, text: tc('secret.testOk', { masked: res.masked ?? '***' }) });
    } catch (e: any) {
      setTestMsg({ ok: false, text: e?.message || tc('secret.testFail') });
    } finally {
      setTesting(false);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting || current.status !== 'pending') return;
    setError('');
    setSubmitting(true);
    try {
      const body = current.bindDomainOnly
        ? {}
        : current.kind === 'login'
          ? { username: username.trim() || undefined, password: password.trim() }
          : { value: value.trim() };
      const res = await api<SecretRequest>(`/api/secret-requests/${current.id}/submit`, { method: 'POST', body });
      setSent(res);
      setPassword('');
      setValue('');
    } catch (err: any) {
      setError(err?.message || tc('secret.saveFailed'));
    } finally {
      setSubmitting(false);
    }
  }

  async function deny() {
    if (submitting || current.status !== 'pending') return;
    setError('');
    setSubmitting(true);
    try {
      const res = await api<SecretRequest>(`/api/secret-requests/${current.id}/deny`, { method: 'POST' });
      setSent(res);
    } catch (err: any) {
      setError(err?.message || tc('secret.opFailed'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="my-2 rounded-2xl border border-line bg-panel p-4 shadow-soft">
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
          <KeyIcon className="size-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-sm font-semibold">{current.title}</span>
            <span className="rounded-full bg-hover px-2 py-0.5 font-mono text-[11px] text-muted">{current.name}</span>
            <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] text-muted">{tc(KIND_KEY[current.kind])}</span>
            {current.domain && (
              <span className="rounded-full bg-accent-soft/70 px-2 py-0.5 font-mono text-[11px] text-accent">
                {tc('secret.domainBadge', { domain: current.domain })}
              </span>
            )}
          </div>
          <p className="mt-1 text-xs text-muted">{current.reason}</p>
        </div>
      </div>

      {current.status === 'approved' && (
        <div className="mt-3 rounded-xl bg-ok/10 px-3 py-2 text-xs text-ok">
          {current.bindDomainOnly && current.domain ? (
            <>
              {tc('secret.boundDomainPrefix')}
              <span className="font-mono">{current.savedAs ?? current.name}</span>
              {tc('secret.boundDomainSuffix')}
              <span className="font-mono">{current.domain}</span>
            </>
          ) : (
            <>
              {tc('secret.savedPrefix')}<span className="font-mono">{current.savedAs ?? current.name}</span>
              {current.isOpRef ? tc('secret.savedOpRef', { preview: current.opRefPreview ?? '' }) : ''}{tc('secret.savedSuffix')}
            </>
          )}
        </div>
      )}

      {current.status === 'denied' && (
        <div className="mt-3 rounded-xl bg-hover px-3 py-2 text-xs text-muted">{tc('secret.denied')}</div>
      )}

      {current.status === 'expired' && (
        <div className="mt-3 rounded-xl bg-hover px-3 py-2 text-xs text-muted">{tc('secret.expired')}</div>
      )}

      {current.status === 'pending' && (
        <form onSubmit={submit} className="mt-3 space-y-3">
          {current.bindDomainOnly ? (
            <div className="rounded-xl bg-hover px-3 py-2 text-xs text-muted">{tc('secret.bindDomainHint')}</div>
          ) : (
            <>
              <div className="flex items-center justify-between gap-2">
                <div className="flex gap-1 rounded-full bg-hover p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => { setMode('value'); setTestMsg(null); }}
                    className={`rounded-full px-2.5 py-0.5 transition ${mode === 'value' ? 'bg-panel font-medium text-fg shadow-soft' : 'text-muted hover:text-fg'}`}
                  >
                    {tc('secret.modeDirect')}
                  </button>
                  <button
                    type="button"
                    onClick={() => { setMode('op'); setTestMsg(null); }}
                    className={`rounded-full px-2.5 py-0.5 transition ${mode === 'op' ? 'bg-panel font-medium text-fg shadow-soft' : 'text-muted hover:text-fg'}`}
                  >
                    {tc('secret.modeOp')}
                  </button>
                </div>
                <span className="text-[11px] text-muted">{tc('secret.encryptedHint')}</span>
              </div>

              {current.kind === 'login' && (
                <div className="space-y-2">
                  <input
                    className="input h-9 text-xs"
                    placeholder={tc('secret.usernamePlaceholder')}
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    autoComplete="off"
                  />
                  <div className="flex gap-2">
                    <input
                      className="input h-9 flex-1 font-mono text-xs"
                      type={mode === 'op' ? 'text' : 'password'}
                      placeholder={mode === 'op' ? 'op://Private/GitHub/password' : tc('secret.passwordPlaceholder')}
                      value={password}
                      onChange={(e) => { setPassword(e.target.value); setTestMsg(null); }}
                      autoComplete="new-password"
                    />
                    {mode === 'op' && (
                      <button
                        type="button"
                        disabled={testing || !password.trim()}
                        onClick={testOp}
                        className="btn-ghost h-9 shrink-0 px-3 text-xs"
                      >
                        {testing ? tc('secret.testing') : tc('secret.testRead')}
                      </button>
                    )}
                  </div>
                </div>
              )}

              {current.kind !== 'login' && (
                <div className="flex gap-2">
                  <input
                    className="input h-9 flex-1 font-mono text-xs"
                    type={mode === 'op' ? 'text' : 'password'}
                    placeholder={mode === 'op' ? 'op://Private/Stripe/api_key' : tc('secret.tokenPlaceholder')}
                    value={value}
                    onChange={(e) => { setValue(e.target.value); setTestMsg(null); }}
                    autoComplete="off"
                  />
                  {mode === 'op' && (
                    <button
                      type="button"
                      disabled={testing || !value.trim()}
                      onClick={testOp}
                      className="btn-ghost h-9 shrink-0 px-3 text-xs"
                    >
                      {testing ? tc('secret.testing') : tc('secret.testRead')}
                    </button>
                  )}
                </div>
              )}

              {testMsg && (
                <div className={`text-xs ${testMsg.ok ? 'text-ok' : 'text-err'}`}>{testMsg.text}</div>
              )}
            </>
          )}
          {error && <div className="text-xs text-err">{error}</div>}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button type="button" disabled={submitting} onClick={deny} className="btn-ghost h-8 px-3 text-xs">
              {tc('secret.deny')}
            </button>
            <button type="submit" disabled={submitting} className="btn-primary h-8 px-3.5 text-xs">
              {submitting ? t('saving') : current.bindDomainOnly ? tc('secret.bindDomainBtn') : tc('secret.saveAndContinue')}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
