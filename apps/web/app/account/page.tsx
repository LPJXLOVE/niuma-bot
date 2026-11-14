'use client';
import { useEffect, useState } from 'react';
import { PageHeader } from '@/components/shell';
import { PushSettings } from '@/components/push-settings';
import { api, TEAM_ROLE_LABEL, type SessionUser } from '@/lib/api';

export default function AccountPage() {
  const [user, setUser] = useState<SessionUser | null>(null);
  useEffect(() => {
    api<{ user: SessionUser | null }>('/api/auth/state').then((s) => setUser(s.user));
  }, []);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title="账号" />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-lg space-y-4 px-4 py-6">
          <div className="card p-4">
            <div className="label">当前登录</div>
            <div className="font-medium">{user?.email}</div>
            <div className="text-xs text-muted">在当前团队中是 {user ? TEAM_ROLE_LABEL[user.teamRole] : ''}</div>
          </div>
          <PushSettings />
          <PasswordForm />
          <a href="/team" className="card block p-4 transition hover:bg-hover">
            <div className="font-medium">团队成员与设置 →</div>
            <div className="text-xs text-muted">添加成员、调整角色、邮件触发等团队级设置已移到「团队设置」。</div>
          </a>
          <button className="btn-danger w-full" onClick={async () => { await api('/api/auth/logout', { method: 'POST' }); window.location.href = '/login'; }}>退出登录</button>
        </div>
      </div>
    </div>
  );
}

function PasswordForm() {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  return (
    <form className="card space-y-3 p-4" onSubmit={async (e) => {
      e.preventDefault();
      setMsg(null);
      try {
        await api('/api/auth/password', { method: 'POST', body: { current, next } });
        setMsg('✅ 密码已修改');
        setCurrent(''); setNext('');
      } catch (err: any) { setMsg(`❌ ${err.message}`); }
    }}>
      <div className="font-medium">修改密码</div>
      <input className="input" type="password" placeholder="当前密码" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required />
      <input className="input" type="password" placeholder="新密码（至少 8 位）" autoComplete="new-password" minLength={8} value={next} onChange={(e) => setNext(e.target.value)} required />
      {msg && <div className="text-sm">{msg}</div>}
      <button className="btn">保存</button>
    </form>
  );
}

