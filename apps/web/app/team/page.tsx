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
import { WecomSettings } from '@/components/wecom-settings';
import { SlackSettings } from '@/components/slack-settings';
import { ImessageSettings } from '@/components/imessage-settings';
import { DigestSettings } from '@/components/digest-settings';
import { EnterpriseBrandingSettings } from '@/components/enterprise-branding-settings';
import { PageHeader } from '@/components/shell';
import { api, memoryKindLabel, teamRoleLabel, type AuthState, type MemoryKind, type TeamRole } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { pagesMessages } from '@/lib/i18n/locales/pages';

interface Member { userId: string; email: string; role: TeamRole; joinedAt: string }
interface TeamMemory { id: string; content: string; kind: MemoryKind | null; title: string | null; createdAt: string; updatedAt: string }

const TEAM_TABS = [
  { id: '\u6210\u5458', key: 'team.tab.members' as const },
  { id: '\u5171\u4eab\u8bb0\u5fc6', key: 'team.tab.memories' as const },
  { id: '\u6d88\u606f\u6e20\u9053', key: 'team.tab.channels' as const },
  { id: '\u6d4f\u89c8\u5668\u6269\u5c55', key: 'team.tab.extension' as const },
  { id: '\u90ae\u7bb1', key: 'team.tab.mailbox' as const },
  { id: '\u6bcf\u65e5\u7b80\u62a5', key: 'team.tab.digest' as const },
  { id: '\u56e2\u961f', key: 'team.tab.general' as const },
  { id: '\u6388\u6743\u4e0e\u54c1\u724c', key: 'team.tab.enterprise' as const },
] as const;
type TeamTab = (typeof TEAM_TABS)[number]['id'];
const MEMORY_KINDS: MemoryKind[] = ['user', 'feedback', 'project', 'reference'];

