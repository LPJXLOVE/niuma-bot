'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { Avatar } from '@/components/avatar';
import { PageHeader } from '@/components/shell';
import { api, refreshSidebar, type Bot, type Provider } from '@/lib/api';

const TEMPLATES = [
  { name: '小助理', avatar: 'img:bot-teal', role: '你是用户的主助理（Chief of Staff）。处理日常请求，整理信息，必要时把专业任务分派给其他 Bot。' },
  { name: '研究员', avatar: 'img:bot-blue', role: '你负责信息调研。用浏览器搜索和阅读多个来源，交叉核对事实，给出带来源链接的结构化结论。' },
  { name: '工程师', avatar: 'img:bot-orange', role: '你负责编程和运维任务。在云电脑里写代码、跑命令、排查问题，修改前先说明方案，完成后给出验证结果。' },
  { name: '舆情监控', avatar: 'img:bot-red', role: '你负责监控用户关注的品牌或关键词在网上的讨论，汇总重要动态和情绪变化。' },
];

export default function NewBotPage() {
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
        body: { name: t?.name ?? '新 Bot', avatar: t?.avatar ?? 'img:bot-gray', role: t?.role ?? '', providerId: p?.id ?? null, modelId: p?.models[0] ?? null },
      });
      refreshSidebar();
      router.push(`/b/${bot.id}/settings`);
    } catch (e: any) {
      setError(e.message);
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title="新建 Bot" />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-2xl space-y-6 px-4 py-8">
          <div className="text-center">
            <h1 className="text-2xl font-semibold">添加一位 AI 同事</h1>
            <p className="mt-1 text-muted">选一个模板开始，之后可以随时修改角色和模型。</p>
          </div>
          {error && <div className="text-center text-err">{error}</div>}
          {providers.length === 0 && (
            <div className="rounded-2xl bg-warn-soft px-4 py-3 text-center text-warn">
              还没有接入模型，Bot 无法工作。<Link href="/models" className="font-medium underline">先去接入模型 →</Link>
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            {TEMPLATES.map((t) => (
              <button key={t.name} onClick={() => create(t)} className="flex gap-3 rounded-2xl border border-line p-4 text-left transition hover:bg-hover">
                <Avatar id={t.name} emoji={t.avatar} size={44} />
                <span className="min-w-0">
                  <span className="block font-medium">{t.name}</span>
                  <span className="line-clamp-2 text-sm text-muted">{t.role}</span>
                </span>
              </button>
            ))}
            <button onClick={() => create(null)} className="flex items-center justify-center gap-2 rounded-2xl border border-dashed border-line p-4 text-muted transition hover:bg-hover sm:col-span-2">
              ＋ 空白 Bot
            </button>
          </div>
          {bots.length > 0 && <p className="text-center text-sm text-muted">你已经有 {bots.length} 个 Bot。</p>}
        </div>
      </div>
    </div>
  );
}
