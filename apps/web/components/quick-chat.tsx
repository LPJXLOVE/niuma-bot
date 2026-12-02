'use client';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { api, groupTopicHref, refreshSidebar, relTime, type BotOverview, type GroupInfo } from '@/lib/api';
import { getDesktopBridge } from '@/lib/desktop';
import { useI18n, useMessages } from '@/lib/i18n';
import { shellMessages } from '@/lib/i18n/locales/shell';
import { Avatar } from './avatar';
import { Dialog } from './dialog';
import { SearchIcon } from './icons';

interface SearchResult {
  topics: {
    id: string;
    title: string;
    kind: string;
    botId: string;
    botName: string;
    rootGroupId: string | null;
    groupTitle: string | null;
    updatedAt: string;
  }[];
  messages: {
    conversationId: string;
    title: string;
    kind: string;
    rootGroupId: string | null;
    groupTitle: string | null;
    botId: string;
    botName: string;
    snippet: string;
    createdAt: string;
  }[];
  artifacts: {
    id: string;
    kind: 'page' | 'file';
    title: string;
    path: string | null;
    botId: string | null;
    botName: string | null;
    conversationId: string | null;
    conversationKind: string | null;
    rootGroupId: string | null;
    groupTitle: string | null;
    updatedAt: string;
  }[];
}

interface NavHit {
  key: string;
  section: string;
  title: string;
  sub?: string;
  badge?: string;
  href: string;
  avatar?: { id: string; emoji: string };
}

const dirOf = (p: string) => {
  const clean = p.replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx > 0 ? clean.slice(0, idx) : '/workspace';
};

