'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { api, type Bot, type Provider } from '@/lib/api';

const TEMPLATES = [
  { name: '小助理', avatar: '🧭', role: '你是用户的主助理（Chief of Staff）。处理日常请求，整理信息，必要时把专业任务分派给其他 Bot。' },
  { name: '研究员', avatar: '🔎', role: '你负责信息调研。用浏览器搜索和阅读多个来源，交叉核对事实，给出带来源链接的结构化结论。' },
  { name: '工程师', avatar: '🛠️', role: '你负责编程和运维任务。在云电脑里写代码、跑命令、排查问题，修改前先说明方案，完成后给出验证结果。' },
  { name: '舆情监控', avatar: '📡', role: '你负责监控用户关注的品牌或关键词在网上的讨论，汇总重要动态和情绪变化。' },
];

export default function BotsPage() {
  const router = useRouter();
  const [bots, setBots] = useState<Bot[]>([]);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<Bot[]>('/api/bots').then(setBots).catch((e) => setError(e.message));
    api<Provider[]>('/api/providers').then(setProviders).catch(() => {});
  }, []);

  async function create(t: (typeof TEMPLATES)[number] | null) {
    const p = providers.find((x) => x.models.length) ?? providers[0];
    try {
      const bot = await api<Bot>('/api/bots', {
        method: 'POST',
        body: { name: t?.name ?? '新 Bot', avatar: t?.avatar ?? '🤖', role: t?.role ?? '', providerId: p?.id ?? null, modelId: p?.models[0] ?? null },
      });
      router.push(`/bots/${bot.id}`);
    } catch (e: any) {
      setError(e.message);
    }
  }

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-3xl space-y-5 px-4 py-6">
        <div>
          <h1 className="text-xl font-semibold">你的 AI 团队</h1>
          <p className="text-muted">每个 Bot 有自己的角色、模型、记忆、技能和定时任务，共享同一台云电脑。</p>
        </div>
        {error && <div className="text-err">{error}</div>}
        {providers.length === 0 && (
          <div className="rounded-lg border border-warn/40 bg-warn-soft px-3 py-2 text-warn">
            还没有模型服务商，Bot 无法运行。先去 <Link href="/models" className="underline">模型</Link> 页面添加一个。
          </div>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          {bots.map((b) => (
            <Link key={b.id} href={`/bots/${b.id}`} className="card flex gap-3 p-4 hover:border-accent">
              <div className="text-3xl">{b.avatar}</div>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 font-semibold">
                  {b.name}
                  {b.isPrimary && <span className="rounded bg-accent-soft px-1.5 text-[10px] text-accent">主 Bot</span>}
                </div>
                <div className="truncate font-mono text-xs text-muted">{b.modelId ?? '未配置模型'}</div>
                <div className="mt-1 line-clamp-2 text-xs text-muted">{b.role || '（无角色说明）'}</div>
              </div>
            </Link>
          ))}
        </div>
        <div>
          <div className="label">从模板创建</div>
          <div className="flex flex-wrap gap-2">
            {TEMPLATES.map((t) => <button key={t.name} className="btn" onClick={() => create(t)}>{t.avatar} {t.name}</button>)}
            <button className="btn" onClick={() => create(null)}>＋ 空白 Bot</button>
          </div>
        </div>
      </div>
    </div>
  );
}
