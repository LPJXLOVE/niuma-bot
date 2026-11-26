'use client';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import { Dialog } from '@/components/dialog';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { API_URL, api, groupTopicHref, type GithubEvent, type Routine } from '@/lib/api';
import { EventSourceEditor, emptyEventSource, eventSourceReady } from '@/components/event-source-editor';
import { Field, Segmented, Switch } from '@/components/settings-ui';

// ---------------- 时间规则：可视化选择 ↔ cron ----------------

type Freq = 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'hours' | 'minutes' | 'custom';
interface Schedule { freq: Freq; time: string; days: number[]; monthDay: number; every: number; custom: string }

const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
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
export function describeCron(cron: string): string {
  const s = fromCron(cron);
  switch (s.freq) {
    case 'daily': return `每天 ${s.time}`;
    case 'weekdays': return `工作日 ${s.time}`;
    case 'weekly': return `每周${[...s.days].sort().map((d) => WEEK[d]).join('、')} ${s.time}`;
    case 'monthly': return `每月 ${s.monthDay} 号 ${s.time}`;
    case 'hours': return s.every === 1 ? `每小时第 ${Number(s.time.slice(3))} 分` : `每 ${s.every} 小时`;
    case 'minutes': return `每 ${s.every} 分钟`;
    default: return cron;
  }
}

/** 时间按任务的时区显示（和设置的「09:00」对得上）；不传时区就按浏览器 */
const fmt = (iso: string, timeZone?: string) => new Date(iso).toLocaleString('zh-CN', { timeZone, month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false });

const TIMEZONES = ['Asia/Shanghai', 'Asia/Hong_Kong', 'Asia/Taipei', 'Asia/Tokyo', 'Asia/Singapore', 'Europe/London', 'Europe/Berlin', 'America/New_York', 'America/Los_Angeles', 'UTC'];

export function ScheduleEditor({ cron, timezone, onChange }: { cron: string; timezone: string; onChange: (cron: string, timezone: string) => void }) {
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
          <option value="daily">每天</option>
          <option value="weekdays">工作日</option>
          <option value="weekly">每周</option>
          <option value="monthly">每月</option>
          <option value="hours">每隔几小时</option>
          <option value="minutes">每隔几分钟</option>
          <option value="custom">自定义（cron）</option>
        </select>
        {s.freq === 'monthly' && (
          <select className="input w-auto" value={s.monthDay} onChange={(e) => update({ monthDay: Number(e.target.value) })}>
            {Array.from({ length: 31 }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1} 号</option>)}
          </select>
        )}
        {s.freq === 'hours' && (
          <select className="input w-auto" value={s.every} onChange={(e) => update({ every: Number(e.target.value) })}>
            {[1, 2, 3, 4, 6, 8, 12].map((n) => <option key={n} value={n}>每 {n} 小时</option>)}
          </select>
        )}
        {s.freq === 'minutes' && (
          <select className="input w-auto" value={s.every} onChange={(e) => update({ every: Number(e.target.value) })}>
            {[5, 10, 15, 20, 30].map((n) => <option key={n} value={n}>每 {n} 分钟</option>)}
          </select>
        )}
        {showTime && <input className="input w-auto" type="time" value={s.time} onChange={(e) => update({ time: e.target.value || '09:00' })} />}
        {s.freq === 'custom' && (
          <input className="input w-48 font-mono" placeholder="分 时 日 月 周" value={s.custom} onChange={(e) => update({ custom: e.target.value })} />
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
                {WEEK[d]}
              </button>
            );
          })}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        {preview?.ok === false ? (
          <span className="text-err">{preview.error}</span>
        ) : preview?.next.length ? (
          <span className="text-muted">接下来：{preview.next.map((x) => fmt(x, timezone)).join(' · ')}</span>
        ) : null}
        <select className="ml-auto rounded-md bg-transparent text-xs text-muted outline-none hover:text-fg" value={timezone} onChange={(e) => onChange(value, e.target.value)} aria-label="时区">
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
function quickTimes(): { label: string; date: Date }[] {
  const now = new Date();
  const inHour = new Date(Math.ceil((now.getTime() + 3600_000) / 300_000) * 300_000);
  const tonight = at(0, 20);
  const nextMon = at(((8 - now.getDay()) % 7) || 7, 9);
  return [
    { label: '1 小时后', date: inHour },
    ...(tonight > now ? [{ label: '今晚 20:00', date: tonight }] : []),
    { label: '明天 9:00', date: at(1, 9) },
    { label: '下周一 9:00', date: nextMon },
  ];
}

