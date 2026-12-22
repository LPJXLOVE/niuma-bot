'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useContext, useEffect, useState } from 'react';
import { TeamAvatar } from '@/components/avatar';
import { TeamIdContext } from '@/components/me';
import { api, type BotOverview, type Provider } from '@/lib/api';
import { useBranding } from '@/lib/branding';
import { useMessages } from '@/lib/i18n';
import { shellMessages } from '@/lib/i18n/locales/shell';

/** 桌面端首页：自动进入最近的 Bot；没有 Bot 时显示引导 */
export default function Home() {
  const router = useRouter();
  const teamId = useContext(TeamIdContext);
  const t = useMessages(shellMessages);
  const { branding } = useBranding();
  const [state, setState] = useState<{ bots: BotOverview[]; providers: Provider[] } | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      api<BotOverview[]>('/api/bots/overview'),
      api<Provider[]>('/api/providers'),
      api<{ counts?: { total?: number }; activeRuns?: unknown[] }>('/api/inbox').catch(() => null),
    ])
      .then(([bots, providers, inbox]) => {
        if (cancelled) return;
        if (bots.length && window.matchMedia('(min-width: 768px)').matches && window.location.pathname === '/') {
          const hasUrgent = (inbox?.counts?.total ?? 0) > 0 || (inbox?.activeRuns?.length ?? 0) > 0;
          router.replace(hasUrgent ? '/inbox' : `/b/${bots[0].id}`);
        } else {
          setState({ bots, providers });
        }
      })
      .catch(() => { if (!cancelled) setState({ bots: [], providers: [] }); });
    return () => { cancelled = true; };
  }, [router]);

  if (!state || state.bots.length) return null;
  return (
    <div className="flex flex-1 items-center justify-center p-6">
      <div className="max-w-sm text-center">
        <div className="flex justify-center">
          <TeamAvatar id={teamId} size={64} />
        </div>
        <h1 className="mt-4 text-xl font-semibold">{t('home.title', { brand: branding.appName })}</h1>
        <p className="mt-1 text-sm text-muted">{t('home.subtitle')}</p>
        <div className="mt-6 space-y-2 text-left">
          <Step n={1} done={state.providers.length > 0} href="/models" title={t('home.step1Title')} desc={t('home.step1Desc')} />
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
