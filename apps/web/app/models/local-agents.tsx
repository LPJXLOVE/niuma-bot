'use client';
import { useCallback, useEffect, useState } from 'react';
import { Dialog } from '@/components/dialog';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import { RefreshIcon } from '@/components/icons';
import { api, type LocalAgent, type LocalAgentAuth, type LocalAgentInstallJob } from '@/lib/api';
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

interface RowFeedback {
  tone: 'ok' | 'err';
  text: string;
}

const ACP_PROBEABLE = new Set<LocalAgent['id']>(['deepseek-harness', 'minimax-code', 'codebuddy-code']);

export function LocalAgentsTab({ isAdmin, onCount }: { isAdmin: boolean; onCount?: (n: number) => void }) {
  const { t: tc } = useI18n();
  const t = useMessages(pagesMessages);
  const confirmDelete = useDeleteConfirmation();
  const [agents, setAgents] = useState<LocalAgent[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [installJobs, setInstallJobs] = useState<Record<string, LocalAgentInstallJob>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Record<string, RowFeedback>>({});
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [login, setLogin] = useState<{ agentName: string; session: LoginSession } | null>(null);

  const load = useCallback(async () => {
    setError(null);
    setRefreshing(true);
    try {
      const list = await api<LocalAgent[]>('/api/local-agents');
      setAgents(list);
      onCount?.(list.filter((a) => a.id !== 'acp' && a.installed).length);
      const activeJobs: Record<string, LocalAgentInstallJob> = {};
      for (const a of list) {
        if (a.installJob && a.installJob.status === 'running') {
          activeJobs[a.id] = a.installJob;
        }
      }
      if (Object.keys(activeJobs).length > 0) {
        setInstallJobs((prev) => ({ ...activeJobs, ...prev }));
      }
    } catch (e: any) {
      setError(e.message);
    } finally {
      setRefreshing(false);
    }
  }, [onCount]);

  useEffect(() => { void load(); }, [load]);

  const setRowFeedback = useCallback((id: string, next: RowFeedback | null) => {
    setFeedback((prev) => {
      if (!next) {
        const { [id]: _, ...rest } = prev;
        return rest;
      }
      return { ...prev, [id]: next };
    });
  }, []);

  // 轮询异步安装任务进度与实时日志
  const runningJobs = Object.values(installJobs).filter((j) => j.status === 'running');
  const runningKey = runningJobs.map((j) => j.jobId).sort().join(',');

  useEffect(() => {
    if (!runningKey) return;
    const timer = setInterval(async () => {
      for (const job of runningJobs) {
        try {
          const next = await api<LocalAgentInstallJob>(`/api/local-agents/install/${job.jobId}`);
          setInstallJobs((prev) => ({ ...prev, [job.agentId]: next }));
          if (next.status === 'succeeded') {
            const name = agents?.find((a) => a.id === job.agentId)?.name ?? job.agentId;
            const version = next.version ? ` · ${next.version}` : '';
            setNotice(t('models.local.installSuccess', { name, version }));
            setInstallJobs((prev) => {
              const { [job.agentId]: _, ...rest } = prev;
              return rest;
            });
            void load();
          } else if (next.status === 'failed') {
            const name = agents?.find((a) => a.id === job.agentId)?.name ?? job.agentId;
            setRowFeedback(job.agentId, {
              tone: 'err',
              text: t('models.local.installFailed', { name, err: next.error ?? '' }),
            });
          }
        } catch {
          // 忽略瞬时轮询错误
        }
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [runningKey, agents, load, setRowFeedback, t]);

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
    setRowFeedback(a.id, null);
    try {
      const session = await api<LoginSession>(`/api/local-agents/${a.id}/login`, { method: 'POST' });
      setLogin({ agentName: a.name, session });
    } catch (e: any) {
      setRowFeedback(a.id, { tone: 'err', text: e.message });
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

  async function checkAcpAgent(agent: LocalAgent, testModel: boolean) {
    setBusy(agent.id);
    setError(null);
    setNotice(null);
    setRowFeedback(agent.id, null);
    try {
      const result = await api<{ ok: boolean; modelCheck?: 'passed' | 'failed'; error?: string }>(
        `/api/local-agents/${agent.id}/probe`,
        { method: 'POST', body: { testModel } },
      );
      if (!result.ok) {
        setRowFeedback(agent.id, { tone: 'err', text: t('models.local.acpHandshakeFail', { name: agent.name, err: result.error ?? '' }) });
      } else if (result.modelCheck === 'failed') {
        setRowFeedback(agent.id, { tone: 'err', text: t('models.local.acpModelFail', { name: agent.name, err: result.error ?? '' }) });
      } else {
        setRowFeedback(agent.id, {
          tone: 'ok',
          text: result.modelCheck === 'passed'
            ? t('models.local.acpBothOk', { name: agent.name })
            : t('models.local.acpHandshakeOk', { name: agent.name }),
        });
      }
    } catch (e) {
      setRowFeedback(agent.id, { tone: 'err', text: e instanceof Error ? e.message : t('models.local.acpCheckFail', { name: agent.name }) });
    } finally {
      setBusy(null);
    }
  }

  async function installAgent(agent: LocalAgent) {
    setError(null);
    setNotice(null);
    setRowFeedback(agent.id, null);
    try {
      const job = await api<LocalAgentInstallJob>(`/api/local-agents/${agent.id}/install`, { method: 'POST' });
      setInstallJobs((prev) => ({ ...prev, [agent.id]: job }));
    } catch (e: any) {
      setRowFeedback(agent.id, {
        tone: 'err',
        text: t('models.local.installFailed', { name: agent.name, err: e?.message ?? String(e) }),
      });
    }
  }

  async function copyText(key: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
    } catch {
      // 忽略剪贴板权限异常
    }
  }

  async function logout(a: LocalAgent) {
    if (!await confirmDelete({ title: t('models.local.logoutTitle', { name: a.name }), description: t('models.local.logoutDesc'), confirmLabel: t('models.local.logoutConfirm') })) return;
    setBusy(a.id);
    setError(null);
    setNotice(null);
    setRowFeedback(a.id, null);
    try {
      await api(`/api/local-agents/${a.id}/logout`, { method: 'POST' });
      setNotice(t('models.local.loggedOut', { name: a.name }));
      await load();
    } catch (e: any) {
      setRowFeedback(a.id, { tone: 'err', text: e.message });
    } finally {
      setBusy(null);
    }
  }

  const cliAgents = (agents ?? []).filter((a) => a.id !== 'acp');
  const installedCli = cliAgents.filter((a) => a.installed);
  const notInstalledCli = cliAgents.filter((a) => !a.installed);
  const acpAgent = (agents ?? []).find((a) => a.id === 'acp');

  return (
    <div className="space-y-5">
      {/* 顶部概览 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-xs text-muted">{t('models.local.desc')}</p>
          {agents !== null && (
            <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted">
              {t('models.local.summaryReady', { ready: installedCli.length, total: cliAgents.length })}
            </span>
          )}
        </div>
        <button type="button" className="btn h-8 px-2.5 text-xs" disabled={refreshing} onClick={() => void load()}>
          <RefreshIcon className={`size-3.5 ${refreshing ? 'animate-spin' : ''}`} /> {t('models.local.refreshStatus')}
        </button>
      </div>

      {notice && <div className="rounded-xl bg-accent-soft px-3.5 py-2.5 text-xs font-medium text-accent">{notice}</div>}
      {error && <div className="rounded-xl bg-err/10 px-3.5 py-2.5 text-xs text-err">{error}</div>}

      {agents === null ? (
        <div className="card p-8 text-center text-sm text-muted">{t('models.local.detecting')}</div>
      ) : (
        <>
          {/* 区块一：已安装 */}
          {installedCli.length > 0 && (
            <section className="space-y-2">
              <h2 className="px-0.5 text-xs font-medium text-muted">
                {t('models.local.sectionInstalled')} · {installedCli.length}
              </h2>
              <div className="card divide-y divide-line overflow-hidden">
                {installedCli.map((a) => {
                  const auth = a.auth;
                  const fb = feedback[a.id];
                  const badge = auth?.loggedIn === true
                    ? { dot: 'bg-ok', cls: 'bg-ok/10 text-ok', label: t('models.local.loggedIn') }
                    : auth?.loggedIn === false
                      ? { dot: 'bg-warn', cls: 'bg-warn/10 text-warn', label: t('models.local.notLoggedIn') }
                      : { dot: 'bg-accent', cls: 'bg-accent-soft text-accent', label: t('models.local.ready') };

                  const needCliLogin = auth?.loggedIn === false && !auth.supportsLogin && a.install?.loginCommand;

                  return (
                    <div key={a.id} className="space-y-2.5 px-4 py-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-semibold">{a.name}</span>
                            <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] text-muted">{a.vendor}</span>
                            <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${badge.cls}`}>
                              <span className={`size-1.5 rounded-full ${badge.dot}`} />
                              {badge.label}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-muted">
                            {a.version && (
                              <span className="font-mono text-[11px]" title={a.path ?? a.version}>{a.version}</span>
                            )}
                            {a.models.length > 0 && (
                              <span className="text-muted/80">{t('models.local.modelCount', { n: a.models.length })}</span>
                            )}
                            {auth?.account && (
                              <span className="truncate" title={auth.account}>· {auth.account}</span>
                            )}
                          </div>
                        </div>

                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                          {ACP_PROBEABLE.has(a.id) && isAdmin && (
                            <>
                              <button type="button" className="btn h-8 px-2.5 text-xs" disabled={busy === a.id} onClick={() => void checkAcpAgent(a, false)}>
                                {t('models.local.checkAcp')}
                              </button>
                              <button type="button" className="btn h-8 px-2.5 text-xs" disabled={busy === a.id} onClick={() => void checkAcpAgent(a, true)}>
                                {t('models.local.testDefaultModel')}
                              </button>
                            </>
                          )}

                          {auth?.supportsLogin && isAdmin && (
                            auth.loggedIn ? (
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
                            )
                          )}

                          {auth?.supportsLogin && !isAdmin && auth.loggedIn === false && (
                            <span className="text-xs text-muted">{t('models.local.adminRequired')}</span>
                          )}

                          {a.install?.docsUrl && (
                            <a href={a.install.docsUrl} target="_blank" rel="noreferrer" className="px-1.5 text-xs text-muted hover:text-accent hover:underline">
                              {t('models.local.installDocs')}
                            </a>
                          )}
                        </div>
                      </div>

                      {needCliLogin && a.install?.loginCommand && (
                        <div className="flex items-center gap-2 rounded-lg bg-warn/8 px-3 py-1.5">
                          <span className="shrink-0 text-[11px] font-medium text-warn">{t('models.local.installNextStepLogin')}</span>
                          <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs text-fg/85">
                            {a.install.loginCommand}
                          </code>
                          <button
                            type="button"
                            className="shrink-0 rounded-md px-2 py-0.5 text-[11px] font-medium text-muted transition hover:bg-panel hover:text-fg"
                            onClick={() => void copyText(`login:${a.id}`, a.install!.loginCommand!)}
                          >
                            {copiedKey === `login:${a.id}` ? t('models.local.copiedInstallCmd') : t('models.local.copyInstallCmd')}
                          </button>
                        </div>
                      )}

                      {fb && (
                        <div className={`rounded-lg px-3 py-1.5 text-xs break-all ${fb.tone === 'ok' ? 'bg-ok/10 text-ok' : 'bg-err/10 text-err'}`}>
                          {fb.text}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* 区块二：未安装 */}
          {notInstalledCli.length > 0 && (
            <section className="space-y-2">
              <h2 className="px-0.5 text-xs font-medium text-muted">
                {t('models.local.sectionAvailable')} · {notInstalledCli.length}
              </h2>
              <div className="card divide-y divide-line overflow-hidden">
                {notInstalledCli.map((a) => {
                  const fb = feedback[a.id];
                  const job = installJobs[a.id];
                  const isInstalling = job?.status === 'running';
                  const tailLogs = job?.logs?.slice(-4) ?? [];

                  return (
                    <div key={a.id} className="space-y-2.5 px-4 py-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold">{a.name}</span>
                          <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] text-muted">{a.vendor}</span>
                          {a.install?.docsUrl && (
                            <a href={a.install.docsUrl} target="_blank" rel="noreferrer" className="text-xs text-muted hover:text-accent hover:underline">
                              {t('models.local.installDocs')}
                            </a>
                          )}
                        </div>

                        <div className="flex shrink-0 items-center gap-2">
                          {a.install?.canAutoInstall && isAdmin ? (
                            <button
                              type="button"
                              className="btn-primary h-8 px-3.5 text-xs"
                              disabled={isInstalling}
                              onClick={() => void installAgent(a)}
                            >
                              {isInstalling ? t('models.local.installing') : t('models.local.quickInstall')}
                            </button>
                          ) : a.install?.canAutoInstall && !isAdmin ? (
                            <span className="text-xs text-muted">{t('models.local.installAdminHint')}</span>
                          ) : null}
                        </div>
                      </div>

                      {isInstalling ? (
                        <div className="space-y-1 rounded-lg bg-hover/60 px-3 py-2 font-mono text-[11px] text-muted">
                          <div className="flex items-center gap-1.5 font-sans text-accent">
                            <span className="size-1.5 animate-pulse rounded-full bg-accent" />
                            <span>{t('models.local.installLiveOutput')}</span>
                          </div>
                          {tailLogs.map((line, idx) => (
                            <div key={idx} className="truncate text-[11px] text-muted/90">{line}</div>
                          ))}
                        </div>
                      ) : a.install ? (
                        <div className="flex items-center gap-2 rounded-lg bg-hover/55 px-3 py-1.5">
                          <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs text-fg/85">
                            {a.install.command}
                          </code>
                          <button
                            type="button"
                            className="shrink-0 rounded-md px-2 py-0.5 text-[11px] font-medium text-muted transition hover:bg-panel hover:text-fg"
                            onClick={() => void copyText(`install:${a.id}`, a.install!.command)}
                          >
                            {copiedKey === `install:${a.id}` ? t('models.local.copiedInstallCmd') : t('models.local.copyInstallCmd')}
                          </button>
                        </div>
                      ) : null}

                      {fb && !isInstalling && (
                        <div className={`rounded-lg px-3 py-1.5 text-xs break-all ${fb.tone === 'ok' ? 'bg-ok/10 text-ok' : 'bg-err/10 text-err'}`}>
                          {fb.text}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* 底部轻量提示：自定义 ACP 引擎 */}
          {acpAgent && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line/70 bg-hover/30 px-4 py-3 text-xs text-muted">
              <div className="min-w-0 flex-1">
                <span className="font-medium text-fg">{t('models.local.sectionProtocol')}</span>
                <span className="mx-1.5 text-muted/50">·</span>
                <span>{t('models.local.acpDesc')}</span>
              </div>
              <span className="shrink-0 rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium text-muted">
                {t('models.local.builtinBadge')}
              </span>
            </div>
          )}
        </>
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
