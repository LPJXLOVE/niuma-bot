'use client';
import { useCallback, useEffect, useState } from 'react';
import { api, type Bot } from '@/lib/api';
import { CopyButton } from './tool-card';

interface SlackState {
  configured: boolean; teamName?: string; defaultBotId?: string | null; notify?: boolean; connected?: boolean; lastError?: string | null;
  links?: { slackUser: string; email: string; mine: boolean }[];
}

/** 创建 Slack 应用时粘贴的配置：权限、事件、Socket Mode 一次配好 */
const MANIFEST = JSON.stringify(
  {
    display_information: { name: 'OpenBot' },
    features: { bot_user: { display_name: 'OpenBot', always_online: true }, app_home: { messages_tab_enabled: true, messages_tab_read_only_enabled: false } },
    oauth_config: { scopes: { bot: ['app_mentions:read', 'chat:write', 'im:history', 'im:read', 'im:write', 'reactions:write'] } },
    settings: { event_subscriptions: { bot_events: ['app_mention', 'message.im'] }, interactivity: { is_enabled: true }, socket_mode_enabled: true },
  },
  null,
  2,
);

/** 团队设置里的 Slack：管理员连接应用；每个成员绑定自己的 Slack 账号 */
export function SlackSettings({ isAdmin, embedded }: { isAdmin: boolean; embedded?: boolean }) {
  const [st, setSt] = useState<SlackState | null>(null);
  const [bots, setBots] = useState<Bot[]>([]);
  const [f, setF] = useState({ botToken: '', appToken: '' });
  const [editing, setEditing] = useState(false);
  const [guide, setGuide] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const load = useCallback(() => api<SlackState>('/api/slack').then(setSt).catch(() => setSt({ configured: false })), []);
  useEffect(() => { load(); api<Bot[]>('/api/bots').then(setBots).catch(() => {}); }, [load]);
  // 刚保存时等连接建立
  useEffect(() => {
    if (!st?.configured || st.connected) return;
    const t = setTimeout(load, 3000);
    return () => clearTimeout(t);
  }, [st, load]);

  async function save() {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ teamName: string }>('/api/slack', { method: 'PUT', body: { botToken: f.botToken || undefined, appToken: f.appToken || undefined } });
      setMsg({ ok: true, text: `已连接工作区「${r.teamName}」` });
      setEditing(false);
      setF({ botToken: '', appToken: '' });
      load();
    } catch (e: any) {
      setMsg({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  }
  const patch = (body: object) => api('/api/slack', { method: 'PUT', body }).then(load).catch((e) => setMsg({ ok: false, text: e.message }));

  if (!st) return null;
  const myLink = st.links?.find((l) => l.mine);
  return (
    <div className={embedded ? 'space-y-3' : 'card space-y-3 p-4'}>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          {!embedded && <div className="font-medium">Slack</div>}
          <div className="text-xs text-muted">
            {st.configured ? (
              <>
                工作区「{st.teamName}」 · {st.connected ? <span className="text-ok">● 已连上</span> : <span className="text-warn">连接中…</span>}
                {st.lastError && <span className="text-err"> · {st.lastError}</span>}
              </>
            ) : (
              '在 Slack 里私聊 Bot、在频道里 @它派活，审批按钮直接点'
            )}
          </div>
        </div>
        {isAdmin && !editing && <button className="btn shrink-0" onClick={() => setEditing(true)}>{st.configured ? '修改' : '连接'}</button>}
      </div>

      {editing && (
        <div className="space-y-3 rounded-xl border border-line p-3">
          <button className="text-sm text-accent" onClick={() => setGuide(!guide)}>{guide ? '收起步骤' : '怎么创建 Slack 应用 ›'}</button>
          {guide && (
            <ol className="list-decimal space-y-1.5 pl-5 text-sm">
              <li>打开 <a className="underline" href="https://api.slack.com/apps?new_app=1" target="_blank" rel="noreferrer">api.slack.com/apps</a> → Create New App → From a manifest，选工作区，粘贴下面的配置：
                <div className="relative mt-1.5">
                  <pre className="max-h-48 overflow-auto rounded-lg bg-code p-2.5 text-xs">{MANIFEST}</pre>
                  <div className="absolute top-1 right-1"><CopyButton text={MANIFEST} /></div>
                </div>
              </li>
              <li>Basic Information → App-Level Tokens → Generate，权限选 <code>connections:write</code>，得到 <code>xapp-</code> 开头的应用令牌</li>
              <li>Install App → 安装到工作区，得到 <code>xoxb-</code> 开头的 Bot 令牌</li>
            </ol>
          )}
          <div className="grid gap-2 sm:grid-cols-2">
            <input className="input font-mono" placeholder={st.configured ? 'Bot 令牌 xoxb-…（不改就留空）' : 'Bot 令牌 xoxb-…'} value={f.botToken} onChange={(e) => setF({ ...f, botToken: e.target.value.trim() })} />
            <input className="input font-mono" placeholder={st.configured ? '应用令牌 xapp-…（不改就留空）' : '应用令牌 xapp-…'} value={f.appToken} onChange={(e) => setF({ ...f, appToken: e.target.value.trim() })} />
          </div>
          <div className="flex flex-wrap gap-2">
            <button className="btn-primary" disabled={busy || (!st.configured && (!f.botToken || !f.appToken))} onClick={save}>{busy ? '验证中…' : '保存并连接'}</button>
            <button className="btn" onClick={() => setEditing(false)}>取消</button>
            {st.configured && <button className="btn-danger ml-auto" onClick={async () => { if (confirm('断开 Slack？所有成员的绑定也会清除。')) { await api('/api/slack', { method: 'DELETE' }); setEditing(false); load(); } }}>断开</button>}
          </div>
        </div>
      )}
      {msg && <div className={`rounded-lg px-3 py-2 text-sm ${msg.ok ? 'bg-accent-soft text-accent' : 'bg-err/10 text-err'}`}>{msg.text}</div>}

      {st.configured && (
        <>
          {isAdmin && (
            <div className="grid gap-2 sm:grid-cols-2">
              <label className="text-sm">
                <span className="label">默认和谁对话</span>
                <select className="input" value={st.defaultBotId ?? ''} onChange={(e) => patch({ defaultBotId: e.target.value || null })}>
                  <option value="">主 Bot</option>
                  {bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
              </label>
              <label className="flex items-end gap-2 pb-2 text-sm">
                <input type="checkbox" checked={!!st.notify} onChange={(e) => patch({ notify: e.target.checked })} />
                把审批、任务完成等通知也发到 Slack 私聊
              </label>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2 text-sm">
            {myLink ? (
              <span className="text-muted">已绑定你的 Slack 账号</span>
            ) : code ? (
              <span>在 Slack 里私聊 OpenBot，发送 <code className="rounded bg-code px-1.5 py-0.5 font-mono">link {code}</code>（10 分钟内有效）</span>
            ) : (
              <button className="btn" onClick={async () => setCode((await api<{ code: string }>('/api/slack/link-code', { method: 'POST' })).code)}>绑定我的 Slack</button>
            )}
            {!!st.links?.length && <span className="ml-auto text-xs text-muted">已绑定 {st.links.length} 人</span>}
          </div>
        </>
      )}
    </div>
  );
}
