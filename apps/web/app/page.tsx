'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useContext, useEffect, useState } from 'react';
import { TeamAvatar } from '@/components/avatar';
import { TeamIdContext } from '@/components/me';
import { api, type BotOverview, type Provider } from '@/lib/api';

/** 桌面端首页：自动进入最近的 Bot；没有 Bot 时显示引导 */
export default function Home() {
  const router = useRouter();
  const teamId = useContext(TeamIdContext);
  const [state, setState] = useState<{ bots: BotOverview[]; providers: Provider[] } | null>(null);

  useEffect(() => {
    Promise.all([api<BotOverview[]>('/api/bots/overview'), api<Provider[]>('/api/providers')])
      .then(([bots, providers]) => {
        if (bots.length && window.matchMedia('(min-width: 768px)').matches) router.replace(`/b/${bots[0].id}`);
        else setState({ bots, providers });
      })
      .catch(() => setState({ bots: [], providers: [] }));
  }, [router]);

  if (!state || state.bots.length) return null;
  return (
    <div className="flex flex-1 items-center justify-center p-6">
      <div className="max-w-sm text-center">
        <div className="flex justify-center">
          <TeamAvatar id={teamId} size={64} />
        </div>
        <h1 className="mt-4 text-xl font-semibold">组建你的 AI 团队</h1>
        <p className="mt-1 text-muted">每个 Bot 都是一位能用电脑做事的同事，模型由你自己选择。</p>
        <div className="mt-6 space-y-2 text-left">
          <Step n={1} done={state.providers.length > 0} href="/models" title="接入模型（可选）" desc="DeepSeek、通义、Kimi、Claude、OpenAI、Ollama…；也可以直接用本机的 Codex / Claude Code / Antigravity" />
          <Step n={2} done={false} href="/new" title="创建 Bot" desc="从模板开始，给它一个角色" />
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
