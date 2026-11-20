'use client';
import { useCallback, useEffect, useState } from 'react';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import { Switch } from '@/components/settings-ui';
import { CopyButton } from '@/components/tool-card';
import { API_URL, api, type Bot } from '@/lib/api';

interface FsState {
  configured: boolean; appId: string | null; domain: 'feishu' | 'lark'; mode: 'ws' | 'webhook'; botName: string | null;
  defaultBotId: string | null; notify: boolean; hasEncryptKey: boolean; eventPath: string; chatLink: string | null; lastError: string | null;
  connection: { connected: boolean; at: string; error: string | null } | null;
  links: { id: string; email: string; notify: boolean; mine: boolean }[];
}

const PERMISSIONS = [
  ['im:message', '获取与发送单聊、群组消息'],
  ['im:message:send_as_bot', '以应用身份发消息'],
  ['im:message.p2p_msg:readonly', '读取单聊消息'],
  ['im:message.group_at_msg:readonly', '接收群聊 @机器人 消息'],
  ['im:resource', '获取与上传图片或文件'],
  ['im:message.reactions:write_only', '表情回复（可选）'],
];

/** 团队设置 · 飞书：管理员配置应用；成员绑定个人飞书账号 */
export function FeishuSettings({ isAdmin, embedded }: { isAdmin: boolean; embedded?: boolean }) {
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
      if (feedback !== '') setMsg({ ok: true, text: feedback ?? `已连接「${r.botName}」` });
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
    if (!await confirmDelete({ title: '断开飞书应用？', description: '断开后所有成员的飞书绑定将同步解除。', confirmLabel: '断开' })) return;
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
      {!embedded && <div className="font-medium">飞书</div>}

      {isAdmin && (
        <div className="space-y-3 rounded-xl bg-hover/60 p-3.5">
          {st.configured && !editing && (
            <>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="text-sm font-medium text-fg">{st.botName}</span>
                <span className="font-mono text-muted">{st.appId}</span>
                <span className="rounded-full bg-panel px-2 py-0.5 text-[11px] text-muted">
                  {st.mode === 'ws' ? '长连接' : '事件回调'}{st.domain === 'lark' ? ' · Lark' : ''}
                </span>
                {st.mode === 'ws' && (
                  st.connection?.connected
                    ? <span className="text-ok">已连接</span>
                    : st.connection?.error
                      ? <span className="text-err">连接异常：{st.connection.error}</span>
                      : <span className="text-muted">连接中…</span>
                )}
                <div className="ml-auto flex items-center gap-2.5">
                  <button type="button" className="text-muted hover:text-fg" onClick={() => setEditing(true)}>修改</button>
                  <button type="button" className="text-muted hover:text-err" onClick={() => void disconnect()}>断开</button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-line pt-2.5 text-xs">
                <label className="flex items-center gap-2 text-muted">
                  <span>默认 Bot</span>
                  <select className="input h-7 w-auto py-0 text-xs text-fg" value={st.defaultBotId ?? ''} onChange={(e) => void save({ defaultBotId: e.target.value || null }, '')}>
                    <option value="">主 Bot</option>
                    {bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                  </select>
                </label>
                <div className="flex items-center gap-2 text-muted">
                  <span>推送任务通知</span>
                  <Switch checked={st.notify} label="推送任务通知到飞书" onChange={(notify) => void save({ notify }, '')} />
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
                      {m === 'ws' ? '长连接（推荐）' : '事件回调'}
                    </button>
                  ))}
                  <span className="mx-0.5 border-l border-line" />
                  {(['feishu', 'lark'] as const).map((d) => (
                    <button key={d} type="button" className={`rounded-full border px-2.5 py-0.5 text-xs transition ${f.domain === d ? 'border-accent bg-accent-soft text-accent' : 'border-line text-muted hover:text-fg'}`} onClick={() => setF({ ...f, domain: d })}>
                      {d === 'feishu' ? '飞书' : 'Lark'}
                    </button>
                  ))}
                </div>
                <button type="button" className="shrink-0 text-xs text-accent hover:underline" onClick={() => setGuide(!guide)}>
                  {guide ? '收起步骤' : '查看配置步骤'}
                </button>
              </div>

              {guide && (
                <ol className="list-decimal space-y-1.5 rounded-xl bg-panel p-3 pl-7 text-xs text-muted">
                  <li>打开 <a className="text-accent underline" href={f.domain === 'lark' ? 'https://open.larksuite.com/app' : 'https://open.feishu.cn/app'} target="_blank" rel="noreferrer">{f.domain === 'lark' ? 'Lark' : '飞书'}开放平台</a>，创建<b>企业自建应用</b>并添加<b>机器人</b>能力。</li>
                  <li>在「权限管理」中开通：{PERMISSIONS.map(([k, v]) => <span key={k} className="mr-2 inline-block"><code className="rounded bg-code px-1">{k}</code>（{v}）</span>)}</li>
                  <li>在「事件与回调」中：
                    {f.mode === 'ws'
                      ? <>事件与回调订阅方式均选<b>长连接接收</b>（请先在下方保存凭证并等待连接成功后再勾选）。</>
                      : <>请求地址填写 <code className="rounded bg-code px-1 select-all">{eventUrl}</code>，并填入下方 Verification Token（及可选 Encrypt Key）。</>}
                    添加事件 <code className="rounded bg-code px-1">im.message.receive_v1</code> 与回调 <code className="rounded bg-code px-1">card.action.trigger</code>。</li>
                  <li>在「版本管理与发布」中发布应用，确保可用范围覆盖使用成员。</li>
                </ol>
              )}

              <div className="grid gap-2 sm:grid-cols-2">
                <input className="input font-mono text-xs" placeholder="App ID（cli_ 开头）" value={f.appId} onChange={(e) => setF({ ...f, appId: e.target.value })} />
                <input className="input font-mono text-xs" type="password" autoComplete="off" placeholder={st.configured ? 'App Secret（留空表示不修改）' : 'App Secret'} value={f.appSecret} onChange={(e) => setF({ ...f, appSecret: e.target.value })} />
                {f.mode === 'webhook' && (
                  <>
                    <input className="input font-mono text-xs" type="password" autoComplete="off" placeholder={st.configured ? 'Verification Token（留空表示不修改）' : 'Verification Token'} value={f.verificationToken} onChange={(e) => setF({ ...f, verificationToken: e.target.value })} />
                    <input className="input font-mono text-xs" type="password" autoComplete="off" placeholder={st.hasEncryptKey ? 'Encrypt Key（已设置，留空不修改）' : 'Encrypt Key（可选）'} value={f.encryptKey} onChange={(e) => setF({ ...f, encryptKey: e.target.value })} />
                  </>
                )}
              </div>
              {f.mode === 'webhook' && (
                <div className="flex items-center gap-2 text-xs text-muted">
                  <span className="shrink-0">回调地址：</span>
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
              <span className="font-medium text-fg">已绑定我的飞书</span>
              <div className="flex items-center gap-1.5 text-muted">
                <span>接收通知</span>
                <Switch checked={mine.notify} label="接收飞书通知" onChange={async (notify) => { await api(`/api/feishu/links/${mine.id}`, { method: 'PATCH', body: { notify } }); void load(); }} />
              </div>
              {st.chatLink && <a className="text-accent hover:underline" href={st.chatLink} target="_blank" rel="noreferrer">打开机器人对话 →</a>}
              <button type="button" className="ml-auto text-muted hover:text-err" onClick={async () => { await api(`/api/feishu/links/${mine.id}`, { method: 'DELETE' }); void load(); }}>解绑</button>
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
                绑定我的飞书
              </button>
              {code && (
                <div className="space-y-1.5 rounded-xl border border-dashed border-line p-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <a className="font-medium text-accent hover:underline" href={code.chatLink} target="_blank" rel="noreferrer">在飞书中打开机器人 →</a>
                    <span className="text-muted">10 分钟内有效，绑定后自动更新</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="text-muted">发送口令：</span>
                    <code className="rounded bg-code px-1.5 py-0.5 font-mono select-all">{code.message}</code>
                    <CopyButton text={code.message} />
                  </div>
                </div>
              )}
            </div>
          )}
          {isAdmin && st.links.length > 0 && (
            <div className="text-[11px] text-muted">已绑定成员（{st.links.length}）：{st.links.map((l) => l.email).join('、')}</div>
          )}
        </div>
      ) : (
        !isAdmin && <p className="text-xs text-muted">请联系团队管理员配置飞书应用。</p>
      )}

      {msg && <div className={`rounded-lg px-3 py-2 text-xs ${msg.ok ? 'bg-accent-soft text-accent' : 'bg-err/10 text-err'}`}>{msg.text}</div>}
    </div>
  );
}
