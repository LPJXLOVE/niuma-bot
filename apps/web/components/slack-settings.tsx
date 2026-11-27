'use client';
import { useCallback, useEffect, useState } from 'react';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import { Switch } from '@/components/settings-ui';
import { CopyButton } from '@/components/tool-card';
import { api, type Bot } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { pagesMessages } from '@/lib/i18n/locales/pages';

interface SlackState {
  configured: boolean; teamName?: string; defaultBotId?: string | null; notify?: boolean; connected?: boolean; lastError?: string | null;
  links?: { slackUser: string; email: string; mine: boolean }[];
}

/** 创建 Slack 应用时粘贴的配置：权限、事件、Socket Mode 一次配好 */
const MANIFEST = JSON.stringify(
  {
    display_information: { name: 'Niuma Bot' },
    features: { bot_user: { display_name: 'Niuma Bot', always_online: true }, app_home: { messages_tab_enabled: true, messages_tab_read_only_enabled: false } },
    oauth_config: { scopes: { bot: ['app_mentions:read', 'chat:write', 'im:history', 'im:read', 'im:write', 'reactions:write'] } },
    settings: { event_subscriptions: { bot_events: ['app_mention', 'message.im'] }, interactivity: { is_enabled: true }, socket_mode_enabled: true },
  },
  null,
  2,
);

