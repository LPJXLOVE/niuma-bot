import { readFileSync } from 'node:fs';

const VNC_PORTS = new Set([6080, 5900]);
const MIN_IDLE_MS = 30_000;

/** 解析闲置关闭阈值（ms）；设为 0 表示关闭自动回收，非法值回退默认值，正值不低于 30 秒防抖动 */
export function resolveIdleMs(raw, fallbackMs) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallbackMs;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallbackMs;
  if (n <= 0) return 0;
  return Math.max(MIN_IDLE_MS, Math.round(n));
}

/** 解析 Linux /proc/net/tcp(6)，判断指定本地端口是否存在 ESTABLISHED（状态码 01）连接 */
export function hasEstablishedPortInProcNetTcp(content, ports = VNC_PORTS) {
  if (!content) return false;
  const target = ports instanceof Set ? ports : new Set(ports);
  const lines = String(content).split('\n');
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const cols = line.split(/\s+/);
    if (cols.length < 4 || cols[3] !== '01') continue;
    const localAddr = cols[1];
    const colon = localAddr.lastIndexOf(':');
    if (colon < 0) continue;
    const port = Number.parseInt(localAddr.slice(colon + 1), 16);
    if (target.has(port)) return true;
  }
  return false;
}

const defaultReadProcNet = (p) => {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return '';
  }
};

/**
 * 判断当前是否有人在看云电脑远程画面（VNC）：
 * 1) LiveView 前端近期轮询过 list_spaces（跨平台兜底）
 * 2) 容器内核 /proc/net/tcp(6) 中 6080（websockify）或 5900（x11vnc）存在 ESTABLISHED 连接
 */
export function hasActiveVncViewer({
  now = Date.now(),
  lastLiveViewAt = 0,
  liveViewGraceMs = 30_000,
  readProcNet = defaultReadProcNet,
} = {}) {
  if (lastLiveViewAt > 0 && now - lastLiveViewAt < liveViewGraceMs) return true;
  for (const procPath of ['/proc/net/tcp', '/proc/net/tcp6']) {
    if (hasEstablishedPortInProcNetTcp(readProcNet(procPath), VNC_PORTS)) return true;
  }
  return false;
}

/**
 * 有画面模式下是否需要自动补拉默认浏览器：
 * - 默认按需启动（eagerStart=false）：仅当确实有人连着 VNC 且所有浏览器窗口都被关掉时才补拉，避免无人在看时白白常驻 Chromium
 * - 显式开启 BROWSER_EAGER_START=1 时保留旧行为
 */
export function shouldEnsureHeadedBrowser({ headed, eagerStart = false, vncActive = false, anyAlive = false }) {
  if (!headed || anyAlive) return false;
  return Boolean(eagerStart || vncActive);
}

/**
 * 判断某个浏览器身份（包括 default）是否应因闲置而关闭以释放内存：
 * - 磁盘上的持久化 Profile（Cookie / LocalStorage / IndexedDB）完整保留，下次用到自动拉起
 * - 正在录屏、操作录制、人工接管时绝不关闭
 * - 有人在看 VNC 时保护当前前台身份（frontProfile 或 default），但仍允许回收其他长期闲置的后台身份
 */
export function shouldCloseIdleSlot({
  slot,
  now = Date.now(),
  idleMs,
  recordingOn = false,
  screenRecording = false,
  humanSession = false,
  vncActive = false,
  frontProfile = null,
  defaultProfile = 'default',
}) {
  if (!slot?.ctx || slot.launching) return false;
  if (!idleMs || idleMs <= 0) return false;
  if (recordingOn || screenRecording || humanSession) return false;
  if (now - (slot.lastUsedAt ?? 0) <= idleMs) return false;
  if (vncActive) {
    const viewed = frontProfile || defaultProfile;
    if (slot.id === viewed) return false;
  }
  return true;
}
