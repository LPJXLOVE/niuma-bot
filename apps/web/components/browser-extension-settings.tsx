'use client';
import { useCallback, useEffect, useState } from 'react';
import { CopyButton } from '@/components/tool-card';
import { api } from '@/lib/api';

interface Ext { id: string; name: string; createdAt: number }

/** 团队设置 · 浏览器扩展：没有云电脑时，让 Bot 用你自己的 Chrome 上网。生成一次性配对码，在扩展弹窗里填入。 */
export function BrowserExtensionSettings() {
  const [exts, setExts] = useState<Ext[]>([]);
  const [online, setOnline] = useState(false);
  const [code, setCode] = useState<{ value: string; until: number } | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const [e, n] = await Promise.all([
      api<{ extensions: Ext[] }>('/api/nodes/extensions'),
      api<{ nodes: { kind?: string }[] }>('/api/nodes'),
    ]);
    setExts(e.extensions);
    setOnline(n.nodes.some((x) => x.kind === 'browser'));
  }, []);
  useEffect(() => { void load().catch(() => {}); }, [load]);
  // 配对码有效期内轮询，扩展连上后自动刷新
  useEffect(() => {
    if (!code) return;
    const t = setInterval(() => { void load().catch(() => {}); if (Date.now() > code.until) setCode(null); }, 3000);
    return () => clearInterval(t);
  }, [code, load]);

  async function pair() {
    setError('');
    try {
      const r = await api<{ code: string; expiresInSec: number }>('/api/nodes/pair-code', { method: 'POST', body: {} });
      setCode({ value: r.code, until: Date.now() + r.expiresInSec * 1000 });
    } catch (e: any) { setError(e.message); }
  }
  async function revoke(id: string) {
    await api(`/api/nodes/extensions/${id}`, { method: 'DELETE' });
    await load();
  }

  return (
    <div className="card space-y-4 p-4 sm:p-5">
      <div>
        <div className="flex items-center gap-2 text-sm font-medium">
          浏览器扩展
          <span className="flex items-center gap-1.5 text-xs font-normal text-muted"><span className={`size-2 rounded-full ${online ? 'bg-ok' : 'bg-muted/40'}`} />{online ? '已连接' : '未连接'}</span>
        </div>
        <p className="mt-1 text-xs text-muted">
          没有云电脑时，Bot 可以在你自己的 Chrome 里上网，用你已经登录的账号和你自己的网络。
          扩展默认没有任何网站的访问权限，要访问哪个网站，会请你在扩展里逐个点「允许」；Bot 只在「Niuma Bot」标签组里操作，不会碰你正在看的其他标签页。
          有云电脑时仍然优先用云电脑。
        </p>
      </div>

      <ol className="list-decimal space-y-1 pl-5 text-xs text-muted">
        <li>在 Chrome 打开 <code>chrome://extensions</code>，开启「开发者模式」，点「加载已解压的扩展程序」，选择仓库里的 <code>apps/extension</code> 文件夹。</li>
        <li>点下面的「生成配对码」，点开扩展图标，填入本服务器地址 <code>{typeof window === 'undefined' ? '' : window.location.origin}</code> 和配对码。</li>
      </ol>

      {code ? (
        <div className="flex items-center gap-3 rounded-xl bg-accent-soft px-4 py-3">
          <code className="text-lg font-semibold tracking-widest text-accent">{code.value}</code>
          <CopyButton text={code.value} />
          <span className="text-xs text-muted">10 分钟内有效，只能用一次</span>
        </div>
      ) : (
        <button type="button" className="btn-primary h-8 px-3 text-xs" onClick={pair}>生成配对码</button>
      )}
      {error && <div className="rounded-xl bg-err/10 px-3.5 py-2 text-xs text-err">{error}</div>}

      {exts.length > 0 && (
        <div className="divide-y divide-line overflow-hidden rounded-xl border border-line">
          {exts.map((x) => (
            <div key={x.id} className="flex items-center gap-3 px-4 py-2.5 text-sm">
              <span className="min-w-0 flex-1 truncate">{x.name}<span className="ml-2 text-xs text-muted">配对于 {new Date(x.createdAt).toLocaleDateString()}</span></span>
              <button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => revoke(x.id)}>撤销</button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
