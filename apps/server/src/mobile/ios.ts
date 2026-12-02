import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { MobileDeviceStatus, MobileDriver, MobileElement, MobileKey, MobileSnapshot } from './types.js';
import { compactState, reportsSelection, selectedFromDesc, stateFlags } from './state.js';

const execFileAsync = promisify(execFile);

export interface DiscoveredIosDevice {
  udid: string;
  name: string;
  model?: string;
  iosVersion?: string;
  kind: 'physical' | 'simulator';
  state: string;
  wdaUrl: string;
}

/** 常见中文/海外 iOS App Bundle ID 映射 */
const IOS_APP_ALIASES: Record<string, string> = {
  微信: 'com.tencent.xin',
  wechat: 'com.tencent.xin',
  小红书: 'com.xingin.discover',
  xhs: 'com.xingin.discover',
  抖音: 'com.ss.iphone.ugc.Aweme',
  douyin: 'com.ss.iphone.ugc.Aweme',
  tiktok: 'com.zhiliaoapp.musically',
  美团: 'com.meituan.imeituan',
  大众点评: 'com.dianping.dpscope',
  淘宝: 'com.taobao.taobao4iphone',
  京东: 'com.360buy.jdmobile',
  拼多多: 'com.xunmeng.pinduoduo',
  支付宝: 'com.alipay.iphoneclient',
  高德地图: 'com.autonavi.amap',
  百度地图: 'com.baidu.map',
  哔哩哔哩: 'tv.danmaku.bilianime',
  b站: 'tv.danmaku.bilianime',
  bilibili: 'tv.danmaku.bilianime',
  知乎: 'com.zhihu.ios',
  微博: 'com.sina.weibo',
  飞书: 'com.bytedance.ee.lark',
  钉钉: 'com.laiwang.DingTalk',
  企业微信: 'com.tencent.ww',
  qq: 'com.tencent.mqq',
  网易云音乐: 'com.netease.cloudmusic',
  safari: 'com.apple.mobilesafari',
  浏览器: 'com.apple.mobilesafari',
  设置: 'com.apple.Preferences',
  settings: 'com.apple.Preferences',
  照片: 'com.apple.mobileslideshow',
  相册: 'com.apple.mobileslideshow',
  相机: 'com.apple.camera',
  备忘录: 'com.apple.mobilenotes',
  短信: 'com.apple.MobileSMS',
  信息: 'com.apple.MobileSMS',
  电话: 'com.apple.mobilephone',
  appstore: 'com.apple.AppStore',
  whatsapp: 'net.whatsapp.WhatsApp',
  telegram: 'ph.telegra.Telegraph',
  x: 'com.atebits.Tweetie2',
  twitter: 'com.atebits.Tweetie2',
  instagram: 'com.burbn.instagram',
  youtube: 'com.google.ios.youtube',
};

