import type { ElementState } from './state.js';

export interface MobileBounds {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface MobileElement {
  ref: number;
  text: string;
  contentDesc: string;
  resourceId: string;
  className: string;
  bounds: MobileBounds;
  center: { x: number; y: number };
  clickable: boolean;
  editable: boolean;
  scrollable: boolean;
  label: string;
  /** 勾选 / 选中 / 不可用；系统没报告就没有（不代表没选上，见 state.ts） */
  state?: ElementState;
}

export interface MobileSnapshot {
  width: number;
  height: number;
  currentPackage?: string;
  currentActivity?: string;
  elements: MobileElement[];
  textTree: string;
  /** 这一屏有没有任何元素报告了勾选 / 选中状态；没有时读数要说明「以截图为准」 */
  stateReported: boolean;
  screenshotBase64?: string;
  source: 'portal' | 'uiautomator';
}

export interface DiscoveredAdbDevice {
  serial: string;
  hardwareSerial?: string;
  state: string;
  model?: string;
  product?: string;
  transport: 'usb' | 'tcp';
}

export interface MobileDeviceStatus {
  online: boolean;
  state: string;
  /** 自愈后实际生效的序列号/地址（无线调试换端口或换 IP 后可能与库里旧 serial 不同） */
  resolvedSerial?: string;
  hardwareSerial?: string;
  model?: string;
  androidVersion?: string;
  width?: number;
  height?: number;
  portalInstalled?: boolean;
  portalEnabled?: boolean;
  screenOn?: boolean;
  error?: string;
}

export type MobileKey = 'home' | 'back' | 'enter' | 'recents' | 'delete' | 'power' | 'wake' | 'lock' | 'volume_up' | 'volume_down' | 'escape';

export interface MobileDriver {
  status(): Promise<MobileDeviceStatus>;
  wake(): Promise<void>;
  lock(): Promise<void>;
  screenshot(): Promise<Buffer>;
  snapshot(opts?: { includeScreenshot?: boolean }): Promise<MobileSnapshot>;
  tap(x: number, y: number): Promise<void>;
  longPress(x: number, y: number, durationMs?: number): Promise<void>;
  swipe(x1: number, y1: number, x2: number, y2: number, durationMs?: number): Promise<void>;
  typeText(text: string, opts?: { clear?: boolean; submit?: boolean }): Promise<{ method: string }>;
  pressKey(key: MobileKey): Promise<void>;
  openApp(appOrPackage: string): Promise<{ packageName: string }>;
  listApps(opts?: { userOnly?: boolean }): Promise<string[]>;
  installPortal(): Promise<{ installed: boolean; message: string }>;
  enableTcpip(port?: number): Promise<{ endpoint: string | null; message: string }>;
  pushFile(localPath: string, opts?: { remotePath?: string; toGallery?: boolean }): Promise<{ remotePath: string; galleryRefreshed?: boolean; note?: string }>;
  pullFile(remotePath: string, localDestPath: string): Promise<{ bytes: number; remotePath: string }>;
  listFiles(dir?: string): Promise<{ path: string; size?: number; modified?: string }[]>;
}
