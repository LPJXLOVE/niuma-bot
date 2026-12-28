import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  screen,
  session,
  shell,
  systemPreferences,
  Tray,
  type MenuItemConstructorOptions,
} from 'electron';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { SandboxImageBuilder } from './sandbox-image.js';
import { describeConnectError, notNiumaBotMessage } from './connect-errors.js';
import { recordVerifiedChain } from './trusted-chain.js';
import { INVITE_SCHEME, findInviteArg, parseInviteLink } from './invite-link.js';
import { needsWelcome, shouldBootLocal, type StartMode, type StartupInput } from './boot-mode.js';
import { BUNDLED_PORTS, localApiFor } from './ports.js';
import { primeLoginShellPath } from './shell-env.js';
import {
  loadConfig,
  normalizeServerUrl,
  recordServer,
  removeServer,
  saveConfig,
  type DesktopConfig,
} from './config.js';
import {
  ALL_SERVICES,
  appPorts,
  checkLocalDeps,
  checkPortConflicts,
  ensureLocalAdminToken,
  findBundle,
  resetEmbeddedData,
  setUserDataDir,
  LocalServiceManager,
  validateProjectDir,
  type ServiceLogEntry,
  type ServiceName,
  type ServiceState,
} from './local-services.js';
import {
  DesktopNodeClient,
  type NodeActivityEntry,
  type NodeBridgeStatus,
} from './node-client.js';
import { RelayClient, type LocalTarget } from './relay-client.js';

// 测试 / 多实例：单实例锁按 userData 目录区分，所以要在加锁前设置
if (process.env.OPENBOT_USER_DATA) app.setPath('userData', process.env.OPENBOT_USER_DATA);

// 单实例锁：避免重复打开多个桌面端窗口
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

const APP_NAME = 'Niuma Bot';
const ASSETS_DIR = path.join(__dirname, '..', 'assets');
const CONNECT_HTML = path.join(__dirname, '..', 'renderer', 'connect.html');
const BOOT_HTML = path.join(__dirname, '..', 'renderer', 'boot.html');
/** 本机服务就绪后在启动页多停留的时间，和 boot.html 里睁眼 + 淡出动画的总时长对应 */
const BOOT_READY_HOLD_MS = 1400;
const WELCOME_HTML = path.join(__dirname, '..', 'renderer', 'welcome.html');
/** 安装包自带服务的网页地址（专用端口，见 ports.ts） */
const LOCAL_URL = `http://localhost:${BUNDLED_PORTS.web}`;
const QUICK_HTML = path.join(__dirname, '..', 'renderer', 'quick-chat.html');
const PRELOAD_JS = path.join(__dirname, 'preload.js');

let config: DesktopConfig;
let mainWindow: BrowserWindow | null = null;
let quickWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let cleanupDone = false;
let unreadCount = 0;
let lastLoadError: string | null = null;
let registeredShortcut: string | null = null;
let localServices: LocalServiceManager;
let nodeClient: DesktopNodeClient;
let relayClient: RelayClient;

function appIcon() {
  return nativeImage.createFromPath(path.join(ASSETS_DIR, 'icon.png'));
}

function trayIcon() {
  const img = nativeImage.createFromPath(path.join(ASSETS_DIR, 'tray.png'));
  return img.resize({ width: process.platform === 'darwin' ? 18 : 24, height: process.platform === 'darwin' ? 18 : 24 });
}

function getAllowedOrigin(): string | null {
  if (!config.serverUrl) return null;
  try {
    return new URL(config.serverUrl).origin;
  } catch {
    return null;
  }
}

function isFileSender(event: Electron.IpcMainInvokeEvent): boolean {
  const url = event.senderFrame?.url ?? event.sender.getURL();
  return url.startsWith('file://');
}

/** 在系统外部浏览器打开 http(s) 链接并置顶；macOS 上 Chrome 应用商店链接优先唤起 Google Chrome */
async function openExternalUrl(raw: string): Promise<boolean> {
  const url = String(raw ?? '').trim();
  if (!/^https?:\/\//i.test(url)) return false;
  try {
    const u = new URL(url);
    if (
      process.platform === 'darwin'
      && (u.hostname === 'chromewebstore.google.com' || u.hostname === 'chrome.google.com')
      && existsSync('/Applications/Google Chrome.app')
    ) {
      const ok = await new Promise<boolean>((resolve) => {
        execFile('open', ['-a', 'Google Chrome', url], (err) => resolve(!err));
      });
      if (ok) return true;
    }
    try {
      await shell.openExternal(url, process.platform === 'darwin' ? { activate: true } : undefined);
      return true;
    } catch (e) {
      if (process.platform === 'darwin') {
        const ok = await new Promise<boolean>((resolve) => {
          execFile('open', [url], (err) => resolve(!err));
        });
        if (ok) return true;
      } else if (process.platform === 'win32') {
        // rundll32 直接调用系统 URL 处理器，不经过 cmd.exe，不会因 URL 中的 & 被截断
        const ok = await new Promise<boolean>((resolve) => {
          execFile('rundll32.exe', ['url.dll,FileProtocolHandler', url], { windowsHide: true }, (err) => resolve(!err));
        });
        if (ok) return true;
      }
      throw e;
    }
  } catch (e) {
    console.error('[desktop] openExternal failed:', url, e);
    return false;
  }
}

function showWindow(focus = true) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  if (focus) {
    if (process.platform === 'darwin') app.focus({ steal: true });
    mainWindow.focus();
  }
}

function createQuickWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 640,
    height: 224,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    hasShadow: false,
    webPreferences: {
      preload: PRELOAD_JS,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // 阻止网页 <video> / 云电脑 requestFullscreen 触发 macOS 原生 Space 全屏切换，
      // 避免动画被系统打断后瞬间退出回弹，改为在当前窗口内即时铺满
      disableHtmlFullscreenWindowResize: true,
    },
  });
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.on('blur', () => {
    if (!win.isDestroyed() && win.isVisible()) win.hide();
  });
  win.on('closed', () => {
    if (quickWindow === win) quickWindow = null;
  });
  void win.loadFile(QUICK_HTML);
  return win;
}

function positionQuickWindow(win: BrowserWindow) {
  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  const { x, y, width, height } = display.workArea;
  const [winW] = win.getSize();
  const targetX = Math.round(x + (width - winW) / 2);
  const targetY = Math.round(y + Math.min(180, height * 0.2));
  win.setPosition(targetX, targetY, false);
}