function normalizeWdaUrl(serialOrUrl: string, wdaUrl?: string): string {
  const raw = (wdaUrl || serialOrUrl || 'http://127.0.0.1:8100').trim();
  if (/^https?:\/\//i.test(raw)) return raw.replace(/\/+$/, '');
  if (/^[\w.-]+:\d+$/.test(raw)) return `http://${raw}`;
  // 如果只填了 UDID，默认连接本机转发的 8100 端口
  return 'http://127.0.0.1:8100';
}

export async function iosToolchainAvailable(): Promise<{ ok: boolean; wdaReachable: boolean; defaultWdaUrl: string }> {
  let ok = false;
  try {
    await execFileAsync('xcrun', ['--version'], { timeout: 4000 });
    ok = true;
  } catch {}
  let wdaReachable = false;
  try {
    const res = await fetch('http://127.0.0.1:8100/status', { signal: AbortSignal.timeout(1500) });
    wdaReachable = res.ok;
  } catch {}
  return { ok, wdaReachable, defaultWdaUrl: 'http://127.0.0.1:8100' };
}

/** 自动发现本机已连接的 iOS 真机（xcrun devicectl）与运行中的 iOS 模拟器（xcrun simctl） */
export async function discoverIosDevices(): Promise<DiscoveredIosDevice[]> {
  const out: DiscoveredIosDevice[] = [];

  // 1. 物理 iPhone（macOS Xcode 15+ devicectl）
  try {
    const { stdout } = await execFileAsync('xcrun', ['devicectl', 'list', 'devices', '--json-output', '-'], {
      timeout: 6000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout);
    const list: any[] = parsed?.result?.devices ?? [];
    for (const d of list) {
      const udid = d?.hardwareProperties?.udid || d?.identifier;
      const platform = String(d?.hardwareProperties?.platform ?? '').toLowerCase();
      if (!udid || (platform && !platform.includes('ios'))) continue;
      const state = d?.connectionProperties?.tunnelState || d?.connectionProperties?.pairingState || 'connected';
      out.push({
        udid,
        name: d?.deviceProperties?.name || d?.hardwareProperties?.marketingName || 'iPhone',
        model: d?.hardwareProperties?.marketingName || d?.hardwareProperties?.productType,
        iosVersion: d?.deviceProperties?.osVersionNumber,
        kind: 'physical',
        state: String(state),
        wdaUrl: 'http://127.0.0.1:8100',
      });
    }
  } catch {}

  // 2. 运行中的 iOS 模拟器（simctl）
  try {
    const { stdout } = await execFileAsync('xcrun', ['simctl', 'list', 'devices', 'booted', '-j'], {
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout);
    const devicesMap: Record<string, any[]> = parsed?.devices ?? {};
    for (const [runtime, sims] of Object.entries(devicesMap)) {
      const verMatch = runtime.match(/iOS[-.](\d+[-.]\d+)/i);
      const iosVersion = verMatch ? verMatch[1].replace('-', '.') : undefined;
      for (const s of sims) {
        if (s?.state !== 'Booted' || !s?.udid) continue;
        out.push({
          udid: s.udid,
          name: `${s.name} (模拟器)`,
          model: s.name,
          iosVersion,
          kind: 'simulator',
          state: 'Booted',
          wdaUrl: 'http://127.0.0.1:8100',
        });
      }
    }
  } catch {}

  return out;
}

function unescapeXml(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

const IOS_CLICKABLE_TYPES = new Set([
  'XCUIElementTypeButton',
  'XCUIElementTypeLink',
  'XCUIElementTypeCell',
  'XCUIElementTypeSwitch',
  'XCUIElementTypeTab',
  'XCUIElementTypeMenuItem',
  'XCUIElementTypeSearchField',
  'XCUIElementTypeTextField',
  'XCUIElementTypeSecureTextField',
  'XCUIElementTypeTextView',
  'XCUIElementTypeIcon',
]);

const IOS_EDITABLE_TYPES = new Set([
  'XCUIElementTypeTextField',
  'XCUIElementTypeSecureTextField',
  'XCUIElementTypeSearchField',
  'XCUIElementTypeTextView',
]);

/** 解析 WebDriverAgent 返回的 XCUIElement XML 界面树 */
export function parseWdaSourceXml(xml: string): MobileElement[] {
  const elements: MobileElement[] = [];
  const tagRe = /<(XCUIElementType\w+)\b([^>]*?)\/?>/g;
  const attrRe = /([\w:-]+)="([^"]*)"/g;
  let m: RegExpExecArray | null;
  let ref = 1;
  while ((m = tagRe.exec(xml)) !== null) {
    const fullType = m[1];
    const attrs: Record<string, string> = {};
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(m[2])) !== null) {
      attrs[am[1]] = unescapeXml(am[2]);
    }
    // 不可用（置灰）的元素也要列出来并标明：技能里「入口置灰就停下来问用户」要靠它判断，丢掉的话只会以为入口不存在
    if (attrs.visible === 'false') continue;
    const x = Number(attrs.x ?? 0);
    const y = Number(attrs.y ?? 0);
    const width = Number(attrs.width ?? 0);
    const height = Number(attrs.height ?? 0);
    if (width <= 0 || height <= 0) continue;

    const text = (attrs.label ?? '').trim();
    const rawValue = (attrs.value ?? '').trim();
    const name = (attrs.name ?? '').trim();
    const className = fullType.replace(/^XCUIElementType/, '');
    // 开关、复选框的 value 是 1 / 0（勾选状态），不是文字
    const toggle = fullType === 'XCUIElementTypeSwitch' || fullType === 'XCUIElementTypeToggle' || fullType === 'XCUIElementTypeCheckBox';
    const value = toggle ? '' : rawValue;
    const state = compactState({
      checkable: toggle && (rawValue === '1' || rawValue === '0'),
      checked: rawValue === '1',
      selected: attrs.selected === 'true' || selectedFromDesc(text) || selectedFromDesc(name),
      disabled: attrs.enabled === 'false',
    });
    const editable = IOS_EDITABLE_TYPES.has(fullType);
    const clickable = IOS_CLICKABLE_TYPES.has(fullType) || attrs.accessible === 'true';
    const scrollable = fullType === 'XCUIElementTypeScrollView' || fullType === 'XCUIElementTypeTable' || fullType === 'XCUIElementTypeCollectionView';

    if (!text && !value && !name && !editable && !state?.checkable) continue;
    if (fullType === 'XCUIElementTypeApplication' || fullType === 'XCUIElementTypeWindow') continue;

    const label = text || name || value || (editable ? `[输入框 ${className}]` : className);
    elements.push({
      ref: ref++,
      text: text || value,
      contentDesc: name && name !== text ? name : '',
      resourceId: name,
      className,
      bounds: { x1: x, y1: y, x2: x + width, y2: y + height },
      center: { x: Math.round(x + width / 2), y: Math.round(y + height / 2) },
      clickable,
      editable,
      scrollable,
      label,
      ...(state ? { state } : {}),
    });
    if (elements.length >= 160) break;
  }
  return elements;
}