const GH_EVENTS: [GithubEvent, string][] = [['pull_request', 'PR'], ['issues', 'Issue'], ['comment', '评论'], ['review', '代码审阅'], ['push', '推送'], ['ci', 'CI 失败']];

// ---------------- 编辑表单 ----------------

type Trigger = Routine['triggerType'];
type Draft = Partial<Routine>;

function RoutineForm({ draft, mailboxReady, onCancel, onSaved, createUrl, isGroup }: { draft: Draft; mailboxReady: boolean | null; onCancel: () => void; onSaved: () => void; createUrl: string; isGroup?: boolean }) {
  const [e, setE] = useState<Draft>(draft);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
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
        eventSource: trigger === 'event_source' ? e.eventSource : null,
        prompt,
        timezone: e.timezone ?? 'Asia/Shanghai',
        enabled: e.enabled ?? true,
        ...(trigger !== 'email' && trigger !== 'github' ? { newTopic: !!e.newTopic } : {}),
      };
      await api(e.id ? `/api/routines/${e.id}` : createUrl, { method: e.id ? 'PATCH' : 'POST', body });
      onSaved();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      title={e.id ? '编辑定时任务' : '新建定时任务'}
      className="max-w-xl"
      onClose={onCancel}
      busy={saving}
      footer={
        <>
          <button type="button" className="btn" disabled={saving} onClick={onCancel}>取消</button>
          <button type="button" className="btn-primary" onClick={save} disabled={!ready || saving}>{saving ? '保存中…' : '保存'}</button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="任务内容">
          <textarea
            data-dialog-focus
            className="input"
            rows={3}
            placeholder={isGroup ? '例如：每天 09:00 同步项目进展、更新群看板并安排今日分工（可用 @成员名 指定先发言）' : '例如：汇总 Hacker News 和 36氪 今日科技要闻，精选 5 条输出摘要'}
            value={e.prompt ?? ''}
            onChange={(x) => setE({ ...e, prompt: x.target.value })}
          />
        </Field>

        <div>
          <span className="label">触发方式</span>
          <Segmented
            value={trigger}
            onChange={(t) => setE({ ...e, triggerType: t, ...(t === 'once' && !e.runAt ? { runAt: at(1, 9).toISOString() } : {}), ...(t === 'event_source' && !e.eventSource ? { eventSource: emptyEventSource() } : {}) })}
            options={[
              { value: 'cron', label: '重复' },
              { value: 'once', label: '单次' },
              { value: 'email', label: '邮件' },
              { value: 'github', label: 'GitHub' },
              { value: 'event_source', label: '条件' },
              { value: 'webhook', label: 'Webhook' },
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
                {quickTimes().map((q) => (
                  <button key={q.label} type="button" className="btn py-1 text-xs" onClick={() => setE({ ...e, runAt: q.date.toISOString() })}>{q.label}</button>
                ))}
              </div>
            )}
            {trigger === 'email' && (
              <div className="space-y-2">
                {mailboxReady === false && (
                  <p className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn">
                    尚未连接邮箱，请先在 <Link className="underline" href="/team">团队设置</Link> 中配置。
                  </p>
                )}
                <div className="grid gap-2 sm:grid-cols-2">
                  <input className="input" placeholder="发件人包含（可选）" value={e.emailFilter?.from ?? ''} onChange={(x) => setE({ ...e, emailFilter: { ...e.emailFilter, from: x.target.value } })} />
                  <input className="input" placeholder="主题包含（可选）" value={e.emailFilter?.subject ?? ''} onChange={(x) => setE({ ...e, emailFilter: { ...e.emailFilter, subject: x.target.value } })} />
                </div>
              </div>
            )}
            {trigger === 'webhook' && <p className="text-xs text-muted">保存后生成 Webhook 地址与密钥。</p>}
            {trigger === 'event_source' && e.eventSource && (
              <div className="space-y-2">
                <p className="text-xs text-muted">按间隔轮询连接器数据，<b>仅在出现符合条件的新内容时触发 Bot</b>，无变化不消耗模型。</p>
                <EventSourceEditor value={e.eventSource} onChange={(eventSource) => setE((cur) => ({ ...cur, eventSource }))} />
              </div>
            )}
            {trigger === 'github' && (
              <div className="space-y-2.5">
                <div className="grid gap-2 sm:grid-cols-2">
                  <input className="input font-mono" placeholder="owner/repo" value={gf.repo} onChange={(x) => setE({ ...e, githubFilter: { ...gf, repo: x.target.value.trim() } })} />
                  <select className="input" value={gf.secret} onChange={(x) => setE({ ...e, githubFilter: { ...gf, secret: x.target.value } })}>
                    <option value="">选择 GitHub 令牌</option>
                    {(tokens ?? []).map((t) => <option key={t} value={t}>{t}</option>)}
                  </select>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {GH_EVENTS.map(([k, label]) => {
                    const on = gf.events.includes(k);
                    return (
                      <button key={k} type="button" aria-pressed={on} onClick={() => setE({ ...e, githubFilter: { ...gf, events: on ? gf.events.filter((x) => x !== k) : [...gf.events, k] } })}
                        className={`rounded-full border px-3 py-1 text-xs transition ${on ? 'border-accent bg-accent-soft text-accent' : 'border-line hover:bg-hover'}`}>{label}</button>
                    );
                  })}
                </div>
                {tokens !== null && tokens.length === 0 && (
                  <p className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn">暂无可用令牌，请先到 <Link className="underline" href="/vault">凭据</Link> 添加 GitHub 个人访问令牌（需仓库读权限）。</p>
                )}
                <p className="text-xs text-muted">每分钟轮询一次；首次仅记录基线，自动忽略令牌所有者本人的操作。</p>
              </div>
            )}
          </div>
        </div>

        <Field label="任务名称">
          <input className="input" placeholder={e.prompt?.trim() ? e.prompt.trim().replace(/\s+/g, ' ').slice(0, 20) : '留空将自动截取任务内容'} value={e.name ?? ''} onChange={(x) => setE({ ...e, name: x.target.value })} />
        </Field>

        {trigger !== 'email' && trigger !== 'github' && (
          <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-panel px-3 py-2.5">
            <div className="min-w-0">
              <div className="text-sm font-medium">{isGroup ? '每次触发自动新开一期' : '每次触发自动新开对话'}</div>
              <div className="text-xs text-muted">
                {isGroup
                  ? '到点自动新建独立期次话题（继承产线设定），不污染主话题历史'
                  : '到点自动新建独立对话，避免历史上下文越积越重；关闭则持续追加到同一对话'}
              </div>
            </div>
            <Switch
              checked={!!e.newTopic}
              label={isGroup ? '每次触发自动新开一期' : '每次触发自动新开对话'}
              onChange={(newTopic) => setE({ ...e, newTopic })}
            />
          </div>
        )}

        {error && <div className="rounded-lg bg-err/10 px-3 py-2 text-xs text-err">{error}</div>}
      </div>
    </Dialog>
  );
}