function triggerQuickChat() {
  if (!quickWindow || quickWindow.isDestroyed()) {
    quickWindow = createQuickWindow();
    quickWindow.once('ready-to-show', () => {
      if (!quickWindow || quickWindow.isDestroyed()) return;
      positionQuickWindow(quickWindow);
      quickWindow.show();
      if (process.platform === 'darwin') app.focus({ steal: true });
      quickWindow.focus();
      quickWindow.webContents.send('quick:shown');
    });
    return;
  }
  if (quickWindow.isVisible() && quickWindow.isFocused()) {
    quickWindow.hide();
    return;
  }
  positionQuickWindow(quickWindow);
  quickWindow.show();
  if (process.platform === 'darwin') app.focus({ steal: true });
  quickWindow.focus();
  quickWindow.webContents.send('quick:shown');
}

/** 根据已配置的 serverUrl 解析实际 API 基址（兼容本机网页、API 分两个端口与生产同域 Caddy） */
async function resolveApiBase(): Promise<string | null> {
  if (!config.serverUrl) return null;
  const base = config.serverUrl;
  try {
    const res = await session.defaultSession.fetch(`${base}/api/auth/state`);
    if (res.ok) return base;
  } catch {
    // 尝试开发端口回退
  }
  try {
    const localApi = localApiFor(base);
    if (localApi) {
      const res = await session.defaultSession.fetch(`${localApi}/api/auth/state`);
      if (res.ok) return localApi;
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * 设置页会替换掉主窗口里的聊天页：记下打开设置前所在的聊天页地址，设置页的「返回聊天」回到原来那个对话。
 * 在设置页里切标签（再次调用 openConnectPage）时保留；从启动页、欢迎页或加载失败进来时没有可返回的页面。
 */
let settingsReturnUrl: string | null = null;

function openConnectPage(errorMsg?: string | null, tab: 'connect' | 'local' | 'node' | 'settings' = 'connect', extraQuery: Record<string, string> = {}) {
  lastLoadError = errorMsg ?? null;
  if (!mainWindow || mainWindow.isDestroyed()) {
    settingsReturnUrl = null;
    createMainWindow(true, tab);
    return;
  }
  const current = mainWindow.webContents.getURL();
  if (errorMsg) settingsReturnUrl = null;
  else if (/^https?:/i.test(current)) settingsReturnUrl = current;
  else if (!current.includes('connect.html')) settingsReturnUrl = null;
  showWindow(true);
  void mainWindow.loadFile(CONNECT_HTML, { query: { tab, ...extraQuery } });
}

/** 设置页能返回的聊天页：只认当前连着的那个服务器（设置里换了或删了服务器，就回到当前服务器的首页） */
function settingsBackTarget(): string | null {
  if (!config.serverUrl) return null;
  try {
    if (settingsReturnUrl && new URL(settingsReturnUrl).origin === new URL(config.serverUrl).origin) return settingsReturnUrl;
  } catch {
    // 地址格式不对：回首页
  }
  return config.serverUrl;
}

/** 邀请链接（niumabot://connect?url=…）：只把地址填进连接页并检测，必须由用户确认后才连接 */
let pendingInvite: string | null = findInviteArg(process.argv);
function handleInvite(raw: string) {
  if (!app.isReady() || !config) {
    pendingInvite = raw; // 应用还没准备好：等 ready 后处理
    return;
  }
  const invite = parseInviteLink(raw);
  if (!invite) {
    openConnectPage('邀请链接格式不正确或不安全，已忽略。请向管理员重新获取邀请链接。');
    showWindow(true);
    return;
  }
  if (invite.url === config.serverUrl && mainWindow && !mainWindow.isDestroyed()) {
    showWindow(true); // 已经连着这个服务器了
    return;
  }
  const wasMissing = !mainWindow || mainWindow.isDestroyed();
  openConnectPage(null, 'connect', { invite: invite.url, inviteName: invite.name });
  if (wasMissing) showWindow(true);
}

function bundleComplete(): boolean {
  const b = findBundle();
  return !!(b && b.postgres && b.redis);
}

/**
 * 使用安装包自带的本机服务：此时打开应用要先走启动页（拉起数据库和服务、显示进度、出错给修复办法），
 * 就绪后再进入网页。规则见 boot-mode.ts：带内置服务的安装包第一次打开就直接走这里。
 */
function startupInput(): StartupInput {
  const { projectDir, mode } = config.localServices;
  return {
    bundleComplete: bundleComplete(),
    devRepo: mode === 'dev' && !!projectDir && validateProjectDir(projectDir).ok,
    serverUrl: config.serverUrl,
    localUrl: LOCAL_URL,
    startMode: config.startMode,
  };
}

function bootModeActive(): boolean {
  return shouldBootLocal(startupInput());
}

function welcomeActive(): boolean {
  return needsWelcome(startupInput());
}

function setStartMode(mode: StartMode) {
  if (config.startMode !== mode) config = saveConfig({ ...config, startMode: mode });
}

let bootRunning = false;
let sandboxBuilder: SandboxImageBuilder | null = null;
let builder: () => SandboxImageBuilder = () => {
  throw new Error('云电脑镜像构建器还没初始化');
};

/**
 * App 更新带来了新的云电脑构建文件、本机镜像还是旧的：在后台重建（旧镜像在构建完成前照常可用）。
 * 只处理「已经建过、但过期」的镜像；从没建过的仍由用户在「本机服务托管」页手动构建（约 1GB）。
 * 新镜像在本机服务下次启动时用上（服务端发现容器的镜像变了会重建容器，/workspace 数据卷保留）。
 */
async function refreshOutdatedSandboxImage() {
  try {
    const st = await builder().status();
    if (st.docker !== 'ok' || st.image !== 'outdated' || !st.sourceDir || st.building) return;
    console.log('[sandbox] 云电脑镜像过期，后台重建');
    const r = await builder().build();
    if (!r.ok) console.warn('[sandbox] 云电脑镜像重建没能开始：', r.error);
  } catch (err) {
    console.warn('[sandbox] 检查云电脑镜像失败：', err);
  }
}

function loadConfiguredServer(skipBoot = false) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (welcomeActive()) {
    void mainWindow.loadFile(WELCOME_HTML);
    return;
  }
  if (!skipBoot && bootModeActive()) {
    void mainWindow.loadFile(BOOT_HTML);
    return;
  }
  if (!config.serverUrl) {
    void mainWindow.loadFile(CONNECT_HTML);
    return;
  }
  lastLoadError = null;
  relayClient?.syncPublicUrl();
  void mainWindow.loadURL(config.serverUrl);
}

function updateUnreadBadge(count: number) {
  unreadCount = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0));
  if (process.platform === 'darwin' || process.platform === 'linux') {
    app.setBadgeCount(unreadCount);
  }
  if (tray && !tray.isDestroyed()) {
    tray.setToolTip(unreadCount > 0 ? `${APP_NAME}（${unreadCount} 条未读）` : APP_NAME);
  }
}

