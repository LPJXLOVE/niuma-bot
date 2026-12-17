'use client';
/**
 * 外网回调（Niuma Relay）的两个入口：Routine Webhook 面板里的「开启公网地址」，和设置页的「外网 Webhook 回调」卡片。
 * 登录、隧道都在桌面端主进程里，这里只通过 window.openbotDesktop.relay 调用。设计稿 docs/design/niuma-relay.md §0.5
 */
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { getDesktopBridge, type RelayStats, type RelayUiState } from '@/lib/desktop';
import { useMessages } from '@/lib/i18n';
import { relayMessages } from '@/lib/i18n/locales/relay';
import { Dialog } from '@/components/dialog';
import { CheckIcon, CopyIcon, ExternalIcon, MonitorIcon, PlugIcon } from '@/components/icons';

/** 页面是不是本机 Niuma Bot（云托管实例本来就有公网地址，不显示这些入口） */
function isLocalPage() {
  if (typeof window === 'undefined') return false;
  return ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
}

export function useRelay(enabled = true) {
  const bridge = typeof window === 'undefined' ? undefined : getDesktopBridge()?.relay;
  const [state, setState] = useState<RelayUiState | null>(null);
  useEffect(() => {
    if (!enabled || !bridge) return;
    let alive = true;
    let revision = 0;
    const sync = () => {
      const requested = ++revision;
      void bridge.getState().then((s) => {
        if (alive && revision === requested) setState(s);
      }).catch(() => {});
    };
    const off = bridge.onState((s) => {
      revision++;
      setState(s);
    });
    const onVisible = () => {
      if (document.visibilityState === 'visible') sync();
    };
    window.addEventListener('focus', sync);
    document.addEventListener('visibilitychange', onVisible);
    sync();
    return () => {
      alive = false;
      off();
      window.removeEventListener('focus', sync);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [enabled, bridge]);
  return { bridge, state, local: isLocalPage() };
}

function ChooseAddress({ state, onDone }: { state: Extract<RelayUiState, { phase: 'choose-address' }>; onDone: () => void }) {
  const m = useMessages(relayMessages);
  const bridge = getDesktopBridge()?.relay;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pick = async (name: string | null) => {
    if (!bridge) return;
    setBusy(true);
    setError('');
    const r = await bridge.choose(name);
    setBusy(false);
    if (!r.ok) setError(r.error ?? '');
    else onDone();
  };
  const first = state.hostnames[0];
  return (
    <Dialog
      onClose={() => void bridge?.cancel()}
      busy={busy}
      title={m('relay.keepTitle')}
      description={m('relay.keepDesc')}
      icon={
        <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
          <PlugIcon className="size-4" />
        </span>
      }
      className="max-w-md"
      footer={
        <>
          <button type="button" className="btn" disabled={busy} onClick={() => void pick(null)}>
            {m('relay.useNew')}
          </button>
          <button type="button" className="btn-primary" data-dialog-focus disabled={busy} onClick={() => void pick(first.name)}>
            {m('relay.keep')}
          </button>
        </>
      }
    >
      <div className="space-y-2.5 text-sm">
        <div className="rounded-xl border border-line bg-sidebar p-3">
          <code className="block break-all font-mono text-xs text-fg">{first.name}</code>
          {first.inUseBy && <p className="mt-1.5 text-xs text-warn">{m('relay.inUseBy', { name: first.inUseBy })}</p>}
        </div>
        {error && <p className="rounded-lg bg-err/10 px-3 py-2 text-xs text-err">{error}</p>}
      </div>
    </Dialog>
  );
}

/** Routine Webhook 面板：地址是本机地址时显示，开启后由调用方重新读取地址 */
export function RelayInlineEntry({ onEnabled }: { onEnabled: () => void }) {
  const m = useMessages(relayMessages);
  const { bridge, state, local } = useRelay();
  const [error, setError] = useState('');
  useEffect(() => {
    if (state?.phase === 'on') onEnabled();
  }, [state?.phase, onEnabled]);

  if (!local) return <span className="text-warn">{m('relay.unreachable')}</span>;
  if (!bridge || state?.phase === 'unavailable') {
    return (
      <span className="inline-flex items-center gap-1.5 text-warn">
        <span>{m('relay.unreachable')}</span>
        <span className="text-muted">· {m('relay.useDesktop')}</span>
      </span>
    );
  }
  if (state?.phase === 'on') {
    const online = state.tunnel === 'online';
    return (
      <span className="inline-flex items-center gap-2">
        <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-panel px-2 py-0.5 text-[11px] text-muted">
          <span className={`size-1.5 rounded-full ${online ? 'bg-ok' : state.tunnel === 'connecting' ? 'bg-warn' : 'bg-muted/50'}`} />
          {online ? m('relay.online') : state.tunnel === 'connecting' ? m('relay.connecting') : m('relay.offline')}
        </span>
        <Link href="/account#relay" className="text-[11px] font-medium text-accent hover:underline">
          {m('relay.manage')} ›
        </Link>
      </span>
    );
  }
  if (state?.phase === 'waiting-login') {
    return (
      <span className="inline-flex flex-wrap items-center gap-2 rounded-lg border border-accent/25 bg-accent-soft/40 px-2.5 py-1 text-[11px]">
        <span className="inline-flex items-center gap-1.5 text-fg">
          <span className="size-1.5 animate-pulse rounded-full bg-accent" />
          {m('relay.waitingShort')}
        </span>
        <a className="inline-flex items-center gap-0.5 font-medium text-accent hover:underline" href={state.loginUrl} target="_blank" rel="noreferrer">
          {m('relay.reopen')}
          <ExternalIcon className="size-3" />
        </a>
        <button type="button" className="text-muted hover:text-fg" onClick={() => void bridge.cancel()}>{m('relay.cancel')}</button>
      </span>
    );
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <span className="text-warn">{m('relay.unreachable')}</span>
      <button
        type="button"
        className="inline-flex items-center gap-1 rounded-full bg-accent-soft px-2.5 py-0.5 text-[11px] font-medium text-accent transition hover:bg-accent/20"
        onClick={async () => {
          setError('');
          const r = await bridge.login();
          if (!r.ok) setError(r.error ?? '');
        }}
      >
        {m('relay.enable')}
        <span className="opacity-75">· {m('relay.enableHint')}</span>
      </button>
      {state?.phase === 'signed-out' && (state.notice || error) && <span className="text-err">{error || state.notice}</span>}
      {state?.phase === 'choose-address' && <ChooseAddress state={state} onDone={onEnabled} />}
    </span>
  );
}

/** Webhook 地址旁的离线标签 */
export function RelayOfflineTag({ url, state: providedState }: { url: string; state?: RelayUiState | null }) {
  const m = useMessages(relayMessages);
  const { state: fetchedState } = useRelay(providedState === undefined);
  const state = providedState === undefined ? fetchedState : providedState;
  const publicUrl = state?.phase === 'on' ? state.publicUrl.replace(/\/+$/, '') : '';
  if (state?.phase !== 'on' || !publicUrl || !url.startsWith(publicUrl)) return null;
  const online = state.tunnel === 'online';
  return (
    <span className="inline-flex items-center gap-2">
      {!online && state.tunnel !== 'connecting' && (
        <span className="rounded-full bg-hover px-2 py-0.5 text-[10px] text-muted">{m('relay.offlineTag')}</span>
      )}
      <Link href="/account#relay" className="text-[11px] font-medium text-accent hover:underline">
        {m('relay.manage')} ›
      </Link>
    </span>
  );
}

/** 设置页「云电脑与设备」里的卡片 */
export function RelayCard() {
  const m = useMessages(relayMessages);
  const { bridge, state, local } = useRelay();
  const [stats, setStats] = useState<RelayStats | null>(null);
  const [showRecent, setShowRecent] = useState(false);
  const [showMore, setShowMore] = useState(false);
  const [confirmOut, setConfirmOut] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');

  const loadStats = useCallback(() => {
    if (bridge && state?.phase === 'on' && state.tunnel === 'online') void bridge.stats().then(setStats);
  }, [bridge, state]);
  useEffect(() => { loadStats(); }, [loadStats]);

  if (!local) return null;

  const isDesktop = !!bridge && !!state && state.phase !== 'unavailable';
  const statusPill = !isDesktop ? (
    <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-line bg-sidebar px-2.5 py-0.5 text-[11px] text-muted">
      <MonitorIcon className="size-3" />
      {m('relay.useDesktop')}
    </span>
  ) : state.phase === 'on' ? (
    <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-line bg-sidebar px-2.5 py-0.5 text-[11px] text-fg">
      <span className={`size-1.5 rounded-full ${state.tunnel === 'online' ? 'bg-ok' : state.tunnel === 'connecting' ? 'animate-pulse bg-warn' : 'bg-muted/50'}`} />
      {state.tunnel === 'online' ? m('relay.online') : state.tunnel === 'connecting' ? m('relay.connecting') : m('relay.offline')}
    </span>
  ) : state.phase === 'waiting-login' ? (
    <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-accent/30 bg-accent-soft/60 px-2.5 py-0.5 text-[11px] font-medium text-accent">
      <span className="size-1.5 animate-pulse rounded-full bg-accent" />
      {m('relay.statusWaiting')}
    </span>
  ) : (
    <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-line bg-sidebar px-2.5 py-0.5 text-[11px] text-muted">
      <span className="size-1.5 rounded-full bg-muted/50" />
      {m('relay.statusOff')}
    </span>
  );

  const header = (
    <div className="flex items-start justify-between gap-3">
      <div className="flex min-w-0 items-start gap-2.5">
        <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
          <PlugIcon className="size-4" />
        </span>
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-fg">{m('relay.title')}</h2>
          <p className="mt-0.5 text-xs leading-relaxed text-muted">{m('relay.desc')}</p>
        </div>
      </div>
      {statusPill}
    </div>
  );

  if (!isDesktop) {
    return (
      <section id="relay" className="card p-4 sm:p-5">
        {header}
        <div className="mt-3.5 flex items-center gap-2 rounded-xl border border-line bg-sidebar px-3 py-2.5 text-xs text-muted">
          <MonitorIcon className="size-4 shrink-0 text-muted" />
          <span>{m('relay.useDesktopHint')}</span>
        </div>
      </section>
    );
  }

  if (state.phase !== 'on') {
    return (
      <section id="relay" className="card p-4 sm:p-5">
        {header}
        {state.phase === 'waiting-login' ? (
          <div className="mt-3.5 rounded-xl border border-accent/25 bg-accent-soft/40 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-medium text-fg">
                <span className="size-2 animate-pulse rounded-full bg-accent" />
                {m('relay.waiting')}
              </div>
              <div className="flex items-center gap-2 text-xs">
                <a
                  className="inline-flex items-center gap-1 font-medium text-accent hover:underline"
                  href={state.loginUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  {m('relay.reopen')}
                  <ExternalIcon className="size-3" />
                </a>
                <button type="button" className="text-muted hover:text-fg" onClick={() => void bridge.cancel()}>
                  {m('relay.cancel')}
                </button>
              </div>
            </div>
            <p className="mt-1.5 text-[11px] leading-relaxed text-muted">{m('relay.waitingHint')}</p>
          </div>
        ) : (
          <div className="mt-3.5 flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              className="btn-primary h-8 px-3.5 text-xs"
              onClick={async () => {
                setError('');
                const r = await bridge.login();
                if (!r.ok) setError(r.error ?? '');
              }}
            >
              {m('relay.signIn')}
            </button>
            <span className="rounded-full bg-sidebar px-2.5 py-0.5 text-[11px] text-muted">{m('relay.free')}</span>
          </div>
        )}
        {(error || (state.phase === 'signed-out' && state.notice)) && (
          <p className="mt-2.5 rounded-lg bg-err/10 px-3 py-2 text-xs text-err">
            {error || (state.phase === 'signed-out' ? state.notice : '')}
          </p>
        )}
        <div className="mt-3 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] text-muted">
          <span>{m('relay.privacy')}</span>
          <button type="button" className="font-medium text-accent hover:underline" onClick={() => setShowMore((v) => !v)}>
            {showMore ? m('relay.hideMore') : m('relay.learnMore')}
          </button>
        </div>
        {showMore && <LearnMore />}
        {state.phase === 'choose-address' && <ChooseAddress state={state} onDone={() => {}} />}
      </section>
    );
  }

  const limitHit = !!stats && stats.today >= stats.dailyLimit;
  return (
    <section id="relay" className="card p-4 sm:p-5">
      {header}
      <div className="mt-3.5 flex items-center gap-2 rounded-xl border border-line bg-code px-3 py-2">
        <code className="min-w-0 flex-1 select-all break-all font-mono text-xs text-fg">{state.publicUrl}</code>
        <button
          type="button"
          className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-accent transition hover:bg-accent-soft"
          onClick={() => navigator.clipboard.writeText(state.publicUrl).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })}
        >
          {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
          {copied ? m('relay.copied') : m('relay.copy')}
        </button>
      </div>
      <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
        {stats && stats.held > 0 && (
          <span className="rounded-full bg-warn-soft px-2 py-0.5 text-warn">{m('relay.held', { n: stats.held })}</span>
        )}
        <button type="button" className="font-medium text-accent hover:underline" onClick={() => { setShowRecent((v) => !v); loadStats(); }}>
          {m('relay.recent')} ›
        </button>
        {limitHit && <span className="text-warn">{m('relay.limitReached')}</span>}
      </div>
      {showRecent && (
        <ul className="mt-2 space-y-1 rounded-xl border border-line bg-sidebar p-2.5 text-[11px] text-muted">
          {!stats?.recent.length && <li>{m('relay.noRecent')}</li>}
          {stats?.recent.map((r, i) => (
            <li key={i} className="flex gap-2 font-mono">
              <span>{new Date(r.at).toLocaleString()}</span>
              <span className="min-w-0 flex-1 truncate text-fg">{r.path}</span>
              <span>{r.status}</span>
              <span>{m(`relay.outcome.${r.outcome}` as keyof typeof relayMessages & string)}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-3 flex items-center justify-between gap-2 border-t border-line pt-2.5 text-[11px] text-muted">
        <span className="truncate">{m('relay.accountLabel')} · {state.email}</span>
        <button type="button" className="shrink-0 hover:text-err" onClick={() => setConfirmOut(true)}>{m('relay.signOut')}</button>
      </div>
      {error && <p className="mt-2 rounded-lg bg-err/10 px-3 py-2 text-xs text-err">{error}</p>}
      {confirmOut && (
        <Dialog
          onClose={() => setConfirmOut(false)}
          title={m('relay.signOutTitle')}
          description={m('relay.signOutConfirm')}
          className="max-w-md"
          footer={
            <>
              <button type="button" className="btn" onClick={() => setConfirmOut(false)}>{m('relay.cancel')}</button>
              <button
                type="button"
                className="btn-danger border-err/30"
                data-dialog-focus
                onClick={async () => {
                  const r = await bridge.logout();
                  setConfirmOut(false);
                  if (!r.ok) setError(r.error ?? '');
                }}
              >
                {m('relay.signOutDo')}
              </button>
            </>
          }
        >
          {null}
        </Dialog>
      )}
    </section>
  );
}

function LearnMore() {
  const m = useMessages(relayMessages);
  const items = m('relay.learnMoreBody').split('\n').filter(Boolean);
  return (
    <ul className="mt-2.5 space-y-1.5 rounded-xl border border-line bg-sidebar px-3.5 py-2.5 text-[11px] leading-relaxed text-muted">
      {items.map((line, i) => (
        <li key={i} className="flex items-start gap-2">
          <span className="mt-1.5 size-1 shrink-0 rounded-full bg-accent" />
          <span>{line}</span>
        </li>
      ))}
    </ul>
  );
}
