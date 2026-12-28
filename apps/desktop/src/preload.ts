import { contextBridge, ipcRenderer } from 'electron';

export interface DesktopNotifyPayload {
  title: string;
  body?: string;
  link?: string;
  tag?: string;
}

const desktopApi = {
  isDesktop: true as const,
  platform: process.platform,
  notify: (payload: DesktopNotifyPayload) => ipcRenderer.send('desktop:notify', payload),
  setBadgeCount: (count: number) => ipcRenderer.send('desktop:set-badge', count),
  openServerSettings: () => ipcRenderer.send('desktop:open-settings'),
  openExternal: (url: string) => ipcRenderer.invoke('desktop:open-external', url) as Promise<boolean>,
  canResetLocalPassword: () => ipcRenderer.invoke('desktop:can-reset-local-password') as Promise<boolean>,
  resetLocalPassword: (payload: { email?: string; password: string }) =>
    ipcRenderer.invoke('desktop:reset-local-password', payload) as Promise<{ ok: boolean; email?: string; error?: string }>,
  onQuickChat: (callback: () => void) => {
    const handler = () => callback();
    ipcRenderer.on('openbot:quick-chat', handler);
    return () => ipcRenderer.removeListener('openbot:quick-chat', handler);
  },
  onNavigate: (callback: (path: string) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, path: string) => callback(path);
    ipcRenderer.on('openbot:navigate', handler);
    return () => ipcRenderer.removeListener('openbot:navigate', handler);
  },
  /** 外网回调（Niuma Relay）：只在连着本机 Niuma Bot 时可用 */
  relay: {
    getState: () => ipcRenderer.invoke('relay:get-state'),
    login: () => ipcRenderer.invoke('relay:login'),
    choose: (reuseHostname: string | null) => ipcRenderer.invoke('relay:choose', reuseHostname),
    cancel: () => ipcRenderer.invoke('relay:cancel'),
    logout: () => ipcRenderer.invoke('relay:logout'),
    stats: () => ipcRenderer.invoke('relay:stats'),
    onState: (callback: (state: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, state: unknown) => callback(state);
      ipcRenderer.on('relay:state', handler);
      return () => ipcRenderer.removeListener('relay:state', handler);
    },
  },
};

contextBridge.exposeInMainWorld('openbotDesktop', desktopApi);

