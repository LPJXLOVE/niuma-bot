'use client';
import { useEffect, useMemo, useState } from 'react';
import { api } from '@/lib/api';

interface BrowserInfo { id: string; name: string; profiles: { id: string; name: string }[] }
interface Site { site: string; cookies: number }

/** 从本机浏览器导入登录状态：选网站 → 解密（macOS 会弹窗请你授权）→ 写进云电脑的浏览器 */
export function ChromeImport() {
  const [browsers, setBrowsers] = useState<BrowserInfo[] | null>(null);
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState('');
  const [sites, setSites] = useState<Site[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    api<BrowserInfo[]>('/api/chrome-import/profiles').then((b) => {
      setBrowsers(b);
      const first = b[0]?.profiles[0];
      if (first) setChoice(`${b[0].id}::${first.id}`);
    }).catch(() => setBrowsers([]));
  }, []);

  const [browser, profile] = choice.split('::');
  useEffect(() => {
    if (!open || !choice) return;
    setSites(null);
    setPicked(new Set());
    api<Site[]>('/api/chrome-import/sites', { method: 'POST', body: { browser, profile } }).then(setSites).catch((e) => setMsg({ ok: false, text: e.message }));
  }, [open, choice, browser, profile]);

  const shown = useMemo(() => (sites ?? []).filter((s) => !q || s.site.includes(q.trim().toLowerCase())).slice(0, 80), [sites, q]);

  async function run() {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ sites: number; added: number; failed: number }>('/api/chrome-import', { method: 'POST', body: { browser, profile, sites: [...picked] } });
      setMsg({ ok: true, text: `已导入 ${r.sites} 个网站的登录状态（${r.added} 条${r.failed ? `，${r.failed} 条没能导入` : ''}）。云电脑里的 Bot 现在可以直接用这些网站了。` });
      setPicked(new Set());
    } catch (e: any) {
      setMsg({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  }

  if (!browsers?.length) return null;
  return (
    <div className="card p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-sm font-medium">同步本机浏览器登录态</div>
          <div className="mt-0.5 text-xs text-muted">将 {browsers.map((b) => b.name).join(' / ')} 中已登录的网站直接同步到云电脑，免重复登录</div>
        </div>
        {!open && <button className="btn h-8 shrink-0 px-3 text-xs" onClick={() => setOpen(true)}>选择网站</button>}
      </div>
      {open && (
        <div className="mt-3 space-y-3">
          <div className="flex flex-wrap gap-2">
            <select className="input w-auto" value={choice} onChange={(e) => setChoice(e.target.value)}>
              {browsers.flatMap((b) => b.profiles.map((p) => <option key={`${b.id}::${p.id}`} value={`${b.id}::${p.id}`}>{b.name} · {p.name}</option>))}
            </select>
            <input className="input min-w-40 flex-1" placeholder="搜索网站" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          {!sites ? (
            <div className="text-sm text-muted">读取中…</div>
          ) : (
            <div className="max-h-72 overflow-y-auto rounded-xl border border-line">
              {shown.map((s) => (
                <label key={s.site} className="flex cursor-pointer items-center gap-2.5 border-b border-line px-3 py-2 text-sm last:border-0 hover:bg-hover">
                  <input type="checkbox" checked={picked.has(s.site)} onChange={(e) => { const n = new Set(picked); if (e.target.checked) n.add(s.site); else n.delete(s.site); setPicked(n); }} />
                  <span className="min-w-0 flex-1 truncate">{s.site}</span>
                  <span className="text-xs text-muted tabular-nums">{s.cookies}</span>
                </label>
              ))}
              {shown.length === 0 && <div className="p-3 text-sm text-muted">没有匹配的网站</div>}
            </div>
          )}
          <p className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn">导入后，团队里所有 Bot 都能以你的身份访问这些网站。只选需要的；银行、支付类网站建议不要导入。导入时 macOS 会弹窗请你授权读取浏览器的密钥。</p>
          {msg && <div className={`rounded-lg px-3 py-2 text-sm ${msg.ok ? 'bg-accent-soft text-accent' : 'bg-err/10 text-err'}`}>{msg.text}</div>}
          <div className="flex gap-2">
            <button className="btn-primary" disabled={!picked.size || busy} onClick={run}>{busy ? '导入中…（请留意系统弹窗）' : `导入 ${picked.size || ''} 个网站`}</button>
            <button className="btn" onClick={() => { setOpen(false); setMsg(null); }}>收起</button>
          </div>
        </div>
      )}
    </div>
  );
}