export function formatIosTextTree(elements: MobileElement[], meta: { width: number; height: number; pkg?: string }): string {
  const header = `iOS 屏幕尺寸(pt): ${meta.width}x${meta.height}${meta.pkg ? ` | 当前应用: ${meta.pkg}` : ''}`;
  const lines = elements.map((el) => {
    const flags = [...stateFlags(el.state), el.editable && '可输入', el.clickable && '可点击', el.scrollable && '可滚动'].filter(Boolean).join(',');
    const extra = el.contentDesc && el.contentDesc !== el.text ? ` (${el.contentDesc})` : '';
    return `[${el.ref}] ${el.label}${extra}${flags ? ` <${flags}>` : ''} @(${el.center.x},${el.center.y})`;
  });
  return [header, ...lines].join('\n');
}

/** iOS 真机 / 模拟器 / 云 iPhone 统一驱动（基于 WebDriverAgent HTTP 协议） */
export class WdaIosDriver implements MobileDriver {
  public readonly baseUrl: string;
  private sessionId: string | null = null;
  private cachedSize: { width: number; height: number } | null = null;

  constructor(
    public readonly serial: string,
    wdaUrl?: string,
  ) {
    this.baseUrl = normalizeWdaUrl(serial, wdaUrl);
  }

  private async wda<T = any>(path: string, init?: { method?: string; body?: unknown; timeoutMs?: number }): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: init?.method ?? 'GET',
      headers: init?.body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(init?.timeoutMs ?? 15_000),
    });
    const json = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) throw new Error(json?.value?.message ?? json?.error ?? `WDA HTTP ${res.status}`);
    return json as T;
  }

  private async ensureSession(): Promise<string> {
    if (this.sessionId) return this.sessionId;
    const status = await this.wda<{ sessionId?: string }>('/status', { timeoutMs: 5000 }).catch(() => null);
    if (status?.sessionId) {
      this.sessionId = status.sessionId;
      return this.sessionId;
    }
    const created = await this.wda<{ sessionId?: string; value?: { sessionId?: string } }>('/session', {
      method: 'POST',
      body: { capabilities: {} },
      timeoutMs: 10_000,
    });
    const sid = created.sessionId ?? created.value?.sessionId;
    if (!sid) throw new Error('无法创建 WebDriverAgent 会话');
    this.sessionId = sid;
    return sid;
  }

  private async getWindowSize(): Promise<{ width: number; height: number }> {
    if (this.cachedSize) return this.cachedSize;
    try {
      const sid = await this.ensureSession();
      const res = await this.wda<{ value?: { width?: number; height?: number } }>(`/session/${sid}/window/size`, { timeoutMs: 5000 });
      if (res?.value?.width && res?.value?.height) {
        this.cachedSize = { width: Math.round(res.value.width), height: Math.round(res.value.height) };
        return this.cachedSize;
      }
    } catch {}
    return { width: 390, height: 844 };
  }

  async status(): Promise<MobileDeviceStatus> {
    try {
      const st = await this.wda<{ value?: { os?: { name?: string; version?: string }; ios?: { ip?: string }; ready?: boolean }; sessionId?: string }>(
        '/status',
        { timeoutMs: 4000 },
      );
      if (st?.sessionId) this.sessionId = st.sessionId;
      const [size, lockedRes] = await Promise.all([
        this.getWindowSize(),
        this.wda<{ value?: boolean }>('/wda/locked', { timeoutMs: 3000 }).catch(() => null),
      ]);
      return {
        online: true,
        state: 'ready',
        model: st?.value?.os?.name || 'iOS',
        androidVersion: st?.value?.os?.version,
        width: size.width,
        height: size.height,
        portalInstalled: true,
        portalEnabled: true,
        screenOn: typeof lockedRes?.value === 'boolean' ? !lockedRes.value : undefined,
      };
    } catch (e: any) {
      return {
        online: false,
        state: 'disconnected',
        error: `无法连接 WebDriverAgent (${this.baseUrl})：请确认已在 iPhone/模拟器上启动 WebDriverAgent 并转发端口。`,
      };
    }
  }

  async screenshot(): Promise<Buffer> {
    const res = await this.wda<{ value?: string }>('/screenshot', { timeoutMs: 12_000 });
    if (!res?.value) throw new Error('WDA 未返回截图数据');
    return Buffer.from(res.value, 'base64');
  }

  async wake(): Promise<void> {
    await this.wda('/wda/unlock', { method: 'POST', body: {}, timeoutMs: 8000 });
  }

  async lock(): Promise<void> {
    await this.wda('/wda/lock', { method: 'POST', body: {}, timeoutMs: 8000 });
  }

  private async ensureUnlocked(): Promise<void> {
    const res = await this.wda<{ value?: boolean }>('/wda/locked', { timeoutMs: 3000 }).catch(() => null);
    if (res?.value === true) await this.wake().catch(() => {});
  }

  async snapshot(opts: { includeScreenshot?: boolean } = {}): Promise<MobileSnapshot> {
    await this.ensureUnlocked();
    const sid = await this.ensureSession();
    const [size, srcRes, appRes] = await Promise.all([
      this.getWindowSize(),
      this.wda<{ value?: string }>(`/source?format=xml`, { timeoutMs: 12_000 }).catch(() =>
        this.wda<{ value?: string }>(`/session/${sid}/source`, { timeoutMs: 12_000 }),
      ),
      this.wda<{ value?: { bundleId?: string; name?: string } }>(`/session/${sid}/wda/activeAppInfo`, { timeoutMs: 5000 }).catch(() => null),
    ]);
    const xml = String(srcRes?.value ?? '');
    const elements = parseWdaSourceXml(xml);
    const pkg = appRes?.value?.bundleId;

    let screenshotBase64: string | undefined;
    if (opts.includeScreenshot) {
      const buf = await this.screenshot().catch(() => null);
      if (buf && buf.length > 0) screenshotBase64 = buf.toString('base64');
    }

    return {
      width: size.width,
      height: size.height,
      currentPackage: pkg,
      elements,
      textTree: formatIosTextTree(elements, { width: size.width, height: size.height, pkg }),
      stateReported: reportsSelection(elements),
      screenshotBase64,
      source: 'portal',
    };
  }

  private async runTouchAction(actions: any[]) {
    const sid = await this.ensureSession();
    await this.wda(`/session/${sid}/actions`, {
      method: 'POST',
      body: {
        actions: [
          {
            type: 'pointer',
            id: 'finger1',
            parameters: { pointerType: 'touch' },
            actions,
          },
        ],
      },
      timeoutMs: 10_000,
    });
  }

  async tap(x: number, y: number): Promise<void> {
    const rx = Math.round(x);
    const ry = Math.round(y);
    try {
      await this.runTouchAction([
        { type: 'pointerMove', duration: 0, x: rx, y: ry },
        { type: 'pointerDown', button: 0 },
        { type: 'pause', duration: 60 },
        { type: 'pointerUp', button: 0 },
      ]);
    } catch {
      const sid = await this.ensureSession();
      await this.wda(`/session/${sid}/wda/tap/0`, { method: 'POST', body: { x: rx, y: ry } });
    }
  }

  async longPress(x: number, y: number, durationMs = 750): Promise<void> {
    const rx = Math.round(x);
    const ry = Math.round(y);
    await this.runTouchAction([
      { type: 'pointerMove', duration: 0, x: rx, y: ry },
      { type: 'pointerDown', button: 0 },
      { type: 'pause', duration: Math.max(300, Math.round(durationMs)) },
      { type: 'pointerUp', button: 0 },
    ]);
  }

  async swipe(x1: number, y1: number, x2: number, y2: number, durationMs = 300): Promise<void> {
    await this.runTouchAction([
      { type: 'pointerMove', duration: 0, x: Math.round(x1), y: Math.round(y1) },
      { type: 'pointerDown', button: 0 },
      { type: 'pointerMove', duration: Math.max(100, Math.round(durationMs)), x: Math.round(x2), y: Math.round(y2) },
      { type: 'pointerUp', button: 0 },
    ]);
  }

  async typeText(text: string, opts: { clear?: boolean; submit?: boolean } = {}): Promise<{ method: string }> {
    const sid = await this.ensureSession();
    const chars = [...text];
    if (opts.submit) chars.push('\n');
    await this.wda(`/session/${sid}/wda/keys`, {
      method: 'POST',
      body: { value: chars },
      timeoutMs: 10_000,
    });
    return { method: 'wda-keys' };
  }

  async pressKey(key: MobileKey): Promise<void> {
    if (key === 'wake') return this.wake();
    if (key === 'lock') return this.lock();
    const sid = await this.ensureSession();
    if (key === 'home') {
      await this.wda('/wda/homescreen', { method: 'POST', body: {} });
      return;
    }
    if (key === 'back') {
      // iOS 没有物理返回键，使用系统标准“从屏幕左侧边缘向右滑”手势返回
      const size = await this.getWindowSize();
      await this.swipe(4, Math.round(size.height * 0.5), Math.round(size.width * 0.65), Math.round(size.height * 0.5), 240);
      return;
    }
    if (key === 'recents') {
      const size = await this.getWindowSize();
      await this.swipe(Math.round(size.width * 0.5), size.height - 6, Math.round(size.width * 0.5), Math.round(size.height * 0.55), 450);
      return;
    }
    if (key === 'enter') {
      await this.wda(`/session/${sid}/wda/keys`, { method: 'POST', body: { value: ['\n'] } });
      return;
    }
    if (key === 'delete') {
      await this.wda(`/session/${sid}/wda/keys`, { method: 'POST', body: { value: ['\b'] } });
      return;
    }
    if (key === 'volume_up' || key === 'volume_down') {
      await this.wda(`/session/${sid}/wda/pressButton`, {
        method: 'POST',
        body: { name: key === 'volume_up' ? 'volumeUp' : 'volumeDown' },
      });
    }
  }

  async openApp(appOrPackage: string): Promise<{ packageName: string }> {
    await this.ensureUnlocked();
    const sid = await this.ensureSession();
    const raw = appOrPackage.trim();
    const lower = raw.toLowerCase();
    const bundleId = IOS_APP_ALIASES[raw] ?? IOS_APP_ALIASES[lower] ?? raw;
    await this.wda(`/session/${sid}/wda/apps/launch`, {
      method: 'POST',
      body: { bundleId },
      timeoutMs: 12_000,
    });
    return { packageName: bundleId };
  }

  async listApps(): Promise<string[]> {
    const sid = await this.ensureSession();
    try {
      const res = await this.wda<{ value?: { bundleId?: string }[] }>(`/session/${sid}/wda/apps/list`, { timeoutMs: 8000 });
      return (res?.value ?? []).map((x) => x.bundleId).filter((x): x is string => !!x).sort();
    } catch {
      return Object.values(IOS_APP_ALIASES);
    }
  }

  async installPortal(): Promise<{ installed: boolean; message: string }> {
    return {
      installed: true,
      message: 'iOS 设备使用 WebDriverAgent（无需安装 Android Portal）。',
    };
  }

  async enableTcpip(): Promise<{ endpoint: string | null; message: string }> {
    return {
      endpoint: this.baseUrl,
      message: `当前 iOS WebDriverAgent 地址：${this.baseUrl}`,
    };
  }

  private simulatorRoot(): string | null {
    if (!/^[0-9A-F-]{32,40}$/i.test(this.serial)) return null;
    const root = path.join(os.homedir(), 'Library/Developer/CoreSimulator/Devices', this.serial, 'data');
    return existsSync(root) ? root : null;
  }

  async pushFile(
    localPath: string,
    opts: { remotePath?: string; toGallery?: boolean } = {},
  ): Promise<{ remotePath: string; galleryRefreshed?: boolean; note?: string }> {
    const fileName = path.basename(localPath);
    const isMedia = /\.(png|jpe?g|webp|gif|heic|mp4|mov)$/i.test(fileName);
    const simRoot = this.simulatorRoot();

    // 1. 本地 Xcode 模拟器：图片/视频直接用 simctl addmedia 写入系统相册
    if (simRoot && (opts.toGallery ?? isMedia) && isMedia) {
      await execFileAsync('xcrun', ['simctl', 'addmedia', this.serial, localPath], { timeout: 30_000 });
      return {
        remotePath: `Photos://${fileName}`,
        galleryRefreshed: true,
        note: '已直接导入 iOS 模拟器「照片」App 相册，可立即在任意 App 中选用。',
      };
    }

    // 2. 本地模拟器普通文件：写入 Media/Downloads
    if (simRoot && !opts.remotePath) {
      const destDir = path.join(simRoot, 'Media/Downloads');
      mkdirSync(destDir, { recursive: true });
      const dest = path.join(destDir, fileName);
      copyFileSync(localPath, dest);
      return { remotePath: dest, note: '已复制到 iOS 模拟器 Media/Downloads 目录。' };
    }

    // 3. 真机 / 云 iPhone 或指定沙箱路径：走 WDA / Appium push_file 接口
    const sid = await this.ensureSession();
    const target = opts.remotePath?.trim() || `@com.apple.DocumentsApp:Documents/${fileName}`;
    const b64 = readFileSync(localPath).toString('base64');
    await this.wda(`/session/${sid}/appium/device/push_file`, {
      method: 'POST',
      body: { path: target, data: b64 },
      timeoutMs: 60_000,
    });
    return { remotePath: target, note: '已通过 WebDriverAgent 推送到 iOS 目标容器。' };
  }

  async pullFile(remotePath: string, localDestPath: string): Promise<{ bytes: number; remotePath: string }> {
    mkdirSync(path.dirname(localDestPath), { recursive: true });
    const simRoot = this.simulatorRoot();
    if (simRoot && remotePath.startsWith(simRoot) && existsSync(remotePath)) {
      copyFileSync(remotePath, localDestPath);
      return { bytes: statSync(localDestPath).size, remotePath };
    }
    const sid = await this.ensureSession();
    const res = await this.wda<{ value?: string }>(`/session/${sid}/appium/device/pull_file`, {
      method: 'POST',
      body: { path: remotePath },
      timeoutMs: 60_000,
    });
    if (!res?.value) throw new Error(`无法从 iOS 拉取文件：${remotePath}`);
    const buf = Buffer.from(res.value, 'base64');
    writeFileSync(localDestPath, buf);
    return { bytes: buf.length, remotePath };
  }

  async listFiles(dir?: string): Promise<{ path: string; size?: number; modified?: string }[]> {
    const simRoot = this.simulatorRoot();
    if (!simRoot) return [];
    const searchDirs = dir?.trim()
      ? [dir.trim()]
      : [path.join(simRoot, 'Media/DCIM/100APPLE'), path.join(simRoot, 'Media/Downloads')];
    const items: { path: string; size?: number; modified?: string; mtimeMs: number }[] = [];
    for (const d of searchDirs) {
      if (!existsSync(d)) continue;
      for (const name of readdirSync(d)) {
        if (name.startsWith('.')) continue;
        const full = path.join(d, name);
        try {
          const st = statSync(full);
          if (!st.isFile()) continue;
          items.push({ path: full, size: st.size, modified: st.mtime.toISOString(), mtimeMs: st.mtimeMs });
        } catch {}
      }
    }
    return items
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 30)
      .map(({ mtimeMs: _m, ...rest }) => rest);
  }
}
