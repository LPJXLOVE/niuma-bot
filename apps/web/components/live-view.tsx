'use client';
import { useEffect, useRef, useState } from 'react';
import { api, API_URL, getToken } from '@/lib/api';
import { MonitorIcon, XIcon } from './icons';

type Status = 'connecting' | 'connected' | 'disconnected' | 'error';

/** 云电脑实时画面：可以只看，也可以接管鼠标键盘 */
export function LiveView({ onClose, control, onControlChange, banner }: {
  onClose: () => void;
  control: boolean;
  onControlChange: (v: boolean) => void;
  banner?: React.ReactNode;
}) {
  const screen = useRef<HTMLDivElement>(null);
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
        const info = await api<{ wsPath: string; password: string }>('/api/sandbox/vnc');
        const { default: RFB } = await import('@novnc/novnc');
        if (cancelled || !screen.current) return;
        const token = getToken();
        const url = API_URL.replace(/^http/, 'ws') + info.wsPath + (token ? `?token=${encodeURIComponent(token)}` : '');
        const rfb = new RFB(screen.current, url, { credentials: { password: info.password }, shared: true });
        rfb.scaleViewport = true;
        rfb.background = 'transparent';
        rfb.viewOnly = !control;
        rfb.addEventListener('connect', () => setStatus('connected'));
        rfb.addEventListener('disconnect', (e: any) => setStatus(e.detail?.clean ? 'disconnected' : 'error'));
        rfb.addEventListener('securityfailure', () => {
          setStatus('error');
          setError('画面认证失败');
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

  return (
    <div className="flex h-full min-h-0 flex-col bg-sidebar">
      <div className="flex h-14 shrink-0 items-center gap-2 border-b border-line px-3">
        <MonitorIcon />
        <span className="font-semibold">云电脑</span>
        <span className={`flex items-center gap-1 text-xs ${status === 'connected' ? 'text-ok' : status === 'error' ? 'text-err' : 'text-muted'}`}>
          <span className={`size-1.5 rounded-full ${status === 'connected' ? 'bg-ok' : status === 'error' ? 'bg-err' : 'animate-pulse bg-muted'}`} />
          {{ connecting: '连接中…', connected: '实时', disconnected: '已断开', error: '连接失败' }[status]}
        </span>
        <div className="ml-auto flex items-center gap-1 rounded-full bg-hover p-0.5 text-xs">
          <button className={`rounded-full px-2.5 py-1 ${!control ? 'bg-panel font-medium shadow-soft' : 'text-muted'}`} onClick={() => onControlChange(false)}>仅观看</button>
          <button className={`rounded-full px-2.5 py-1 ${control ? 'bg-accent font-medium text-white' : 'text-muted'}`} onClick={() => onControlChange(true)}>接管操作</button>
        </div>
        <button className="icon-btn" onClick={onClose} aria-label="关闭"><XIcon /></button>
      </div>
      {banner}
      <div className="relative min-h-0 flex-1 p-3">
        <div ref={screen} className={`size-full overflow-hidden rounded-xl border bg-black/90 ${control ? 'border-accent ring-3 ring-accent/20' : 'border-line'}`} />
        {status !== 'connected' && (
          <div className="absolute inset-3 flex flex-col items-center justify-center gap-2 rounded-xl text-sm text-white/80">
            {status === 'connecting' ? '正在连接云电脑画面…（首次会启动云电脑，需要几秒）' : error ?? '画面已断开'}
            {status !== 'connecting' && <button className="btn" onClick={() => setAttempt((a) => a + 1)}>重新连接</button>}
          </div>
        )}
      </div>
      <p className="px-4 pb-3 text-xs text-muted">
        {control ? '你正在操作云电脑：鼠标和键盘会直接发送给云电脑里的浏览器。' : '只观看模式：可以看到 Bot 正在做什么，不会干扰它。需要登录或输入验证码时切换到「接管操作」。'}
      </p>
    </div>
  );
}