export default function TeamPage() {
  const { locale, t: tc } = useI18n();
  const t = useMessages(pagesMessages);
  const confirmDelete = useDeleteConfirmation();
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [name, setName] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [tab, setTabState] = useState<TeamTab>(TEAM_TABS[0].id);
  const [addingMember, setAddingMember] = useState(false);

  // 页签记在地址栏，刷新和分享链接都能回到同一个页签
  useEffect(() => {
    const qTab = new URLSearchParams(window.location.search).get('tab');
    if (qTab && TEAM_TABS.some((x) => x.id === qTab)) setTabState(qTab as TeamTab);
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
      <PageHeader title={t('team.title')} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-2xl space-y-5 px-4 py-6">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              {auth.team && <TeamAvatar id={auth.team.id} size={42} />}
              <div className="min-w-0">
                <h1 className="truncate text-lg font-semibold">{auth.team?.name}</h1>
                <div className="text-xs text-muted">{t('team.memberSummary', { n: members.length, role: role ? teamRoleLabel(role, locale) : '' })}</div>
              </div>
            </div>
            {tab === TEAM_TABS[0].id && isAdmin && (
              <button type="button" className="btn-primary h-8 shrink-0 px-3 text-xs" onClick={() => setAddingMember(true)}>
                <PlusIcon className="size-3.5" /> {t('team.addMember')}
              </button>
            )}
          </div>

          <div className="flex flex-wrap gap-1 rounded-2xl bg-hover p-1">
            {TEAM_TABS.map((item) => (
              <button
                key={item.id}
                onClick={() => setTab(item.id)}
                className={`flex shrink-0 items-center gap-1.5 rounded-xl px-3 py-1.5 text-sm whitespace-nowrap transition ${tab === item.id ? 'bg-panel font-medium shadow-soft' : 'text-muted hover:text-fg'}`}
              >
                {t(item.key)}
                {item.id === TEAM_TABS[0].id && <span className="rounded-full bg-fg/8 px-1.5 text-[11px] tabular-nums text-muted">{members.length}</span>}
              </button>
            ))}
          </div>

          {msg && (
            <div className={`rounded-xl px-3.5 py-2 text-xs ${msg.ok ? 'bg-accent-soft text-accent' : 'bg-err/10 text-err'}`}>
              {msg.text}
            </div>
          )}

          {tab === TEAM_TABS[0].id && (
            <>
              {isAdmin && <DesktopInvite teamName={auth.team?.name} />}
              <div className="card divide-y divide-line overflow-hidden">
                {members.map((m) => (
                  <div key={m.userId} className="group/row flex items-center gap-3 px-4 py-3 transition hover:bg-hover/30">
                    <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-active text-xs font-medium uppercase">{m.email[0]}</div>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm">
                        {m.email}
                        {m.userId === auth.user?.id && <span className="ml-1 text-xs text-muted">{t('team.me')}</span>}
                      </div>
                      <div className="text-[11px] text-muted">{t('team.joinedAt', { date: new Date(m.joinedAt).toLocaleDateString(locale) })}</div>
                    </div>
                    {isOwner && m.userId !== auth.user?.id ? (
                      <select
                        className="input h-8 w-auto py-0 text-xs"
                        value={m.role}
                        onChange={(e) => act(() => api(`/api/teams/current/members/${m.userId}`, { method: 'PATCH', body: { role: e.target.value } }), t('team.roleUpdated'))}
                      >
                        {(['owner', 'admin', 'member'] as TeamRole[]).map((r) => <option key={r} value={r}>{teamRoleLabel(r, locale)}</option>)}
                      </select>
                    ) : (
                      <span className="rounded-full bg-hover px-2 py-0.5 text-xs text-muted">{teamRoleLabel(m.role, locale)}</span>
                    )}
                    {isAdmin && m.userId !== auth.user?.id && !(m.role === 'owner' && !isOwner) && (
                      <button
                        className="text-xs text-muted opacity-65 transition hover:text-err group-hover/row:opacity-100"
                        onClick={async () => {
                          if (await confirmDelete({ title: t('team.removeMemberTitle', { email: m.email }), confirmLabel: tc('remove') })) {
                            await act(() => api(`/api/teams/current/members/${m.userId}`, { method: 'DELETE' }), t('team.memberRemoved'));
                          }
                        }}
                      >
                        {tc('remove')}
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

          {tab === TEAM_TABS[1].id && <TeamMemoriesPanel />}
          {tab === TEAM_TABS[2].id && <Channels isAdmin={isAdmin} />}
          {tab === TEAM_TABS[3].id && (isAdmin ? <BrowserExtensionSettings /> : <div className="card p-4 text-sm text-muted">{t('team.extAdminOnly')}</div>)}
          {tab === TEAM_TABS[4].id && (
            isAdmin ? (
              <div className="card space-y-3 p-4 sm:p-5">
                <p className="text-xs text-muted">{t('team.mailboxDesc')}</p>
                <MailboxSettings embedded />
              </div>
            ) : (
              <div className="card p-5 text-center text-sm text-muted">{t('team.mailboxAdminOnly')}</div>
            )
          )}
          {tab === TEAM_TABS[5].id && (
            <div className="card space-y-3 p-4 sm:p-5">
              <p className="text-xs text-muted">{t('team.digestDesc')}</p>
              <DigestSettings isAdmin={isAdmin} embedded />
            </div>
          )}

          {tab === TEAM_TABS[7].id && <EnterpriseBrandingSettings isAdmin={isAdmin} />}

          {tab === TEAM_TABS[6].id && (
            <>
              <div className="card space-y-2.5 p-4 sm:p-5">
                <div className="label">{t('team.nameLabel')}</div>
                <div className="flex gap-2">
                  <input className="input" value={name} disabled={!isAdmin} onChange={(e) => setName(e.target.value)} />
                  {isAdmin && (
                    <button
                      className="btn-primary shrink-0 px-3.5 text-xs"
                      disabled={!name.trim() || name === auth.team?.name}
                      onClick={() => act(() => api('/api/teams/current', { method: 'PATCH', body: { name } }), t('team.nameUpdated'))}
                    >
                      {tc('save')}
                    </button>
                  )}
                </div>
                <p className="text-xs text-muted">{t('team.nameHint')}</p>
              </div>
              <div className="card space-y-3 border-err/25 p-4 sm:p-5">
                <div className="text-sm font-semibold text-err">{t('team.dangerZone')}</div>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="text-sm">
                    <div className="font-medium">{t('team.leaveTeam')}</div>
                    <div className="text-xs text-muted">{t('team.leaveDesc')}</div>
                  </div>
                  <button
                    className="btn-danger h-8 px-3 text-xs"
                    onClick={async () => {
                      if (!await confirmDelete({ title: t('team.leaveConfirmTitle', { name: auth.team?.name ?? '' }), description: t('team.leaveConfirmDesc'), confirmLabel: t('team.leaveBtn') })) return;
                      await act(async () => { await api(`/api/teams/current/members/${auth.user!.id}`, { method: 'DELETE' }); window.location.href = '/'; });
                    }}
                  >
                    {t('team.leaveBtn')}
                  </button>
                </div>
                {isOwner && (
                  <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
                    <div className="text-sm">
                      <div className="font-medium">{t('team.deleteTeam')}</div>
                      <div className="text-xs text-muted">{t('team.deleteTeamDesc')}</div>
                    </div>
                    <button
                      className="btn-danger h-8 px-3 text-xs"
                      onClick={async () => {
                        if (!auth.team || !await confirmDelete({
                          title: t('team.deleteTeamConfirmTitle'),
                          description: t('team.deleteTeamConfirmDesc'),
                          matchText: auth.team.name,
                        })) return;
                        await act(async () => { await api('/api/teams/current', { method: 'DELETE' }); window.location.href = '/'; });
                      }}
                    >
                      {tc('delete')}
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

type ChannelId = 'feishu' | 'wecom' | 'slack' | 'telegram' | 'imessage';
interface ChannelStatus { state: 'on' | 'off' | 'warn'; text: string }
const CHANNELS: { id: ChannelId; nameKey?: keyof typeof pagesMessages & string; name?: string; descKey: keyof typeof pagesMessages & string; color: string }[] = [
  { id: 'feishu', nameKey: 'team.channel.feishu.name', descKey: 'team.channel.feishu.desc', color: '#3370ff' },
  { id: 'wecom', nameKey: 'team.channel.wecom.name', descKey: 'team.channel.wecom.desc', color: '#2E7CF6' },
  { id: 'slack', name: 'Slack', descKey: 'team.channel.slack.desc', color: '#611f69' },
  { id: 'telegram', name: 'Telegram', descKey: 'team.channel.telegram.desc', color: '#229ed9' },
  { id: 'imessage', name: 'iMessage', descKey: 'team.channel.imessage.desc', color: '#34c759' },
];

type TranslateFn = ReturnType<typeof useMessages<typeof pagesMessages>>;

async function channelStatus(id: ChannelId, t: TranslateFn): Promise<ChannelStatus> {
  try {
    if (id === 'feishu') {
      const s = await api<any>('/api/feishu');
      if (!s.configured) return { state: 'off', text: t('team.channel.disconnected') };
      return s.lastError || s.connection?.error ? { state: 'warn', text: t('team.channel.needsAttention') } : { state: 'on', text: s.connection?.connected === false ? t('team.channel.connecting') : t('team.channel.connected') };
    }
    if (id === 'wecom') {
      const s = await api<any>('/api/wecom');
      if (!s.configured) return { state: 'off', text: t('team.channel.disconnected') };
      return s.lastError ? { state: 'warn', text: t('team.channel.needsAttention') } : { state: 'on', text: s.appName || t('team.channel.connected') };
    }
    if (id === 'slack') {
      const s = await api<any>('/api/slack');
      if (!s.configured) return { state: 'off', text: t('team.channel.disconnected') };
      return s.lastError ? { state: 'warn', text: t('team.channel.needsAttention') } : { state: 'on', text: s.connected ? t('team.channel.connected') : t('team.channel.connecting') };
    }
    if (id === 'telegram') {
      const s = await api<any>('/api/telegram');
      if (!s.configured) return { state: 'off', text: t('team.channel.disconnected') };
      return s.lastError ? { state: 'warn', text: t('team.channel.needsAttention') } : { state: 'on', text: `@${s.botUsername ?? ''}` };
    }
    const s = await api<any>('/api/imessage');
    if (!s.supported) return { state: 'off', text: t('team.channel.macOnly') };
    if (!s.enabled) return { state: 'off', text: t('team.channel.disabled') };
    return s.readable ? { state: 'on', text: t('team.channel.imEnabled', { n: s.links?.length ?? 0 }) } : { state: 'warn', text: t('team.channel.noPerm') };
  } catch {
    return { state: 'off', text: '—' };
  }
}

function Channels({ isAdmin }: { isAdmin: boolean }) {
  const t = useMessages(pagesMessages);
  const [open, setOpen] = useState<ChannelId | null>(null);
  const [status, setStatus] = useState<Partial<Record<ChannelId, ChannelStatus>>>({});
  const refresh = useCallback(() => {
    for (const c of CHANNELS) channelStatus(c.id, t).then((st) => setStatus((s) => ({ ...s, [c.id]: st })));
  }, [t]);
  useEffect(() => { refresh(); }, [refresh]);
  const dot = { on: 'bg-ok', off: 'bg-muted/40', warn: 'bg-warn' } as const;
  return (
    <div className="card divide-y divide-line overflow-hidden">
      {CHANNELS.map((c) => {
        const st = status[c.id];
        const isOpen = open === c.id;
        const cName = c.nameKey ? t(c.nameKey) : c.name!;
        return (
          <div key={c.id}>
            <button className="flex w-full items-center gap-3 px-4 py-3 text-left transition hover:bg-hover/50" onClick={() => { setOpen(isOpen ? null : c.id); if (isOpen) refresh(); }} aria-expanded={isOpen}>
              <BrandIcon id={c.id} name={cName} color={c.color} size={36} />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium">{cName}</span>
                <span className="block truncate text-xs text-muted">{t(c.descKey)}</span>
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
                {c.id === 'wecom' && <WecomSettings isAdmin={isAdmin} embedded />}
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
  const { t: tc } = useI18n();
  const t = useMessages(pagesMessages);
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
      window.prompt(t('team.desktopInvite.prompt'), link);
    }
  }
  return (
    <div className="card mb-3 flex items-center gap-3 px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="text-sm">{t('team.desktopInvite.title')}</div>
        <div className="truncate text-xs text-muted">{t('team.desktopInvite.desc')}</div>
      </div>
      <button type="button" className="btn-primary h-8 shrink-0 px-3 text-xs" onClick={copy}>{copied ? tc('copied') : t('team.desktopInvite.copyBtn')}</button>
    </div>
  );
}

function AddMemberDialog({ isOwner, onClose, onDone }: { isOwner: boolean; onClose: () => void; onDone: (msg: string) => void }) {
  const { locale, t: tc } = useI18n();
  const t = useMessages(pagesMessages);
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
      onDone(r.created ? t('team.addMember.created', { email: email.trim() }) : t('team.addMember.added', { email: email.trim() }));
    } catch (err: any) {
      setError(err.message);
      setSaving(false);
    }
  }

  return (
    <Dialog
      title={t('team.addMember')}
      description={t('team.addMember.desc')}
      onClose={onClose}
      busy={saving}
      footer={
        <>
          <button type="button" className="btn" disabled={saving} onClick={onClose}>{tc('cancel')}</button>
          <button type="submit" form="add-member-form" className="btn-primary" disabled={saving || !email.trim()}>
            {saving ? t('team.addMember.adding') : tc('add')}
          </button>
        </>
      }
    >
      <form id="add-member-form" className="space-y-3" onSubmit={submit}>
        <label className="block">
          <span className="label">{t('team.addMember.email')}</span>
          <input className="input" data-dialog-focus type="email" placeholder="name@company.com" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </label>
        <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
          <label className="block">
            <span className="label">{t('team.addMember.password')}</span>
            <input className="input" type="password" placeholder={t('team.addMember.passwordPlaceholder')} autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
          <label className="block">
            <span className="label">{t('team.addMember.role')}</span>
            <select className="input w-full sm:w-28" value={role} onChange={(e) => setRole(e.target.value as 'member' | 'admin')}>
              <option value="member">{teamRoleLabel('member', locale)}</option>
              {isOwner && <option value="admin">{teamRoleLabel('admin', locale)}</option>}
            </select>
          </label>
        </div>
        {error && <div className="rounded-lg bg-err/10 px-3 py-2 text-xs text-err">{error}</div>}
      </form>
    </Dialog>
  );
}

function TeamMemoriesPanel() {
  const { locale, t: tc } = useI18n();
  const t = useMessages(pagesMessages);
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
      setError(e?.message ?? t('team.memory.addFailed'));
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
      setError(e?.message ?? t('team.memory.saveFailed'));
    }
  }

  return (
    <div className="space-y-3">
      <p className="text-xs text-muted">{t('team.memory.desc')}</p>
      <div className="flex gap-2">
        <select className="input w-auto shrink-0 text-xs" value={kind} onChange={(e) => setKind(e.target.value as MemoryKind | '')} title={t('team.memory.kindTitle')}>
          <option value="">{t('team.memory.kindDefault')}</option>
          {MEMORY_KINDS.map((k) => (
            <option key={k} value={k}>{memoryKindLabel(k, locale)}</option>
          ))}
        </select>
        <input
          className="input min-w-0 flex-1 text-sm"
          placeholder={t('team.memory.placeholder')}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void add();
            }
          }}
        />
        <button className="btn-primary shrink-0 px-3 text-xs" disabled={!text.trim()} onClick={() => void add()}>{tc('add')}</button>
      </div>
      {error && <div className="text-xs text-err">{error}</div>}
      {list.length === 0 ? (
        <div className="card p-5 text-center text-sm text-muted">{t('team.memory.empty')}</div>
      ) : (
        <div className="card divide-y divide-line overflow-hidden">
          {list.map((m) => (
            <div key={m.id} className="group/mem px-4 py-3 transition hover:bg-hover/30">
              {editingId === m.id ? (
                <div className="space-y-2">
                  <div className="flex gap-2">
                    <select className="input w-auto shrink-0 text-xs" value={editKind} onChange={(e) => setEditKind(e.target.value as MemoryKind | '')}>
                      <option value="">{t('team.memory.kindDefault')}</option>
                      {MEMORY_KINDS.map((k) => (
                        <option key={k} value={k}>{memoryKindLabel(k, locale)}</option>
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
                    <button className="btn-primary h-7 px-3 text-xs" onClick={() => void saveEdit(m.id)}>{tc('save')}</button>
                    <button className="btn h-7 px-3 text-xs" onClick={() => setEditingId(null)}>{tc('cancel')}</button>
                  </div>
                </div>
              ) : (
                <div className="flex items-start gap-2.5">
                  <div className="min-w-0 flex-1 whitespace-pre-wrap text-sm">
                    {m.kind && <span className="mr-1.5 rounded-full bg-hover px-2 py-0.5 align-middle text-[11px] font-medium text-muted">{memoryKindLabel(m.kind, locale)}</span>}
                    {m.content}
                  </div>
                  <div className="flex shrink-0 items-center gap-2 pt-0.5 text-[11px] text-muted">
                    <button
                      className="opacity-65 transition hover:text-fg group-hover/mem:opacity-100"
                      onClick={() => { setEditingId(m.id); setEditText(m.content); setEditKind(m.kind ?? ''); }}
                    >
                      {tc('edit')}
                    </button>
                    <button
                      className="opacity-65 transition hover:text-err group-hover/mem:opacity-100"
                      onClick={async () => { await api(`/api/team-memories/${m.id}`, { method: 'DELETE' }); load(); }}
                    >
                      {tc('delete')}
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
