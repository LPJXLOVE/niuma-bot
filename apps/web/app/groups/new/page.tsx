'use client';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import { Avatar } from '@/components/avatar';
import { describeCron } from '@/components/routines';
import { PageHeader } from '@/components/shell';
import { api, engineLabel, refreshSidebar, type Bot } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { groupMessages } from '@/lib/i18n/locales/group';

interface GroupTemplate {
  id: string;
  builtin?: boolean;
  name: string;
  description: string;
  mode: 'discuss' | 'relay';
  workdir?: string;
  sop?: string;
  capabilities?: string;
  roles: { label: string; botId?: string }[];
  routine?: { name: string; cron: string; prompt: string; newTopic?: boolean } | null;
}

export default function NewGroupPage() {
  return (
    <Suspense>
      <NewGroupForm />
    </Suspense>
  );
}

function NewGroupForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { locale } = useI18n();
  const t = useMessages(groupMessages);
  const [bots, setBots] = useState<Bot[]>([]);
  const [templates, setTemplates] = useState<GroupTemplate[]>([]);
  const [activeTpl, setActiveTpl] = useState<GroupTemplate | null>(null);
  const [sel, setSel] = useState<string[]>([]);
  const [title, setTitle] = useState('');
  const [mode, setMode] = useState<'discuss' | 'relay'>(() => (searchParams.get('mode') === 'relay' ? 'relay' : 'discuss'));
  const [workdir, setWorkdir] = useState('');
  const [sop, setSop] = useState('');
  const [capabilities, setCapabilities] = useState('');
  const [withRoutine, setWithRoutine] = useState(true);
  const [creating, setCreating] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    api<Bot[]>('/api/bots').then(setBots).catch(() => {});
    api<GroupTemplate[]>('/api/group-templates')
      .then((list) => setTemplates(Array.isArray(list) ? list : []))
      .catch(() => {});
  }, []);

  const toggle = (id: string) => setSel((s) => (s.includes(id) ? s.filter((x) => x !== id) : s.length >= 6 ? s : [...s, id]));
  const names = sel.map((id) => bots.find((b) => b.id === id)?.name).filter(Boolean);

  function applyTemplate(tpl: GroupTemplate) {
    setActiveTpl(tpl);
    setTitle(tpl.name.replace(/\s*(?:模板|Template)$/i, ''));
    setMode(tpl.mode);
    setWorkdir(tpl.workdir ?? '');
    setSop(tpl.sop ?? '');
    setCapabilities(tpl.capabilities ?? '');
    setWithRoutine(!!tpl.routine);
    const botIds = new Set(bots.map((b) => b.id));
    const matched = tpl.roles.map((r) => r.botId).filter((id): id is string => !!id && botIds.has(id));
    if (matched.length >= 2) setSel(matched.slice(0, 6));
  }

  async function removeTemplate(id: string) {
    await api(`/api/group-templates/${id}`, { method: 'DELETE' }).catch(() => {});
    setTemplates((list) => list.filter((t) => t.id !== id));
    if (activeTpl?.id === id) setActiveTpl(null);
  }

  async function create() {
    if (creating) return;
    setErr(null);
    setCreating(true);
    try {
      const hasProj = mode === 'relay' || workdir.trim() || sop.trim() || capabilities.trim();
      const project = hasProj
        ? {
            ...(mode === 'relay' ? { mode: 'relay' as const } : {}),
            ...(workdir.trim() ? { workdir: workdir.trim() } : {}),
            ...(sop.trim() ? { sop: sop.trim() } : {}),
            ...(capabilities.trim() ? { capabilities: capabilities.trim() } : {}),
          }
        : undefined;
      const g = await api<{ id: string }>('/api/groups', {
        method: 'POST',
        body: { title: title.trim() || names.join(t('board.listSep')), botIds: sel, ...(project ? { project } : {}) },
      });
      if (withRoutine && activeTpl?.routine) {
        await api(`/api/groups/${g.id}/routines`, {
          method: 'POST',
          body: {
            name: activeTpl.routine.name,
            triggerType: 'cron',
            cron: activeTpl.routine.cron,
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
            prompt: activeTpl.routine.prompt,
            enabled: true,
            newTopic: activeTpl.routine.newTopic ?? true,
          },
        }).catch(() => {});
      }
      refreshSidebar();
      router.push(`/g/${g.id}`);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title={t('newGroup.pageTitle')} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-2xl space-y-5 px-4 py-8">
          <div className="text-center">
            <h1 className="text-2xl font-semibold">{t('newGroup.heading')}</h1>
            <p className="mt-1 text-sm text-muted">
              {mode === 'relay' ? t('newGroup.relaySubtitle') : t('newGroup.discussSubtitle')}
            </p>
          </div>

          {/* 产线模板 */}
          {templates.length > 0 && (
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs text-muted">
                <span className="font-medium">{t('newGroup.fromTemplate')}</span>
                {activeTpl && (
                  <button type="button" className="text-accent hover:underline" onClick={() => setActiveTpl(null)}>
                    {t('newGroup.clearTemplate')}
                  </button>
                )}
              </div>
              <div className="grid gap-2 sm:grid-cols-3">
                {templates.map((tpl) => {
                  const selected = activeTpl?.id === tpl.id;
                  return (
                    <div
                      key={tpl.id}
                      onClick={() => applyTemplate(tpl)}
                      className={`group relative cursor-pointer rounded-xl border p-3 text-left transition ${
                        selected ? 'border-accent bg-accent-soft/50' : 'border-line bg-panel hover:border-accent/40 hover:bg-hover/40'
                      }`}
                    >
                      <div className="flex items-center gap-1.5 pr-4">
                        <span className="truncate text-xs font-medium text-fg">{tpl.name}</span>
                        {tpl.mode === 'relay' && (
                          <span className="shrink-0 rounded-full bg-accent-soft px-1.5 py-0.2 text-[10px] text-accent">{t('chat.relayBadge')}</span>
                        )}
                      </div>
                      <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-muted">{tpl.description}</p>
                      {!tpl.builtin && (
                        <button
                          type="button"
                          title={t('newGroup.deleteCustomTemplate')}
                          aria-label={t('newGroup.deleteTemplateAria', { name: tpl.name })}
                          onClick={(e) => { e.stopPropagation(); void removeTemplate(tpl.id); }}
                          className="absolute top-2 right-2 rounded px-1 text-xs text-muted opacity-0 transition hover:text-err group-hover:opacity-100"
                        >
                          ×
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* 协作模式 */}
          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={() => setMode('discuss')}
              className={`rounded-xl border px-3.5 py-2.5 text-left transition ${mode === 'discuss' ? 'border-accent bg-accent-soft/50' : 'border-line bg-panel hover:bg-hover'}`}
            >
              <div className="text-sm font-medium text-fg">{t('board.modeDiscuss')}</div>
              <div className="mt-0.5 text-xs text-muted">{t('newGroup.discussModeDesc')}</div>
            </button>
            <button
              type="button"
              onClick={() => setMode('relay')}
              className={`rounded-xl border px-3.5 py-2.5 text-left transition ${mode === 'relay' ? 'border-accent bg-accent-soft/50' : 'border-line bg-panel hover:bg-hover'}`}
            >
              <div className="text-sm font-medium text-fg">{t('newGroup.relayModeTitle')}</div>
              <div className="mt-0.5 text-xs text-muted">{t('newGroup.relayModeDesc')}</div>
            </button>
          </div>

          <label className="block">
            <span className="label">{t('newGroup.nameLabel')}</span>
            <input
              className="input"
              placeholder={names.join(' → ') || (mode === 'relay' ? t('newGroup.namePlaceholderRelay') : t('newGroup.namePlaceholderDiscuss'))}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs text-muted">
              <span>{t('newGroup.selectMembers')}</span>
              {activeTpl?.roles?.length ? (
                <span>{t('newGroup.suggestedRoles', { roles: activeTpl.roles.map((r) => r.label).join(' → ') })}</span>
              ) : null}
            </div>
            <div className="card divide-y divide-line">
              {bots.map((b) => {
                const i = sel.indexOf(b.id);
                return (
                  <label key={b.id} className="flex cursor-pointer items-center gap-3 px-4 py-3 hover:bg-hover">
                    <input type="checkbox" checked={i >= 0} onChange={() => toggle(b.id)} />
                    <Avatar id={b.id} emoji={b.avatar} size={36} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{b.name}</span>
                      <span className="block truncate text-xs text-muted">{engineLabel(b.engine, locale)}{b.role ? ` · ${b.role}` : ''}</span>
                    </span>
                    {i >= 0 && mode === 'relay' && (
                      <span className="rounded-full bg-accent-soft px-2 py-0.5 text-xs text-accent">{t('chat.relayLeg', { n: i + 1 })}</span>
                    )}
                    {i === 0 && mode === 'discuss' && (
                      <span className="rounded-full bg-accent-soft px-2 py-0.5 text-xs text-accent">{t('chat.coordinator')}</span>
                    )}
                    {i > 0 && mode === 'discuss' && <span className="text-xs text-muted">#{i + 1}</span>}
                  </label>
                );
              })}
            </div>
          </div>

          {(mode === 'relay' || sop || workdir) && (
            <div className="space-y-3 rounded-2xl border border-line bg-panel/60 p-4">
              <label className="block">
                <span className="label">{t('newGroup.workdirLabel')}</span>
                <input
                  className="input font-mono text-xs"
                  placeholder="/workspace/projects/..."
                  value={workdir}
                  onChange={(e) => setWorkdir(e.target.value)}
                />
              </label>
              <label className="block">
                <span className="label">{t('newGroup.sopLabel')}</span>
                <textarea
                  className="input min-h-24 text-sm"
                  placeholder={t('newGroup.sopPlaceholder')}
                  value={sop}
                  onChange={(e) => setSop(e.target.value)}
                />
              </label>
              {activeTpl?.routine && (
                <label className="flex cursor-pointer items-center gap-2 text-xs text-fg">
                  <input type="checkbox" checked={withRoutine} onChange={(e) => setWithRoutine(e.target.checked)} />
                  <span>
                    {activeTpl.routine.newTopic
                      ? t('newGroup.withRoutineNewTopic', { name: activeTpl.routine.name, schedule: describeCron(activeTpl.routine.cron) })
                      : t('newGroup.withRoutine', { name: activeTpl.routine.name, schedule: describeCron(activeTpl.routine.cron) })}
                  </span>
                </label>
              )}
            </div>
          )}

          {err && <div className="text-err">{err}</div>}
          <button className="btn-primary w-full py-2.5" disabled={sel.length < 2 || creating} onClick={create}>
            {creating
              ? t('chat.creating')
              : sel.length < 2
                ? t('newGroup.minTwoBots')
                : mode === 'relay'
                  ? t('newGroup.createRelayBtn', { count: sel.length })
                  : t('newGroup.createDiscussBtn', { count: sel.length })}
          </button>
        </div>
      </div>
    </div>
  );
}
