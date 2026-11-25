'use client';
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { AssetTabs } from '@/components/asset-tabs';
import { Avatar } from '@/components/avatar';
import { AudioPlayer, FileChip, fmtSize, ImageCard, MediaPreview, VideoCard } from '@/components/media';
import { PageCard } from '@/components/page-card';
import { PageHeader } from '@/components/shell';
import { api, groupTopicHref, kindOf, mediaUrl, relTime, type Artifact } from '@/lib/api';

const TABS = [
  { id: 'all', label: '全部' },
  { id: 'page', label: '网页报告' },
  { id: 'image', label: '音视频与图片' },
  { id: 'file', label: '其他文件' },
] as const;

const dirOf = (p: string) => {
  const clean = p.replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx > 0 ? clean.slice(0, idx) : '/workspace';
};

/** 成果：团队里 Bot 发布的网页和产出的文件 */
export default function ResultsPage() {
  const [items, setItems] = useState<Artifact[]>([]);
  const [tab, setTab] = useState<(typeof TABS)[number]['id']>('all');
  const [bot, setBot] = useState('');
  const [group, setGroup] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const load = useCallback(() => api<Artifact[]>('/api/artifacts').then((list) => setItems(Array.isArray(list) ? list : [])), []);
  useEffect(() => { load(); }, [load]);

  const bots = useMemo(() => [...new Map(items.filter((i) => i.bot).map((i) => [i.bot!.id, i.bot!])).values()], [items]);
  const groups = useMemo(
    () =>
      [
        ...new Map(
          items
            .filter((i) => i.conversation?.kind === 'group' && i.conversation.rootGroupId)
            .map((i) => [i.conversation!.rootGroupId!, { id: i.conversation!.rootGroupId!, title: i.conversation!.groupTitle || i.conversation!.title }]),
        ).values(),
      ],
    [items],
  );
  const shown = items.filter((i) => {
    if (bot && i.botId !== bot) return false;
    if (group && i.conversation?.rootGroupId !== group) return false;
    const media = i.kind === 'file' && ['image', 'video', 'audio'].includes(kindOf(i.mediaType || i.path || ''));
    return tab === 'all' || (tab === 'page' && i.kind === 'page') || (tab === 'image' && media) || (tab === 'file' && i.kind === 'file' && !media);
  });

  async function publish(f: Artifact) {
    try {
      const p = await api<Artifact>('/api/artifacts/from-file', { method: 'POST', body: { fileId: f.id } });
      setMsg(`✅ 已发布为网页「${p.title}」`);
      load();
    } catch (e: any) { setMsg(`❌ ${e.message}`); }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title="资产库" right={<AssetTabs />} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-5xl space-y-4 px-4 py-6">
          <div className="flex flex-wrap items-center gap-1.5">
            {TABS.map((t) => (
              <button key={t.id} onClick={() => setTab(t.id)} className={`rounded-full border px-3 py-1 text-sm ${tab === t.id ? 'border-accent bg-accent-soft text-accent' : 'border-line hover:bg-hover'}`}>{t.label}</button>
            ))}
            <div className="ml-auto flex flex-wrap items-center gap-1.5">
              {groups.length > 0 && (
                <select className="input w-auto py-1 text-sm" value={group} onChange={(e) => setGroup(e.target.value)} aria-label="按协作群筛选">
                  <option value="">所有协作群</option>
                  {groups.map((g) => <option key={g.id} value={g.id}>群 · {g.title}</option>)}
                </select>
              )}
              {bots.length > 1 && (
                <select className="input w-auto py-1 text-sm" value={bot} onChange={(e) => setBot(e.target.value)} aria-label="按 Bot 筛选">
                  <option value="">所有 Bot</option>
                  {bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
              )}
            </div>
          </div>
          {msg && <div className="text-sm">{msg}</div>}
          {shown.length === 0 && (
            <div className="card p-10 text-center text-muted">
              还没有成果。让 Bot 「把结果做成网页报告」，或者让它生成文件、截图，都会出现在这里。
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {shown.map((a) => (
              <div key={a.id} className="space-y-1.5">
                {a.kind === 'page' ? (
                  <PageCard id={a.id} title={a.title} version={a.version} />
                ) : a.botId && a.path && kindOf(a.mediaType || a.path) === 'image' ? (
                  <ImageCard
                    src={mediaUrl(a.botId, a.path)}
                    downloadSrc={mediaUrl(a.botId, a.path, true)}
                    name={a.title}
                    fillGrid
                    showFooter
                  />
                ) : a.botId && a.path && kindOf(a.mediaType || a.path) === 'video' ? (
                  <VideoCard
                    src={mediaUrl(a.botId, a.path)}
                    downloadSrc={mediaUrl(a.botId, a.path, true)}
                    name={a.title}
                    compact
                    maxHeightClass="max-h-48 w-full"
                  />
                ) : a.botId && a.path && kindOf(a.mediaType || a.path) === 'audio' ? (
                  <div className="flex h-full items-center">
                    <AudioPlayer
                      src={mediaUrl(a.botId, a.path)}
                      downloadSrc={mediaUrl(a.botId, a.path, true)}
                      name={a.title}
                      compact
                    />
                  </div>
                ) : (
                  <div className="flex h-full flex-col justify-between gap-2 rounded-2xl border border-line bg-panel p-3">
                    {a.botId && a.path && (kindOf(a.path) === 'markdown' || kindOf(a.path) === 'html') ? (
                    <MediaPreview src={mediaUrl(a.botId, a.path)} name={a.title} kind={kindOf(a.path)}
                      downloadSrc={mediaUrl(a.botId, a.path, true)} source={{ botId: a.botId, path: a.path }} />
                  ) : <FileChip name={a.title} href={a.botId && a.path ? mediaUrl(a.botId, a.path, true) : undefined} note={a.size ? fmtSize(a.size) : undefined} />}
                    <div className="truncate font-mono text-[11px] text-muted" title={a.path ?? ''}>{a.path}</div>
                    {/\.html?$/i.test(a.path ?? '') && <button className="btn self-start text-xs" onClick={() => publish(a)}>发布为网页</button>}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-1.5 px-1 text-xs text-muted">
                  {a.bot && <Avatar id={a.bot.id} emoji={a.bot.avatar} size={16} />}
                  <span className="truncate">{a.bot?.name ?? '已删除的 Bot'}</span>
                  {a.conversation?.kind === 'group' && a.conversation.groupTitle && (
                    <span className="max-w-[120px] truncate rounded-full bg-hover px-1.5 py-0.2 text-[10px] text-fg/80" title={a.conversation.groupTitle}>
                      群 · {a.conversation.groupTitle}
                    </span>
                  )}
                  <span>· {relTime(a.updatedAt)}</span>
                  {a.shared && <span className="rounded-full bg-accent-soft px-1.5 text-[10px] text-accent">已分享</span>}
                  <span className="ml-auto flex shrink-0 items-center gap-2">
                    {a.kind === 'file' && a.path?.startsWith('/workspace/') && (
                      <Link
                        className="hover:text-accent"
                        title={`定位云电脑目录：${dirOf(a.path)}`}
                        href={`/files?path=${encodeURIComponent(dirOf(a.path))}&select=${encodeURIComponent(a.path)}`}
                      >
                        目录
                      </Link>
                    )}
                    {a.conversationId && (
                      <Link
                        className="hover:text-accent"
                        href={
                          a.conversation?.kind === 'group'
                            ? groupTopicHref(a.conversation.rootGroupId || a.conversation.id, a.conversation.id)
                            : a.botId
                              ? `/b/${a.botId}?c=${a.conversationId}`
                              : '#'
                        }
                      >
                        来源 →
                      </Link>
                    )}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
