'use client';
import { useCallback, useEffect, useState } from 'react';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import { Switch } from '@/components/settings-ui';
import { CopyButton } from '@/components/tool-card';
import { API_URL, api, type Bot } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { pagesMessages } from '@/lib/i18n/locales/pages';

interface FsState {
  configured: boolean; appId: string | null; domain: 'feishu' | 'lark'; mode: 'ws' | 'webhook'; botName: string | null;
  defaultBotId: string | null; notify: boolean; hasEncryptKey: boolean; eventPath: string; chatLink: string | null; lastError: string | null;
  connection: { connected: boolean; at: string; error: string | null } | null;
  links: { id: string; email: string; notify: boolean; mine: boolean }[];
}

const PERMISSIONS: [string, keyof typeof pagesMessages & string][] = [
  ['im:message', 'feishu.perm.imMessage'],
  ['im:message:send_as_bot', 'feishu.perm.sendAsBot'],
  ['im:message.p2p_msg:readonly', 'feishu.perm.p2pRead'],
  ['im:message.group_at_msg:readonly', 'feishu.perm.groupAtRead'],
  ['im:resource', 'feishu.perm.resource'],
  ['im:message.reactions:write_only', 'feishu.perm.reactions'],
];

/** 团队设置 · 飞书：管理员配置应用；成员绑定个人飞书账号 */
export function FeishuSettings({ isAdmin, embedded }: { isAdmin: boolean; embedded?: boolean }) {
  const { t: tc } = useI18n();
  const t = useMessages(pagesMessages);
  const confirmDelete = useDeleteConfirmation();
  const [st, setSt] = useState<FsState | null>(null);
  const [bots, setBots] = useState<Bot[]>([]);
  const [f, setF] = useState({ appId: '', appSecret: '', domain: 'feishu' as 'feishu' | 'lark', mode: 'ws' as 'ws' | 'webhook', verificationToken: '', encryptKey: '' });
  const [editing, setEditing] = useState(false);
  const [guide, setGuide] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState<{ message: string; chatLink: string } | null>(null);

  const load = useCallback(async () => {
    const s = await api<FsState>('/api/feishu');
    setSt(s);
    setF((x) => ({ ...x, appId: s.appId ?? '', domain: s.domain, mode: s.mode }));
    if (s.links.some((l) => l.mine)) setCode(null);
  }, []);

  useEffect(() => {
    void load();
    api<Bot[]>('/api/bots').then(setBots).catch(() => {});
  }, [load]);

  // 长连接建连期间自动刷新状态
  useEffect(() => {
    if (!st?.configured || st.mode !== 'ws' || st.connection?.connected) return;
    const t = setInterval(load, 5000);
    const stop = setTimeout(() => clearInterval(t), 60_000);
    return () => { clearInterval(t); clearTimeout(stop); };
  }, [st?.configured, st?.mode, st?.connection?.connected, load]);

  // 生成绑定码后自动轮询，绑定成功自动更新
  useEffect(() => {
    if (!code) return;
    const t = setInterval(load, 3000);
    const stop = setTimeout(() => clearInterval(t), 10 * 60_000);
    return () => { clearInterval(t); clearTimeout(stop); };
  }, [code, load]);

  async function save(patch: Record<string, unknown>, feedback?: string) {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ botName: string }>('/api/feishu', { method: 'PUT', body: patch });
      if (feedback !== '') setMsg({ ok: true, text: feedback ?? t('feishu.connected', { name: r.botName }) });
      setF((x) => ({ ...x, appSecret: '', verificationToken: '', encryptKey: '' }));
      setEditing(false);
      await load();
    } catch (e: any) {
      setMsg({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  }

  async function disconnect() {
    if (!await confirmDelete({ title: t('feishu.disconnectTitle'), description: t('feishu.disconnectDesc'), confirmLabel: t('channel.disconnect') })) return;
    setMsg(null);
    try {
      await api('/api/feishu', { method: 'DELETE' });
      setEditing(false);
      setCode(null);
      await load();
    } catch (e: any) {
      setMsg({ ok: false, text: e.message });
    }
  }

  if (!st) return null;
  const mine = st.links.find((l) => l.mine);
  const eventUrl = `${API_URL || (typeof window !== 'undefined' ? window.location.origin : '')}${st.eventPath}`;
  const showForm = isAdmin && (!st.configured || editing);

  return (
    <div className={embedded ? 'space-y-3' : 'card space-y-3 p-4'}>
      {!embedded && <div className="font-medium">{t('feishu.name')}</div>}

      {isAdmin && (
        <div className="space-y-3 rounded-xl bg-hover/60 p-3.5">
          {st.configured && !editing && (
            <>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="text-sm font-medium text-fg">{st.botName}</span>
                <span className="font-mono text-muted">{st.appId}</span>
                <span className="rounded-full bg-panel px-2 py-0.5 text-[11px] text-muted">
                  {st.mode === 'ws' ? t('feishu.mode.ws') : t('feishu.mode.webhook')}{st.domain === 'lark' ? ' · Lark' : ''}
                </span>
                {st.mode === 'ws' && (
                  st.connection?.connected
                    ? <span className="text-ok">{t('channel.connected')}</span>
                    : st.connection?.error
                      ? <span className="text-err">{t('channel.connError', { error: st.connection.error })}</span>
                      : <span className="text-muted">{t('channel.connecting')}</span>
                )}
                <div className="ml-auto flex items-center gap-2.5">
                  <button type="button" className="text-muted hover:text-fg" onClick={() => setEditing(true)}>{t('channel.modify')}</button>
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
                  <Switch checked={st.notify} label={t('feishu.pushAria')} onChange={(notify) => void save({ notify }, '')} />
                </div>
              </div>
            </>
          )}

          {showForm && (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex flex-wrap gap-1.5">
                  {(['ws', 'webhook'] as const).map((m) => (
                    <button key={m} type="button" className={`rounded-full border px-2.5 py-0.5 text-xs transition ${f.mode === m ? 'border-accent bg-accent-soft text-accent' : 'border-line text-muted hover:text-fg'}`} onClick={() => setF({ ...f, mode: m })}>
                      {m === 'ws' ? t('feishu.mode.wsRec') : t('feishu.mode.webhook')}
                    </button>
                  ))}
                  <span className="mx-0.5 border-l border-line" />
                  {(['feishu', 'lark'] as const).map((d) => (
                    <button key={d} type="button" className={`rounded-full border px-2.5 py-0.5 text-xs transition ${f.domain === d ? 'border-accent bg-accent-soft text-accent' : 'border-line text-muted hover:text-fg'}`} onClick={() => setF({ ...f, domain: d })}>
                      {d === 'feishu' ? t('feishu.name') : 'Lark'}
                    </button>
                  ))}
                </div>
                <button type="button" className="shrink-0 text-xs text-accent hover:underline" onClick={() => setGuide(!guide)}>
                  {guide ? t('channel.hideGuide') : t('channel.showGuide')}
                </button>
              </div>

              {guide && (
                <ol className="list-decimal space-y-1.5 rounded-xl bg-panel p-3 pl-7 text-xs text-muted">
                  <li>{t('feishu.guide1Before')}<a className="text-accent underline" href={f.domain === 'lark' ? 'https://open.larksuite.com/app' : 'https://open.feishu.cn/app'} target="_blank" rel="noreferrer">{f.domain === 'lark' ? t('feishu.guide1PlatformLark') : t('feishu.guide1PlatformFeishu')}</a>{t('feishu.guide1Mid')}<b>{t('feishu.guide1App')}</b>{t('feishu.guide1And')}<b>{t('feishu.guide1Bot')}</b>{t('feishu.guide1After')}</li>
                  <li>{t('feishu.guide2Prefix')}{PERMISSIONS.map(([k, vKey]) => <span key={k} className="mr-2 inline-block"><code className="rounded bg-code px-1">{k}</code> ({t(vKey)})</span>)}</li>
                  <li>{t('feishu.guide3Prefix')}
                    {f.mode === 'ws'
                      ? <>{t('feishu.guide3WsBefore')}<b>{t('feishu.guide3WsBold')}</b>{t('feishu.guide3WsAfter')}</>
                      : <>{t('feishu.guide3WhBefore')}<code className="rounded bg-code px-1 select-all">{eventUrl}</code>{t('feishu.guide3WhAfter')}</>}
                    {t('feishu.guide3EventsBefore')}<code className="rounded bg-code px-1">im.message.receive_v1</code>{t('feishu.guide3EventsMid')}<code className="rounded bg-code px-1">card.action.trigger</code>.</li>
                  <li>{t('feishu.guide4')}</li>
                </ol>
              )}

              <div className="grid gap-2 sm:grid-cols-2">
                <input className="input font-mono text-xs" placeholder={t('feishu.appIdPlaceholder')} value={f.appId} onChange={(e) => setF({ ...f, appId: e.target.value })} />
                <input className="input font-mono text-xs" type="password" autoComplete="off" placeholder={st.configured ? t('feishu.secretKeepPlaceholder') : 'App Secret'} value={f.appSecret} onChange={(e) => setF({ ...f, appSecret: e.target.value })} />
                {f.mode === 'webhook' && (
                  <>
                    <input className="input font-mono text-xs" type="password" autoComplete="off" placeholder={st.configured ? t('feishu.vTokenKeepPlaceholder') : 'Verification Token'} value={f.verificationToken} onChange={(e) => setF({ ...f, verificationToken: e.target.value })} />
                    <input className="input font-mono text-xs" type="password" autoComplete="off" placeholder={st.hasEncryptKey ? t('feishu.eKeyKeepPlaceholder') : t('feishu.eKeyOptionalPlaceholder')} value={f.encryptKey} onChange={(e) => setF({ ...f, encryptKey: e.target.value })} />
                  </>
                )}
              </div>
              {f.mode === 'webhook' && (
                <div className="flex items-center gap-2 text-xs text-muted">
                  <span className="shrink-0">{t('feishu.callbackUrl')}</span>
                  <code className="min-w-0 flex-1 truncate rounded bg-code px-1.5 py-0.5">{eventUrl}</code>
                  <CopyButton text={eventUrl} />
                </div>
              )}
              <div className="flex gap-2">
                <button
                  type="button"
                  className="btn-primary h-8 px-3 text-xs"
                  disabled={busy || !f.appId.trim() || (!st.configured && !f.appSecret.trim())}
                  onClick={() => void save({
                    appId: f.appId.trim(), domain: f.domain, mode: f.mode,
                    ...(f.appSecret.trim() ? { appSecret: f.appSecret.trim() } : {}),
                    ...(f.verificationToken.trim() ? { verificationToken: f.verificationToken.trim() } : {}),
                    ...(f.encryptKey.trim() ? { encryptKey: f.encryptKey.trim() } : {}),
                  })}
                >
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
              <span className="font-medium text-fg">{t('feishu.boundMine')}</span>
              <div className="flex items-center gap-1.5 text-muted">
                <span>{t('channel.receiveNotify')}</span>
                <Switch checked={mine.notify} label={t('feishu.notifyAria')} onChange={async (notify) => { await api(`/api/feishu/links/${mine.id}`, { method: 'PATCH', body: { notify } }); void load(); }} />
              </div>
              {st.chatLink && <a className="text-accent hover:underline" href={st.chatLink} target="_blank" rel="noreferrer">{t('feishu.openBotChat')}</a>}
              <button type="button" className="ml-auto text-muted hover:text-err" onClick={async () => { await api(`/api/feishu/links/${mine.id}`, { method: 'DELETE' }); void load(); }}>{t('channel.unbind')}</button>
            </div>
          ) : (
            <div className="space-y-2">
              <button
                type="button"
                className="btn h-8 px-3 text-xs"
                onClick={async () => {
                  try { setCode(await api('/api/feishu/link-code', { method: 'POST' })); } catch (e: any) { setMsg({ ok: false, text: e.message }); }
                }}
              >
                {t('feishu.bindBtn')}
              </button>
              {code && (
                <div className="space-y-1.5 rounded-xl border border-dashed border-line p-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <a className="font-medium text-accent hover:underline" href={code.chatLink} target="_blank" rel="noreferrer">{t('feishu.openInFeishu')}</a>
                    <span className="text-muted">{t('channel.codeValid')}</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="text-muted">{t('feishu.sendCode')}</span>
                    <code className="rounded bg-code px-1.5 py-0.5 font-mono select-all">{code.message}</code>
                    <CopyButton text={code.message} />
                  </div>
                </div>
              )}
            </div>
          )}
          {isAdmin && st.links.length > 0 && (
            <div className="text-[11px] text-muted">{t('channel.linkedMembers', { n: st.links.length, list: st.links.map((l) => l.email).join(tc('activity.listSep')) })}</div>
          )}
        </div>
      ) : (
        !isAdmin && <p className="text-xs text-muted">{t('feishu.askAdmin')}</p>
      )}

      {msg && <div className={`rounded-lg px-3 py-2 text-xs ${msg.ok ? 'bg-accent-soft text-accent' : 'bg-err/10 text-err'}`}>{msg.text}</div>}
    </div>
  );
}