// ---------------- 列表 ----------------

function triggerText(r: Routine) {
  switch (r.triggerType) {
    case 'cron': return describeCron(r.cron) + (r.timezone !== Intl.DateTimeFormat().resolvedOptions().timeZone ? `（${r.timezone}）` : '');
    case 'once': return r.runAt ? `${fmt(r.runAt)} 一次` : '一次（未设置时间）';
    case 'email': {
      const f = r.emailFilter;
      const cond = [f?.from && `来自 ${f.from}`, f?.subject && `主题含「${f.subject}」`].filter(Boolean).join('、');
      return cond ? `收到邮件：${cond}` : '收到任意邮件';
    }
    case 'github': return `GitHub ${r.githubFilter?.repo ?? ''}：${(r.githubFilter?.events ?? []).map((k) => GH_EVENTS.find((x) => x[0] === k)?.[1] ?? k).join('、')}`;
    case 'event_source': return `条件触发：每 ${r.eventSource ? (r.eventSource.everyMinutes < 60 ? `${r.eventSource.everyMinutes} 分钟` : r.eventSource.everyMinutes < 1440 ? `${r.eventSource.everyMinutes / 60} 小时` : '天') : '?'}查「${r.eventSource?.tool ?? ''}」，有符合条件的${r.eventSource?.fireOn === 'changed' ? '新内容或变化' : '新内容'}时`;
    default: return 'Webhook 调用时';
  }
}

