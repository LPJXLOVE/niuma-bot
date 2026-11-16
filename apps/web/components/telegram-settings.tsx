'use client';
import { useCallback, useEffect, useState } from 'react';
import { api, type Bot } from '@/lib/api';

interface TgState {
  configured: boolean; botUsername: string | null; defaultBotId: string | null; notify: boolean; lastError: string | null;
  links: { id: string; chatId: string; username: string | null; email: string; notify: boolean; mine: boolean }[];
}

/** 团队设置里的 Telegram：管理员配置机器人；每个成员连接自己的聊天 */
export function TelegramSettings({ isAdmin, embedded }: { isAdmin: boolean; embedded?: boolean }) {
  const [st, setSt] = useState<TgState | null>(null);
  const [bots, setBots] = useState<Bot[]>([]);
  const [token, setToken] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState<{ url: string; command: string } | null>(null);

  const load = useCallback(async () => {
    setSt(await api<TgState>('/api/telegram'));
    setBots(await api<Bot[]>('/api/bots'));
  }, []);
  useEffect(() => { load(); }, [load]);

  async function save(patch: Record<string, unknown>) {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ botUsername: string }>('/api/telegram', { method: 'PUT', body: patch });
      setMsg(`✅ 已连接 @${r.botUsername}`);
      setToken('');
      await load();
    } catch (e: any) { setMsg(`❌ ${e.message}`); } finally { setBusy(false); }
  }

  async function getLink() {
    try { setLink(await api('/api/telegram/link-code', { method: 'POST' })); } catch (e: any) { setMsg(`❌ ${e.message}`); }
  }

  if (!st) return null;
  const mine = st.links.find((l) => l.mine);

  return (
    <div className={embedded ? 'space-y-3' : 'card space-y-3 p-4'}>
      {!embedded && (
      <div>
        <div className="font-medium">✈️ Telegram</div>
        <p className="mt-0.5 text-xs text-muted">
          在 Telegram 里直接给 Bot 派活：发文字、图片或文件，结果自动发回；需要审批时消息里带「允许 / 拒绝」按钮。用长轮询接收消息，不需要公网地址。
        </p>
      </div>
      )}

      {isAdmin && (
        <div className="space-y-2 rounded-xl bg-hover p-3">
          {st.configured ? (
            <div className="text-sm">机器人 <a className="font-medium text-accent" href={`https://t.me/${st.botUsername}`} target="_blank" rel="noreferrer">@{st.botUsername}</a></div>
          ) : (
            <p className="text-xs text-muted">在 Telegram 里找 <b>@BotFather</b>，发送 <code className="rounded bg-code px-1">/newbot</code> 创建机器人，把它给你的 token 填在下面。</p>
          )}
          <div className="flex gap-2">
            <input className="input font-mono text-sm" type="password" autoComplete="off" placeholder={st.configured ? '换一个机器人：粘贴新的 token' : '123456789:AA…'} value={token} onChange={(e) => setToken(e.target.value)} />
            <button className="btn-primary shrink-0" disabled={busy || !token.trim()} onClick={() => save({ token: token.trim() })}>{busy ? '验证中…' : st.configured ? '更换' : '连接'}</button>
          </div>
          {st.configured && (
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
                把其他任务的完成、失败、审批通知也推送到 Telegram
              </label>
              <button className="ml-auto text-xs text-err" onClick={async () => { if (confirm('断开 Telegram 机器人？所有成员的连接都会解除。')) { await api('/api/telegram', { method: 'DELETE' }); load(); } }}>断开机器人</button>
            </div>
          )}
          {st.lastError && <div className="text-xs text-err">最近一次出错：{st.lastError}</div>}
        </div>
      )}

      {st.configured ? (
        mine ? (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span>✅ 你的 Telegram{mine.username ? `（@${mine.username}）` : ''}已连接</span>
            <label className="flex items-center gap-1.5 text-xs text-muted">
              <input type="checkbox" checked={mine.notify} onChange={async (e) => { await api(`/api/telegram/links/${mine.id}`, { method: 'PATCH', body: { notify: e.target.checked } }); load(); }} /> 接收通知
            </label>
            <button className="ml-auto text-xs text-err" onClick={async () => { await api(`/api/telegram/links/${mine.id}`, { method: 'DELETE' }); load(); }}>解除连接</button>
          </div>
        ) : (
          <div className="space-y-2">
            <button className="btn" onClick={getLink}>连接我的 Telegram</button>
            {link && (
              <div className="rounded-xl border border-dashed border-line p-3 text-sm">
                <a className="font-medium text-accent" href={link.url} target="_blank" rel="noreferrer">在 Telegram 中打开 →</a>
                <p className="mt-1 text-xs text-muted">打开后点「开始 / Start」即可完成连接。也可以直接把这条命令发给机器人：<code className="rounded bg-code px-1 select-all">{link.command}</code>（10 分钟内有效，只能用一次）。连接后刷新本页。</p>
              </div>
            )}
          </div>
        )
      ) : (
        !isAdmin && <p className="text-sm text-muted">团队管理员还没有配置 Telegram 机器人。</p>
      )}

      {isAdmin && st.links.length > 0 && (
        <div className="text-xs text-muted">
          已连接的成员：{st.links.map((l) => `${l.email}${l.username ? `（@${l.username}）` : ''}`).join('、')}
        </div>
      )}
      {msg && <div className="text-sm">{msg}</div>}
    </div>
  );
}
