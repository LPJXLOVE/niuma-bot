'use client';
import { useEffect, useRef, useState } from 'react';
import { api, wsBase } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { chatMessages } from '@/lib/i18n/locales/chat';
import { RecordSkill } from './record-skill';
import { ExpandIcon, MonitorIcon, RefreshIcon, ShrinkIcon, XIcon } from './icons';

type Status = 'connecting' | 'connected' | 'disconnected' | 'error';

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
  const { t } = useI18n();
  const tc = useMessages(chatMessages);
  const screen = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 1280, height: 860 });
  const [full, setFull] = useState(false);
  const [waking, setWaking] = useState(false);
  // 适应屏幕：整屏缩放显示；100%：原始大小，可拖动滚动（手机上操作更精确）
  const [fit, setFit] = useState(true);
  const rfbRef = useRef<any>(null);
  const [status, setStatus] = useState<Status>('connecting');
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setStatus('connecting');
    setError(null);
    (async () => {
      try {
        const info = await api<{ wsPath: string; password: string; width: number; height: number }>('/api/sandbox/vnc');
        setSize({ width: info.width, height: info.height });
        // 确保浏览器开着（刚开机或被关掉时画面会是空的）
        api('/api/sandbox/wake', { method: 'POST', body: botId ? { botId } : {} }).catch(() => {});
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

  useEffect(() => {
    const onChange = () => setFull(document.fullscreenElement === root.current);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  const toggleFull = () => void (document.fullscreenElement ? document.exitFullscreen() : root.current?.requestFullscreen())?.catch(() => {});
  const wake = async () => {
    setWaking(true);
    await api('/api/sandbox/wake', { method: 'POST', body: botId ? { botId } : {} }).catch(() => {});
    setWaking(false);
    if (status !== 'connected') setAttempt((a) => a + 1);
  };

  return (
    <div ref={root} className="flex h-full min-h-0 flex-col bg-sidebar">
      <div className="flex h-14 shrink-0 items-center gap-2 border-b border-line px-3">
        <MonitorIcon />
        <span className="shrink-0 font-semibold">{tc('live.title')}</span>
        <span className={`flex shrink-0 items-center gap-1 text-xs ${status === 'connected' ? 'text-ok' : status === 'error' ? 'text-err' : 'text-muted'}`}>
          <span className={`size-1.5 rounded-full ${status === 'connected' ? 'bg-ok' : status === 'error' ? 'bg-err' : 'animate-pulse bg-muted'}`} />
          {{ connecting: tc('live.status.connecting'), connected: tc('live.status.connected'), disconnected: tc('live.status.disconnected'), error: tc('live.status.error') }[status]}
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-1 rounded-full bg-hover p-0.5 text-xs whitespace-nowrap">
          <button className={`rounded-full px-2.5 py-1 ${!control ? 'bg-panel font-medium shadow-soft' : 'text-muted'}`} onClick={() => onControlChange(false)}>{tc('live.watch')}</button>
          <button className={`rounded-full px-2.5 py-1 ${control ? 'bg-accent font-medium text-white' : 'text-muted'}`} onClick={() => onControlChange(true)}>{tc('live.takeover')}</button>
        </div>
        {botId && <RecordSkill botId={botId} onStart={() => onControlChange(true)} onSaved={onSkillSaved} />}
        <button className="shrink-0 rounded-full px-2 py-1 text-xs text-muted hover:bg-hover" onClick={() => setFit(!fit)} title={tc('live.toggleScale')}>{fit ? tc('live.fit') : '100%'}</button>
        <button className="icon-btn" onClick={wake} title={tc('live.wakeTitle')} disabled={waking}><RefreshIcon className={waking ? 'size-[18px] animate-spin' : 'size-[18px]'} /></button>
        <button className="icon-btn" onClick={toggleFull} title={full ? tc('live.exitFullscreen') : tc('live.fullscreen')}>{full ? <ShrinkIcon /> : <ExpandIcon />}</button>
        {!full && <button className="icon-btn" onClick={onClose} aria-label={t('close')}><XIcon /></button>}
      </div>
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