/** 条件触发：最近一次检查的情况 + 立即检查 */
function EventStatus({ r, flash, onChanged }: { r: Routine; flash: (ok: boolean, text: string) => void; onChanged: () => void }) {
  const [s, setS] = useState<{ nextAt: number | null; lastFireAt: number | null; last: { at: number; items: number; matched: number; fired: number; error?: string | null; note?: string } | null } | null>(null);
  const load = useCallback(() => api<typeof s>(`/api/routines/${r.id}/event-status`).then(setS).catch(() => {}), [r.id]);
  useEffect(() => { load(); const t = setInterval(() => { if (!document.hidden) load(); }, 15_000); return () => clearInterval(t); }, [load]);
  const last = s?.last;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-hover px-2.5 py-1.5 text-xs">
      {!last ? <span className="text-muted">{r.enabled ? '尚未检查，将在 1 分钟内首次轮询' : '已暂停'}</span> : last.error ? (
        <span className="text-err">上次检查失败（{fmt(new Date(last.at).toISOString())}）：{last.error}</span>
      ) : (
        <span className="text-muted">上次检查 {fmt(new Date(last.at).toISOString())}：共 {last.items} 条，{last.fired ? <b className="text-accent">触发 {last.fired} 条</b> : '无新增匹配'}{last.note ? ` · ${last.note}` : ''}</span>
      )}
      {r.enabled && s?.nextAt && <span className="text-muted">下次 {fmt(new Date(s.nextAt).toISOString())}</span>}
      <button className="ml-auto hover:text-fg" title="立即轮询一次" onClick={() => api(`/api/routines/${r.id}/poll`, { method: 'POST' }).then(() => { flash(true, '已完成检查'); load(); onChanged(); }).catch((x) => flash(false, x.message))}>立即检查</button>
    </div>
  );
}