function registerAppShortcut(): { ok: boolean; error?: string } {
  if (registeredShortcut) {
    globalShortcut.unregister(registeredShortcut);
    registeredShortcut = null;
  }
  const accel = config.globalShortcut.trim();
  if (!accel) return { ok: true };
  try {
    const ok = globalShortcut.register(accel, () => triggerQuickChat());
    if (!ok) {
      return { ok: false, error: `快捷键 ${accel} 已被其他应用占用` };
    }
    registeredShortcut = accel;
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message ?? '无效的快捷键格式' };
  }
}

function applyLaunchAtLogin() {
  try {
    if (process.platform === 'darwin' || process.platform === 'win32') {
      app.setLoginItemSettings({ openAtLogin: config.launchAtLogin });
    }
  } catch {
    // 开发模式下部分环境不支持 setLoginItemSettings，静默忽略
  }
}

function buildTrayMenu(): Menu {
  const recentItems: MenuItemConstructorOptions[] = config.recentServers.map((s) => ({
    label: s.name ? `${s.name} (${s.url})` : s.url,
    type: 'radio',
    checked: s.url === config.serverUrl,
    click: () => {
      config = recordServer(config, s.url, s.name);
      refreshMenus();
      showWindow(true);
      loadConfiguredServer();
    },
  }));

  const states = localServices ? localServices.getStates() : [];
  const running = localServices ? localServices.runningCount() : 0;
  const localMenuItems: MenuItemConstructorOptions[] = [
    {
      label: '启动全部本机服务',
      enabled: running < ALL_SERVICES.length,
      click: () => {
        const res = localServices.startAll(config.localServices.projectDir, config.localServices.mode);
        if (!res.ok) openConnectPage(res.error, 'local');
      },
    },
    {
      label: '停止全部本机服务',
      enabled: running > 0,
      click: () => { void localServices.stopAll(); },
    },
    {
      label: '重启全部本机服务',
      enabled: running > 0,
      click: () => { void localServices.restartAll(config.localServices.projectDir, config.localServices.mode); },
    },
    { type: 'separator' },
    ...states.map((st): MenuItemConstructorOptions => ({
      label: `${st.status === 'running' ? '● ' : st.status === 'error' ? '▲ ' : '○ '}${st.label}`,
      click: () => {
        if (st.status === 'running' || st.status === 'starting') {
          void localServices.stop(st.name);
        } else {
          const res = localServices.start(st.name, config.localServices.projectDir, config.localServices.mode);
          if (!res.ok) openConnectPage(res.error, 'local');
        }
      },
    })),
    { type: 'separator' },
    { label: '打开本机服务面板与日志…', click: () => openConnectPage(null, 'local') },
  ];

  return Menu.buildFromTemplate([
    {
      label: mainWindow?.isVisible() ? '隐藏 Niuma Bot' : '打开 Niuma Bot',
      click: () => {
        if (mainWindow?.isVisible()) {
          mainWindow.hide();
        } else {
          showWindow(true);
        }
        refreshMenus();
      },
    },
    {
      label: '快捷对话',
      accelerator: config.globalShortcut || undefined,
      click: () => triggerQuickChat(),
    },
    { type: 'separator' },
    {
      label: `本机服务（运行中 ${running}/${ALL_SERVICES.length}）`,
      submenu: localMenuItems,
    },
    {
      label: `本机节点桥接（${nodeClient?.getStatus().state === 'connected' ? '已连接' : config.nodeBridge.enabled ? '重连中' : '未启用'}）`,
      submenu: [
        {
          label: config.nodeBridge.enabled ? '暂停本机节点桥接' : '启用本机节点桥接',
          click: () => {
            config = saveConfig({ ...config, nodeBridge: { ...config.nodeBridge, enabled: !config.nodeBridge.enabled } });
            nodeClient.updateConfig(config.nodeBridge);
            refreshMenus();
          },
        },
        { label: '管理授权目录与权限…', click: () => openConnectPage(null, 'node') },
      ],
    },
    {
      label: '切换服务器',
      submenu: [
        ...recentItems,
        ...(recentItems.length ? [{ type: 'separator' as const }] : []),
        { label: '服务器与客户端设置…', click: () => openConnectPage(null, 'connect') },
      ],
    },
    {
      label: '重新加载页面',
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          if (mainWindow.webContents.getURL().startsWith('file://') && config.serverUrl) {
            loadConfiguredServer();
          } else {
            mainWindow.webContents.reload();
          }
        }
      },
    },
    { type: 'separator' },
    {
      label: '关闭窗口时最小化到托盘',
      type: 'checkbox',
      checked: config.minimizeToTray,
      click: (item) => {
        config = saveConfig({ ...config, minimizeToTray: item.checked });
        refreshMenus();
      },
    },
    ...(process.platform === 'darwin' || process.platform === 'win32'
      ? [{
          label: '开机自动启动',
          type: 'checkbox' as const,
          checked: config.launchAtLogin,
          click: (item: Electron.MenuItem) => {
            config = saveConfig({ ...config, launchAtLogin: item.checked });
            applyLaunchAtLogin();
  if (pendingInvite) {
    const link = pendingInvite;
    pendingInvite = null;
    handleInvite(link);
  }
            refreshMenus();
          },
        }]
      : []),
    { type: 'separator' },
    {
      label: '退出 Niuma Bot',
      accelerator: 'CommandOrControl+Q',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
}

function buildAppMenu(): Menu {
  const isMac = process.platform === 'darwin';
  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [{
          label: APP_NAME,
          submenu: [
            { role: 'about' as const, label: '关于 Niuma Bot' },
            { type: 'separator' as const },
            { label: '服务器与客户端设置…', accelerator: 'Command+,', click: () => openConnectPage(null) },
            { type: 'separator' as const },
            { role: 'hide' as const, label: '隐藏 Niuma Bot' },
            { role: 'hideOthers' as const, label: '隐藏其他' },
            { role: 'unhide' as const, label: '全部显示' },
            { type: 'separator' as const },
            {
              label: '退出 Niuma Bot',
              accelerator: 'Command+Q',
              click: () => {
                isQuitting = true;
                app.quit();
              },
            },
          ],
        }]
      : [{
          label: '文件',
          submenu: [
            { label: '服务器与客户端设置…', accelerator: 'Ctrl+,', click: () => openConnectPage(null) },
            { type: 'separator' as const },
            {
              label: '退出',
              accelerator: 'Ctrl+Q',
              click: () => {
                isQuitting = true;
                app.quit();
              },
            },
          ],
        }]),
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '快捷对话', click: () => triggerQuickChat() },
        { type: 'separator' },
        { role: 'reload', label: '重新加载' },
        { role: 'forceReload', label: '强制重新加载' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '切换全屏' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        ...(isMac ? [{ type: 'separator' as const }, { role: 'front' as const, label: '前置全部窗口' }] : [{ role: 'close' as const, label: '关闭窗口' }]),
      ],
    },
  ];
  return Menu.buildFromTemplate(template);
}

