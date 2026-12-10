/**
 * 每个地址（子域名）一个 Durable Object：持有设备的隧道 WebSocket，转发 Webhook；
 * 设备离线时把 Webhook 暂存在自己的 SQLite 里，设备上线后按收到的顺序一条一条补发。
 *
 * 隧道消息（JSON 文本帧）：
 *   DO → 设备  welcome / req {id, replay, method, path, headers, bodyB64} / stats / bye
 *   设备 → DO  res {id, status, bodyB64} 或 res {id, unavailable: true}（本机 Niuma Bot 没开）/ ready / stats / hb
 *   本机不可用时暂停补发，等设备再发 ready（本机恢复了）再继续。
 * 协议层 ping 由运行时自动回复，不唤醒 DO、不计费。
 */
import { b64ToBytes, json, now, type Env } from './util.js';

export const PROTOCOL_VERSION = 1;
export const DAILY_LIMIT = 200;
export const MINUTE_LIMIT = 30;
export const QUEUE_MAX = 500;
export const QUEUE_TTL = 24 * 3600_000;
const LIVE_TIMEOUT = 10_000;
const INFLIGHT_TIMEOUT = 30_000;
const MAX_ATTEMPTS = 5;
const RESPONSE_MAX = 64 * 1024;
const LOG_KEEP = 50;
const SEEN_WRITE_EVERY = 10 * 60_000;

export interface HookPayload {
  id: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  bodyB64: string;
}

interface DeviceRes { type: 'res'; id: string; status: number; bodyB64?: string; unavailable?: boolean }

type Outcome = 'delivered' | 'queued' | 'replayed' | 'rejected' | 'dropped' | 'limited' | 'full';

const queuedResponse = () => json({ ok: true, queued: true, relay: true }, 202);

export class DeviceRelay implements DurableObject {
  private sql: SqlStorage;
  private pending = new Map<string, (r: DeviceRes | null) => void>();
  private minute = { start: 0, count: 0 };

