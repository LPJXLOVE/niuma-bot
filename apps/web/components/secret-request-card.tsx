'use client';
import { useState } from 'react';
import { KeyIcon } from '@/components/icons';
import { api, type SecretRequest } from '@/lib/api';

const KIND_LABEL: Record<SecretRequest['kind'], string> = {
  token: 'API 密钥 / 令牌',
  login: '网站登录凭据',
  note: '敏感信息',
};

export function SecretRequestCard({ request }: { request: SecretRequest }) {
  const [sent, setSent] = useState<SecretRequest>();
  const current = sent ?? request;
  const [mode, setMode] = useState<'value' | 'op'>('value');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [value, setValue] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [error, setError] = useState('');

  const opCandidate = current.kind === 'login' ? password : value;

  async function testOp() {
    const ref = opCandidate.trim();
    if (!ref) return;
    setTesting(true);
    setTestMsg(null);
    setError('');
    try {
      const res = await api<{ ok: boolean; masked?: string; error?: string }>('/api/secrets/test-op', {
        method: 'POST',
        body: { ref },
      });
      setTestMsg({ ok: true, text: `读取成功（${res.masked ?? '***'}）` });
    } catch (e: any) {
      setTestMsg({ ok: false, text: e?.message || '读取失败' });
    } finally {
      setTesting(false);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting || current.status !== 'pending') return;
    setError('');
    setSubmitting(true);
    try {
      const body =
        current.kind === 'login'
          ? { username: username.trim() || undefined, password: password.trim() }
          : { value: value.trim() };
      const res = await api<SecretRequest>(`/api/secret-requests/${current.id}/submit`, { method: 'POST', body });
      setSent(res);
      setPassword('');
      setValue('');
    } catch (err: any) {
      setError(err?.message || '保存失败，请重试');
    } finally {
      setSubmitting(false);
    }
  }

  async function deny() {
    if (submitting || current.status !== 'pending') return;
    setError('');
    setSubmitting(true);
    try {
      const res = await api<SecretRequest>(`/api/secret-requests/${current.id}/deny`, { method: 'POST' });
      setSent(res);
    } catch (err: any) {
      setError(err?.message || '操作失败');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="my-2 rounded-2xl border border-line bg-panel p-4 shadow-soft">
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
          <KeyIcon className="size-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-sm font-semibold">{current.title}</span>
            <span className="rounded-full bg-hover px-2 py-0.5 font-mono text-[11px] text-muted">{current.name}</span>
            <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] text-muted">{KIND_LABEL[current.kind]}</span>
          </div>
          <p className="mt-1 text-xs text-muted">{current.reason}</p>
        </div>
      </div>

      {current.status === 'approved' && (
        <div className="mt-3 rounded-xl bg-ok/10 px-3 py-2 text-xs text-ok">
          已安全保存到团队保险箱（<span className="font-mono">{current.savedAs ?? current.name}</span>
          {current.isOpRef ? ` · 1Password 引用 ${current.opRefPreview ?? ''}` : ''}），明文未进入对话历史。
        </div>
      )}

      {current.status === 'denied' && (
        <div className="mt-3 rounded-xl bg-hover px-3 py-2 text-xs text-muted">已拒绝提供该凭据。</div>
      )}

      {current.status === 'expired' && (
        <div className="mt-3 rounded-xl bg-hover px-3 py-2 text-xs text-muted">该凭据请求已过期。</div>
      )}

      {current.status === 'pending' && (
        <form onSubmit={submit} className="mt-3 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex gap-1 rounded-full bg-hover p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => { setMode('value'); setTestMsg(null); }}
                className={`rounded-full px-2.5 py-0.5 transition ${mode === 'value' ? 'bg-panel font-medium text-fg shadow-soft' : 'text-muted hover:text-fg'}`}
              >
                直接输入
              </button>
              <button
                type="button"
                onClick={() => { setMode('op'); setTestMsg(null); }}
                className={`rounded-full px-2.5 py-0.5 transition ${mode === 'op' ? 'bg-panel font-medium text-fg shadow-soft' : 'text-muted hover:text-fg'}`}
              >
                1Password 引用 (op://)
              </button>
            </div>
            <span className="text-[11px] text-muted">明文加密入库，不会进入对话上下文</span>
          </div>

          {current.kind === 'login' && (
            <div className="space-y-2">
              <input
                className="input h-9 text-xs"
                placeholder="用户名 / 邮箱（或 op://vault/item/username）"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoComplete="off"
              />
              <div className="flex gap-2">
                <input
                  className="input h-9 flex-1 font-mono text-xs"
                  type={mode === 'op' ? 'text' : 'password'}
                  placeholder={mode === 'op' ? 'op://Private/GitHub/password' : '输入密码'}
                  value={password}
                  onChange={(e) => { setPassword(e.target.value); setTestMsg(null); }}
                  autoComplete="new-password"
                />
                {mode === 'op' && (
                  <button
                    type="button"
                    disabled={testing || !password.trim()}
                    onClick={testOp}
                    className="btn-ghost h-9 shrink-0 px-3 text-xs"
                  >
                    {testing ? '测试中…' : '测试读取'}
                  </button>
                )}
              </div>
            </div>
          )}

          {current.kind !== 'login' && (
            <div className="flex gap-2">
              <input
                className="input h-9 flex-1 font-mono text-xs"
                type={mode === 'op' ? 'text' : 'password'}
                placeholder={mode === 'op' ? 'op://Private/Stripe/api_key' : '输入 API Key / 令牌内容'}
                value={value}
                onChange={(e) => { setValue(e.target.value); setTestMsg(null); }}
                autoComplete="off"
              />
              {mode === 'op' && (
                <button
                  type="button"
                  disabled={testing || !value.trim()}
                  onClick={testOp}
                  className="btn-ghost h-9 shrink-0 px-3 text-xs"
                >
                  {testing ? '测试中…' : '测试读取'}
                </button>
              )}
            </div>
          )}

          {testMsg && (
            <div className={`text-xs ${testMsg.ok ? 'text-ok' : 'text-err'}`}>{testMsg.text}</div>
          )}
          {error && <div className="text-xs text-err">{error}</div>}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button type="button" disabled={submitting} onClick={deny} className="btn-ghost h-8 px-3 text-xs">
              拒绝
            </button>
            <button type="submit" disabled={submitting} className="btn-primary h-8 px-3.5 text-xs">
              {submitting ? '保存中…' : '安全保存并继续'}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
