'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useMessages } from '@/lib/i18n';
import { pagesMessages } from '@/lib/i18n/locales/pages';

interface BotOption {
  id: string;
  name: string;
  avatar: string;
  isPrimary: boolean;
}

interface ProactivityState {
  enabled: boolean;
  primaryBotId?: string;
  topics: {
    unfinishedWork: boolean;
    deadlines: boolean;
    waitingReplies: boolean;
    conflicts: boolean;
  };
  quietHours: {
    enabled: boolean;
    start: string;
    end: string;
    timezone: string;
  };
  maxDailyWakeups: number;
  dailyBudgetUsd: number;
  usage: { wakeups: number };
  bots: BotOption[];
}

interface FollowUpItem {
  id: string;
  sourceBotId: string;
  botName: string;
  kind: string;
  title: string;
  context: string;
  status: 'active' | 'triggered' | 'resolved' | 'dismissed' | 'expired';
  resolvedReason?: string | null;
  updatedAt: string;
}

/** 团队设置：主动跟进（Proactivity）控制面板与跟进项列表 */
export function ProactivitySettings({ isAdmin }: { isAdmin: boolean }) {
  const t = useMessages(pagesMessages);
  const [cfg, setCfg] = useState<ProactivityState | null>(null);
  const [items, setItems] = useState<FollowUpItem[]>([]);
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(() => {
    void api<ProactivityState>('/api/settings/proactivity').then(setCfg).catch(() => {});
    void api<FollowUpItem[]>('/api/proactivity/follow-ups').then(setItems).catch(() => {});
  }, []);

  useEffect(() => { load(); }, [load]);

  const save = async (next: ProactivityState) => {
    setCfg(next);
    setMsg(null);
    try {
      await api('/api/settings/proactivity', {
        method: 'PUT',
        body: {
          enabled: next.enabled,
          primaryBotId: next.primaryBotId || undefined,
          topics: next.topics,
          quietHours: next.quietHours,
          maxDailyWakeups: next.maxDailyWakeups,
          dailyBudgetUsd: next.dailyBudgetUsd,
        },
      });
      setMsg(t('digest.saved'));
    } catch (e: any) {
      setMsg(`❌ ${e.message}`);
      load();
    }
  };

  const dismiss = async (id: string) => {
    await api(`/api/proactivity/follow-ups/${id}/dismiss`, { method: 'POST' }).catch(() => {});
    load();
  };

  if (!cfg) return null;

  return (
    <div className="card space-y-4 p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="font-medium">{t('proactivity.title')}</div>
          <p className="mt-0.5 text-xs text-muted">{t('proactivity.desc')}</p>
        </div>
        <span className="rounded-full bg-accent-soft px-2.5 py-0.5 text-xs text-accent">
          {t('proactivity.todayUsed', { used: cfg.usage.wakeups, max: cfg.maxDailyWakeups })}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-4 text-sm">
        <label className="flex items-center gap-2 font-medium">
          <input
            type="checkbox"
            disabled={!isAdmin}
            checked={cfg.enabled}
            onChange={(e) => save({ ...cfg, enabled: e.target.checked })}
          />
          {t('proactivity.enable')}
        </label>

        <label className="flex items-center gap-2">
          <span className="text-xs text-muted">{t('proactivity.primaryBot')}</span>
          <select
            className="input h-8 w-auto py-0 text-xs"
            disabled={!isAdmin}
            value={cfg.primaryBotId ?? ''}
            onChange={(e) => save({ ...cfg, primaryBotId: e.target.value || undefined })}
          >
            <option value="">{t('proactivity.primaryAuto')}</option>
            {cfg.bots.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}{b.isPrimary ? ' ★' : ''}
              </option>
            ))}
          </select>
        </label>

        <label className="flex items-center gap-2">
          <span className="text-xs text-muted">{t('proactivity.maxWakeups')}</span>
          <input
            type="number"
            min={1}
            max={50}
            className="input h-8 w-20 py-0 text-xs"
            disabled={!isAdmin}
            value={cfg.maxDailyWakeups}
            onChange={(e) => {
              const n = Math.min(50, Math.max(1, Number(e.target.value) || 1));
              void save({ ...cfg, maxDailyWakeups: n });
            }}
          />
        </label>
      </div>

      <div className="space-y-2 border-t border-line pt-3">
        <div className="text-xs font-medium text-muted">{t('proactivity.topics')}</div>
        <div className="grid gap-2 text-sm sm:grid-cols-2">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              disabled={!isAdmin}
              checked={cfg.topics.unfinishedWork}
              onChange={(e) => save({ ...cfg, topics: { ...cfg.topics, unfinishedWork: e.target.checked } })}
            />
            {t('proactivity.topicUnfinished')}
          </label>
          <label className="flex items-center gap-2 text-muted">
            <input
              type="checkbox"
              disabled={!isAdmin}
              checked={cfg.topics.deadlines}
              onChange={(e) => save({ ...cfg, topics: { ...cfg.topics, deadlines: e.target.checked } })}
            />
            {t('proactivity.topicDeadlines')}
          </label>
          <label className="flex items-center gap-2 text-muted">
            <input
              type="checkbox"
              disabled={!isAdmin}
              checked={cfg.topics.waitingReplies}
              onChange={(e) => save({ ...cfg, topics: { ...cfg.topics, waitingReplies: e.target.checked } })}
            />
            {t('proactivity.topicReplies')}
          </label>
          <label className="flex items-center gap-2 text-muted">
            <input
              type="checkbox"
              disabled={!isAdmin}
              checked={cfg.topics.conflicts}
              onChange={(e) => save({ ...cfg, topics: { ...cfg.topics, conflicts: e.target.checked } })}
            />
            {t('proactivity.topicConflicts')}
          </label>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3 border-t border-line pt-3 text-sm">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            disabled={!isAdmin}
            checked={cfg.quietHours.enabled}
            onChange={(e) => save({ ...cfg, quietHours: { ...cfg.quietHours, enabled: e.target.checked } })}
          />
          {t('proactivity.quietHours')}
        </label>
        <input
          type="time"
          className="input h-8 w-auto min-w-28 py-0 text-xs"
          disabled={!isAdmin || !cfg.quietHours.enabled}
          value={cfg.quietHours.start}
          onChange={(e) => e.target.value && save({ ...cfg, quietHours: { ...cfg.quietHours, start: e.target.value } })}
        />
        <span className="text-xs text-muted">–</span>
        <input
          type="time"
          className="input h-8 w-auto min-w-28 py-0 text-xs"
          disabled={!isAdmin || !cfg.quietHours.enabled}
          value={cfg.quietHours.end}
          onChange={(e) => e.target.value && save({ ...cfg, quietHours: { ...cfg.quietHours, end: e.target.value } })}
        />
        {msg && <span className="text-xs">{msg}</span>}
      </div>

      <div className="space-y-2 border-t border-line pt-3">
        <div className="text-xs font-medium text-muted">{t('proactivity.followUpsTitle')}</div>
        {items.length === 0 ? (
          <p className="text-xs text-muted">{t('proactivity.followUpsEmpty')}</p>
        ) : (
          <div className="space-y-1.5">
            {items.slice(0, 10).map((f) => (
              <div key={f.id} className="flex items-start justify-between gap-2 rounded-lg border border-line bg-panel px-3 py-2 text-xs">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-fg">{f.title}</span>
                    <span className="rounded bg-accent-soft px-1.5 py-0.5 text-[11px] text-muted">
                      {t(`proactivity.status.${f.status}` as any)}
                    </span>
                  </div>
                  {f.context && <div className="truncate text-muted">{f.context}</div>}
                </div>
                {(f.status === 'active' || f.status === 'triggered') && (
                  <button className="btn h-6 shrink-0 px-2 py-0 text-[11px]" onClick={() => dismiss(f.id)}>
                    {t('proactivity.dismiss')}
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
