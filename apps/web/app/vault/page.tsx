'use client';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import { useEffect, useState } from 'react';
import { KeyIcon, XIcon } from '@/components/icons';
import { PageHeader } from '@/components/shell';
import { api, relTime } from '@/lib/api';
import { ChromeImport } from '@/components/chrome-import';

type Kind = 'login' | 'token' | 'note';
interface Secret {
  id: string;
  name: string;
  kind: Kind;
  description: string;
  domain: string | null;
  username: string | null;
  hasPassword: boolean;
  hasValue: boolean;
  passwordIsOpRef?: boolean;
  valueIsOpRef?: boolean;
  passwordRef?: string | null;
  valueRef?: string | null;
  updatedAt: string;
  useCount30d?: number;
  lastUsedAt?: string | null;
  usedBy?: string[];
}
interface Draft { id?: string; name: string; kind: Kind; description: string; domain: string; username: string; existingUsername?: string | null; password: string; value: string }

const KIND: Record<Kind, { label: string; hint: string; placeholder: string }> = {
  login: { label: '网站登录', hint: 'Bot 自动填表登录指定网站；填写适用网站后仅允许在该域名使用', placeholder: 'XHS_LOGIN' },
  token: { label: 'API 密钥', hint: '执行命令时自动注入环境变量，也可通过 {{secret:名称}} 在连接器里引用', placeholder: 'GITHUB_TOKEN' },
  note: { label: '机密备注', hint: '存放收货地址、证件号等私密信息，供 Bot 安全读取使用', placeholder: 'SHIPPING_ADDRESS' },
};
const empty: Draft = { name: '', kind: 'login', description: '', domain: '', username: '', password: '', value: '' };

