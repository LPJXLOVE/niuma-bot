'use client';
import { useCallback, useEffect, useState } from 'react';
import { Dialog } from '@/components/dialog';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import { RefreshIcon } from '@/components/icons';
import { api, type LocalAgent, type LocalAgentAuth } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { pagesMessages } from '@/lib/i18n/locales/pages';

interface LoginSession {
  sessionId: string;
  agentId: 'codex' | 'claude-code';
  status: 'pending' | 'succeeded' | 'failed' | 'cancelled';
  authUrl: string | null;
  error: string | null;
  auth?: LocalAgentAuth;
}

export function LocalAgentsTab({ isAdmin, onCount }: { isAdmin: boolean; onCount?: (n: number) => void }) {
  const { t: tc } = useI18n();
  const t = useMessages(pagesMessages);
  const confirmDelete = useDeleteConfirmation();
  const [agents, setAgents] = useState<LocalAgent[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [login, setLogin] = useState<{ agentName: string; session: LoginSession } | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const list = await api<LocalAgent[]>('/api/local-agents');
      setAgents(list);
      onCount?.(list.filter((a) => a.installed).length);
    } catch (e: any) {
      setError(e.message);
    }
  }, [onCount]);

  useEffect(() => { void load(); }, [load]);

  // 轮询官方 CLI 登录状态
  useEffect(() => {
    if (!login || login.session.status !== 'pending') return;
    const id = login.session.sessionId;
    const timer = setInterval(async () => {
      try {
        const next = await api<LoginSession>(`/api/local-agents/login/${id}`);
        setLogin((cur) => (cur && cur.session.sessionId === id ? { ...cur, session: next } : cur));
        if (next.status === 'succeeded') {
          setNotice(t('models.local.loginSuccess', { name: login.agentName }));
          void load();
          setTimeout(() => setLogin((cur) => (cur?.session.sessionId === id ? null : cur)), 900);
        }
      } catch {
        // 忽略瞬时轮询错误
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [login, load, t]);

  async function startLogin(a: LocalAgent) {
    setBusy(a.id);
    setError(null);
    setNotice(null);
    try {
      const session = await api<LoginSession>(`/api/local-agents/${a.id}/login`, { method: 'POST' });
      setLogin({ agentName: a.name, session });
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  }

  async function cancelLogin() {
    if (!login) return;
    const id = login.session.sessionId;
    if (login.session.status === 'pending') {
      await api(`/api/local-agents/login/${id}/cancel`, { method: 'POST' }).catch(() => {});
    }
    setLogin(null);
  }

  async function checkAcpAgent(id: 'deepseek-harness' | 'minimax-code', testModel: boolean) {
    setBusy(id);
    setError(null);
    setNotice(null);
    try {
      const result = await api<{ ok: boolean; modelCheck?: 'passed' | 'failed'; error?: string }>(
        `/api/local-agents/${id}/probe`,
        { method: 'POST', body: { testModel } },
      );
      if (!result.ok) setError(t('models.local.dsHandshakeFail', { err: result.error ?? '' }));
      else if (result.modelCheck === 'failed') setError(t('models.local.dsModelFail', { err: result.error ?? '' }));
      else setNotice(result.modelCheck === 'passed' ? t('models.local.dsBothOk') : t('models.local.dsHandshakeOk'));
    } catch (e) {
      setError(e instanceof Error ? e.message : t('models.local.dsCheckFail'));
    } finally {
      setBusy(null);
    }
  }

  async function logout(a: LocalAgent) {
    if (!await confirmDelete({ title: t('models.local.logoutTitle', { name: a.name }), description: t('models.local.logoutDesc'), confirmLabel: t('models.local.logoutConfirm') })) return;
    setBusy(a.id);
    setError(null);
    setNotice(null);
    try {
      await api(`/api/local-agents/${a.id}/logout`, { method: 'POST' });
      setNotice(t('models.local.loggedOut', { name: a.name }));
      await load();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted">
          {t('models.local.desc')}
        </p>
        <button type="button" className="btn h-8 px-2.5 text-xs" onClick={() => void load()}>
          <RefreshIcon className="size-3.5" /> {t('models.local.refreshStatus')}
        </button>
      </div>

      {notice && <div className="rounded-xl bg-accent-soft px-3.5 py-2 text-xs text-accent">{notice}</div>}
      {error && <div className="rounded-xl bg-err/10 px-3.5 py-2 text-xs text-err">{error}</div>}

      {agents === null ? (
        <div className="card p-6 text-center text-sm text-muted">{t('models.local.detecting')}</div>
      ) : (
        <div className="card divide-y divide-line overflow-hidden">
          {agents.map((a) => {
            const auth = a.auth;
            const dotClass = !a.installed
              ? 'bg-muted/40'
              : auth?.loggedIn === true
                ? 'bg-ok'
                : auth?.loggedIn === false
                  ? 'bg-warn'
                  : 'bg-accent';
            const statusText = !a.installed
              ? t('models.local.notInstalled')
              : auth?.loggedIn === true
                ? (auth.account ? t('models.local.loggedInAs', { account: auth.account }) : t('models.local.loggedIn'))
                : auth?.loggedIn === false
                  ? t('models.local.notLoggedIn')
                  : auth?.account ?? t('models.local.ready');

            return (
              <div key={a.id} className="flex flex-wrap items-center gap-3 px-4 py-3.5">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold">{a.name}</span>
                    <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] text-muted">{a.vendor}</span>
                    {a.installed && a.version && (
                      <span className="truncate font-mono text-[11px] text-muted">{a.version}</span>
                    )}
                  </div>
                  <div className="mt-1 flex items-center gap-1.5 text-xs text-muted">
                    <span className={`size-2 shrink-0 rounded-full ${dotClass}`} />
                    <span className="truncate">{statusText}</span>
                    {a.installed && a.models.length > 0 && (
                      <span className="shrink-0 text-muted/70">{t('models.local.modelCount', { n: a.models.length })}</span>
                    )}
                  </div>
                </div>

                {(a.id === 'deepseek-harness' || a.id === 'minimax-code') && a.installed && isAdmin && (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button type="button" className="btn h-8 px-2.5 text-xs" disabled={busy === a.id} onClick={() => void checkAcpAgent(a.id as 'deepseek-harness' | 'minimax-code', false)}>
                      {t('models.local.checkAcp')}
                    </button>
                    <button type="button" className="btn h-8 px-2.5 text-xs" disabled={busy === a.id} onClick={() => void checkAcpAgent(a.id as 'deepseek-harness' | 'minimax-code', true)}>
                      {t('models.local.testDefaultModel')}
                    </button>
                  </div>
                )}

                {a.installed && auth?.supportsLogin && isAdmin && (
                  <div className="flex shrink-0 items-center gap-1.5">
                    {auth.loggedIn ? (
                      <>
                        <button type="button" className="btn h-8 px-2.5 text-xs" disabled={busy === a.id} onClick={() => void startLogin(a)}>
                          {t('models.local.switchAccount')}
                        </button>
                        <button type="button" className="btn h-8 px-2.5 text-xs hover:text-err" disabled={busy === a.id} onClick={() => void logout(a)}>
                          {t('models.local.signOut')}
                        </button>
                      </>
                    ) : (
                      <button type="button" className="btn-primary h-8 px-3 text-xs" disabled={busy === a.id} onClick={() => void startLogin(a)}>
                        {busy === a.id ? t('models.local.starting') : t('models.local.signIn')}
                      </button>
                    )}
                  </div>
                )}

                {a.installed && auth?.supportsLogin && !isAdmin && auth.loggedIn === false && (
                  <span className="text-xs text-muted">{t('models.local.adminRequired')}</span>
                )}
              </div>
            );
          })}
        </div>
      )}

      {login && (
        <Dialog
          title={t('models.local.loginDialogTitle', { name: login.agentName })}
          description={t('models.local.loginDialogDesc')}
          onClose={() => void cancelLogin()}
          footer={
            login.session.status === 'pending' ? (
              <button type="button" className="btn" onClick={() => void cancelLogin()}>{tc('cancel')}</button>
            ) : (
              <button type="button" className="btn-primary" onClick={() => setLogin(null)}>{tc('done')}</button>
            )
          }
        >
          <div className="space-y-3 text-sm">
            {login.session.status === 'pending' && (
              <>
                <div className="flex items-center gap-2.5 rounded-xl bg-hover/50 px-3.5 py-3 text-xs text-muted">
                  <span className="size-2 animate-pulse rounded-full bg-accent" />
                  <span>{t('models.local.waitingAuth')}</span>
                </div>
                {login.session.authUrl && (
                  <div className="space-y-1.5 rounded-xl border border-line p-3 text-xs">
                    <div className="text-muted">{t('models.local.manualUrlHint')}</div>
                    <a
                      href={login.session.authUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="block truncate font-mono text-accent hover:underline"
                    >
                      {login.session.authUrl}
                    </a>
                  </div>
                )}
              </>
            )}
            {login.session.status === 'succeeded' && (
              <div className="rounded-xl bg-accent-soft px-3.5 py-3 text-xs font-medium text-accent">
                {login.session.auth?.account ? t('models.local.authSucceededAs', { account: login.session.auth.account }) : t('models.local.authSucceeded')}
              </div>
            )}
            {login.session.status === 'failed' && (
              <div className="rounded-xl bg-err/10 px-3.5 py-3 text-xs text-err">
                {login.session.error ?? t('models.local.authFailed')}
              </div>
            )}
          </div>
        </Dialog>
      )}
    </div>
  );
}
