'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { api, engineLabel, type Bot, type WebSearchStatus } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { botSettingsMessages } from '@/lib/i18n/locales/bot-settings';
import { Switch } from './settings-ui';

export function WebSearchSetting({ bot, patch }: { bot: Bot; patch: (b: Partial<Bot>) => Promise<boolean> }) {
  const { locale, t } = useI18n();
  const m = useMessages(botSettingsMessages);
  const [status, setStatus] = useState<WebSearchStatus | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<WebSearchStatus>('/api/settings/web-search').then(setStatus).catch((e) => setError(e.message)); }, []);
  const on = bot.agentConfig.webSearchEnabled !== false;
  async function toggle(value: boolean) {
    setBusy(true); setError('');
    try {
      // Respect existing tool allowlists, adding the two read-only tools only on explicit enable.
      const enabledTools = bot.enabledTools ? value ? [...new Set([...bot.enabledTools, 'web_search', 'web_fetch'])] : bot.enabledTools.filter((t) => t !== 'web_search' && t !== 'web_fetch') : null;
      if (!await patch({ agentConfig: { ...bot.agentConfig, webSearchEnabled: value }, enabledTools })) setError(m('webSearch.saveFailed'));
    } catch (e: any) { setError(e.message); }
    finally { setBusy(false); }
  }
  const allowed = !bot.enabledTools || ['web_search', 'web_fetch'].every((t) => bot.enabledTools!.includes(t));
  return <section className="card p-4 sm:p-5">
    <div className="flex items-center justify-between gap-3"><h2 className="font-semibold">{m('webSearch.title')}</h2>{bot.engine === 'model' && <fieldset disabled={busy || !status} className="disabled:opacity-50"><Switch label={m('webSearch.switchLabel')} checked={on && allowed} onChange={toggle} /></fieldset>}</div>
    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs">
      <span className="text-muted">{bot.engine !== 'model' ? m('webSearch.builtin', { engine: engineLabel(bot.engine, locale) }) : status?.configured && status.enabled ? m('webSearch.tavilyShared') : status ? m('webSearch.notEnabled') : t('loading')}</span>
      {bot.engine === 'model' && <Link href="/models?tab=search" className="text-accent hover:underline">{m('webSearch.configureLink')}</Link>}
    </div>
    {error && <p role="alert" className="mt-2 text-xs text-err">{error}</p>}
  </section>;
}
