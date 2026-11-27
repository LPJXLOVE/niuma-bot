'use client';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { Avatar } from '@/components/avatar';
import { FlowIcon, PlusIcon, StopIcon, XIcon } from '@/components/icons';
import { describeCron, ScheduleEditor } from '@/components/routines';
import { PageHeader } from '@/components/shell';
import { api, refreshSidebar, relTime, type BotOverview } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { groupMessages } from '@/lib/i18n/locales/group';

interface Step { botId: string; instruction: string }
type StepStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';
interface Run {
  id: string; factoryId: string; status: 'running' | 'succeeded' | 'failed' | 'cancelled'; trigger: 'manual' | 'schedule';
  startedAt: string; finishedAt: string | null; error: string | null; current: number;
  steps: { botId: string; botName: string; status: StepStatus; conversationId: string | null }[];
}
interface Factory { id: string; name: string; steps: Step[]; cron: string | null; timezone: string; enabled: boolean; nextRunAt: string | null; lastRun: Run | null }
interface Draft { id?: string; name: string; steps: Step[]; cron: string | null; timezone: string }

const RUN_TONE: Record<Run['status'], string> = { running: 'text-accent', succeeded: 'text-ok', failed: 'text-err', cancelled: 'text-muted' };
const STEP_TONE: Record<StepStatus, string> = {
  pending: 'border-line text-muted',
  running: 'border-accent/50 bg-accent-soft text-accent',
  succeeded: 'border-ok/40 text-ok',
  failed: 'border-err/40 text-err',
  cancelled: 'border-line text-muted line-through',
};
const tz = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';

