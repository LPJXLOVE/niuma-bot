'use client';
import { useCallback, useEffect, useState } from 'react';
import { PageHeader } from '@/components/shell';
import { api } from '@/lib/api';

interface Item { name: string; type: 'dir' | 'file'; size: number; modified?: string }

const fmtSize = (n: number) => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`);

export default function FilesPage() {
  const [path, setPath] = useState('/workspace');
  const [items, setItems] = useState<Item[]>([]);
  const [preview, setPreview] = useState<{ path: string; content: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (p: string) => {
    setLoading(true);
    setError(null);
    try {
      const r = await api<{ path: string; items: Item[] }>(`/api/workspace/files?path=${encodeURIComponent(p)}`);
      setPath(r.path);
      setItems(r.items.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1)));
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load('/workspace'); }, [load]);

  async function open(it: Item) {
    const full = `${path.replace(/\/$/, '')}/${it.name}`;
    if (it.type === 'dir') return load(full);
    if (it.size > 2 * 1024 * 1024 || /\.(png|jpe?g|gif|pdf|zip|gz)$/i.test(it.name)) {
      setPreview({ path: full, content: '（二进制或过大的文件，暂不支持预览）' });
      return;
    }
    try {
      const r = await api<{ content: string }>(`/api/workspace/file?path=${encodeURIComponent(full)}`);
      setPreview({ path: full, content: r.content });
    } catch (e: any) {
      setError(e.message);
    }
  }

  const parent = path.split('/').slice(0, -1).join('/') || '/';

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title="云电脑文件" />
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-4xl space-y-4 px-4 py-6">
        <div>
          <h1 className="text-xl font-semibold">云电脑文件</h1>
          <p className="text-muted">所有 Bot 共享的工作目录。Bot 生成的报告、脚本、截图都在这里。</p>
        </div>
        <div className="flex items-center gap-2">
          <button className="btn" onClick={() => load(parent)} disabled={path === '/'}>↑ 上一级</button>
          <code className="min-w-0 flex-1 truncate rounded bg-code px-2 py-1.5 text-xs">{path}</code>
          <button className="btn" onClick={() => load(path)}>刷新</button>
        </div>
        {error && <div className="text-err">{error.includes('sandbox') || error.includes('fetch') ? `执行环境未就绪：${error}` : error}</div>}
        <div className="card divide-y divide-line">
          {loading && <div className="p-3 text-muted">加载中…（首次访问会启动云电脑，需要几秒）</div>}
          {!loading && items.length === 0 && <div className="p-3 text-muted">空目录</div>}
          {items.map((it) => (
            <button key={it.name} onClick={() => open(it)} className="flex w-full items-center gap-3 px-3 py-2 text-left hover:bg-bg">
              <span>{it.type === 'dir' ? '📁' : '📄'}</span>
              <span className="min-w-0 flex-1 truncate">{it.name}</span>
              <span className="hidden text-xs text-muted sm:block">{it.modified ? new Date(it.modified).toLocaleString('zh-CN') : ''}</span>
              <span className="w-20 text-right text-xs text-muted">{it.type === 'file' ? fmtSize(it.size) : ''}</span>
            </button>
          ))}
        </div>
        {preview && (
          <div className="card">
            <div className="flex items-center justify-between border-b border-line px-3 py-2">
              <code className="truncate text-xs">{preview.path}</code>
              <button className="text-muted" onClick={() => setPreview(null)}>关闭</button>
            </div>
            <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap p-3 font-mono text-xs">{preview.content}</pre>
          </div>
        )}
      </div>
    </div>
    </div>
  );
}
