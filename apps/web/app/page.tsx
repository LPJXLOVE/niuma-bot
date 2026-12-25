'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useContext, useEffect, useState } from 'react';
import { TeamAvatar } from '@/components/avatar';
import { TeamIdContext } from '@/components/me';
import { api, type Bot, type BotOverview, type LocalAgent, type Provider } from '@/lib/api';
import { useBranding } from '@/lib/branding';
import { useMessages } from '@/lib/i18n';
import { shellMessages } from '@/lib/i18n/locales/shell';

/** 桌面端首页：自动进入最近的 Bot；没有 Bot 时显示引导（优先自动探测本机已就绪的 CLI Agent，免配 API Key 一键开干） */
export default function Home() {
  const router = useRouter();
  const teamId = useContext(TeamIdContext);
  const t = useMessages(shellMessages);
  const { branding } = useBranding();
  const [state, setState] = useState<{ bots: BotOverview[]; providers: Provider[]; localAgents: LocalAgent[] } | null>(null);
  const [creatingId, setCreatingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      api<BotOverview[]>('/api/bots/overview'),
      api<Provider[]>('/api/providers'),
      api<{ counts?: { total?: number }; activeRuns?: unknown[] }>('/api/inbox').catch(() => null),
      api<LocalAgent[]>('/api/local-agents').catch(() => [] as LocalAgent[]),
    ])
      .then(([bots, providers, inbox, localAgents]) => {
        if (cancelled) return;
        if (bots.length && window.matchMedia('(min-width: 768px)').matches && window.location.pathname === '/') {
          const hasUrgent = (inbox?.counts?.total ?? 0) > 0 || (inbox?.activeRuns?.length ?? 0) > 0;
          router.replace(hasUrgent ? '/inbox' : `/b/${bots[0].id}`);
        } else {
          setState({ bots, providers, localAgents });
        }
      })
      .catch(() => { if (!cancelled) setState({ bots: [], providers: [], localAgents: [] }); });
    return () => { cancelled = true; };
  }, [router]);

  async function quickStartLocal(agent: LocalAgent) {
    setCreatingId(agent.id);
    setError(null);
    try {
      const bot = await api<Bot>('/api/bots', {
        method: 'POST',
        body: {
          name: t('home.byosBotName', { name: agent.name }),
          engine: agent.id,
          modelId: agent.defaultModel ?? undefined,
          isPrimary: true,
        },
      });
      window.dispatchEvent(new Event('openbot:refresh'));
      router.replace(`/b/${bot.id}`);
    } catch (e: any) {
      setError(e?.message ?? String(e));
      setCreatingId(null);
    }
  }

  if (!state || state.bots.length) return null;
  const readyLocalAgents = state.localAgents
    .filter((a) => a.id !== 'acp' && a.installed)
    .sort((a, b) => Number(b.auth?.loggedIn === true) - Number(a.auth?.loggedIn === true))
    .slice(0, 3);
  const hasEngineReady = state.providers.length > 0 || readyLocalAgents.length > 0;

  return (
    <div className="flex flex-1 items-center justify-center p-6">
      <div className="w-full max-w-md text-center">
        <div className="flex justify-center">
          <TeamAvatar id={teamId} size={64} />
        </div>
        <h1 className="mt-4 text-xl font-semibold">{t('home.title', { brand: branding.appName })}</h1>
        <p className="mt-1 text-sm text-muted">{t('home.subtitle')}</p>

        {readyLocalAgents.length > 0 && (
          <div className="mt-5 rounded-2xl border border-accent/30 bg-accent-soft/35 p-4 text-left">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-accent">
              <span className="size-1.5 rounded-full bg-ok" />
              <span>{t('home.byosTitle')}</span>
            </div>
            <p className="mt-1 text-xs text-muted">{t('home.byosDesc')}</p>
            <div className="mt-3 space-y-2">
              {readyLocalAgents.map((agent) => (
                <div key={agent.id} className="flex items-center justify-between gap-2 rounded-xl border border-line bg-panel px-3 py-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-sm font-medium text-fg">
                      <span className="truncate">{agent.name}</span>
                      {agent.auth?.loggedIn && (
                        <span className="shrink-0 rounded-full bg-ok/15 px-1.5 py-0.5 text-[10px] font-medium text-ok">
                          {t('home.byosLoggedIn')}
                        </span>
                      )}
                    </div>
                    <div className="truncate text-[11px] text-muted">
                      {agent.auth?.account || agent.version || agent.vendor}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={creatingId !== null}
                    onClick={() => void quickStartLocal(agent)}
                    className="btn-primary h-7 shrink-0 px-3 py-0 text-xs"
                  >
                    {creatingId === agent.id ? t('home.byosStarting') : t('home.byosStart')}
                  </button>
                </div>
              ))}
            </div>
            {error && <p className="mt-2 text-xs text-err">{error}</p>}
          </div>
        )}

        <div className="mt-5 space-y-2 text-left">
          <Step n={1} done={hasEngineReady} href="/models" title={t('home.step1Title')} desc={t('home.step1Desc')} />
          <Step n={2} done={false} href="/new" title={t('home.step2Title')} desc={t('home.step2Desc')} />
        </div>
      </div>
    </div>
  );
}

function Step({ n, done, href, title, desc }: { n: number; done: boolean; href: string; title: string; desc: string }) {
  return (
    <Link href={href} className="flex items-center gap-3 rounded-2xl border border-line p-3 transition hover:bg-hover">
      <span className={`flex size-7 shrink-0 items-center justify-center rounded-full text-sm font-medium ${done ? 'bg-accent text-white' : 'bg-active'}`}>{done ? '✓' : n}</span>
      <span><span className="block font-medium">{title}</span><span className="text-sm text-muted">{desc}</span></span>
    </Link>
  );
}