/** ⌘K（Windows 上 Ctrl+K）：全团队统一检索（Bot / 协作群与期次 / 历史消息 / 成果文件）+ 快捷对话 */
export function QuickChat({ bots, groups }: { bots: BotOverview[] | null; groups?: GroupInfo[] | null }) {
  const router = useRouter();
  const { locale, t: tc } = useI18n();
  const t = useMessages(shellMessages);
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<'search' | 'chat'>('search');
  const [query, setQuery] = useState('');
  const [remote, setRemote] = useState<SearchResult | null>(null);
  const [searching, setSearching] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);

  const [text, setText] = useState('');
  const [botId, setBotId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        if (!open && document.querySelector('dialog:modal')) return;
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  useEffect(() => {
    const desktop = getDesktopBridge();
    if (!desktop) return;
    return desktop.onQuickChat(() => {
      setMode('chat');
      setOpen(true);
    });
  }, []);

  useEffect(() => {
    if (!open) {
      setErr(null);
      setQuery('');
      setRemote(null);
      setActiveIdx(0);
    }
  }, [open]);

  useEffect(() => {
    if (!open || mode !== 'search') return;
    const q = query.trim();
    if (!q) {
      setRemote(null);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(() => {
      api<SearchResult>(`/api/search?q=${encodeURIComponent(q)}`)
        .then((res) => { if (!cancelled) setRemote(res); })
        .catch(() => { if (!cancelled) setRemote(null); })
        .finally(() => { if (!cancelled) setSearching(false); });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, mode, query]);

  const list = bots ?? [];
  const groupList = groups ?? [];
  const current = list.find((b) => b.id === botId) ?? list.find((b) => b.isPrimary) ?? list[0];

  const hits = useMemo<NavHit[]>(() => {
    const q = query.trim().toLowerCase();
    const out: NavHit[] = [];
    const botSection = t('quick.sectionBots');

    for (const g of groupList) {
      if (!q || g.title.toLowerCase().includes(q)) {
        out.push({
          key: `g:${g.id}`,
          section: t('quick.sectionGroups'),
          title: g.title,
          sub: g.preview || t('quick.memberCount', { count: g.members.length }),
          badge: g.topicCount && g.topicCount > 1 ? t('quick.topicCount', { count: g.topicCount }) : undefined,
          href: groupTopicHref(g.id, g.latestTopicId),
        });
      }
      if (!q && out.length >= 4) break;
    }

    let botHits = 0;
    for (const b of list) {
      if (!q || b.name.toLowerCase().includes(q) || (b.preview ?? '').toLowerCase().includes(q)) {
        out.push({
          key: `b:${b.id}`,
          section: botSection,
          title: b.name,
          sub: b.preview || (b.groupTitle ? t('sidebar.inGroup', { title: b.groupTitle }) : undefined),
          href: `/b/${b.id}`,
          avatar: { id: b.id, emoji: b.avatar },
        });
        botHits++;
      }
      if (!q && botHits >= 5) break;
    }

    if (q && remote) {
      for (const topic of remote.topics ?? []) {
        const href = topic.kind === 'group' ? groupTopicHref(topic.rootGroupId || topic.id, topic.id) : `/b/${topic.botId}?c=${topic.id}`;
        out.push({
          key: `t:${topic.id}`,
          section: t('quick.sectionTopics'),
          title: topic.title || t('quick.untitledChat'),
          sub: topic.kind === 'group' ? t('quick.groupPrefix', { title: topic.groupTitle || topic.title }) : topic.botName,
          badge: relTime(topic.updatedAt, locale),
          href,
        });
      }
      for (const m of remote.messages ?? []) {
        const href = m.kind === 'group' ? groupTopicHref(m.rootGroupId || m.conversationId, m.conversationId) : `/b/${m.botId}?c=${m.conversationId}`;
        out.push({
          key: `m:${m.conversationId}`,
          section: t('quick.sectionMessages'),
          title: m.kind === 'group' ? `${m.groupTitle || m.title}${m.groupTitle && m.groupTitle !== m.title ? ` / ${m.title}` : ''}` : `${m.botName} · ${m.title || t('quick.chatFallback')}`,
          sub: m.snippet,
          badge: relTime(m.createdAt, locale),
          href,
        });
      }
      for (const a of remote.artifacts ?? []) {
        const href =
          a.kind === 'page'
            ? `/pages/${a.id}`
            : a.path?.startsWith('/workspace/')
              ? `/files?path=${encodeURIComponent(dirOf(a.path))}&select=${encodeURIComponent(a.path)}`
              : a.conversationId
                ? a.conversationKind === 'group'
                  ? groupTopicHref(a.rootGroupId || a.conversationId, a.conversationId)
                  : a.botId
                    ? `/b/${a.botId}?c=${a.conversationId}`
                    : '/results'
                : '/results';
        out.push({
          key: `a:${a.id}`,
          section: t('quick.sectionArtifacts'),
          title: a.title,
          sub: a.path || (a.groupTitle ? t('quick.groupPrefix', { title: a.groupTitle }) : a.botName || undefined),
          badge: a.kind === 'page' ? t('quick.webReport') : t('quick.file'),
          href,
        });
      }
    }
    return out;
  }, [groupList, list, query, remote, locale, t]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query, hits.length]);

  function openHit(hit: NavHit) {
    setOpen(false);
    router.push(hit.href);
  }

  async function send() {
    if (!text.trim() || !current || busy) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ conversationId: string }>('/api/chat', { method: 'POST', body: { botId: current.id, text: text.trim() } });
      setText('');
      setOpen(false);
      refreshSidebar();
      router.push(`/b/${current.id}?c=${r.conversationId}`);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  if (!open) return null;

  const grouped = hits.reduce<{ section: string; items: { hit: NavHit; index: number }[] }[]>((acc, hit, index) => {
    const last = acc[acc.length - 1];
    if (last && last.section === hit.section) last.items.push({ hit, index });
    else acc.push({ section: hit.section, items: [{ hit, index }] });
    return acc;
  }, []);

  return (
    <Dialog
      title={mode === 'search' ? t('quick.globalSearch') : t('quick.quickChat')}
      className="max-w-xl"
      dismissOnBackdrop
      onClose={() => setOpen(false)}
      footer={
        mode === 'chat' ? (
          <>
            <span className="mr-auto self-center text-xs text-muted">{t('quick.escClose')}</span>
            <button className="btn-primary py-1 text-sm" disabled={!text.trim() || !current || busy} onClick={send}>
              {busy ? t('quick.sending') : tc('send')}
            </button>
          </>
        ) : (
          <div className="flex w-full items-center justify-between text-[11px] text-muted">
            <span>{t('quick.searchHints')}</span>
            {searching && <span>{t('quick.searching')}</span>}
          </div>
        )
      }
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="inline-flex rounded-full border border-line bg-bg p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setMode('search')}
            className={`rounded-full px-3 py-1 transition ${mode === 'search' ? 'bg-panel font-medium text-fg shadow-xs' : 'text-muted hover:text-fg'}`}
          >
            {t('quick.globalSearch')}
          </button>
          <button
            type="button"
            onClick={() => setMode('chat')}
            className={`rounded-full px-3 py-1 transition ${mode === 'chat' ? 'bg-panel font-medium text-fg shadow-xs' : 'text-muted hover:text-fg'}`}
          >
            {t('quick.quickChat')}
          </button>
        </div>
        <span className="text-[11px] text-muted">⌘K</span>
      </div>
      {mode === 'search' ? (
        <div className="space-y-3">
          <div className="relative">
            <SearchIcon className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" />
            <input
              data-dialog-focus
              aria-label={t('quick.globalSearch')}
              className="input pl-9 text-sm"
              placeholder={t('quick.searchPlaceholder')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setActiveIdx((i) => (hits.length ? (i + 1) % hits.length : 0));
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setActiveIdx((i) => (hits.length ? (i - 1 + hits.length) % hits.length : 0));
                } else if (e.key === 'Enter' && hits[activeIdx]) {
                  e.preventDefault();
                  openHit(hits[activeIdx]);
                }
              }}
            />
          </div>
          <div className="max-h-[52vh] space-y-3 overflow-y-auto pr-0.5">
            {grouped.length === 0 && !searching && (
              <div className="py-8 text-center text-xs text-muted">
                {query.trim() ? t('quick.noResults', { query: query.trim() }) : t('quick.searchPrompt')}
              </div>
            )}
            {grouped.map((g) => (
              <div key={g.section} className="space-y-1">
                <div className="px-2 text-[11px] font-medium text-muted">{g.section}</div>
                {g.items.map(({ hit, index }) => (
                  <button
                    key={hit.key}
                    type="button"
                    onMouseEnter={() => setActiveIdx(index)}
                    onClick={() => openHit(hit)}
                    className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs transition ${
                      index === activeIdx ? 'bg-accent-soft/60 text-fg' : 'hover:bg-hover'
                    }`}
                  >
                    {hit.avatar && <Avatar id={hit.avatar.id} emoji={hit.avatar.emoji} size={22} />}
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-fg">{hit.title}</div>
                      {hit.sub && <div className="truncate text-[11px] text-muted">{hit.sub}</div>}
                    </div>
                    {hit.badge && (
                      <span className="shrink-0 rounded-full bg-hover px-1.5 py-0.5 text-[10px] text-muted">{hit.badge}</span>
                    )}
                  </button>
                ))}
              </div>
            ))}
          </div>
        </div>
      ) : (
        <>
          <div className="mb-2 flex gap-1.5 overflow-x-auto">
            {list.slice(0, 8).map((b) => (
              <button
                key={b.id}
                onClick={() => setBotId(b.id)}
                className={`flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-1 text-sm ${current?.id === b.id ? 'border-accent bg-accent-soft' : 'border-line hover:bg-hover'}`}
              >
                <Avatar id={b.id} emoji={b.avatar} size={18} />
                {b.name}
              </button>
            ))}
          </div>
          <textarea
            data-dialog-focus
            aria-label={t('quick.messageLabel')}
            className="input min-h-20 resize-none"
            placeholder={current ? t('quick.chatPlaceholder', { name: current.name }) : t('quick.noBots')}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
          />
          {err && <p role="alert" className="mt-2 text-xs text-err">{err}</p>}
        </>
      )}
    </Dialog>
  );
}
