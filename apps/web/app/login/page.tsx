'use client';
import { useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import { api } from '@/lib/api';

export default function LoginPage() {
  return (
    <Suspense>
      <Login />
    </Suspense>
  );
}

function Login() {
  const params = useSearchParams();
  const [state, setState] = useState<{ needsSetup: boolean } | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [teamName, setTeamName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<{ needsSetup: boolean; user: unknown }>('/api/auth/state')
      .then((s) => (s.user ? go() : setState(s)))
      .catch((e) => setError(`无法连接服务：${e.message}`));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function go() {
    const next = params.get('next');
    window.location.href = next && next.startsWith('/') && !next.startsWith('//') ? next : '/';
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (state?.needsSetup && password !== confirm) return setError('两次输入的密码不一致');
    setBusy(true);
    try {
      await api(state?.needsSetup ? '/api/auth/setup' : '/api/auth/login', { method: 'POST', body: state?.needsSetup ? { email, password, teamName: teamName || undefined } : { email, password } });
      go();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-dvh items-center justify-center bg-sidebar p-4 pt-[max(1rem,env(safe-area-inset-top))] pr-[max(1rem,env(safe-area-inset-right))] pb-[max(1rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))]">
      <form onSubmit={submit} className="w-full max-w-sm rounded-3xl border border-line bg-panel p-7 shadow-soft">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/logo.png" alt="" className="mx-auto size-14 rounded-2xl" />
        <h1 className="mt-4 text-center text-xl font-semibold">{state?.needsSetup ? '创建管理员账号' : '登录 Niuma Bot'}</h1>
        <p className="mt-1 text-center text-sm text-muted">{state?.needsSetup ? '第一次使用：这个账号将拥有全部权限' : '你的 AI 团队在等你'}</p>
        <div className="mt-6 space-y-3">
          <label className="block">
            <span className="label">邮箱</span>
            <input className="input" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <label className="block">
            <span className="label">密码{state?.needsSetup && '（至少 8 位）'}</span>
            <input className="input" type="password" autoComplete={state?.needsSetup ? 'new-password' : 'current-password'} required minLength={state?.needsSetup ? 8 : 1} value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
          {state?.needsSetup && (
            <label className="block">
              <span className="label">团队名称（可选）</span>
              <input className="input" placeholder="我的团队" value={teamName} onChange={(e) => setTeamName(e.target.value)} />
            </label>
          )}
          {state?.needsSetup && (
            <label className="block">
              <span className="label">再输一次密码</span>
              <input className="input" type="password" autoComplete="new-password" required value={confirm} onChange={(e) => setConfirm(e.target.value)} />
            </label>
          )}
        </div>
        {error && <div className="mt-3 rounded-xl bg-err/10 px-3 py-2 text-sm text-err">{error}</div>}
        <button className="btn-primary mt-5 w-full py-2.5" disabled={busy || !state}>
          {busy ? '请稍候…' : state?.needsSetup ? '创建并进入' : '登录'}
        </button>
      </form>
    </div>
  );
}
