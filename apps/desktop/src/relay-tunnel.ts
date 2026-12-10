/**
 * 外网回调（Niuma Relay）的设备端：账号配对、设备注册、隧道连接、把 Webhook 转给本机 API。
 * 不依赖 Electron，方便直接对着本地跑的 Relay 做端到端测试；Electron 相关的部分在 relay-client.ts。
 * 设计稿：docs/design/niuma-relay.md §0.5
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import http from 'node:http';
import WebSocket from 'ws';

export const RELAY_PROTOCOL_VERSION = 1;
/** 只转发定时任务的 Webhook，其它路径一律拒绝（中转那边也只放行这个） */
const ALLOWED_PATH = /^\/api\/webhooks\/routines\/[A-Za-z0-9_-]{1,100}(\?.*)?$/;
const RESPONSE_MAX = 64 * 1024;
const LIVE_TIMEOUT = 9_000;
const REPLAY_TIMEOUT = 25_000;
const PING_EVERY = 25_000;
const HB_EVERY = 5 * 60_000;
const PROBE_EVERY = 10_000;

// ---------- 设备密钥 ----------

export interface DeviceKey { privatePem: string; publicKeyB64: string }

export function generateDeviceKey(): DeviceKey {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), publicKeyB64: rawPublicKeyB64(publicKey) };
}

function rawPublicKeyB64(pub: KeyObject): string {
  // SPKI DER 的最后 32 字节就是 Ed25519 原始公钥
  const der = pub.export({ type: 'spki', format: 'der' });
  return der.subarray(der.length - 32).toString('base64');
}

export function publicKeyOf(privatePem: string): string {
  return rawPublicKeyB64(createPublicKey(createPrivateKey(privatePem)));
}

export function signDevice(privatePem: string, purpose: string, deviceId: string) {
  const ts = String(Date.now());
  const nonce = randomBytes(16).toString('hex');
  const sig = sign(null, Buffer.from(`niuma-relay\n${purpose}\n${deviceId}\n${ts}\n${nonce}`), createPrivateKey(privatePem)).toString('base64');
  return { ts, nonce, sig };
}

// ---------- 账号与设备接口 ----------

