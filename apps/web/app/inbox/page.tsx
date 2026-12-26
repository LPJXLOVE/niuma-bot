'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { api, groupTopicHref, kindOf, mediaUrl, relTime, toolLabel, type Approval, type BotOverview, type DecideOpts, type Suggestion, type UserForm } from '@/lib/api';
import { ApprovalCard, type ApprovalDecision } from '@/components/approval-card';
import { SuggestionCard } from '@/components/inbox';
import { Markdown } from '@/components/markdown';
import { Avatar } from '@/components/avatar';
import { CheckIcon, MonitorIcon, RefreshIcon, SmartphoneIcon } from '@/components/icons';
import { LiveView } from '@/components/live-view';
import { MobileLiveView } from '@/components/mobile-live-view';
import { AudioPlayer, BotFile, ImageCard, VideoCard } from '@/components/media';
import { describeCron } from '@/components/routines';
import { UserFormCard } from '@/components/user-form';
import { isProcessArtifact } from '@/lib/artifact-view';
import { useI18n, useMessages } from '@/lib/i18n';
import { chatMessages } from '@/lib/i18n/locales/chat';
import { groupMessages } from '@/lib/i18n/locales/group';

interface InboxApproval extends Approval {
  botId: string;
  botName: string;
  botAvatar: string;
  conversationId: string;
  conversationTitle: string;
  conversationKind?: string;
  rootGroupId?: string | null;
  createdAt?: string;
}

interface InboxForm extends UserForm {
  botId: string;
  botName: string;
  botAvatar: string;
  conversationId: string;
  conversationTitle: string;
  conversationKind?: string;
  rootGroupId?: string | null;
}

interface InboxReview {
  id: string;
  botId: string;
  botName: string;
  botAvatar: string;
  conversationId: string;
  conversationTitle: string;
  conversationKind?: string;
  rootGroupId?: string | null;
  title: string;
  summary: string;
  pageId: string | null;
  path: string | null;
  url: string | null;
  status: string;
  createdAt: string;
}

interface InboxDelivery {
  id: string;
  kind: 'file' | 'page' | 'link';
  title: string;
  path: string | null;
  url?: string | null;
  mediaType: string | null;
  size: number | null;
  description?: string | null;
  updatedAt: string;
  botId: string;
  botName: string;
  botAvatar: string;
  conversationId: string;
  conversationTitle: string;
  conversationKind?: string;
  rootGroupId?: string | null;
}

interface InboxMemory {
  id: string;
  botId: string;
  botName: string;
  botAvatar: string;
  conversationId: string | null;
  title: string | null;
  content: string;
  kind: string | null;
  trustNote: string | null;
  createdAt: string;
}

interface InboxFailedRoutine {
  routineId: string;
  routineName: string;
  botId: string;
  botName: string;
  botAvatar: string;
  conversationId: string;
  runId: string;
  error: string;
  failedAt: string;
}

interface InboxFailedFactory {
  runId: string;
  factoryId: string;
  factoryName: string;
  currentStep: number;
  totalSteps: number;
  botId: string | null;
  botName: string;
  conversationId: string | null;
  error: string;
  failedAt: string;
}

interface InboxActiveRun {
  id: string;
  status: string;
  trigger: string;
  createdAt: string;
  botId: string;
  botName: string;
  botAvatar: string;
  conversationId: string;
  conversationTitle: string;
  conversationKind?: string;
  rootGroupId?: string | null;
  waitingTakeover?: boolean;
  waitingTakeoverTarget?: 'browser' | 'mobile' | null;
  waitingApprovalId?: string | null;
  currentTool?: string | null;
  currentHint?: string | null;
}

interface InboxRecentRun {
  id: string;
  status: 'succeeded' | 'failed' | 'cancelled' | string;
  trigger: string;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  botId: string;
  botName: string;
  botAvatar: string;
  conversationId: string;
  conversationTitle: string;
  conversationKind?: string;
  rootGroupId?: string | null;
}