function refreshMenus() {
  Menu.setApplicationMenu(buildAppMenu());
  if (tray && !tray.isDestroyed()) {
    tray.setContextMenu(buildTrayMenu());
  }
}

function createTray() {
  if (tray && !tray.isDestroyed()) return;
  tray = new Tray(trayIcon());
  tray.setToolTip(APP_NAME);
  tray.setContextMenu(buildTrayMenu());
  tray.on('click', () => {
    if (process.platform === 'darwin') return;
    if (mainWindow?.isVisible()) {
      mainWindow.hide();
    } else {
      showWindow(true);
    }
    refreshMenus();
  });
}

function createMainWindow(forceConnectPage = false, initialTab: 'connect' | 'local' | 'node' | 'settings' = 'connect') {
  const bounds = config.windowBounds;
  mainWindow = new BrowserWindow({
    title: APP_NAME,
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    minWidth: 900,
    minHeight: 620,
    icon: appIcon(),
    show: false,
    backgroundColor: '#0f1115',
    webPreferences: {
      preload: PRELOAD_JS,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // 阻止网页 <video> / 云电脑 requestFullscreen 触发 macOS 原生 Space 全屏切换，
      // 避免动画被系统打断后瞬间退出回弹，改为在当前窗口内即时铺满
      disableHtmlFullscreenWindowResize: true,
    },
  });

  if (bounds.maximized) {
    mainWindow.maximize();
  }

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });

  // 记住窗口位置与大小
  let saveTimer: NodeJS.Timeout | null = null;
  const scheduleBoundsSave = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isFullScreen()) return;
      const maximized = mainWindow.isMaximized();
      const b = maximized ? config.windowBounds : mainWindow.getBounds();
      config = saveConfig({
        ...config,
        windowBounds: { x: b.x, y: b.y, width: b.width, height: b.height, maximized },
      });
    }, 300);
  };
  mainWindow.on('resize', scheduleBoundsSave);
  mainWindow.on('move', scheduleBoundsSave);
  mainWindow.on('show', () => {
    refreshMenus();
    relayClient?.pollNow();
  });
  mainWindow.on('focus', () => relayClient?.pollNow());
  mainWindow.on('hide', () => refreshMenus());

  // 关闭窗口时默认最小化到托盘
  mainWindow.on('close', (event) => {
    if (!isQuitting && config.minimizeToTray) {
      event.preventDefault();
      mainWindow?.hide();
      refreshMenus();
    }
  });

  // 外部链接用系统默认浏览器打开并置顶（Chrome 应用商店优先用 Google Chrome）
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const allowedOrigin = getAllowedOrigin();
    try {
      const target = new URL(url);
      if (allowedOrigin && target.origin === allowedOrigin) {
        return { action: 'allow' };
      }
    } catch {
      return { action: 'deny' };
    }
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void openExternalUrl(url);
    }
    return { action: 'deny' };
  });

  // 不带 target="_blank" 的跨源 http(s) 导航同样交由系统浏览器打开，不劫持桌面端主窗口
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('http://') && !url.startsWith('https://')) return;
    const allowedOrigin = getAllowedOrigin();
    try {
      const target = new URL(url);
      if (allowedOrigin && target.origin === allowedOrigin) return;
    } catch {
      return;
    }
    event.preventDefault();
    void openExternalUrl(url);
  });

  // 加载失败时回到内置服务器设置页并提示原因
  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 /* ERR_ABORTED */) return;
    if (validatedURL.startsWith('file://')) return;
    openConnectPage(`无法连接到 ${validatedURL}（${errorDescription || `错误码 ${errorCode}`}）`);
  });

  if (forceConnectPage || (!config.serverUrl && !bootModeActive() && !welcomeActive())) {
    void mainWindow.loadFile(CONNECT_HTML, { query: { tab: initialTab } });
  } else {
    loadConfiguredServer();
  }
}

async function testOpenBotServer(rawUrl: string): Promise<{
  ok: boolean;
  url?: string;
  latencyMs?: number;
  needsSetup?: boolean;
  loggedIn?: boolean;
  error?: string;
}> {
  let url: string;
  try {
    url = normalizeServerUrl(rawUrl);
    if (!url) return { ok: false, error: '请输入服务器地址' };
  } catch (err: any) {
    return { ok: false, error: err?.message ?? '地址格式不正确' };
  }

  // 用和窗口相同的 Chromium 网络栈检测：证书信任（含系统钥匙串里的公司根证书）、代理设置都和真正打开页面时一致。
  // 用 Node 的 fetch 会出现「检测失败但其实能连」或反过来的情况。
  const candidates = [url];
  // 本机：网页和 API 是两个端口
  const localApi = localApiFor(url);
  if (localApi) candidates.push(localApi);

  const started = Date.now();
  let netErr: unknown = null;
  let httpStatus: number | null = null;
  for (const base of candidates) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await session.defaultSession.fetch(`${base}/api/auth/state`, { signal: controller.signal });
      httpStatus = res.status;
      if (res.ok) {
        const json = (await res.json().catch(() => null)) as { needsSetup?: boolean; user?: unknown } | null;
        // 必须带 Niuma Bot 的特征字段，否则随便一个返回 200 的网站都会被当成服务器
        if (json && typeof json.needsSetup === 'boolean') {
          return { ok: true, url, latencyMs: Date.now() - started, needsSetup: json.needsSetup, loggedIn: Boolean(json.user) };
        }
      }
    } catch (err) {
      netErr = err;
    } finally {
      clearTimeout(timer);
    }
  }
  // 只要有一个候选拿到了 HTTP 响应，说明网络是通的，问题是「不是 Niuma Bot」；否则报网络层的错误
  if (httpStatus !== null) return { ok: false, url, error: notNiumaBotMessage(httpStatus) };
  return { ok: false, url, error: describeConnectError(netErr, url) };
}

/**
 * 外网回调转发到哪里：只在连着本机 Niuma Bot 时有值。
 * 安装包自带服务的数据目录在 userData/data；源码仓库开发模式是仓库下的 data。
 */
function relayLocalTarget(): LocalTarget | null {
  if (!config?.serverUrl) return null;
  const api = localApiFor(config.serverUrl);
  if (!api) return null;
  const u = new URL(api);
  const bundled = u.port === String(BUNDLED_PORTS.api);
  const projectDir = config.localServices.projectDir;
  return {
    apiBase: `http://127.0.0.1:${u.port}`,
    sessionApiBase: api,
    dataDir: bundled
      ? path.join(app.getPath('userData'), 'data')
      : process.env.DATA_DIR
        ? path.resolve(process.env.DATA_DIR)
        : projectDir
          ? path.join(projectDir, 'data')
          : null,
  };
}