/** 团队设置 · Slack：管理员连接应用；成员绑定个人 Slack 账号 */
export function SlackSettings({ isAdmin, embedded }: { isAdmin: boolean; embedded?: boolean }) {
  const { t: tc } = useI18n();
  const t = useMessages(pagesMessages);
  const confirmDelete = useDeleteConfirmation();
  const [st, setSt] = useState<SlackState | null>(null);
  const [bots, setBots] = useState<Bot[]>([]);
  const [f, setF] = useState({ botToken: '', appToken: '' });
  const [editing, setEditing] = useState(false);
  const [guide, setGuide] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [code, setCode] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const s = await api<SlackState>('/api/slack');
      setSt(s);
      if (s.links?.some((l) => l.mine)) setCode(null);
    } catch {
      setSt({ configured: false });
    }
  }, []);

  useEffect(() => {
    void load();
    api<Bot[]>('/api/bots').then(setBots).catch(() => {});
  }, [load]);

  // 刚保存时等待 Socket Mode 建立连接
  useEffect(() => {
    if (!st?.configured || st.connected) return;
    const t = setTimeout(load, 3000);
    return () => clearTimeout(t);
  }, [st, load]);

  // 生成绑定码后自动轮询，绑定成功自动更新
  useEffect(() => {
    if (!code) return;
    const t = setInterval(load, 3000);
    const stop = setTimeout(() => clearInterval(t), 10 * 60_000);
    return () => { clearInterval(t); clearTimeout(stop); };
  }, [code, load]);

  async function save() {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ teamName: string }>('/api/slack', { method: 'PUT', body: { botToken: f.botToken || undefined, appToken: f.appToken || undefined } });
      setMsg({ ok: true, text: t('slack.connected', { name: r.teamName }) });
      setEditing(false);
      setF({ botToken: '', appToken: '' });
      await load();
    } catch (e: any) {
      setMsg({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  }

  const patch = (body: object) => api('/api/slack', { method: 'PUT', body }).then(load).catch((e) => setMsg({ ok: false, text: e.message }));

  async function disconnect() {
    if (!await confirmDelete({ title: t('slack.disconnectTitle'), description: t('slack.disconnectDesc'), confirmLabel: t('channel.disconnect') })) return;
    setMsg(null);
    try {
      await api('/api/slack', { method: 'DELETE' });
      setEditing(false);
      setCode(null);
      await load();
    } catch (e: any) {
      setMsg({ ok: false, text: e.message });
    }
  }

  if (!st) return null;
  const mine = st.links?.find((l) => l.mine);
  const showForm = isAdmin && (!st.configured || editing);

  return (
    <div className={embedded ? 'space-y-3' : 'card space-y-3 p-4'}>
      {!embedded && <div className="font-medium">Slack</div>}

      {isAdmin && (
        <div className="space-y-3 rounded-xl bg-hover/60 p-3.5">
          {st.configured && !editing && (
            <>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="text-sm font-medium text-fg">{st.teamName}</span>
                {st.connected
                  ? <span className="text-ok">{t('channel.connected')}</span>
                  : <span className="text-muted">{t('channel.connecting')}</span>}
                <div className="ml-auto flex items-center gap-2.5">
                  <button type="button" className="text-muted hover:text-fg" onClick={() => setEditing(true)}>{t('channel.modify')}</button>
                  <button type="button" className="text-muted hover:text-err" onClick={() => void disconnect()}>{t('channel.disconnect')}</button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-line pt-2.5 text-xs">
                <label className="flex items-center gap-2 text-muted">
                  <span>{t('channel.defaultBot')}</span>
                  <select className="input h-7 w-auto py-0 text-xs text-fg" value={st.defaultBotId ?? ''} onChange={(e) => void patch({ defaultBotId: e.target.value || null })}>
                    <option value="">{t('channel.primaryBot')}</option>
                    {bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                  </select>
                </label>
                <div className="flex items-center gap-2 text-muted">
                  <span>{t('channel.pushNotify')}</span>
                  <Switch checked={!!st.notify} label={t('slack.pushAria')} onChange={(notify) => void patch({ notify })} />
                </div>
              </div>
            </>
          )}

          {showForm && (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-muted">{t('slack.socketHint')}</span>
                <button type="button" className="shrink-0 text-xs text-accent hover:underline" onClick={() => setGuide(!guide)}>
                  {guide ? t('channel.hideGuide') : t('channel.showGuide')}
                </button>
              </div>
              {guide && (
                <ol className="list-decimal space-y-1.5 rounded-xl bg-panel p-3 pl-7 text-xs text-muted">
                  <li>{t('slack.guide1Before')}<a className="text-accent underline" href="https://api.slack.com/apps?new_app=1" target="_blank" rel="noreferrer">api.slack.com/apps</a>{t('slack.guide1After')}
                    <div className="relative mt-1.5">
                      <pre className="max-h-40 overflow-auto rounded-lg bg-code p-2.5 text-[11px]">{MANIFEST}</pre>
                      <div className="absolute top-1 right-1"><CopyButton text={MANIFEST} /></div>
                    </div>
                  </li>
                  <li>{t('slack.guide2Before')}<code className="rounded bg-code px-1">connections:write</code>{t('slack.guide2Mid')}<code className="rounded bg-code px-1">xapp-</code>{t('slack.guide2After')}</li>
                  <li>{t('slack.guide3Before')}<code className="rounded bg-code px-1">xoxb-</code>{t('slack.guide3After')}</li>
                </ol>
              )}
              <div className="grid gap-2 sm:grid-cols-2">
                <input className="input font-mono text-xs" type="password" autoComplete="off" placeholder={st.configured ? t('slack.botTokenKeep') : t('slack.botToken')} value={f.botToken} onChange={(e) => setF({ ...f, botToken: e.target.value.trim() })} />
                <input className="input font-mono text-xs" type="password" autoComplete="off" placeholder={st.configured ? t('slack.appTokenKeep') : t('slack.appToken')} value={f.appToken} onChange={(e) => setF({ ...f, appToken: e.target.value.trim() })} />
              </div>
              <div className="flex gap-2">
                <button type="button" className="btn-primary h-8 px-3 text-xs" disabled={busy || (!st.configured && (!f.botToken || !f.appToken))} onClick={() => void save()}>
                  {busy ? t('channel.verifying') : t('channel.saveConnect')}
                </button>
                {editing && <button type="button" className="btn h-8 px-3 text-xs" onClick={() => setEditing(false)}>{tc('cancel')}</button>}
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
              <span className="font-medium text-fg">{t('slack.boundMine')}</span>
              <button
                type="button"
                className="ml-auto text-muted hover:text-err"
                onClick={async () => {
                  await api(`/api/slack/links/${encodeURIComponent(mine.slackUser)}`, { method: 'DELETE' });
                  void load();
                }}
              >
                {t('channel.unbind')}
              </button>
            </div>
          ) : (
            <div className="space-y-2">
              <button
                type="button"
                className="btn h-8 px-3 text-xs"
                onClick={async () => {
                  try { setCode((await api<{ code: string }>('/api/slack/link-code', { method: 'POST' })).code); } catch (e: any) { setMsg({ ok: false, text: e.message }); }
                }}
              >
                {t('slack.bindBtn')}
              </button>
              {code && (
                <div className="space-y-1.5 rounded-xl border border-dashed border-line p-3 text-xs">
                  <div className="flex items-center justify-between gap-2 text-muted">
                    <span>{t('slack.dmInstruction')}</span>
                    <span>{t('channel.codeValid')}</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <code className="rounded bg-code px-1.5 py-0.5 font-mono select-all">link {code}</code>
                    <CopyButton text={`link ${code}`} />
                  </div>
                </div>
              )}
            </div>
          )}
          {isAdmin && !!st.links?.length && (
            <div className="text-[11px] text-muted">{t('channel.linkedMembers', { n: st.links.length, list: st.links.map((l) => l.email).join(tc('activity.listSep')) })}</div>
          )}
        </div>
      ) : (
        !isAdmin && <p className="text-xs text-muted">{t('slack.askAdmin')}</p>
      )}

      {msg && <div className={`rounded-lg px-3 py-2 text-xs ${msg.ok ? 'bg-accent-soft text-accent' : 'bg-err/10 text-err'}`}>{msg.text}</div>}
    </div>
  );
}