function fmtElapsed(sinceIso: string, nowMs: number): string {
  const sec = Math.max(0, Math.floor((nowMs - Date.parse(sinceIso)) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

interface InboxTodayStats {
  runs: number;
  succeeded: number;
  failed: number;
  totalTokens: number;
  costUsd: number | null;
}

interface InboxDigestItem {
  sentAt: string;
  content: string;
  stats: { done: number; failed: number; pending: number };
}

interface InboxDigest {
  enabled: boolean;
  lastSentAt: string | null;
  content: string | null;
  stats?: { done: number; failed: number; pending: number } | null;
  live?: InboxDigestItem | null;
  history?: InboxDigestItem[];
}

interface InboxData {
  /** 最近一份每日简报 */
  latestDigest?: InboxDigest | null;
  /** 巡视发现与主动跟进：等你决定「去做」还是「不用了」 */
  findings?: Suggestion[];
  approvals: InboxApproval[];
  forms?: InboxForm[];
  reviews: InboxReview[];
  memories?: InboxMemory[];
  failedRoutines?: InboxFailedRoutine[];
  failedFactories?: InboxFailedFactory[];
  deliveries: InboxDelivery[];
  activeRuns?: InboxActiveRun[];
  recentRuns?: InboxRecentRun[];
  todayStats?: InboxTodayStats;
  healthAlerts?: { kind: string; title: string; detail: string; href: string }[];
  counts: { approvals: number; forms?: number; reviews: number; memories?: number; failedRoutines?: number; failedFactories?: number; total: number };
}

interface TeamRoutine {
  id: string;
  name: string;
  triggerType: 'cron' | 'email' | 'webhook' | 'once' | 'github' | 'event_source';
  cron: string;
  timezone: string;
  enabled: boolean;
  newTopic?: boolean;
  nextRunAt?: string | null;
  lastRunAt?: string | null;
  targetKind: 'group' | 'bot';
  targetId: string;
  targetName: string;
  targetAvatar: string | null;
  lastStatus: string | null;
  lastError: string | null;
}

const convHref = (botId: string, convId: string, kind?: string, rootGroupId?: string | null) =>
  kind === 'group' ? groupTopicHref(rootGroupId || convId, convId) : `/b/${botId}?c=${convId}`;

function ReviewItem({ r, onDone }: { r: InboxReview; onDone: () => void }) {
  const { locale, t: tc } = useI18n();
  const t = useMessages(groupMessages);
  const [askChanges, setAskChanges] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function decide(decision: 'approve' | 'changes' | 'cancel') {
    if (decision === 'changes' && !feedback.trim()) {
      setError(t('inbox.changesRequired'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api(`/api/reviews/${r.id}`, { method: 'POST', body: { decision, feedback } });
      onDone();
    } catch (e: any) {
      setError(e?.message ?? t('inbox.submitFailed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-2xl border border-line bg-panel p-4 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Avatar id={r.botId} emoji={r.botAvatar} size={24} />
          <span className="font-medium text-sm">{r.botName}</span>
          <span className="truncate text-xs text-muted">· {r.conversationTitle}</span>
          <span className="shrink-0 text-xs text-muted">· {relTime(r.createdAt, locale)}</span>
        </div>
        <Link href={convHref(r.botId, r.conversationId, r.conversationKind, r.rootGroupId)} className="shrink-0 text-xs text-accent hover:underline">
          {t('inbox.viewConversation')}
        </Link>
      </div>
      <div>
        <div className="font-medium">{r.title}</div>
        {r.summary && <p className="mt-1 whitespace-pre-wrap text-sm text-muted">{r.summary}</p>}
      </div>
      {r.path && (
        <div>
          <BotFile path={r.path} ownerId={r.botId} compact />
        </div>
      )}
      {r.pageId && (
        <Link href={`/pages/${r.pageId}`} className="inline-block text-xs text-accent hover:underline">
          {t('inbox.openWebResult')}
        </Link>
      )}
      {r.url && (
        <a href={r.url} target="_blank" rel="noreferrer" className="inline-block text-xs text-accent hover:underline">
          {t('inbox.openLink')}
        </a>
      )}
      {askChanges && (
        <textarea
          className="input min-h-20 resize-y text-sm"
          placeholder={t('inbox.changesPlaceholder')}
          value={feedback}
          onChange={(e) => setFeedback(e.target.value)}
          autoFocus
        />
      )}
      {error && <div className="text-xs text-err">{error}</div>}
      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        <button type="button" className="btn-primary h-8 px-3 text-xs" disabled={busy} onClick={() => decide('approve')}>
          {busy ? t('inbox.submitting') : t('inbox.approve')}
        </button>
        {!askChanges ? (
          <>
            <button type="button" className="btn h-8 px-3 text-xs" disabled={busy} onClick={() => setAskChanges(true)}>
              {t('inbox.requestChanges')}
            </button>
            <button type="button" className="btn h-8 px-3 text-xs text-muted" disabled={busy} onClick={() => decide('cancel')}>
              {tc('cancel')}
            </button>
          </>
        ) : (
          <>
            <button type="button" className="btn-danger h-8 px-3 text-xs" disabled={busy} onClick={() => decide('changes')}>
              {t('inbox.sendChanges')}
            </button>
            <button type="button" className="btn h-8 px-3 text-xs" disabled={busy} onClick={() => { setAskChanges(false); setError(null); }}>
              {tc('cancel')}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

const FRAME_SHOT_RE = /^(?:shot|frame)[-_]?\d+\.(?:png|jpe?g|webp)$/i;
const isInboxProcessItem = (d: InboxDelivery) =>
  isProcessArtifact(d) || (d.kind === 'file' && FRAME_SHOT_RE.test(d.title));

const isMediaDelivery = (d: InboxDelivery) => {
  if (d.kind !== 'file' || !d.path) return false;
  const k = kindOf(d.mediaType || d.path);
  return k === 'image' || k === 'video' || k === 'audio';
};

const deliveryPriority = (d: InboxDelivery) => {
  if (d.kind === 'page' || d.kind === 'link') return 0;
  const k = kindOf(d.mediaType || d.path || '');
  if (k === 'video') return 1;
  if (k === 'html') return 2;
  if (k === 'image') return 2;
  if (k === 'markdown' || k === 'text') return 3;
  if (k === 'audio') return 4;
  return 5;
};

const dirOfWorkspace = (p?: string | null) => {
  if (!p || !p.startsWith('/workspace/')) return null;
  const clean = p.replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx > 0 ? clean.slice(0, idx) : '/workspace';
};

const fmtBytes = (n?: number | null) => {
  if (!n || n <= 0) return null;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
};

function DeliveryThumb({ d }: { d: InboxDelivery }) {
  const metaSummary = [d.description?.trim(), fmtBytes(d.size)].filter(Boolean).join(' · ') || undefined;
  if (d.kind === 'page') {
    return (
      <Link href={`/pages/${d.id}`} title={metaSummary} className="inline-flex items-center gap-1.5 rounded-xl border border-line bg-bg/60 px-2.5 py-1.5 text-xs transition hover:bg-hover">
        <span>🌐</span>
        <span className="max-w-48 truncate font-medium">{d.title}</span>
      </Link>
    );
  }
  if (d.kind === 'link' && d.url) {
    return (
      <a href={d.url} target="_blank" rel="noopener noreferrer" title={metaSummary || d.url} className="inline-flex items-center gap-1.5 rounded-xl border border-line bg-bg/60 px-2.5 py-1.5 text-xs transition hover:border-accent/45 hover:bg-hover">
        <span>🔗</span>
        <span className="max-w-52 truncate font-medium text-fg">{d.title}</span>
      </a>
    );
  }
  if (!d.path) return null;
  const k = kindOf(d.mediaType || d.path);
  const src = mediaUrl(d.botId, d.path);
  const dl = mediaUrl(d.botId, d.path, true);
  if (k === 'image') {
    return (
      <ImageCard
        src={src}
        name={d.title}
        downloadSrc={dl}
        summary={metaSummary}
        compact
        showFooter
        imgClassName="block h-24 w-auto object-cover"
      />
    );
  }
  if (k === 'video') {
    return (
      <div className="max-w-[260px]">
        <VideoCard src={src} name={d.title} downloadSrc={dl} summary={metaSummary} compact maxHeightClass="max-h-36" />
      </div>
    );
  }
  if (k === 'audio') {
    return <AudioPlayer src={src} name={d.title} downloadSrc={dl} compact />;
  }
  return <BotFile path={d.path} ownerId={d.botId} compact />;
}

interface DeliveryGroup {
  key: string;
  botId: string;
  botName: string;
  botAvatar: string;
  contributors: { id: string; name: string; avatar: string }[];
  conversationId: string;
  conversationTitle: string;
  conversationKind?: string;
  rootGroupId?: string | null;
  updatedAt: string;
  items: InboxDelivery[];
}

function DeliveryGroupCard({ g }: { g: DeliveryGroup }) {
  const { locale } = useI18n();
  const t = useMessages(groupMessages);
  const [expanded, setExpanded] = useState(false);
  const primary = g.items
    .filter((d) => !isInboxProcessItem(d))
    .sort((a, b) => deliveryPriority(a) - deliveryPriority(b));
  const process = g.items.filter((d) => isInboxProcessItem(d));

  // 默认最多展示 4 个主交付物；多视频/多图同时有文本报告或网页时预留 1 个位置，避免报告被挤进折叠区
  const defaultShown = (() => {
    if (primary.length === 0) return process.slice(0, 2);
    if (primary.length <= 4) return primary;
    const top4 = primary.slice(0, 4);
    const hasDocInTop4 = top4.some((d) => !isMediaDelivery(d));
    const firstDoc = !hasDocInTop4 ? primary.slice(4).find((d) => !isMediaDelivery(d)) : undefined;
    return firstDoc ? [...primary.slice(0, 3), firstDoc] : top4;
  })();
  const shown = expanded ? [...primary, ...process] : defaultShown;
  const hiddenCount = g.items.length - defaultShown.length;
  const mediaItems = shown.filter(isMediaDelivery);
  const docItems = shown.filter((d) => !isMediaDelivery(d));
  const candidateDirs = [...primary, ...process].map((d) => dirOfWorkspace(d.path)).filter((x): x is string => !!x);
  const firstDir = candidateDirs.find((dir) => dir !== '/workspace/screenshots') ?? candidateDirs[0] ?? null;
  const isGroup = g.conversationKind === 'group';

  return (
    <div className="space-y-2.5 rounded-2xl border border-line bg-panel p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="flex shrink-0 -space-x-1.5">
            {g.contributors.slice(0, 3).map((c) => (
              <span key={c.id} className="rounded-full ring-2 ring-panel">
                <Avatar id={c.id} emoji={c.avatar} size={20} />
              </span>
            ))}
          </span>
          {isGroup ? (
            <>
              <span className="shrink-0 rounded-full bg-accent-soft px-1.5 py-0.2 text-[10px] font-medium text-accent">{t('inbox.groupBadge')}</span>
              <span className="truncate font-medium text-fg">{g.conversationTitle}</span>
            </>
          ) : (
            <>
              <span className="shrink-0 font-medium text-fg">{g.botName}</span>
              <span className="truncate text-muted">· {g.conversationTitle}</span>
            </>
          )}
          <span className="shrink-0 text-muted">· {relTime(g.updatedAt, locale)}</span>
        </div>
        <div className="flex shrink-0 items-center gap-2.5">
          {firstDir && (
            <Link href={`/files?path=${encodeURIComponent(firstDir)}`} className="text-muted hover:text-fg">
              {t('inbox.folder')}
            </Link>
          )}
          <Link href={convHref(g.botId, g.conversationId, g.conversationKind, g.rootGroupId)} className="text-accent hover:underline">
            {isGroup ? t('inbox.enterGroup') : t('inbox.enterConversation')}
          </Link>
        </div>
      </div>

      {mediaItems.length > 0 && (
        <div className="flex flex-wrap items-start gap-2">
          {mediaItems.map((d) => <DeliveryThumb key={d.id} d={d} />)}
        </div>
      )}

      {docItems.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {docItems.map((d) => <DeliveryThumb key={d.id} d={d} />)}
        </div>
      )}

      {hiddenCount > 0 && (
        <div className="pt-0.5">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="text-[11px] text-muted transition hover:text-fg"
          >
            {expanded
              ? t('inbox.collapseFiles')
              : primary.length > 0 && process.length === hiddenCount
                ? t('inbox.expandProcessFiles', { count: process.length })
                : t('inbox.expandRemaining', { hidden: hiddenCount, total: g.items.length })}
          </button>
        </div>
      )}
    </div>
  );
}

export default function InboxPage() {
  const { locale, t: tc } = useI18n();
  const t = useMessages(groupMessages);
  const tChat = useMessages(chatMessages);
  const [data, setData] = useState<InboxData | null>(null);
  const [screen, setScreen] = useState<{ open: boolean; control: boolean; botId?: string; approvalId?: string }>({ open: false, control: false });
  const [mobileScreen, setMobileScreen] = useState<{ open: boolean; control: boolean; botId?: string; approvalId?: string; deviceId?: string }>({ open: false, control: false });
  const finishTakeover = useCallback(() => {
    setScreen({ open: false, control: false });
    setMobileScreen({ open: false, control: false });
  }, []);
  const [routines, setRoutines] = useState<TeamRoutine[]>([]);
  const [routineBusyId, setRoutineBusyId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [res, rs] = await Promise.all([
        api<InboxData>('/api/inbox'),
        api<TeamRoutine[]>('/api/routines').catch(() => []),
      ]);
      setData(res);
      setRoutines(Array.isArray(rs) ? rs : []);
      setError(null);
    } catch (e: any) {
      setError(e?.message ?? t('inbox.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(load, 10_000);
    window.addEventListener('openbot:refresh', load);
    window.addEventListener('openbot:artifacts', load);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('openbot:refresh', load);
      window.removeEventListener('openbot:artifacts', load);
    };
  }, [load]);

  async function decideApproval(id: string, decision: ApprovalDecision, opts: DecideOpts = {}) {
    try {
      await api(`/api/approvals/${id}`, { method: 'POST', body: { decision, ...opts } });
      await load();
      window.dispatchEvent(new Event('openbot:refresh'));
    } catch (e: any) {
      setError(e?.message ?? t('inbox.actionFailed'));
    }
  }

  const router = useRouter();
  const [editingMemId, setEditingMemId] = useState<string | null>(null);
  const [editingMemContent, setEditingMemContent] = useState('');
  const [inboxTab, setInboxTab] = useState<'pending' | 'digest' | 'activity'>('pending');
  const [digestIdx, setDigestIdx] = useState(0);
  const [digestBusy, setDigestBusy] = useState(false);
  const [digestAskBusy, setDigestAskBusy] = useState(false);
  const [stoppingRunId, setStoppingRunId] = useState<string | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [bots, setBots] = useState<BotOverview[]>([]);
  const [dispatchBotId, setDispatchBotId] = useState('');
  const [dispatchText, setDispatchText] = useState('');
  const [dispatchBusy, setDispatchBusy] = useState(false);

  useEffect(() => {
    api<BotOverview[]>('/api/bots/overview')
      .then((list) => {
        setBots(list);
        if (list.length > 0) setDispatchBotId((cur) => cur || list[0].id);
      })
      .catch(() => {});
  }, []);

  async function quickDispatch(e: React.FormEvent) {
    e.preventDefault();
    if (!dispatchBotId || !dispatchText.trim() || dispatchBusy) return;
    setDispatchBusy(true);
    setError(null);
    try {
      await api('/api/chat', { method: 'POST', body: { botId: dispatchBotId, text: dispatchText.trim() } });
      setDispatchText('');
      await load();
      window.dispatchEvent(new Event('openbot:refresh'));
    } catch (err: any) {
      setError(err?.message ?? t('inbox.actionFailed'));
    } finally {
      setDispatchBusy(false);
    }
  }

  const hasActiveRuns = (data?.activeRuns?.length ?? 0) > 0;
  useEffect(() => {
    if (!hasActiveRuns) return;
    const tick = window.setInterval(() => setNowTick(Date.now()), 1000);
    const poll = window.setInterval(load, 4000);
    return () => {
      window.clearInterval(tick);
      window.clearInterval(poll);
    };
  }, [hasActiveRuns, load]);

  async function stopRun(runId: string) {
    setStoppingRunId(runId);
    try {
      await api(`/api/runs/${runId}/cancel`, { method: 'POST' });
      await load();
      window.dispatchEvent(new Event('openbot:refresh'));
    } catch (e: any) {
      setError(e?.message ?? t('inbox.actionFailed'));
    } finally {
      setStoppingRunId(null);
    }
  }

  useEffect(() => {
    const q = new URLSearchParams(window.location.search).get('tab');
    if (q === 'pending' || q === 'digest' || q === 'activity') setInboxTab(q);
  }, []);

  async function generateDigestNow() {
    setDigestBusy(true);
    try {
      // 前台刷新只拉取实时过去 24h 报表，不触发定时推送、不发通知、不写主 Bot 对话
      await load();
      setDigestIdx(0);
    } catch (e: any) {
      setError(e?.message ?? t('inbox.actionFailed'));
    } finally {
      setDigestBusy(false);
    }
  }

  async function askPrimaryDigest(content?: string) {
    setDigestAskBusy(true);
    try {
      const r = await api<{ botId: string; conversationId: string }>('/api/settings/digest/ask', {
        method: 'POST',
        body: content ? { content } : {},
      });
      router.push(`/b/${r.botId}?c=${r.conversationId}`);
    } catch (e: any) {
      setError(e?.message ?? t('inbox.actionFailed'));
    } finally {
      setDigestAskBusy(false);
    }
  }

  async function decideMemory(id: string, action: 'approve' | 'delete', editedContent?: string) {
    try {
      if (action === 'approve') {
        await api(`/api/memories/${id}/approve`, {
          method: 'POST',
          ...(editedContent !== undefined ? { body: { content: editedContent } } : {}),
        });
      } else {
        await api(`/api/memories/${id}`, { method: 'DELETE' });
      }
      if (editingMemId === id) setEditingMemId(null);
      await load();
      window.dispatchEvent(new Event('openbot:refresh'));
    } catch (e: any) {
      setError(e?.message ?? t('inbox.actionFailed'));
    }
  }

  async function dismissFailure(kind: 'routine' | 'factory', runId: string) {
    try {
      await api('/api/inbox/dismiss', { method: 'POST', body: { kind, runId } });
      await load();
      window.dispatchEvent(new Event('openbot:refresh'));
    } catch (e: any) {
      setError(e?.message ?? t('inbox.actionFailed'));
    }
  }

  async function pauseRoutineById(routineId: string) {
    setRoutineBusyId(routineId);
    try {
      await api(`/api/routines/${routineId}`, { method: 'PATCH', body: { enabled: false } });
      await load();
      window.dispatchEvent(new Event('openbot:refresh'));
    } catch (e: any) {
      setError(e?.message ?? t('inbox.toggleRoutineFailed'));
    } finally {
      setRoutineBusyId(null);
    }
  }

  async function rerunRoutine(routineId: string, retryRunId?: string) {
    setRoutineBusyId(routineId);
    try {
      await api(`/api/routines/${routineId}/run`, { method: 'POST', body: retryRunId ? { retryRunId } : {} });
      await load();
      window.dispatchEvent(new Event('openbot:refresh'));
    } catch (e: any) {
      setError(e?.message ?? t('inbox.rerunFailed'));
    } finally {
      setRoutineBusyId(null);
    }
  }

  async function toggleRoutine(r: TeamRoutine) {
    setRoutineBusyId(r.id);
    try {
      await api(`/api/routines/${r.id}`, { method: 'PATCH', body: { enabled: !r.enabled } });
      await load();
    } catch (e: any) {
      setError(e?.message ?? t('inbox.toggleRoutineFailed'));
    } finally {
      setRoutineBusyId(null);
    }
  }

  async function resumeFactory(runId: string) {
    try {
      await api(`/api/factory-runs/${runId}/resume`, { method: 'POST' });
      await load();
      window.dispatchEvent(new Event('openbot:refresh'));
    } catch (e: any) {
      setError(e?.message ?? t('inbox.resumeFactoryFailed'));
    }
  }

  // 近期交付：协作群按同一期次合并，个人对话按对话合并
  const deliveryGroups = (() => {
    const map = new Map<string, DeliveryGroup>();
    for (const d of data?.deliveries ?? []) {
      const key = d.conversationKind === 'group' ? `group:${d.conversationId}` : `${d.conversationId}:${d.botId}`;
      const existing = map.get(key);
      if (existing) {
        existing.items.push(d);
        if (!existing.contributors.some((c) => c.id === d.botId)) {
          existing.contributors.push({ id: d.botId, name: d.botName, avatar: d.botAvatar });
        }
      } else {
        map.set(key, {
          key,
          botId: d.botId,
          botName: d.botName,
          botAvatar: d.botAvatar,
          contributors: [{ id: d.botId, name: d.botName, avatar: d.botAvatar }],
          conversationId: d.conversationId,
          conversationTitle: d.conversationTitle,
          conversationKind: d.conversationKind,
          rootGroupId: d.rootGroupId,
          updatedAt: d.updatedAt,
          items: [d],
        });
      }
    }
    return [...map.values()];
  })();

  const pendingTotal = data?.counts.total ?? 0;
  const pendingApprovalRunIds = new Set([
    ...(data?.approvals ?? []).map((a) => a.runId),
    ...(data?.forms ?? []).map((f) => f.runId),
  ]);
  // 已有待审批/人工接管卡片的任务直接归入下方待处理区，避免同一阻塞任务在「正在运行」和「待批准」重复显示两次
  const liveRuns = (data?.activeRuns ?? []).filter((r) => !pendingApprovalRunIds.has(r.id));
  const activeScreenApproval = screen.approvalId
    ? data?.approvals.find((a) => a.id === screen.approvalId && a.toolName === 'request_human_takeover')
    : data?.approvals.find((a) => a.toolName === 'request_human_takeover' && (a.input as any)?.target !== 'mobile');
  const activeMobileApproval = mobileScreen.approvalId
    ? data?.approvals.find((a) => a.id === mobileScreen.approvalId && a.toolName === 'request_human_takeover')
    : data?.approvals.find((a) => a.toolName === 'request_human_takeover' && (a.input as any)?.target === 'mobile');

  const digestOptions: Array<InboxDigestItem & { isLive?: boolean }> = [
    ...(data?.latestDigest?.live ? [{ ...data.latestDigest.live, isLive: true }] : []),
    ...(data?.latestDigest?.history ?? []),
  ];
  const activeDigest = digestOptions[digestIdx] ?? digestOptions[0] ?? null;
  const activityCount = (data?.recentRuns?.length ?? 0) + deliveryGroups.length + routines.length;

  return (
    <div className="flex h-full min-h-0">
    <div className="min-h-0 flex-1 overflow-y-auto px-4 py-6 md:px-8">
      <div className="mx-auto max-w-4xl space-y-5">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-xl font-semibold">{t('inbox.commandCenter')}</h1>
            <nav className="inline-flex rounded-xl border border-line bg-panel p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setInboxTab('pending')}
                className={`flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${inboxTab === 'pending' ? 'bg-accent text-white shadow-sm' : 'text-muted hover:text-fg'}`}
              >
                <span>{t('inbox.tabPending')}</span>
                {pendingTotal > 0 && (
                  <span className={`rounded-full px-1.5 py-0 text-[10px] tabular-nums ${inboxTab === 'pending' ? 'bg-white/20 text-white' : 'bg-warn-soft text-warn'}`}>
                    {pendingTotal}
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => setInboxTab('digest')}
                className={`flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${inboxTab === 'digest' ? 'bg-accent text-white shadow-sm' : 'text-muted hover:text-fg'}`}
              >
                <span>{t('inbox.tabDigest')}</span>
              </button>
              <button
                type="button"
                onClick={() => setInboxTab('activity')}
                className={`flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${inboxTab === 'activity' ? 'bg-accent text-white shadow-sm' : 'text-muted hover:text-fg'}`}
              >
                <span>{t('inbox.tabActivity')}</span>
                {activityCount > 0 && (
                  <span className={`rounded-full px-1.5 py-0 text-[10px] tabular-nums ${inboxTab === 'activity' ? 'bg-white/20 text-white' : 'bg-hover text-muted'}`}>
                    {activityCount}
                  </span>
                )}
              </button>
            </nav>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" className="icon-btn" title={tc('refresh')} aria-label={tc('refresh')} onClick={() => void load()}>
              <RefreshIcon className="size-4" />
            </button>
          </div>
        </header>

        {data?.todayStats && (
          <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-2 rounded-xl border border-line bg-panel px-4 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
              <span className="flex items-center gap-1.5">
                <span className="text-muted">{t('inbox.statTodayRuns')}</span>
                <span className="font-semibold tabular-nums text-fg">{data.todayStats.runs}</span>
                {data.todayStats.failed > 0 && (
                  <span className="text-err">{t('inbox.statFailed', { count: data.todayStats.failed })}</span>
                )}
              </span>
              <span className="flex items-center gap-1.5">
                <span className="text-muted">{t('inbox.statActive')}</span>
                <span className="font-semibold tabular-nums text-accent">{data.activeRuns?.length ?? 0}</span>
              </span>
              <span className="flex items-center gap-1.5">
                <span className="text-muted">{t('inbox.statTodayTokens')}</span>
                <span className="font-semibold tabular-nums text-fg">
                  {data.todayStats.totalTokens >= 1_000_000
                    ? `${(data.todayStats.totalTokens / 1_000_000).toFixed(1)}M`
                    : data.todayStats.totalTokens >= 1_000
                      ? `${Math.round(data.todayStats.totalTokens / 1_000)}k`
                      : data.todayStats.totalTokens}
                </span>
              </span>
            </div>
            <Link href="/usage" className="flex items-center gap-1.5 text-muted transition hover:text-accent">
              <span>{t('inbox.statTodayCost')}</span>
              <span className="font-semibold tabular-nums text-fg">
                {data.todayStats.costUsd !== null ? `$${data.todayStats.costUsd.toFixed(2)}` : '—'}
              </span>
              <span>→</span>
            </Link>
          </div>
        )}

        {error && <div className="rounded-xl bg-err/10 px-3 py-2 text-xs text-err">{error}</div>}

        {loading && !data ? (
          <div className="py-12 text-center text-sm text-muted">{tc('loading')}</div>
        ) : inboxTab === 'digest' ? (
          <section aria-label={t('inbox.digestTitle')} className="overflow-hidden rounded-2xl border border-line bg-panel">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                {digestOptions.length > 1 ? (
                  <select
                    className="input h-7 w-auto py-0 text-xs"
                    value={digestIdx}
                    onChange={(e) => setDigestIdx(Number(e.target.value))}
                  >
                    {digestOptions.map((item, idx) => (
                      <option key={item.sentAt + idx} value={idx}>
                        {item.isLive
                          ? t('inbox.digestLiveOption')
                          : new Date(item.sentAt).toLocaleString(locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                      </option>
                    ))}
                  </select>
                ) : activeDigest?.isLive ? (
                  <span className="text-muted">{t('inbox.digestLiveOption')}</span>
                ) : activeDigest?.sentAt ? (
                  <span className="text-muted">{relTime(activeDigest.sentAt, locale)}</span>
                ) : (
                  <span className="text-muted">{t('inbox.digestEmpty')}</span>
                )}
                {activeDigest?.stats && (
                  <span className="flex items-center gap-1.5">
                    <span className="rounded-full bg-ok/10 px-2 py-0.5 text-[11px] tabular-nums text-ok">
                      {t('inbox.digestStatDone', { count: activeDigest.stats.done })}
                    </span>
                    {activeDigest.stats.failed > 0 && (
                      <span className="rounded-full bg-err/10 px-2 py-0.5 text-[11px] tabular-nums text-err">
                        {t('inbox.digestStatFailed', { count: activeDigest.stats.failed })}
                      </span>
                    )}
                    {activeDigest.stats.pending > 0 && (
                      <span className="rounded-full bg-warn/15 px-2 py-0.5 text-[11px] tabular-nums text-warn">
                        {t('inbox.digestStatPending', { count: activeDigest.stats.pending })}
                      </span>
                    )}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                <Link
                  href="/team?tab=%E6%AF%8F%E6%97%A5%E7%AE%80%E6%8A%A5"
                  className="btn h-7 px-2.5 py-0 text-xs text-muted hover:text-fg"
                >
                  {t('inbox.digestSettings')}
                </Link>
                {activeDigest?.content && (
                  <button
                    type="button"
                    disabled={digestAskBusy}
                    onClick={() => void askPrimaryDigest(activeDigest.content)}
                    className="btn h-7 px-2.5 py-0 text-xs text-accent"
                  >
                    {t('inbox.digestOpenChat')}
                  </button>
                )}
                <button
                  type="button"
                  className="btn-primary h-7 px-3 py-0 text-xs"
                  disabled={digestBusy}
                  onClick={generateDigestNow}
                >
                  {digestBusy ? t('inbox.digestGenerating') : activeDigest ? t('inbox.digestRefresh') : t('inbox.digestGenerate')}
                </button>
              </div>
            </div>
            {activeDigest?.content ? (
              <div className="px-5 py-4 text-sm leading-relaxed">
                <Markdown text={activeDigest.content} />
              </div>
            ) : (
              <div className="px-5 py-12 text-center text-sm text-muted">
                {t('inbox.digestEmpty')}
              </div>
            )}
          </section>
        ) : inboxTab === 'pending' ? (
          <>
            {bots.length > 0 && (
              <form onSubmit={quickDispatch} className="flex items-center gap-2 rounded-2xl border border-line bg-panel p-1.5 shadow-soft focus-within:border-accent/50">
                <select
                  aria-label={t('inbox.dispatchSelectBot')}
                  value={dispatchBotId}
                  onChange={(e) => setDispatchBotId(e.target.value)}
                  className="h-8 max-w-40 shrink-0 truncate rounded-xl border border-line bg-sidebar px-2.5 text-xs font-medium text-fg outline-none hover:bg-hover"
                >
                  {bots.map((b) => (
                    <option key={b.id} value={b.id}>{b.name}</option>
                  ))}
                </select>
                <input
                  value={dispatchText}
                  onChange={(e) => setDispatchText(e.target.value)}
                  disabled={dispatchBusy}
                  placeholder={t('inbox.dispatchPlaceholder')}
                  className="h-8 min-w-0 flex-1 bg-transparent px-2 text-sm text-fg outline-none placeholder:text-muted"
                />
                <button
                  type="submit"
                  disabled={dispatchBusy || !dispatchText.trim() || !dispatchBotId}
                  className="btn-primary h-8 shrink-0 rounded-xl px-3.5 py-0 text-xs"
                >
                  {dispatchBusy ? t('inbox.dispatchSending') : t('inbox.dispatchBtn')}
                </button>
              </form>
            )}

            {(data?.healthAlerts?.length ?? 0) > 0 && (
              <section aria-label={t('inbox.healthAlerts')} className="space-y-1.5">
                {data!.healthAlerts!.map((alert, idx) => (
                  <div key={idx} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-err/25 bg-err/5 px-3.5 py-2 text-xs">
                    <div className="min-w-0 flex-1">
                      <span className="font-medium text-err">{alert.title}</span>
                      {alert.detail && <span className="ml-2 text-muted">{alert.detail}</span>}
                    </div>
                    <Link href={alert.href} className="shrink-0 font-medium text-accent hover:underline">
                      {t('inbox.fixNow')}
                    </Link>
                  </div>
                ))}
              </section>
            )}

            {liveRuns.length > 0 && (
              <section aria-label={t('inbox.runningSection')} className="space-y-2.5">
                <h2 className="flex items-center gap-1.5 text-xs font-medium text-accent">
                  <span className="size-1.5 animate-pulse rounded-full bg-ok" />
                  {t('inbox.runningCount', { count: liveRuns.length })}
                </h2>
                <div className="grid gap-2.5 sm:grid-cols-2">
                  {liveRuns.map((r) => {
                    const stepLabel = r.currentTool ? toolLabel(r.currentTool, locale) : null;
                    return (
                      <div
                        key={r.id}
                        className="flex flex-col justify-between gap-2.5 rounded-2xl border border-accent/25 bg-panel p-3.5 text-xs transition hover:border-accent/45"
                      >
                        <div className="flex items-start gap-2.5">
                          <Avatar id={r.botId} emoji={r.botAvatar} size={28} />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate font-medium text-fg">
                                {r.conversationKind === 'group' ? t('inbox.groupPrefix', { title: r.conversationTitle }) : r.botName}
                              </span>
                              <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted">
                                {fmtElapsed(r.createdAt, nowTick)}
                              </span>
                            </div>
                            <div className="mt-0.5 truncate text-[11px] text-muted">
                              {r.conversationTitle}
                            </div>
                            <div className="mt-1 flex items-center gap-1.5 text-[11px] font-medium text-ok">
                              <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-ok" />
                              <span className="truncate">
                                {r.status === 'queued'
                                  ? t('inbox.queued')
                                  : stepLabel
                                    ? (r.currentHint ? `${stepLabel} · ${r.currentHint}` : stepLabel)
                                    : t('inbox.botRunning', { name: r.botName })}
                              </span>
                            </div>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-line/60 pt-2">
                          <button
                            type="button"
                            onClick={() => setScreen({ open: true, control: false, botId: r.botId })}
                            title={t('inbox.watchScreen')}
                            className="btn h-7 px-2 py-0 text-[11px]"
                          >
                            <MonitorIcon className="size-3.5" />
                            <span>{t('inbox.watchScreen')}</span>
                          </button>
                          <Link
                            href={convHref(r.botId, r.conversationId, r.conversationKind, r.rootGroupId)}
                            className="btn h-7 px-2.5 py-0 text-[11px]"
                          >
                            {t('inbox.enterConversation')}
                          </Link>
                          <button
                            type="button"
                            disabled={stoppingRunId === r.id}
                            onClick={() => void stopRun(r.id)}
                            className="btn h-7 px-2.5 py-0 text-[11px] text-err hover:bg-err/10"
                          >
                            {stoppingRunId === r.id ? t('inbox.stoppingRun') : t('inbox.stopRun')}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {pendingTotal === 0 && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-panel/60 px-4 py-3.5 text-sm text-muted">
                <div className="flex items-center gap-2.5">
                  <span className="flex size-6 items-center justify-center rounded-full bg-ok/15 text-ok">
                    <CheckIcon className="size-3.5" />
                  </span>
                  <span>{t('inbox.emptyPending')}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setInboxTab('digest')}
                  className="text-xs font-medium text-accent hover:underline"
                >
                  {t('inbox.viewDigestBtn')}
                </button>
              </div>
            )}

            {data && (data.forms?.length ?? 0) > 0 && (
              <section aria-label={t('inbox.pendingForms')} className="space-y-3">
                <h2 className="text-xs font-medium text-muted">{t('inbox.pendingForms')} · {data.forms!.length}</h2>
                <div className="space-y-3">
                  {data.forms!.map((f) => (
                    <div key={f.id} className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2 px-1 text-xs text-muted">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <Avatar id={f.botId} emoji={f.botAvatar} size={18} />
                          <span className="font-medium text-fg">{f.botName}</span>
                          <span className="truncate">· {f.conversationTitle}</span>
                          {f.createdAt && <span className="shrink-0">· {relTime(f.createdAt, locale)}</span>}
                        </div>
                        <Link href={convHref(f.botId, f.conversationId, f.conversationKind, f.rootGroupId)} className="shrink-0 text-accent hover:underline">
                          {t('inbox.enterConversation')}
                        </Link>
                      </div>
                      <UserFormCard
                        form={f}
                        conversationId={f.conversationId}
                        onSubmitted={() => {
                          void load();
                          window.dispatchEvent(new Event('openbot:refresh'));
                        }}
                      />
                    </div>
                  ))}
                </div>
              </section>
            )}

            {data && data.approvals.length > 0 && (
              <section aria-label={t('inbox.pendingApprovals')} className="space-y-3">
                <h2 className="text-xs font-medium text-muted">{t('inbox.pendingApprovals')} · {data.approvals.length}</h2>
                <div className="space-y-3">
                  {data.approvals.map((a) => (
                    <div key={a.id} className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2 px-1 text-xs text-muted">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <Avatar id={a.botId} emoji={a.botAvatar} size={18} />
                          <span className="font-medium text-fg">{a.botName}</span>
                          <span className="truncate">· {a.conversationTitle}</span>
                          {a.createdAt && <span className="shrink-0">· {relTime(a.createdAt, locale)}</span>}
                        </div>
                        <Link href={convHref(a.botId, a.conversationId, a.conversationKind, a.rootGroupId)} className="shrink-0 text-accent hover:underline">
                          {t('inbox.enterConversation')}
                        </Link>
                      </div>
                      {a.toolName === 'request_human_takeover' ? (
                        <div className="max-w-[min(560px,90%)] space-y-3 rounded-2xl border border-accent/40 bg-accent-soft p-4">
                          <div className="font-medium">{tChat('page.takeoverTitle', { name: a.botName })}</div>
                          {Boolean((a.input as any)?.reason) && <p className="text-sm">{String((a.input as any)?.reason ?? '')}</p>}
                          <div className="flex flex-wrap gap-2">
                            {(a.input as any)?.target === 'mobile' ? (
                              <button
                                type="button"
                                className="btn"
                                onClick={() => {
                                  setScreen({ open: false, control: false });
                                  setMobileScreen({ open: true, control: true, botId: a.botId, approvalId: a.id, deviceId: (a.input as any)?.deviceId });
                                }}
                              >
                                <SmartphoneIcon className="size-4" /> 打开手机画面
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="btn"
                                onClick={() => {
                                  setMobileScreen({ open: false, control: false });
                                  setScreen({ open: true, control: true, botId: a.botId, approvalId: a.id });
                                }}
                              >
                                <MonitorIcon className="size-4" /> {tChat('page.openLiveView')}
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn-primary"
                              onClick={() => {
                                void decideApproval(a.id, 'approve');
                                if (screen.approvalId === a.id || mobileScreen.approvalId === a.id) finishTakeover();
                              }}
                            >
                              {tChat('page.handBackToBot')}
                            </button>
                            <button
                              type="button"
                              className="btn-danger"
                              onClick={() => {
                                void decideApproval(a.id, 'deny');
                                if (screen.approvalId === a.id || mobileScreen.approvalId === a.id) finishTakeover();
                              }}
                            >
                              {tc('cancel')}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <ApprovalCard a={a} who={a.botName} onDecide={(d, o) => void decideApproval(a.id, d, o)} />
                      )}
                    </div>
                  ))}
                </div>
              </section>
            )}

            {data && (data.findings?.length ?? 0) > 0 && (
              <section aria-label={t('inbox.pendingFindings')} className="space-y-3">
                <h2 className="text-xs font-medium text-muted">{t('inbox.pendingFindings')} · {data.findings!.length}</h2>
                <div className="space-y-2">
                  {data.findings!.map((s) => (
                    <SuggestionCard key={s.id} s={s} onDone={() => { void load(); window.dispatchEvent(new Event('openbot:refresh')); }} />
                  ))}
                </div>
              </section>
            )}

            {data && data.reviews.length > 0 && (
              <section aria-label={t('inbox.pendingReviews')} className="space-y-3">
                <h2 className="text-xs font-medium text-muted">{t('inbox.pendingReviews')} · {data.reviews.length}</h2>
                <div className="space-y-3">
                  {data.reviews.map((r) => (
                    <ReviewItem
                      key={r.id}
                      r={r}
                      onDone={() => {
                        void load();
                        window.dispatchEvent(new Event('openbot:refresh'));
                      }}
                    />
                  ))}
                </div>
              </section>
            )}

            {data && (data.memories?.length ?? 0) > 0 && (
              <section aria-label={t('inbox.pendingMemories')} className="space-y-3">
                <h2 className="text-xs font-medium text-muted">{t('inbox.pendingMemories')} · {data.memories!.length}</h2>
                <div className="space-y-2.5">
                  {data.memories!.map((m) => (
                    <div key={m.id} className="rounded-2xl border border-line bg-panel p-4 space-y-2">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <Avatar id={m.botId} emoji={m.botAvatar} size={20} />
                          <span className="font-medium text-fg">{m.botName}</span>
                          {m.trustNote && <span className="truncate text-warn">· {m.trustNote}</span>}
                          <span className="shrink-0 text-muted">· {relTime(m.createdAt, locale)}</span>
                        </div>
                        {m.conversationId && (
                          <Link href={convHref(m.botId, m.conversationId)} className="shrink-0 text-accent hover:underline">
                            {t('inbox.viewConversation')}
                          </Link>
                        )}
                      </div>
                      {m.title && <div className="text-sm font-medium">{m.title}</div>}
                      {editingMemId === m.id ? (
                        <div className="space-y-2">
                          <textarea
                            className="input min-h-20 resize-y text-sm"
                            value={editingMemContent}
                            onChange={(e) => setEditingMemContent(e.target.value)}
                            autoFocus
                          />
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              disabled={!editingMemContent.trim()}
                              onClick={() => void decideMemory(m.id, 'approve', editingMemContent)}
                              className="btn-primary h-8 px-3 text-xs"
                            >
                              {t('inbox.saveAndApproveMemory')}
                            </button>
                            <button type="button" onClick={() => setEditingMemId(null)} className="btn h-8 px-3 text-xs">
                              {tc('cancel')}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <p className="text-sm leading-relaxed text-fg/90 whitespace-pre-wrap">{m.content}</p>
                          <div className="flex flex-wrap items-center gap-2 pt-0.5">
                            <button type="button" onClick={() => void decideMemory(m.id, 'approve')} className="btn-primary h-8 px-3 text-xs">
                              {t('inbox.approveMemory')}
                            </button>
                            <button
                              type="button"
                              onClick={() => { setEditingMemId(m.id); setEditingMemContent(m.content); }}
                              className="btn h-8 px-3 text-xs"
                            >
                              {t('inbox.editMemory')}
                            </button>
                            <button type="button" onClick={() => void decideMemory(m.id, 'delete')} className="btn h-8 px-3 text-xs text-muted hover:text-err">
                              {t('inbox.discardMemory')}
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  ))}
                </div>
              </section>
            )}

            {data && (data.failedRoutines?.length ?? 0) > 0 && (
              <section aria-label={t('inbox.failedRoutines')} className="space-y-3">
                <h2 className="text-xs font-medium text-muted">{t('inbox.failedRoutines')} · {data.failedRoutines!.length}</h2>
                <div className="space-y-2.5">
                  {data.failedRoutines!.map((r) => (
                    <div key={r.routineId} className="rounded-2xl border border-err/25 bg-panel p-4 space-y-2">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <Avatar id={r.botId} emoji={r.botAvatar} size={20} />
                          <span className="font-medium text-fg">{r.botName}</span>
                          <span className="truncate font-medium text-err">· {r.routineName}</span>
                          <span className="shrink-0 text-muted">· {relTime(r.failedAt, locale)}</span>
                        </div>
                        <Link href={convHref(r.botId, r.conversationId)} className="shrink-0 text-accent hover:underline">
                          {t('inbox.viewConversation')}
                        </Link>
                      </div>
                      <p className="line-clamp-2 text-xs text-muted">{r.error}</p>
                      <div className="flex flex-wrap items-center gap-2 pt-0.5">
                        <button type="button" onClick={() => void rerunRoutine(r.routineId, r.runId)} className="btn-primary h-8 px-3 text-xs">
                          {t('inbox.rerunNow')}
                        </button>
                        <button type="button" onClick={() => void dismissFailure('routine', r.runId)} className="btn h-8 px-3 text-xs">
                          {t('inbox.dismissFailure')}
                        </button>
                        <button type="button" onClick={() => void pauseRoutineById(r.routineId)} className="btn h-8 px-3 text-xs text-muted hover:text-fg">
                          {t('inbox.pauseRoutine')}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {data && (data.failedFactories?.length ?? 0) > 0 && (
              <section aria-label={t('inbox.failedFactories')} className="space-y-3">
                <h2 className="text-xs font-medium text-muted">{t('inbox.failedFactories')} · {data.failedFactories!.length}</h2>
                <div className="space-y-2.5">
                  {data.failedFactories!.map((f) => (
                    <div key={f.runId} className="rounded-2xl border border-err/25 bg-panel p-4 space-y-2">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="font-medium text-fg">{t('inbox.factoryTitle', { name: f.factoryName })}</span>
                          <span className="truncate font-medium text-err">
                            {f.botName
                              ? t('inbox.stoppedAtStepWithBot', { current: f.currentStep, total: f.totalSteps, bot: f.botName })
                              : t('inbox.stoppedAtStep', { current: f.currentStep, total: f.totalSteps })}
                          </span>
                          <span className="shrink-0 text-muted">· {relTime(f.failedAt, locale)}</span>
                        </div>
                        {f.botId && f.conversationId ? (
                          <Link href={convHref(f.botId, f.conversationId)} className="shrink-0 text-accent hover:underline">
                            {t('inbox.viewStepConversation')}
                          </Link>
                        ) : (
                          <Link href="/factories" className="shrink-0 text-accent hover:underline">
                            {t('inbox.viewFactories')}
                          </Link>
                        )}
                      </div>
                      <p className="line-clamp-2 text-xs text-muted">{f.error}</p>
                      <div className="flex flex-wrap items-center gap-2 pt-0.5">
                        <button type="button" onClick={() => void resumeFactory(f.runId)} className="btn-primary h-8 px-3 text-xs">
                          {t('inbox.resumeFromFailedStep')}
                        </button>
                        <button type="button" onClick={() => void dismissFailure('factory', f.runId)} className="btn h-8 px-3 text-xs">
                          {t('inbox.dismissFailure')}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </>
        ) : (
          <>
            {(data?.recentRuns?.length ?? 0) === 0 && deliveryGroups.length === 0 && routines.length === 0 && (
              <div className="rounded-2xl border border-line bg-panel/60 px-4 py-10 text-center text-sm text-muted">
                {t('inbox.activityEmpty')}
              </div>
            )}

            {(data?.recentRuns?.length ?? 0) > 0 && (
              <section aria-label={t('inbox.recentRuns')} className="space-y-2 pt-1">
                <h2 className="text-xs font-medium text-muted">{t('inbox.recentRuns')} · {data!.recentRuns!.length}</h2>
                <div className="grid gap-1.5 sm:grid-cols-2">
                  {data!.recentRuns!.map((r) => (
                    <Link
                      key={r.id}
                      href={convHref(r.botId, r.conversationId, r.conversationKind, r.rootGroupId)}
                      className="flex items-center gap-2 rounded-xl border border-line bg-panel px-3 py-2 text-xs transition hover:border-line-strong"
                    >
                      <Avatar id={r.botId} emoji={r.botAvatar} size={20} />
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium text-fg">{r.botName} · {r.conversationTitle}</div>
                        {r.error && <div className="truncate text-[11px] text-err">{r.error}</div>}
                      </div>
                      <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                        r.status === 'succeeded'
                          ? 'bg-ok/10 text-ok'
                          : r.status === 'failed'
                            ? 'bg-err/10 text-err'
                            : 'bg-hover text-muted'
                      }`}>
                        {r.status === 'succeeded' ? t('inbox.runSucceeded') : r.status === 'failed' ? t('inbox.runFailed') : t('inbox.runCancelled')}
                      </span>
                      {r.finishedAt && <span className="shrink-0 text-[11px] text-muted">{relTime(r.finishedAt, locale)}</span>}
                    </Link>
                  ))}
                </div>
              </section>
            )}

            {deliveryGroups.length > 0 && (
              <section aria-label={t('inbox.recentDeliveries')} className="space-y-3 pt-1">
                <div className="flex items-center justify-between">
                  <h2 className="text-xs font-medium text-muted">{t('inbox.recentDeliveries')} · {deliveryGroups.length}</h2>
                  <Link href="/results" className="text-xs text-muted hover:text-fg">{t('inbox.allResults')}</Link>
                </div>
                <div className="space-y-3">
                  {deliveryGroups.map((g) => <DeliveryGroupCard key={g.key} g={g} />)}
                </div>
              </section>
            )}

            {routines.length > 0 && (
              <section aria-label={t('inbox.teamRoutines')} className="space-y-2.5 pt-1">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="flex items-center gap-2 text-xs font-medium text-muted">
                    <span>{t('inbox.teamRoutines')}</span>
                    <span className="rounded-full bg-hover px-1.5 py-0.5 text-[10px] tabular-nums text-muted">
                      {t('inbox.enabledCount', { enabled: routines.filter((r) => r.enabled).length, total: routines.length })}
                    </span>
                  </h2>
                  <Link href="/usage" className="text-xs text-muted hover:text-fg">{t('inbox.viewUsage')}</Link>
                </div>
                <div className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-panel">
                  {routines.map((r) => {
                    const busy = routineBusyId === r.id;
                    const scheduleText =
                      r.triggerType === 'cron' && r.cron ? describeCron(r.cron) : t(`inbox.trigger.${r.triggerType}`);
                    return (
                      <div key={r.id} className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs">
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className={`inline-block size-1.5 shrink-0 rounded-full ${r.enabled ? 'bg-ok' : 'bg-muted/40'}`} />
                            <span className={`truncate font-medium ${r.enabled ? 'text-fg' : 'text-muted'}`}>{r.name}</span>
                            <Link
                              href={r.targetKind === 'group' ? `/g/${r.targetId}` : `/b/${r.targetId}`}
                              className="rounded-full bg-hover px-2 py-0.5 text-[10px] text-muted transition hover:text-fg"
                            >
                              {r.targetKind === 'group' ? t('inbox.groupPrefix', { title: r.targetName }) : r.targetName}
                            </Link>
                            {r.newTopic && (
                              <span className="rounded-full bg-accent-soft px-1.5 py-0.5 text-[10px] text-accent">
                                {r.targetKind === 'group' ? t('inbox.autoNewTopic') : t('inbox.autoNewChat')}
                              </span>
                            )}
                            {r.lastStatus === 'failed' && (
                              <span className="rounded-full bg-err/10 px-1.5 py-0.5 text-[10px] text-err">{t('inbox.lastFailed')}</span>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-x-2 text-[11px] text-muted">
                            <span>{scheduleText}</span>
                            {r.enabled && r.nextRunAt && (
                              <span>{t('inbox.nextRun', { time: new Date(r.nextRunAt).toLocaleString(locale, { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) })}</span>
                            )}
                            {r.lastRunAt && <span>{t('inbox.lastRun', { time: relTime(r.lastRunAt, locale) })}</span>}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void rerunRoutine(r.id)}
                            className="rounded-lg border border-line px-2 py-1 text-[11px] text-fg transition hover:bg-hover disabled:opacity-45"
                          >
                            {busy ? t('inbox.processing') : t('inbox.testRun')}
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void toggleRoutine(r)}
                            className="text-[11px] text-muted transition hover:text-fg disabled:opacity-45"
                          >
                            {r.enabled ? t('inbox.pause') : tc('enable')}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </div>
    {screen.open && (
      <div className="mobile-panel fixed inset-0 z-40 lg:static lg:z-auto lg:w-[min(50vw,720px)] lg:shrink-0 lg:border-l lg:border-line">
        <LiveView
          onClose={() => setScreen({ open: false, control: false })}
          control={screen.control}
          onControlChange={(control) => setScreen((x) => ({ ...x, control }))}
          botId={screen.botId}
          banner={activeScreenApproval && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-accent-soft px-4 py-2.5 text-sm">
              <span className="min-w-0 flex-1">🖐️ {String((activeScreenApproval.input as any)?.reason ?? '')}</span>
              <button
                type="button"
                className="btn-primary"
                onClick={() => {
                  void decideApproval(activeScreenApproval.id, 'approve');
                  finishTakeover();
                }}
              >
                {tChat('page.handBackToBot')}
              </button>
            </div>
          )}
        />
      </div>
    )}
    {mobileScreen.open && (
      <div className="mobile-panel fixed inset-0 z-40 lg:static lg:z-auto lg:w-[min(36vw,420px)] lg:shrink-0 lg:border-l lg:border-line">
        <MobileLiveView
          initialDeviceId={mobileScreen.deviceId}
          onClose={() => setMobileScreen({ open: false, control: false })}
          control={mobileScreen.control}
          onControlChange={(control) => setMobileScreen((x) => ({ ...x, control }))}
          botId={mobileScreen.botId}
          banner={activeMobileApproval && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-accent-soft px-4 py-2.5 text-sm">
              <span className="min-w-0 flex-1">📱 {String((activeMobileApproval.input as any)?.reason ?? '')}</span>
              <button
                type="button"
                className="btn-primary"
                onClick={() => {
                  void decideApproval(activeMobileApproval.id, 'approve');
                  finishTakeover();
                }}
              >
                {tChat('page.handBackToBot')}
              </button>
            </div>
          )}
        />
      </div>
    )}
    </div>
  );
}
