'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { Avatar } from '@/components/avatar';
import { PageHeader } from '@/components/shell';
import { API_URL, api, refreshSidebar, type Bot, type Engine, type Provider } from '@/lib/api';
import { useMessages } from '@/lib/i18n';
import { groupMessages } from '@/lib/i18n/locales/group';
import { isGrokRosterFile, readGrokRoster } from './grok-roster';

type Template = { id: string; name: string; avatar: string; summary: string; role: string; engine: Engine; skills: number; routines: number };
type ImportResult = { bot: Bot; notes: string[] };
type GrokChoice = { id: string; name: string; request: { template: unknown } | { grokBotId: string } };

export default function NewBotPage() {
  const router = useRouter();
  const t = useMessages(groupMessages);
  const [bots, setBots] = useState<Bot[]>([]);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [busy, setBusy] = useState(false);
  const [grokBots, setGrokBots] = useState<GrokChoice[]>([]);
  const [grokSelection, setGrokSelection] = useState('');
  const [canReadLocal, setCanReadLocal] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const rosterRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const localHosts = ['localhost', '127.0.0.1', '[::1]'];
    setCanReadLocal(localHosts.includes(window.location.hostname) &&
      localHosts.includes(new URL(API_URL || window.location.origin).hostname));
    api<Bot[]>('/api/bots').then(setBots).catch((e) => setError(e.message));
    api<Provider[]>('/api/providers').then(setProviders).catch(() => {});
    api<Template[]>('/api/templates').then(setTemplates).catch(() => {});
  }, []);

  const done = (r: ImportResult) => {
    refreshSidebar();
    if (r.notes.length) {
      try { sessionStorage.setItem(`bot-import-notes:${r.bot.id}`, JSON.stringify(r.notes)); } catch {}
    }
    router.push(`/b/${r.bot.id}?settings=基本设置`);
  };
  async function run(body: unknown) {
    setBusy(true);
    setError(null);
    try {
      done(await api<ImportResult>('/api/bots/import', { method: 'POST', body }));
    } catch (e: any) {
      setError(e.message);
    }
    setBusy(false);
  }
  async function blank() {
    const p = providers.find((x) => x.models.length) ?? providers[0];
    try {
      const bot = await api<Bot>('/api/bots', { method: 'POST', body: { name: t('newBot.defaultBotName'), role: '', approvalMode: 'smart', providerId: p?.id ?? null, modelId: p?.models[0] ?? null } });
      done({ bot, notes: [] });
    } catch (e: any) {
      setError(e.message);
    }
  }
  async function importFile(file: File) {
    let template: unknown;
    try {
      template = JSON.parse((await file.text()).replace(/^\uFEFF/, ''));
    } catch {
      return setError(t('newBot.invalidJson'));
    }
    const roster = readGrokRoster(template);
    if (roster !== null) return showFileRoster(roster);
    await run({ template });
  }

  function showRoster(roster: typeof grokBots) {
    setGrokBots(roster);
    setGrokSelection(roster.length === 1 ? roster[0].id : '');
    setError(roster.length ? null : t('newBot.noLocalGrokBots'));
  }

  function showFileRoster(roster: NonNullable<ReturnType<typeof readGrokRoster>>) {
    showRoster(roster.map(({ name, template }, index) => ({ id: String(index), name, request: { template } })));
  }

  async function loadLocalRoster() {
    setBusy(true);
    setError(null);
    setGrokBots([]);
    try {
      const list = await api<{ id: string; name: string }[]>('/api/bots/import/grok-local', { method: 'POST', body: {} });
      showRoster(list.map(({ id, name }) => ({ id, name, request: { grokBotId: id } })));
    } catch (e) {
      setError(e instanceof Error ? e.message : t('newBot.readRosterFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function importRoster(files: FileList) {
    setError(null);
    setGrokBots([]);
    const candidates = Array.from(files).filter((file) => isGrokRosterFile(file.name));
    if (!candidates.length) return setError(t('newBot.rosterNotFound'));
    setBusy(true);
    const results = await Promise.allSettled(candidates.map(async (file) => readGrokRoster(JSON.parse(await file.text()))));
    const rosters = results.flatMap((result) => result.status === 'fulfilled' && result.value !== null ? [result.value] : []);
    setBusy(false);
    if (!rosters.length) return setError(t('newBot.rosterUnreadable'));
    showFileRoster(rosters.flat());
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title={t('newBot.pageTitle')} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-2xl space-y-6 px-4 py-8">
          <div className="text-center">
            <h1 className="text-2xl font-semibold">{t('newBot.heading')}</h1>
            <p className="mt-1 text-muted">{t('newBot.subtitle')}</p>
          </div>
          {error && <div className="text-center text-err">{error}</div>}
          {providers.length === 0 && (
            <div className="rounded-2xl bg-hover px-4 py-3 text-center text-sm text-muted">
              {t('newBot.noProviderHint')}<Link href="/models" className="font-medium text-accent">{t('newBot.connectModelApi')}</Link>
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            {templates.map((tpl) => (
              <button key={tpl.id} disabled={busy} onClick={() => run({ templateId: tpl.id })} className="flex gap-3 rounded-2xl border border-line p-4 text-left transition hover:bg-hover">
                <Avatar id={tpl.name} emoji={tpl.avatar} size={44} />
                <span className="min-w-0">
                  <span className="flex flex-wrap items-center gap-1.5 font-medium">
                    {tpl.name}
                    {tpl.engine !== 'model' && <span className="rounded-full bg-accent-soft px-1.5 py-0.5 text-[10px] text-accent">{t('newBot.localAgent')}</span>}
                  </span>
                  <span className="line-clamp-2 text-sm text-muted">{tpl.summary || tpl.role}</span>
                  {(tpl.skills > 0 || tpl.routines > 0) && (
                    <span className="mt-1 block text-xs text-muted">{[tpl.skills && t('newBot.skillsCount', { count: tpl.skills }), tpl.routines && t('newBot.routinesCount', { count: tpl.routines })].filter(Boolean).join(' · ')}</span>
                  )}
                </span>
              </button>
            ))}
            <button onClick={blank} disabled={busy} className="flex items-center justify-center gap-2 rounded-2xl border border-dashed border-line p-4 text-muted transition hover:bg-hover">
              {t('newBot.blankBot')}
            </button>
            <button onClick={() => fileRef.current?.click()} disabled={busy} className="flex items-center justify-center gap-2 rounded-2xl border border-dashed border-line p-4 text-muted transition hover:bg-hover" title={t('newBot.importTemplateTitle')}>
              {t('newBot.importTemplateFile')}
            </button>
            <input ref={fileRef} type="file" accept=".json,.blob,application/json" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) importFile(f); }} />
          </div>
          <section className="space-y-3 rounded-2xl border border-line p-4">
            <h2 className="font-medium">{t('newBot.migrateGrokTitle')}</h2>
            <p className="text-sm text-muted">{t('newBot.migrateGrokDesc')}</p>
            <div className="flex flex-wrap gap-2">
              {canReadLocal && <button type="button" className="btn-primary" disabled={busy} onClick={loadLocalRoster}>{t('newBot.readLocalGrok')}</button>}
              <button type="button" className="btn" disabled={busy} onClick={() => rosterRef.current?.click()}>{t('newBot.selectCacheFolder')}</button>
            </div>
            <input ref={rosterRef} type="file" {...{ webkitdirectory: '' }} className="hidden" onChange={(e) => {
              if (e.target.files?.length) void importRoster(e.target.files);
              e.target.value = '';
            }} />
            {grokBots.length > 0 && (
              <form className="flex flex-wrap gap-2" onSubmit={(e) => {
                e.preventDefault();
                const selected = grokBots.find((bot) => bot.id === grokSelection);
                if (selected && !busy) void run(selected.request);
              }}>
                <select aria-label={t('newBot.grokSelectAria')} className="input min-w-0 flex-1" value={grokSelection} onChange={(e) => setGrokSelection(e.target.value)}>
                  <option value="">{t('newBot.grokSelectPlaceholder')}</option>
                  {grokBots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
                </select>
                <button className="btn-primary" disabled={busy || !grokSelection}>{t('newBot.migrateBtn')}</button>
              </form>
            )}
          </section>
          <div className="space-y-2">
            <form className="flex gap-2" onSubmit={(e) => {
              e.preventDefault();
              const link = String(new FormData(e.currentTarget).get('link') ?? '').trim();
              if (link && !busy) void run({ link });
            }}>
              <input name="link" className="input min-w-0" aria-label={t('newBot.shareLinkAria')} placeholder={t('newBot.shareLinkPlaceholder')} disabled={busy} />
              <button className="btn shrink-0" disabled={busy}>{t('newBot.importBtn')}</button>
            </form>
            <p className="text-xs text-muted">{t('newBot.shareLinkNote')}</p>
          </div>
          {bots.length > 0 && <p className="text-center text-sm text-muted">{t('newBot.existingBotsCount', { count: bots.length })}</p>}
        </div>
      </div>
    </div>
  );
}
