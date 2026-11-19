'use client';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { Avatar } from '@/components/avatar';
import { FlowIcon, PlusIcon, StopIcon } from '@/components/icons';
import { describeCron, ScheduleEditor } from '@/components/routines';
import { PageHeader } from '@/components/shell';
import { api, relTime, type BotOverview } from '@/lib/api';

interface Step { botId: string; instruction: string }
type StepStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';
interface Run {
  id: string; factoryId: string; status: 'running' | 'succeeded' | 'failed' | 'cancelled'; trigger: 'manual' | 'schedule';
  startedAt: string; finishedAt: string | null; error: string | null; current: number;
  steps: { botId: string; botName: string; status: StepStatus; conversationId: string | null }[];
}
interface Factory { id: string; name: string; steps: Step[]; cron: string | null; timezone: string; enabled: boolean; nextRunAt: string | null; lastRun: Run | null }
interface Draft { id?: string; name: string; steps: Step[]; cron: string | null; timezone: string }

const RUN_LABEL: Record<Run['status'], string> = { running: '运行中', succeeded: '完成', failed: '没做完', cancelled: '已停止' };
const RUN_TONE: Record<Run['status'], string> = { running: 'text-accent', succeeded: 'text-ok', failed: 'text-err', cancelled: 'text-muted' };
const STEP_TONE: Record<StepStatus, string> = {
  pending: 'border-line text-muted', running: 'border-accent/50 bg-accent-soft text-accent', succeeded: 'border-ok/40 text-ok',
  failed: 'border-err/40 text-err', cancelled: 'border-line text-muted line-through',
};
const tz = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';

