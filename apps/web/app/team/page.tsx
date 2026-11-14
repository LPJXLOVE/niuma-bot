'use client';
import { useCallback, useEffect, useState } from 'react';
import { MailboxSettings } from '@/components/mailbox-settings';
import { TelegramSettings } from '@/components/telegram-settings';
import { FeishuSettings } from '@/components/feishu-settings';
import { DigestSettings } from '@/components/digest-settings';
import { PageHeader } from '@/components/shell';
import { api, TEAM_ROLE_LABEL, type AuthState, type TeamRole } from '@/lib/api';

interface Member { userId: string; email: string; role: TeamRole; joinedAt: string }

export default function TeamPage() {
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [name, setName] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const load = useCallback(async () => {
    const a = await api<AuthState>('/api/auth/state');
    setAuth(a);
    setName(a.team?.name ?? '');
    setMembers(await api<Member[]>('/api/teams/current/members'));
  }, []);
  useEffect(() => { load(); }, [load]);

  const role = auth?.team?.role;
  const isAdmin = role === 'owner' || role === 'admin';
  const isOwner = role === 'owner';

  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    setMsg(null);
    try { await fn(); if (ok) setMsg(`✅ ${ok}`); await load(); } catch (e: any) { setMsg(`❌ ${e.message}`); }
  };

  if (!auth) return null;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title="团队设置" />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-2xl space-y-4 px-4 py-6">
          <div className="card space-y-3 p-4">
            <div className="label">团队名称</div>
            <div className="flex gap-2">
              <input className="input" value={name} disabled={!isAdmin} onChange={(e) => setName(e.target.value)} />
              {isAdmin && <button className="btn shrink-0" disabled={!name.trim() || name === auth.team?.name} onClick={() => act(() => api('/api/teams/current', { method: 'PATCH', body: { name } }), '已改名')}>保存</button>}
            </div>
            <p className="text-xs text-muted">每个团队完全隔离：Bot、对话、模型服务商、凭据保险箱、邮箱设置和云电脑（文件、浏览器登录状态）都只属于这个团队。</p>
          </div>

          {msg && <div className="text-sm">{msg}</div>}

          <div className="card p-4">
            <div className="mb-2 font-medium">成员（{members.length}）</div>
            <div className="divide-y divide-line">
              {members.map((m) => (
                <div key={m.userId} className="flex items-center gap-3 py-2.5">
                  <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-active text-xs uppercase">{m.email[0]}</div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm">{m.email}{m.userId === auth.user?.id && <span className="text-muted">（我）</span>}</div>
                    <div className="text-xs text-muted">{new Date(m.joinedAt).toLocaleDateString('zh-CN')} 加入</div>
                  </div>
                  {isOwner && m.userId !== auth.user?.id ? (
                    <select className="input w-auto py-1 text-sm" value={m.role} onChange={(e) => act(() => api(`/api/teams/current/members/${m.userId}`, { method: 'PATCH', body: { role: e.target.value } }), '已调整角色')}>
                      {(['owner', 'admin', 'member'] as TeamRole[]).map((r) => <option key={r} value={r}>{TEAM_ROLE_LABEL[r]}</option>)}
                    </select>
                  ) : (
                    <span className="rounded-full bg-hover px-2 py-0.5 text-xs text-muted">{TEAM_ROLE_LABEL[m.role]}</span>
                  )}
                  {isAdmin && m.userId !== auth.user?.id && !(m.role === 'owner' && !isOwner) && (
                    <button className="text-xs text-err" onClick={() => confirm(`把 ${m.email} 移出团队？`) && act(() => api(`/api/teams/current/members/${m.userId}`, { method: 'DELETE' }), '已移除')}>移除</button>
                  )}
                </div>
              ))}
            </div>
          </div>

          {isAdmin && <AddMember isOwner={isOwner} onDone={(t) => { setMsg(`✅ ${t}`); load(); }} />}
          <DigestSettings isAdmin={isAdmin} />
          <FeishuSettings isAdmin={isAdmin} />
          <TelegramSettings isAdmin={isAdmin} />
          {isAdmin && <MailboxSettings />}

          <div className="card space-y-2 p-4">
            <div className="font-medium text-err">危险操作</div>
            <div className="flex flex-wrap gap-2">
              <button className="btn-danger" onClick={() => confirm('退出这个团队？之后需要别人重新邀请才能回来。') && act(async () => { await api(`/api/teams/current/members/${auth.user!.id}`, { method: 'DELETE' }); window.location.href = '/'; })}>退出团队</button>
              {isOwner && (
                <button className="btn-danger" onClick={() => {
                  const typed = prompt(`删除团队会永久删除它的所有 Bot、对话、模型配置、凭据和设置，无法恢复。\n请输入团队名称「${auth.team?.name}」确认：`);
                  if (typed === auth.team?.name) act(async () => { await api('/api/teams/current', { method: 'DELETE' }); window.location.href = '/'; });
                }}>删除团队</button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function AddMember({ isOwner, onDone }: { isOwner: boolean; onDone: (msg: string) => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<'member' | 'admin'>('member');
  const [error, setError] = useState<string | null>(null);
  return (
    <form className="card space-y-3 p-4" onSubmit={async (e) => {
      e.preventDefault();
      setError(null);
      try {
        const r = await api<{ created: boolean }>('/api/teams/current/members', { method: 'POST', body: { email, password: password || undefined, role } });
        onDone(r.created ? `已创建账号 ${email} 并加入团队，请把初始密码告诉对方` : `${email} 已加入团队`);
        setEmail(''); setPassword('');
      } catch (err: any) { setError(err.message); }
    }}>
      <div className="font-medium">添加成员</div>
      <p className="text-xs text-muted">已有账号的人直接输入邮箱即可；新账号需要设置一个初始密码，对方登录后可以自己修改。</p>
      <div className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
        <input className="input" type="email" placeholder="邮箱" value={email} onChange={(e) => setEmail(e.target.value)} required />
        <input className="input" type="password" placeholder="初始密码（新账号才需要）" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        <select className="input w-auto" value={role} onChange={(e) => setRole(e.target.value as 'member' | 'admin')}>
          <option value="member">成员</option>
          {isOwner && <option value="admin">管理员</option>}
        </select>
      </div>
      {error && <div className="text-sm text-err">{error}</div>}
      <button className="btn">添加</button>
    </form>
  );
}
