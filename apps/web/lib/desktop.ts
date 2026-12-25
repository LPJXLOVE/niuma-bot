/** 外网回调（Niuma Relay）的状态，和桌面端 relay-client.ts 的 RelayUiState 保持一致 */
export type RelayUiState =
  | { phase: 'unavailable'; reason: 'not-local' | 'not-configured' }
  | { phase: 'signed-out'; notice?: string }
  | { phase: 'waiting-login'; loginUrl: string }
  | { phase: 'choose-address'; email: string; hostnames: { name: string; inUseBy: string | null }[] }
  | { phase: 'on'; email: string; publicUrl: string; tunnel: 'connecting' | 'online' | 'offline' | 'revoked' | 'suspended' | 'stopped'; error?: string };

export interface RelayStats {
  held: number;
  today: number;
  dailyLimit: number;
  recent: { at: number; path: string; status: number; outcome: string }[];
}

type RelayResult = { ok: boolean; error?: string };

/** Electron 桌面端 preload 注入的桥接能力（浏览器环境下为 undefined） */
export interface OpenBotDesktopBridge {
  isDesktop: true;
  platform: string;
  notify: (payload: { title: string; body?: string; link?: string; tag?: string }) => void;
  setBadgeCount: (count: number) => void;
  openServerSettings: () => void;
  openExternal?: (url: string) => Promise<boolean>;
  canResetLocalPassword?: () => Promise<boolean>;
  resetLocalPassword?: (payload: { email?: string; password: string }) => Promise<{ ok: boolean; email?: string; error?: string }>;
  onQuickChat: (callback: () => void) => () => void;
  onNavigate: (callback: (path: string) => void) => () => void;
  /** 旧版桌面端没有 */
  relay?: {
    getState: () => Promise<RelayUiState>;
    login: () => Promise<RelayResult>;
    choose: (reuseHostname: string | null) => Promise<RelayResult>;
    cancel: () => Promise<void>;
    logout: () => Promise<RelayResult>;
    stats: () => Promise<RelayStats | null>;
    onState: (callback: (state: RelayUiState) => void) => () => void;
  };
}

declare global {
  interface Window {
    openbotDesktop?: OpenBotDesktopBridge;
  }
}

export function getDesktopBridge(): OpenBotDesktopBridge | undefined {
  return typeof window !== 'undefined' ? window.openbotDesktop : undefined;
}

const DESKTOP_NOTIFY_KEY = 'openbot:desktop-notify';

/** 桌面端原生系统通知开关（默认开启，存在当前桌面端 localStorage） */
export function isDesktopNotifyEnabled(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    return window.localStorage.getItem(DESKTOP_NOTIFY_KEY) !== '0';
  } catch {
    return true;
  }
}

export function setDesktopNotifyEnabled(enabled: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(DESKTOP_NOTIFY_KEY, enabled ? '1' : '0');
  } catch {}
}
