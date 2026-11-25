'use client';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { AssetTabs } from '@/components/asset-tabs';
import { PageHeader } from '@/components/shell';
import { api, groupTopicHref } from '@/lib/api';

interface FileSource {
  artifactId: string;
  botId: string | null;
  botName: string | null;
  botAvatar: string | null;
  conversationId: string | null;
  conversationKind: string | null;
  rootGroupId: string | null;
  groupTitle: string | null;
  conversationTitle: string | null;
  updatedAt: string;
}

interface Item {
  name: string;
  type: 'dir' | 'file';
  size: number;
  modified?: string;
  source?: FileSource;
  groupProject?: { id: string; title: string };
}

const fmtSize = (n: number) => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`);

function sourceHref(s?: FileSource): string | null {
  if (!s?.conversationId) return null;
  if (s.conversationKind === 'group') return groupTopicHref(s.rootGroupId || s.conversationId, s.conversationId);
  return s.botId ? `/b/${s.botId}?c=${s.conversationId}` : null;
}

export default function FilesPage() {
  return (
    <Suspense>
      <FilesBrowser />
    </Suspense>
  );
}

function FilesBrowser() {
  const searchParams = useSearchParams();
  const initialPath = searchParams.get('path') || '/workspace';
  const selectPath = searchParams.get('select') || '';
  const autoOpenedRef = useRef(false);

  const [path, setPath] = useState(initialPath);
  const [items, setItems] = useState<Item[]>([]);
  const [preview, setPreview] = useState<{ path: string; content: string; source?: FileSource } | null>(null);
  const [htmlMode, setHtmlMode] = useState<'render' | 'source'>('render');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const openFile = useCallback(async (full: string, it: Item) => {
    const isHtml = /\.html?$/i.test(it.name);
    const maxBytes = isHtml ? 20 * 1024 * 1024 : 2 * 1024 * 1024;
    if (it.size > maxBytes || /\.(png|jpe?g|gif|webp|mp4|mov|webm|mp3|wav|pdf|zip|gz)$/i.test(it.name)) {
      setPreview({ path: full, content: '（二进制或过大的文件，暂不支持文本预览）', source: it.source });
      return;
    }
    try {
      const r = await api<{ content: string }>(`/api/workspace/file?path=${encodeURIComponent(full)}`);
      setPreview({ path: full, content: r.content, source: it.source });
    } catch (e: any) {
      setError(e.message);
    }
  }, []);

  const load = useCallback(async (p: string) => {
    setLoading(true);
    setError(null);
    try {
      const r = await api<{ path: string; items: Item[] }>(`/api/workspace/files?path=${encodeURIComponent(p)}`);
      setPath(r.path);
      const sorted = (Array.isArray(r.items) ? r.items : []).sort((a, b) =>
        a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1,
      );
      setItems(sorted);
      if (selectPath && !autoOpenedRef.current) {
        const base = r.path.replace(/\/$/, '');
        const hit = sorted.find((it) => it.type === 'file' && `${base}/${it.name}` === selectPath);
        if (hit) {
          autoOpenedRef.current = true;
          void openFile(selectPath, hit);
        }
      }
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, [openFile, selectPath]);

  useEffect(() => {
    void load(initialPath);
  }, [initialPath, load]);

  async function open(it: Item) {
    const full = `${path.replace(/\/$/, '')}/${it.name}`;
    if (it.type === 'dir') return load(full);
    return openFile(full, it);
  }

  const parent = path.split('/').slice(0, -1).join('/') || '/';
  const previewHref = sourceHref(preview?.source);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title="资产库" right={<AssetTabs />} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-4xl space-y-4 px-4 py-6">
          <div>
            <h1 className="text-xl font-semibold">云电脑文件</h1>
            <p className="text-muted">所有 Bot 与协作群共享的工作目录。已归档产出自动标注来源，可直接跳回原对话让 Bot 修改。</p>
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
            {items.map((it) => {
              const full = `${path.replace(/\/$/, '')}/${it.name}`;
              const highlighted = selectPath === full || preview?.path === full;
              const href = sourceHref(it.source);
              return (
                <div
                  key={it.name}
                  className={`flex items-center gap-2 px-3 py-2 transition hover:bg-bg ${highlighted ? 'bg-accent-soft/40' : ''}`}
                >
                  <button type="button" onClick={() => void open(it)} className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
                    <span>{it.type === 'dir' ? '📁' : '📄'}</span>
                    <span className="min-w-0 flex-1 truncate">{it.name}</span>
                  </button>
                  {it.groupProject && (
                    <Link
                      href={`/g/${it.groupProject.id}`}
                      className="shrink-0 rounded-full bg-accent-soft px-2 py-0.5 text-[11px] text-accent hover:brightness-95"
                      title={`协作群共享目录：${it.groupProject.title}`}
                    >
                      产线 · {it.groupProject.title}
                    </Link>
                  )}
                  {it.source && (
                    href ? (
                      <Link
                        href={href}
                        className="shrink-0 rounded-full bg-hover px-2 py-0.5 text-[11px] text-muted transition hover:text-accent"
                        title={`查看产出对话：${it.source.conversationTitle || ''}`}
                      >
                        {it.source.conversationKind === 'group' && it.source.groupTitle
                          ? `群 · ${it.source.groupTitle}`
                          : it.source.botName || '来源对话'}
                        {' →'}
                      </Link>
                    ) : (
                      <span className="shrink-0 rounded-full bg-hover px-2 py-0.5 text-[11px] text-muted">
                        {it.source.botName || '已归档'}
                      </span>
                    )
                  )}
                  <span className="hidden shrink-0 text-xs text-muted sm:block">
                    {it.modified ? new Date(it.modified).toLocaleString('zh-CN') : ''}
                  </span>
                  <span className="w-20 shrink-0 text-right text-xs text-muted">{it.type === 'file' ? fmtSize(it.size) : ''}</span>
                </div>
              );
            })}
          </div>
          {preview && (
            <div className="card overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-2">
                <code className="min-w-0 flex-1 truncate text-xs">{preview.path}</code>
                <div className="flex shrink-0 items-center gap-3 text-xs">
                  {/\.html?$/i.test(preview.path) && (
                    <div className="inline-flex rounded-full border border-line bg-bg p-0.5 text-[11px]">
                      <button
                        type="button"
                        onClick={() => setHtmlMode('render')}
                        className={`rounded-full px-2.5 py-0.5 transition ${htmlMode === 'render' ? 'bg-panel font-medium text-fg shadow-xs' : 'text-muted hover:text-fg'}`}
                      >
                        渲染预览
                      </button>
                      <button
                        type="button"
                        onClick={() => setHtmlMode('source')}
                        className={`rounded-full px-2.5 py-0.5 transition ${htmlMode === 'source' ? 'bg-panel font-medium text-fg shadow-xs' : 'text-muted hover:text-fg'}`}
                      >
                        源码
                      </button>
                    </div>
                  )}
                  {previewHref && (
                    <Link href={previewHref} className="font-medium text-accent hover:underline">
                      去原对话修改 →
                    </Link>
                  )}
                  <button className="text-muted hover:text-fg" onClick={() => setPreview(null)}>关闭</button>
                </div>
              </div>
              {/\.html?$/i.test(preview.path) && htmlMode === 'render' ? (
                <iframe
                  title={preview.path}
                  srcDoc={preview.content}
                  sandbox="allow-scripts"
                  referrerPolicy="no-referrer"
                  className="h-[65vh] w-full border-0 bg-white"
                />
              ) : (
                <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap p-3 font-mono text-xs">{preview.content}</pre>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
