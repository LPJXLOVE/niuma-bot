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