  constructor(private ctx: DurableObjectState, private env: Env) {
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS queue (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, created_at INTEGER, attempts INTEGER DEFAULT 0, payload TEXT, inflight_at INTEGER)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS log (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, path TEXT, status INTEGER, outcome TEXT)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS usage (day TEXT PRIMARY KEY, count INTEGER)`);
  }

  private meta(k: string): string | null {
    const r = this.sql.exec<{ v: string }>('SELECT v FROM meta WHERE k = ?', k).toArray()[0];
    return r?.v ?? null;
  }
  private setMeta(k: string, v: string) {
    this.sql.exec('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, v);
  }

  private tunnel(): WebSocket | null {
    return this.ctx.getWebSockets('tunnel').find((w) => w.readyState === WebSocket.OPEN) ?? null;
  }
  private closeTunnels(code: number, reason: string) {
    for (const w of this.ctx.getWebSockets('tunnel')) {
      try {
        w.send(JSON.stringify({ type: 'bye', reason }));
        w.close(code, reason);
      } catch { /* 已经断了 */ }
    }
  }

  private log(path: string, status: number, outcome: Outcome) {
    this.sql.exec('INSERT INTO log (at, path, status, outcome) VALUES (?, ?, ?, ?)', now(), path.split('?')[0].slice(0, 200), status, outcome);
    this.sql.exec('DELETE FROM log WHERE seq <= (SELECT MAX(seq) FROM log) - ?', LOG_KEEP);
  }

  private queueCount(): number {
    return this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM queue').one().n;
  }

  private expireQueued(t: number) {
    this.sql.exec('DELETE FROM queue WHERE created_at <= ?', t - QUEUE_TTL);
  }

  private async scheduleQueueAlarm() {
    const { oldest, inflight } = this.sql.exec<{ oldest: number | null; inflight: number | null }>(
      'SELECT MIN(created_at) AS oldest, MIN(inflight_at) AS inflight FROM queue',
    ).one();
    if (oldest === null) return;
    const expiry = oldest + QUEUE_TTL;
    await this.ctx.storage.setAlarm(inflight === null ? expiry : Math.min(expiry, inflight + INFLIGHT_TIMEOUT));
  }

  private today() {
    return new Date().toISOString().slice(0, 10);
  }
  private usedToday(): number {
    return this.sql.exec<{ count: number }>('SELECT count FROM usage WHERE day = ?', this.today()).toArray()[0]?.count ?? 0;
  }

  async fetch(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    const device = req.headers.get('x-relay-device');
    switch (path) {
      case '/__activate':
        // 新设备接管这个地址：旧设备的隧道断开
        this.closeTunnels(4001, 'replaced');
        this.setMeta('hostname', req.headers.get('x-relay-hostname') ?? '');
        this.setMeta('device', device ?? '');
        this.setMeta('status', 'active');
        return json({ ok: true });
      case '/__detach':
        if (device && this.meta('device') !== device) return json({ ok: true });
        this.setMeta('status', 'detached');
        this.closeTunnels(4001, 'logged-out');
        this.sql.exec('DELETE FROM queue');
        return json({ ok: true });
      case '/__suspend':
        this.setMeta('status', 'suspended');
        this.closeTunnels(4003, 'suspended');
        this.sql.exec('DELETE FROM queue');
        return json({ ok: true });
      case '/__tunnel':
        return this.acceptTunnel(req);
      case '/__hook':
        return this.handleHook((await req.json()) as HookPayload);
    }
    return json({ error: 'not found' }, 404);
  }

  private acceptTunnel(req: Request): Response {
    if (this.meta('status') !== 'active' || this.meta('device') !== req.headers.get('x-relay-device')) {
      return json({ error: '设备已移除' }, 401);
    }
    this.closeTunnels(4000, 'replaced');
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server, ['tunnel']);
    server.send(JSON.stringify({
      type: 'welcome',
      v: PROTOCOL_VERSION,
      hostname: this.meta('hostname'),
      publicUrl: req.headers.get('x-relay-public-url'),
      limits: { daily: DAILY_LIMIT, perMinute: MINUTE_LIMIT, queueMax: QUEUE_MAX, queueHours: QUEUE_TTL / 3600_000 },
    }));
    return new Response(null, { status: 101, webSocket: client });
  }

  private async handleHook(p: HookPayload): Promise<Response> {
    const status = this.meta('status');
    if (status === 'suspended') return json({ error: '这个地址已被停用' }, 451);
    if (status !== 'active') return json({ error: 'not found' }, 404);

    const t = now();
    if (t - this.minute.start >= 60_000) this.minute = { start: t - (t % 60_000), count: 0 };
    if (this.minute.count >= MINUTE_LIMIT || this.usedToday() >= DAILY_LIMIT) {
      this.log(p.path, 429, 'limited');
      return json({ error: '回调太频繁，已达到额度上限' }, 429);
    }
    this.minute.count++;
    this.sql.exec('INSERT INTO usage (day, count) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET count = count + 1', this.today());
    this.sql.exec('DELETE FROM usage WHERE day < ?', new Date(t - 7 * 86400_000).toISOString().slice(0, 10));

    const ws = this.tunnel();
    // 离线，或者还有没补发完的：排到队尾，保证顺序
    if (!ws || this.queueCount() > 0) return this.enqueue(p);

    const res = await this.sendLive(ws, p);
    if (!res || res.unavailable) return this.enqueue(p);
    this.log(p.path, res.status, 'delivered');
    return this.toResponse(res);
  }

  private sendLive(ws: WebSocket, p: HookPayload): Promise<DeviceRes | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(p.id);
        resolve(null);
      }, LIVE_TIMEOUT);
      this.pending.set(p.id, (r) => {
        clearTimeout(timer);
        this.pending.delete(p.id);
        resolve(r);
      });
      try {
        ws.send(JSON.stringify({ type: 'req', replay: false, ...p }));
      } catch {
        this.pending.get(p.id)?.(null);
      }
    });
  }

  private async enqueue(p: HookPayload): Promise<Response> {
    const t = now();
    this.expireQueued(t);
    if (this.sql.exec('SELECT 1 FROM queue WHERE id = ?', p.id).toArray().length) return queuedResponse();
    if (this.queueCount() >= QUEUE_MAX) {
      this.log(p.path, 503, 'full');
      return json({ error: '暂存已满，请稍后重试' }, 503);
    }
    this.sql.exec('INSERT INTO queue (id, created_at, attempts, payload) VALUES (?, ?, 0, ?)', p.id, t, JSON.stringify(p));
    this.log(p.path, 202, 'queued');
    this.flushNext();
    await this.scheduleQueueAlarm();
    return queuedResponse();
  }

  /** 补发：一次只发一条，收到结果再发下一条，保证顺序 */
  private flushNext() {
    const ws = this.tunnel();
    if (!ws || this.meta('paused') === '1') return;
    const t = now();
    this.expireQueued(t);
    const busy = this.sql.exec('SELECT 1 FROM queue WHERE inflight_at IS NOT NULL AND inflight_at > ?', t - INFLIGHT_TIMEOUT).toArray().length;
    if (busy) return;
    const row = this.sql.exec<{ id: string; payload: string }>('SELECT id, payload FROM queue ORDER BY seq LIMIT 1').toArray()[0];
    if (!row) return;
    this.sql.exec('UPDATE queue SET inflight_at = ? WHERE id = ?', t, row.id);
    try {
      ws.send(JSON.stringify({ type: 'req', replay: true, ...(JSON.parse(row.payload) as HookPayload) }));
    } catch {
      this.sql.exec('UPDATE queue SET inflight_at = NULL WHERE id = ?', row.id);
      return;
    }
  }

  /** 补发的结果：2xx 完成、4xx 丢弃（密钥改了、任务删了），5xx 留着重试，最多 5 次 */
  private settleQueued(id: string, status: number) {
    const row = this.sql.exec<{ attempts: number; payload: string }>('SELECT attempts, payload FROM queue WHERE id = ?', id).toArray()[0];
    if (!row) return;
    const path = (JSON.parse(row.payload) as HookPayload).path;
    if (status >= 200 && status < 300) {
      this.sql.exec('DELETE FROM queue WHERE id = ?', id);
      this.log(path, status, 'replayed');
    } else if (status >= 400 && status < 500) {
      this.sql.exec('DELETE FROM queue WHERE id = ?', id);
      this.log(path, status, 'rejected');
    } else if (row.attempts + 1 >= MAX_ATTEMPTS) {
      this.sql.exec('DELETE FROM queue WHERE id = ?', id);
      this.log(path, status, 'dropped');
    } else {
      this.sql.exec('UPDATE queue SET attempts = attempts + 1, inflight_at = NULL WHERE id = ?', id);
    }
  }

  async alarm() {
    const t = now();
    this.expireQueued(t);
    for (const r of this.sql.exec<{ id: string }>('SELECT id FROM queue WHERE inflight_at IS NOT NULL AND inflight_at <= ?', t - INFLIGHT_TIMEOUT).toArray()) {
      this.settleQueued(r.id, 504);
    }
    this.flushNext();
    await this.scheduleQueueAlarm();
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    if (typeof data !== 'string' || data.length > 2 * 1024 * 1024) return;
    let msg: any;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    switch (msg?.type) {
      case 'res': {
        if (typeof msg.id !== 'string') return;
        if (msg.unavailable === true) {
          // 本机 Niuma Bot 没开：这条留着（不算重试次数），暂停补发，等设备发 ready
          this.setMeta('paused', '1');
          this.sql.exec('UPDATE queue SET inflight_at = NULL WHERE id = ?', msg.id);
          this.pending.get(msg.id)?.({ type: 'res', id: msg.id, status: 503, unavailable: true });
          return;
        }
        const res: DeviceRes = { type: 'res', id: msg.id, status: clampStatus(msg.status), bodyB64: typeof msg.bodyB64 === 'string' ? msg.bodyB64 : '' };
        const waiter = this.pending.get(res.id);
        if (waiter) waiter(res);
        // 补发的结果，或者实时转发超时后才回来的结果（那条已经进了队列）
        this.settleQueued(res.id, res.status);
        this.flushNext();
        await this.scheduleQueueAlarm();
        return;
      }
      case 'ready':
        this.setMeta('paused', '0');
        this.flushNext();
        await this.scheduleQueueAlarm();
        return;
      case 'stats':
        ws.send(JSON.stringify({
          type: 'stats',
          held: this.queueCount(),
          today: this.usedToday(),
          dailyLimit: DAILY_LIMIT,
          recent: this.sql.exec('SELECT at, path, status, outcome FROM log ORDER BY seq DESC LIMIT 20').toArray(),
        }));
        return;
      case 'hb': {
        const last = Number(this.meta('seenWrittenAt') ?? 0);
        if (now() - last > SEEN_WRITE_EVERY) {
          this.setMeta('seenWrittenAt', String(now()));
          await this.env.DB.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').bind(now(), this.meta('device')).run();
        }
        return;
      }
    }
  }

  async webSocketClose() {
    // 隧道断了：等着结果的实时请求马上转成暂存
    for (const resolve of [...this.pending.values()]) resolve(null);
  }

  async webSocketError() {
    await this.webSocketClose();
  }

  private toResponse(r: DeviceRes): Response {
    let body: Uint8Array<ArrayBuffer> = new Uint8Array();
    try {
      body = b64ToBytes(r.bodyB64 ?? '');
    } catch { /* 当成空响应 */ }
    if (body.length > RESPONSE_MAX) body = body.slice(0, RESPONSE_MAX);
    return new Response(body, {
      status: r.status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'content-security-policy': 'sandbox',
        'cache-control': 'no-store',
      },
    });
  }
}

function clampStatus(s: unknown): number {
  const n = Number(s);
  return Number.isInteger(n) && n >= 200 && n <= 599 ? n : 502;
}

