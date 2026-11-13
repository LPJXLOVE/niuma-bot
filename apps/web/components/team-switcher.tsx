'use client';
import Link from 'next/link';
import { useState } from 'react';
import { api, TEAM_ROLE_LABEL, type AuthState } from '@/lib/api';
import { CheckIcon, ChevronDownIcon, PlusIcon, UsersIcon } from './icons';

const MenuLink = ({ href, children, onClick }: { href: string; children: React.ReactNode; onClick: () => void }) => (
  <Link href={href} onClick={onClick} className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-sm hover:bg-hover">{children}</Link>
);

/** 侧栏顶部：当前团队 + 切换 / 新建 */
export function TeamSwitcher({ auth }: { auth: AuthState }) {
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const team = auth.team;

  async function switchTo(teamId: string) {
    if (teamId === team?.id) return setOpen(false);
    await api('/api/teams/switch', { method: 'POST', body: { teamId } });
    window.location.href = '/';
  }

  async function create() {
    setError(null);
    try {
      await api('/api/teams', { method: 'POST', body: { name } });
      window.location.href = '/';
    } catch (e: any) {
      setError(e.message);
    }
  }

  return (
    <div className="relative min-w-0">
      <button onClick={() => setOpen(!open)} className="flex min-w-0 items-center gap-2 rounded-xl px-1.5 py-1 transition hover:bg-hover">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/logo.png" alt="" className="size-7 shrink-0 rounded-lg" />
        <span className="min-w-0 text-left leading-tight">
          <span className="block truncate font-semibold tracking-tight">{team?.name ?? 'OpenBot'}</span>
          <span className="block text-[10px] text-muted">OpenBot · {team ? TEAM_ROLE_LABEL[team.role] : ''}</span>
        </span>
        <ChevronDownIcon className="size-4 shrink-0 text-muted" />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-30" onClick={() => { setOpen(false); setCreating(false); }} />
          <div className="absolute top-11 left-0 z-40 w-64 overflow-hidden rounded-2xl border border-line bg-panel p-1.5 shadow-soft">
            <div className="px-2.5 pt-1 pb-1.5 text-xs text-muted">切换团队</div>
            {auth.teams?.map((t) => (
              <button key={t.id} onClick={() => switchTo(t.id)} className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left hover:bg-hover">
                <span className="flex size-6 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-xs font-semibold text-accent">{t.name.slice(0, 1)}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm">{t.name}</span>
                  <span className="block text-[11px] text-muted">{TEAM_ROLE_LABEL[t.role]}</span>
                </span>
                {t.id === team?.id && <CheckIcon className="size-4 text-accent" />}
              </button>
            ))}
            <div className="my-1 border-t border-line" />
            {creating ? (
              <div className="space-y-2 p-2">
                <input autoFocus className="input py-1.5" placeholder="团队名称" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && name.trim() && create()} />
                {error && <div className="text-xs text-err">{error}</div>}
                <div className="flex gap-1.5">
                  <button className="btn-primary flex-1 py-1 text-sm" disabled={!name.trim()} onClick={create}>创建</button>
                  <button className="btn py-1 text-sm" onClick={() => setCreating(false)}>取消</button>
                </div>
                <p className="text-[11px] text-muted">新团队有独立的 Bot、模型、凭据和云电脑。</p>
              </div>
            ) : (
              <button onClick={() => setCreating(true)} className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-sm hover:bg-hover">
                <PlusIcon className="size-4" /> 新建团队
              </button>
            )}
            <MenuLink href="/team" onClick={() => setOpen(false)}><UsersIcon className="size-4" /> 团队设置与成员</MenuLink>
            <MenuLink href="/usage" onClick={() => setOpen(false)}><span className="w-4 text-center">📊</span> 用量统计</MenuLink>
            {(team?.role === 'owner' || team?.role === 'admin') && (
              <MenuLink href="/audit" onClick={() => setOpen(false)}><span className="w-4 text-center">📜</span> 审计日志</MenuLink>
            )}
          </div>
        </>
      )}
    </div>
  );
}
