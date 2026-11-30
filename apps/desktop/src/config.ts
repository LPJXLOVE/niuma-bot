import { app } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { StartMode } from './boot-mode.js';

export interface SavedServer {
  url: string;
  name?: string;
  lastUsedAt: number;
}

export interface WindowBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized?: boolean;
}

export interface LocalServicesConfig {
  projectDir: string;
  mode: 'dev' | 'prod';
  autoStart: boolean;
}

export interface NodeBridgeConfig {
  enabled: boolean;
  deviceName: string;
  allowedRoots: string[];
  allowWrite: boolean;
  allowShell: boolean;
  allowAgents: boolean;
}

export interface DesktopConfig {
  serverUrl: string;
  recentServers: SavedServer[];
  globalShortcut: string;
  minimizeToTray: boolean;
  launchAtLogin: boolean;
  windowBounds: WindowBounds;
  localServices: LocalServicesConfig;
  nodeBridge: NodeBridgeConfig;
  /** 第一次打开时选的「在这台电脑上使用 / 连接团队服务器」；没选过是 null（见 boot-mode.ts） */
  startMode: StartMode;
}

function detectDefaultProjectDir(): string {
  const candidate = path.resolve(__dirname, '..', '..', '..');
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(candidate, 'package.json'), 'utf8')) as { name?: string };
    if (pkg.name === 'openbot' && fs.existsSync(path.join(candidate, 'apps', 'server'))) {
      return candidate;
    }
  } catch {
    // 非源码目录启动（如打包后的 dmg/exe）时留空，由用户选择
  }
  return '';
}

const DEFAULT_CONFIG: DesktopConfig = {
  serverUrl: '',
  recentServers: [],
  globalShortcut: 'CommandOrControl+Shift+K',
  minimizeToTray: true,
  launchAtLogin: false,
  windowBounds: { width: 1280, height: 840 },
  startMode: null,
  localServices: {
    projectDir: '',
    mode: 'dev',
    autoStart: false,
  },
  nodeBridge: {
    enabled: false,
    deviceName: os.hostname().replace(/\.local$/i, '') || '我的电脑',
    allowedRoots: [],
    allowWrite: false,
    allowShell: false,
    allowAgents: true,
  },
};

function configPath(): string {
  return path.join(app.getPath('userData'), 'config.json');
}

/** 规范化用户输入的服务器地址（自动补全协议、去掉尾部斜杠） */
export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const withProto = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(trimmed)
      ? `http://${trimmed}`
      : `https://${trimmed}`;
  const u = new URL(withProto);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('仅支持 http:// 或 https:// 地址');
  }
  return u.origin + u.pathname.replace(/\/+$/, '');
}

export function loadConfig(): DesktopConfig {
  const detectedDir = detectDefaultProjectDir();
  try {
    const raw = fs.readFileSync(configPath(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<DesktopConfig>;
    const localServices: LocalServicesConfig = {
      ...DEFAULT_CONFIG.localServices,
      ...(parsed.localServices ?? {}),
      projectDir: parsed.localServices?.projectDir || detectedDir,
    };
    const nodeBridge: NodeBridgeConfig = {
      ...DEFAULT_CONFIG.nodeBridge,
      ...(parsed.nodeBridge ?? {}),
      allowedRoots: Array.isArray(parsed.nodeBridge?.allowedRoots) ? parsed.nodeBridge!.allowedRoots : [],
    };
    return {
      ...DEFAULT_CONFIG,
      ...parsed,
      windowBounds: { ...DEFAULT_CONFIG.windowBounds, ...(parsed.windowBounds ?? {}) },
      localServices,
      nodeBridge,
      startMode: parsed.startMode === 'local' || parsed.startMode === 'server' ? parsed.startMode : null,
      recentServers: Array.isArray(parsed.recentServers) && parsed.recentServers.length > 0
        ? parsed.recentServers
        : DEFAULT_CONFIG.recentServers,
    };
  } catch {
    return {
      ...DEFAULT_CONFIG,
      windowBounds: { ...DEFAULT_CONFIG.windowBounds },
      localServices: { ...DEFAULT_CONFIG.localServices, projectDir: detectedDir },
      nodeBridge: { ...DEFAULT_CONFIG.nodeBridge, allowedRoots: [] },
    };
  }
}

export function saveConfig(next: DesktopConfig): DesktopConfig {
  const file = configPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

export function recordServer(config: DesktopConfig, url: string, name?: string): DesktopConfig {
  const normalized = normalizeServerUrl(url);
  const existing = config.recentServers.find((s) => s.url === normalized);
  const entry: SavedServer = {
    url: normalized,
    name: name?.trim() || existing?.name,
    lastUsedAt: Date.now(),
  };
  const rest = config.recentServers.filter((s) => s.url !== normalized);
  return saveConfig({
    ...config,
    serverUrl: normalized,
    recentServers: [entry, ...rest].slice(0, 10),
  });
}

export function removeServer(config: DesktopConfig, url: string): DesktopConfig {
  const rest = config.recentServers.filter((s) => s.url !== url);
  return saveConfig({
    ...config,
    serverUrl: config.serverUrl === url ? '' : config.serverUrl,
    recentServers: rest,
  });
}
