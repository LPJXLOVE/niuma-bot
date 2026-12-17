'use client';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import { Dialog } from '@/components/dialog';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { API_URL, api, groupTopicHref, type GithubEvent, type Routine } from '@/lib/api';
import { getLocale, translate, useI18n, useMessages, type Locale } from '@/lib/i18n';
import { RelayInlineEntry, RelayOfflineTag, useRelay } from '@/components/relay-entry';
import { botSettingsMessages } from '@/lib/i18n/locales/bot-settings';
import { EventSourceEditor, emptyEventSource, eventSourceReady } from '@/components/event-source-editor';
import { Field, Segmented, Switch } from '@/components/settings-ui';

// ---------------- 时间规则：可视化选择 ↔ cron ----------------

type Freq = 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'hours' | 'minutes' | 'custom';
interface Schedule { freq: Freq; time: string; days: number[]; monthDay: number; every: number; custom: string }

const pad = (n: number) => String(n).padStart(2, '0');
const DEFAULT: Schedule = { freq: 'daily', time: '09:00', days: [1], monthDay: 1, every: 2, custom: '' };

export function toCron(s: Schedule): string {
  const [h, m] = s.time.split(':').map((x) => Number(x) || 0);
  switch (s.freq) {
    case 'daily': return `${m} ${h} * * *`;
    case 'weekdays': return `${m} ${h} * * 1-5`;
    case 'weekly': return `${m} ${h} * * ${[...s.days].sort().join(',') || '1'}`;
    case 'monthly': return `${m} ${h} ${s.monthDay} * *`;
    case 'hours': return s.every === 1 ? `${m} * * * *` : `${m} */${s.every} * * *`;
    case 'minutes': return `*/${s.every} * * * *`;
    default: return s.custom.trim();
  }
}

/** 常见的 cron 还原成可视化选择；认不出来的当作自定义 */
export function fromCron(cron: string): Schedule {
  const c = cron.trim().split(/\s+/);
  const base = { ...DEFAULT, custom: cron.trim() };
  if (c.length !== 5) return { ...base, freq: 'custom' };
  const [mi, ho, dom, mon, dow] = c;
  const num = (x: string) => /^\d+$/.test(x);
  if (mon !== '*') return { ...base, freq: 'custom' };
  if (num(mi) && num(ho) && Number(ho) < 24 && Number(mi) < 60) {
    const time = `${pad(Number(ho))}:${pad(Number(mi))}`;
    if (dom === '*' && dow === '*') return { ...base, freq: 'daily', time };
    if (dom === '*' && dow === '1-5') return { ...base, freq: 'weekdays', time };
    if (dom === '*' && /^[0-6](,[0-6])*$/.test(dow)) return { ...base, freq: 'weekly', time, days: dow.split(',').map(Number) };
    if (num(dom) && dow === '*' && Number(dom) >= 1 && Number(dom) <= 31) return { ...base, freq: 'monthly', time, monthDay: Number(dom) };
  }
  if (num(mi) && dom === '*' && dow === '*') {
    if (ho === '*') return { ...base, freq: 'hours', every: 1, time: `00:${pad(Number(mi))}` };
    const e = /^\*\/(\d+)$/.exec(ho);
    if (e) return { ...base, freq: 'hours', every: Number(e[1]), time: `00:${pad(Number(mi))}` };
  }
  const em = /^\*\/(\d+)$/.exec(mi);
  if (em && ho === '*' && dom === '*' && dow === '*') return { ...base, freq: 'minutes', every: Number(em[1]) };
  return { ...base, freq: 'custom' };
}

/** cron → 一句人话，例如「工作日 09:00」 */
export function describeCron(cron: string, locale: Locale = getLocale()): string {
  const s = fromCron(cron);
  const tr = (k: keyof typeof botSettingsMessages & string, vars?: Record<string, string | number>) =>
    translate(botSettingsMessages, k, vars, locale);
  switch (s.freq) {
    case 'daily': return tr('routines.cron.daily', { time: s.time });
    case 'weekdays': return tr('routines.cron.weekdays', { time: s.time });
    case 'weekly': {
      const days = [...s.days].sort().map((d) => tr(`routines.weekDay.${d}` as keyof typeof botSettingsMessages & string)).join(tr('routines.listSep'));
      return tr('routines.cron.weekly', { days, time: s.time });
    }
    case 'monthly': return tr('routines.cron.monthly', { day: s.monthDay, time: s.time });
    case 'hours': return s.every === 1 ? tr('routines.cron.hourlyAt', { minute: Number(s.time.slice(3)) }) : tr('routines.cron.everyHours', { n: s.every });
    case 'minutes': return tr('routines.cron.everyMinutes', { n: s.every });
    default: return cron;
  }
}

/** 时间按任务的时区显示（和设置的「09:00」对得上）；不传时区就按浏览器 */
const fmt = (iso: string, timeZone?: string, locale: Locale = getLocale()) =>
  new Date(iso).toLocaleString(locale, { timeZone, month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false });

const TIMEZONES = ['Asia/Shanghai', 'Asia/Hong_Kong', 'Asia/Taipei', 'Asia/Tokyo', 'Asia/Singapore', 'Europe/London', 'Europe/Berlin', 'America/New_York', 'America/Los_Angeles', 'UTC'];

