/** Electron 桌面端 preload 注入的桥接能力（浏览器环境下为 undefined） */
export interface OpenBotDesktopBridge {
  isDesktop: true;
  platform: string;
  notify: (payload: { title: string; body?: string; link?: string; tag?: string }) => void;
  setBadgeCount: (count: number) => void;
  openServerSettings: () => void;
  onQuickChat: (callback: () => void) => () => void;
  onNavigate: (callback: (path: string) => void) => () => void;
}

declare global {
  interface Window {
    openbotDesktop?: OpenBotDesktopBridge;
  }
}

export function getDesktopBridge(): OpenBotDesktopBridge | undefined {
  return typeof window !== 'undefined' ? window.openbotDesktop : undefined;
}