async function relayPost<T>(origin: string, path: string, body: unknown, headers: Record<string, string> = {}): Promise<T> {
  const res = await fetch(`${origin}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) throw Object.assign(new Error(data?.error || `请求失败（${res.status}）`), { status: res.status });
  return data as T;
}

export interface PairStart { pairId: string; pairSecret: string; loginUrl: string; expiresIn: number }
export interface PairPoll { status: 'pending' | 'approved' | 'expired'; email?: string; hostnames?: { name: string; inUseBy: string | null }[] }
export interface Registered { deviceId: string; hostname: string; publicUrl: string }

export const startPair = (origin: string, name: string, platform: string) => relayPost<PairStart>(origin, '/api/pair/start', { name, platform });
export const pollPair = (origin: string, pairSecret: string) => relayPost<PairPoll>(origin, '/api/pair/poll', { pairSecret });
export const registerDevice = (origin: string, args: { pairSecret: string; publicKey: string; name: string; platform: string; reuseHostname?: string }) =>
  relayPost<Registered>(origin, '/api/devices/register', args);

export async function logoutDevice(origin: string, deviceId: string, privatePem: string) {
  const s = signDevice(privatePem, 'logout', deviceId);
  return relayPost<{ ok: true }>(origin, '/api/devices/self/logout', {}, {
    'x-relay-device': deviceId, 'x-relay-ts': s.ts, 'x-relay-nonce': s.nonce, 'x-relay-sig': s.sig,
  });
}

// ---------- 隧道 ----------

export type TunnelState =
  | { state: 'connecting' }
  | { state: 'online'; hostname: string; publicUrl: string }
  | { state: 'offline'; error: string; retryInMs: number }
  /** 设备被移除或在别处退出了：停止重连，需要重新登录 */
  | { state: 'revoked' }
  | { state: 'suspended' }
  | { state: 'stopped' };

export interface TunnelStats { held: number; today: number; dailyLimit: number; recent: { at: number; path: string; status: number; outcome: string }[] }

/** status 为 0 表示本机 Niuma Bot 没开，中转先存着 */
export interface TunnelActivity { at: number; path: string; status: number; replay: boolean }

export interface RelayTunnelOptions {
  relayOrigin: string;
  deviceId: string;
  privatePem: string;
  /** 本机 API 地址，如 http://127.0.0.1:4000 */
  apiBase: () => string | null;
  onState?: (s: TunnelState) => void;
  onActivity?: (a: TunnelActivity) => void;
  wsOptions?: WebSocket.ClientOptions;
  /** 测试用：去掉重连的随机延迟 */
  noJitter?: boolean;
}

export class RelayTunnel {
  private ws: WebSocket | null = null;
  private stopped = true;
  private backoff = 3000;
  private timers: NodeJS.Timeout[] = [];
  private reconnectTimer: NodeJS.Timeout | null = null;
  private statsWaiters: ((s: TunnelStats) => void)[] = [];
  /** 本机 Niuma Bot 没开时，定时探测，恢复后告诉中转继续补发 */
  private probeTimer: NodeJS.Timeout | null = null;
  state: TunnelState = { state: 'stopped' };

  constructor(private opts: RelayTunnelOptions) {}

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.backoff = 3000;
    this.connect();
  }

  stop() {
    this.stopped = true;
    this.clearTimers();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.removeAllListeners();
      ws.on('error', () => {});
      ws.close(1000, 'stop');
    }
    this.setState({ state: 'stopped' });
  }

  /** 向中转要暂存条数、今天用量和最近的回调记录 */
  stats(timeoutMs = 5000): Promise<TunnelStats | null> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.resolve(null);
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        this.statsWaiters = this.statsWaiters.filter((w) => w !== done);
        resolve(null);
      }, timeoutMs);
      const done = (s: TunnelStats) => { clearTimeout(t); resolve(s); };
      this.statsWaiters.push(done);
      ws.send(JSON.stringify({ type: 'stats' }));
    });
  }

  private setState(s: TunnelState) {
    this.state = s;
    this.opts.onState?.(s);
  }

  private clearTimers() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.probeTimer) clearInterval(this.probeTimer);
    this.probeTimer = null;
  }

  private startProbe(ws: WebSocket) {
    if (this.probeTimer) return;
    this.probeTimer = setInterval(async () => {
      const base = this.opts.apiBase();
      if (!base || ws.readyState !== WebSocket.OPEN) return;
      try {
        await fetch(`${base}/api/auth/state`, { signal: AbortSignal.timeout(3000) });
      } catch {
        return;
      }
      if (this.probeTimer) clearInterval(this.probeTimer);
      this.probeTimer = null;
      ws.send(JSON.stringify({ type: 'ready' }));
    }, PROBE_EVERY);
  }

  private connect() {
    if (this.stopped) return;
    this.setState({ state: 'connecting' });
    const s = signDevice(this.opts.privatePem, 'tunnel', this.opts.deviceId);
    const q = new URLSearchParams({ device: this.opts.deviceId, ts: s.ts, nonce: s.nonce, sig: s.sig });
    const url = `${this.opts.relayOrigin.replace(/^http/, 'ws')}/tunnel?${q}`;
    const ws = new WebSocket(url, { handshakeTimeout: 10_000, ...(this.opts.wsOptions ?? {}) });
    this.ws = ws;
    let lastError = '连不上外网回调服务';

    ws.on('unexpected-response', (_req, res) => {
      if (res.statusCode === 401) {
        this.stopped = true;
        this.setState({ state: 'revoked' });
      } else if (res.statusCode === 451) {
        this.stopped = true;
        this.setState({ state: 'suspended' });
      } else {
        lastError = `外网回调服务暂时不可用（${res.statusCode}）`;
      }
      ws.terminate();
    });
    ws.on('message', (raw) => this.onMessage(ws, String(raw)));
    ws.on('error', (e) => { lastError = e.message || lastError; });
    ws.on('close', (code) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.clearTimers();
      if (code === 4001) {
        this.stopped = true;
        this.setState({ state: 'revoked' });
        return;
      }
      if (code === 4003) {
        this.stopped = true;
        this.setState({ state: 'suspended' });
        return;
      }
      if (this.stopped) return;
      // 我们发布新版本时所有设备一起断开：加随机延迟，避免同时重连
      const jitter = this.opts.noJitter ? 0 : Math.floor(Math.random() * 30_000);
      const delay = this.backoff + jitter;
      this.backoff = Math.min(30_000, Math.round(this.backoff * 1.5));
      this.setState({ state: 'offline', error: lastError, retryInMs: delay });
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connect();
      }, delay);
    });
  }

  private onMessage(ws: WebSocket, raw: string) {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.type === 'welcome') {
      this.backoff = 3000;
      this.setState({ state: 'online', hostname: String(msg.hostname), publicUrl: String(msg.publicUrl) });
      this.timers.push(setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.ping(); }, PING_EVERY));
      this.timers.push(setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'hb' })); }, HB_EVERY));
      ws.send(JSON.stringify({ type: 'ready' }));
      return;
    }
    if (msg.type === 'req') {
      void this.handleReq(ws, msg);
      return;
    }
    if (msg.type === 'stats') {
      const waiters = this.statsWaiters;
      this.statsWaiters = [];
      for (const w of waiters) w({ held: msg.held, today: msg.today, dailyLimit: msg.dailyLimit, recent: msg.recent ?? [] });
    }
  }

  private async handleReq(ws: WebSocket, msg: any) {
    const id = String(msg.id ?? '');
    const path = String(msg.path ?? '');
    const send = (m: object) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); };
    if (!ALLOWED_PATH.test(path) || msg.method !== 'POST') {
      send({ type: 'res', id, status: 404, bodyB64: Buffer.from('{"error":"not found"}').toString('base64') });
      return;
    }
    const base = this.opts.apiBase();
    let r: { status: number; body: Buffer } | null = null;
    if (base) {
      try {
        r = await forward(base, path, msg.headers ?? {}, Buffer.from(String(msg.bodyB64 ?? ''), 'base64'), msg.replay ? REPLAY_TIMEOUT : LIVE_TIMEOUT);
      } catch (e: any) {
        // 超时说明本机在处理但很慢：按 504 算一次失败；连不上说明本机没开：让中转先存着
        if (e?.message === 'timeout') r = { status: 504, body: Buffer.from('{"error":"本机处理超时"}') };
      }
    }
    if (!r) {
      this.opts.onActivity?.({ at: Date.now(), path: path.split('?')[0], status: 0, replay: !!msg.replay });
      send({ type: 'res', id, unavailable: true });
      this.startProbe(ws);
      return;
    }
    this.opts.onActivity?.({ at: Date.now(), path: path.split('?')[0], status: r.status, replay: !!msg.replay });
    send({ type: 'res', id, status: r.status, bodyB64: r.body.toString('base64') });
  }
}

/**
 * 转给本机 API。用 http.request 而不是 fetch：要保留公网 Host（fetch 不让改 Host）。
 * Host 不能改成 localhost，否则本机的「只允许本机访问」检查会把外网请求当成本机请求。
 */
function forward(apiBase: string, path: string, headers: Record<string, string>, body: Buffer, timeoutMs: number): Promise<{ status: number; body: Buffer }> {
  const target = new URL(apiBase);
  const h: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) if (typeof v === 'string') h[k.toLowerCase()] = v;
  h.host = h['x-forwarded-host'] || target.host;
  h['content-length'] = String(body.length);
  delete h.connection;
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: target.hostname, port: target.port || 80, path, method: 'POST', headers: h, timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        if (size < RESPONSE_MAX) chunks.push(c);
        size += c.length;
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 502, body: Buffer.concat(chunks).subarray(0, RESPONSE_MAX) }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}