export default function FactoriesPage() {
  const router = useRouter();
  const confirmDelete = useDeleteConfirmation();
  const { locale, t: tc } = useI18n();
  const t = useMessages(groupMessages);
  const [list, setList] = useState<Factory[] | null>(null);
  const [bots, setBots] = useState<BotOverview[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [runTarget, setRunTarget] = useState<Factory | null>(null);
  const [runInput, setRunInput] = useState('');
  const [starting, setStarting] = useState(false);
  const [convertingId, setConvertingId] = useState<string | null>(null);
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

  useEffect(() => {
    if (!draft && !runTarget) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setDraft(null);
        setRunTarget(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [draft, runTarget]);

  const botOf = (id: string) => bots.find((b) => b.id === id);
  const openNew = () => {
    setFormError(null);
    setDraft({ name: '', steps: [{ botId: bots[0]?.id ?? '', instruction: '' }], cron: null, timezone: tz() });
  };
  const openEdit = (f: Factory) => {
    setFormError(null);
    setDraft({ id: f.id, name: f.name, steps: f.steps.map((s) => ({ ...s })), cron: f.cron, timezone: f.timezone });
  };

  async function save(e?: React.FormEvent) {
    e?.preventDefault();
    if (!draft || saving) return;
    setFormError(null);
    setSaving(true);
    try {
      const body = { name: draft.name, steps: draft.steps, cron: draft.cron, timezone: draft.timezone };
      await api(draft.id ? `/api/factories/${draft.id}` : '/api/factories', { method: draft.id ? 'PATCH' : 'POST', body });
      setDraft(null);
      await load();
    } catch (err: any) {
      setFormError(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function confirmRun(e?: React.FormEvent) {
    e?.preventDefault();
    if (!runTarget || starting) return;
    setStarting(true);
    setMsg(null);
    try {
      await api(`/api/factories/${runTarget.id}/run`, { method: 'POST', body: { input: runInput } });
      setMsg({ ok: true, text: t('factories.started', { name: runTarget.name }) });
      setRunTarget(null);
      setRunInput('');
      await load();
    } catch (err: any) {
      setMsg({ ok: false, text: err.message });
    } finally {
      setStarting(false);
    }
  }

  async function convertToGroup(f: Factory) {
    if (convertingId) return;
    const validIds = [...new Set(f.steps.map((s) => s.botId).filter((id) => bots.some((b) => b.id === id)))].slice(0, 6);
    if (validIds.length < 2) {
      setMsg({ ok: false, text: t('factories.convertMinBotsErr') });
      return;
    }
    setConvertingId(f.id);
    setMsg(null);
    try {
      const sop = f.steps
        .map((s, i) => `${i + 1}. @${botOf(s.botId)?.name ?? t('factories.memberFallback')}: ${s.instruction.trim() || t('factories.defaultStepInstruction')}`)
        .join('\n')
        .slice(0, 6000);
      const created = await api<{ id: string }>('/api/groups', {
        method: 'POST',
        body: { title: f.name.trim().slice(0, 60), botIds: validIds, project: { mode: 'relay', sop } },
      });
      if (f.cron) {
        await api(`/api/groups/${created.id}/routines`, {
          method: 'POST',
          body: {
            name: f.name.trim().slice(0, 80),
            triggerType: 'cron',
            cron: f.cron,
            timezone: f.timezone,
            prompt: t('factories.convertedRoutinePrompt'),
            enabled: f.enabled,
            newTopic: true,
          },
        }).catch(() => {});
      }
      refreshSidebar();
      router.push(`/g/${created.id}`);
    } catch (err: any) {
      setMsg({ ok: false, text: err.message });
    } finally {
      setConvertingId(null);
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader
        title={t('factories.pageTitle')}
        right={
          <button className="btn-primary h-8 px-3 text-xs" onClick={openNew}>
            {t('factories.newBtn')}
          </button>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl space-y-5 px-4 py-6">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-accent/25 bg-accent-soft/50 px-4 py-3 text-xs">
            <div className="space-y-0.5">
              <div className="font-medium text-fg">{t('factories.bannerTitle')}</div>
              <p className="text-muted">
                {t('factories.bannerDesc')}
              </p>
            </div>
            <Link href="/groups/new?mode=relay" className="btn-primary h-8 shrink-0 px-3 text-xs">
              {t('factories.newRelayGroupBtn')}
            </Link>
          </div>

          {msg && (
            <div className={`rounded-xl px-3 py-2 text-sm ${msg.ok ? 'bg-accent-soft text-accent' : 'bg-err/10 text-err'}`}>
              {msg.text}
            </div>
          )}

          {list && list.length === 0 && (
            <div className="card flex flex-col items-center gap-3 px-6 py-10 text-center">
              <FlowIcon className="size-8 text-muted" />
              <div className="space-y-1">
                <div className="text-sm font-medium">{t('factories.emptyTitle')}</div>
                <p className="mx-auto max-w-md text-xs leading-relaxed text-muted">
                  {t('factories.emptyDesc')}
                </p>
              </div>
              <button className="btn-primary h-8 px-4 text-xs" onClick={openNew}>
                {t('factories.createFirstBtn')}
              </button>
            </div>
          )}

          <div className="space-y-3">
            {list?.map((f) => (
              <div key={f.id} className="card space-y-3 p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{f.name}</span>
                      <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] text-muted">{t('factories.stepsCount', { count: f.steps.length })}</span>
                      {f.cron && !f.enabled && <span className="rounded-full bg-warn-soft px-2 py-0.5 text-[11px] text-warn">{t('factories.schedulePaused')}</span>}
                    </div>
                    <div className="text-xs text-muted">
                      {f.cron ? describeCron(f.cron) : t('factories.manualTrigger')}
                      {f.cron && f.enabled && f.nextRunAt && t('factories.nextRun', { time: new Date(f.nextRunAt).toLocaleString(locale, { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) })}
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-3">
                    <button
                      className="btn-primary h-8 px-3 text-xs"
                      onClick={() => { setRunTarget(f); setRunInput(''); }}
                    >
                      {t('factories.run')}
                    </button>
                    {(() => {
                      const uniqBots = new Set(f.steps.map((s) => s.botId).filter((id) => bots.some((b) => b.id === id))).size;
                      const canConvert = uniqBots >= 2;
                      return (
                        <button
                          className="rounded-lg border border-line px-2.5 py-1 text-xs text-muted transition hover:border-accent/50 hover:text-accent disabled:cursor-not-allowed disabled:opacity-45"
                          disabled={!canConvert || convertingId === f.id}
                          title={canConvert ? t('factories.convertTitle') : t('factories.convertDisabledTitle')}
                          onClick={() => convertToGroup(f)}
                        >
                          {convertingId === f.id ? t('factories.converting') : t('factories.convertToGroup')}
                        </button>
                      );
                    })()}
                    {f.cron && (
                      <button
                        className="text-xs text-muted transition hover:text-fg"
                        onClick={async () => { await api(`/api/factories/${f.id}`, { method: 'PATCH', body: { enabled: !f.enabled } }); load(); }}
                      >
                        {f.enabled ? t('factories.pauseSchedule') : t('factories.resumeSchedule')}
                      </button>
                    )}
                    <button className="text-xs text-muted transition hover:text-fg" onClick={() => openEdit(f)}>{tc('edit')}</button>
                    <button
                      className="text-xs text-muted transition hover:text-err"
                      onClick={async () => {
                        if (await confirmDelete({ title: t('factories.deleteTitle', { name: f.name }), description: t('factories.deleteDesc') })) {
                          await api(`/api/factories/${f.id}`, { method: 'DELETE' });
                          load();
                        }
                      }}
                    >
                      {tc('delete')}
                    </button>
                  </div>
                </div>

                {/* 步骤链：头像 → 头像 → … */}
                <div className="flex flex-wrap items-center gap-1.5">
                  {f.steps.map((s, i) => {
                    const b = botOf(s.botId);
                    return (
                      <span key={i} className="flex items-center gap-1.5">
                        {i > 0 && <span className="text-xs text-muted/70">→</span>}
                        <span className="flex items-center gap-1.5 rounded-full border border-line py-0.5 pr-2.5 pl-0.5 text-xs" title={s.instruction}>
                          {b ? <Avatar id={b.id} emoji={b.avatar} size={20} /> : <span className="size-5 rounded-full bg-hover" />}
                          <span>{b?.name ?? t('factories.deletedBot')}</span>
                        </span>
                      </span>
                    );
                  })}
                </div>

                {/* 最近运行记录 */}
                {(runs[f.id] ?? []).length > 0 && (
                  <div className="space-y-1.5 border-t border-line pt-2.5">
                    {(runs[f.id] ?? []).slice(0, 3).map((r) => (
                      <div key={r.id} className="flex flex-wrap items-center gap-2 text-xs">
                        <span className={`w-12 shrink-0 font-medium ${RUN_TONE[r.status]}`}>{t(`factories.status.${r.status}`)}</span>
                        <span className="w-20 shrink-0 text-muted">{relTime(r.startedAt, locale)}{r.trigger === 'schedule' ? t('factories.triggerSchedule') : ''}</span>
                        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                          {r.steps.map((s, i) => {
                            const chip = <span className={`rounded-full border px-2 py-0.5 ${STEP_TONE[s.status]}`}>{i + 1}. {s.botName}</span>;
                            return s.conversationId ? <Link key={i} href={`/b/${s.botId}?c=${s.conversationId}`} className="hover:opacity-80">{chip}</Link> : <span key={i}>{chip}</span>;
                          })}
                        </span>
                        {r.status === 'running' && (
                          <button
                            className="flex items-center gap-1 rounded-full px-2 py-0.5 text-muted hover:bg-hover hover:text-err"
                            onClick={async () => { await api(`/api/factory-runs/${r.id}/cancel`, { method: 'POST' }); load(); }}
                          >
                            <StopIcon className="size-2.5" />{tc('stop')}
                          </button>
                        )}
                        {(r.status === 'failed' || r.status === 'cancelled') && (
                          <button
                            className="flex items-center gap-1 rounded-full bg-accent-soft px-2.5 py-0.5 font-medium text-accent hover:brightness-95"
                            onClick={async () => { await api(`/api/factory-runs/${r.id}/resume`, { method: 'POST' }); load(); }}
                          >
                            {t('factories.resumeFromCheckpoint')}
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

      {/* 新建 / 编辑流水线 Dialog */}
      {draft && (
        <EditorDialog
          draft={draft}
          bots={bots}
          error={formError}
          saving={saving}
          onChange={setDraft}
          onSave={save}
          onCancel={() => { setDraft(null); setFormError(null); }}
        />
      )}

      {/* 运行输入 Dialog */}
      {runTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          aria-label={t('factories.runDialogAria', { name: runTarget.name })}
          onClick={(e) => { if (e.target === e.currentTarget) setRunTarget(null); }}
        >
          <form onSubmit={confirmRun} className="w-full max-w-md space-y-4 rounded-2xl border border-line bg-panel p-5 shadow-soft">
            <div className="flex items-center justify-between gap-2">
              <div className="text-base font-semibold">{t('factories.runDialogTitle', { name: runTarget.name })}</div>
              <button type="button" className="icon-btn" onClick={() => setRunTarget(null)} aria-label={tc('close')}>
                <XIcon className="size-4" />
              </button>
            </div>
            <label className="block space-y-1.5">
              <span className="label">{t('factories.runInputLabel')}</span>
              <textarea
                autoFocus
                className="input min-h-24 text-sm"
                placeholder={t('factories.runInputPlaceholder')}
                value={runInput}
                onChange={(e) => setRunInput(e.target.value)}
              />
            </label>
            <div className="flex justify-end gap-2">
              <button type="button" className="btn h-8 px-3.5 text-xs" onClick={() => setRunTarget(null)}>{tc('cancel')}</button>
              <button type="submit" className="btn-primary h-8 px-4 text-xs" disabled={starting}>
                {starting ? t('factories.starting') : t('factories.runNow')}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

function EditorDialog({
  draft,
  bots,
  error,
  saving,
  onChange,
  onSave,
  onCancel,
}: {
  draft: Draft;
  bots: BotOverview[];
  error: string | null;
  saving: boolean;
  onChange: (d: Draft) => void;
  onSave: (e?: React.FormEvent) => void;
  onCancel: () => void;
}) {
  const { t: tc } = useI18n();
  const t = useMessages(groupMessages);
  const setStep = (i: number, patch: Partial<Step>) => onChange({ ...draft, steps: draft.steps.map((s, j) => (j === i ? { ...s, ...patch } : s)) });
  const move = (i: number, d: -1 | 1) => {
    const steps = [...draft.steps];
    [steps[i], steps[i + d]] = [steps[i + d], steps[i]];
    onChange({ ...draft, steps });
  };
  const ready = draft.name.trim() && draft.steps.length > 0 && draft.steps.every((s) => s.botId && s.instruction.trim());

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-label={draft.id ? t('factories.editDialogAria', { name: draft.name }) : t('factories.newDialogTitle')}
      onClick={(e) => { if (e.target === e.currentTarget) onCancel(); }}
    >
      <form onSubmit={onSave} className="flex max-h-[85vh] w-full max-w-xl flex-col rounded-2xl border border-line bg-panel shadow-soft">
        <div className="flex items-center justify-between gap-2 border-b border-line px-5 py-4">
          <div className="text-base font-semibold">{draft.id ? t('factories.editDialogTitle', { name: draft.name }) : t('factories.newDialogTitle')}</div>
          <button type="button" className="icon-btn" onClick={onCancel} aria-label={tc('close')}>
            <XIcon className="size-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          <label className="block">
            <span className="label">{t('factories.nameLabel')}</span>
            <input autoFocus className="input" placeholder={t('factories.namePlaceholder')} value={draft.name} onChange={(e) => onChange({ ...draft, name: e.target.value })} />
          </label>

          <div className="space-y-2.5">
            <div className="label">{t('factories.stepsLabel')}</div>
            {draft.steps.map((s, i) => (
              <div key={i} className="rounded-xl border border-line p-3">
                <div className="mb-2 flex items-center gap-2">
                  <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-hover text-xs font-medium">{i + 1}</span>
                  <select className="input py-1 text-sm" value={s.botId} onChange={(e) => setStep(i, { botId: e.target.value })}>
                    <option value="">{t('factories.selectBot')}</option>
                    {bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                  </select>
                  <span className="ml-auto flex shrink-0 gap-0.5 text-muted">
                    <button type="button" className="icon-btn size-7" disabled={i === 0} onClick={() => move(i, -1)} aria-label={t('factories.moveUp')}>↑</button>
                    <button type="button" className="icon-btn size-7" disabled={i === draft.steps.length - 1} onClick={() => move(i, 1)} aria-label={t('factories.moveDown')}>↓</button>
                    <button type="button" className="icon-btn size-7 hover:text-err" disabled={draft.steps.length === 1} onClick={() => onChange({ ...draft, steps: draft.steps.filter((_, j) => j !== i) })} aria-label={t('factories.removeStep')}>✕</button>
                  </span>
                </div>
                <textarea
                  className="input min-h-16 text-sm"
                  placeholder={i === 0 ? t('factories.step1Placeholder') : t('factories.stepNPlaceholder')}
                  value={s.instruction}
                  onChange={(e) => setStep(i, { instruction: e.target.value })}
                />
              </div>
            ))}
            {draft.steps.length < 10 && (
              <button
                type="button"
                className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-line py-2 text-xs text-muted transition hover:bg-hover hover:text-fg"
                onClick={() => onChange({ ...draft, steps: [...draft.steps, { botId: '', instruction: '' }] })}
              >
                <PlusIcon className="size-3.5" /> {t('factories.addNextStep')}
              </button>
            )}
          </div>

          <div className="space-y-2.5 border-t border-line pt-3">
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={!!draft.cron} onChange={(e) => onChange({ ...draft, cron: e.target.checked ? '0 9 * * *' : null })} />
              <span>{t('factories.autoScheduleLabel')}</span>
            </label>
            {draft.cron && <ScheduleEditor cron={draft.cron} timezone={draft.timezone} onChange={(cron, timezone) => onChange({ ...draft, cron, timezone })} />}
          </div>

          {error && <div className="rounded-xl bg-err/10 px-3 py-2 text-xs text-err">{error}</div>}
        </div>

        <div className="flex justify-end gap-2 border-t border-line px-5 py-3.5">
          <button type="button" className="btn h-8 px-3.5 text-xs" onClick={onCancel}>{tc('cancel')}</button>
          <button type="submit" className="btn-primary h-8 px-4 text-xs" disabled={!ready || saving}>
            {saving ? tc('saving') : draft.id ? t('factories.saveChanges') : t('factories.createBtn')}
          </button>
        </div>
      </form>
    </div>
  );
}
