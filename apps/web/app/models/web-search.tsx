'use client';
import { useEffect, useState } from 'react';
import { api, type WebSearchStatus } from '@/lib/api';
import { Dialog } from '@/components/dialog';
import { Toggle } from '@/components/settings-ui';
import { useDeleteConfirmation } from '@/components/delete-confirmation';

export function WebSearchTab({ isAdmin }: { isAdmin: boolean }) {
  const [status, setStatus] = useState<WebSearchStatus | null>(null);
  const [editing, setEditing] = useState(false);
  const [key, setKey] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const confirmDelete = useDeleteConfirmation();
  const load = () => api<WebSearchStatus>('/api/settings/web-search').then(setStatus).catch((e) => setError(e.message));
  useEffect(() => { load(); }, []);
  function edit() { setKey(''); setEnabled(status?.configured ? status.enabled : true); setNote(''); setError(''); setEditing(true); }
  async function submit(test: boolean) {
    setBusy(true); setError(''); setNote('');
    try {
      if (test) {
        const r = await api<{ latencyMs: number }>('/api/settings/web-search/test', { method: 'POST', body: { apiKey: key || undefined } });
        setNote(`连接正常 · ${r.latencyMs} 毫秒`);
      } else {
        setStatus(await api<WebSearchStatus>('/api/settings/web-search', { method: 'PUT', body: { provider: 'tavily', apiKey: key || undefined, enabled } }));
        setKey(''); setEditing(false); setNote('已保存联网搜索配置');
      }
    } catch (e: any) { setError(e.message); }
    finally { setBusy(false); }
  }
  async function remove() {
    if (!await confirmDelete({ title: '移除联网搜索？', description: '团队的模型 Bot 将无法使用这项搜索和网页读取服务。' })) return;
    setBusy(true); setError(''); setNote('');
    try { await api('/api/settings/web-search', { method: 'DELETE' }); await load(); }
    catch (e: any) { setError(e.message); }
    finally { setBusy(false); }
  }
  const feedback = <>{error && <p role="alert" className="text-sm text-err">{error}</p>}{note && <p role="status" className="text-sm text-accent">{note}</p>}</>;
  return <>
    {!editing && feedback}
    {!status ? <p className="text-sm text-muted">{error ? '未能加载联网搜索配置' : '加载中…'}{error && <button className="ml-2 underline" onClick={load}>重试</button>}</p> : <section className="card p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div><div className="flex items-center gap-2"><h2 className="font-semibold">Tavily</h2><span className={`rounded-full px-2 py-0.5 text-xs ${status.configured && status.enabled ? 'bg-accent-soft text-accent' : 'bg-hover text-muted'}`}>{!status.configured ? '未配置' : status.enabled ? '已开启' : '已关闭'}</span></div><p className="mt-1 text-xs text-muted">网页搜索 · 正文读取 · 团队共用</p></div>
        {isAdmin && <button className="btn" disabled={busy} onClick={edit}>{status.configured ? '管理' : '配置'}</button>}
      </div>
      {!isAdmin && !status.configured && <p className="mt-3 text-xs text-muted">请联系管理员配置</p>}
      {isAdmin && status.configured && <div className="mt-3 border-t border-line pt-3"><button className="text-xs text-muted hover:text-err" disabled={busy} onClick={remove}>移除配置</button></div>}
    </section>}
    {editing && <Dialog title="联网搜索 · Tavily" className="max-w-md" onClose={() => { setKey(''); setEditing(false); setError(''); setNote(''); }} busy={busy} footer={<><button className="btn" title="测试将使用 Tavily 账户额度" disabled={busy || (!key.trim() && !status?.configured)} onClick={() => submit(true)}>测试连接</button><button className="btn-primary" disabled={busy || (!key.trim() && !status?.configured)} onClick={() => submit(false)}>{busy ? '处理中…' : '保存'}</button></>}>
      <div className="space-y-4">
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-3"><label htmlFor="web-search-key" className="text-sm font-medium">API Key</label><a className="text-xs text-accent hover:underline" href="https://app.tavily.com" target="_blank" rel="noreferrer">获取密钥 ↗</a></div>
          <input id="web-search-key" data-dialog-focus className="input" type="password" autoComplete="new-password" value={key} placeholder={status?.configured ? '已保存，留空沿用' : 'tvly-…'} onChange={(e) => setKey(e.target.value)} disabled={busy} />
        </div>
        <fieldset disabled={busy} className="disabled:opacity-60"><Toggle title="团队启用" checked={enabled} onChange={setEnabled} /></fieldset>
        <p className="text-xs text-muted">密钥加密保存 · 查询使用 Tavily 账户额度</p>
        {feedback}
      </div>
    </Dialog>}
  </>;
}
