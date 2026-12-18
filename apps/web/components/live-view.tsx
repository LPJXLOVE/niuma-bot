'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, wsBase, type BrowserProfile } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { chatMessages } from '@/lib/i18n/locales/chat';
import { RecordSkill } from './record-skill';
import { CopyIcon, ExpandIcon, MonitorIcon, RefreshIcon, ShrinkIcon, XIcon } from './icons';

type Status = 'connecting' | 'connected' | 'disconnected' | 'error';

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

/** 云电脑实时画面：可以只看，也可以接管鼠标键盘 */
export function LiveView({ onClose, control, onControlChange, banner, botId, onSkillSaved }: {
  onClose: () => void;
  control: boolean;
  onControlChange: (v: boolean) => void;
  banner?: React.ReactNode;
  /** 传了才显示「录制」：录好的技能存到这个 Bot */
  botId?: string;
  onSkillSaved?: () => void;
}) {
  const { locale, t } = useI18n();
  const tc = useMessages(chatMessages);
  const screen = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 1280, height: 800 });
  const [full, setFull] = useState(false);
  const [waking, setWaking] = useState(false);
  const [profiles, setProfiles] = useState<BrowserProfile[]>([]);
  const [activeProfile, setActiveProfile] = useState<string>('default');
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

  const flashNotice = useCallback((msg: string) => {
    setClipNotice(msg);
    window.setTimeout(() => setClipNotice((cur) => (cur === msg ? null : cur)), 2000);
  }, []);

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
            title={locale === 'en' ? 'Switch cloud browser profile' : '切换云电脑浏览器身份'}
          >
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.isDefault ? (locale === 'en' ? 'Default Shared' : p.name) : p.name}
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
        <button className={`icon-btn ${clipOpen ? 'bg-hover text-accent' : ''}`} onClick={() => setClipOpen((v) => !v)} title={tc('live.clipboardTitle')}><CopyIcon /></button>
        <button className="icon-btn" onClick={() => void wake()} title={tc('live.wakeTitle')} disabled={waking}><RefreshIcon className={waking ? 'size-[18px] animate-spin' : 'size-[18px]'} /></button>
        <button className="icon-btn" onClick={toggleFull} title={full ? tc('live.exitFullscreen') : tc('live.fullscreen')}>{full ? <ShrinkIcon /> : <ExpandIcon />}</button>
        {!full && <button className="icon-btn" onClick={onClose} aria-label={t('close')}><XIcon /></button>}
        </div>
      </div>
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