// 桌面端全局兜底：拦截所有跨源 http(s) <a> 点击（无论是否带 target="_blank" 或 rel="noopener"），
// 直接走主进程 IPC 唤起系统默认浏览器并置顶，避免 Electron 35 沙箱渲染进程中点击外链无响应。
window.addEventListener('click', (event) => {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const target = event.target as HTMLElement | null;
  const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null;
  if (!anchor || anchor.hasAttribute('download')) return;
  const rawHref = anchor.getAttribute('href')?.trim();
  if (!rawHref || rawHref.startsWith('#')) return;
  let parsed: URL;
  try {
    parsed = new URL(anchor.href);
  } catch {
    return;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
  if (window.location.protocol !== 'file:' && parsed.origin === window.location.origin) return;
  event.preventDefault();
  void ipcRenderer.invoke('desktop:open-external', parsed.href);
});

// 仅在内置的服务器连接/设置页暴露配置与本机服务托管接口
if (window.location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('openbotConnect', {
    getState: () => ipcRenderer.invoke('connect:get-state'),
    back: () => ipcRenderer.invoke('connect:back'),
    testServer: (url: string) => ipcRenderer.invoke('connect:test-server', url),
    connectServer: (url: string, name?: string) => ipcRenderer.invoke('connect:connect-server', url, name),
    removeServer: (url: string) => ipcRenderer.invoke('connect:remove-server', url),
    updateSettings: (patch: { globalShortcut?: string; minimizeToTray?: boolean; launchAtLogin?: boolean }) =>
      ipcRenderer.invoke('connect:update-settings', patch),
    // 本机服务托管
    pickProjectDir: () => ipcRenderer.invoke('local:pick-dir'),
    updateLocalConfig: (patch: { projectDir?: string; mode?: 'dev' | 'prod'; autoStart?: boolean }) =>
      ipcRenderer.invoke('local:update-config', patch),
    startService: (name: 'postgres' | 'redis' | 'api' | 'worker' | 'web') => ipcRenderer.invoke('local:start', name),
    stopService: (name: 'postgres' | 'redis' | 'api' | 'worker' | 'web') => ipcRenderer.invoke('local:stop', name),
    startAllServices: () => ipcRenderer.invoke('local:start-all'),
    stopAllServices: () => ipcRenderer.invoke('local:stop-all'),
    restartAllServices: () => ipcRenderer.invoke('local:restart-all'),
    checkLocalDeps: () => ipcRenderer.invoke('local:check-deps'),
    startAndOpenLocal: () => ipcRenderer.invoke('local:start-and-open'),
    getServiceLogs: (service?: string) => ipcRenderer.invoke('local:get-logs', service),
    clearServiceLogs: (service?: string) => ipcRenderer.invoke('local:clear-logs', service),
    onLocalStatus: (callback: (states: unknown[]) => void) => {
      const handler = (_e: Electron.IpcRendererEvent, states: unknown[]) => callback(states);
      ipcRenderer.on('local:status', handler);
      return () => ipcRenderer.removeListener('local:status', handler);
    },
    onLocalLog: (callback: (entry: unknown) => void) => {
      const handler = (_e: Electron.IpcRendererEvent, entry: unknown) => callback(entry);
      ipcRenderer.on('local:log', handler);
      return () => ipcRenderer.removeListener('local:log', handler);
    },
    // 云电脑镜像
    getSandboxStatus: () => ipcRenderer.invoke('sandbox:status'),
    buildSandboxImage: () => ipcRenderer.invoke('sandbox:build'),
    cancelSandboxBuild: () => ipcRenderer.invoke('sandbox:cancel'),
    onSandboxBuild: (callback: (e: { state: string; error?: string }) => void) => {
      const handler = (_e: Electron.IpcRendererEvent, e: { state: string; error?: string }) => callback(e);
      ipcRenderer.on('sandbox:build', handler);
      return () => ipcRenderer.removeListener('sandbox:build', handler);
    },
    onSandboxLog: (callback: (line: string) => void) => {
      const handler = (_e: Electron.IpcRendererEvent, line: string) => callback(line);
      ipcRenderer.on('sandbox:log', handler);
      return () => ipcRenderer.removeListener('sandbox:log', handler);
    },
    // 云端 + 本机协同节点桥接
    updateNodeConfig: (patch: {
      enabled?: boolean;
      deviceName?: string;
      allowWrite?: boolean;
      allowShell?: boolean;
      allowAgents?: boolean;
    }) => ipcRenderer.invoke('node:update-config', patch),
    addNodeRoot: () => ipcRenderer.invoke('node:add-root'),
    removeNodeRoot: (dir: string) => ipcRenderer.invoke('node:remove-root', dir),
    reconnectNode: () => ipcRenderer.invoke('node:reconnect'),
    clearNodeActivity: () => ipcRenderer.invoke('node:clear-activity'),
    onNodeStatus: (callback: (status: unknown) => void) => {
      const handler = (_e: Electron.IpcRendererEvent, status: unknown) => callback(status);
      ipcRenderer.on('node:status', handler);
      return () => ipcRenderer.removeListener('node:status', handler);
    },
    onNodeActivity: (callback: (entry: unknown) => void) => {
      const handler = (_e: Electron.IpcRendererEvent, entry: unknown) => callback(entry);
      ipcRenderer.on('node:activity', handler);
      return () => ipcRenderer.removeListener('node:activity', handler);
    },
  });

  // 第一次打开的选择页：在这台电脑上使用 / 连接团队服务器
  contextBridge.exposeInMainWorld('openbotWelcome', {
    choose: (mode: 'local' | 'server') => ipcRenderer.invoke('welcome:choose', mode),
  });

  // 启动页接口（使用安装包自带服务时）
  contextBridge.exposeInMainWorld('openbotBoot', {
    run: () => ipcRenderer.invoke('boot:run'),
    retry: () => ipcRenderer.invoke('boot:retry'),
    killPid: (pid: number) => ipcRenderer.invoke('boot:kill-pid', pid),
    resetData: () => ipcRenderer.invoke('boot:reset-data'),
    openSettings: () => ipcRenderer.invoke('boot:open-settings'),
    openLogs: () => ipcRenderer.invoke('boot:open-logs'),
    getState: () => ipcRenderer.invoke('boot:get-state'),
    onStatus: (callback: (states: unknown[]) => void) => {
      const handler = (_e: Electron.IpcRendererEvent, states: unknown[]) => callback(states);
      ipcRenderer.on('local:status', handler);
      return () => ipcRenderer.removeListener('local:status', handler);
    },
    onLog: (callback: (entry: unknown) => void) => {
      const handler = (_e: Electron.IpcRendererEvent, entry: unknown) => callback(entry);
      ipcRenderer.on('local:log', handler);
      return () => ipcRenderer.removeListener('local:log', handler);
    },
    onReady: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on('boot:ready', handler);
      return () => ipcRenderer.removeListener('boot:ready', handler);
    },
  });

  // Spotlight 式悬浮快捷对话窗接口
  contextBridge.exposeInMainWorld('openbotQuick', {
    loadBots: () => ipcRenderer.invoke('quick:load-bots'),
    sendChat: (payload: { botId: string; text: string; openAfter?: boolean }) => ipcRenderer.invoke('quick:send', payload),
    hide: () => ipcRenderer.send('quick:hide'),
    openMain: () => ipcRenderer.send('quick:open-main'),
    onShown: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on('quick:shown', handler);
      return () => ipcRenderer.removeListener('quick:shown', handler);
    },
  });
}
