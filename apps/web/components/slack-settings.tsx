'use client';
import { useCallback, useEffect, useState } from 'react';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import { Switch } from '@/components/settings-ui';
import { CopyButton } from '@/components/tool-card';
import { api, type Bot } from '@/lib/api';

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
      setMsg({ ok: true, text: `已连接工作区「${r.teamName}」` });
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
    if (!await confirmDelete({ title: '断开 Slack 应用？', description: '断开后所有成员的 Slack 绑定将同步解除。', confirmLabel: '断开' })) return;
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
                  ? <span className="text-ok">已连接</span>
                  : <span className="text-muted">连接中…</span>}
                <div className="ml-auto flex items-center gap-2.5">
                  <button type="button" className="text-muted hover:text-fg" onClick={() => setEditing(true)}>修改</button>
                  <button type="button" className="text-muted hover:text-err" onClick={() => void disconnect()}>断开</button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-line pt-2.5 text-xs">
                <label className="flex items-center gap-2 text-muted">
                  <span>默认 Bot</span>
                  <select className="input h-7 w-auto py-0 text-xs text-fg" value={st.defaultBotId ?? ''} onChange={(e) => void patch({ defaultBotId: e.target.value || null })}>
                    <option value="">主 Bot</option>
                    {bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                  </select>
                </label>
                <div className="flex items-center gap-2 text-muted">
                  <span>推送任务通知</span>
                  <Switch checked={!!st.notify} label="推送任务通知到 Slack" onChange={(notify) => void patch({ notify })} />
                </div>
              </div>
            </>
          )}

          {showForm && (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-muted">使用 Socket Mode 长连接，无需公网地址。</span>
                <button type="button" className="shrink-0 text-xs text-accent hover:underline" onClick={() => setGuide(!guide)}>
                  {guide ? '收起步骤' : '查看配置步骤'}
                </button>
              </div>
              {guide && (
                <ol className="list-decimal space-y-1.5 rounded-xl bg-panel p-3 pl-7 text-xs text-muted">
                  <li>打开 <a className="text-accent underline" href="https://api.slack.com/apps?new_app=1" target="_blank" rel="noreferrer">api.slack.com/apps</a> → Create New App → From a manifest，选择工作区后粘贴下方配置：
                    <div className="relative mt-1.5">
                      <pre className="max-h-40 overflow-auto rounded-lg bg-code p-2.5 text-[11px]">{MANIFEST}</pre>
                      <div className="absolute top-1 right-1"><CopyButton text={MANIFEST} /></div>
                    </div>
                  </li>
                  <li>Basic Information → App-Level Tokens → Generate，勾选 <code className="rounded bg-code px-1">connections:write</code>，获取 <code className="rounded bg-code px-1">xapp-</code> 应用令牌。</li>
                  <li>Install App → 安装到工作区，获取 <code className="rounded bg-code px-1">xoxb-</code> Bot 令牌。</li>
                </ol>
              )}
              <div className="grid gap-2 sm:grid-cols-2">
                <input className="input font-mono text-xs" type="password" autoComplete="off" placeholder={st.configured ? 'Bot 令牌 xoxb-…（留空不修改）' : 'Bot 令牌 xoxb-…'} value={f.botToken} onChange={(e) => setF({ ...f, botToken: e.target.value.trim() })} />
                <input className="input font-mono text-xs" type="password" autoComplete="off" placeholder={st.configured ? '应用令牌 xapp-…（留空不修改）' : '应用令牌 xapp-…'} value={f.appToken} onChange={(e) => setF({ ...f, appToken: e.target.value.trim() })} />
              </div>
              <div className="flex gap-2">
                <button type="button" className="btn-primary h-8 px-3 text-xs" disabled={busy || (!st.configured && (!f.botToken || !f.appToken))} onClick={() => void save()}>
                  {busy ? '验证中…' : '保存并连接'}
                </button>
                {editing && <button type="button" className="btn h-8 px-3 text-xs" onClick={() => setEditing(false)}>取消</button>}
              </div>
            </div>
          )}

          {st.lastError && <div className="text-xs text-err">连接异常：{st.lastError}</div>}
        </div>
      )}

      {st.configured ? (
        <div className="space-y-2">
          {mine ? (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
              <span className="font-medium text-fg">已绑定我的 Slack</span>
              <button
                type="button"
                className="ml-auto text-muted hover:text-err"
                onClick={async () => {
                  await api(`/api/slack/links/${encodeURIComponent(mine.slackUser)}`, { method: 'DELETE' });
                  void load();
                }}
              >
                解绑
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
                绑定我的 Slack
              </button>
              {code && (
                <div className="space-y-1.5 rounded-xl border border-dashed border-line p-3 text-xs">
                  <div className="flex items-center justify-between gap-2 text-muted">
                    <span>在 Slack 中私聊 Niuma Bot 发送以下口令</span>
                    <span>10 分钟内有效，绑定后自动更新</span>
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
            <div className="text-[11px] text-muted">已绑定成员（{st.links.length}）：{st.links.map((l) => l.email).join('、')}</div>
          )}
        </div>
      ) : (
        !isAdmin && <p className="text-xs text-muted">请联系团队管理员配置 Slack 应用。</p>
      )}

      {msg && <div className={`rounded-lg px-3 py-2 text-xs ${msg.ok ? 'bg-accent-soft text-accent' : 'bg-err/10 text-err'}`}>{msg.text}</div>}
    </div>
  );
}
