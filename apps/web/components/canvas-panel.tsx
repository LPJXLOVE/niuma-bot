'use client';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { api, pageViewUrl, API_URL, type Artifact } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { chatMessages } from '@/lib/i18n/locales/chat';
import { ExternalIcon, XIcon } from './icons';

/** 对话旁边的 Canvas 面板：Bot 发布或修改页面后自动刷新；页面报错时可以一键让 Bot 修复 */
export const CanvasContext = createContext<{ openId: string | null; open: (id: string, opts?: { auto?: boolean }) => void }>({ openId: null, open: () => {} });
export const useCanvas = () => useContext(CanvasContext);

interface VersionRow { version: number; title: string; author: 'bot' | 'user'; note: string; createdAt: string }
interface Picked { tag: string; path: string; component: string | null; text: string; html: string; line: number | null; lineTag: string | null }
interface CanvasError { phase: 'compile' | 'runtime'; message: string; stack?: string }

export function CanvasPanel({ id, onClose, onSend, busy }: { id: string; onClose: () => void; onSend: (text: string) => void; busy: boolean }) {
  const { locale, isEn, t } = useI18n();
  const tc = useMessages(chatMessages);
  const [a, setA] = useState<Artifact | null>(null);
  const [versions, setVersions] = useState<VersionRow[]>([]);
  const [viewing, setViewing] = useState<number | null>(null); // 正在看的历史版本；null = 最新
  const [menu, setMenu] = useState(false);
  const [err, setErr] = useState<CanvasError | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  // 选择元素：点「选择」后在页面里点一块，再写想怎么改，一起发给 Bot
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [ask, setAsk] = useState('');
  const pickMode = useCallback((on: boolean) => {
    setSelecting(on);
    frame.current?.contentWindow?.postMessage({ source: 'openbot-canvas-parent', type: 'select', on }, '*');
  }, []);

  const load = useCallback(async () => {
    try {
      const next = await api<Artifact>(`/api/artifacts/${id}`);
      setA((cur) => {
        if (cur && cur.version !== next.version) { setViewing(null); setErr(null); setSelecting(false); setPicked(null); }
        return cur && cur.version === next.version && cur.title === next.title ? cur : next;
      });
      setFailed(null);
    } catch (e: any) { setFailed(e.message); }
  }, [id]);

  useEffect(() => { setA(null); setViewing(null); setErr(null); load(); }, [id, load]);
  // Bot 工作时页面可能被反复更新：打开着就定时看一下有没有新版本
  useEffect(() => {
    const t = setInterval(() => { if (!document.hidden) load(); }, busy ? 1500 : 6000);
    return () => clearInterval(t);
  }, [load, busy]);
  useEffect(() => { if (a) api<VersionRow[]>(`/api/artifacts/${id}/versions`).then(setVersions).catch(() => {}); }, [id, a?.version]); // eslint-disable-line react-hooks/exhaustive-deps

  // 沙箱里的页面通过 postMessage 报告错误、或让 Bot 做事
  useEffect(() => {
    function onMessage(e: MessageEvent) {
      if (e.source !== frame.current?.contentWindow) return;
      const d = e.data;
      if (d?.source === 'openbot-canvas' && d.type === 'error') setErr({ phase: d.phase, message: String(d.message).slice(0, 2000), stack: d.stack ? String(d.stack).slice(0, 1500) : undefined });
      if (d?.source === 'openbot-canvas' && d.type === 'ready') setErr(null);
      if (d?.source === 'openbot-canvas' && d.type === 'select') { setPicked(d.info); setSelecting(false); setAsk(''); }
      if (d?.source === 'openbot-canvas' && d.type === 'select-cancel') setSelecting(false);
      if (d?.type === 'openbot-canvas-ask' && typeof d.text === 'string') onSend(d.text);
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [onSend]);

  const latest = a?.version ?? 0;
  const src = viewing && viewing !== latest ? `${API_URL}/api/artifacts/${id}/versions/${viewing}/view` : pageViewUrl(id);

  async function restore(version: number) {
    setMenu(false);
    try { await api(`/api/artifacts/${id}/restore`, { method: 'POST', body: { version } }); setViewing(null); await load(); } catch (e: any) { setFailed(e.message); }
  }
  const fix = () => {
    if (!err) return;
    onSend(tc('canvas.fixPrompt', {
      title: a?.title ?? '',
      id,
      phase: err.phase === 'compile' ? tc('canvas.compileError') : tc('canvas.runtimeError'),
      message: err.message,
    }));
    setErr(null);
  };

  const sendEdit = () => {
    if (!picked || !ask.trim()) return;
    const tagSuffix = picked.component ? '' : (isEn ? ` (<${picked.tag}>)` : `（<${picked.tag}>）`);
    const where = [
      tc('canvas.editElement', { el: `${picked.path || `<${picked.tag}>`}${tagSuffix}` }),
      picked.text ? tc('canvas.editText', { text: picked.text.slice(0, 80) }) : '',
      picked.line ? tc('canvas.editLine', { tag: picked.lineTag ?? '', line: picked.line }) : '',
      !picked.path && !picked.text ? `HTML${isEn ? ': ' : '：'}${picked.html.slice(0, 160)}` : '',
    ].filter(Boolean).join('\n');
    onSend(tc('canvas.editPrompt', { title: a?.title ?? '', id, where, ask: ask.trim() }));
    setPicked(null);
    setAsk('');
  };
  const authorLabel = useMemo(() => ({ bot: 'Bot', user: tc('canvas.authorUser') }), [tc]);
  return (
    <div className="flex h-full min-h-0 flex-col bg-bg">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-line px-3">
        <span className="min-w-0 flex-1 truncate font-medium">{a?.title ?? 'Canvas'}</span>
        {a && (
          <div className="relative">
            <button className="btn text-xs" onClick={() => setMenu(!menu)} aria-expanded={menu}>
              {viewing && viewing !== latest ? tc('canvas.versionOld', { v: viewing }) : tc('canvas.version', { v: latest })} ▾
            </button>
            {menu && (
              <>
                <div className="fixed inset-0 z-30" onClick={() => setMenu(false)} />
                <div className="absolute top-9 right-0 z-40 max-h-80 w-64 overflow-auto rounded-2xl border border-line bg-panel p-1.5 shadow-soft">
                  {versions.map((v) => (
                    <div key={v.version} className={`group flex items-center gap-2 rounded-xl px-2.5 py-1.5 text-sm hover:bg-hover ${(viewing ?? latest) === v.version ? 'bg-active' : ''}`}>
                      <button className="min-w-0 flex-1 text-left" onClick={() => { setViewing(v.version === latest ? null : v.version); setErr(null); setMenu(false); }}>
                        <span className="block">{tc('canvas.version', { v: v.version })} <span className="text-xs text-muted">· {authorLabel[v.author]}{v.version === latest ? tc('canvas.latest') : ''}</span></span>
                        <span className="block truncate text-[11px] text-muted">{v.note || new Date(v.createdAt).toLocaleString(locale)}</span>
                      </button>
                      {v.version !== latest && <button className="shrink-0 rounded-lg px-2 py-0.5 text-xs text-accent opacity-0 hover:bg-accent-soft group-hover:opacity-100 focus:opacity-100" onClick={() => restore(v.version)}>{tc('canvas.restore')}</button>}
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        )}
        {a && !(viewing && viewing !== latest) && <button className={`btn text-xs ${selecting ? 'bg-accent-soft text-accent' : ''}`} onClick={() => { setPicked(null); pickMode(!selecting); }} title={tc('canvas.selectTooltip')} aria-pressed={selecting}>{selecting ? tc('canvas.selecting') : tc('canvas.selectElement')}</button>}
        <a className="icon-btn" href={pageViewUrl(id)} target="_blank" rel="noreferrer" title={tc('canvas.openNewWindow')} aria-label={tc('canvas.openNewWindow')}><ExternalIcon className="size-4" /></a>
        <button className="icon-btn" onClick={onClose} title={t('close')} aria-label={t('close')}><XIcon className="size-4" /></button>
      </div>
      {viewing && viewing !== latest && (
        <div className="flex items-center gap-2 border-b border-line bg-warn-soft px-3 py-1.5 text-xs text-warn">
          <span className="min-w-0 flex-1">{tc('canvas.viewingOld')}</span>
          <button className="underline" onClick={() => setViewing(null)}>{tc('canvas.backToLatest')}</button>
          <button className="font-medium underline" onClick={() => restore(viewing)}>{tc('canvas.restoreThis')}</button>
        </div>
      )}
      {err && (
        <div className="flex items-start gap-2 border-b border-line bg-err/10 px-3 py-2 text-sm">
          <span className="min-w-0 flex-1 text-err"><b>{err.phase === 'compile' ? tc('canvas.syntaxErrorTitle') : tc('canvas.runtimeErrorTitle')}</b><span className="mt-0.5 line-clamp-2 block text-xs break-words opacity-90">{err.message}</span></span>
          <button className="btn-primary shrink-0" onClick={fix} disabled={busy} title={busy ? tc('canvas.busyFixTitle') : undefined}>{tc('canvas.askBotToFix')}</button>
        </div>
      )}
      {failed && !a && <div className="p-4 text-sm text-err">{failed}</div>}
      {picked && (
        <div className="space-y-2 border-b border-line bg-accent-soft px-3 py-2.5 text-sm">
          <div className="flex items-start gap-2">
            <span className="min-w-0 flex-1"><b>{tc('canvas.selectedLabel')}</b><span className="break-words">{picked.path || `<${picked.tag}>`}</span>{picked.text && <span className="line-clamp-1 block text-xs text-muted">{isEn ? `"${picked.text}"` : `「${picked.text}」`}</span>}</span>
            <button className="icon-btn" onClick={() => setPicked(null)} aria-label={tc('canvas.cancelSelect')}><XIcon className="size-4" /></button>
          </div>
          <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); sendEdit(); }}>
            <input className="input min-w-0 flex-1 py-1.5" autoFocus value={ask} onChange={(e) => setAsk(e.target.value)} placeholder={tc('canvas.editPlaceholder')} />
            <button className="btn-primary shrink-0" disabled={!ask.trim() || busy}>{tc('canvas.sendToBot')}</button>
          </form>
        </div>
      )}
      {a && <iframe ref={frame} key={`${id}:${viewing ?? latest}`} src={src} sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals allow-downloads" title={a.title} className="min-h-0 w-full flex-1 border-0 bg-white" />}
    </div>
  );
}

/** 聊天里的 Canvas 卡片：点击在侧边打开；Bot 刚发布时自动打开 */
export function CanvasChip({ id, title, version, live }: { id: string; title: string; version?: number; live?: boolean }) {
  const tc = useMessages(chatMessages);
  const { openId, open } = useCanvas();
  const done = useRef(false);
  useEffect(() => {
    if (live && !done.current) { done.current = true; open(id, { auto: true }); }
  }, [live, id, open]);
  const active = openId === id;
  return (
    <button onClick={() => open(id)} className={`flex w-full max-w-md items-center gap-3 rounded-2xl border px-3 py-2.5 text-left transition hover:shadow-soft ${active ? 'border-accent bg-accent-soft' : 'border-line bg-panel'}`}>
      <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-base">📊</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">{title}</span>
        <span className="block text-[11px] text-muted">Canvas{version && version > 1 ? tc('canvas.chipVersion', { v: version }) : ''} · {active ? tc('canvas.openedInSide') : tc('canvas.clickToOpenSide')}</span>
      </span>
    </button>
  );
}
