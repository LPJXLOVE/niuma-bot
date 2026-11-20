'use client';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import { useEffect, useState } from 'react';
import { KeyIcon } from '@/components/icons';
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
  updatedAt: string;
  useCount30d?: number;
  lastUsedAt?: string | null;
  usedBy?: string[];
}
interface Draft { id?: string; name: string; kind: Kind; description: string; domain: string; username: string; existingUsername?: string | null; password: string; value: string }

const KIND: Record<Kind, { label: string; hint: string }> = {
  login: { label: '网站登录', hint: 'Bot 用 browser_fill_secret 把账号密码填进登录页' },
  token: { label: 'API 密钥 / 令牌', hint: 'Bot 执行命令时以环境变量 $名称 注入' },
  note: { label: '其他机密', hint: '例如收货地址、证件号；以环境变量或填表方式使用' },
};
const empty: Draft = { name: '', kind: 'login', description: '', domain: '', username: '', password: '', value: '' };

export default function VaultPage() {
  const confirmDelete = useDeleteConfirmation();
  const [list, setList] = useState<Secret[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<Kind | 'all'>('all');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const load = () => api<Secret[]>('/api/secrets').then(setList).catch((e) => setError(e.message));
  useEffect(() => { load(); }, []);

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

  async function save() {
    if (!draft) return;
    setError(null);
    const body: Record<string, unknown> = { name: draft.name, kind: draft.kind, description: draft.description, domain: draft.domain || null };
    if (draft.kind === 'login') {
      if (draft.username || !draft.id) body.username = draft.username;
      if (draft.password) body.password = draft.password;
    } else if (draft.value) body.value = draft.value;
    try {
      await api(draft.id ? `/api/secrets/${draft.id}` : '/api/secrets', { method: draft.id ? 'PATCH' : 'POST', body });
      setDraft(null);
      load();
    } catch (e: any) { setError(e.message); }
  }

  async function remove(s: Secret) {
    if (!await confirmDelete({ title: `删除凭据「${s.name}」？`, description: '用到它的 Bot 将无法再登录或调用相关接口。' })) return;
    await api(`/api/secrets/${s.id}`, { method: 'DELETE' });
    load();
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title="凭据保险箱" right={<button className="btn-primary" onClick={() => setDraft({ ...empty })}>＋ 添加</button>} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-2xl space-y-4 px-4 py-6">
          <div className="rounded-2xl bg-accent-soft px-4 py-3 text-sm">
            <div className="font-medium text-accent">🔒 明文永远不会出现在对话里</div>
            <p className="mt-1 text-muted">
              内容用服务器密钥加密保存，网页和模型都拿不到明文。填写「适用网站」的登录凭据会在服务端强制校验浏览器当前域名，防止跨站误填；工具输出中若出现密钥会被自动替换为 ***。
            </p>
          </div>
          <ChromeImport />
          {error && <div className="text-err">{error}</div>}

          {draft && (
            <div className="card space-y-3 p-4">
              <div className="flex flex-wrap gap-1.5">
                {(Object.keys(KIND) as Kind[]).map((k) => (
                  <button key={k} disabled={!!draft.id} className={`rounded-full border px-3 py-1 text-sm ${draft.kind === k ? 'border-accent bg-accent-soft text-accent' : 'border-line'} disabled:opacity-60`} onClick={() => setDraft({ ...draft, kind: k })}>{KIND[k].label}</button>
                ))}
              </div>
              <p className="text-xs text-muted">{KIND[draft.kind].hint}</p>
              <div className="grid gap-3 sm:grid-cols-2">
                <label>
                  <span className="label">名称（Bot 用它来引用）</span>
                  <input className="input font-mono uppercase" placeholder={draft.kind === 'login' ? 'XHS_LOGIN' : 'GITHUB_TOKEN'} value={draft.name} disabled={!!draft.id} onChange={(e) => setDraft({ ...draft, name: e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_') })} />
                </label>
                {draft.kind === 'login' && (
                  <label><span className="label">适用网站</span><input className="input" placeholder="xiaohongshu.com" value={draft.domain} onChange={(e) => setDraft({ ...draft, domain: e.target.value })} /></label>
                )}
              </div>
              <label className="block"><span className="label">说明（告诉 Bot 这是什么、什么时候用）</span><input className="input" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} /></label>
              {draft.kind === 'login' ? (
                <div className="grid gap-3 sm:grid-cols-2">
                  <label><span className="label">账号{draft.id && '（不填表示不修改）'}</span><input className="input" autoComplete="off" placeholder={draft.existingUsername ? `当前：${draft.existingUsername}` : ''} value={draft.username} onChange={(e) => setDraft({ ...draft, username: e.target.value })} /></label>
                  <label><span className="label">密码{draft.id && '（不填表示不修改）'}</span><input className="input" type="password" autoComplete="new-password" placeholder={draft.id ? '••••••' : ''} value={draft.password} onChange={(e) => setDraft({ ...draft, password: e.target.value })} /></label>
                </div>
              ) : (
                <label className="block">
                  <span className="label">内容{draft.id && '（不填表示不修改）'}</span>
                  <textarea className="input font-mono" rows={3} autoComplete="off" spellCheck={false} value={draft.value} onChange={(e) => setDraft({ ...draft, value: e.target.value })} />
                </label>
              )}
              <div className="flex gap-2">
                <button className="btn-primary" onClick={save} disabled={!draft.name}>保存</button>
                <button className="btn" onClick={() => setDraft(null)}>取消</button>
              </div>
            </div>
          )}

          {list.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <input
                className="input min-w-[180px] flex-1 py-1.5 text-sm"
                placeholder="搜索凭据名、说明、网站或引用 Bot…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <div className="flex gap-1 rounded-full bg-hover p-1 text-xs">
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

          {list.length === 0 && !draft && <div className="card p-8 text-center text-muted">保险箱是空的。添加网站账号或 API 密钥后，Bot 就能在不看到明文的情况下使用它们。</div>}
          {list.length > 0 && visible.length === 0 && <div className="card p-6 text-center text-sm text-muted">没有匹配的凭据</div>}
          {visible.map((s) => (
            <div key={s.id} className="card flex items-start gap-3 p-3">
              <span className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent"><KeyIcon /></span>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono font-medium">{s.name}</span>
                  <span className="rounded-full bg-hover px-1.5 py-0.5 text-[10px] text-muted">{KIND[s.kind].label}</span>
                  {s.domain && <span className="rounded-full bg-accent-soft/70 px-1.5 py-0.5 text-[10px] text-accent" title="服务端强制域名校验">🔒 {s.domain}</span>}
                </div>
                <div className="truncate text-xs text-muted">
                  {s.kind === 'login' ? `账号 ${s.username ?? '（无）'} · 密码 ••••••` : '内容 ••••••'}
                  {s.description && ` · ${s.description}`}
                </div>
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-muted/80">
                  <span>
                    {s.lastUsedAt
                      ? `最近使用 ${relTime(s.lastUsedAt)}（近 30 天 ${s.useCount30d ?? 0} 次）`
                      : '近 30 天未使用'}
                  </span>
                  {(s.usedBy?.length ?? 0) > 0 && (
                    <span className="truncate">· 被引用：{s.usedBy!.join('、')}</span>
                  )}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <button className="btn text-xs" title={`复制引用语法 {{secret:${s.name}}}`} onClick={() => copyRef(s)}>
                  {copiedId === s.id ? '已复制' : '复制引用'}
                </button>
                <button className="btn text-xs" onClick={() => setDraft({ id: s.id, name: s.name, kind: s.kind, description: s.description, domain: s.domain ?? '', username: '', existingUsername: s.username, password: '', value: '' })}>修改</button>
                <button className="btn-danger text-xs" onClick={() => remove(s)}>删除</button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
