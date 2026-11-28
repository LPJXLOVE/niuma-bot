'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { API_URL, api } from '@/lib/api';
import { Dialog } from './dialog';
import { ExpandIcon, RefreshIcon, ShrinkIcon, SmartphoneIcon, XIcon } from './icons';

interface RecordedMobileStep {
  action: 'tap' | 'longPress' | 'swipe' | 'type' | 'key';
  detail: string;
}

interface MobileSkillDraft {
  name: string;
  description: string;
  content: string;
  steps: number;
}

export interface MobileDeviceItem {
  id: string;
  name: string;
  driver: 'adb' | 'wda' | 'cloud';
  os: 'android' | 'ios';
  serial: string;
  meta?: {
    model?: string;
    androidVersion?: string;
    iosVersion?: string;
    width?: number;
    height?: number;
    portalInstalled?: boolean;
    portalEnabled?: boolean;
    wdaUrl?: string;
  };
  status?: {
    online: boolean;
    state: string;
    model?: string;
    androidVersion?: string;
    width?: number;
    height?: number;
    portalInstalled?: boolean;
    portalEnabled?: boolean;
    error?: string;
  };
}

/** 手机实时画面与人工接管：与云电脑 LiveView 视觉统一，按真机比例自适应满高展示，支持点击/滑动/中文输入与全屏 */
export function MobileLiveView({
  onClose,
  control,
  onControlChange,
  initialDeviceId,
  banner,
  botId,
  onSkillSaved,
}: {
  onClose: () => void;
  control: boolean;
  onControlChange: (v: boolean) => void;
  initialDeviceId?: string;
  banner?: React.ReactNode;
  botId?: string;
  onSkillSaved?: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [devices, setDevices] = useState<MobileDeviceItem[]>([]);
  const [deviceId, setDeviceId] = useState<string>(initialDeviceId ?? '');
  const [loading, setLoading] = useState(true);
  const [full, setFull] = useState(false);
  const [streamKey, setStreamKey] = useState(0);
  const [streamError, setStreamError] = useState(false);
  const [textInput, setTextInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [tapRipple, setTapRipple] = useState<{ xPct: number; yPct: number; id: number } | null>(null);
  const dragStartRef = useRef<{ x: number; y: number; xPct: number; yPct: number; at: number } | null>(null);
  const [recording, setRecording] = useState(false);
  const [recElapsed, setRecElapsed] = useState(0);
  const [recordedSteps, setRecordedSteps] = useState<RecordedMobileStep[]>([]);
  const [skillDraft, setSkillDraft] = useState<MobileSkillDraft | null>(null);
  const [savingSkill, setSavingSkill] = useState(false);

  useEffect(() => {
    if (!recording) return;
    const timer = window.setInterval(() => setRecElapsed((e) => e + 1000), 1000);
    return () => window.clearInterval(timer);
  }, [recording]);

  const flash = useCallback((msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice((cur) => (cur === msg ? null : cur)), 2500);
  }, []);

  const loadDevices = useCallback(async () => {
    setLoading(true);
    try {
      const list = await api<MobileDeviceItem[]>('/api/mobile/devices');
      setDevices(list);
      setDeviceId((cur) => {
        if (cur && list.some((d) => d.id === cur)) return cur;
        if (initialDeviceId && list.some((d) => d.id === initialDeviceId)) return initialDeviceId;
        return list.find((d) => d.status?.online)?.id ?? list[0]?.id ?? '';
      });
    } catch {
      setDevices([]);
    } finally {
      setLoading(false);
    }
  }, [initialDeviceId]);

  useEffect(() => {
    loadDevices();
  }, [loadDevices]);

  useEffect(() => {
    const onChange = () => setFull(document.fullscreenElement === root.current);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  const toggleFull = () =>
    void (document.fullscreenElement ? document.exitFullscreen() : root.current?.requestFullscreen())?.catch(() => {});

  const active = devices.find((d) => d.id === deviceId) ?? devices[0] ?? null;
  const isIos = active?.os === 'ios' || active?.driver === 'wda';
  const online = !!active?.status?.online;
  const phoneW = active?.status?.width ?? active?.meta?.width ?? (isIos ? 402 : 1080);
  const phoneH = active?.status?.height ?? active?.meta?.height ?? (isIos ? 874 : 2400);
  const ratio = phoneW / phoneH;

  const mapPoint = (e: React.PointerEvent<HTMLImageElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const rx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const ry = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    return { x: Math.round(rx * phoneW), y: Math.round(ry * phoneH), xPct: rx * 100, yPct: ry * 100 };
  };

  const showRipple = (xPct: number, yPct: number) => {
    const id = Date.now();
    setTapRipple({ xPct, yPct, id });
    window.setTimeout(() => setTapRipple((cur) => (cur?.id === id ? null : cur)), 380);
  };

  const sendInput = async (body: Record<string, unknown>) => {
    if (!active) return;
    setBusy(true);
    try {
      await api(`/api/mobile/devices/${active.id}/input`, { method: 'POST', body });
      if (recording) {
        const a = String(body.action ?? '');
        if (a === 'tap') {
          setRecordedSteps((s) => [...s, { action: 'tap', detail: `调用 mobile_tap 点击屏幕坐标 (${body.x}, ${body.y}) 对应的元素（执行前先 mobile_snapshot 确认最新 ref）` }]);
        } else if (a === 'longPress') {
          setRecordedSteps((s) => [...s, { action: 'longPress', detail: `调用 mobile_tap(longPress=true) 长按坐标 (${body.x}, ${body.y})` }]);
        } else if (a === 'swipe') {
          setRecordedSteps((s) => [...s, { action: 'swipe', detail: `调用 mobile_swipe 从 (${body.x1}, ${body.y1}) 滑动到 (${body.x2}, ${body.y2})` }]);
        } else if (a === 'type') {
          const text = String(body.text ?? '');
          setRecordedSteps((s) => [...s, { action: 'type', detail: `调用 mobile_type 输入文字「${text}」（如涉及密码请改用 mobile_fill_secret）` }]);
        } else if (a === 'key') {
          setRecordedSteps((s) => [...s, { action: 'key', detail: `调用 mobile_press_key 按下 ${body.key}` }]);
        }
      }
    } catch (e: any) {
      flash(e?.message ?? '操作失败');
    } finally {
      setBusy(false);
    }
  };

  const toggleRecording = () => {
    if (!recording) {
      setRecordedSteps([]);
      setRecElapsed(0);
      setRecording(true);
      onControlChange(true);
      flash('已开始录制手机操作，请在画面上完成流程后再点停止');
      return;
    }
    setRecording(false);
    if (!recordedSteps.length) {
      flash('还没有录到任何手机操作');
      return;
    }
    const deviceLabel = active ? `${active.name} (${isIos ? 'iOS' : 'Android'})` : '手机设备';
    const lines = recordedSteps.map((s, idx) => `${idx + 1}. ${s.detail}`);
    setSkillDraft({
      name: `${isIos ? 'ios' : 'android'}-workflow-${new Date().toISOString().slice(11, 16).replace(':', '')}`,
      description: `在手机「${deviceLabel}」上自动执行录制的 ${recordedSteps.length} 步操作流程`,
      steps: recordedSteps.length,
      content: [
        `# 手机自动化流程（${deviceLabel}）`,
        '',
        '执行前先调用 `mobile_snapshot` 确认界面状态，优先按元素 `ref` 点击，遇到登录、验证码或付款确认时调用 `request_human_takeover(target="mobile")` 请用户接管。',
        '',
        '## 操作步骤',
        ...lines,
      ].join('\n'),
    });
  };

  const saveRecordedSkill = async () => {
    if (!skillDraft || !botId) return;
    setSavingSkill(true);
    try {
      await api(`/api/bots/${botId}/skills`, {
        method: 'POST',
        body: { name: skillDraft.name.trim(), description: skillDraft.description.trim(), content: skillDraft.content },
      });
      setSkillDraft(null);
      setRecordedSteps([]);
      onSkillSaved?.();
      flash(`已保存技能 /${skillDraft.name.trim()}`);
    } catch (e: any) {
      flash(e?.message ?? '保存技能失败');
    } finally {
      setSavingSkill(false);
    }
  };

  const onPointerDown = (e: React.PointerEvent<HTMLImageElement>) => {
    if (!control || !active) return;
    e.preventDefault();
    const pt = mapPoint(e);
    dragStartRef.current = { ...pt, at: Date.now() };
  };

  const onPointerUp = (e: React.PointerEvent<HTMLImageElement>) => {
    if (!control || !active || !dragStartRef.current) return;
    const start = dragStartRef.current;
    dragStartRef.current = null;
    const end = mapPoint(e);
    showRipple(end.xPct, end.yPct);
    const dist = Math.hypot(end.x - start.x, end.y - start.y);
    const elapsed = Date.now() - start.at;
    const swipeThreshold = Math.max(12, Math.round(phoneW * 0.03));
    if (dist > swipeThreshold) {
      void sendInput({
        action: 'swipe',
        x1: start.x,
        y1: start.y,
        x2: end.x,
        y2: end.y,
        durationMs: Math.min(800, Math.max(150, elapsed)),
      });
    } else if (elapsed > 550) {
      void sendInput({ action: 'longPress', x: end.x, y: end.y, durationMs: elapsed });
    } else {
      void sendInput({ action: 'tap', x: end.x, y: end.y });
    }
  };

  const submitText = async (e: React.FormEvent, submit = false) => {
    e.preventDefault();
    const value = textInput.trim();
    if (!value || !active) return;
    setTextInput('');
    await sendInput({ action: 'type', text: value, submit });
  };

  return (
    <div ref={root} className="flex h-full min-h-0 flex-col bg-sidebar">
      {/* 顶部栏：与云电脑 LiveView 保持一致的 56px 高度与分段切换 */}
      <div className="flex h-14 shrink-0 items-center gap-2 border-b border-line px-3">
        <SmartphoneIcon className="size-[18px] shrink-0 text-fg" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            {devices.length > 1 ? (
              <select
                className="h-7 max-w-36 truncate rounded-full border border-line bg-panel px-2 text-xs font-medium text-fg outline-none hover:bg-hover"
                value={active?.id ?? ''}
                onChange={(e) => {
                  setDeviceId(e.target.value);
                  setStreamError(false);
                  setStreamKey((k) => k + 1);
                }}
              >
                {devices.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name} {d.status?.online ? '' : '(离线)'}
                  </option>
                ))}
              </select>
            ) : (
              <span className="truncate text-sm font-semibold">{active ? active.name : '手机画面'}</span>
            )}
            {active && (
              <span className="shrink-0 rounded bg-hover px-1.5 py-0.5 text-[10px] font-medium text-muted uppercase">
                {active.os === 'ios' ? 'iOS' : 'Android'}
              </span>
            )}
            <span className={`flex shrink-0 items-center gap-1 text-xs ${online ? 'text-ok' : 'text-muted'}`}>
              <span className={`size-1.5 rounded-full ${online ? 'bg-ok' : 'bg-muted/60'}`} />
              {loading ? '连接中' : online ? '在线' : '离线'}
            </span>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-0.5 rounded-full bg-hover p-0.5 text-xs whitespace-nowrap">
          <button
            type="button"
            className={`rounded-full px-2.5 py-1 transition ${!control ? 'bg-panel font-medium text-fg shadow-soft' : 'text-muted hover:text-fg'}`}
            onClick={() => onControlChange(false)}
          >
            观看
          </button>
          <button
            type="button"
            className={`rounded-full px-2.5 py-1 transition ${control ? 'bg-accent font-medium text-white' : 'text-muted hover:text-fg'}`}
            onClick={() => onControlChange(true)}
          >
            接管
          </button>
        </div>

        {botId && online && (
          <button
            type="button"
            className={`flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-xs transition ${
              recording ? 'bg-err/10 font-medium text-err' : 'text-muted hover:bg-hover hover:text-fg'
            }`}
            onClick={toggleRecording}
            title={recording ? '停止录制并生成技能草稿' : '录制手机操作生成可复用技能'}
          >
            <span className={`size-2 rounded-full bg-err ${recording ? 'animate-pulse' : ''}`} />
            {recording
              ? `停止 ${Math.floor(recElapsed / 60000)}:${String(Math.floor(recElapsed / 1000) % 60).padStart(2, '0')} (${recordedSteps.length})`
              : '录制'}
          </button>
        )}

        <button
          type="button"
          className="icon-btn"
          title="刷新画面"
          onClick={() => {
            setStreamError(false);
            setStreamKey((k) => k + 1);
            loadDevices();
          }}
        >
          <RefreshIcon className={`size-[17px] ${loading ? 'animate-spin' : ''}`} />
        </button>
        <button type="button" className="icon-btn" onClick={toggleFull} title={full ? '退出全屏' : '全屏'}>
          {full ? <ShrinkIcon className="size-[17px]" /> : <ExpandIcon className="size-[17px]" />}
        </button>
        {!full && (
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <XIcon className="size-[18px]" />
          </button>
        )}
      </div>

      {banner}

      {notice && (
        <div className="shrink-0 border-b border-line bg-warn/10 px-3 py-1.5 text-xs text-fg">{notice}</div>
      )}

      {/* 手机主体展示区：利用 container-type:size 按真机真实宽高比自适应铺满，不裁切不留黑边 */}
      <div className="relative flex min-h-0 flex-1 items-center justify-center p-4 [container-type:size]">
        {loading && !active ? (
          <div className="flex flex-col items-center gap-2 text-xs text-muted">
            <span className="size-5 animate-spin rounded-full border-2 border-line border-t-accent" />
            正在连接手机设备…
          </div>
        ) : !active ? (
          <div className="max-w-xs rounded-2xl border border-dashed border-line bg-panel/60 px-5 py-6 text-center text-xs leading-relaxed text-muted">
            还没有配置手机设备，请前往「设置 → 手机设备」连接一台 Android 真机或云真机。
          </div>
        ) : !online ? (
          <div className="max-w-xs space-y-2 rounded-2xl border border-line bg-panel px-5 py-6 text-center text-xs text-muted shadow-soft">
            <div className="font-medium text-fg">手机「{active.name}」当前离线</div>
            {active.status?.error && <div className="text-warn">{active.status.error}</div>}
            <button type="button" className="btn mt-1 text-xs" onClick={loadDevices}>
              重新检测
            </button>
          </div>
        ) : (
          <div
            className="relative flex items-center justify-center"
            style={{
              aspectRatio: `${phoneW} / ${phoneH}`,
              width: `min(100cqw, calc(100cqh * ${ratio}))`,
              height: `min(100cqh, calc(100cqw / ${ratio}))`,
            }}
          >
            {/* iOS 侧边物理按键装饰（左侧静音/音量键，右侧电源键） */}
            {isIos && (
              <>
                <span aria-hidden className="pointer-events-none absolute top-[14%] -left-[3px] h-5 w-[3px] rounded-l-sm bg-fg/25" />
                <span aria-hidden className="pointer-events-none absolute top-[23%] -left-[3px] h-9 w-[3px] rounded-l-sm bg-fg/25" />
                <span aria-hidden className="pointer-events-none absolute top-[35%] -left-[3px] h-9 w-[3px] rounded-l-sm bg-fg/25" />
                <span aria-hidden className="pointer-events-none absolute top-[26%] -right-[3px] h-12 w-[3px] rounded-r-sm bg-fg/25" />
              </>
            )}
            <div
              className={`relative size-full overflow-hidden bg-black shadow-xl transition-shadow ${
                isIos
                  ? `rounded-[38px] p-[6px] ring-1 ${control ? 'bg-zinc-900 ring-accent/70 shadow-[0_0_0_4px_rgba(var(--accent-rgb,59,130,246),0.18)]' : 'bg-zinc-900 ring-fg/20'}`
                  : `rounded-[26px] border-[4px] ${control ? 'border-accent/80 ring-4 ring-accent/20' : 'border-fg/15 ring-1 ring-line'}`
              }`}
            >
              <div className={`relative size-full overflow-hidden bg-black ${isIos ? 'rounded-[32px]' : 'rounded-[21px]'}`}>
                {streamError ? (
                  <div className="flex size-full flex-col items-center justify-center gap-2.5 bg-sidebar/95 p-4 text-center text-xs text-muted">
                    <div>实时画面流已断开</div>
                    <button
                      type="button"
                      className="btn text-xs"
                      onClick={() => {
                        setStreamError(false);
                        setStreamKey((k) => k + 1);
                      }}
                    >
                      重新连接画面
                    </button>
                  </div>
                ) : (
                  <>
                    <img
                      key={`${active.id}-${streamKey}`}
                      src={`${API_URL}/api/mobile/devices/${active.id}/stream?k=${streamKey}`}
                      alt={active.name}
                      draggable={false}
                      onPointerDown={onPointerDown}
                      onPointerUp={onPointerUp}
                      onError={() => setStreamError(true)}
                      className={`size-full object-fill select-none ${control ? 'cursor-pointer' : 'cursor-default'}`}
                    />
                    {tapRipple && (
                      <span
                        key={tapRipple.id}
                        className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 size-8 animate-ping rounded-full border-2 border-accent bg-accent/30"
                        style={{ left: `${tapRipple.xPct}%`, top: `${tapRipple.yPct}%` }}
                      />
                    )}
                  </>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 底部操控坞：居中导航键 + 接管态文字输入框 */}
      {active && online && (
        <div className="shrink-0 space-y-2 border-t border-line bg-panel/90 px-3 py-2.5 backdrop-blur-xs">
          {control && (
            <form onSubmit={(e) => submitText(e, false)} className="flex items-center gap-1.5">
              <input
                className="input h-8 min-w-0 flex-1 text-xs"
                placeholder="输入文字发送到手机当前输入框（支持中文）…"
                value={textInput}
                onChange={(e) => setTextInput(e.target.value)}
                disabled={busy}
              />
              <button type="submit" className="btn-primary h-8 shrink-0 px-3 text-xs" disabled={busy || !textInput.trim()}>
                发送
              </button>
            </form>
          )}
          <div className="flex items-center justify-between gap-2">
            {isIos ? (
              <div className="mx-auto flex items-center gap-1.5 rounded-full border border-line bg-sidebar px-2 py-1">
                <button
                  type="button"
                  className="rounded-full px-2.5 py-1 text-xs text-muted transition hover:bg-hover hover:text-fg disabled:opacity-40"
                  disabled={busy}
                  onClick={() => sendInput({ action: 'key', key: 'back' })}
                  title="从左边缘右滑返回"
                >
                  ← 返回
                </button>
                <button
                  type="button"
                  className="group flex h-7 items-center justify-center rounded-full px-4 transition hover:bg-hover disabled:opacity-40"
                  disabled={busy}
                  onClick={() => sendInput({ action: 'key', key: 'home' })}
                  title="回到主屏幕"
                  aria-label="回到主屏幕"
                >
                  <span className="h-1 w-14 rounded-full bg-fg/55 transition group-hover:bg-fg" />
                </button>
                <button
                  type="button"
                  className="rounded-full px-2.5 py-1 text-xs text-muted transition hover:bg-hover hover:text-fg disabled:opacity-40"
                  disabled={busy}
                  onClick={() => sendInput({ action: 'key', key: 'recents' })}
                  title="打开后台应用切换器"
                >
                  切换器
                </button>
                <button
                  type="button"
                  className="rounded-full px-2.5 py-1 text-xs text-muted transition hover:bg-hover hover:text-fg disabled:opacity-40"
                  disabled={busy}
                  onClick={() => sendInput({ action: 'key', key: 'wake' })}
                  title="唤醒并解锁无密码锁屏"
                >
                  亮屏
                </button>
              </div>
            ) : (
              <div className="mx-auto flex items-center gap-1 rounded-full border border-line bg-sidebar px-1.5 py-1">
                <button
                  type="button"
                  className="rounded-full px-3 py-1 text-xs text-muted transition hover:bg-hover hover:text-fg disabled:opacity-40"
                  disabled={busy}
                  onClick={() => sendInput({ action: 'key', key: 'back' })}
                >
                  ◁ 返回
                </button>
                <button
                  type="button"
                  className="rounded-full px-3 py-1 text-xs text-muted transition hover:bg-hover hover:text-fg disabled:opacity-40"
                  disabled={busy}
                  onClick={() => sendInput({ action: 'key', key: 'home' })}
                >
                  ○ 桌面
                </button>
                <button
                  type="button"
                  className="rounded-full px-3 py-1 text-xs text-muted transition hover:bg-hover hover:text-fg disabled:opacity-40"
                  disabled={busy}
                  onClick={() => sendInput({ action: 'key', key: 'recents' })}
                >
                  ▢ 多任务
                </button>
                <button
                  type="button"
                  className="rounded-full px-2.5 py-1 text-xs text-muted transition hover:bg-hover hover:text-fg disabled:opacity-40"
                  disabled={busy}
                  onClick={() => sendInput({ action: 'key', key: 'wake' })}
                  title="唤醒并解锁无密码锁屏"
                >
                  亮屏
                </button>
              </div>
            )}
          </div>
          <p className="text-center text-[11px] text-muted">
            {control ? '点击、长按或拖拽画面直接操控手机' : '只读观看中 · 切到右上角「接管」可直接触控'}
          </p>
        </div>
      )}

      {skillDraft && (
        <Dialog
          title="保存为手机技能"
          description={`已录制 ${skillDraft.steps} 步手机操作，确认或微调后即可保存给当前 Bot 复用。`}
          className="max-w-2xl"
          busy={savingSkill}
          onClose={() => setSkillDraft(null)}
          footer={
            <>
              <button type="button" className="btn" disabled={savingSkill} onClick={() => setSkillDraft(null)}>
                放弃
              </button>
              <button type="button" className="btn-primary" disabled={savingSkill || !skillDraft.name.trim()} onClick={saveRecordedSkill}>
                {savingSkill ? '保存中…' : '保存技能'}
              </button>
            </>
          }
        >
          <fieldset className="grid gap-3" disabled={savingSkill}>
            <label className="text-sm">
              技能名称
              <input
                className="input mt-1 w-full"
                data-dialog-focus
                value={skillDraft.name}
                onChange={(e) => setSkillDraft({ ...skillDraft, name: e.target.value })}
              />
            </label>
            <label className="text-sm">
              适用场景描述
              <input
                className="input mt-1 w-full"
                value={skillDraft.description}
                onChange={(e) => setSkillDraft({ ...skillDraft, description: e.target.value })}
              />
            </label>
            <label className="flex min-h-0 flex-1 flex-col text-sm">
              技能步骤（Markdown）
              <textarea
                className="input mt-1 min-h-56 flex-1 font-mono text-xs"
                value={skillDraft.content}
                onChange={(e) => setSkillDraft({ ...skillDraft, content: e.target.value })}
              />
            </label>
          </fieldset>
        </Dialog>
      )}
    </div>
  );
}
