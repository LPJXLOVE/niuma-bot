'use client';
import { useCallback, useEffect, useState } from 'react';
import { Dialog } from '@/components/dialog';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import { RefreshIcon } from '@/components/icons';
import { api, type LocalAgent, type LocalAgentAuth } from '@/lib/api';

interface LoginSession {
  sessionId: string;
  agentId: 'codex' | 'claude-code';
  status: 'pending' | 'succeeded' | 'failed' | 'cancelled';
  authUrl: string | null;
  error: string | null;
  auth?: LocalAgentAuth;
}

export function LocalAgentsTab({ isAdmin, onCount }: { isAdmin: boolean; onCount?: (n: number) => void }) {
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
          setNotice(`${login.agentName} 登录成功`);
          void load();
          setTimeout(() => setLogin((cur) => (cur?.session.sessionId === id ? null : cur)), 900);
        }
      } catch {
        // 忽略瞬时轮询错误
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [login, load]);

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

  async function checkDeepSeek(testModel: boolean) {
    setBusy('deepseek-harness');
    setError(null);
    setNotice(null);
    try {
      const result = await api<{ ok: boolean; modelCheck?: 'passed' | 'failed'; error?: string }>(
        '/api/local-agents/deepseek-harness/probe',
        { method: 'POST', body: { testModel } },
      );
      if (!result.ok) setError(`DeepSeek Harness ACP 握手失败。 ${result.error ?? ''}`);
      else if (result.modelCheck === 'failed') setError(`ACP 握手成功，默认模型调用失败。 ${result.error ?? ''}`);
      else setNotice(result.modelCheck === 'passed' ? 'DeepSeek Harness ACP 握手和默认模型调用成功。' : 'DeepSeek Harness ACP 握手成功。');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'DeepSeek Harness 检测失败');
    } finally {
      setBusy(null);
    }
  }

  async function logout(a: LocalAgent) {
    if (!await confirmDelete({ title: `退出 ${a.name} 登录？`, description: '将清除本机 CLI 的登录态，使用该引擎的 Bot 需重新登录后才能运行。', confirmLabel: '退出登录' })) return;
    setBusy(a.id);
    setError(null);
    setNotice(null);
    try {
      await api(`/api/local-agents/${a.id}/logout`, { method: 'POST' });
      setNotice(`已退出 ${a.name} 登录`);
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
          直接调用本机官方 CLI，凭据由官方 CLI 自行保管，Niuma Bot 不存储任何 OAuth Token。
        </p>
        <button type="button" className="btn h-8 px-2.5 text-xs" onClick={() => void load()}>
          <RefreshIcon className="size-3.5" /> 刷新状态
        </button>
      </div>

      {notice && <div className="rounded-xl bg-accent-soft px-3.5 py-2 text-xs text-accent">{notice}</div>}
      {error && <div className="rounded-xl bg-err/10 px-3.5 py-2 text-xs text-err">{error}</div>}

      {agents === null ? (
        <div className="card p-6 text-center text-sm text-muted">正在检测本机引擎…</div>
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
              ? '未安装'
              : auth?.loggedIn === true
                ? `已登录${auth.account ? ` · ${auth.account}` : ''}`
                : auth?.loggedIn === false
                  ? '未登录'
                  : auth?.account ?? '已就绪';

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
                      <span className="shrink-0 text-muted/70">· {a.models.length} 个模型</span>
                    )}
                  </div>
                </div>

                {a.id === 'deepseek-harness' && a.installed && isAdmin && (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button type="button" className="btn h-8 px-2.5 text-xs" disabled={busy === a.id} onClick={() => void checkDeepSeek(false)}>
                      检测 ACP
                    </button>
                    <button type="button" className="btn h-8 px-2.5 text-xs" disabled={busy === a.id} onClick={() => void checkDeepSeek(true)}>
                      测试默认模型
                    </button>
                  </div>
                )}

                {a.installed && auth?.supportsLogin && isAdmin && (
                  <div className="flex shrink-0 items-center gap-1.5">
                    {auth.loggedIn ? (
                      <>
                        <button type="button" className="btn h-8 px-2.5 text-xs" disabled={busy === a.id} onClick={() => void startLogin(a)}>
                          切换账号
                        </button>
                        <button type="button" className="btn h-8 px-2.5 text-xs hover:text-err" disabled={busy === a.id} onClick={() => void logout(a)}>
                          退出
                        </button>
                      </>
                    ) : (
                      <button type="button" className="btn-primary h-8 px-3 text-xs" disabled={busy === a.id} onClick={() => void startLogin(a)}>
                        {busy === a.id ? '启动中…' : '去登录'}
                      </button>
                    )}
                  </div>
                )}

                {a.installed && auth?.supportsLogin && !isAdmin && auth.loggedIn === false && (
                  <span className="text-xs text-muted">需管理员登录</span>
                )}
              </div>
            );
          })}
        </div>
      )}

      {login && (
        <Dialog
          title={`登录 ${login.agentName}`}
          description="已拉起官方 CLI 登录流程，请在弹出的浏览器页面中完成授权。"
          onClose={() => void cancelLogin()}
          footer={
            login.session.status === 'pending' ? (
              <button type="button" className="btn" onClick={() => void cancelLogin()}>取消</button>
            ) : (
              <button type="button" className="btn-primary" onClick={() => setLogin(null)}>完成</button>
            )
          }
        >
          <div className="space-y-3 text-sm">
            {login.session.status === 'pending' && (
              <>
                <div className="flex items-center gap-2.5 rounded-xl bg-hover/50 px-3.5 py-3 text-xs text-muted">
                  <span className="size-2 animate-pulse rounded-full bg-accent" />
                  <span>正在等待浏览器授权完成…</span>
                </div>
                {login.session.authUrl && (
                  <div className="space-y-1.5 rounded-xl border border-line p-3 text-xs">
                    <div className="text-muted">如果浏览器没有自动打开，请点击下方官方链接：</div>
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
                ✓ 登录成功{login.session.auth?.account ? `（${login.session.auth.account}）` : ''}
              </div>
            )}
            {login.session.status === 'failed' && (
              <div className="rounded-xl bg-err/10 px-3.5 py-3 text-xs text-err">
                {login.session.error ?? '登录失败，请重试'}
              </div>
            )}
          </div>
        </Dialog>
      )}
    </div>
  );
}
