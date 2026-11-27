'use client';
import { useCallback, useEffect, useState } from 'react';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import { Switch } from '@/components/settings-ui';
import { CopyButton } from '@/components/tool-card';
import { api, type Bot } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { pagesMessages } from '@/lib/i18n/locales/pages';

interface TgState {
  configured: boolean; botUsername: string | null; defaultBotId: string | null; notify: boolean; lastError: string | null;
  links: { id: string; chatId: string; username: string | null; email: string; notify: boolean; mine: boolean }[];
}

/** 团队设置 · Telegram：管理员配置机器人；成员绑定个人 Telegram 账号 */
export function TelegramSettings({ isAdmin, embedded }: { isAdmin: boolean; embedded?: boolean }) {
  const { t: tc } = useI18n();
  const t = useMessages(pagesMessages);
  const confirmDelete = useDeleteConfirmation();
  const [st, setSt] = useState<TgState | null>(null);
  const [bots, setBots] = useState<Bot[]>([]);
  const [token, setToken] = useState('');
  const [editing, setEditing] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState<{ url: string; command: string } | null>(null);

  const load = useCallback(async () => {
    const s = await api<TgState>('/api/telegram');
    setSt(s);
    if (s.links.some((l) => l.mine)) setLink(null);
  }, []);

  useEffect(() => {
    void load();
    api<Bot[]>('/api/bots').then(setBots).catch(() => {});
  }, [load]);

  // 生成绑定码后自动轮询，绑定成功自动更新
  useEffect(() => {
    if (!link) return;
    const t = setInterval(load, 3000);
    const stop = setTimeout(() => clearInterval(t), 10 * 60_000);
    return () => { clearInterval(t); clearTimeout(stop); };
  }, [link, load]);

  async function save(patch: Record<string, unknown>, feedback?: string) {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ botUsername: string }>('/api/telegram', { method: 'PUT', body: patch });
      if (feedback !== '') setMsg({ ok: true, text: feedback ?? t('telegram.connected', { name: r.botUsername }) });
      setToken('');
      setEditing(false);
      await load();
    } catch (e: any) {
      setMsg({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  }

  async function disconnect() {
    if (!await confirmDelete({ title: t('telegram.disconnectTitle'), description: t('telegram.disconnectDesc'), confirmLabel: t('channel.disconnect') })) return;
    setMsg(null);
    try {
      await api('/api/telegram', { method: 'DELETE' });
      setEditing(false);
      setLink(null);
      await load();
    } catch (e: any) {
      setMsg({ ok: false, text: e.message });
    }
  }

  if (!st) return null;
  const mine = st.links.find((l) => l.mine);
  const showForm = isAdmin && (!st.configured || editing);

  return (
    <div className={embedded ? 'space-y-3' : 'card space-y-3 p-4'}>
      {!embedded && <div className="font-medium">Telegram</div>}

      {isAdmin && (
        <div className="space-y-3 rounded-xl bg-hover/60 p-3.5">
          {st.configured && !editing && (
            <>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <a className="text-sm font-medium text-accent hover:underline" href={`https://t.me/${st.botUsername}`} target="_blank" rel="noreferrer">
                  @{st.botUsername}
                </a>
                <span className="text-ok">{t('channel.connected')}</span>
                <div className="ml-auto flex items-center gap-2.5">
                  <button type="button" className="text-muted hover:text-fg" onClick={() => setEditing(true)}>{t('telegram.replace')}</button>
                  <button type="button" className="text-muted hover:text-err" onClick={() => void disconnect()}>{t('channel.disconnect')}</button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-line pt-2.5 text-xs">
                <label className="flex items-center gap-2 text-muted">
                  <span>{t('channel.defaultBot')}</span>
                  <select className="input h-7 w-auto py-0 text-xs text-fg" value={st.defaultBotId ?? ''} onChange={(e) => void save({ defaultBotId: e.target.value || null }, '')}>
                    <option value="">{t('channel.primaryBot')}</option>
                    {bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                  </select>
                </label>
                <div className="flex items-center gap-2 text-muted">
                  <span>{t('channel.pushNotify')}</span>
                  <Switch checked={st.notify} label={t('telegram.pushAria')} onChange={(notify) => void save({ notify }, '')} />
                </div>
              </div>
            </>
          )}

          {showForm && (
            <div className="space-y-2.5">
              <p className="text-xs text-muted">
                {t('telegram.tokenHintBefore')}<b>@BotFather</b>{t('telegram.tokenHintMid')}<code className="rounded bg-code px-1">/newbot</code>{t('telegram.tokenHintAfter')}
              </p>
              <div className="flex gap-2">
                <input className="input font-mono text-xs" type="password" autoComplete="off" placeholder="123456789:AA…" value={token} onChange={(e) => setToken(e.target.value)} />
                <button type="button" className="btn-primary h-9 shrink-0 px-3 text-xs" disabled={busy || !token.trim()} onClick={() => void save({ token: token.trim() })}>
                  {busy ? t('channel.verifying') : st.configured ? tc('save') : t('telegram.connectBtn')}
                </button>
                {editing && <button type="button" className="btn h-9 shrink-0 px-3 text-xs" onClick={() => { setEditing(false); setToken(''); }}>{tc('cancel')}</button>}
              </div>
            </div>
          )}

          {st.lastError && <div className="text-xs text-err">{t('channel.connError', { error: st.lastError })}</div>}
        </div>
      )}

      {st.configured ? (
        <div className="space-y-2">
          {mine ? (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
              <span className="font-medium text-fg">{mine.username ? t('telegram.boundMineUser', { user: mine.username }) : t('telegram.boundMine')}</span>
              <div className="flex items-center gap-1.5 text-muted">
                <span>{t('channel.receiveNotify')}</span>
                <Switch checked={mine.notify} label={t('telegram.notifyAria')} onChange={async (notify) => { await api(`/api/telegram/links/${mine.id}`, { method: 'PATCH', body: { notify } }); void load(); }} />
              </div>
              <button type="button" className="ml-auto text-muted hover:text-err" onClick={async () => { await api(`/api/telegram/links/${mine.id}`, { method: 'DELETE' }); void load(); }}>{t('channel.unbind')}</button>
            </div>
          ) : (
            <div className="space-y-2">
              <button
                type="button"
                className="btn h-8 px-3 text-xs"
                onClick={async () => {
                  try { setLink(await api('/api/telegram/link-code', { method: 'POST' })); } catch (e: any) { setMsg({ ok: false, text: e.message }); }
                }}
              >
                {t('telegram.bindBtn')}
              </button>
              {link && (
                <div className="space-y-1.5 rounded-xl border border-dashed border-line p-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <a className="font-medium text-accent hover:underline" href={link.url} target="_blank" rel="noreferrer">{t('telegram.openStart')}</a>
                    <span className="text-muted">{t('channel.codeValid')}</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="text-muted">{t('telegram.orSendCode')}</span>
                    <code className="rounded bg-code px-1.5 py-0.5 font-mono select-all">{link.command}</code>
                    <CopyButton text={link.command} />
                  </div>
                </div>
              )}
            </div>
          )}
          {isAdmin && st.links.length > 0 && (
            <div className="text-[11px] text-muted">
              {t('channel.linkedMembers', { n: st.links.length, list: st.links.map((l) => `${l.email}${l.username ? ` (@${l.username})` : ''}`).join(tc('activity.listSep')) })}
            </div>
          )}
        </div>
      ) : (
        !isAdmin && <p className="text-xs text-muted">{t('telegram.askAdmin')}</p>
      )}

      {msg && <div className={`rounded-lg px-3 py-2 text-xs ${msg.ok ? 'bg-accent-soft text-accent' : 'bg-err/10 text-err'}`}>{msg.text}</div>}
    </div>
  );
}