export function ScheduleEditor({ cron, timezone, onChange }: { cron: string; timezone: string; onChange: (cron: string, timezone: string) => void }) {
  const { locale } = useI18n();
  const m = useMessages(botSettingsMessages);
  const [s, setS] = useState<Schedule>(() => fromCron(cron || '0 9 * * *'));
  const [preview, setPreview] = useState<{ ok: boolean; error?: string; next: string[] } | null>(null);
  const update = (patch: Partial<Schedule>) => {
    const n = { ...s, ...patch };
    // 切到自定义时，从当前规则开始改
    if (patch.freq === 'custom' && s.freq !== 'custom') n.custom = toCron(s);
    setS(n);
    onChange(toCron(n), timezone);
  };
  const value = toCron(s);
  useEffect(() => {
    if (!value) return setPreview(null);
    const t = setTimeout(() => {
      api<{ ok: boolean; error?: string; next: string[] }>('/api/routines/preview', { method: 'POST', body: { cron: value, timezone } }).then(setPreview).catch(() => {});
    }, 250);
    return () => clearTimeout(t);
  }, [value, timezone]);
  const zones = [...new Set([...TIMEZONES, Intl.DateTimeFormat().resolvedOptions().timeZone, timezone])];
  const showTime = ['daily', 'weekdays', 'weekly', 'monthly'].includes(s.freq);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <select className="input w-auto" value={s.freq} onChange={(e) => update({ freq: e.target.value as Freq })}>
          <option value="daily">{m('routines.freq.daily')}</option>
          <option value="weekdays">{m('routines.freq.weekdays')}</option>
          <option value="weekly">{m('routines.freq.weekly')}</option>
          <option value="monthly">{m('routines.freq.monthly')}</option>
          <option value="hours">{m('routines.freq.hours')}</option>
          <option value="minutes">{m('routines.freq.minutes')}</option>
          <option value="custom">{m('routines.freq.custom')}</option>
        </select>
        {s.freq === 'monthly' && (
          <select className="input w-auto" value={s.monthDay} onChange={(e) => update({ monthDay: Number(e.target.value) })}>
            {Array.from({ length: 31 }, (_, i) => <option key={i + 1} value={i + 1}>{m('routines.monthDayOpt', { n: i + 1 })}</option>)}
          </select>
        )}
        {s.freq === 'hours' && (
          <select className="input w-auto" value={s.every} onChange={(e) => update({ every: Number(e.target.value) })}>
            {[1, 2, 3, 4, 6, 8, 12].map((n) => <option key={n} value={n}>{m('routines.cron.everyHours', { n })}</option>)}
          </select>
        )}
        {s.freq === 'minutes' && (
          <select className="input w-auto" value={s.every} onChange={(e) => update({ every: Number(e.target.value) })}>
            {[5, 10, 15, 20, 30].map((n) => <option key={n} value={n}>{m('routines.cron.everyMinutes', { n })}</option>)}
          </select>
        )}
        {showTime && <input className="input w-auto" type="time" value={s.time} onChange={(e) => update({ time: e.target.value || '09:00' })} />}
        {s.freq === 'custom' && (
          <input className="input w-48 font-mono" placeholder={m('routines.customCronPlaceholder')} value={s.custom} onChange={(e) => update({ custom: e.target.value })} />
        )}
      </div>
      {s.freq === 'weekly' && (
        <div className="flex gap-1.5">
          {[1, 2, 3, 4, 5, 6, 0].map((d) => {
            const on = s.days.includes(d);
            return (
              <button
                key={d}
                type="button"
                aria-pressed={on}
                onClick={() => update({ days: on ? s.days.filter((x) => x !== d) : [...s.days, d] })}
                className={`size-9 rounded-full border text-sm transition ${on ? 'border-accent bg-accent text-white' : 'border-line hover:bg-hover'}`}
              >
                {m(`routines.weekBtn.${d}` as keyof typeof botSettingsMessages & string)}
              </button>
            );
          })}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        {preview?.ok === false ? (
          <span className="text-err">{preview.error}</span>
        ) : preview?.next.length ? (
          <span className="text-muted">{m('routines.nextRuns', { times: preview.next.map((x) => fmt(x, timezone, locale)).join(' · ') })}</span>
        ) : null}
        <select className="ml-auto rounded-md bg-transparent text-xs text-muted outline-none hover:text-fg" value={timezone} onChange={(e) => onChange(value, e.target.value)} aria-label={m('routines.timezoneAria')}>
          {zones.map((z) => <option key={z} value={z}>{z}</option>)}
        </select>
      </div>
    </div>
  );
}

// ---------------- 一次性：常用时间 ----------------

/** ISO 时间 → datetime-local 输入框需要的本地时间字符串 */
const toLocalInput = (iso: string) => {
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};
function at(daysAhead: number, h: number, m = 0) {
  const d = new Date();
  d.setDate(d.getDate() + daysAhead);
  d.setHours(h, m, 0, 0);
  return d;
}
function quickTimes(m: ReturnType<typeof useMessages<typeof botSettingsMessages>>): { label: string; date: Date }[] {
  const now = new Date();
  const inHour = new Date(Math.ceil((now.getTime() + 3600_000) / 300_000) * 300_000);
  const tonight = at(0, 20);
  const nextMon = at(((8 - now.getDay()) % 7) || 7, 9);
  return [
    { label: m('routines.quick.inHour'), date: inHour },
    ...(tonight > now ? [{ label: m('routines.quick.tonight'), date: tonight }] : []),
    { label: m('routines.quick.tomorrow'), date: at(1, 9) },
    { label: m('routines.quick.nextMon'), date: nextMon },
  ];
}

const GH_EVENT_KEYS: GithubEvent[] = ['pull_request', 'issues', 'comment', 'review', 'push', 'ci'];

// ---------------- 编辑表单 ----------------

type Trigger = Routine['triggerType'];
type Draft = Partial<Routine>;

function RoutineForm({ draft, mailboxReady, onCancel, onSaved, createUrl, isGroup }: { draft: Draft; mailboxReady: boolean | null; onCancel: () => void; onSaved: (created?: Routine) => void; createUrl: string; isGroup?: boolean }) {
  const { t } = useI18n();
  const m = useMessages(botSettingsMessages);
  const [e, setE] = useState<Draft>(draft);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const hasWebhookFilter = Boolean(draft.webhookFilter && Object.values(draft.webhookFilter).some((v) => Boolean(v?.trim())));
  const [showWebhookFilter, setShowWebhookFilter] = useState(hasWebhookFilter);
  const trigger: Trigger = e.triggerType ?? 'cron';

  const gf = e.githubFilter ?? { repo: '', events: ['pull_request', 'issues', 'comment'] as GithubEvent[], secret: '' };
  const ready = !!e.prompt?.trim() && (trigger !== 'cron' || !!e.cron?.trim()) && (trigger !== 'once' || !!e.runAt) && (trigger !== 'event_source' || eventSourceReady(e.eventSource)) && (trigger !== 'github' || (!!gf.repo.trim() && gf.events.length > 0 && !!gf.secret));
  const [tokens, setTokens] = useState<string[] | null>(null);
  useEffect(() => {
    if (trigger === 'github' && tokens === null) api<{ name: string; kind: string }[]>('/api/secrets').then((l) => setTokens(l.filter((x) => x.kind === 'token').map((x) => x.name))).catch(() => setTokens([]));
  }, [trigger, tokens]);

  async function save() {
    setError(null);
    setSaving(true);
    try {
      const prompt = e.prompt!.trim();
      const body = {
        // 不填名字就取任务内容的开头
        name: e.name?.trim() || prompt.replace(/\s+/g, ' ').slice(0, 20),
        triggerType: trigger,
        cron: trigger === 'cron' ? e.cron : '',
        runAt: trigger === 'once' ? e.runAt : null,
        emailFilter: trigger === 'email' ? { from: e.emailFilter?.from ?? '', subject: e.emailFilter?.subject ?? '' } : null,
        githubFilter: trigger === 'github' ? e.githubFilter : null,
        webhookFilter: trigger === 'webhook' ? (e.webhookFilter ?? null) : null,
        eventSource: trigger === 'event_source' ? e.eventSource : null,
        prompt,
        timezone: e.timezone ?? 'Asia/Shanghai',
        enabled: e.enabled ?? true,
        ...(trigger !== 'email' && trigger !== 'github' ? { newTopic: !!e.newTopic } : {}),
        patrol: !!e.patrol,
      };
      const res = await api<Routine>(e.id ? `/api/routines/${e.id}` : createUrl, { method: e.id ? 'PATCH' : 'POST', body });
      onSaved(e.id ? undefined : res);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      title={e.id ? m('routines.editTitle') : m('routines.newTitle')}
      className="max-w-xl"
      onClose={onCancel}
      busy={saving}
      footer={
        <>
          <button type="button" className="btn" disabled={saving} onClick={onCancel}>{t('cancel')}</button>
          <button type="button" className="btn-primary" onClick={save} disabled={!ready || saving}>{saving ? t('saving') : t('save')}</button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label={m('routines.promptLabel')}>
          <textarea
            data-dialog-focus
            className="input"
            rows={3}
            placeholder={isGroup ? m('routines.promptPlaceholderGroup') : m('routines.promptPlaceholderBot')}
            value={e.prompt ?? ''}
            onChange={(x) => setE({ ...e, prompt: x.target.value })}
          />
        </Field>

        <div>
          <span className="label">{m('routines.triggerLabel')}</span>
          <Segmented
            value={trigger}
            onChange={(tr) => setE({ ...e, triggerType: tr, ...(tr === 'once' && !e.runAt ? { runAt: at(1, 9).toISOString() } : {}), ...(tr === 'event_source' && !e.eventSource ? { eventSource: emptyEventSource() } : {}) })}
            options={[
              { value: 'cron', label: m('routines.trigger.cron') },
              { value: 'once', label: m('routines.trigger.once') },
              { value: 'email', label: m('routines.trigger.email') },
              { value: 'github', label: m('routines.trigger.github') },
              { value: 'event_source', label: m('routines.trigger.event_source') },
              { value: 'webhook', label: m('routines.trigger.webhook') },
            ]}
          />
          <div className="mt-3">
            {trigger === 'cron' && (
              <ScheduleEditor cron={e.cron ?? '0 9 * * *'} timezone={e.timezone ?? 'Asia/Shanghai'} onChange={(cron, timezone) => setE((cur) => ({ ...cur, cron, timezone }))} />
            )}
            {trigger === 'once' && (
              <div className="flex flex-wrap items-center gap-2">
                <input
                  className="input w-auto"
                  type="datetime-local"
                  value={e.runAt ? toLocalInput(e.runAt) : ''}
                  onChange={(x) => setE({ ...e, runAt: x.target.value ? new Date(x.target.value).toISOString() : null })}
                />
                {quickTimes(m).map((q) => (
                  <button key={q.label} type="button" className="btn py-1 text-xs" onClick={() => setE({ ...e, runAt: q.date.toISOString() })}>{q.label}</button>
                ))}
              </div>
            )}
            {trigger === 'email' && (
              <div className="space-y-2">
                {mailboxReady === false && (
                  <p className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn">
                    {m('routines.mailboxNotReadyPrefix')}<Link className="underline" href="/team">{m('routines.mailboxNotReadyLink')}</Link>{m('routines.mailboxNotReadySuffix')}
                  </p>
                )}
                <div className="grid gap-2 sm:grid-cols-2">
                  <input className="input" placeholder={m('routines.emailFromPlaceholder')} value={e.emailFilter?.from ?? ''} onChange={(x) => setE({ ...e, emailFilter: { ...e.emailFilter, from: x.target.value } })} />
                  <input className="input" placeholder={m('routines.emailSubjectPlaceholder')} value={e.emailFilter?.subject ?? ''} onChange={(x) => setE({ ...e, emailFilter: { ...e.emailFilter, subject: x.target.value } })} />
                </div>
              </div>
            )}
            {trigger === 'webhook' && (
              <div className="space-y-2">
                <p className="text-xs text-muted">{m('routines.webhookHint')}</p>
                <button
                  type="button"
                  className="text-xs text-muted transition hover:text-fg"
                  onClick={() => setShowWebhookFilter((v) => !v)}
                >
                  {showWebhookFilter ? '▾ ' : '▸ '}{m('routines.webhookFilterToggle')}
                </button>
                {showWebhookFilter && (
                  <div className="space-y-1.5 rounded-lg border border-line/70 bg-bg/50 p-2.5">
                    <p className="text-[11px] text-muted">{m('routines.webhookFilterHint')}</p>
                    <div className="grid gap-1.5 sm:grid-cols-2">
                      <input
                        className="input font-mono text-xs"
                        placeholder={m('routines.webhookFilterPathPlaceholder')}
                        value={e.webhookFilter?.path ?? ''}
                        onChange={(x) => setE({ ...e, webhookFilter: { ...e.webhookFilter, path: x.target.value } })}
                      />
                      <input
                        className="input font-mono text-xs"
                        placeholder={m('routines.webhookFilterEqualsPlaceholder')}
                        value={e.webhookFilter?.equals ?? ''}
                        onChange={(x) => setE({ ...e, webhookFilter: { ...e.webhookFilter, equals: x.target.value } })}
                      />
                      <input
                        className="input font-mono text-xs"
                        placeholder={m('routines.webhookFilterHeaderPlaceholder')}
                        value={e.webhookFilter?.header ?? ''}
                        onChange={(x) => setE({ ...e, webhookFilter: { ...e.webhookFilter, header: x.target.value } })}
                      />
                      <input
                        className="input text-xs"
                        placeholder={m('routines.webhookFilterContainsPlaceholder')}
                        value={e.webhookFilter?.contains ?? ''}
                        onChange={(x) => setE({ ...e, webhookFilter: { ...e.webhookFilter, contains: x.target.value } })}
                      />
                    </div>
                  </div>
                )}
              </div>
            )}
            {trigger === 'event_source' && e.eventSource && (
              <div className="space-y-2">
                <p className="text-xs text-muted">{m('routines.eventSourceHintPrefix')}<b>{m('routines.eventSourceHintBold')}</b>{m('routines.eventSourceHintSuffix')}</p>
                <EventSourceEditor value={e.eventSource} onChange={(eventSource) => setE((cur) => ({ ...cur, eventSource }))} />
              </div>
            )}
            {trigger === 'github' && (
              <div className="space-y-2.5">
                <div className="grid gap-2 sm:grid-cols-2">
                  <input className="input font-mono" placeholder="owner/repo" value={gf.repo} onChange={(x) => setE({ ...e, githubFilter: { ...gf, repo: x.target.value.trim() } })} />
                  <select className="input" value={gf.secret} onChange={(x) => setE({ ...e, githubFilter: { ...gf, secret: x.target.value } })}>
                    <option value="">{m('routines.githubSelectToken')}</option>
                    {(tokens ?? []).map((tok) => <option key={tok} value={tok}>{tok}</option>)}
                  </select>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {GH_EVENT_KEYS.map((k) => {
                    const on = gf.events.includes(k);
                    return (
                      <button key={k} type="button" aria-pressed={on} onClick={() => setE({ ...e, githubFilter: { ...gf, events: on ? gf.events.filter((x) => x !== k) : [...gf.events, k] } })}
                        className={`rounded-full border px-3 py-1 text-xs transition ${on ? 'border-accent bg-accent-soft text-accent' : 'border-line hover:bg-hover'}`}>{m(`routines.ghEvent.${k}`)}</button>
                    );
                  })}
                </div>
                {tokens !== null && tokens.length === 0 && (
                  <p className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn">
                    {m('routines.githubNoTokenPrefix')}<Link className="underline" href="/vault">{m('routines.githubNoTokenLink')}</Link>{m('routines.githubNoTokenSuffix')}
                  </p>
                )}
                <p className="text-xs text-muted">{m('routines.githubPollHint')}</p>
              </div>
            )}
          </div>
        </div>

        <Field label={m('routines.nameLabel')}>
          <input className="input" placeholder={e.prompt?.trim() ? e.prompt.trim().replace(/\s+/g, ' ').slice(0, 20) : m('routines.namePlaceholder')} value={e.name ?? ''} onChange={(x) => setE({ ...e, name: x.target.value })} />
        </Field>

        {trigger !== 'email' && trigger !== 'github' && (
          <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-panel px-3 py-2.5">
            <div className="min-w-0">
              <div className="text-sm font-medium">{isGroup ? m('routines.newTopicTitleGroup') : m('routines.newTopicTitleBot')}</div>
              <div className="text-xs text-muted">
                {isGroup ? m('routines.newTopicDescGroup') : m('routines.newTopicDescBot')}
              </div>
            </div>
            <Switch
              checked={!!e.newTopic}
              label={isGroup ? m('routines.newTopicTitleGroup') : m('routines.newTopicTitleBot')}
              onChange={(newTopic) => setE({ ...e, newTopic })}
            />
          </div>
        )}

        <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-panel px-3 py-2.5">
          <div className="min-w-0">
            <div className="text-sm font-medium">{m('routines.patrolTitle')}</div>
            <div className="text-xs text-muted">{m('routines.patrolDesc')}</div>
          </div>
          <Switch checked={!!e.patrol} label={m('routines.patrolTitle')} onChange={(patrol) => setE({ ...e, patrol })} />
        </div>

        {error && <div className="rounded-lg bg-err/10 px-3 py-2 text-xs text-err">{error}</div>}
      </div>
    </Dialog>
  );
}

// ---------------- 列表 ----------------

function triggerText(r: Routine, locale: Locale, m: ReturnType<typeof useMessages<typeof botSettingsMessages>>) {
  switch (r.triggerType) {
    case 'cron': return describeCron(r.cron, locale) + (r.timezone !== Intl.DateTimeFormat().resolvedOptions().timeZone ? m('routines.triggerText.tz', { tz: r.timezone }) : '');
    case 'once': return r.runAt ? m('routines.triggerText.onceAt', { time: fmt(r.runAt, undefined, locale) }) : m('routines.triggerText.onceUnset');
    case 'email': {
      const f = r.emailFilter;
      const cond = [f?.from && m('routines.triggerText.emailFrom', { from: f.from }), f?.subject && m('routines.triggerText.emailSubject', { subject: f.subject })].filter(Boolean).join(m('routines.listSep'));
      return cond ? m('routines.triggerText.emailCond', { cond }) : m('routines.triggerText.emailAny');
    }
    case 'github': return m('routines.triggerText.github', {
      repo: r.githubFilter?.repo ?? '',
      events: (r.githubFilter?.events ?? []).map((k) => m(`routines.ghEvent.${k}` as keyof typeof botSettingsMessages & string)).join(m('routines.listSep')),
    });
    case 'event_source': {
      const interval = r.eventSource
        ? (r.eventSource.everyMinutes < 60
          ? m('routines.triggerText.eventMin', { n: r.eventSource.everyMinutes })
          : r.eventSource.everyMinutes < 1440
            ? m('routines.triggerText.eventHour', { n: r.eventSource.everyMinutes / 60 })
            : m('routines.triggerText.eventDay'))
        : '?';
      const kind = r.eventSource?.fireOn === 'changed' ? m('routines.triggerText.eventChanged') : m('routines.triggerText.eventNew');
      return m('routines.triggerText.eventSource', { interval, tool: r.eventSource?.tool ?? '', kind });
    }
    default: return m('routines.triggerText.webhook');
  }
}

/** 条件触发：最近一次检查的情况 + 立即检查 */
function EventStatus({ r, flash, onChanged }: { r: Routine; flash: (ok: boolean, text: string) => void; onChanged: () => void }) {
  const { locale } = useI18n();
  const m = useMessages(botSettingsMessages);
  const [s, setS] = useState<{ nextAt: number | null; lastFireAt: number | null; last: { at: number; items: number; matched: number; fired: number; error?: string | null; note?: string } | null } | null>(null);
  const load = useCallback(() => api<typeof s>(`/api/routines/${r.id}/event-status`).then(setS).catch(() => {}), [r.id]);
  useEffect(() => { load(); const t = setInterval(() => { if (!document.hidden) load(); }, 15_000); return () => clearInterval(t); }, [load]);
  const last = s?.last;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-hover px-2.5 py-1.5 text-xs">
      {!last ? <span className="text-muted">{r.enabled ? m('routines.eventStatus.pending') : m('routines.eventStatus.paused')}</span> : last.error ? (
        <span className="text-err">{m('routines.eventStatus.failed', { time: fmt(new Date(last.at).toISOString(), undefined, locale), error: last.error })}</span>
      ) : (
        <span className="text-muted">{m('routines.eventStatus.checkedPrefix', { time: fmt(new Date(last.at).toISOString(), undefined, locale), items: last.items })}{last.fired ? <b className="text-accent">{m('routines.eventStatus.fired', { count: last.fired })}</b> : m('routines.eventStatus.noMatch')}{last.note ? ` · ${last.note}` : ''}</span>
      )}
      {r.enabled && s?.nextAt && <span className="text-muted">{m('routines.eventStatus.next', { time: fmt(new Date(s.nextAt).toISOString(), undefined, locale) })}</span>}
      <button className="ml-auto hover:text-fg" title={m('routines.eventStatus.pollTitle')} onClick={() => api(`/api/routines/${r.id}/poll`, { method: 'POST' }).then(() => { flash(true, m('routines.eventStatus.pollDone')); load(); onChanged(); }).catch((x) => flash(false, x.message))}>{m('routines.eventStatus.pollBtn')}</button>
    </div>
  );
}

export function RoutinesTab({ botId, groupId, onRun }: { botId?: string; groupId?: string; onRun?: () => void }) {
  const m = useMessages(botSettingsMessages);
  const confirmDelete = useDeleteConfirmation();
  const [list, setList] = useState<Routine[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [autoExpandWebhookId, setAutoExpandWebhookId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [mailboxReady, setMailboxReady] = useState<boolean | null>(null);
  const isGroup = !!groupId;
  const endpoint = groupId ? `/api/groups/${groupId}/routines` : `/api/bots/${botId}/routines`;
  const load = useCallback(() => api<Routine[]>(endpoint).then(setList), [endpoint]);
  useEffect(() => { api<{ configured: boolean }>('/api/settings/mailbox').then((res) => setMailboxReady(res.configured)).catch(() => {}); }, []);
  useEffect(() => { load(); }, [load]);
  const flash = (ok: boolean, text: string) => {
    setNotice({ ok, text });
    setTimeout(() => setNotice(null), 4000);
  };
  const saved = (created?: Routine) => {
    setEditing(null);
    if (created?.triggerType === 'webhook') setAutoExpandWebhookId(created.id);
    load();
  };
  const editDraft: Draft | null = editing === 'new'
    ? { enabled: true, cron: '0 9 * * *', timezone: 'Asia/Shanghai' }
    : editing ? (list.find((x) => x.id === editing) ?? null) : null;

  return (
    <div className="space-y-3" data-tab="routines">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-muted">
          {isGroup ? m('routines.introGroup') : m('routines.introBot')}
        </p>
        <button className="btn-primary h-8 shrink-0 px-2.5 text-xs" onClick={() => setEditing('new')}>{m('routines.newBtn')}</button>
      </div>
      {notice && <div className={`rounded-lg px-3 py-2 text-xs ${notice.ok ? 'bg-accent-soft text-accent' : 'bg-err/10 text-err'}`}>{notice.text}</div>}
      {editDraft && <RoutineForm createUrl={endpoint} isGroup={isGroup} draft={editDraft} mailboxReady={mailboxReady} onCancel={() => setEditing(null)} onSaved={saved} />}

      {list.length > 0 ? (
        <div className="card divide-y divide-line">
          {list.map((r) => (
            <RoutineItem
              key={r.id}
              r={r}
              groupId={groupId}
              autoExpandWebhook={r.id === autoExpandWebhookId}
              flash={flash}
              onRun={onRun}
              onChanged={load}
              onEdit={() => setEditing(r.id)}
              onRemove={async () => {
                if (await confirmDelete({ title: m('routines.deleteTitle', { name: r.name }) })) {
                  await api(`/api/routines/${r.id}`, { method: 'DELETE' });
                  load();
                }
              }}
            />
          ))}
        </div>
      ) : (
        <div className="card p-5 text-center text-sm text-muted">
          {m('routines.emptyTitle')}
          <div className="mt-1 text-xs">
            {isGroup ? m('routines.emptyHintGroup') : m('routines.emptyHintBot')}
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------- 常驻授权 ----------------

type GrantKind = 'site_actions' | 'connector_write' | 'git_push' | 'use_credential';
type Grant = { kind: GrantKind; where: string; detail?: string };
const GRANT_KINDS: GrantKind[] = ['git_push', 'connector_write', 'site_actions', 'use_credential'];
const toGrant = (g: Grant): Grant => ({ kind: g.kind, where: g.where, ...(g.detail ? { detail: g.detail } : {}) });

/** 定时任务没人在场时，事先批准的范围：范围内的操作不用等审批卡片 */
function GrantsPanel({ r, flash, onChanged }: { r: Routine; flash: (ok: boolean, text: string) => void; onChanged: () => void }) {
  const { t, isEn } = useI18n();
  const m = useMessages(botSettingsMessages);
  const [items, setItems] = useState<Grant[] | null>(null);
  const [draft, setDraft] = useState<Grant>({ kind: 'git_push', where: '' });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api<{ grants: Grant[] }>(`/api/routines/${r.id}/grants`).then((x) => setItems(x.grants.map(toGrant))).catch((e) => flash(false, e.message));
  }, [r.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const grantLabel = (k: GrantKind) => m(`routines.grant.${k}`);
  const grantText = (g: Grant) => {
    const label = GRANT_KINDS.includes(g.kind) ? grantLabel(g.kind) : g.kind;
    return isEn
      ? `${label}: ${g.where}${g.detail ? ` (${g.detail})` : ''}`
      : `${label}：${g.where}${g.detail ? `（${g.detail}）` : ''}`;
  };

  async function save(next: Grant[], done: string) {
    setBusy(true);
    try {
      const res = await api<{ grants: Grant[] }>(`/api/routines/${r.id}/grants`, { method: 'PUT', body: { grants: next } });
      setItems(res.grants.map(toGrant)); // 服务端整理过的写法（例如网址换成域名）
      setDraft({ ...draft, where: '', detail: undefined });
      flash(true, done);
      onChanged();
    } catch (e: any) {
      flash(false, e.message);
    } finally {
      setBusy(false);
    }
  }
  const add = () => {
    const where = draft.where.trim();
    if (!where || !items) return;
    save([...items, { kind: draft.kind, where, ...(draft.detail?.trim() ? { detail: draft.detail.trim() } : {}) }], m('routines.grantSaved'));
  };

  return (
    <div className="mt-2 space-y-2.5 rounded-xl bg-code p-2.5 text-xs text-muted" data-grants={r.id}>
      <p>
        {m('routines.grantIntro1')}<b className="text-fg">{m('routines.grantIntroBold')}</b>{m('routines.grantIntro2')}
      </p>
      {items === null ? <div>{t('loading')}</div> : items.length === 0 ? (
        <div>{m('routines.grantEmpty')}</div>
      ) : (
        <ul className="divide-y divide-line rounded-lg border border-line">
          {items.map((g, i) => (
            <li key={`${g.kind}:${g.where}`} className="flex items-center gap-2 px-2.5 py-1.5">
              <span className="min-w-0 flex-1 truncate text-fg">{grantText(g)}</span>
              <button className="hover:text-err" disabled={busy} onClick={() => save(items.filter((_, j) => j !== i), m('routines.grantRemoved'))}>{t('remove')}</button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <select className="input w-full py-1 text-xs sm:w-auto" value={draft.kind} onChange={(x) => setDraft({ ...draft, kind: x.target.value as GrantKind })} aria-label={m('routines.grantTypeAria')}>
          {GRANT_KINDS.map((k) => <option key={k} value={k}>{grantLabel(k)}</option>)}
        </select>
        <input className="input min-w-[10rem] flex-1 py-1 text-xs" placeholder={m(`routines.grantPlaceholder.${draft.kind}`)} value={draft.where} onChange={(x) => setDraft({ ...draft, where: x.target.value })} onKeyDown={(x) => { if (x.key === 'Enter') add(); }} aria-label={m('routines.grantScopeAria')} />
        <button className="btn py-1 text-xs" disabled={busy || items === null || !draft.where.trim()} onClick={add}>{t('add')}</button>
      </div>
    </div>
  );
}

// ---------------- 列表项、运行记录、Webhook ----------------

type RoutineRun = { id: string; conversationId: string; status: string; error: string | null; createdAt: string; finishedAt: string | null };
const RUN_STATUS_CLASS: Record<string, string> = {
  queued: 'text-muted', running: 'text-accent', waiting_approval: 'text-warn',
  succeeded: 'text-ok', failed: 'text-err', cancelled: 'text-muted',
};

interface WebhookDeliveryItem {
  id: string;
  at: string;
  status: number;
  outcome: 'triggered' | 'queued' | 'duplicate' | 'ignored' | 'rejected' | 'error';
  runId?: string;
  conversationId?: string;
  reason?: string;
  headers: Record<string, string>;
  bodyPreview: string;
  bodyLength: number;
}

const DELIVERY_OUTCOME_CLS: Record<WebhookDeliveryItem['outcome'], string> = {
  triggered: 'text-ok',
  queued: 'text-accent',
  duplicate: 'text-muted',
  ignored: 'text-muted',
  rejected: 'text-warn',
  error: 'text-err',
};

function parseHeaderLines(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of raw.split(/[\n,]+/)) {
    const s = part.trim();
    if (!s) continue;
    const sep = s.includes('=') ? '=' : s.includes(':') ? ':' : '';
    if (!sep) continue;
    const idx = s.indexOf(sep);
    const k = s.slice(0, idx).trim();
    const v = s.slice(idx + 1).trim();
    if (k && v) out[k] = v;
  }
  return out;
}

function RoutineItem({ r, groupId, autoExpandWebhook, flash, onRun, onChanged, onEdit, onRemove }: { r: Routine; groupId?: string; autoExpandWebhook?: boolean; flash: (ok: boolean, text: string) => void; onRun?: () => void; onChanged: () => void; onEdit: () => void; onRemove: () => void }) {
  const { locale, t } = useI18n();
  const m = useMessages(botSettingsMessages);
  const [panel, setPanel] = useState<null | 'runs' | 'grants' | 'webhook'>(null);
  const [webhookTab, setWebhookTab] = useState<'setup' | 'test' | 'deliveries'>('setup');
  const [runs, setRuns] = useState<RoutineRun[]>([]);
  const [hook, setHook] = useState<{ path: string; publicUrl?: string | null; key: string } | null>(null);
  const [authMode, setAuthMode] = useState<'header' | 'query'>('header');
  const [deliveries, setDeliveries] = useState<WebhookDeliveryItem[]>([]);
  const [expandedDeliveryId, setExpandedDeliveryId] = useState<string | null>(null);
  const [testHeaders, setTestHeaders] = useState('');
  const [testPayload, setTestPayload] = useState('{\n  "event": "test",\n  "message": "hello"\n}');
  const [testing, setTesting] = useState(false);
  const [replayingId, setReplayingId] = useState<string | null>(null);
  const [copied, setCopied] = useState('');

  const webhookPanelOpen = panel === 'webhook' && r.triggerType === 'webhook';
  const { state: relayState, local: isLocalOrigin } = useRelay(webhookPanelOpen);
  const relayPhase = relayState?.phase;

  const loadHook = useCallback(() => api<{ path: string; publicUrl?: string | null; key: string }>(`/api/routines/${r.id}/webhook`).then(setHook).catch(() => {}), [r.id]);
  const loadDeliveries = useCallback(() => api<WebhookDeliveryItem[]>(`/api/routines/${r.id}/webhook/deliveries`).then(setDeliveries).catch(() => {}), [r.id]);

  // 新建 Webhook 保存后自动展开接入配置，让用户直接复制地址
  useEffect(() => {
    if (autoExpandWebhook && r.triggerType === 'webhook') {
      setPanel('webhook');
      setWebhookTab('setup');
      void loadHook();
    }
  }, [autoExpandWebhook, r.triggerType, loadHook]);

  // 外网回调状态变化（开启 / 断开）时同步刷新后端返回的 webhook 配置
  useEffect(() => {
    if (webhookPanelOpen && webhookTab === 'setup' && (relayPhase === 'on' || relayPhase === 'signed-out')) {
      void loadHook();
    }
  }, [webhookPanelOpen, webhookTab, relayPhase, loadHook]);

  const openWebhookTab = (tab: 'setup' | 'test' | 'deliveries') => {
    if (panel === 'webhook' && webhookTab === tab) {
      setPanel(null);
      return;
    }
    setPanel('webhook');
    setWebhookTab(tab);
    if (tab === 'setup') void loadHook();
    if (tab === 'deliveries') void loadDeliveries();
  };

  const relayPublicUrl = isLocalOrigin && relayState?.phase === 'on' ? relayState.publicUrl.replace(/\/+$/, '') : null;
  const publicUrl = hook?.publicUrl || relayPublicUrl;
  const base = publicUrl || API_URL || (typeof window !== 'undefined' ? window.location.origin : '');
  const url = hook ? `${base}${hook.path}` : '';
  const urlWithKey = hook ? `${url}?key=${encodeURIComponent(hook.key)}` : '';
  const isLocalOnly = !!hook && !publicUrl && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(url);
  const curlCmd = hook
    ? authMode === 'query'
      ? `curl -X POST '${urlWithKey}' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"event":"test","message":"hello"}'`
      : `curl -X POST '${url}' \\\n  -H 'Content-Type: application/json' \\\n  -H 'Authorization: Bearer ${hook.key}' \\\n  -d '{"event":"test","message":"hello"}'`
    : '';
  const copy = (label: string, text: string) => navigator.clipboard.writeText(text).then(() => { setCopied(label); setTimeout(() => setCopied(''), 1500); });
  const deliveryOutcomeLabel = (o: WebhookDeliveryItem['outcome']) => m(`routines.deliveryOutcome.${o}` as keyof typeof botSettingsMessages & string);

  const runStatusLabel = (status: string) => {
    const key = `routines.runStatus.${status}` as keyof typeof botSettingsMessages & string;
    return key in botSettingsMessages ? m(key) : status;
  };

  const hasFilter = r.triggerType === 'webhook' && Boolean(r.webhookFilter && Object.values(r.webhookFilter).some((v) => Boolean(v?.trim())));
  const tabBtn = (active: boolean) =>
    `rounded-md px-2 py-0.5 text-[11px] transition ${active ? 'bg-accent-soft font-medium text-accent' : 'text-muted hover:bg-hover hover:text-fg'}`;

  return (
    <div className={`p-3.5 ${r.enabled ? '' : 'opacity-65'}`}>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-sm font-medium text-fg">{r.name}</span>
            <span className="rounded-md bg-hover px-1.5 py-0.5 text-[10px] font-medium text-muted">{triggerText(r, locale, m)}</span>
            {r.patrol && <span className="rounded-md bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">🔎 {m('routines.patrolBadge')}</span>}
            {r.newTopic && <span className="rounded-md bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">{groupId ? m('routines.newTopicBadgeGroup') : m('routines.newTopicBadgeBot')}</span>}
            {hasFilter && <span className="rounded-md bg-hover px-1.5 py-0.5 text-[10px] font-medium text-fg/75">{m('routines.webhookFilteredBadge')}</span>}
          </div>
          {r.prompt.trim() !== r.name.trim() && <div className="mt-1 line-clamp-2 text-xs text-muted">{r.prompt}</div>}
          <div className="mt-1 text-[11px] text-muted/80">
            {r.enabled
              ? (r.nextRunAt ? m('routines.nextAt', { time: fmt(r.nextRunAt, r.triggerType === 'cron' ? r.timezone : undefined, locale) }) : r.triggerType === 'once' ? m('routines.executed') : m('routines.waitingTrigger'))
              : r.triggerType === 'once' && r.lastRunAt ? m('routines.executed') : m('routines.paused')}
            {r.lastRunAt && m('routines.lastAt', { time: fmt(r.lastRunAt, r.triggerType === 'cron' ? r.timezone : undefined, locale) })}
          </div>
        </div>
        <Switch
          checked={r.enabled}
          label={r.enabled ? m('routines.pause') : t('enable')}
          onChange={async (enabled) => {
            await api(`/api/routines/${r.id}`, { method: 'PATCH', body: { enabled } }).catch((x) => flash(false, x.message));
            onChanged();
          }}
        />
      </div>

      <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-line/50 pt-2">
        {r.triggerType === 'webhook' ? (
          <button type="button" className={tabBtn(panel === 'webhook')} onClick={() => openWebhookTab('setup')}>
            {panel === 'webhook' ? m('routines.hideWebhook') : 'Webhook'}
          </button>
        ) : (
          <button
            type="button"
            className={tabBtn(panel === 'runs')}
            onClick={() => {
              if (panel === 'runs') setPanel(null);
              else { setPanel('runs'); void api<RoutineRun[]>(`/api/routines/${r.id}/runs`).then(setRuns); }
            }}
          >
            {panel === 'runs' ? m('routines.hideRuns') : m('routines.showRuns')}
          </button>
        )}
        <button
          type="button"
          className={tabBtn(panel === 'grants')}
          aria-expanded={panel === 'grants'}
          onClick={() => setPanel((p) => (p === 'grants' ? null : 'grants'))}
        >
          {panel === 'grants' ? m('routines.hideGrants') : m('routines.showGrants', { count: r.grants?.length ? m('routines.grantsCount', { count: r.grants.length }) : '' })}
        </button>
        <span className="ml-auto flex items-center gap-1 text-[11px] text-muted">
          {r.triggerType === 'webhook' ? (
            <button type="button" className={tabBtn(panel === 'webhook' && webhookTab === 'test')} onClick={() => openWebhookTab('test')}>
              {m('routines.webhookTestBtn')}
            </button>
          ) : (
            <button
              type="button"
              className={tabBtn(false)}
              title={m('routines.runNowTitle')}
              onClick={() => api(`/api/routines/${r.id}/run`, { method: 'POST' }).then(() => { flash(true, m('routines.runNowStarted', { name: r.name, where: groupId ? m('routines.whereGroup') : m('routines.whereChat') })); onRun?.(); }).catch((x) => flash(false, x.message)).finally(onChanged)}
            >
              {m('routines.runNowBtn')}
            </button>
          )}
          <button type="button" className={tabBtn(false)} onClick={onEdit}>{t('edit')}</button>
          <button type="button" className="rounded-md px-2 py-0.5 text-[11px] text-muted transition hover:bg-err/10 hover:text-err" onClick={onRemove}>{t('delete')}</button>
        </span>
      </div>

      {r.triggerType === 'event_source' && <EventStatus r={r} flash={flash} onChanged={onChanged} />}
      {panel === 'grants' && <GrantsPanel r={r} flash={flash} onChanged={onChanged} />}
      {panel === 'webhook' && r.triggerType === 'webhook' && (
        <div className="mt-2.5 overflow-hidden rounded-xl border border-line bg-bg/50 text-xs text-muted">
          <div className="flex items-center justify-between gap-2 border-b border-line px-3">
            <div className="flex items-center gap-4">
              {([
                ['setup', m('routines.webhookTabSetup')],
                ['test', m('routines.webhookTabTest')],
                ['deliveries', m('routines.webhookTabDeliveries')],
              ] as const).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    setWebhookTab(id);
                    if (id === 'setup') void loadHook();
                    if (id === 'deliveries') void loadDeliveries();
                  }}
                  className={`-mb-px border-b-2 py-2 text-xs transition ${webhookTab === id ? 'border-accent font-medium text-fg' : 'border-transparent text-muted hover:text-fg'}`}
                >
                  {label}
                </button>
              ))}
            </div>
            {webhookTab === 'setup' && hook && (
              <div className="flex items-center gap-2.5 text-[11px]">
                <button type="button" className="text-muted transition hover:text-fg" onClick={() => copy('curl', curlCmd)}>{copied === 'curl' ? t('copied') : m('routines.webhookCopyCurl')}</button>
                <button type="button" className="text-muted transition hover:text-fg" onClick={async () => { if (confirm(m('routines.webhookRotateConfirm'))) setHook(await api(`/api/routines/${r.id}/webhook/rotate`, { method: 'POST' })); }}>{m('routines.webhookRotateBtn')}</button>
              </div>
            )}
            {webhookTab === 'deliveries' && (
              <button type="button" className="text-[11px] text-muted transition hover:text-fg" onClick={() => void loadDeliveries()}>{m('routines.deliveriesRefresh')}</button>
            )}
          </div>

          {webhookTab === 'setup' && hook && (
            <div className="space-y-2.5 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => setAuthMode('header')}
                    className={`transition ${authMode === 'header' ? 'font-medium text-fg' : 'text-muted hover:text-fg'}`}
                  >
                    {m('routines.webhookModeHeader')}
                  </button>
                  <span className="text-line">/</span>
                  <button
                    type="button"
                    onClick={() => setAuthMode('query')}
                    className={`transition ${authMode === 'query' ? 'font-medium text-fg' : 'text-muted hover:text-fg'}`}
                  >
                    {m('routines.webhookModeQuery')}
                  </button>
                </div>
                {isLocalOnly ? <RelayInlineEntry onEnabled={loadHook} /> : hook && <RelayOfflineTag url={url} state={relayState} />}
              </div>

              {authMode === 'header' ? (
                <div className="space-y-2">
                  <div className="flex items-start gap-2 rounded-lg bg-code px-2.5 py-2">
                    <div className="min-w-0 flex-1">
                      <div className="text-[10px] uppercase tracking-wide text-muted">{m('routines.webhookUrlLabel')} · POST</div>
                      <code className="mt-0.5 block select-all break-all font-mono text-[11px] text-fg">{url}</code>
                    </div>
                    <button type="button" className="shrink-0 text-[11px] font-medium text-accent hover:underline" onClick={() => copy('url', url)}>{copied === 'url' ? t('copied') : t('copy')}</button>
                  </div>
                  <div className="flex items-start gap-2 rounded-lg bg-code px-2.5 py-2">
                    <div className="min-w-0 flex-1">
                      <div className="text-[10px] uppercase tracking-wide text-muted">{m('routines.webhookHeaderLabel')}</div>
                      <code className="mt-0.5 block select-all break-all font-mono text-[11px] text-fg">Authorization: Bearer {hook.key}</code>
                    </div>
                    <button type="button" className="shrink-0 text-[11px] font-medium text-accent hover:underline" onClick={() => copy('key', `Authorization: Bearer ${hook.key}`)}>{copied === 'key' ? t('copied') : t('copy')}</button>
                  </div>
                  <p className="text-[11px] text-muted">{m('routines.webhookAuthHint')}</p>
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="flex items-start gap-2 rounded-lg bg-code px-2.5 py-2">
                    <div className="min-w-0 flex-1">
                      <div className="text-[10px] uppercase tracking-wide text-muted">{m('routines.webhookUrlLabel')} · POST</div>
                      <code className="mt-0.5 block select-all break-all font-mono text-[11px] text-fg">{urlWithKey}</code>
                    </div>
                    <button type="button" className="shrink-0 text-[11px] font-medium text-accent hover:underline" onClick={() => copy('urlKey', urlWithKey)}>{copied === 'urlKey' ? t('copied') : t('copy')}</button>
                  </div>
                  <p className="text-[11px] text-muted">{m('routines.webhookQueryWarn')}</p>
                </div>
              )}
            </div>
          )}

          {webhookTab === 'test' && (
            <div className="space-y-2 p-3">
              <input
                className="input font-mono text-[11px]"
                value={testHeaders}
                onChange={(x) => setTestHeaders(x.target.value)}
                placeholder={m('routines.webhookTestHeadersPlaceholder')}
              />
              <textarea
                className="input min-h-20 font-mono text-[11px]"
                value={testPayload}
                onChange={(x) => setTestPayload(x.target.value)}
                placeholder='{"event":"order.paid","amount":99}'
              />
              <div className="flex items-center justify-end">
                <button
                  type="button"
                  className="btn-primary py-1 text-xs"
                  disabled={testing}
                  onClick={async () => {
                    setTesting(true);
                    try {
                      let parsed: unknown = testPayload;
                      try { parsed = JSON.parse(testPayload); } catch {}
                      const headers = parseHeaderLines(testHeaders);
                      const res = await api<{ ok: boolean; runId?: string; conversationId?: string; queued?: boolean; ignored?: boolean; reason?: string }>(`/api/routines/${r.id}/webhook/test`, { method: 'POST', body: { body: parsed, ...(Object.keys(headers).length ? { headers } : {}) } });
                      if (res.ignored) flash(true, m('routines.webhookTestIgnored', { reason: res.reason ?? '' }));
                      else if (res.queued) flash(true, m('routines.webhookTestQueued'));
                      else { flash(true, m('routines.webhookTestTriggered')); onRun?.(); }
                      onChanged();
                      await loadDeliveries();
                      setWebhookTab('deliveries');
                    } catch (e: any) {
                      flash(false, e?.message ?? m('routines.webhookTestFailed'));
                    } finally {
                      setTesting(false);
                    }
                  }}
                >
                  {testing ? m('routines.webhookTestSending') : m('routines.webhookTestSend')}
                </button>
              </div>
            </div>
          )}

          {webhookTab === 'deliveries' && (
            <div className="divide-y divide-line/70">
              {deliveries.length === 0 && <div className="p-3 text-[11px]">{m('routines.deliveriesEmpty')}</div>}
              {deliveries.map((d) => {
                const targetConvId = d.conversationId || r.conversationId;
                const isExpanded = expandedDeliveryId === d.id;
                const headerEntries = Object.entries(d.headers ?? {});
                const canExpand = d.bodyPreview.length > 120 || d.bodyPreview.includes('\n') || headerEntries.length > 0;
                return (
                  <div key={d.id} className="space-y-1.5 p-3 text-[11px]">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`font-medium ${DELIVERY_OUTCOME_CLS[d.outcome] ?? 'text-muted'}`}>{deliveryOutcomeLabel(d.outcome)} ({d.status})</span>
                      <span>{fmt(d.at, undefined, locale)}</span>
                      {d.reason && <span className="min-w-0 flex-1 truncate">{d.reason}</span>}
                      <span className="ml-auto flex items-center gap-2.5">
                        {canExpand && (
                          <button type="button" className="hover:text-fg" onClick={() => setExpandedDeliveryId(isExpanded ? null : d.id)}>
                            {isExpanded ? m('routines.deliveryCollapse') : m('routines.deliveryExpand')}
                          </button>
                        )}
                        {d.runId && targetConvId && (
                          <Link href={groupId ? groupTopicHref(groupId, targetConvId) : `/b/${r.botId}?c=${targetConvId}`} className="text-accent hover:underline">
                            {m('routines.deliveryViewChat')}
                          </Link>
                        )}
                        {d.outcome !== 'rejected' && (
                          <button
                            type="button"
                            className="text-accent hover:underline disabled:opacity-50"
                            disabled={replayingId === d.id}
                            onClick={async () => {
                              setReplayingId(d.id);
                              try {
                                const res = await api<{ ok: boolean; queued?: boolean }>(`/api/routines/${r.id}/webhook/deliveries/${d.id}/replay`, { method: 'POST' });
                                flash(true, res.queued ? m('routines.deliveryReplayQueued') : m('routines.deliveryReplayed'));
                                onRun?.();
                                void loadDeliveries();
                              } catch (e: any) {
                                flash(false, e?.message ?? m('routines.deliveryReplayFailed'));
                              } finally {
                                setReplayingId(null);
                              }
                            }}
                          >
                            {replayingId === d.id ? m('routines.deliveryReplaying') : m('routines.deliveryReplay')}
                          </button>
                        )}
                      </span>
                    </div>
                    {isExpanded && headerEntries.length > 0 && (
                      <div className="flex flex-wrap gap-1 pt-0.5">
                        {headerEntries.map(([k, v]) => (
                          <span key={k} className="rounded bg-code px-1.5 py-0.5 font-mono text-[10px] text-fg/80">{k}: {v}</span>
                        ))}
                      </div>
                    )}
                    {d.bodyPreview && (
                      <pre className={`${isExpanded ? 'max-h-72 overflow-y-auto' : 'max-h-14 overflow-hidden'} whitespace-pre-wrap break-all rounded bg-code px-2 py-1 font-mono text-[10px] text-fg/80`}>
                        {d.bodyPreview}{d.bodyLength > d.bodyPreview.length ? '…' : ''}
                      </pre>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
      {panel === 'runs' && (
        <div className="mt-2 divide-y divide-line rounded-xl border border-line text-xs text-muted">
          {runs.length === 0 && <div className="p-2.5">{m('routines.noRuns')}</div>}
          {runs.map((x) => {
            const label = runStatusLabel(x.status);
            const cls = RUN_STATUS_CLASS[x.status] ?? '';
            const secs = x.finishedAt ? Math.round((+new Date(x.finishedAt) - +new Date(x.createdAt)) / 1000) : null;
            return (
              <Link key={x.id} href={groupId ? groupTopicHref(groupId, x.conversationId) : `/b/${r.botId}?c=${x.conversationId}`} className="flex items-center gap-3 p-2.5 hover:bg-code">
                <span className="w-32 shrink-0">{fmt(x.createdAt, undefined, locale)}</span>
                <span className={`w-14 shrink-0 ${cls}`}>{label}</span>
                <span className="w-12 shrink-0">{secs !== null ? `${secs}s` : ''}</span>
                <span className="min-w-0 flex-1 truncate text-err">{x.error ?? ''}</span>
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}
