'use client';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import { Dialog } from '@/components/dialog';
import { PlusIcon } from '@/components/icons';
import { useCallback, useEffect, useState } from 'react';
import { TeamAvatar } from '@/components/avatar';
import { BrandIcon } from '@/components/brand-icons';
import { BrowserExtensionSettings } from '@/components/browser-extension-settings';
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

const TEAM_TABS = ['成员', '共享记忆', '消息渠道', '浏览器扩展', '邮箱', '每日简报', '团队'] as const;
type TeamTab = (typeof TEAM_TABS)[number];

export default function TeamPage() {
  const confirmDelete = useDeleteConfirmation();
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [name, setName] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [tab, setTabState] = useState<TeamTab>('成员');
  const [addingMember, setAddingMember] = useState(false);

  // 页签记在地址栏，刷新和分享链接都能回到同一个页签
  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get('tab');
    if (t && (TEAM_TABS as readonly string[]).includes(t)) setTabState(t as TeamTab);
  }, []);
  const setTab = (t: TeamTab) => {
    setTabState(t);
    setMsg(null);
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
    try { await fn(); if (ok) setMsg({ ok: true, text: ok }); await load(); } catch (e: any) { setMsg({ ok: false, text: e.message }); }
  };

  if (!auth) return null;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title="团队设置" />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-2xl space-y-5 px-4 py-6">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              {auth.team && <TeamAvatar id={auth.team.id} size={42} />}
              <div className="min-w-0">
                <h1 className="truncate text-lg font-semibold">{auth.team?.name}</h1>
                <div className="text-xs text-muted">{members.length} 位成员 · {role ? TEAM_ROLE_LABEL[role] : ''}</div>
              </div>
            </div>
            {tab === '成员' && isAdmin && (
              <button type="button" className="btn-primary h-8 shrink-0 px-3 text-xs" onClick={() => setAddingMember(true)}>
                <PlusIcon className="size-3.5" /> 添加成员
              </button>
            )}
          </div>

          <div className="-mx-4 overflow-x-auto px-4">
            <div className="flex w-fit gap-1 rounded-full bg-hover p-1">
              {TEAM_TABS.map((t) => (
                <button
                  key={t}
                  onClick={() => setTab(t)}
                  className={`flex shrink-0 items-center gap-1.5 rounded-full px-3.5 py-1.5 text-sm transition ${tab === t ? 'bg-panel font-medium shadow-soft' : 'text-muted hover:text-fg'}`}
                >
                  {t}
                  {t === '成员' && <span className="rounded-full bg-fg/8 px-1.5 text-[11px] tabular-nums text-muted">{members.length}</span>}
                </button>
              ))}
            </div>
          </div>

          {msg && (
            <div className={`rounded-xl px-3.5 py-2 text-xs ${msg.ok ? 'bg-accent-soft text-accent' : 'bg-err/10 text-err'}`}>
              {msg.text}
            </div>
          )}

          {tab === '成员' && (
            <>
              {isAdmin && <DesktopInvite teamName={auth.team?.name} />}
              <div className="card divide-y divide-line overflow-hidden">
                {members.map((m) => (
                  <div key={m.userId} className="group/row flex items-center gap-3 px-4 py-3 transition hover:bg-hover/30">
                    <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-active text-xs font-medium uppercase">{m.email[0]}</div>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm">
                        {m.email}
                        {m.userId === auth.user?.id && <span className="ml-1 text-xs text-muted">（我）</span>}
                      </div>
                      <div className="text-[11px] text-muted">{new Date(m.joinedAt).toLocaleDateString('zh-CN')} 加入</div>
                    </div>
                    {isOwner && m.userId !== auth.user?.id ? (
                      <select
                        className="input h-8 w-auto py-0 text-xs"
                        value={m.role}
                        onChange={(e) => act(() => api(`/api/teams/current/members/${m.userId}`, { method: 'PATCH', body: { role: e.target.value } }), '已更新成员角色')}
                      >
                        {(['owner', 'admin', 'member'] as TeamRole[]).map((r) => <option key={r} value={r}>{TEAM_ROLE_LABEL[r]}</option>)}
                      </select>
                    ) : (
                      <span className="rounded-full bg-hover px-2 py-0.5 text-xs text-muted">{TEAM_ROLE_LABEL[m.role]}</span>
                    )}
                    {isAdmin && m.userId !== auth.user?.id && !(m.role === 'owner' && !isOwner) && (
                      <button
                        className="text-xs text-muted opacity-65 transition hover:text-err group-hover/row:opacity-100"
                        onClick={async () => {
                          if (await confirmDelete({ title: `移除成员 ${m.email}？`, confirmLabel: '移除' })) {
                            await act(() => api(`/api/teams/current/members/${m.userId}`, { method: 'DELETE' }), '已移除成员');
                          }
                        }}
                      >
                        移除
                      </button>
                    )}
                  </div>
                ))}
              </div>
              {addingMember && isAdmin && (
                <AddMemberDialog
                  isOwner={isOwner}
                  onClose={() => setAddingMember(false)}
                  onDone={(text) => { setAddingMember(false); setMsg({ ok: true, text }); load(); }}
                />
              )}
            </>
          )}

          {tab === '共享记忆' && <TeamMemoriesPanel />}
          {tab === '消息渠道' && <Channels isAdmin={isAdmin} />}
          {tab === '浏览器扩展' && (isAdmin ? <BrowserExtensionSettings /> : <div className="card p-4 text-sm text-muted">只有团队管理员可以配对浏览器扩展。</div>)}
          {tab === '邮箱' && (
            isAdmin ? (
              <div className="card space-y-3 p-4 sm:p-5">
                <p className="text-xs text-muted">用于邮件触发任务及 Bot 专属邮箱，密码请填写授权码或应用专用密码。</p>
                <MailboxSettings embedded />
              </div>
            ) : (
              <div className="card p-5 text-center text-sm text-muted">仅管理员可配置团队邮箱</div>
            )
          )}
          {tab === '每日简报' && (
            <div className="card space-y-3 p-4 sm:p-5">
              <p className="text-xs text-muted">主 Bot 每日汇总各 Bot 的完成情况、失败记录与待确认项，不消耗模型额度。</p>
              <DigestSettings isAdmin={isAdmin} embedded />
            </div>
          )}

          {tab === '团队' && (
            <>
              <div className="card space-y-2.5 p-4 sm:p-5">
                <div className="label">团队名称</div>
                <div className="flex gap-2">
                  <input className="input" value={name} disabled={!isAdmin} onChange={(e) => setName(e.target.value)} />
                  {isAdmin && (
                    <button
                      className="btn-primary shrink-0 px-3.5 text-xs"
                      disabled={!name.trim() || name === auth.team?.name}
                      onClick={() => act(() => api('/api/teams/current', { method: 'PATCH', body: { name } }), '团队名称已更新')}
                    >
                      保存
                    </button>
                  )}
                </div>
                <p className="text-xs text-muted">Bot、对话、模型、凭据与云电脑均归属当前团队。</p>
              </div>
              <div className="card space-y-3 border-err/25 p-4 sm:p-5">
                <div className="text-sm font-semibold text-err">危险操作</div>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="text-sm">
                    <div className="font-medium">退出团队</div>
                    <div className="text-xs text-muted">退出后需管理员重新邀请方可加入</div>
                  </div>
                  <button
                    className="btn-danger h-8 px-3 text-xs"
                    onClick={async () => {
                      if (!await confirmDelete({ title: `退出「${auth.team?.name}」？`, description: '退出后需管理员重新邀请才能再次加入。', confirmLabel: '退出' })) return;
                      await act(async () => { await api(`/api/teams/current/members/${auth.user!.id}`, { method: 'DELETE' }); window.location.href = '/'; });
                    }}
                  >
                    退出
                  </button>
                </div>
                {isOwner && (
                  <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
                    <div className="text-sm">
                      <div className="font-medium">删除团队</div>
                      <div className="text-xs text-muted">永久删除所有 Bot、对话、模型配置、凭据和设置，无法恢复</div>
                    </div>
                    <button
                      className="btn-danger h-8 px-3 text-xs"
                      onClick={async () => {
                        if (!auth.team || !await confirmDelete({
                          title: '删除团队？',
                          description: '所有 Bot、对话、模型配置、凭据和设置将永久删除，无法恢复。',
                          matchText: auth.team.name,
                        })) return;
                        await act(async () => { await api('/api/teams/current', { method: 'DELETE' }); window.location.href = '/'; });
                      }}
                    >
                      删除
                    </button>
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
  { id: 'feishu', name: '飞书', desc: '私聊与群聊 @ 调用，支持卡片审批', color: '#3370ff' },
  { id: 'slack', name: 'Slack', desc: '私聊与频道 @ 调用，支持按钮审批', color: '#611f69' },
  { id: 'telegram', name: 'Telegram', desc: '收发消息、图片与文件，支持按钮审批', color: '#229ed9' },
  { id: 'imessage', name: 'iMessage', desc: '通过短信交互，回复「允许」即可审批', color: '#34c759' },
];

async function channelStatus(id: ChannelId): Promise<ChannelStatus> {
  try {
    if (id === 'feishu') {
      const s = await api<any>('/api/feishu');
      if (!s.configured) return { state: 'off', text: '未连接' };
      return s.lastError || s.connection?.error ? { state: 'warn', text: '需处理' } : { state: 'on', text: s.connection?.connected === false ? '连接中' : '已连接' };
    }
    if (id === 'slack') {
      const s = await api<any>('/api/slack');
      if (!s.configured) return { state: 'off', text: '未连接' };
      return s.lastError ? { state: 'warn', text: '需处理' } : { state: 'on', text: s.connected ? '已连接' : '连接中' };
    }
    if (id === 'telegram') {
      const s = await api<any>('/api/telegram');
      if (!s.configured) return { state: 'off', text: '未连接' };
      return s.lastError ? { state: 'warn', text: '需处理' } : { state: 'on', text: `@${s.botUsername ?? ''}` };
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
    <div className="card divide-y divide-line overflow-hidden">
      {CHANNELS.map((c) => {
        const st = status[c.id];
        const isOpen = open === c.id;
        return (
          <div key={c.id}>
            <button className="flex w-full items-center gap-3 px-4 py-3 text-left transition hover:bg-hover/50" onClick={() => { setOpen(isOpen ? null : c.id); if (isOpen) refresh(); }} aria-expanded={isOpen}>
              <BrandIcon id={c.id} name={c.name} color={c.color} size={36} />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium">{c.name}</span>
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

/** 桌面端邀请链接：成员点开后桌面应用会自动填好服务器地址（仍需本人确认后才连接） */
function DesktopInvite({ teamName }: { teamName?: string }) {
  const [copied, setCopied] = useState(false);
  const link = typeof window === 'undefined'
    ? ''
    : `niumabot://connect?${new URLSearchParams({ url: window.location.origin, ...(teamName ? { name: teamName } : {}) }).toString()}`;
  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      window.prompt('复制这条邀请链接', link);
    }
  }
  return (
    <div className="card mb-3 flex items-center gap-3 px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="text-sm">桌面端邀请链接</div>
        <div className="truncate text-xs text-muted">发给成员，点开后桌面应用会自动填好本服务器的地址。</div>
      </div>
      <button type="button" className="btn-primary h-8 shrink-0 px-3 text-xs" onClick={copy}>{copied ? '已复制' : '复制链接'}</button>
    </div>
  );
}

function AddMemberDialog({ isOwner, onClose, onDone }: { isOwner: boolean; onClose: () => void; onDone: (msg: string) => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<'member' | 'admin'>('member');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!email.trim() || saving) return;
    setSaving(true);
    setError(null);
    try {
      const r = await api<{ created: boolean }>('/api/teams/current/members', { method: 'POST', body: { email: email.trim(), password: password || undefined, role } });
      onDone(r.created ? `已创建账号 ${email.trim()} 并加入团队，请将初始密码告知对方` : `${email.trim()} 已加入团队`);
    } catch (err: any) {
      setError(err.message);
      setSaving(false);
    }
  }

  return (
    <Dialog
      title="添加成员"
      description="若邮箱尚未注册，将自动创建账号，请设置初始密码。"
      onClose={onClose}
      busy={saving}
      footer={
        <>
          <button type="button" className="btn" disabled={saving} onClick={onClose}>取消</button>
          <button type="submit" form="add-member-form" className="btn-primary" disabled={saving || !email.trim()}>
            {saving ? '添加中…' : '添加'}
          </button>
        </>
      }
    >
      <form id="add-member-form" className="space-y-3" onSubmit={submit}>
        <label className="block">
          <span className="label">邮箱</span>
          <input className="input" data-dialog-focus type="email" placeholder="name@company.com" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </label>
        <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
          <label className="block">
            <span className="label">初始密码（仅新账号需要）</span>
            <input className="input" type="password" placeholder="已有账号可留空" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
          <label className="block">
            <span className="label">角色</span>
            <select className="input w-full sm:w-28" value={role} onChange={(e) => setRole(e.target.value as 'member' | 'admin')}>
              <option value="member">成员</option>
              {isOwner && <option value="admin">管理员</option>}
            </select>
          </label>
        </div>
        {error && <div className="rounded-lg bg-err/10 px-3 py-2 text-xs text-err">{error}</div>}
      </form>
    </Dialog>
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
      <p className="text-xs text-muted">全员 Bot 共享且只读，适合存放通用规范、偏好与公共资料路径。</p>
      <div className="flex gap-2">
        <select className="input w-auto shrink-0 text-xs" value={kind} onChange={(e) => setKind(e.target.value as MemoryKind | '')} title="记忆类型">
          <option value="">类型</option>
          {(Object.keys(MEMORY_KIND_LABEL) as MemoryKind[]).map((k) => (
            <option key={k} value={k}>{MEMORY_KIND_LABEL[k]}</option>
          ))}
        </select>
        <input
          className="input min-w-0 flex-1 text-sm"
          placeholder="例如：所有对外报告结论先行，使用简洁中文（回车添加）"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void add();
            }
          }}
        />
        <button className="btn-primary shrink-0 px-3 text-xs" disabled={!text.trim()} onClick={() => void add()}>添加</button>
      </div>
      {error && <div className="text-xs text-err">{error}</div>}
      {list.length === 0 ? (
        <div className="card p-5 text-center text-sm text-muted">暂无共享记忆，也可在任意 Bot 的「记忆」中点「共享」添加。</div>
      ) : (
        <div className="card divide-y divide-line overflow-hidden">
          {list.map((m) => (
            <div key={m.id} className="group/mem px-4 py-3 transition hover:bg-hover/30">
              {editingId === m.id ? (
                <div className="space-y-2">
                  <div className="flex gap-2">
                    <select className="input w-auto shrink-0 text-xs" value={editKind} onChange={(e) => setEditKind(e.target.value as MemoryKind | '')}>
                      <option value="">类型</option>
                      {(Object.keys(MEMORY_KIND_LABEL) as MemoryKind[]).map((k) => (
                        <option key={k} value={k}>{MEMORY_KIND_LABEL[k]}</option>
                      ))}
                    </select>
                    <input
                      className="input flex-1 text-sm"
                      value={editText}
                      onChange={(e) => setEditText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          void saveEdit(m.id);
                        }
                      }}
                    />
                  </div>
                  <div className="flex gap-2">
                    <button className="btn-primary h-7 px-3 text-xs" onClick={() => void saveEdit(m.id)}>保存</button>
                    <button className="btn h-7 px-3 text-xs" onClick={() => setEditingId(null)}>取消</button>
                  </div>
                </div>
              ) : (
                <div className="flex items-start gap-2.5">
                  <div className="min-w-0 flex-1 whitespace-pre-wrap text-sm">
                    {m.kind && <span className="mr-1.5 rounded-full bg-hover px-2 py-0.5 align-middle text-[11px] font-medium text-muted">{MEMORY_KIND_LABEL[m.kind]}</span>}
                    {m.content}
                  </div>
                  <div className="flex shrink-0 items-center gap-2 pt-0.5 text-[11px] text-muted">
                    <button
                      className="opacity-65 transition hover:text-fg group-hover/mem:opacity-100"
                      onClick={() => { setEditingId(m.id); setEditText(m.content); setEditKind(m.kind ?? ''); }}
                    >
                      编辑
                    </button>
                    <button
                      className="opacity-65 transition hover:text-err group-hover/mem:opacity-100"
                      onClick={async () => { await api(`/api/team-memories/${m.id}`, { method: 'DELETE' }); load(); }}
                    >
                      删除
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
