import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { dataDir } from '../lib/paths.js';
import { compactState, reportsSelection, selectedFromDesc, stateFlags } from './state.js';
import type {
  DiscoveredAdbDevice,
  MobileDeviceStatus,
  MobileDriver,
  MobileElement,
  MobileKey,
  MobileSnapshot,
} from './types.js';

const execFileAsync = promisify(execFile);

const PORTAL_PKGS = ['com.mobilerun.portal', 'com.droidrun.portal'] as const;
const PORTAL_RELEASE_API = 'https://api.github.com/repos/droidrun/droidrun-portal/releases/latest';
const PORTAL_APK_FALLBACK_URL = 'https://github.com/droidrun/mobilerun-portal/releases/download/v0.8.2/com.mobilerun.portal-0.8.2.apk';

/** 常见中文/海外 App 别名映射，方便 Agent 直接说“打开微信/小红书” */
const APP_ALIASES: Record<string, string> = {
  微信: 'com.tencent.mm',
  wechat: 'com.tencent.mm',
  小红书: 'com.xingin.xhs',
  xhs: 'com.xingin.xhs',
  抖音: 'com.ss.android.ugc.aweme',
  douyin: 'com.ss.android.ugc.aweme',
  tiktok: 'com.zhiliaoapp.musically',
  美团: 'com.sankuai.meituan',
  大众点评: 'com.dianping.v1',
  淘宝: 'com.taobao.taobao',
  京东: 'com.jingdong.app.mall',
  拼多多: 'com.xunmeng.pinduoduo',
  支付宝: 'com.eg.android.AlipayGphone',
  高德地图: 'com.autonavi.minimap',
  百度地图: 'com.baidu.BaiduMap',
  哔哩哔哩: 'tv.danmaku.bili',
  b站: 'tv.danmaku.bili',
  bilibili: 'tv.danmaku.bili',
  知乎: 'com.zhihu.android',
  微博: 'com.sina.weibo',
  飞书: 'com.ss.android.lark',
  钉钉: 'com.alibaba.android.rimet',
  企业微信: 'com.tencent.wework',
  qq: 'com.tencent.mobileqq',
  网易云音乐: 'com.netease.cloudmusic',
  饿了么: 'me.ele',
  携程: 'ctrip.android.view',
  chrome: 'com.android.chrome',
  浏览器: 'com.android.chrome',
  设置: 'com.android.settings',
  settings: 'com.android.settings',
  相机: 'com.android.camera',
  whatsapp: 'com.whatsapp',
  telegram: 'org.telegram.messenger',
  x: 'com.twitter.android',
  twitter: 'com.twitter.android',
  instagram: 'com.instagram.android',
  youtube: 'com.google.android.youtube',
};

const KEYCODES: Record<Exclude<MobileKey, 'wake' | 'lock'>, number> = {
  home: 3,
  back: 4,
  enter: 66,
  delete: 67,
  recents: 187,
  power: 26,
  volume_up: 24,
  volume_down: 25,
  escape: 111,
};

let cachedAdbBin: string | null = null;

/** 自动定位本机 adb 可执行文件 */
export function resolveAdbBinary(): string {
  if (cachedAdbBin && (cachedAdbBin === 'adb' || existsSync(cachedAdbBin))) return cachedAdbBin;
  const home = os.homedir();
  const candidates = [
    process.env.ADB_PATH,
    path.join(home, '.local/bin/adb'),
    path.join(home, '.local/opt/platform-tools/adb'),
    path.join(home, 'Library/Android/sdk/platform-tools/adb'),
    '/opt/homebrew/bin/adb',
    '/usr/local/bin/adb',
    '/usr/bin/adb',
  ].filter((p): p is string => !!p);
  for (const c of candidates) {
    if (existsSync(c)) {
      cachedAdbBin = c;
      return c;
    }
  }
  cachedAdbBin = 'adb';
  return 'adb';
}

export async function adbAvailable(): Promise<{ ok: boolean; bin: string; version?: string; error?: string }> {
  const bin = resolveAdbBinary();
  try {
    const { stdout } = await execFileAsync(bin, ['version'], { timeout: 5000 });
    const first = stdout.trim().split('\n')[0] ?? '';
    return { ok: true, bin, version: first };
  } catch (e: any) {
    return { ok: false, bin, error: e?.message ?? String(e) };
  }
}

