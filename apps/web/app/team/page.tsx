'use client';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import { useCallback, useEffect, useState } from 'react';
import { TeamAvatar } from '@/components/avatar';
import { MailboxSettings } from '@/components/mailbox-settings';
import { TelegramSettings } from '@/components/telegram-settings';
import { FeishuSettings } from '@/components/feishu-settings';
import { SlackSettings } from '@/components/slack-settings';
import { ImessageSettings } from '@/components/imessage-settings';
import { DigestSettings } from '@/components/digest-settings';
import { PageHeader } from '@/components/shell';
import { api, MEMORY_KIND_LABEL, TEAM_ROLE_LABEL, type AuthState, type MemoryKind, type TeamRole } from '@/lib/api';

interface Member { userId: string; email: string; role: TeamRole; joinedAt: string }
interface TeamMemory { id: string; content: string; kind: MemoryKind | null; title: string | null; createdAt: string; updatedAt: string }

const TEAM_TABS = ['成员', '共享记忆', '消息渠道', '邮箱', '每日简报', '团队'] as const;
type TeamTab = (typeof TEAM_TABS)[number];

export default function TeamPage() {
  const confirmDelete = useDeleteConfirmation();
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [name, setName] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [tab, setTabState] = useState<TeamTab>('成员');
  // 页签记在地址栏，刷新和分享链接都能回到同一个页签
  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get('tab');
    if (t && (TEAM_TABS as readonly string[]).includes(t)) setTabState(t as TeamTab);
  }, []);
  const setTab = (t: TeamTab) => {
    setTabState(t);
    const u = new URL(window.location.href);
    u.searchParams.set('tab', t);
    window.history.replaceState(null, '', u.toString());
  };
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
        <div className="mx-auto max-w-2xl space-y-5 px-4 py-6">
          <div className="flex items-center gap-3">
            {auth.team && <TeamAvatar id={auth.team.id} size={46} />}
            <div className="min-w-0">
              <h1 className="text-lg font-semibold">{auth.team?.name}</h1>
              <div className="text-xs text-muted">{members.length} 位成员 · 你是{role ? TEAM_ROLE_LABEL[role] : ''}</div>
            </div>
          </div>
          <div className="-mx-4 overflow-x-auto px-4">
            <div className="flex w-fit gap-1 rounded-full bg-hover p-1">
              {TEAM_TABS.map((t) => (
                <button key={t} onClick={() => setTab(t)} className={`shrink-0 rounded-full px-3.5 py-1.5 text-sm transition ${tab === t ? 'bg-panel font-medium shadow-soft' : 'text-muted hover:text-fg'}`}>{t}</button>
              ))}
            </div>
          </div>
          {msg && <div className={`rounded-lg px-3 py-2 text-sm ${msg.startsWith('❌') ? 'bg-err/10 text-err' : 'bg-accent-soft text-accent'}`}>{msg.replace(/^[✅❌] /, '')}</div>}

          {tab === '成员' && (
            <>
              <div className="card divide-y divide-line px-4">
                {members.map((m) => (
                  <div key={m.userId} className="flex items-center gap-3 py-3">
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
                      <button className="text-xs text-muted hover:text-err" onClick={async () => {
                        if (await confirmDelete({ title: `把 ${m.email} 移出团队？`, confirmLabel: '移除' })) {
                          await act(() => api(`/api/teams/current/members/${m.userId}`, { method: 'DELETE' }), '已移除');
                        }
                      }}>移除</button>
                    )}
                  </div>
                ))}
              </div>
              {isAdmin && <AddMember isOwner={isOwner} onDone={(t) => { setMsg(`✅ ${t}`); load(); }} />}
            </>
          )}

          {tab === '共享记忆' && <TeamMemoriesPanel />}
          {tab === '消息渠道' && <Channels isAdmin={isAdmin} />}
          {tab === '邮箱' && (isAdmin ? <div className="card space-y-3 p-4"><p className="text-xs text-muted">用于「收到邮件时」的定时任务，以及每个 Bot 的专属邮箱。密码填授权码 / 应用专用密码。</p><MailboxSettings embedded /></div> : <p className="text-sm text-muted">只有管理员可以设置团队邮箱。</p>)}
          {tab === '每日简报' && <div className="card space-y-3 p-4"><p className="text-xs text-muted">主 Bot 每天汇总各个 Bot 做完了什么、哪里失败、哪些在等你确认。不消耗模型用量。</p><DigestSettings isAdmin={isAdmin} embedded /></div>}

          {tab === '团队' && (
            <>
              <div className="card space-y-2 p-4">
                <div className="label">团队名称</div>
                <div className="flex gap-2">
                  <input className="input" value={name} disabled={!isAdmin} onChange={(e) => setName(e.target.value)} />
                  {isAdmin && <button className="btn shrink-0" disabled={!name.trim() || name === auth.team?.name} onClick={() => act(() => api('/api/teams/current', { method: 'PATCH', body: { name } }), '已改名')}>保存</button>}
                </div>
                <p className="text-xs text-muted">Bot、对话、模型、保险箱、云电脑都只属于这个团队。</p>
              </div>
              <div className="card space-y-3 border-err/30 p-4">
                <div className="font-semibold text-err">危险操作</div>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="text-sm"><div className="font-medium">退出团队</div><div className="text-xs text-muted">之后需要别人重新邀请才能回来</div></div>
                  <button className="btn-danger" onClick={() => confirm('退出这个团队？') && act(async () => { await api(`/api/teams/current/members/${auth.user!.id}`, { method: 'DELETE' }); window.location.href = '/'; })}>退出</button>
                </div>
                {isOwner && (
                  <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
                    <div className="text-sm"><div className="font-medium">删除团队</div><div className="text-xs text-muted">所有 Bot、对话、模型配置、凭据和设置一并删除，无法恢复</div></div>
                    <button className="btn-danger" onClick={async () => {
                      if (!auth.team || !await confirmDelete({
                        title: '删除团队？',
                        description: '所有 Bot、对话、模型配置、凭据和设置会一并删除，此操作无法恢复。',
                        matchText: auth.team.name,
                      })) return;
                      await act(async () => { await api('/api/teams/current', { method: 'DELETE' }); window.location.href = '/'; });
                    }}>删除</button>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------- 消息渠道：统一的一行一个，点开设置 ----------------

type ChannelId = 'feishu' | 'slack' | 'telegram' | 'imessage';
interface ChannelStatus { state: 'on' | 'off' | 'warn'; text: string }
const CHANNELS: { id: ChannelId; name: string; desc: string; color: string }[] = [
  { id: 'feishu', name: '飞书', desc: '单聊派活、群里 @它，卡片按钮审批', color: '#3370ff' },
  { id: 'slack', name: 'Slack', desc: '私聊派活、频道里 @它，按钮审批', color: '#611f69' },
  { id: 'telegram', name: 'Telegram', desc: '发文字、图片、文件，按钮审批', color: '#229ed9' },
  { id: 'imessage', name: 'iMessage', desc: '用手机发消息，回复「允许」审批', color: '#34c759' },
];

async function channelStatus(id: ChannelId): Promise<ChannelStatus> {
  try {
    if (id === 'feishu') {
      const s = await api<any>('/api/feishu');
      if (!s.configured) return { state: 'off', text: '未连接' };
      return s.lastError || s.connection?.error ? { state: 'warn', text: '需要处理' } : { state: 'on', text: s.connection?.connected === false ? '连接中' : '已连接' };
    }
    if (id === 'slack') {
      const s = await api<any>('/api/slack');
      if (!s.configured) return { state: 'off', text: '未连接' };
      return s.lastError ? { state: 'warn', text: '需要处理' } : { state: 'on', text: s.connected ? '已连接' : '连接中' };
    }
    if (id === 'telegram') {
      const s = await api<any>('/api/telegram');
      if (!s.configured) return { state: 'off', text: '未连接' };
      return s.lastError ? { state: 'warn', text: '需要处理' } : { state: 'on', text: `@${s.botUsername ?? ''}` };
    }
    const s = await api<any>('/api/imessage');
    if (!s.supported) return { state: 'off', text: '仅 macOS' };
    if (!s.enabled) return { state: 'off', text: '未开启' };
    return s.readable ? { state: 'on', text: `已开启 · ${s.links?.length ?? 0} 人绑定` } : { state: 'warn', text: '缺少权限' };
  } catch {
    return { state: 'off', text: '—' };
  }
}

function Channels({ isAdmin }: { isAdmin: boolean }) {
  const [open, setOpen] = useState<ChannelId | null>(null);
  const [status, setStatus] = useState<Partial<Record<ChannelId, ChannelStatus>>>({});
  const refresh = useCallback(() => {
    for (const c of CHANNELS) channelStatus(c.id).then((st) => setStatus((s) => ({ ...s, [c.id]: st })));
  }, []);
  useEffect(() => { refresh(); }, [refresh]);
  const dot = { on: 'bg-ok', off: 'bg-muted/40', warn: 'bg-warn' } as const;
  return (
    <div className="card divide-y divide-line">
      {CHANNELS.map((c) => {
        const st = status[c.id];
        const isOpen = open === c.id;
        return (
          <div key={c.id}>
            <button className="flex w-full items-center gap-3 px-4 py-3 text-left transition hover:bg-hover" onClick={() => { setOpen(isOpen ? null : c.id); if (isOpen) refresh(); }} aria-expanded={isOpen}>
              <span className="flex size-9 shrink-0 items-center justify-center rounded-xl text-sm font-semibold text-white" style={{ background: c.color }}>{c.name[0]}</span>
              <span className="min-w-0 flex-1">
                <span className="block font-medium">{c.name}</span>
                <span className="block truncate text-xs text-muted">{c.desc}</span>
              </span>
              {st && (
                <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted">
                  <span className={`size-2 rounded-full ${dot[st.state]}`} />
                  {st.text}
                </span>
              )}
              <span className={`shrink-0 text-muted transition ${isOpen ? 'rotate-90' : ''}`}>›</span>
            </button>
            {isOpen && (
              <div className="border-t border-line bg-bg/40 px-4 py-4">
                {c.id === 'feishu' && <FeishuSettings isAdmin={isAdmin} embedded />}
                {c.id === 'slack' && <SlackSettings isAdmin={isAdmin} embedded />}
                {c.id === 'telegram' && <TelegramSettings isAdmin={isAdmin} embedded />}
                {c.id === 'imessage' && <ImessageSettings isAdmin={isAdmin} embedded />}
              </div>
            )}
          </div>
        );
      })}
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
      <p className="text-xs text-muted">新账号需要初始密码，对方登录后可以修改</p>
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

function TeamMemoriesPanel() {
  const [list, setList] = useState<TeamMemory[]>([]);
  const [text, setText] = useState('');
  const [kind, setKind] = useState<MemoryKind | ''>('user');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState('');
  const [editKind, setEditKind] = useState<MemoryKind | ''>('');
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    api<TeamMemory[]>('/api/team-memories').then(setList).catch(() => {});
  }, []);
  useEffect(() => { load(); }, [load]);

  async function add() {
    if (!text.trim()) return;
    setError(null);
    try {
      await api('/api/team-memories', { method: 'POST', body: { content: text.trim(), ...(kind ? { kind } : {}) } });
      setText('');
      load();
    } catch (e: any) {
      setError(e?.message ?? '添加失败');
    }
  }

  async function saveEdit(id: string) {
    if (!editText.trim()) return;
    setError(null);
    try {
      await api(`/api/team-memories/${id}`, { method: 'PATCH', body: { content: editText.trim(), kind: editKind || null } });
      setEditingId(null);
      load();
    } catch (e: any) {
      setError(e?.message ?? '保存失败');
    }
  }

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted">
        全团队所有 Bot 自动共享且只读（如你的身份偏好、品牌调性、通用输出规范、公共资料路径）。新创建的 Bot 第一秒就能记住这些共识，Bot 无法自行改写。
      </p>
      <div className="flex flex-wrap gap-2">
        <select className="input w-auto shrink-0" value={kind} onChange={(e) => setKind(e.target.value as MemoryKind | '')} title="记忆类型">
          <option value="">不分类</option>
          {(Object.keys(MEMORY_KIND_LABEL) as MemoryKind[]).map((k) => (
            <option key={k} value={k}>{MEMORY_KIND_LABEL[k]}</option>
          ))}
        </select>
        <input
          className="input min-w-0 flex-1"
          placeholder="例如：所有对外文案和报告结论先行，用简洁中文，不要堆砌空话"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && void add()}
        />
        <button className="btn-primary shrink-0" disabled={!text.trim()} onClick={() => void add()}>添加</button>
      </div>
      {error && <div className="text-sm text-err">{error}</div>}
      {list.length === 0 ? (
        <div className="card p-6 text-center text-sm text-muted">暂无团队共享记忆。也可以在任意 Bot 的「设置 → 记忆」里点击「共享给全员」一键提升。</div>
      ) : (
        <div className="space-y-2">
          {list.map((m) => (
            <div key={m.id} className="card p-3">
              {editingId === m.id ? (
                <div className="space-y-2">
                  <div className="flex gap-2">
                    <select className="input w-auto shrink-0 text-sm" value={editKind} onChange={(e) => setEditKind(e.target.value as MemoryKind | '')}>
                      <option value="">不分类</option>
                      {(Object.keys(MEMORY_KIND_LABEL) as MemoryKind[]).map((k) => (
                        <option key={k} value={k}>{MEMORY_KIND_LABEL[k]}</option>
                      ))}
                    </select>
                    <input className="input flex-1 text-sm" value={editText} onChange={(e) => setEditText(e.target.value)} />
                  </div>
                  <div className="flex gap-2">
                    <button className="btn-primary h-7 px-3 text-xs" onClick={() => void saveEdit(m.id)}>保存</button>
                    <button className="btn h-7 px-3 text-xs" onClick={() => setEditingId(null)}>取消</button>
                  </div>
                </div>
              ) : (
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1 whitespace-pre-wrap text-sm">
                    {m.kind && <span className="mr-1.5 rounded-full bg-hover px-2 py-0.5 align-middle text-[11px] font-medium text-muted">{MEMORY_KIND_LABEL[m.kind]}</span>}
                    {m.content}
                  </div>
                  <button
                    className="shrink-0 text-xs text-muted hover:text-fg"
                    onClick={() => { setEditingId(m.id); setEditText(m.content); setEditKind(m.kind ?? ''); }}
                  >
                    编辑
                  </button>
                  <button
                    className="shrink-0 text-xs text-muted hover:text-err"
                    onClick={async () => { await api(`/api/team-memories/${m.id}`, { method: 'DELETE' }); load(); }}
                  >
                    删除
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
