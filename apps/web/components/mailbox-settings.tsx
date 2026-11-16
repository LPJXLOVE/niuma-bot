'use client';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';

interface Mailbox { configured: boolean; host?: string; port?: number; secure?: boolean; user?: string; folder?: string; lastCheckedAt?: string | null; lastError?: string | null; processed?: number }

const PRESETS = [
  { name: 'QQ 邮箱', host: 'imap.qq.com', port: 993 },
  { name: '163 邮箱', host: 'imap.163.com', port: 993 },
  { name: 'Gmail', host: 'imap.gmail.com', port: 993 },
  { name: 'Outlook', host: 'outlook.office365.com', port: 993 },
];

/** 邮件触发用的收件箱（IMAP） */
export function MailboxSettings({ embedded }: { embedded?: boolean } = {}) {
  const [mb, setMb] = useState<Mailbox | null>(null);
  const [f, setF] = useState({ host: '', port: 993, secure: true, user: '', password: '', folder: 'INBOX' });
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = () =>
    api<Mailbox>('/api/settings/mailbox').then((m) => {
      setMb(m);
      if (m.configured) setF({ host: m.host!, port: m.port!, secure: m.secure!, user: m.user!, password: '', folder: m.folder! });
    });
  useEffect(() => { load(); }, []);

  async function save() {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ messages: number }>('/api/settings/mailbox', { method: 'PUT', body: { ...f, password: f.password || undefined } });
      setMsg(`✅ 连接成功，收件箱里有 ${r.messages} 封邮件。之后收到的新邮件会触发对应的任务。`);
      setF({ ...f, password: '' });
      load();
    } catch (e: any) {
      setMsg(`❌ ${e.message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={embedded ? 'space-y-3' : 'card space-y-3 p-4'}>
      {!embedded && (
      <div>
        <div className="font-medium">📧 邮件触发</div>
        <p className="mt-0.5 text-xs text-muted">
          连接一个邮箱后，可以在 Bot 的「定时任务」里设置“收到某类邮件时自动处理”。建议用一个专门的邮箱，密码填授权码 / 应用专用密码（加密保存）。每分钟检查一次新邮件。
        </p>
      </div>
      )}
      <div className="flex flex-wrap gap-1.5">
        {PRESETS.map((p) => (
          <button key={p.name} className="btn text-xs" onClick={() => setF({ ...f, host: p.host, port: p.port, secure: true })}>{p.name}</button>
        ))}
      </div>
      <div className="grid gap-3 sm:grid-cols-[1fr_100px]">
        <label><span className="label">IMAP 服务器</span><input className="input" value={f.host} onChange={(e) => setF({ ...f, host: e.target.value })} placeholder="imap.qq.com" /></label>
        <label><span className="label">端口</span><input className="input" type="number" value={f.port} onChange={(e) => setF({ ...f, port: Number(e.target.value) })} /></label>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label><span className="label">邮箱账号</span><input className="input" autoComplete="off" value={f.user} onChange={(e) => setF({ ...f, user: e.target.value })} /></label>
        <label><span className="label">密码 / 授权码{mb?.configured && '（不填表示不修改）'}</span><input className="input" type="password" autoComplete="new-password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></label>
      </div>
      <div className="flex flex-wrap items-center gap-4">
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.secure} onChange={(e) => setF({ ...f, secure: e.target.checked })} /> SSL/TLS</label>
        <label className="flex items-center gap-2 text-sm">文件夹 <input className="input w-32 py-1" value={f.folder} onChange={(e) => setF({ ...f, folder: e.target.value })} /></label>
      </div>
      {msg && <div className="text-sm">{msg}</div>}
      {mb?.configured && (
        <div className="rounded-xl bg-hover px-3 py-2 text-xs text-muted">
          已连接 {mb.user} · 上次检查：{mb.lastCheckedAt ? new Date(mb.lastCheckedAt).toLocaleString('zh-CN') : '还没有'} · 已处理 {mb.processed ?? 0} 封
          {mb.lastError && <div className="mt-1 text-err">最近一次出错：{mb.lastError}</div>}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <button className="btn-primary" onClick={save} disabled={busy || !f.host || !f.user}>{busy ? '正在测试连接…' : mb?.configured ? '保存' : '测试并保存'}</button>
        {mb?.configured && (
          <>
            <button className="btn" onClick={async () => { await api('/api/settings/mailbox/check', { method: 'POST' }); setMsg('已开始检查，稍后刷新查看'); setTimeout(load, 3000); }}>立即检查</button>
            <button className="btn-danger" onClick={async () => { if (confirm('断开邮箱？邮件触发的任务将不再运行。')) { await api('/api/settings/mailbox', { method: 'DELETE' }); setMsg(null); load(); } }}>断开</button>
          </>
        )}
      </div>
    </div>
  );
}