/** 外网回调的接口只给本机 Niuma Bot 的页面用 */
function relaySenderOk(event: Electron.IpcMainInvokeEvent): boolean {
  const target = relayLocalTarget();
  const url = event.senderFrame?.url ?? '';
  if (!target || !config.serverUrl || !url) return false;
  try {
    return new URL(url).origin === new URL(config.serverUrl).origin;
  } catch {
    return false;
  }
}

function registerIpc() {
  // 外网回调（Niuma Relay）
  ipcMain.handle('relay:get-state', (event) => {
    if (!relaySenderOk(event)) return { phase: 'unavailable', reason: 'not-local' };
    relayClient.pollNow();
    return relayClient.getState();
  });
  ipcMain.handle('relay:login', (event) => (relaySenderOk(event) ? relayClient.login() : { ok: false, error: '请在桌面端连接本机 Niuma Bot 后开启' }));
  ipcMain.handle('relay:choose', (event, reuseHostname: unknown) =>
    relaySenderOk(event) ? relayClient.choose(typeof reuseHostname === 'string' ? reuseHostname : null) : { ok: false });
  ipcMain.handle('relay:cancel', (event) => { if (relaySenderOk(event)) relayClient.cancelLogin(); });
  ipcMain.handle('relay:logout', (event) => (relaySenderOk(event) ? relayClient.logout() : { ok: false }));
  ipcMain.handle('relay:stats', (event) => (relaySenderOk(event) ? relayClient.stats() : null));

  const activeNotifications = new Set<Notification>();
  ipcMain.on('desktop:notify', (_event, payload: { title?: string; body?: string; link?: string }) => {
    if (!Notification.isSupported()) return;
    const n = new Notification({
      title: String(payload?.title ?? APP_NAME),
      body: String(payload?.body ?? ''),
      icon: appIcon(),
    });
    activeNotifications.add(n);
    const cleanup = () => activeNotifications.delete(n);
    n.on('click', () => {
      cleanup();
      showWindow(true);
      if (payload?.link && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('openbot:navigate', String(payload.link));
      }
    });
    n.on('close', cleanup);
    n.on('failed', (_e, err) => {
      cleanup();
      console.warn('[desktop:notify] failed:', err);
    });
    n.show();
  });

  ipcMain.on('desktop:set-badge', (_event, count: number) => {
    updateUnreadBadge(count);
  });

  ipcMain.on('desktop:open-settings', () => {
    openConnectPage(null);
  });

  ipcMain.handle('desktop:open-external', (_event, url: string) => openExternalUrl(url));

  ipcMain.handle('desktop:can-reset-local-password', () => {
    const apiBase = localApiFor(config.serverUrl);
    return Boolean(apiBase && (process.env.ADMIN_TOKEN || ensureLocalAdminToken()));
  });

  ipcMain.handle('desktop:reset-local-password', async (_event, payload: { email?: string; password?: string }) => {
    const apiBase = localApiFor(config.serverUrl);
    if (!apiBase) return { ok: false, error: '仅本机单机版支持此重置方式' };
    const next = String(payload?.password ?? '');
    if (next.length < 8) return { ok: false, error: '新密码至少 8 位' };

    // OS 级身份确认：macOS 优先走 Touch ID，否则弹原生确认框
    if (process.platform === 'darwin' && systemPreferences.canPromptTouchID()) {
      try {
        await systemPreferences.promptTouchID('重置 Niuma Bot 本机登录密码');
      } catch {
        return { ok: false, error: '已取消本机身份验证' };
      }
    } else if (mainWindow && !mainWindow.isDestroyed()) {
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'question',
        buttons: ['取消', '确认重置'],
        defaultId: 1,
        cancelId: 0,
        title: '重置本机登录密码',
        message: '确定要重置本机 Niuma Bot 登录密码吗？',
        detail: '所有 Bot、记忆、技能与对话数据都会完整保留，仅更新登录密码。',
      });
      if (response !== 1) return { ok: false, error: '已取消重置' };
    }

    const token = process.env.ADMIN_TOKEN || ensureLocalAdminToken();
    try {
      const res = await fetch(`${apiBase}/api/auth/local-reset-password`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ ...(payload?.email?.trim() ? { email: payload.email.trim() } : {}), next }),
      });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; email?: string; error?: string };
      if (!res.ok || !body.ok) return { ok: false, error: body.error || `重置失败（${res.status}）` };
      return { ok: true, email: body.email };
    } catch (e: any) {
      return { ok: false, error: e?.message || '无法连接本机服务' };
    }
  });

  app.on('web-contents-created', (_event, contents) => {
    if (contents === mainWindow?.webContents) return;
    contents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith('http://') || url.startsWith('https://')) void openExternalUrl(url);
      return { action: 'deny' };
    });
  });

  ipcMain.handle('connect:get-state', (event) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    return {
      config,
      platform: process.platform,
      version: app.getVersion(),
      lastError: lastLoadError,
      bundled: bundleComplete(),
      localStates: localServices.getStates(),
      localLogs: localServices.getLogs('all'),
      nodeStatus: nodeClient.getStatus(),
      nodeActivities: nodeClient.getActivities(),
      canGoBack: settingsReturnUrl !== null && settingsBackTarget() !== null,
    };
  });

  ipcMain.handle('connect:back', (event) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    const target = settingsReturnUrl !== null ? settingsBackTarget() : null;
    if (!target || !mainWindow || mainWindow.isDestroyed()) return { ok: false };
    lastLoadError = null;
    void mainWindow.loadURL(target);
    return { ok: true };
  });

  ipcMain.handle('connect:test-server', async (event, rawUrl: string) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    return testOpenBotServer(rawUrl);
  });

  ipcMain.handle('connect:connect-server', async (event, rawUrl: string, name?: string) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    const url = normalizeServerUrl(rawUrl);
    if (!url) throw new Error('请输入有效的服务器地址');
    config = recordServer(config, url, name);
    refreshMenus();
    loadConfiguredServer();
    nodeClient.reconnectNow();
    return { ok: true, config };
  });

  ipcMain.handle('connect:remove-server', (event, url: string) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    config = removeServer(config, url);
    refreshMenus();
    return { ok: true, config };
  });

  ipcMain.handle('connect:update-settings', (event, patch: { globalShortcut?: string; minimizeToTray?: boolean; launchAtLogin?: boolean }) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    const prevShortcut = config.globalShortcut;
    config = saveConfig({
      ...config,
      ...(typeof patch.globalShortcut === 'string' ? { globalShortcut: patch.globalShortcut.trim() } : {}),
      ...(typeof patch.minimizeToTray === 'boolean' ? { minimizeToTray: patch.minimizeToTray } : {}),
      ...(typeof patch.launchAtLogin === 'boolean' ? { launchAtLogin: patch.launchAtLogin } : {}),
    });
    let shortcutWarning: string | undefined;
    if (config.globalShortcut !== prevShortcut) {
      const res = registerAppShortcut();
      if (!res.ok) shortcutWarning = res.error;
    }
    applyLaunchAtLogin();
    refreshMenus();
    return { ok: true, config, shortcutWarning };
  });

  // 本机服务托管 IPC
  ipcMain.handle('local:pick-dir', async (event) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    const result = await dialog.showOpenDialog(mainWindow!, {
      title: '选择 Niuma Bot 仓库目录',
      properties: ['openDirectory'],
      defaultPath: config.localServices.projectDir || undefined,
    });
    if (result.canceled || !result.filePaths[0]) return { canceled: true };
    const chosen = result.filePaths[0];
    const check = validateProjectDir(chosen);
    if (!check.ok) return { canceled: false, ok: false, error: check.error, dir: chosen };
    config = saveConfig({
      ...config,
      localServices: { ...config.localServices, projectDir: chosen },
    });
    relayClient?.syncPublicUrl();
    return { canceled: false, ok: true, dir: chosen, config };
  });

  ipcMain.handle('local:update-config', (event, patch: { projectDir?: string; mode?: 'dev' | 'prod'; autoStart?: boolean }) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    if (typeof patch.projectDir === 'string' && patch.projectDir.trim()) {
      const check = validateProjectDir(patch.projectDir);
      if (!check.ok) return { ok: false, error: check.error };
    }
    config = saveConfig({
      ...config,
      localServices: {
        ...config.localServices,
        ...(typeof patch.projectDir === 'string' ? { projectDir: patch.projectDir.trim() } : {}),
        ...(patch.mode === 'dev' || patch.mode === 'prod' ? { mode: patch.mode } : {}),
        ...(typeof patch.autoStart === 'boolean' ? { autoStart: patch.autoStart } : {}),
      },
    });
    relayClient?.syncPublicUrl();
    return { ok: true, config };
  });

  ipcMain.handle('local:start', (event, name: ServiceName) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    if (!ALL_SERVICES.includes(name)) return { ok: false, error: '未知服务' };
    return localServices.start(name, config.localServices.projectDir, config.localServices.mode);
  });

  ipcMain.handle('local:stop', async (event, name: ServiceName) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    if (!ALL_SERVICES.includes(name)) return { ok: false, error: '未知服务' };
    await localServices.stop(name);
    return { ok: true };
  });

  ipcMain.handle('local:start-all', (event) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    return localServices.startAll(config.localServices.projectDir, config.localServices.mode);
  });

  ipcMain.handle('local:stop-all', async (event) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    await localServices.stopAll();
    return { ok: true };
  });

  ipcMain.handle('local:restart-all', async (event) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    return localServices.restartAll(config.localServices.projectDir, config.localServices.mode);
  });

  ipcMain.handle('local:check-deps', async (event) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    return checkLocalDeps(config.localServices.projectDir, config.localServices.mode);
  });

  ipcMain.handle('local:start-and-open', async (event) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    if (bundleComplete()) setStartMode('local');
    const started = localServices.startAll(config.localServices.projectDir, config.localServices.mode);
    if (!started.ok) return started;
    const ready = await localServices.waitUntilReady(30000);
    if (!ready.ok) return ready;
    const { projectDir, mode } = config.localServices;
    const webUrl = `http://localhost:${appPorts(projectDir, mode).web}`;
    config = recordServer(config, webUrl, webUrl === LOCAL_URL ? '本机服务' : '本机开发服务');
    refreshMenus();
    loadConfiguredServer();
    return { ok: true };
  });


  // ── 启动页（使用安装包自带服务时）：端口检查 → 拉起服务 → 等就绪 → 进入网页 ──
  ipcMain.handle('boot:run', async (event) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    if (bootRunning) return { ok: false, kind: 'busy', error: '正在启动中' };
    bootRunning = true;
    try {
      const conflicts = await checkPortConflicts(localServices.ownedServices(), appPorts(config.localServices.projectDir, config.localServices.mode));
      if (conflicts.length > 0) return { ok: false, kind: 'ports', conflicts };
      const started = localServices.startAll(config.localServices.projectDir, config.localServices.mode);
      if (!started.ok) return { ok: false, kind: 'start', error: started.error ?? '启动失败' };
      const ready = await localServices.waitUntilReady();
      if (!ready.ok) return { ok: false, kind: 'start', error: ready.error ?? '启动失败' };
      // 启动期间用户可能点了「连接其他服务器」或邀请链接，已经离开启动页：不能把地址改回本机、把窗口拽回来。
      // 已经连上别的服务器时，本机服务没人用了，停掉省资源
      const onBootPage = () => !!mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.getURL().endsWith('/boot.html');
      if (onBootPage() && bootModeActive()) {
        // 让启动页播完「睁眼」动画再跳转；等待期间用户仍可能离开，下面会再检查一次
        event.sender.send('boot:ready');
        await new Promise((r) => setTimeout(r, BOOT_READY_HOLD_MS));
      }
      if (!onBootPage() || !bootModeActive()) {
        if (!bootModeActive()) await localServices.stopAll();
        return { ok: false, kind: 'busy', error: '已离开启动页' };
      }
      config = recordServer(config, LOCAL_URL, '本机服务');
      refreshMenus();
      loadConfiguredServer(true);
      void refreshOutdatedSandboxImage();
      return { ok: true };
    } catch (err) {
      return { ok: false, kind: 'start', error: err instanceof Error ? err.message : String(err) };
    } finally {
      bootRunning = false;
    }
  });

  ipcMain.handle('boot:retry', async (event) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    await localServices.stopAll();
    return { ok: true };
  });

  ipcMain.handle('boot:kill-pid', async (event, pid: number) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return { ok: false, error: '无效的进程' };
    // 只允许结束确实在监听我们需要的端口的进程，防止被滥用成任意 kill
    const conflicts = await checkPortConflicts(localServices.ownedServices(), appPorts(config.localServices.projectDir, config.localServices.mode));
    if (!conflicts.some((c) => c.pid === pid)) return { ok: false, error: '该进程已不再占用所需端口' };
    const c = conflicts.find((x) => x.pid === pid)!;
    const { response } = await dialog.showMessageBox(mainWindow!, {
      type: 'warning',
      buttons: ['结束进程', '取消'],
      defaultId: 1,
      cancelId: 1,
      message: `结束占用 ${c.port} 端口的进程？`,
      detail: `${c.command || '未知进程'}（PID ${pid}）。如果这是你正在运行的开发服务，它会被终止。`,
    });
    if (response !== 0) return { ok: false, error: '已取消' };
    try {
      process.kill(pid, 'SIGTERM');
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    await new Promise((r) => setTimeout(r, 800));
    return { ok: true };
  });

  ipcMain.handle('boot:reset-data', async (event) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    const { response } = await dialog.showMessageBox(mainWindow!, {
      type: 'warning',
      buttons: ['删除并重新初始化', '取消'],
      defaultId: 1,
      cancelId: 1,
      message: '重置本机数据？',
      detail: '将删除本机的数据库、对话、Bot、附件和已保存的模型 API Key，且无法恢复。仅在服务一直启动失败、确认不需要这些数据时使用。',
    });
    if (response !== 0) return { ok: false, error: '已取消' };
    await localServices.stopAll();
    resetEmbeddedData();
    return { ok: true };
  });

  // ── 第一次打开：选「在这台电脑上使用」还是「连接团队服务器」 ──
  ipcMain.handle('welcome:choose', (event, mode: unknown) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    if (mode !== 'local' && mode !== 'server') return { ok: false, error: '无效的选择' };
    setStartMode(mode);
    if (mode === 'local') {
      // 从连接页改回本机：当前选中的远程服务器不再自动打开（仍留在「已保存的服务器」里）
      if (config.serverUrl && config.serverUrl !== LOCAL_URL) config = saveConfig({ ...config, serverUrl: '' });
      refreshMenus();
      loadConfiguredServer();
    } else {
      openConnectPage(null, 'connect');
    }
    return { ok: true };
  });

  ipcMain.handle('boot:open-settings', (event) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    openConnectPage(null, 'connect');
    return { ok: true };
  });

  ipcMain.handle('boot:open-logs', (event) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    openConnectPage(null, 'local');
    return { ok: true };
  });

  ipcMain.handle('boot:get-state', (event) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    return { states: localServices.getStates(), logs: localServices.getLogs('all').slice(-200) };
  });

  // ── 云电脑镜像：检测 Docker / 镜像，在本机构建 ──
  builder = () => {
    if (!sandboxBuilder) {
      sandboxBuilder = new SandboxImageBuilder(
        (e) => sendToConnectPage('sandbox:build', e),
        (line) => sendToConnectPage('sandbox:log', line),
      );
    }
    return sandboxBuilder;
  };
  ipcMain.handle('sandbox:status', async (event) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    return { ...(await builder().status()), build: builder().getState(), logs: builder().getLogs() };
  });
  ipcMain.handle('sandbox:build', async (event) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    return builder().build();
  });
  ipcMain.handle('sandbox:cancel', (event) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    builder().cancel();
    return { ok: true };
  });

  ipcMain.handle('local:get-logs', (event, service?: ServiceName | 'all') => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    return localServices.getLogs(service);
  });

  ipcMain.handle('local:clear-logs', (event, service?: ServiceName | 'all') => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    localServices.clearLogs(service);
    return { ok: true };
  });

  // Spotlight 悬浮快捷对话窗 IPC（使用 defaultSession.fetch 自动复用主窗口登录态 Cookie）
  ipcMain.handle('quick:load-bots', async (event) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    if (!config.serverUrl) return { ok: false, error: '尚未配置 Niuma Bot 服务器地址' };
    const apiBase = await resolveApiBase();
    if (!apiBase) return { ok: false, error: `无法连接到 Niuma Bot 服务（${config.serverUrl}）` };
    try {
      const authRes = await session.defaultSession.fetch(`${apiBase}/api/auth/state`);
      const authJson = (await authRes.json().catch(() => null)) as { user?: unknown } | null;
      if (!authJson?.user) return { ok: false, error: '请先在 Niuma Bot 主窗口登录账号' };

      const botsRes = await session.defaultSession.fetch(`${apiBase}/api/bots/overview`);
      if (!botsRes.ok) return { ok: false, error: `拉取 Bot 列表失败（HTTP ${botsRes.status}）` };
      const bots = (await botsRes.json()) as Array<{ id: string; name: string; avatar: string; isPrimary?: boolean }>;
      return { ok: true, bots };
    } catch (err: any) {
      return { ok: false, error: err?.message ?? '加载 Bot 列表失败' };
    }
  });

  ipcMain.handle('quick:send', async (event, payload: { botId: string; text: string; openAfter?: boolean }) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    const apiBase = await resolveApiBase();
    if (!apiBase) return { ok: false, error: '无法连接到 Niuma Bot 服务' };
    try {
      const res = await session.defaultSession.fetch(`${apiBase}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ botId: payload.botId, text: payload.text }),
      });
      const json = (await res.json().catch(() => ({}))) as { conversationId?: string; error?: string };
      if (!res.ok) return { ok: false, error: json.error ?? `发送失败（HTTP ${res.status}）` };

      const link = json.conversationId ? `/b/${payload.botId}?c=${json.conversationId}` : `/b/${payload.botId}`;
      if (payload.openAfter) {
        if (quickWindow && !quickWindow.isDestroyed()) quickWindow.hide();
        showWindow(true);
        if (mainWindow && !mainWindow.isDestroyed()) {
          if (mainWindow.webContents.getURL().startsWith('file://') && config.serverUrl) {
            void mainWindow.loadURL(`${config.serverUrl}${link}`);
          } else {
            mainWindow.webContents.send('openbot:navigate', link);
          }
        }
      }
      return { ok: true, conversationId: json.conversationId };
    } catch (err: any) {
      return { ok: false, error: err?.message ?? '发送失败' };
    }
  });

  ipcMain.on('quick:hide', () => {
    if (quickWindow && !quickWindow.isDestroyed()) quickWindow.hide();
  });

  ipcMain.on('quick:open-main', () => {
    if (quickWindow && !quickWindow.isDestroyed()) quickWindow.hide();
    showWindow(true);
  });

  // 本机节点桥接 IPC
  ipcMain.handle('node:update-config', (event, patch: {
    enabled?: boolean;
    deviceName?: string;
    allowWrite?: boolean;
    allowShell?: boolean;
    allowAgents?: boolean;
  }) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    config = saveConfig({
      ...config,
      nodeBridge: {
        ...config.nodeBridge,
        ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
        ...(typeof patch.deviceName === 'string' && patch.deviceName.trim() ? { deviceName: patch.deviceName.trim().slice(0, 60) } : {}),
        ...(typeof patch.allowWrite === 'boolean' ? { allowWrite: patch.allowWrite } : {}),
        ...(typeof patch.allowShell === 'boolean' ? { allowShell: patch.allowShell } : {}),
        ...(typeof patch.allowAgents === 'boolean' ? { allowAgents: patch.allowAgents } : {}),
      },
    });
    nodeClient.updateConfig(config.nodeBridge);
    refreshMenus();
    return { ok: true, config, status: nodeClient.getStatus() };
  });

  ipcMain.handle('node:add-root', async (event) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    const result = await dialog.showOpenDialog(mainWindow!, {
      title: '选择授权给云端 Bot 访问的本机目录',
      properties: ['openDirectory'],
    });
    if (result.canceled || !result.filePaths[0]) return { canceled: true };
    const chosen = result.filePaths[0];
    const roots = Array.from(new Set([...config.nodeBridge.allowedRoots, chosen]));
    config = saveConfig({
      ...config,
      nodeBridge: { ...config.nodeBridge, allowedRoots: roots },
    });
    nodeClient.updateConfig(config.nodeBridge);
    return { canceled: false, ok: true, config, status: nodeClient.getStatus() };
  });

  ipcMain.handle('node:remove-root', (event, dir: string) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    const roots = config.nodeBridge.allowedRoots.filter((r) => r !== dir);
    config = saveConfig({
      ...config,
      nodeBridge: { ...config.nodeBridge, allowedRoots: roots },
    });
    nodeClient.updateConfig(config.nodeBridge);
    return { ok: true, config, status: nodeClient.getStatus() };
  });

  ipcMain.handle('node:reconnect', (event) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    nodeClient.reconnectNow();
    return { ok: true, status: nodeClient.getStatus() };
  });

  ipcMain.handle('node:clear-activity', (event) => {
    if (!isFileSender(event)) throw new Error('Forbidden');
    nodeClient.clearActivities();
    return { ok: true };
  });
}

function sendToConnectPage(channel: string, payload: unknown) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.webContents.getURL().startsWith('file://')) {
    mainWindow.webContents.send(channel, payload);
  }
}

// 改名后仍沿用旧的用户数据目录，已保存的服务器列表和登录状态不丢
// OPENBOT_USER_DATA：测试 / 多实例时指定独立的用户数据目录
app.setPath('userData', process.env.OPENBOT_USER_DATA || path.join(app.getPath('appData'), 'OpenBot'));
setUserDataDir(app.getPath('userData'));
app.setName(APP_NAME);

// macOS：点链接会触发 open-url（应用没启动时也一样，所以必须在 ready 之前注册）
app.on('open-url', (event, url) => {
  event.preventDefault();
  handleInvite(url);
});

// Windows / Linux：链接作为命令行参数传给已运行的实例
app.on('second-instance', (_event, argv) => {
  const link = findInviteArg(argv);
  if (link) handleInvite(link);
  else showWindow(true);
});

app.whenReady().then(() => {
  // 在后台读登录 shell 的 PATH，后面启动本机服务、检测本机 Agent（codex / claude / agy）都要用
  void primeLoginShellPath();
  config = loadConfig();
  // 旧版内置服务用的是 :3000，现在换成了专用端口：把记下的旧地址改过来（数据库在 userData 里，不受端口影响）
  const OLD_LOCAL_URL = 'http://localhost:3000';
  const oldEntry = config.recentServers.find((s) => s.url === OLD_LOCAL_URL);
  if (bundleComplete() && oldEntry?.name === '本机服务') {
    config = saveConfig({
      ...config,
      serverUrl: config.serverUrl === OLD_LOCAL_URL ? LOCAL_URL : config.serverUrl,
      recentServers: config.recentServers.map((s) => (s === oldEntry ? { ...s, url: LOCAL_URL } : s)),
    });
  }

  localServices = new LocalServiceManager({
    onStateChange: (states: ServiceState[]) => {
      sendToConnectPage('local:status', states);
      refreshMenus();
    },
    onLog: (entry: ServiceLogEntry) => {
      sendToConnectPage('local:log', entry);
    },
  });

  relayClient = new RelayClient({
    userDataDir: app.getPath('userData'),
    localTarget: relayLocalTarget,
    syncRemotePublicUrl: async (apiBase, url) => {
      try {
        const res = await session.defaultSession.fetch(`${apiBase}/api/settings/relay-public-url`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url }),
        });
        return res.ok;
      } catch {
        return false;
      }
    },
    onState: (state) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('relay:state', state);
    },
  });
  relayClient.init();

  nodeClient = new DesktopNodeClient({
    config: config.nodeBridge,
    resolveApiBase,
    onStatusChange: (status: NodeBridgeStatus) => {
      sendToConnectPage('node:status', status);
      refreshMenus();
    },
    onActivity: (entry: NodeActivityEntry) => {
      sendToConnectPage('node:activity', entry);
    },
  });

  // 允许已配置 Niuma Bot 域名的通知、剪贴板与全屏权限
  // （全屏：云电脑画面的「放大」按钮用网页全屏；被拒时 requestFullscreen 既不成功也不报错，按钮点了没反应）
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    const allowedOrigin = getAllowedOrigin();
    const url = webContents.getURL();
    const trusted = Boolean(allowedOrigin && url.startsWith(allowedOrigin));
    if (trusted && (permission === 'notifications' || permission === 'clipboard-sanitized-write' || permission === 'media' || permission === 'fullscreen')) {
      return callback(true);
    }
    callback(false);
  });

  // 记录 Chromium 验证通过的证书链，供节点桥接（Node 的 ws）复用；-3 = 沿用 Chromium 自己的验证结果，不改变任何信任决定
  session.defaultSession.setCertificateVerifyProc((request, callback) => {
    if (request.verificationResult === 'net::OK') recordVerifiedChain(request.hostname, request.certificate);
    callback(-3);
  });

  if (app.isPackaged) app.setAsDefaultProtocolClient(INVITE_SCHEME);

  registerIpc();
  createTray();
  createMainWindow();
  refreshMenus();
  registerAppShortcut();
  applyLaunchAtLogin();

  if (config.localServices.autoStart && config.localServices.projectDir && !bootModeActive()) {
    localServices.startAll(config.localServices.projectDir, config.localServices.mode);
  }
  if (config.nodeBridge.enabled) {
    void nodeClient.connect();
  }

  app.on('activate', () => {
    showWindow(true);
  });
});

app.on('before-quit', (event) => {
  isQuitting = true;
  sandboxBuilder?.cancel();
  nodeClient?.dispose();
  relayClient?.dispose();
  if (!cleanupDone && localServices && localServices.runningCount() > 0) {
    event.preventDefault();
    cleanupDone = true;
    void localServices.stopAll().finally(() => app.quit());
  }
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !config?.minimizeToTray) {
    app.quit();
  }
});