async function execAdbText(args: string[], timeoutMs = 15_000): Promise<string> {
  const bin = resolveAdbBinary();
  const { stdout } = await execFileAsync(bin, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

async function execAdbBuffer(args: string[], timeoutMs = 15_000): Promise<Buffer> {
  const bin = resolveAdbBinary();
  const { stdout } = await execFileAsync(bin, args, {
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    encoding: 'buffer',
  });
  return stdout as unknown as Buffer;
}

export interface MdnsWirelessService {
  instance: string;
  ip: string;
  port: number;
  endpoint: string;
  model?: string;
}

/** 仅读取当前 adb daemon 已知设备列表 */
async function listRawAdbDevices(): Promise<DiscoveredAdbDevice[]> {
  const out = await execAdbText(['devices', '-l'], 8000);
  const lines = out.split('\n').slice(1);
  const devices: DiscoveredAdbDevice[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('*')) continue;
    // 兼容含空格的 mDNS 无线实例名（例如 "adb-0A141FDD4008FV-gTKLkP (2)._adb-tls-connect._tcp"）
    const m = line.match(/^(.+?)\s+(device|offline|unauthorized|authorizing|connecting|recovery|sideload)\b(.*)$/);
    if (!m) continue;
    const serial = m[1].trim();
    const state = m[2];
    const rest = m[3].trim();
    if (!serial) continue;
    const kv: Record<string, string> = {};
    for (const p of rest ? rest.split(/\s+/) : []) {
      const idx = p.indexOf(':');
      if (idx > 0) kv[p.slice(0, idx)] = p.slice(idx + 1);
    }
    devices.push({
      serial,
      state,
      model: kv.model?.replace(/_/g, ' '),
      product: kv.product,
      transport: serial.includes(':') || serial.includes('_adb-tls-connect') ? 'tcp' : 'usb',
    });
  }
  return devices;
}

/** 读取 adb 自带 openscreen mDNS 发现的无线连接端点（可绕过 macOS mDNSResponder 旧缓存） */
async function listAdbBuiltInMdnsConnect(): Promise<MdnsWirelessService[]> {
  try {
    const out = await execAdbText(['mdns', 'services'], 4000);
    const items: MdnsWirelessService[] = [];
    for (const raw of out.split('\n').slice(1)) {
      const line = raw.trim();
      if (!line || !line.includes('_adb-tls-connect._tcp')) continue;
      const m = line.match(/^(.+?)\s+_adb-tls-connect\._tcp\s+(\d+\.\d+\.\d+\.\d+):(\d+)$/);
      if (!m) continue;
      items.push({
        instance: m[1].trim(),
        ip: m[2],
        port: Number(m[3]),
        endpoint: `${m[2]}:${m[3]}`,
      });
    }
    return items;
  } catch {
    return [];
  }
}

/** 局域网并发 mDNS 探测无线调试设备（优先合并 adb 内置 mDNS + macOS dns-sd 并发解析） */
export async function discoverMdnsWirelessServices(): Promise<MdnsWirelessService[]> {
  const adbMdns = await listAdbBuiltInMdnsConnect();
  let darwinMdns: MdnsWirelessService[] = [];
  if (process.platform === 'darwin') {
    try {
      const script = `
import subprocess, time, re, json
from concurrent.futures import ThreadPoolExecutor

p = subprocess.Popen(['dns-sd', '-B', '_adb-tls-connect._tcp'], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
time.sleep(1.0)
p.terminate()
out = p.stdout.read()
insts = list(dict.fromkeys(m.strip() for m in re.findall(r'_adb-tls-connect\\._tcp\\.\\s+(.+)', out)))

def resolve_one(inst):
    p2 = subprocess.Popen(['dns-sd', '-L', inst, '_adb-tls-connect._tcp', 'local.'], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    time.sleep(0.9)
    p2.terminate()
    o2 = p2.stdout.read()
    m = re.search(r'can be reached at (\\S+):(\\d+)', o2)
    if not m:
        return None
    host, port = m.group(1), int(m.group(2))
    name_m = re.search(r'name=([^\\n]+?)\\s+v=', o2)
    model = name_m.group(1).replace('\\\\ ', ' ').strip() if name_m else None
    p3 = subprocess.Popen(['dns-sd', '-G', 'v4', host], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    time.sleep(0.6)
    p3.terminate()
    o3 = p3.stdout.read()
    m2 = re.search(r'(\\d+\\.\\d+\\.\\d+\\.\\d+)', o3)
    if not m2:
        return None
    ip = m2.group(1)
    return {'instance': inst, 'ip': ip, 'port': port, 'endpoint': f'{ip}:{port}', 'model': model}

results = []
if insts:
    with ThreadPoolExecutor(max_workers=min(8, len(insts))) as ex:
        for r in ex.map(resolve_one, insts):
            if r:
                results.append(r)

# 同一个设备有旧缓存和新 (2)/(3) 实例时，序号更大的排在前面优先尝试
def rank(item):
    m = re.search(r'\\((\\d+)\\)$', item['instance'])
    return int(m.group(1)) if m else 0

results.sort(key=rank, reverse=True)
print(json.dumps(results))
`;
      const { stdout } = await execFileAsync('python3', ['-c', script], { timeout: 8000 });
      const parsed = JSON.parse(stdout.trim() || '[]');
      if (Array.isArray(parsed)) darwinMdns = parsed;
    } catch {}
  }

  // 合并去重：adb 内置 mDNS 排在前面，避免被 macOS 过期缓存抢先
  const merged: MdnsWirelessService[] = [];
  const seen = new Set<string>();
  for (const item of [...adbMdns, ...darwinMdns]) {
    if (seen.has(item.endpoint)) continue;
    seen.add(item.endpoint);
    merged.push(item);
  }
  return merged;
}

/** 扫描当前本机已连接的 ADB 设备（USB + 已连接无线 + 局域网 mDNS 无线自动发现，并清理 offline 僵尸条目） */
export async function discoverAdbDevices(opts: { includeMdns?: boolean } = {}): Promise<DiscoveredAdbDevice[]> {
  let devices = await listRawAdbDevices();

  // 清理残留的 offline TCP 僵尸连接，避免阻塞后续重连
  const staleOffline = devices.filter((d) => d.state === 'offline' && d.serial.includes(':'));
  if (staleOffline.length) {
    await Promise.all(staleOffline.map((d) => disconnectRemoteAdb(d.serial).catch(() => {})));
    devices = await listRawAdbDevices();
  }

  // 自动发现入口（默认开启）：尝试连接局域网 mDNS 广播的已配对无线调试设备
  if (opts.includeMdns !== false && process.platform === 'darwin') {
    const mdns = await discoverMdnsWirelessServices();
    const knownOnline = new Set(devices.filter((d) => d.state === 'device').map((d) => d.serial));
    let connectedAny = false;
    await Promise.all(
      mdns.map(async (svc) => {
        if (knownOnline.has(svc.endpoint)) return;
        try {
          await connectRemoteAdb(svc.endpoint);
          connectedAny = true;
        } catch {}
      }),
    );
    if (connectedAny) {
      devices = await listRawAdbDevices();
    }
  }

  // 解析每台在线设备的永久硬件序列号（ro.serialno）并去重：
  // 同一台无线 Android 手机常同时以 "IP:port" 和 "adb-<serial>-xxx._adb-tls-connect._tcp" 两条出现
  await Promise.all(
    devices.map(async (d) => {
      const mdnsMatch = d.serial.match(/^adb-([A-Za-z0-9]+)-/);
      if (mdnsMatch) {
        d.hardwareSerial = mdnsMatch[1];
        return;
      }
      if (d.state === 'device') {
        const hw = await execAdbText(['-s', d.serial, 'shell', 'getprop ro.serialno'], 3000).catch(() => '');
        if (hw.trim()) d.hardwareSerial = hw.trim();
      }
    }),
  );

  // 优先级：USB > IP:端口 > mDNS 实例名，避免同一台手机在发现列表重复出现
  const rank = (d: DiscoveredAdbDevice) =>
    d.transport === 'usb' ? 3 : d.serial.includes(':') ? 2 : 1;
  const deduped = new Map<string, DiscoveredAdbDevice>();
  for (const d of devices) {
    const key = d.hardwareSerial || d.serial;
    const prev = deduped.get(key);
    if (!prev || (d.state === 'device' && prev.state !== 'device') || (d.state === prev.state && rank(d) > rank(prev))) {
      deduped.set(key, d);
    }
  }

  return [...deduped.values()];
}

/** 连接远程 / 局域网 TCP ADB（如 192.168.1.20:5555 或云真机 ADB 端口） */
export async function connectRemoteAdb(endpoint: string): Promise<string> {
  const target = endpoint.trim();
  const out = await execAdbText(['connect', target], 12_000);
  if (/failed|unable|refused|cannot/i.test(out)) throw new Error(out.trim() || `无法连接到 ${target}`);
  return out.trim();
}

export async function disconnectRemoteAdb(endpoint: string): Promise<string> {
  return (await execAdbText(['disconnect', endpoint.trim()], 8000)).trim();
}

/** 扫描局域网内正在等待配对码配对的 Android 设备（_adb-tls-pairing._tcp） */
async function discoverMdnsPairingEndpoints(): Promise<{ instance: string; ip: string; port: number; endpoint: string }[]> {
  if (process.platform !== 'darwin') return [];
  try {
    const script = `
import subprocess, time, re, json
from concurrent.futures import ThreadPoolExecutor

p = subprocess.Popen(['dns-sd', '-B', '_adb-tls-pairing._tcp'], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
time.sleep(1.0)
p.terminate()
out = p.stdout.read()
insts = list(dict.fromkeys(m.strip() for m in re.findall(r'_adb-tls-pairing\\._tcp\\.\\s+(.+)', out)))

def resolve_one(inst):
    p2 = subprocess.Popen(['dns-sd', '-L', inst, '_adb-tls-pairing._tcp', 'local.'], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    time.sleep(0.9)
    p2.terminate()
    o2 = p2.stdout.read()
    m = re.search(r'can be reached at (\\S+):(\\d+)', o2)
    if not m: return None
    host, port = m.group(1), int(m.group(2))
    p3 = subprocess.Popen(['dns-sd', '-G', 'v4', host], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    time.sleep(0.6)
    p3.terminate()
    o3 = p3.stdout.read()
    m2 = re.search(r'(\\d+\\.\\d+\\.\\d+\\.\\d+)', o3)
    if not m2: return None
    ip = m2.group(1)
    return {'instance': inst, 'ip': ip, 'port': port, 'endpoint': f'{ip}:{port}'}

results = []
if insts:
    with ThreadPoolExecutor(max_workers=min(8, len(insts))) as ex:
        for r in ex.map(resolve_one, insts):
            if r: results.append(r)
print(json.dumps(results))
`;
    const { stdout } = await execFileAsync('python3', ['-c', script], { timeout: 8000 });
    const parsed = JSON.parse(stdout.trim() || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Android 11+ 无线调试配对码配对（adb pair + 自动连接）：
 * - pairingEndpoint 留空时在 macOS 自动通过 mDNS 发现正在等待配对的手机
 * - 配对成功后自动尝试连接 connectEndpoint 或同 IP 的无线调试连接端口
 */
export async function pairWirelessAdb(opts: {
  code: string;
  pairingEndpoint?: string;
  connectEndpoint?: string;
}): Promise<{ ip: string; pairedEndpoint: string; connectedEndpoint: string | null; output: string }> {
  const code = opts.code.trim();
  if (!/^\d{6}$/.test(code)) throw new Error('配对码应为 6 位数字');

  let target = opts.pairingEndpoint?.trim() || '';
  if (!target) {
    const found = await discoverMdnsPairingEndpoints();
    if (!found.length) {
      throw new Error('未自动发现等待配对的手机，请确认手机停留在「使用配对码配对设备」弹窗，或手动填写配对 IP:端口');
    }
    target = found[found.length - 1].endpoint;
  }

  const pairOut = (await execAdbText(['pair', target, code], 15_000)).trim();
  if (!/Successfully paired/i.test(pairOut)) {
    throw new Error(pairOut || `配对失败（${target}）`);
  }

  const ip = target.split(':')[0];
  let connectedEndpoint: string | null = null;

  // 1. 优先连接用户指定的连接端口
  if (opts.connectEndpoint?.trim()) {
    try {
      await connectRemoteAdb(opts.connectEndpoint.trim());
      connectedEndpoint = opts.connectEndpoint.trim();
    } catch {}
  }

  // 2. 否则自动发现同 IP 的无线调试连接端口并连接
  if (!connectedEndpoint) {
    await new Promise((r) => setTimeout(r, 800));
    const svcs = await discoverMdnsWirelessServices();
    for (const s of svcs.filter((x) => x.ip === ip)) {
      try {
        await connectRemoteAdb(s.endpoint);
        connectedEndpoint = s.endpoint;
        break;
      } catch {}
    }
  }

  return { ip, pairedEndpoint: target, connectedEndpoint, output: pairOut };
}

function unescapeXml(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseBounds(raw: string): { x1: number; y1: number; x2: number; y2: number } | null {
  const m = raw.match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
  if (!m) return null;
  const x1 = Number(m[1]);
  const y1 = Number(m[2]);
  const x2 = Number(m[3]);
  const y2 = Number(m[4]);
  if (x2 <= x1 || y2 <= y1) return null;
  return { x1, y1, x2, y2 };
}

/** 轻量解析 uiautomator XML，提取可交互/有文本的界面元素 */
export function parseUiAutomatorXml(xml: string): MobileElement[] {
  const elements: MobileElement[] = [];
  const nodeRe = /<node\b([^>]*?)\/?>/g;
  const attrRe = /([\w:-]+)="([^"]*)"/g;
  let m: RegExpExecArray | null;
  let ref = 1;
  while ((m = nodeRe.exec(xml)) !== null) {
    const attrs: Record<string, string> = {};
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(m[1])) !== null) {
      attrs[am[1]] = unescapeXml(am[2]);
    }
    const text = (attrs.text ?? '').trim();
    const contentDesc = (attrs['content-desc'] ?? '').trim();
    const resourceId = (attrs['resource-id'] ?? '').replace(/^[^/]+\//, '').trim();
    const className = (attrs.class ?? '').split('.').pop() ?? '';
    const clickable = attrs.clickable === 'true';
    const scrollable = attrs.scrollable === 'true';
    const editable = /EditText|AutoCompleteTextView/i.test(attrs.class ?? '');
    const state = compactState({
      checkable: attrs.checkable === 'true',
      checked: attrs.checked === 'true',
      selected: attrs.selected === 'true' || selectedFromDesc(contentDesc),
      disabled: attrs.enabled === 'false',
    });
    const bounds = parseBounds(attrs.bounds ?? '');
    if (!bounds) continue;
    // 只保留有语义信息或可交互的节点，减少 token 噪音（没有文字的开关、复选框也要留：它们带着状态）
    if (!text && !contentDesc && !clickable && !editable && !state?.checkable && !state?.selected) continue;
    const label = text || contentDesc || (editable ? `[输入框 ${resourceId || className}]` : resourceId || className);
    elements.push({
      ref: ref++,
      text,
      contentDesc,
      resourceId,
      className,
      bounds,
      center: { x: Math.round((bounds.x1 + bounds.x2) / 2), y: Math.round((bounds.y1 + bounds.y2) / 2) },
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

/** 解析 DroidRun Portal 返回的 JSON a11y 树 */
export function parsePortalJson(raw: string): MobileElement[] | null {
  const jsonStart = raw.indexOf('{');
  const arrStart = raw.indexOf('[');
  const start = jsonStart === -1 ? arrStart : arrStart === -1 ? jsonStart : Math.min(jsonStart, arrStart);
  if (start === -1) return null;
  let parsed: any;
  try {
    parsed = JSON.parse(raw.slice(start));
  } catch {
    return null;
  }
  const nodes: any[] = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.data)
      ? parsed.data
      : Array.isArray(parsed?.elements)
        ? parsed.elements
        : Array.isArray(parsed?.a11y_tree)
          ? parsed.a11y_tree
          : [];
  if (!nodes.length) return null;

  const elements: MobileElement[] = [];
  let ref = 1;
  const walk = (node: any) => {
    if (!node || typeof node !== 'object' || elements.length >= 160) return;
    const text = String(node.text ?? '').trim();
    const contentDesc = String(node.contentDescription ?? node.content_desc ?? '').trim();
    const resourceId = String(node.resourceId ?? node.resource_id ?? '').replace(/^[^/]+\//, '').trim();
    const className = String(node.className ?? node.class ?? '').split('.').pop() ?? '';
    const clickable = Boolean(node.clickable ?? node.isClickable);
    const scrollable = Boolean(node.scrollable ?? node.isScrollable);
    const editable = Boolean(node.editable ?? node.isEditable) || /EditText/i.test(className);
    const enabled = node.enabled ?? node.isEnabled;
    const state = compactState({
      checkable: Boolean(node.checkable ?? node.isCheckable),
      checked: Boolean(node.checked ?? node.isChecked),
      selected: Boolean(node.selected ?? node.isSelected) || selectedFromDesc(contentDesc),
      disabled: enabled === false,
    });
    let bounds: { x1: number; y1: number; x2: number; y2: number } | null = null;
    if (typeof node.bounds === 'string') {
      bounds = parseBounds(node.bounds);
    } else if (node.bounds && typeof node.bounds === 'object') {
      const b = node.bounds;
      const x1 = Number(b.left ?? b.x1 ?? 0);
      const y1 = Number(b.top ?? b.y1 ?? 0);
      const x2 = Number(b.right ?? b.x2 ?? 0);
      const y2 = Number(b.bottom ?? b.y2 ?? 0);
      if (x2 > x1 && y2 > y1) bounds = { x1, y1, x2, y2 };
    }
    if (bounds && (text || contentDesc || clickable || editable || state?.checkable || state?.selected)) {
      const label = text || contentDesc || (editable ? `[输入框 ${resourceId || className}]` : resourceId || className);
      elements.push({
        ref: ref++,
        text,
        contentDesc,
        resourceId,
        className,
        bounds,
        center: { x: Math.round((bounds.x1 + bounds.x2) / 2), y: Math.round((bounds.y1 + bounds.y2) / 2) },
        clickable,
        editable,
        scrollable,
        label,
        ...(state ? { state } : {}),
      });
    }
    if (Array.isArray(node.children)) {
      for (const c of node.children) walk(c);
    }
  };
  for (const n of nodes) walk(n);
  return elements.length ? elements : null;
}

export function formatTextTree(elements: MobileElement[], meta: { width: number; height: number; pkg?: string; act?: string }): string {
  const header = `屏幕尺寸: ${meta.width}x${meta.height}${meta.pkg ? ` | 当前应用: ${meta.pkg}${meta.act ? ` (${meta.act})` : ''}` : ''}`;
  const lines = elements.map((el) => {
    const flags = [...stateFlags(el.state), el.editable && '可输入', el.clickable && '可点击', el.scrollable && '可滚动'].filter(Boolean).join(',');
    const extra = el.contentDesc && el.contentDesc !== el.text ? ` (${el.contentDesc})` : '';
    return `[${el.ref}] ${el.label}${extra}${flags ? ` <${flags}>` : ''} @(${el.center.x},${el.center.y})`;
  });
  return [header, ...lines].join('\n');
}

/** Android 真机 / 远程 ADB / DroidRun Portal 统一驱动 */
export class AdbPortalDriver implements MobileDriver {
  private activeSerial: string;
  private readonly hardwareSerial?: string;

  constructor(public readonly serial: string, opts?: { hardwareSerial?: string }) {
    this.activeSerial = serial;
    this.hardwareSerial = opts?.hardwareSerial;
  }

  private adb(args: string[], timeoutMs = 15_000) {
    return execAdbText(['-s', this.activeSerial, ...args], timeoutMs);
  }

  private shell(cmd: string, timeoutMs = 15_000) {
    return this.adb(['shell', cmd], timeoutMs);
  }

  private async ensureTcpConnected() {
    if (!this.serial.includes(':') && !this.serial.includes('_adb-tls-connect')) return;
    const devs = await listRawAdbDevices().catch(() => []);
    const cur = devs.find((d) => d.serial === this.activeSerial);
    if (cur?.state === 'device') return;
    // 先清理 offline 僵尸状态，再尝试重连
    if (cur?.state === 'offline' && this.activeSerial.includes(':')) {
      await disconnectRemoteAdb(this.activeSerial).catch(() => {});
    }
    if (this.activeSerial.includes(':')) {
      try {
        await connectRemoteAdb(this.activeSerial);
        return;
      } catch {}
    }

    // 端口或 IP 失效时自动自愈：
    // 1. 优先在已在线列表里找同 IP 或同硬件序列号（mDNS GUID 含 ro.serialno）
    const ip = this.serial.includes(':') ? this.serial.split(':')[0] : '';
    const sameOnline = devs.find(
      (d) =>
        d.state === 'device' &&
        ((this.hardwareSerial && d.serial.includes(this.hardwareSerial)) || (ip && d.serial.startsWith(`${ip}:`))),
    );
    if (sameOnline) {
      this.activeSerial = sameOnline.serial;
      return;
    }

    // 2. 走并发 mDNS 探测：优先匹配永久硬件序列号（跨 IP 也生效），其次匹配同 IP
    const mdnsList = await discoverMdnsWirelessServices();
    const candidates = [
      ...(this.hardwareSerial ? mdnsList.filter((s) => s.instance.includes(this.hardwareSerial!)) : []),
      ...(ip ? mdnsList.filter((s) => s.ip === ip) : []),
    ];
    const seen = new Set<string>();
    for (const svc of candidates) {
      if (seen.has(svc.endpoint) || svc.endpoint === this.activeSerial) continue;
      seen.add(svc.endpoint);
      try {
        await connectRemoteAdb(svc.endpoint);
        this.activeSerial = svc.endpoint;
        return;
      } catch {}
    }
  }

  async getScreenSize(): Promise<{ width: number; height: number }> {
    const out = await this.shell('wm size', 5000).catch(() => '');
    const override = out.match(/Override size:\s*(\d+)x(\d+)/);
    const physical = out.match(/Physical size:\s*(\d+)x(\d+)/);
    const m = override ?? physical;
    return m ? { width: Number(m[1]), height: Number(m[2]) } : { width: 1080, height: 2400 };
  }

  private async getCurrentApp(): Promise<{ pkg?: string; act?: string }> {
    const out = await this.shell("dumpsys window | grep -E 'mCurrentFocus|mFocusedApp' | head -n 3", 5000).catch(() => '');
    const m = out.match(/([a-zA-Z0-9_.]+\/[a-zA-Z0-9_.$]+)/);
    if (!m) return {};
    const [pkg, act] = m[1].split('/');
    return { pkg, act };
  }

  private async checkPortal(): Promise<{ installed: boolean; enabled: boolean; pkg?: string }> {
    const pkgOut = await this.shell('pm list packages | grep -E "com\\.(mobilerun|droidrun)\\.portal"', 5000).catch(() => '');
    const pkg = PORTAL_PKGS.find((p) => pkgOut.includes(`package:${p}`));
    if (!pkg) return { installed: false, enabled: false };
    const a11y = await this.shell('settings get secure enabled_accessibility_services', 5000).catch(() => '');
    const enabled = a11y.includes(pkg);
    return { installed: true, enabled, pkg };
  }

  async status(): Promise<MobileDeviceStatus> {
    try {
      await this.ensureTcpConnected();
      const devs = await listRawAdbDevices();
      const match = devs.find((d) => d.serial === this.activeSerial);
      if (!match) return { online: false, state: 'disconnected', error: '设备未连接' };
      if (match.state !== 'device') {
        return {
          online: false,
          state: match.state,
          model: match.model,
          error: match.state === 'unauthorized' ? '请在手机屏幕上点击「允许 USB 调试」' : `设备状态异常：${match.state}`,
        };
      }
      const [size, modelOut, verOut, hwOut, portal, screenOn] = await Promise.all([
        this.getScreenSize(),
        this.shell('getprop ro.product.model', 5000).catch(() => ''),
        this.shell('getprop ro.build.version.release', 5000).catch(() => ''),
        this.shell('getprop ro.serialno', 5000).catch(() => ''),
        this.checkPortal(),
        this.isScreenAwake().catch(() => undefined),
      ]);
      return {
        online: true,
        state: 'device',
        resolvedSerial: this.activeSerial,
        hardwareSerial: hwOut.trim() || this.hardwareSerial,
        model: modelOut.trim() || match.model,
        androidVersion: verOut.trim() || undefined,
        width: size.width,
        height: size.height,
        portalInstalled: portal.installed,
        portalEnabled: portal.enabled,
        screenOn,
      };
    } catch (e: any) {
      return { online: false, state: 'error', error: e?.message ?? String(e) };
    }
  }

  async screenshot(): Promise<Buffer> {
    await this.ensureTcpConnected();
    return execAdbBuffer(['-s', this.activeSerial, 'exec-out', 'screencap', '-p'], 12_000);
  }

  private async isScreenAwake(): Promise<boolean> {
    const out = await this.shell('dumpsys power | grep -m 1 mWakefulness', 4000).catch(() => '');
    return /Awake/i.test(out);
  }

  async wake(): Promise<void> {
    await this.ensureTcpConnected();
    // 224 = KEYCODE_WAKEUP（仅唤醒，不会把亮着的屏按灭）；随后划开无密码锁屏
    await this.shell('input keyevent 224 && wm dismiss-keyguard', 6000);
    await new Promise((r) => setTimeout(r, 250));
  }

  async lock(): Promise<void> {
    await this.ensureTcpConnected();
    // 223 = KEYCODE_SLEEP（仅息屏锁屏）
    await this.shell('input keyevent 223', 6000);
  }

  async snapshot(opts: { includeScreenshot?: boolean } = {}): Promise<MobileSnapshot> {
    await this.ensureTcpConnected();
    if (!(await this.isScreenAwake())) await this.wake().catch(() => {});
    const [size, app, portal] = await Promise.all([this.getScreenSize(), this.getCurrentApp(), this.checkPortal()]);
    let elements: MobileElement[] | null = null;
    let source: 'portal' | 'uiautomator' = 'uiautomator';

    if (portal.enabled && portal.pkg) {
      const portalOut = await this.shell(`content query --uri content://${portal.pkg}/a11y_tree`, 8000).catch(() => '');
      const parsed = parsePortalJson(portalOut);
      if (parsed) {
        elements = parsed;
        source = 'portal';
      }
    }

    if (!elements) {
      await this.shell('uiautomator dump /sdcard/.openbot_ui.xml', 12_000).catch(() => '');
      const xml = await this.shell('cat /sdcard/.openbot_ui.xml', 8000).catch(() => '');
      elements = parseUiAutomatorXml(xml);
      source = 'uiautomator';
    }

    let screenshotBase64: string | undefined;
    if (opts.includeScreenshot) {
      const buf = await this.screenshot().catch(() => null);
      if (buf && buf.length > 0) screenshotBase64 = buf.toString('base64');
    }

    return {
      width: size.width,
      height: size.height,
      currentPackage: app.pkg,
      currentActivity: app.act,
      elements,
      textTree: formatTextTree(elements, { width: size.width, height: size.height, pkg: app.pkg, act: app.act }),
      stateReported: reportsSelection(elements),
      screenshotBase64,
      source,
    };
  }

  async tap(x: number, y: number): Promise<void> {
    await this.ensureTcpConnected();
    await this.shell(`input tap ${Math.round(x)} ${Math.round(y)}`, 8000);
  }

  async longPress(x: number, y: number, durationMs = 700): Promise<void> {
    await this.ensureTcpConnected();
    const rx = Math.round(x);
    const ry = Math.round(y);
    await this.shell(`input swipe ${rx} ${ry} ${rx} ${ry} ${Math.max(200, Math.round(durationMs))}`, 8000);
  }

  async swipe(x1: number, y1: number, x2: number, y2: number, durationMs = 300): Promise<void> {
    await this.ensureTcpConnected();
    await this.shell(
      `input swipe ${Math.round(x1)} ${Math.round(y1)} ${Math.round(x2)} ${Math.round(y2)} ${Math.max(80, Math.round(durationMs))}`,
      10_000,
    );
  }

  async typeText(text: string, opts: { clear?: boolean; submit?: boolean } = {}): Promise<{ method: string }> {
    await this.ensureTcpConnected();
    const portal = await this.checkPortal();
    const isAscii = /^[\x20-\x7e]*$/.test(text);
    let method = 'adb';

    if (portal.enabled && portal.pkg) {
      const b64 = Buffer.from(text, 'utf8').toString('base64');
      const clearArg = opts.clear ? ' --bind clear:b:true' : '';
      const insertOut = await this.shell(
        `content insert --uri content://${portal.pkg}/keyboard/input --bind base64_text:s:${b64}${clearArg}`,
        8000,
      ).catch(() => '');
      if (/error|unknown|exception/i.test(insertOut)) {
        const clearFlag = opts.clear ? ' --ez clear true' : '';
        await this.shell(`am broadcast -a ${portal.pkg}.INPUT_TEXT --es base64_text "${b64}"${clearFlag}`, 8000);
      }
      method = 'portal';
    } else if (isAscii) {
      if (opts.clear) {
        await this.shell('input keyevent 123 && input keyevent --longpress 67', 5000).catch(() => {});
      }
      const escaped = text.replace(/([\\'"`$&|;<>()[\]{}*?~!#])/g, '\\$1').replace(/ /g, '%s');
      await this.shell(`input text "${escaped}"`, 8000);
      method = 'adb-ascii';
    } else {
      // 检查是否安装了 ADBKeyboard
      const imeList = await this.shell('ime list -s', 5000).catch(() => '');
      if (imeList.includes('com.android.adbkeyboard/.AdbIME')) {
        const b64 = Buffer.from(text, 'utf8').toString('base64');
        await this.shell(`am broadcast -a ADB_INPUT_B64 --es msg "${b64}"`, 8000);
        method = 'adb-keyboard';
      } else {
        // 兜底：尝试通过剪贴板粘贴（Android 10+ 部分机型可用）
        const escaped = text.replace(/'/g, `'\\''`);
        const clipRes = await this.shell(`cmd clipboard set-text '${escaped}'`, 5000).catch(() => 'err');
        if (!/error|unknown|permission|denied/i.test(clipRes)) {
          await this.shell('input keyevent 279', 5000); // KEYCODE_PASTE
          method = 'clipboard-paste';
        } else {
          throw new Error(
            '当前输入包含中文/非 ASCII 字符，但手机尚未启用 DroidRun Portal 无障碍服务。请到「设置 → 手机设备」点击「安装 Portal」并在手机无障碍设置里开启它。',
          );
        }
      }
    }

    if (opts.submit) {
      await this.pressKey('enter');
    }
    return { method };
  }

  async pressKey(key: MobileKey): Promise<void> {
    await this.ensureTcpConnected();
    if (key === 'wake') return this.wake();
    if (key === 'lock') return this.lock();
    const code = KEYCODES[key];
    await this.shell(`input keyevent ${code}`, 6000);
  }

  async openApp(appOrPackage: string): Promise<{ packageName: string }> {
    await this.ensureTcpConnected();
    if (!(await this.isScreenAwake())) await this.wake().catch(() => {});
    const raw = appOrPackage.trim();
    const lower = raw.toLowerCase();
    let pkg = APP_ALIASES[raw] ?? APP_ALIASES[lower] ?? raw;
    if (!pkg.includes('.')) {
      const installed = await this.listApps({ userOnly: false });
      const hit = installed.find((p) => p.toLowerCase().includes(lower));
      if (!hit) throw new Error(`未找到匹配「${raw}」的应用，请先用 mobile_list_apps 查看包名`);
      pkg = hit;
    }
    const out = await this.shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`, 10_000);
    if (/No activities found/i.test(out)) {
      throw new Error(`无法启动应用 ${pkg}（未安装或没有桌面入口）`);
    }
    return { packageName: pkg };
  }

  async listApps(opts: { userOnly?: boolean } = {}): Promise<string[]> {
    await this.ensureTcpConnected();
    const flag = opts.userOnly === false ? '' : '-3';
    const out = await this.shell(`pm list packages ${flag}`, 10_000);
    return out
      .split('\n')
      .map((l) => l.trim().replace(/^package:/, ''))
      .filter(Boolean)
      .sort();
  }

  async installPortal(): Promise<{ installed: boolean; message: string }> {
    await this.ensureTcpConnected();
    const dir = path.join(dataDir, 'mobile');
    mkdirSync(dir, { recursive: true });
    const apkPath = path.join(dir, 'droidrun-portal.apk');
    if (!existsSync(apkPath)) {
      let downloadUrl = PORTAL_APK_FALLBACK_URL;
      try {
        const rel = await fetch(PORTAL_RELEASE_API, { signal: AbortSignal.timeout(15_000) });
        if (rel.ok) {
          const json = (await rel.json()) as { assets?: { name: string; browser_download_url: string }[] };
          const apkAsset = json.assets?.find((a) => a.name.endsWith('.apk'));
          if (apkAsset?.browser_download_url) downloadUrl = apkAsset.browser_download_url;
        }
      } catch {}
      const res = await fetch(downloadUrl, { redirect: 'follow', signal: AbortSignal.timeout(90_000) });
      if (!res.ok) throw new Error(`下载 DroidRun Portal APK 失败（HTTP ${res.status}）`);
      const buf = Buffer.from(await res.arrayBuffer());
      writeFileSync(apkPath, buf);
    }
    const out = await this.adb(['install', '-r', '-g', apkPath], 120_000);
    if (!/Success/i.test(out)) throw new Error(`安装 Portal 失败：${out.trim()}`);
    // 启用 Portal 自带输入法（支持中文/Unicode 直接注入）并打开手机无障碍设置页
    await this.shell('ime enable com.mobilerun.portal/.input.MobilerunKeyboardIME', 5000).catch(() => {});
    await this.shell('am start -a android.settings.ACCESSIBILITY_SETTINGS', 5000).catch(() => {});
    return {
      installed: true,
      message: '已安装 Mobilerun / DroidRun Portal，并在手机上打开了「无障碍」设置页，请找到 Mobilerun Portal 并开启开关。',
    };
  }

  async enableTcpip(port = 5555): Promise<{ endpoint: string | null; message: string }> {
    await this.adb(['tcpip', String(port)], 10_000);
    const ipOut = await this.shell("ip route | awk '/src/ {for(i=1;i<=NF;i++) if($i==\"src\") print $(i+1)}' | head -n 1", 5000).catch(() => '');
    const ip = ipOut.trim();
    if (ip && /^\d+\.\d+\.\d+\.\d+$/.test(ip)) {
      const endpoint = `${ip}:${port}`;
      await connectRemoteAdb(endpoint).catch(() => {});
      return { endpoint, message: `已开启无线调试：${endpoint}（现在可以拔掉数据线）` };
    }
    return { endpoint: null, message: `已开启端口 ${port}，请在手机 Wi-Fi 详情里查看 IP 后用 IP:${port} 连接` };
  }

  async pushFile(
    localPath: string,
    opts: { remotePath?: string; toGallery?: boolean } = {},
  ): Promise<{ remotePath: string; galleryRefreshed?: boolean; note?: string }> {
    await this.ensureTcpConnected();
    const fileName = path.basename(localPath);
    const isMedia = /\.(png|jpe?g|webp|gif|heic|mp4|mov|mkv)$/i.test(fileName);
    const toGallery = opts.toGallery ?? isMedia;
    const remotePath =
      opts.remotePath?.trim() ||
      (toGallery ? `/sdcard/Pictures/OpenBot/${fileName}` : `/sdcard/Download/${fileName}`);
    const remoteDir = path.posix.dirname(remotePath);
    await this.shell(`mkdir -p "${remoteDir.replace(/"/g, '\\"')}"`, 8000);
    await this.adb(['push', localPath, remotePath], 120_000);

    let galleryRefreshed = false;
    if (toGallery || isMedia) {
      await this.shell(
        `am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d "file://${remotePath.replace(/"/g, '\\"')}"`,
        8000,
      ).catch(() => {});
      galleryRefreshed = true;
    }
    return {
      remotePath,
      galleryRefreshed,
      note: galleryRefreshed ? '已推送到手机相册并触发媒体库刷新，App 相册选择器可直接选用。' : '已推送到手机存储目录。',
    };
  }

  async pullFile(remotePath: string, localDestPath: string): Promise<{ bytes: number; remotePath: string }> {
    await this.ensureTcpConnected();
    mkdirSync(path.dirname(localDestPath), { recursive: true });
    await this.adb(['pull', remotePath, localDestPath], 120_000);
    const bytes = statSync(localDestPath).size;
    return { bytes, remotePath };
  }

  async listFiles(dir?: string): Promise<{ path: string; size?: number; modified?: string }[]> {
    await this.ensureTcpConnected();
    const targets = dir?.trim()
      ? [dir.trim()]
      : ['/sdcard/Download', '/sdcard/Pictures/Screenshots', '/sdcard/Pictures/OpenBot', '/sdcard/DCIM/Camera'];
    const items: { path: string; size?: number; modified?: string }[] = [];
    for (const t of targets) {
      const escaped = t.replace(/"/g, '\\"');
      const out = await this.shell(`ls -lt "${escaped}" 2>/dev/null | head -n 16`, 6000).catch(() => '');
      for (const line of out.split('\n')) {
        const m = line.trim().match(/^-\S+\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(.+)$/);
        if (!m) continue;
        const name = m[3].trim();
        if (!name || name.startsWith('.')) continue;
        items.push({ path: `${t.replace(/\/+$/, '')}/${name}`, size: Number(m[1]), modified: m[2] });
        if (items.length >= 30) return items;
      }
    }
    return items;
  }
}
