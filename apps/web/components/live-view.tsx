'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, wsBase, type BrowserProfile } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { chatMessages } from '@/lib/i18n/locales/chat';
import { RecordSkill } from './record-skill';
import { CopyIcon, ExpandIcon, MonitorIcon, RefreshIcon, ShrinkIcon, XIcon } from './icons';

type Status = 'connecting' | 'connected' | 'disconnected' | 'error';

interface BrowserSpace {
  owner: string;
  botName: string;
  profile: string;
  url: string;
  title: string;
  spaceWindow: boolean;
  isSubtask: boolean;
  tabs: number;
  lastUsedAt: number;
  active: boolean;
  focused: boolean;
}

interface BrowserVisualAction {
  seq: number;
  at: number;
  owner: string;
  profile: string;
  action: string;
  label: string;
  x: number;
  y: number;
}

function spaceHost(url: string, readyLabel: string): string {
  const raw = String(url ?? '').trim();
  if (!raw || raw === 'about:blank' || raw.startsWith('file://')) return readyLabel;
  try {
    const host = new URL(raw).hostname.replace(/^www\./i, '');
    return host || readyLabel;
  } catch {
    return raw.replace(/^https?:\/\//, '').slice(0, 28) || readyLabel;
  }
}

const XK_CONTROL_L = 0xffe3;
const XK_A = 0x0061;
const XK_C = 0x0063;
const XK_V = 0x0076;
const XK_X = 0x0078;

function sendCtrlKey(rfb: any, keysym: number, code: string) {
  if (!rfb?.sendKey) return;
  rfb.sendKey(XK_CONTROL_L, 'ControlLeft', true);
  rfb.sendKey(keysym, code, true);
  rfb.sendKey(keysym, code, false);
  rfb.sendKey(XK_CONTROL_L, 'ControlLeft', false);
}

export interface PickedElement {
  id: string;
  found: boolean;
  tag?: string;
  role?: string | null;
  text?: string;
  ariaLabel?: string | null;
  placeholder?: string | null;
  ref?: string | null;
  selector?: string;
  url?: string;
  pageTitle?: string;
  x: number;
  y: number;
  screenRect?: { x: number; y: number; width: number; height: number } | null;
}

export function pickedElementLabel(item: PickedElement, locale?: string): string {
  const text = (item.text || item.ariaLabel || item.placeholder || '').trim();
  if (text) return text;
  const en = locale?.startsWith('en');
  if (!item.found) return en ? `Point (${item.x}, ${item.y})` : `位置 (${item.x}, ${item.y})`;
  const tag = (item.tag || '').toLowerCase();
  const role = (item.role || '').toLowerCase();
  if (tag === 'button' || role === 'button') return en ? 'Button' : '按钮';
  if (tag === 'input' || tag === 'textarea' || role === 'textbox') return en ? 'Input' : '输入框';
  if (tag === 'a' || role === 'link') return en ? 'Link' : '链接';
  if (tag === 'img' || tag === 'svg') return en ? 'Image' : '图片';
  if (tag === 'select' || role === 'combobox') return en ? 'Dropdown' : '下拉框';
  return en ? 'Selected element' : '选中元素';
}

export function formatPickedElementPrompt(item: PickedElement): string {
  const parts: string[] = [];
  if (item.found) {
    const label = item.text || item.ariaLabel || item.placeholder || '';
    const tagPart = item.role ? `<${item.tag} role="${item.role}">` : `<${item.tag || 'element'}>`;
    parts.push(label ? `[页面元素] ${tagPart}「${label}」` : `[页面元素] ${tagPart}`);
    if (item.ref) parts.push(`ref: ${item.ref}`);
    if (item.selector) parts.push(`selector: ${item.selector}`);
  } else {
    parts.push(`[页面坐标] (${item.x}, ${item.y})`);
  }
  if (item.pageTitle || item.url) {
    parts.push(`页面: ${item.pageTitle || item.url}${item.pageTitle && item.url ? ` (${item.url})` : ''}`);
  }
  return parts.join(' | ');
}

/** 云电脑实时画面：可以只看，也可以接管鼠标键盘 */
export function LiveView({ onClose, control, onControlChange, banner, botId, onSkillSaved, onPickElement }: {
  onClose: () => void;
  control: boolean;
  onControlChange: (v: boolean) => void;
  banner?: React.ReactNode;
  /** 传了才显示「录制」：录好的技能存到这个 Bot */
  botId?: string;
  onSkillSaved?: () => void;
  /** 传了才显示准星图标：点击云电脑画面中的任意元素，高亮预览后作为 Chip 引用到聊天输入框 */
  onPickElement?: (el: PickedElement) => void;
}) {
  const { t, locale } = useI18n();
  const tc = useMessages(chatMessages);
  const screen = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 1280, height: 800 });
  const [full, setFull] = useState(false);
  const [waking, setWaking] = useState(false);
  const [profiles, setProfiles] = useState<BrowserProfile[]>([]);
  const [activeProfile, setActiveProfile] = useState<string>('default');
  const [spaces, setSpaces] = useState<BrowserSpace[]>([]);
  // 适应屏幕：整屏缩放显示；100%：原始大小，可拖动滚动（手机上操作更精确）
  const [fit, setFit] = useState(true);
  const rfbRef = useRef<any>(null);
  const [status, setStatus] = useState<Status>('connecting');
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [clipOpen, setClipOpen] = useState(false);
  const [clipText, setClipText] = useState('');
  const [clipNotice, setClipNotice] = useState<string | null>(null);
  const [clipBusy, setClipBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [pickBusy, setPickBusy] = useState(false);
  const [picked, setPicked] = useState<PickedElement | null>(null);
  const [ripples, setRipples] = useState<BrowserVisualAction[]>([]);
  const [actionPill, setActionPill] = useState<BrowserVisualAction | null>(null);
  const lastActionSeqRef = useRef(0);
  const actionPillTimerRef = useRef<number | null>(null);

  const flashNotice = useCallback((msg: string) => {
    setClipNotice(msg);
    window.setTimeout(() => setClipNotice((cur) => (cur === msg ? null : cur)), 2000);
  }, []);

  useEffect(() => {
    if (!picking) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setPicking(false);
        setPicked(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [picking]);

  const handlePickClick = useCallback(async (e: React.MouseEvent<HTMLDivElement>) => {
    if (!onPickElement || pickBusy) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const relX = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const relY = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    const x = Math.round(relX * size.width);
    const y = Math.round(relY * size.height);
    setPickBusy(true);
    try {
      const res = await api<{
        found?: boolean;
        tag?: string;
        role?: string | null;
        text?: string;
        ariaLabel?: string | null;
        placeholder?: string | null;
        ref?: string | null;
        selector?: string;
        url?: string;
        pageTitle?: string;
        screenRect?: { x: number; y: number; width: number; height: number } | null;
      }>('/api/sandbox/pick-element', {
        method: 'POST',
        body: { x, y, profile: activeProfile },
      });
      setPicked({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        found: Boolean(res?.found),
        tag: res?.tag,
        role: res?.role,
        text: res?.text,
        ariaLabel: res?.ariaLabel,
        placeholder: res?.placeholder,
        ref: res?.ref,
        selector: res?.selector,
        url: res?.url,
        pageTitle: res?.pageTitle,
        screenRect: res?.screenRect ?? null,
        x,
        y,
      });
    } catch {
      flashNotice(tc('live.pickFailed'));
    } finally {
      setPickBusy(false);
    }
  }, [activeProfile, flashNotice, onPickElement, pickBusy, size.height, size.width, tc]);

  const pushToRemote = useCallback(async (text: string) => {
    try {
      const res = await api<{ ok?: boolean; unavailable?: boolean }>('/api/sandbox/clipboard', { method: 'POST', body: { text } });
      if (res?.unavailable || res?.ok === false) {
        rfbRef.current?.clipboardPasteFrom?.(text);
      }
    } catch {
      rfbRef.current?.clipboardPasteFrom?.(text);
    }
  }, []);

  const pullFromRemote = useCallback(async (showFeedback = false) => {
    try {
      const res = await api<{ text?: string }>('/api/sandbox/clipboard');
      const text = res?.text ?? '';
      if (text) {
        setClipText(text);
        await navigator.clipboard?.writeText(text).catch(() => {});
        if (showFeedback) flashNotice(tc('live.clipboardCopied'));
      } else if (showFeedback) {
        flashNotice(tc('live.clipboardEmpty'));
      }
      return text;
    } catch {
      return '';
    }
  }, [flashNotice, tc]);

  useEffect(() => {
    api<BrowserProfile[]>('/api/sandbox/browser-profiles').then(setProfiles).catch(() => {});
  }, []);

  const refreshSpaces = useCallback(async (profileId?: string) => {
    const target = profileId ?? activeProfile;
    try {
      const since = lastActionSeqRef.current;
      const res = await api<{ spaces?: BrowserSpace[]; actions?: BrowserVisualAction[] }>(
        `/api/sandbox/spaces?profile=${encodeURIComponent(target)}&since=${since}`,
      );
      if (Array.isArray(res?.spaces)) setSpaces(res.spaces);
      if (Array.isArray(res?.actions) && res.actions.length > 0) {
        const maxSeq = res.actions.reduce((m, a) => Math.max(m, a.seq), since);
        lastActionSeqRef.current = maxSeq;
        if (!control) {
          const focused = res.spaces?.find((s) => s.focused)?.owner;
          const visible = focused ? res.actions.filter((a) => !a.owner || a.owner === focused) : res.actions;
          if (visible.length > 0) {
            const latest = visible[visible.length - 1];
            setRipples((prev) => [...prev.slice(-4), latest]);
            window.setTimeout(() => {
              setRipples((prev) => prev.filter((r) => r.seq !== latest.seq));
            }, 750);
            setActionPill(latest);
            if (actionPillTimerRef.current) window.clearTimeout(actionPillTimerRef.current);
            actionPillTimerRef.current = window.setTimeout(() => setActionPill(null), 2200);
          }
        }
      }
    } catch {}
  }, [activeProfile, control]);

  useEffect(() => {
    if (status !== 'connected') return;
    void refreshSpaces();
    const timer = window.setInterval(() => void refreshSpaces(), control ? 3000 : 1200);
    return () => window.clearInterval(timer);
  }, [status, control, refreshSpaces]);

  useEffect(() => {
    if (control) {
      setRipples([]);
      setActionPill(null);
    }
  }, [control]);

  useEffect(() => {
    let cancelled = false;
    setStatus('connecting');
    setError(null);
    (async () => {
      try {
        const info = await api<{ wsPath: string; password: string; width: number; height: number }>('/api/sandbox/vnc');
        setSize({ width: info.width, height: info.height });
        // 确保浏览器开着（刚开机或被关掉时画面会是空的），并切到这个 Bot 绑定的身份窗口
        api<{ profile?: string }>('/api/sandbox/wake', { method: 'POST', body: botId ? { botId } : {} })
          .then((r) => { if (!cancelled && r?.profile) setActiveProfile(r.profile); })
          .catch(() => {});
        const { default: RFB } = await import('@novnc/novnc');
        if (cancelled || !screen.current) return;
        const url = wsBase() + info.wsPath;
        const rfb = new RFB(screen.current, url, { credentials: { password: info.password }, shared: true });
        rfb.scaleViewport = fit;
        rfb.background = 'transparent';
        rfb.viewOnly = !control;
        rfb.addEventListener('connect', () => setStatus('connected'));
        rfb.addEventListener('disconnect', (e: any) => setStatus(e.detail?.clean ? 'disconnected' : 'error'));
        rfb.addEventListener('securityfailure', () => {
          setStatus('error');
          setError(tc('live.authFailed'));
        });
        rfb.addEventListener('clipboard', (e: any) => {
          const text = typeof e?.detail?.text === 'string' ? e.detail.text : '';
          if (!text) return;
          setClipText(text);
          navigator.clipboard?.writeText(text).catch(() => {});
        });
        rfbRef.current = rfb;
      } catch (e: any) {
        if (!cancelled) {
          setStatus('error');
          setError(e.message);
        }
      }
    })();
    return () => {
      cancelled = true;
      rfbRef.current?.disconnect();
      rfbRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  useEffect(() => {
    if (!rfbRef.current) return;
    rfbRef.current.viewOnly = !control;
    if (control) rfbRef.current.focus();
  }, [control]);

  useEffect(() => {
    if (rfbRef.current) rfbRef.current.scaleViewport = fit;
  }, [fit]);

  // 接管状态下打通双向复制粘贴，并兼容 macOS Cmd+C/V/X/A → Linux Ctrl+C/V/X/A
  useEffect(() => {
    const el = screen.current;
    if (!el || !control || status !== 'connected') return;
    const isMac = /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent);
    let pullTimer: number | null = null;

    const schedulePull = () => {
      if (pullTimer) window.clearTimeout(pullTimer);
      pullTimer = window.setTimeout(() => { void pullFromRemote(false); }, 150);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const rfb = rfbRef.current;
      if (!rfb || e.altKey) return;
      const key = e.key.toLowerCase();
      const mod = isMac ? (e.metaKey && !e.ctrlKey) : (e.ctrlKey && !e.metaKey);
      if (!mod) return;

      if (key === 'v') {
        e.preventDefault();
        e.stopPropagation();
        (async () => {
          let text = '';
          try { text = await navigator.clipboard?.readText() ?? ''; } catch {}
          if (text) await pushToRemote(text);
          sendCtrlKey(rfb, XK_V, 'KeyV');
        })();
        return;
      }
      if (key === 'c' || key === 'x') {
        if (isMac) {
          e.preventDefault();
          e.stopPropagation();
          sendCtrlKey(rfb, key === 'c' ? XK_C : XK_X, key === 'c' ? 'KeyC' : 'KeyX');
        }
        schedulePull();
        return;
      }
      if (key === 'a' && isMac) {
        e.preventDefault();
        e.stopPropagation();
        sendCtrlKey(rfb, XK_A, 'KeyA');
      }
    };

    const onPaste = (e: ClipboardEvent) => {
      const rfb = rfbRef.current;
      const text = e.clipboardData?.getData('text/plain') ?? '';
      if (!rfb || !text) return;
      e.preventDefault();
      e.stopPropagation();
      void pushToRemote(text).then(() => sendCtrlKey(rfb, XK_V, 'KeyV'));
    };

    el.addEventListener('keydown', onKeyDown, true);
    el.addEventListener('paste', onPaste, true);
    return () => {
      el.removeEventListener('keydown', onKeyDown, true);
      el.removeEventListener('paste', onPaste, true);
      if (pullTimer) window.clearTimeout(pullTimer);
    };
  }, [control, status, pushToRemote, pullFromRemote]);

  useEffect(() => {
    const onChange = () => setFull(document.fullscreenElement === root.current);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  const toggleFull = () => void (document.fullscreenElement ? document.exitFullscreen() : root.current?.requestFullscreen())?.catch(() => {});
  const wake = async (profileOverride?: string) => {
    const target = profileOverride ?? activeProfile;
    setWaking(true);
    await api<{ profile?: string }>('/api/sandbox/wake', {
      method: 'POST',
      body: { ...(botId && !profileOverride ? { botId } : {}), profile: target },
    })
      .then((r) => { if (r?.profile) setActiveProfile(r.profile); })
      .catch(() => {});
    setWaking(false);
    if (status !== 'connected') setAttempt((a) => a + 1);
  };

  const switchProfile = async (nextId: string) => {
    setActiveProfile(nextId);
    await wake(nextId);
    void refreshSpaces(nextId);
  };

  const focusSpace = async (space: BrowserSpace) => {
    setWaking(true);
    await api('/api/sandbox/wake', {
      method: 'POST',
      body: { owner: space.owner, profile: space.profile },
    }).catch(() => {});
    setWaking(false);
    void refreshSpaces(space.profile);
  };

  const handlePull = async () => {
    setClipBusy(true);
    await pullFromRemote(true);
    setClipBusy(false);
  };

  const handlePush = async (andPaste: boolean) => {
    if (!clipText) return;
    setClipBusy(true);
    await pushToRemote(clipText);
    setClipBusy(false);
    if (andPaste && control && rfbRef.current) {
      setClipOpen(false);
      rfbRef.current.focus();
      window.setTimeout(() => sendCtrlKey(rfbRef.current, XK_V, 'KeyV'), 60);
    } else {
      flashNotice(tc('live.clipboardSent'));
    }
  };

  return (
    // @container：顶部按面板自己的宽度收起次要内容（面板宽度随窗口和侧栏变化，和窗口宽度不对应）
    <div ref={root} className="@container flex h-full min-h-0 flex-col bg-sidebar">
      <div className="flex h-14 shrink-0 items-center gap-2 border-b border-line px-3">
        {/* 左边：空间不够时压缩、隐藏；右边的按钮（尤其全屏、关闭）永远不会被挤出面板 */}
        <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
        <MonitorIcon className="size-[18px] shrink-0" />
        <span className="shrink-0 font-semibold @max-[640px]:hidden">{tc('live.title')}</span>
        <span title={{ connecting: tc('live.status.connecting'), connected: tc('live.status.connected'), disconnected: tc('live.status.disconnected'), error: tc('live.status.error') }[status]} className={`flex shrink-0 items-center gap-1 text-xs ${status === 'connected' ? 'text-ok' : status === 'error' ? 'text-err' : 'text-muted'}`}>
          <span className={`size-1.5 rounded-full ${status === 'connected' ? 'bg-ok' : status === 'error' ? 'bg-err' : 'animate-pulse bg-muted'}`} />
          <span className="@max-[560px]:hidden">{{ connecting: tc('live.status.connecting'), connected: tc('live.status.connected'), disconnected: tc('live.status.disconnected'), error: tc('live.status.error') }[status]}</span>
        </span>
        {profiles.length > 1 && (
          <select
            className="h-7 max-w-36 min-w-0 truncate rounded-full border border-line bg-panel px-2 text-xs text-fg outline-none hover:bg-hover @max-[520px]:hidden"
            value={activeProfile}
            disabled={waking}
            onChange={(e) => void switchProfile(e.target.value)}
            title={tc('live.switchProfileTitle')}
          >
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.isDefault ? tc('live.defaultProfile') : p.name}
              </option>
            ))}
          </select>
        )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
        <div className="flex shrink-0 items-center gap-1 rounded-full bg-hover p-0.5 text-xs whitespace-nowrap">
          <button className={`rounded-full px-2.5 py-1 ${!control ? 'bg-panel font-medium shadow-soft' : 'text-muted'}`} onClick={() => onControlChange(false)}>{tc('live.watch')}</button>
          <button className={`rounded-full px-2.5 py-1 ${control ? 'bg-accent font-medium text-white' : 'text-muted'}`} onClick={() => onControlChange(true)}>{tc('live.takeover')}</button>
        </div>
        {botId && <RecordSkill botId={botId} onStart={() => onControlChange(true)} onSaved={onSkillSaved} />}
        <button className="shrink-0 rounded-full px-2 py-1 text-xs text-muted hover:bg-hover @max-[600px]:hidden" onClick={() => setFit(!fit)} title={tc('live.toggleScale')}>{fit ? tc('live.fit') : '100%'}</button>
        {onPickElement && status === 'connected' && (
          <button
            type="button"
            className={`icon-btn ${picking ? 'bg-accent text-white hover:bg-accent' : ''}`}
            onClick={() => {
              setPicking((v) => {
                if (v) setPicked(null);
                return !v;
              });
            }}
            title={tc('live.pickHint')}
            aria-label={tc('live.pickElement')}
            aria-pressed={picking}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="size-[18px]">
              <circle cx="12" cy="12" r="7" />
              <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" />
              <path d="M12 2v3M12 19v3M2 12h3M19 12h3" />
            </svg>
          </button>
        )}
        <button className={`icon-btn ${clipOpen ? 'bg-hover text-accent' : ''}`} onClick={() => setClipOpen((v) => !v)} title={tc('live.clipboardTitle')}><CopyIcon /></button>
        <button className="icon-btn" onClick={() => void wake()} title={tc('live.wakeTitle')} disabled={waking}><RefreshIcon className={waking ? 'size-[18px] animate-spin' : 'size-[18px]'} /></button>
        <button className="icon-btn" onClick={toggleFull} title={full ? tc('live.exitFullscreen') : tc('live.fullscreen')}>{full ? <ShrinkIcon /> : <ExpandIcon />}</button>
        {!full && <button className="icon-btn" onClick={onClose} aria-label={t('close')}><XIcon /></button>}
        </div>
      </div>
      {spaces.length > 0 && (
        <div className="flex shrink-0 items-center gap-2 border-b border-line bg-sidebar/80 px-3 py-1.5">
          <div className="flex shrink-0 items-center gap-1.5 text-[11px] font-medium text-muted">
            <span>{tc('live.spacesLabel')}</span>
            <span className="inline-flex min-w-4 items-center justify-center rounded-full bg-hover px-1.5 py-0.2 text-[10px] tabular-nums text-muted">
              {spaces.length}
            </span>
          </div>
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto rounded-full bg-hover/80 p-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {spaces.map((s) => {
              const host = spaceHost(s.url, tc('live.spaceBlank'));
              const displayTitle = s.url.startsWith('file://') || s.url === 'about:blank' ? tc('live.spaceBlank') : (s.title || host);
              return (
                <button
                  key={s.owner}
                  type="button"
                  disabled={waking}
                  onClick={() => void focusSpace(s)}
                  title={`${s.botName}${s.isSubtask ? ` · ${tc('live.spaceSubtask')}` : ''}\n${displayTitle}${s.url && !s.url.startsWith('file://') ? `\n${s.url}` : ''}`}
                  className={`group flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs transition ${
                    s.focused
                      ? 'bg-panel font-medium text-fg shadow-soft ring-1 ring-line/80'
                      : 'text-muted hover:bg-panel/60 hover:text-fg'
                  }`}
                >
                  <span className="relative flex size-1.5 shrink-0">
                    {s.active && <span className="absolute inline-flex size-full animate-ping rounded-full bg-ok/60" />}
                    <span className={`relative inline-flex size-1.5 rounded-full ${s.active ? 'bg-ok' : 'bg-muted/45'}`} />
                  </span>
                  <span className="max-w-24 truncate">{s.botName}</span>
                  {s.isSubtask && (
                    <span className="shrink-0 rounded bg-hover px-1 py-0.2 text-[10px] font-normal text-muted">
                      {tc('live.spaceSubtask')}
                    </span>
                  )}
                  <span className="text-muted/40">·</span>
                  <span className="max-w-32 truncate text-[11px] font-normal text-muted">{host}</span>
                  {s.tabs > 1 && (
                    <span className="shrink-0 rounded-full bg-hover px-1.5 text-[10px] font-normal tabular-nums text-muted">
                      {s.tabs}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}
      {clipOpen && (
        <div className="shrink-0 space-y-2 border-b border-line bg-panel px-3 py-2.5">
          <textarea
            className="input min-h-16 w-full resize-y text-xs"
            placeholder={tc('live.clipboardPlaceholder')}
            value={clipText}
            onChange={(e) => setClipText(e.target.value)}
          />
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <button className="btn h-7 px-2.5 text-xs" disabled={clipBusy} onClick={handlePull}>{tc('live.clipboardPull')}</button>
            <button className="btn h-7 px-2.5 text-xs" disabled={clipBusy || !clipText} onClick={() => handlePush(false)}>{tc('live.clipboardPush')}</button>
            {control && (
              <button className="btn-primary h-7 px-2.5 text-xs" disabled={clipBusy || !clipText} onClick={() => handlePush(true)}>{tc('live.clipboardPushPaste')}</button>
            )}
            {clipNotice && <span className="ml-auto text-accent">{clipNotice}</span>}
          </div>
        </div>
      )}
      {banner}
      {/* 按云电脑屏幕的真实比例显示，填满可用空间且不留黑边 */}
      <div className={`relative min-h-0 flex-1 p-3 ${fit ? 'flex items-center justify-center [container-type:size]' : 'overflow-auto'}`}>
        <div
          className={`relative overflow-hidden rounded-xl border bg-panel shadow-soft ${control ? 'border-accent ring-3 ring-accent/25' : 'border-line'}`}
          style={
            fit
              ? { aspectRatio: `${size.width} / ${size.height}`, width: `min(100cqw, calc(100cqh * ${size.width / size.height}))` }
              : { width: size.width, height: size.height }
          }
        >
          <div ref={screen} className="size-full [&>div]:!bg-transparent" />
          {!control && !picking && status === 'connected' && (
            <div className="pointer-events-none absolute inset-0 z-10 overflow-hidden">
              {ripples.map((r) => (
                <span
                  key={r.seq}
                  className="absolute -translate-x-1/2 -translate-y-1/2"
                  style={{
                    left: `${Math.max(0, Math.min(100, (r.x / size.width) * 100))}%`,
                    top: `${Math.max(0, Math.min(100, (r.y / size.height) * 100))}%`,
                  }}
                >
                  <span className="block size-7 animate-ping rounded-full border-2 border-accent bg-accent/20" />
                  <span className="absolute top-1/2 left-1/2 block size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent shadow-sm" />
                </span>
              ))}
              {actionPill && (
                <div className="absolute bottom-3 left-1/2 flex max-w-[calc(100%-2rem)] -translate-x-1/2 items-center gap-1.5 rounded-full bg-fg/85 px-3 py-1 text-[11px] font-medium text-bg shadow-md backdrop-blur-sm">
                  <span className="size-1.5 shrink-0 rounded-full bg-accent" />
                  <span className="shrink-0">{tc(`live.act.${actionPill.action}` as any)}</span>
                  {actionPill.label && (
                    <>
                      <span className="opacity-45">·</span>
                      <span className="truncate opacity-90">{actionPill.label}</span>
                    </>
                  )}
                </div>
              )}
            </div>
          )}
          {picking && status === 'connected' && (
            <div
              onClick={(e) => void handlePickClick(e)}
              className="absolute inset-0 z-20 cursor-crosshair bg-black/5 ring-2 ring-inset ring-accent/45"
            >
              {!picked && (
                <div className="pointer-events-none absolute top-3 left-1/2 -translate-x-1/2 rounded-full bg-fg/90 px-3 py-1 text-[11px] font-medium text-bg shadow-lg backdrop-blur-sm">
                  {pickBusy ? t('pleaseWait') : tc('live.pickHint')}
                </div>
              )}
              {picked?.screenRect && picked.screenRect.width > 0 && picked.screenRect.height > 0 && (
                <div
                  className="pointer-events-none absolute rounded-[4px] border-[1.5px] border-accent bg-accent/12 transition-all duration-150"
                  style={{
                    left: `${Math.max(0, (picked.screenRect.x / size.width) * 100)}%`,
                    top: `${Math.max(0, (picked.screenRect.y / size.height) * 100)}%`,
                    width: `${Math.min(100, (picked.screenRect.width / size.width) * 100)}%`,
                    height: `${Math.min(100, (picked.screenRect.height / size.height) * 100)}%`,
                  }}
                />
              )}
              {picked && (
                <div
                  onClick={(e) => e.stopPropagation()}
                  title={[picked.selector, picked.pageTitle, picked.url].filter(Boolean).join('\n') || undefined}
                  className="absolute bottom-3 left-1/2 z-30 flex max-w-[calc(100%-1.5rem)] -translate-x-1/2 items-center gap-2 rounded-full border border-line/80 bg-panel/95 py-1 pr-1.5 pl-3 text-xs shadow-lg backdrop-blur-md"
                >
                  <span className="max-w-[220px] truncate text-fg">
                    {pickedElementLabel(picked, locale)}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      onPickElement?.(picked);
                      setPicked(null);
                      setPicking(false);
                    }}
                    className="btn-primary h-6 shrink-0 rounded-full px-2.5 py-0 text-[11px]"
                  >
                    {tc('live.pickInsert')}
                  </button>
                  <button
                    type="button"
                    onClick={() => { setPicked(null); setPicking(false); }}
                    className="icon-btn size-6 shrink-0"
                    aria-label={t('close')}
                  >
                    <XIcon className="size-3" />
                  </button>
                </div>
              )}
            </div>
          )}
          {clipNotice && !clipOpen && (
            <div className="pointer-events-none absolute bottom-3 left-1/2 z-20 -translate-x-1/2 rounded-full bg-fg/90 px-3 py-1 text-xs font-medium text-bg shadow-soft">
              {clipNotice}
            </div>
          )}
          {status !== 'connected' && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-sidebar/90 text-sm text-muted">
            {status === 'connecting' ? tc('live.connectingMsg') : error ?? tc('live.disconnectedMsg')}
            {status !== 'connecting' && <button className="btn" onClick={() => setAttempt((a) => a + 1)}>{tc('live.reconnect')}</button>}
          </div>
          )}
        </div>
      </div>
      <p className="px-4 pb-3 text-xs text-muted">
        {control ? tc('live.controlHint') : tc('live.watchHint')}
        {!fit && tc('live.actualSizeHint')}
      </p>
    </div>
  );
}