export default function VaultPage() {
  const confirmDelete = useDeleteConfirmation();
  const [list, setList] = useState<Secret[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [query, setQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<Kind | 'all'>('all');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [opTesting, setOpTesting] = useState(false);
  const [opTestMsg, setOpTestMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const load = () => api<Secret[]>('/api/secrets').then(setList).catch((e) => setError(e.message));
  useEffect(() => { load(); }, []);

  useEffect(() => {
    if (!draft) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setDraft(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [draft]);

  const openDraft = (d: Draft) => { setFormError(null); setOpTestMsg(null); setDraft(d); };

  async function testOpReference(ref: string) {
    const clean = ref.trim();
    if (!clean) return;
    setOpTesting(true);
    setOpTestMsg(null);
    try {
      const res = await api<{ ok: boolean; masked?: string; error?: string }>('/api/secrets/test-op', { method: 'POST', body: { ref: clean } });
      setOpTestMsg({ ok: true, text: `1Password 读取成功（${res.masked ?? '***'}）` });
    } catch (err: any) {
      setOpTestMsg({ ok: false, text: err?.message || '读取失败' });
    } finally {
      setOpTesting(false);
    }
  }

  const q = query.trim().toLowerCase();
  const visible = list.filter((s) => {
    if (kindFilter !== 'all' && s.kind !== kindFilter) return false;
    if (!q) return true;
    return (
      s.name.toLowerCase().includes(q) ||
      s.description.toLowerCase().includes(q) ||
      (s.domain ?? '').toLowerCase().includes(q) ||
      (s.usedBy ?? []).some((u) => u.toLowerCase().includes(q))
    );
  });

  function copyRef(s: Secret) {
    navigator.clipboard?.writeText(`{{secret:${s.name}}}`).catch(() => {});
    setCopiedId(s.id);
    window.setTimeout(() => setCopiedId((cur) => (cur === s.id ? null : cur)), 1500);
  }

  async function save(e?: React.FormEvent) {
    e?.preventDefault();
    if (!draft || saving) return;
    setFormError(null);
    setSaving(true);
    const body: Record<string, unknown> = { name: draft.name, kind: draft.kind, description: draft.description, domain: draft.domain || null };
    if (draft.kind === 'login') {
      if (draft.username || !draft.id) body.username = draft.username;
      if (draft.password) body.password = draft.password;
    } else if (draft.value) body.value = draft.value;
    try {
      await api(draft.id ? `/api/secrets/${draft.id}` : '/api/secrets', { method: draft.id ? 'PATCH' : 'POST', body });
      setDraft(null);
      load();
    } catch (err: any) {
      setFormError(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function remove(s: Secret) {
    if (!await confirmDelete({ title: `删除凭据「${s.name}」？`, description: '用到它的 Bot 将无法再登录或调用相关接口。' })) return;
    await api(`/api/secrets/${s.id}`, { method: 'DELETE' });
    load();
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title="凭据保险箱" right={<button className="btn-primary h-8 px-3 text-xs" onClick={() => openDraft({ ...empty })}>＋ 添加凭据</button>} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-2xl space-y-5 px-4 py-6">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 px-0.5 text-xs text-muted">
            <span>服务端加密存储，模型不可见明文</span>
            <span aria-hidden="true">·</span>
            <span>登录凭据按域名校验</span>
            <span aria-hidden="true">·</span>
            <span>输出自动脱敏</span>
          </p>

          {error && <div className="rounded-xl bg-err/10 px-3 py-2 text-sm text-err">{error}</div>}

          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-xs font-medium text-muted">已保存凭据{list.length > 0 ? ` · ${list.length}` : ''}</h2>
              {list.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    className="input h-8 w-44 py-1 text-xs sm:w-52"
                    placeholder="搜索名称、网站或 Bot…"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                  <div className="flex gap-0.5 rounded-full bg-hover p-0.5 text-xs">
                    {(['all', 'login', 'token', 'note'] as const).map((k) => (
                      <button
                        key={k}
                        type="button"
                        onClick={() => setKindFilter(k)}
                        className={`rounded-full px-2.5 py-1 transition ${kindFilter === k ? 'bg-panel font-medium text-fg shadow-soft' : 'text-muted hover:text-fg'}`}
                      >
                        {k === 'all' ? '全部' : KIND[k].label}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {list.length === 0 && (
              <div className="card space-y-3 p-8 text-center">
                <div className="text-sm text-muted">还没有保存任何凭据</div>
                <p className="mx-auto max-w-sm text-xs text-muted/80">添加网站账号或 API 密钥后，Bot 即可在看不到明文的前提下安全登录或调用接口。</p>
                <button className="btn-primary h-8 px-4 text-xs" onClick={() => openDraft({ ...empty })}>＋ 添加第一条凭据</button>
              </div>
            )}
            {list.length > 0 && visible.length === 0 && (
              <div className="card p-6 text-center text-sm text-muted">没有找到匹配的凭据</div>
            )}
            {visible.length > 0 && (
              <div className="card divide-y divide-line">
                {visible.map((s) => (
                  <div key={s.id} className="flex items-start gap-3 px-4 py-3.5 transition hover:bg-hover/40">
                    <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent"><KeyIcon className="size-4" /></span>
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-sm font-medium">{s.name}</span>
                        <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] text-muted">{KIND[s.kind].label}</span>
                        {(s.passwordIsOpRef || s.valueIsOpRef) && (
                          <span className="rounded-full bg-ok/15 px-2 py-0.5 text-[11px] font-medium text-ok" title={s.passwordRef ?? s.valueRef ?? '1Password 引用'}>
                            1Password
                          </span>
                        )}
                        {s.domain && <span className="rounded-full bg-accent-soft/70 px-2 py-0.5 text-[11px] text-accent" title="仅允许在该域名自动填入">{s.domain}</span>}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted">
                        <span>
                          {s.kind === 'login'
                            ? `账号 ${s.username ?? '未填'}`
                            : s.valueIsOpRef
                              ? `引用 ${s.valueRef}`
                              : '已加密'}
                        </span>
                        {s.description && <span className="truncate">· {s.description}</span>}
                        <span className="text-muted/75">
                          · {s.lastUsedAt ? `${relTime(s.lastUsedAt)}用过（30 天 ${s.useCount30d ?? 0} 次）` : '近 30 天未使用'}
                        </span>
                        {(s.usedBy?.length ?? 0) > 0 && (
                          <span className="truncate text-muted/75">· 引用：{s.usedBy!.join('、')}</span>
                        )}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-3 pt-0.5 text-xs">
                      <button
                        className={`transition ${copiedId === s.id ? 'text-ok' : 'text-muted hover:text-fg'}`}
                        title={`复制引用语法 {{secret:${s.name}}}`}
                        onClick={() => copyRef(s)}
                      >
                        {copiedId === s.id ? '已复制' : '复制引用'}
                      </button>
                      <button
                        className="text-muted transition hover:text-fg"
                        onClick={() => openDraft({ id: s.id, name: s.name, kind: s.kind, description: s.description, domain: s.domain ?? '', username: '', existingUsername: s.username, password: '', value: '' })}
                      >
                        编辑
                      </button>
                      <button className="text-muted transition hover:text-err" onClick={() => remove(s)}>删除</button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="space-y-2 pt-1">
            <h2 className="text-xs font-medium text-muted">快捷导入</h2>
            <ChromeImport />
          </section>
        </div>
      </div>

      {draft && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          aria-label={draft.id ? `编辑凭据 ${draft.name}` : '添加凭据'}
          onClick={(e) => { if (e.target === e.currentTarget) setDraft(null); }}
        >
          <form onSubmit={save} className="w-full max-w-lg space-y-4 rounded-2xl border border-line bg-panel p-5 shadow-soft">
            <div className="flex items-center justify-between gap-2">
              <div className="text-base font-semibold">{draft.id ? `编辑凭据 · ${draft.name}` : '添加凭据'}</div>
              <button type="button" className="icon-btn" onClick={() => setDraft(null)} aria-label="关闭">
                <XIcon className="size-4" />
              </button>
            </div>

            <div className="space-y-2">
              <div className="flex w-fit gap-1 rounded-full bg-hover p-1 text-xs">
                {(Object.keys(KIND) as Kind[]).map((k) => (
                  <button
                    key={k}
                    type="button"
                    disabled={!!draft.id}
                    className={`rounded-full px-3 py-1 transition ${draft.kind === k ? 'bg-panel font-medium text-fg shadow-soft' : 'text-muted hover:text-fg'} disabled:opacity-60`}
                    onClick={() => setDraft({ ...draft, kind: k })}
                  >
                    {KIND[k].label}
                  </button>
                ))}
              </div>
              <p className="text-xs text-muted">{KIND[draft.kind].hint}</p>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <label>
                <span className="label">引用名称</span>
                <input
                  autoFocus={!draft.id}
                  className="input font-mono uppercase"
                  placeholder={KIND[draft.kind].placeholder}
                  value={draft.name}
                  disabled={!!draft.id}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_') })}
                />
              </label>
              {draft.kind === 'login' && (
                <label>
                  <span className="label">适用网站（推荐填写）</span>
                  <input className="input" placeholder="xiaohongshu.com" value={draft.domain} onChange={(e) => setDraft({ ...draft, domain: e.target.value })} />
                </label>
              )}
            </div>

            <label className="block">
              <span className="label">用途说明</span>
              <input className="input" placeholder="简短说明用途，方便 Bot 在合适场景调用" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
            </label>

            {draft.kind === 'login' ? (
              <div className="space-y-2">
                <div className="grid gap-3 sm:grid-cols-2">
                  <label>
                    <span className="label">账号{draft.id && '（留空不修改）'}</span>
                    <input className="input" autoComplete="off" placeholder={draft.existingUsername ? `当前：${draft.existingUsername}` : '手机号 / 邮箱 / op://...'} value={draft.username} onChange={(e) => setDraft({ ...draft, username: e.target.value })} />
                  </label>
                  <label>
                    <span className="label">密码或 op:// 引用{draft.id && '（留空不修改）'}</span>
                    <input
                      className="input font-mono text-xs"
                      type={draft.password.trim().startsWith('op://') ? 'text' : 'password'}
                      autoComplete="new-password"
                      placeholder={draft.id ? '••••••' : '输入密码或 op://vault/item/password'}
                      value={draft.password}
                      onChange={(e) => { setOpTestMsg(null); setDraft({ ...draft, password: e.target.value }); }}
                    />
                  </label>
                </div>
                {draft.password.trim().startsWith('op://') && (
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-muted">将通过本机 1Password CLI (`op read`) 实时读取，不存明文</span>
                    <button type="button" disabled={opTesting} onClick={() => testOpReference(draft.password)} className="btn-ghost h-7 px-2.5 text-xs">
                      {opTesting ? '测试中…' : '测试读取'}
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-2">
                <label className="block">
                  <span className="label">密钥、内容或 1Password 引用（op://）{draft.id && '（留空不修改）'}</span>
                  <textarea
                    className="input font-mono text-xs"
                    rows={3}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={draft.id ? '••••••' : '粘贴密钥/令牌，或填 op://Private/GitHub/token 实时读取 1Password'}
                    value={draft.value}
                    onChange={(e) => { setOpTestMsg(null); setDraft({ ...draft, value: e.target.value }); }}
                  />
                </label>
                {draft.value.trim().startsWith('op://') && (
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-muted">将通过本机 1Password CLI (`op read`) 实时读取，不存明文</span>
                    <button type="button" disabled={opTesting} onClick={() => testOpReference(draft.value)} className="btn-ghost h-7 px-2.5 text-xs">
                      {opTesting ? '测试中…' : '测试读取'}
                    </button>
                  </div>
                )}
              </div>
            )}

            {opTestMsg && <div className={`rounded-xl px-3 py-2 text-xs ${opTestMsg.ok ? 'bg-ok/10 text-ok' : 'bg-err/10 text-err'}`}>{opTestMsg.text}</div>}
            {formError && <div className="rounded-xl bg-err/10 px-3 py-2 text-xs text-err">{formError}</div>}

            <div className="flex justify-end gap-2 pt-1">
              <button type="button" className="btn h-8 px-3.5 text-xs" onClick={() => setDraft(null)}>取消</button>
              <button type="submit" className="btn-primary h-8 px-4 text-xs" disabled={!draft.name || saving}>
                {saving ? '保存中…' : '保存'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
