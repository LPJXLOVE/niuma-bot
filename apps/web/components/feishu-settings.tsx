'use client';
import { useCallback, useEffect, useState } from 'react';
import { API_URL, api, type Bot } from '@/lib/api';

interface FsState {
  configured: boolean; appId: string | null; domain: 'feishu' | 'lark'; mode: 'ws' | 'webhook'; botName: string | null;
  defaultBotId: string | null; notify: boolean; hasEncryptKey: boolean; eventPath: string; chatLink: string | null; lastError: string | null;
  connection: { connected: boolean; at: string; error: string | null } | null;
  links: { id: string; email: string; notify: boolean; mine: boolean }[];
}

const PERMISSIONS = [
  ['im:message', '获取与发送单聊、群组消息'],
  ['im:message:send_as_bot', '以应用的身份发消息'],
  ['im:message.p2p_msg:readonly', '读取用户发给机器人的单聊消息'],
  ['im:message.group_at_msg:readonly', '接收群聊中 @机器人 消息'],
  ['im:resource', '获取与上传图片或文件资源'],
  ['im:message.reactions:write_only', '发送、删除消息表情回复（可选）'],
];

/** 团队设置里的飞书：管理员配置自建应用；每个成员绑定自己的飞书账号 */
export function FeishuSettings({ isAdmin, embedded }: { isAdmin: boolean; embedded?: boolean }) {
  const [st, setSt] = useState<FsState | null>(null);
  const [bots, setBots] = useState<Bot[]>([]);
  const [f, setF] = useState({ appId: '', appSecret: '', domain: 'feishu' as 'feishu' | 'lark', mode: 'ws' as 'ws' | 'webhook', verificationToken: '', encryptKey: '' });
  const [editing, setEditing] = useState(false);
  const [guide, setGuide] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState<{ message: string; chatLink: string } | null>(null);

  const load = useCallback(async () => {
    const s = await api<FsState>('/api/feishu');
    setSt(s);
    setF((x) => ({ ...x, appId: s.appId ?? '', domain: s.domain, mode: s.mode }));
    setBots(await api<Bot[]>('/api/bots'));
  }, []);
  useEffect(() => { load(); }, [load]);
  // 长连接状态由 worker 更新：配置后的头一分钟多刷新几次
  useEffect(() => {
    if (!st?.configured || st.mode !== 'ws' || st.connection?.connected) return;
    const t = setInterval(load, 5000);
    const stop = setTimeout(() => clearInterval(t), 60_000);
    return () => { clearInterval(t); clearTimeout(stop); };
  }, [st?.configured, st?.mode, st?.connection?.connected, load]);

  async function save(patch: Record<string, unknown>) {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ botName: string }>('/api/feishu', { method: 'PUT', body: patch });
      setMsg(`✅ 已连接「${r.botName}」`);
      setF((x) => ({ ...x, appSecret: '', verificationToken: '', encryptKey: '' }));
      setEditing(false);
      await load();
    } catch (e: any) { setMsg(`❌ ${e.message}`); } finally { setBusy(false); }
  }

  if (!st) return null;
  const mine = st.links.find((l) => l.mine);
  const eventUrl = `${API_URL || (typeof window !== 'undefined' ? window.location.origin : '')}${st.eventPath}`;
  const showForm = isAdmin && (!st.configured || editing);

  return (
    <div className={embedded ? 'space-y-3' : 'card space-y-3 p-4'}>
      {!embedded && (
      <div>
        <div className="font-medium">🪶 飞书</div>
        <p className="mt-0.5 text-xs text-muted">
          在飞书里给 Bot 派活：单聊直接发，群聊里 @机器人；支持文字、富文本、图片和文件，结果以卡片发回；需要审批时卡片上带「允许 / 拒绝」按钮。默认用长连接接收消息，不需要公网地址。
        </p>
      </div>
      )}

      {isAdmin && (
        <div className="space-y-2 rounded-xl bg-hover p-3">
          {st.configured && !editing && (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span>应用 <b>{st.botName}</b> <span className="font-mono text-xs text-muted">{st.appId}</span></span>
              <span className="rounded-full bg-code px-2 py-0.5 text-xs">{st.mode === 'ws' ? '长连接' : '事件回调'}{st.domain === 'lark' ? ' · Lark' : ''}</span>
              {st.mode === 'ws' && (
                st.connection?.connected
                  ? <span className="text-xs text-ok">● 已连上</span>
                  : st.connection?.error
                    ? <span className="text-xs text-err">● 没连上：{st.connection.error}</span>
                    : <span className="text-xs text-muted">● 正在连接…</span>
              )}
              <button className="ml-auto text-xs underline" onClick={() => setEditing(true)}>修改</button>
            </div>
          )}

          {showForm && (
            <div className="space-y-2">
              <button className="text-xs text-accent underline" onClick={() => setGuide(!guide)}>{guide ? '收起配置步骤' : '第一次配置？看步骤'}</button>
              {guide && (
                <ol className="list-decimal space-y-1.5 rounded-xl bg-panel p-3 pl-7 text-xs text-muted">
                  <li>打开 <a className="text-accent underline" href={f.domain === 'lark' ? 'https://open.larksuite.com/app' : 'https://open.feishu.cn/app'} target="_blank" rel="noreferrer">{f.domain === 'lark' ? 'Lark' : '飞书'}开放平台</a>，创建<b>企业自建应用</b>，在「添加应用能力」里添加<b>机器人</b>。</li>
                  <li>「权限管理」里开通：{PERMISSIONS.map(([k, v]) => <span key={k} className="mr-2 inline-block"><code className="rounded bg-code px-1">{k}</code>（{v}）</span>)}</li>
                  <li>「事件与回调」：
                    {f.mode === 'ws'
                      ? <>事件配置和回调配置的订阅方式都选<b>使用长连接接收</b>（先在这里保存凭证、等 OpenBot 连上后再选，否则飞书会提示未检测到连接）。</>
                      : <>订阅方式选<b>将事件发送至开发者服务器</b>，请求地址填 <code className="rounded bg-code px-1 select-all">{eventUrl}</code>；回调配置填同一个地址。把「加密策略」里的 Verification Token（和 Encrypt Key，如果设置了）填到下面。</>}
                    然后添加事件 <code className="rounded bg-code px-1">im.message.receive_v1</code>（接收消息）和回调 <code className="rounded bg-code px-1">card.action.trigger</code>（卡片按钮）。</li>
                  <li>「版本管理与发布」里创建版本并发布，应用的可用范围要包含会用到的成员。</li>
                </ol>
              )}
              <div className="flex flex-wrap gap-1.5">
                {(['ws', 'webhook'] as const).map((m) => (
                  <button key={m} className={`rounded-full border px-3 py-1 text-xs ${f.mode === m ? 'border-accent bg-accent-soft text-accent' : 'border-line'}`} onClick={() => setF({ ...f, mode: m })}>
                    {m === 'ws' ? '长连接（推荐，不需要公网地址）' : '事件回调（需要公网地址）'}
                  </button>
                ))}
                <span className="mx-1 border-l border-line" />
                {(['feishu', 'lark'] as const).map((d) => (
                  <button key={d} className={`rounded-full border px-3 py-1 text-xs ${f.domain === d ? 'border-accent bg-accent-soft text-accent' : 'border-line'}`} onClick={() => setF({ ...f, domain: d })}>{d === 'feishu' ? '飞书' : 'Lark（海外版）'}</button>
                ))}
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <input className="input font-mono text-sm" placeholder="App ID（cli_ 开头）" value={f.appId} onChange={(e) => setF({ ...f, appId: e.target.value })} />
                <input className="input font-mono text-sm" type="password" autoComplete="off" placeholder={st.configured ? 'App Secret（不改就留空）' : 'App Secret'} value={f.appSecret} onChange={(e) => setF({ ...f, appSecret: e.target.value })} />
                {f.mode === 'webhook' && (
                  <>
                    <input className="input font-mono text-sm" type="password" autoComplete="off" placeholder={st.configured ? 'Verification Token（不改就留空）' : 'Verification Token'} value={f.verificationToken} onChange={(e) => setF({ ...f, verificationToken: e.target.value })} />
                    <input className="input font-mono text-sm" type="password" autoComplete="off" placeholder={st.hasEncryptKey ? 'Encrypt Key（已设置，不改就留空）' : 'Encrypt Key（可选）'} value={f.encryptKey} onChange={(e) => setF({ ...f, encryptKey: e.target.value })} />
                  </>
                )}
              </div>
              {f.mode === 'webhook' && <p className="text-xs text-muted">事件回调地址：<code className="rounded bg-code px-1 select-all">{eventUrl}</code>（飞书需要能从公网访问到）</p>}
              <div className="flex gap-2">
                <button
                  className="btn-primary"
                  disabled={busy || !f.appId.trim() || (!st.configured && !f.appSecret.trim())}
                  onClick={() => save({
                    appId: f.appId.trim(), domain: f.domain, mode: f.mode,
                    ...(f.appSecret.trim() ? { appSecret: f.appSecret.trim() } : {}),
                    ...(f.verificationToken.trim() ? { verificationToken: f.verificationToken.trim() } : {}),
                    ...(f.encryptKey.trim() ? { encryptKey: f.encryptKey.trim() } : {}),
                  })}
                >{busy ? '验证中…' : '保存并连接'}</button>
                {editing && <button className="btn" onClick={() => setEditing(false)}>取消</button>}
              </div>
            </div>
          )}

          {st.configured && !editing && (
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <label className="flex items-center gap-2">
                默认 Bot
                <select className="input w-auto py-1" value={st.defaultBotId ?? ''} onChange={(e) => save({ defaultBotId: e.target.value || null })}>
                  <option value="">主 Bot</option>
                  {bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
              </label>
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={st.notify} onChange={(e) => save({ notify: e.target.checked })} />
                把其他任务的完成、失败、审批通知也推送到飞书
              </label>
              <button className="ml-auto text-xs text-err" onClick={async () => { if (confirm('断开飞书应用？所有成员的绑定都会解除。')) { await api('/api/feishu', { method: 'DELETE' }); load(); } }}>断开</button>
            </div>
          )}
          {st.lastError && <div className="text-xs text-err">最近一次出错：{st.lastError}</div>}
        </div>
      )}

      {st.configured ? (
        mine ? (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span>✅ 你的飞书已绑定</span>
            <label className="flex items-center gap-1.5 text-xs text-muted">
              <input type="checkbox" checked={mine.notify} onChange={async (e) => { await api(`/api/feishu/links/${mine.id}`, { method: 'PATCH', body: { notify: e.target.checked } }); load(); }} /> 接收通知
            </label>
            {st.chatLink && <a className="text-xs text-accent underline" href={st.chatLink} target="_blank" rel="noreferrer">打开和机器人的聊天</a>}
            <button className="ml-auto text-xs text-err" onClick={async () => { await api(`/api/feishu/links/${mine.id}`, { method: 'DELETE' }); load(); }}>解除绑定</button>
          </div>
        ) : (
          <div className="space-y-2">
            <button className="btn" onClick={async () => { try { setCode(await api('/api/feishu/link-code', { method: 'POST' })); } catch (e: any) { setMsg(`❌ ${e.message}`); } }}>绑定我的飞书</button>
            {code && (
              <div className="rounded-xl border border-dashed border-line p-3 text-sm">
                <a className="font-medium text-accent" href={code.chatLink} target="_blank" rel="noreferrer">在飞书中打开机器人 →</a>
                <p className="mt-1 text-xs text-muted">在和机器人的单聊里发送 <code className="rounded bg-code px-1 select-all">{code.message}</code>（10 分钟内有效，只能用一次）。绑定后刷新本页。</p>
              </div>
            )}
          </div>
        )
      ) : (
        !isAdmin && <p className="text-sm text-muted">团队管理员还没有配置飞书应用。</p>
      )}

      {isAdmin && st.links.length > 0 && <div className="text-xs text-muted">已绑定的成员：{st.links.map((l) => l.email).join('、')}</div>}
      {msg && <div className="text-sm">{msg}</div>}
    </div>
  );
}