export default function FactoriesPage() {
  const confirmDelete = useDeleteConfirmation();
  const [list, setList] = useState<Factory[] | null>(null);
  const [bots, setBots] = useState<BotOverview[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [runs, setRuns] = useState<Record<string, Run[]>>({});
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const load = useCallback(async () => {
    const l = await api<Factory[]>('/api/factories');
    setList(l);
    const entries = await Promise.all(l.map(async (f) => [f.id, await api<Run[]>(`/api/factories/${f.id}/runs`).catch(() => [])] as const));
    setRuns(Object.fromEntries(entries));
  }, []);
  useEffect(() => {
    load().catch((e) => setMsg({ ok: false, text: e.message }));
    api<BotOverview[]>('/api/bots/overview').then(setBots).catch(() => {});
  }, [load]);
  // 有在跑的：每 3 秒刷新进度
  const running = Object.values(runs).some((rs) => rs.some((r) => r.status === 'running'));
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => load().catch(() => {}), 3000);
    return () => clearInterval(t);
  }, [running, load]);

  const botOf = (id: string) => bots.find((b) => b.id === id);

  async function save() {
    if (!draft) return;
    setMsg(null);
    try {
      const body = { name: draft.name, steps: draft.steps, cron: draft.cron, timezone: draft.timezone };
      await api(draft.id ? `/api/factories/${draft.id}` : '/api/factories', { method: draft.id ? 'PATCH' : 'POST', body });
      setDraft(null);
      await load();
    } catch (e: any) {
      setMsg({ ok: false, text: e.message });
    }
  }

  async function run(f: Factory) {
    const input = prompt(`运行「${f.name}」。要给第一步一些输入吗？（可以留空）`, '');
    if (input === null) return;
    try {
      await api(`/api/factories/${f.id}/run`, { method: 'POST', body: { input } });
      setMsg({ ok: true, text: `「${f.name}」开始运行了` });
      await load();
    } catch (e: any) {
      setMsg({ ok: false, text: e.message });
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title="流水线" />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl space-y-4 px-4 py-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-muted">几个 Bot 按固定顺序接力：每一步拿到上一步的结果和文件接着做，最后一步做完通知你</p>
            {!draft && (
              <button className="btn-primary" onClick={() => setDraft({ name: '', steps: [{ botId: bots[0]?.id ?? '', instruction: '' }], cron: null, timezone: tz() })}>
                <PlusIcon className="size-4" /> 新建流水线
              </button>
            )}
          </div>
          {msg && <div className={`rounded-lg px-3 py-2 text-sm ${msg.ok ? 'bg-accent-soft text-accent' : 'bg-err/10 text-err'}`}>{msg.text}</div>}
          {draft && <Editor draft={draft} bots={bots} onChange={setDraft} onSave={save} onCancel={() => { setDraft(null); setMsg(null); }} />}

          {list && list.length === 0 && !draft && (
            <div className="card flex flex-col items-center gap-2 px-6 py-10 text-center">
              <FlowIcon className="size-8 text-muted" />
              <div className="font-medium">还没有流水线</div>
              <p className="max-w-sm text-sm text-muted">比如「每天 9 点：研究员收集行业新闻 → 写手整理成简报 → 小助理发到邮箱」。设置一次，以后每天自动接力。</p>
            </div>
          )}

          {list?.map((f) => (
            <div key={f.id} className="card space-y-3 p-4">
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-0 flex-1">
                  <div className="font-medium">{f.name}</div>
                  <div className="text-xs text-muted">
                    {f.cron ? `${describeCron(f.cron)}${f.enabled ? '' : '（已暂停）'}` : '手动运行'}
                    {f.cron && f.enabled && f.nextRunAt && ` · 下次 ${new Date(f.nextRunAt).toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`}
                  </div>
                </div>
                <button className="btn-primary py-1 text-sm" onClick={() => run(f)}>运行</button>
                {f.cron && (
                  <button className="btn py-1 text-sm" onClick={async () => { await api(`/api/factories/${f.id}`, { method: 'PATCH', body: { enabled: !f.enabled } }); load(); }}>
                    {f.enabled ? '暂停定时' : '恢复定时'}
                  </button>
                )}
                <button className="btn py-1 text-sm" onClick={() => setDraft({ id: f.id, name: f.name, steps: f.steps.map((s) => ({ ...s })), cron: f.cron, timezone: f.timezone })}>编辑</button>
                <button className="rounded-full px-2 text-sm text-muted hover:text-err" onClick={async () => { if (await confirmDelete({ title: `删除流水线「${f.name}」？` })) { await api(`/api/factories/${f.id}`, { method: 'DELETE' }); load(); } }}>删除</button>
              </div>

              {/* 步骤：头像 → 头像 → … */}
              <div className="flex flex-wrap items-center gap-1.5">
                {f.steps.map((s, i) => {
                  const b = botOf(s.botId);
                  return (
                    <span key={i} className="flex items-center gap-1.5">
                      {i > 0 && <span className="text-muted">→</span>}
                      <span className="flex items-center gap-1.5 rounded-full border border-line py-0.5 pr-2.5 pl-0.5 text-[13px]" title={s.instruction}>
                        {b ? <Avatar id={b.id} emoji={b.avatar} size={22} /> : <span className="size-[22px] rounded-full bg-hover" />}
                        {b?.name ?? '（已删除）'}
                      </span>
                    </span>
                  );
                })}
              </div>

              {/* 最近几次运行 */}
              {(runs[f.id] ?? []).length > 0 && (
                <div className="space-y-1.5 border-t border-line pt-2.5">
                  {(runs[f.id] ?? []).slice(0, 3).map((r) => (
                    <div key={r.id} className="flex flex-wrap items-center gap-2 text-xs">
                      <span className={`w-12 shrink-0 font-medium ${RUN_TONE[r.status]}`}>{RUN_LABEL[r.status]}</span>
                      <span className="w-16 shrink-0 text-muted">{relTime(r.startedAt)}{r.trigger === 'schedule' ? ' · 定时' : ''}</span>
                      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                        {r.steps.map((s, i) => {
                          const chip = <span className={`rounded-full border px-2 py-0.5 ${STEP_TONE[s.status]}`}>{i + 1}. {s.botName}</span>;
                          return s.conversationId ? <Link key={i} href={`/b/${s.botId}?c=${s.conversationId}`} className="hover:opacity-80">{chip}</Link> : <span key={i}>{chip}</span>;
                        })}
                      </span>
                      {r.status === 'running' && (
                        <button className="flex items-center gap-1 rounded-full px-2 py-0.5 text-muted hover:bg-hover hover:text-err" onClick={async () => { await api(`/api/factory-runs/${r.id}/cancel`, { method: 'POST' }); load(); }}>
                          <StopIcon className="size-2.5" />停止
                        </button>
                      )}
                      {(r.status === 'failed' || r.status === 'cancelled') && (
                        <button
                          className="flex items-center gap-1 rounded-full bg-accent-soft px-2.5 py-0.5 font-medium text-accent hover:brightness-95"
                          onClick={async () => { await api(`/api/factory-runs/${r.id}/resume`, { method: 'POST' }); load(); }}
                        >
                          从断点继续 →
                        </button>
                      )}
                      {r.error && r.status !== 'cancelled' && <div className="w-full pl-14 text-err">{r.error}</div>}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function Editor({ draft, bots, onChange, onSave, onCancel }: { draft: Draft; bots: BotOverview[]; onChange: (d: Draft) => void; onSave: () => void; onCancel: () => void }) {
  const setStep = (i: number, patch: Partial<Step>) => onChange({ ...draft, steps: draft.steps.map((s, j) => (j === i ? { ...s, ...patch } : s)) });
  const move = (i: number, d: -1 | 1) => {
    const steps = [...draft.steps];
    [steps[i], steps[i + d]] = [steps[i + d], steps[i]];
    onChange({ ...draft, steps });
  };
  const ready = draft.name.trim() && draft.steps.length > 0 && draft.steps.every((s) => s.botId && s.instruction.trim());
  return (
    <div className="card space-y-4 border-accent/40 p-4">
      <input className="input" placeholder="名字，比如「每日行业简报」" value={draft.name} onChange={(e) => onChange({ ...draft, name: e.target.value })} />
      <div className="space-y-2">
        {draft.steps.map((s, i) => (
          <div key={i} className="rounded-2xl border border-line p-3">
            <div className="mb-2 flex items-center gap-2">
              <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-hover text-xs font-medium">{i + 1}</span>
              <select className="input py-1" value={s.botId} onChange={(e) => setStep(i, { botId: e.target.value })}>
                <option value="">选一个 Bot</option>
                {bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
              <span className="ml-auto flex shrink-0 gap-0.5 text-muted">
                <button className="icon-btn size-7" disabled={i === 0} onClick={() => move(i, -1)} aria-label="上移">↑</button>
                <button className="icon-btn size-7" disabled={i === draft.steps.length - 1} onClick={() => move(i, 1)} aria-label="下移">↓</button>
                <button className="icon-btn size-7 hover:text-err" disabled={draft.steps.length === 1} onClick={() => onChange({ ...draft, steps: draft.steps.filter((_, j) => j !== i) })} aria-label="删除这一步">✕</button>
              </span>
            </div>
            <textarea className="input min-h-16" placeholder={i === 0 ? '这一步做什么，比如「收集今天的 AI 行业新闻，挑 5 条」' : '拿到上一步的结果后做什么，比如「整理成一页简报」'} value={s.instruction} onChange={(e) => setStep(i, { instruction: e.target.value })} />
          </div>
        ))}
        {draft.steps.length < 10 && (
          <button className="flex w-full items-center justify-center gap-1.5 rounded-2xl border border-dashed border-line py-2 text-sm text-muted hover:bg-hover" onClick={() => onChange({ ...draft, steps: [...draft.steps, { botId: '', instruction: '' }] })}>
            <PlusIcon className="size-4" /> 添加一步
          </button>
        )}
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={!!draft.cron} onChange={(e) => onChange({ ...draft, cron: e.target.checked ? '0 9 * * *' : null })} />
        定时运行
      </label>
      {draft.cron && <ScheduleEditor cron={draft.cron} timezone={draft.timezone} onChange={(cron, timezone) => onChange({ ...draft, cron, timezone })} />}
      <div className="flex gap-2">
        <button className="btn-primary" disabled={!ready} onClick={onSave}>{draft.id ? '保存' : '创建'}</button>
        <button className="btn" onClick={onCancel}>取消</button>
      </div>
    </div>
  );
}
