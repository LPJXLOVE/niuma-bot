'use client';
import { useCallback, useEffect, useState } from 'react';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import { Switch } from '@/components/settings-ui';
import { CopyButton } from '@/components/tool-card';
import { API_URL, api, type Bot } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { pagesMessages } from '@/lib/i18n/locales/pages';

interface WecomState {
  configured: boolean;
  corpId: string | null;
  agentId: number | null;
  appName: string | null;
  defaultBotId: string | null;
  notify: boolean;
  hasToken: boolean;
  hasEncodingAesKey: boolean;
  callbackPath: string;
  lastError: string | null;
  links: { id: string; wecomUserId: string; email: string; notify: boolean; mine: boolean }[];
}

/** 团队设置 · 企业微信：管理员配置自建应用；成员绑定个人企业微信 UserID */
export function WecomSettings({ isAdmin, embedded }: { isAdmin: boolean; embedded?: boolean }) {
  const { t: tc } = useI18n();
  const t = useMessages(pagesMessages);
  const confirmDelete = useDeleteConfirmation();
  const [st, setSt] = useState<WecomState | null>(null);
  const [bots, setBots] = useState<Bot[]>([]);
  const [f, setF] = useState({ corpId: '', agentId: '', corpSecret: '', token: '', encodingAesKey: '' });
  const [editing, setEditing] = useState(false);
  const [guide, setGuide] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState<{ message: string; appName: string } | null>(null);

  const load = useCallback(async () => {
    const s = await api<WecomState>('/api/wecom');
    setSt(s);
    setF((x) => ({
      ...x,
      corpId: s.corpId ?? '',
      agentId: s.agentId ? String(s.agentId) : '',
    }));
    if (s.links.some((l) => l.mine)) setCode(null);
  }, []);

  useEffect(() => {
    void load();
    api<Bot[]>('/api/bots').then(setBots).catch(() => {});
  }, [load]);

  // 生成绑定码后自动轮询，绑定成功自动更新
  useEffect(() => {
    if (!code) return;
    const timer = setInterval(load, 3000);
    const stop = setTimeout(() => clearInterval(timer), 10 * 60_000);
    return () => {
      clearInterval(timer);
      clearTimeout(stop);
    };
  }, [code, load]);

  async function save(patch: Record<string, unknown>, feedback?: string) {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ appName: string }>('/api/wecom', { method: 'PUT', body: patch });
      if (feedback !== '') setMsg({ ok: true, text: feedback ?? t('wecom.connected', { name: r.appName }) });
      setF((x) => ({ ...x, corpSecret: '', token: '', encodingAesKey: '' }));
      setEditing(false);
      await load();
    } catch (e: any) {
      setMsg({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  }

  async function disconnect() {
    if (
      !(await confirmDelete({
        title: t('wecom.disconnectTitle'),
        description: t('wecom.disconnectDesc'),
        confirmLabel: t('channel.disconnect'),
      }))
    ) {
      return;
    }
    setMsg(null);
    try {
      await api('/api/wecom', { method: 'DELETE' });
      setEditing(false);
      setCode(null);
      await load();
    } catch (e: any) {
      setMsg({ ok: false, text: e.message });
    }
  }

  if (!st) return null;
  const mine = st.links.find((l) => l.mine);
  const callbackUrl = `${API_URL || (typeof window !== 'undefined' ? window.location.origin : '')}${st.callbackPath}`;
  const showForm = isAdmin && (!st.configured || editing);

  return (
    <div className={embedded ? 'space-y-3' : 'card space-y-3 p-4'}>
      {!embedded && <div className="font-medium">{t('wecom.name')}</div>}

      {isAdmin && (
        <div className="space-y-3 rounded-xl bg-hover/60 p-3.5">
          {st.configured && !editing && (
            <>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="text-sm font-medium text-fg">{st.appName}</span>
                <span className="font-mono text-muted">{st.corpId}</span>
                <span className="rounded-full bg-panel px-2 py-0.5 font-mono text-[11px] text-muted">
                  AgentId {st.agentId}
                </span>
                <div className="ml-auto flex items-center gap-2.5">
                  <button type="button" className="text-muted hover:text-fg" onClick={() => setEditing(true)}>
                    {t('channel.modify')}
                  </button>
                  <button type="button" className="text-muted hover:text-err" onClick={() => void disconnect()}>
                    {t('channel.disconnect')}
                  </button>
                </div>
              </div>

              <div className="flex items-center gap-2 text-xs text-muted">
                <span className="shrink-0">{t('wecom.callbackUrl')}</span>
                <code className="min-w-0 flex-1 truncate rounded bg-code px-1.5 py-0.5">{callbackUrl}</code>
                <CopyButton text={callbackUrl} />
              </div>

              <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-line pt-2.5 text-xs">
                <label className="flex items-center gap-2 text-muted">
                  <span>{t('channel.defaultBot')}</span>
                  <select
                    className="input h-7 w-auto py-0 text-xs text-fg"
                    value={st.defaultBotId ?? ''}
                    onChange={(e) => void save({ defaultBotId: e.target.value || null }, '')}
                  >
                    <option value="">{t('channel.primaryBot')}</option>
                    {bots.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="flex items-center gap-2 text-muted">
                  <span>{t('channel.pushNotify')}</span>
                  <Switch checked={st.notify} label={t('wecom.pushAria')} onChange={(notify) => void save({ notify }, '')} />
                </div>
              </div>
            </>
          )}

          {showForm && (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-muted">{t('wecom.selfBuiltHint')}</span>
                <button type="button" className="shrink-0 text-xs text-accent hover:underline" onClick={() => setGuide(!guide)}>
                  {guide ? t('channel.hideGuide') : t('channel.showGuide')}
                </button>
              </div>

              {guide && (
                <ol className="list-decimal space-y-1.5 rounded-xl bg-panel p-3 pl-7 text-xs text-muted">
                  <li>
                    {t('wecom.guide1Before')}
                    <a className="text-accent underline" href="https://work.weixin.qq.com/wework_admin/frame#apps" target="_blank" rel="noreferrer">
                      {t('wecom.guide1Link')}
                    </a>
                    {t('wecom.guide1After')}
                  </li>
                  <li>{t('wecom.guide2')}</li>
                  <li>
                    {t('wecom.guide3Before')}
                    <code className="rounded bg-code px-1 select-all">{callbackUrl}</code>
                    {t('wecom.guide3After')}
                  </li>
                  <li>{t('wecom.guide4')}</li>
                </ol>
              )}

              <div className="grid gap-2 sm:grid-cols-2">
                <input
                  className="input font-mono text-xs"
                  placeholder={t('wecom.corpIdPlaceholder')}
                  value={f.corpId}
                  onChange={(e) => setF({ ...f, corpId: e.target.value })}
                />
                <input
                  className="input font-mono text-xs"
                  placeholder={t('wecom.agentIdPlaceholder')}
                  value={f.agentId}
                  onChange={(e) => setF({ ...f, agentId: e.target.value })}
                />
                <input
                  className="input font-mono text-xs sm:col-span-2"
                  type="password"
                  autoComplete="off"
                  placeholder={st.configured ? t('wecom.secretKeepPlaceholder') : t('wecom.secretPlaceholder')}
                  value={f.corpSecret}
                  onChange={(e) => setF({ ...f, corpSecret: e.target.value })}
                />
                <input
                  className="input font-mono text-xs"
                  type="password"
                  autoComplete="off"
                  placeholder={st.hasToken ? t('wecom.tokenKeepPlaceholder') : t('wecom.tokenPlaceholder')}
                  value={f.token}
                  onChange={(e) => setF({ ...f, token: e.target.value })}
                />
                <input
                  className="input font-mono text-xs"
                  type="password"
                  autoComplete="off"
                  placeholder={st.hasEncodingAesKey ? t('wecom.aesKeyKeepPlaceholder') : t('wecom.aesKeyPlaceholder')}
                  value={f.encodingAesKey}
                  onChange={(e) => setF({ ...f, encodingAesKey: e.target.value })}
                />
              </div>

              <div className="flex items-center gap-2 text-xs text-muted">
                <span className="shrink-0">{t('wecom.callbackUrl')}</span>
                <code className="min-w-0 flex-1 truncate rounded bg-code px-1.5 py-0.5">{callbackUrl}</code>
                <CopyButton text={callbackUrl} />
              </div>

              <div className="flex gap-2">
                <button
                  type="button"
                  className="btn-primary h-8 px-3 text-xs"
                  disabled={
                    busy ||
                    !f.corpId.trim() ||
                    !f.agentId.trim() ||
                    (!st.configured && (!f.corpSecret.trim() || !f.token.trim() || !f.encodingAesKey.trim()))
                  }
                  onClick={() =>
                    void save({
                      corpId: f.corpId.trim(),
                      agentId: Number(f.agentId.trim()),
                      ...(f.corpSecret.trim() ? { corpSecret: f.corpSecret.trim() } : {}),
                      ...(f.token.trim() ? { token: f.token.trim() } : {}),
                      ...(f.encodingAesKey.trim() ? { encodingAesKey: f.encodingAesKey.trim() } : {}),
                    })
                  }
                >
                  {busy ? t('channel.verifying') : t('channel.saveConnect')}
                </button>
                {editing && (
                  <button type="button" className="btn h-8 px-3 text-xs" onClick={() => setEditing(false)}>
                    {tc('cancel')}
                  </button>
                )}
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
              <span className="font-medium text-fg">
                {t('wecom.boundMine')}
                <span className="ml-1.5 font-mono font-normal text-muted">({mine.wecomUserId})</span>
              </span>
              <div className="flex items-center gap-1.5 text-muted">
                <span>{t('channel.receiveNotify')}</span>
                <Switch
                  checked={mine.notify}
                  label={t('wecom.notifyAria')}
                  onChange={async (notify) => {
                    await api(`/api/wecom/links/${mine.id}`, { method: 'PATCH', body: { notify } });
                    void load();
                  }}
                />
              </div>
              <button
                type="button"
                className="ml-auto text-muted hover:text-err"
                onClick={async () => {
                  await api(`/api/wecom/links/${mine.id}`, { method: 'DELETE' });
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
                  try {
                    setCode(await api('/api/wecom/link-code', { method: 'POST' }));
                  } catch (e: any) {
                    setMsg({ ok: false, text: e.message });
                  }
                }}
              >
                {t('wecom.bindBtn')}
              </button>
              {code && (
                <div className="space-y-1.5 rounded-xl border border-dashed border-line p-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-fg">{t('wecom.openInWecom', { app: code.appName })}</span>
                    <span className="text-muted">{t('channel.codeValid')}</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="text-muted">{t('wecom.sendCode')}</span>
                    <code className="rounded bg-code px-1.5 py-0.5 font-mono select-all">{code.message}</code>
                    <CopyButton text={code.message} />
                  </div>
                </div>
              )}
            </div>
          )}
          {isAdmin && st.links.length > 0 && (
            <div className="text-[11px] text-muted">
              {t('channel.linkedMembers', {
                n: st.links.length,
                list: st.links.map((l) => l.email).join(tc('activity.listSep')),
              })}
            </div>
          )}
        </div>
      ) : (
        !isAdmin && <p className="text-xs text-muted">{t('wecom.askAdmin')}</p>
      )}

      {msg && (
        <div className={`rounded-lg px-3 py-2 text-xs ${msg.ok ? 'bg-accent-soft text-accent' : 'bg-err/10 text-err'}`}>
          {msg.text}
        </div>
      )}
    </div>
  );
}