export function RoutinesTab({ botId, groupId, onRun }: { botId?: string; groupId?: string; onRun?: () => void }) {
  const confirmDelete = useDeleteConfirmation();
  const [list, setList] = useState<Routine[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [mailboxReady, setMailboxReady] = useState<boolean | null>(null);
  const isGroup = !!groupId;
  const endpoint = groupId ? `/api/groups/${groupId}/routines` : `/api/bots/${botId}/routines`;
  const load = useCallback(() => api<Routine[]>(endpoint).then(setList), [endpoint]);
  useEffect(() => { api<{ configured: boolean }>('/api/settings/mailbox').then((m) => setMailboxReady(m.configured)).catch(() => {}); }, []);
  useEffect(() => { load(); }, [load]);
  const flash = (ok: boolean, text: string) => {
    setNotice({ ok, text });
    setTimeout(() => setNotice(null), 4000);
  };
  const saved = () => {
    setEditing(null);
    load();
  };
  const editDraft: Draft | null = editing === 'new'
    ? { enabled: true, cron: '0 9 * * *', timezone: 'Asia/Shanghai' }
    : editing ? (list.find((x) => x.id === editing) ?? null) : null;

  return (
    <div className="space-y-3" data-tab="routines">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-muted">
          {isGroup ? '到点或收到事件时自动在本群发起协作，支持 @ 指定成员。' : '到点或收到事件时自动运行，也可在对话中让 Bot 创建。'}
        </p>
        <button className="btn-primary h-8 shrink-0 px-2.5 text-xs" onClick={() => setEditing('new')}>＋ 新任务</button>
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
              flash={flash}
              onRun={onRun}
              onChanged={load}
              onEdit={() => setEditing(r.id)}
              onRemove={async () => {
                if (await confirmDelete({ title: `删除定时任务「${r.name}」？` })) {
                  await api(`/api/routines/${r.id}`, { method: 'DELETE' });
                  load();
                }
              }}
            />
          ))}
        </div>
      ) : (
        <div className="card p-5 text-center text-sm text-muted">
          暂无定时任务
          <div className="mt-1 text-xs">
            {isGroup ? '例如「工作日 09:30 站会同步进度」「每周五整理本周产出并更新看板」' : '例如「工作日 09:00 汇总科技新闻」「每周五下午整理本周进展」'}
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
const GRANT_LABEL: Record<GrantKind, string> = {
  git_push: '推送代码到远程仓库',
  connector_write: '通过连接器新建、修改内容',
  site_actions: '在网站上上传、提交、发布',
  use_credential: '把保险箱里的凭据填进网页',
};
const GRANT_PLACEHOLDER: Record<GrantKind, string> = {
  git_push: '远程名，例如 origin',
  connector_write: '连接器名，例如 notion',
  site_actions: '网站域名，例如 creator.douyin.com',
  use_credential: '保险箱里的凭据名',
};
const grantText = (g: Grant) => `${GRANT_LABEL[g.kind] ?? g.kind}：${g.where}${g.detail ? `（${g.detail}）` : ''}`;
const toGrant = (g: Grant): Grant => ({ kind: g.kind, where: g.where, ...(g.detail ? { detail: g.detail } : {}) });

/** 定时任务没人在场时，事先批准的范围：范围内的操作不用等审批卡片 */
function GrantsPanel({ r, flash, onChanged }: { r: Routine; flash: (ok: boolean, text: string) => void; onChanged: () => void }) {
  const [items, setItems] = useState<Grant[] | null>(null);
  const [draft, setDraft] = useState<Grant>({ kind: 'git_push', where: '' });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api<{ grants: Grant[] }>(`/api/routines/${r.id}/grants`).then((x) => setItems(x.grants.map(toGrant))).catch((e) => flash(false, e.message));
  }, [r.id]); // eslint-disable-line react-hooks/exhaustive-deps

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
    save([...items, { kind: draft.kind, where, ...(draft.detail?.trim() ? { detail: draft.detail.trim() } : {}) }], '已保存授权');
  };

  return (
    <div className="mt-2 space-y-2.5 rounded-xl bg-code p-2.5 text-xs text-muted" data-grants={r.id}>
      <p>
        任务没人在场时，下面这些操作可以直接执行，不用等你点确认。<b className="text-fg">删除、付款这类撤不回的操作仍会询问</b>；读过网页、邮件等外部内容之后，也仍会自动复查。
        修改任务内容或触发方式会清空这里的授权。只有团队管理员能修改。
      </p>
      {items === null ? <div>加载中…</div> : items.length === 0 ? (
        <div>还没有授权：遇到需要确认的操作，会等你在审批卡片上点确认（30 分钟内没处理就过期）。</div>
      ) : (
        <ul className="divide-y divide-line rounded-lg border border-line">
          {items.map((g, i) => (
            <li key={`${g.kind}:${g.where}`} className="flex items-center gap-2 px-2.5 py-1.5">
              <span className="min-w-0 flex-1 truncate text-fg">{grantText(g)}</span>
              <button className="hover:text-err" disabled={busy} onClick={() => save(items.filter((_, j) => j !== i), '已移除授权')}>移除</button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <select className="input w-full py-1 text-xs sm:w-auto" value={draft.kind} onChange={(x) => setDraft({ ...draft, kind: x.target.value as GrantKind })} aria-label="授权类型">
          {GRANT_KINDS.map((k) => <option key={k} value={k}>{GRANT_LABEL[k]}</option>)}
        </select>
        <input className="input min-w-[10rem] flex-1 py-1 text-xs" placeholder={GRANT_PLACEHOLDER[draft.kind]} value={draft.where} onChange={(x) => setDraft({ ...draft, where: x.target.value })} onKeyDown={(x) => { if (x.key === 'Enter') add(); }} aria-label="授权范围" />
        <button className="btn py-1 text-xs" disabled={busy || items === null || !draft.where.trim()} onClick={add}>添加</button>
      </div>
    </div>
  );
}

// ---------------- 列表项、运行记录、Webhook ----------------

type RoutineRun = { id: string; conversationId: string; status: string; error: string | null; createdAt: string; finishedAt: string | null };
const RUN_STATUS: Record<string, [string, string]> = {
  queued: ['排队中', 'text-muted'], running: ['运行中', 'text-accent'], waiting_approval: ['待确认', 'text-warn'],
  succeeded: ['成功', 'text-ok'], failed: ['失败', 'text-err'], cancelled: ['已停止', 'text-muted'],
};

function RoutineItem({ r, groupId, flash, onRun, onChanged, onEdit, onRemove }: { r: Routine; groupId?: string; flash: (ok: boolean, text: string) => void; onRun?: () => void; onChanged: () => void; onEdit: () => void; onRemove: () => void }) {
  const [runs, setRuns] = useState<RoutineRun[] | null>(null);
  const [hook, setHook] = useState<{ path: string; key: string } | null>(null);
  const [showGrants, setShowGrants] = useState(false);
  const [copied, setCopied] = useState('');
  const url = hook ? `${API_URL || window.location.origin}${hook.path}` : '';
  const copy = (label: string, text: string) => navigator.clipboard.writeText(text).then(() => { setCopied(label); setTimeout(() => setCopied(''), 1500); });

  return (
    <div className={`p-3.5 ${r.enabled ? '' : 'opacity-65'}`}>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-sm font-medium">{r.name}</span>
            {r.newTopic && <span className="rounded-full bg-accent-soft px-1.5 py-0.2 text-[10px] font-medium text-accent">{groupId ? '自动新开一期' : '自动新开对话'}</span>}
            <span className="text-xs text-muted">{triggerText(r)}</span>
          </div>
          {r.prompt.trim() !== r.name.trim() && <div className="mt-0.5 line-clamp-2 text-xs text-muted">{r.prompt}</div>}
        </div>
        <Switch
          checked={r.enabled}
          label={r.enabled ? '暂停' : '启用'}
          onChange={async (enabled) => {
            await api(`/api/routines/${r.id}`, { method: 'PATCH', body: { enabled } }).catch((x) => flash(false, x.message));
            onChanged();
          }}
        />
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted">
        <span>
          {r.enabled ? (r.nextRunAt ? `下次 ${fmt(r.nextRunAt, r.triggerType === 'cron' ? r.timezone : undefined)}` : r.triggerType === 'once' ? '已执行' : '等待触发') : r.triggerType === 'once' && r.lastRunAt ? '已执行' : '已暂停'}
          {r.lastRunAt && ` · 上次 ${fmt(r.lastRunAt, r.triggerType === 'cron' ? r.timezone : undefined)}`}
        </span>
        <button className="hover:text-fg" onClick={() => (runs ? setRuns(null) : api<RoutineRun[]>(`/api/routines/${r.id}/runs`).then(setRuns))}>
          {runs ? '收起记录' : '运行记录'}
        </button>
        <button className="hover:text-fg" aria-expanded={showGrants} onClick={() => setShowGrants((v) => !v)}>
          {showGrants ? '收起授权' : `授权${r.grants?.length ? `（${r.grants.length}）` : ''}`}
        </button>
        {r.triggerType === 'webhook' && (
          <button className="hover:text-fg" onClick={() => (hook ? setHook(null) : api<{ path: string; key: string }>(`/api/routines/${r.id}/webhook`).then(setHook))}>
            {hook ? '收起 Webhook' : 'Webhook'}
          </button>
        )}
        <span className="ml-auto flex gap-2.5">
          <button
            className="hover:text-fg"
            title="立即执行一次"
            onClick={() => api(`/api/routines/${r.id}/run`, { method: 'POST' }).then(() => { flash(true, `「${r.name}」已开始运行，结果将在${groupId ? '群聊' : '对话'}中呈现`); onRun?.(); }).catch((x) => flash(false, x.message)).finally(onChanged)}
          >
            立即运行
          </button>
          <button className="hover:text-fg" onClick={onEdit}>编辑</button>
          <button className="hover:text-err" onClick={onRemove}>删除</button>
        </span>
      </div>
      {r.triggerType === 'event_source' && <EventStatus r={r} flash={flash} onChanged={onChanged} />}
      {showGrants && <GrantsPanel r={r} flash={flash} onChanged={onChanged} />}
      {hook && (
        <div className="mt-2 space-y-1.5 rounded-xl bg-code p-2.5 text-xs text-muted">
          <div className="flex items-center gap-2"><span className="w-12 shrink-0">地址</span><code className="min-w-0 flex-1 truncate">POST {url}</code><button className="btn py-0.5 text-xs" onClick={() => copy('url', url)}>{copied === 'url' ? '已复制' : '复制'}</button></div>
          <div className="flex items-center gap-2"><span className="w-12 shrink-0">请求头</span><code className="min-w-0 flex-1 truncate">Authorization: Bearer {hook.key}</code><button className="btn py-0.5 text-xs" onClick={() => copy('key', `Authorization: Bearer ${hook.key}`)}>{copied === 'key' ? '已复制' : '复制'}</button></div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="flex-1">请求体会交给 Bot 处理，返回 200 表示已触发；返回 202 表示上一次还没跑完，已排队稍后自动处理。</span>
            <button className="btn py-0.5 text-xs" onClick={async () => { if (confirm('更换新密钥？旧密钥会立即失效。')) setHook(await api(`/api/routines/${r.id}/webhook/rotate`, { method: 'POST' })); }}>更换密钥</button>
          </div>
        </div>
      )}
      {runs && (
        <div className="mt-2 divide-y divide-line rounded-xl border border-line text-xs text-muted">
          {runs.length === 0 && <div className="p-2.5">暂无运行记录</div>}
          {runs.map((x) => {
            const [label, cls] = RUN_STATUS[x.status] ?? [x.status, ''];
            const secs = x.finishedAt ? Math.round((+new Date(x.finishedAt) - +new Date(x.createdAt)) / 1000) : null;
            return (
              <Link key={x.id} href={groupId ? groupTopicHref(groupId, x.conversationId) : `/b/${r.botId}?c=${x.conversationId}`} className="flex items-center gap-3 p-2.5 hover:bg-code">
                <span className="w-32 shrink-0">{fmt(x.createdAt)}</span>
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
