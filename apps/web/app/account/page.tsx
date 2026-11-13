'use client';
import { useEffect, useState } from 'react';
import { MailboxSettings } from '@/components/mailbox-settings';
import { PageHeader } from '@/components/shell';
import { api, type SessionUser } from '@/lib/api';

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
            <div className="text-xs text-muted">{user?.role === 'owner' ? '管理员' : '成员'}</div>
          </div>
          <PasswordForm />
          {user?.role === 'owner' && <AddMember />}
          {user?.role === 'owner' && <MailboxSettings />}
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

function AddMember() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  return (
    <form className="card space-y-3 p-4" onSubmit={async (e) => {
      e.preventDefault();
      setMsg(null);
      try {
        await api('/api/users', { method: 'POST', body: { email, password } });
        setMsg(`✅ 已添加 ${email}，请把初始密码告诉对方`);
        setEmail(''); setPassword('');
      } catch (err: any) { setMsg(`❌ ${err.message}`); }
    }}>
      <div className="font-medium">添加成员</div>
      <p className="text-xs text-muted">成员和你共享同一个团队：所有 Bot、对话和云电脑。</p>
      <input className="input" type="email" placeholder="邮箱" value={email} onChange={(e) => setEmail(e.target.value)} required />
      <input className="input" type="password" placeholder="初始密码（至少 8 位）" autoComplete="new-password" minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} required />
      {msg && <div className="text-sm">{msg}</div>}
      <button className="btn">添加</button>
    </form>
  );
}
