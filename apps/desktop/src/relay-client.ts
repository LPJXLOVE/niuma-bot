/**
 * 外网回调（Niuma Relay）在桌面端的状态管理：登录配对、设备密钥保存、隧道启停、
 * 把分到的地址写进本机服务器的数据目录（relay/public-url.json，服务器端见 apps/server/src/lib/relay-public-url.ts）。
 * 只在连着本机 NiumaBot 时可用。设计稿：docs/design/niuma-relay.md §0.5
 */
import { safeStorage, shell } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  generateDeviceKey, logoutDevice, pollPair, registerDevice, RelayTunnel, startPair,
  type TunnelActivity, type TunnelState, type TunnelStats,
} from './relay-tunnel.js';

/** 正式地址；开发、测试时用环境变量 NIUMA_RELAY_ORIGIN 指向本地 wrangler dev */
export const RELAY_ORIGIN = (process.env.NIUMA_RELAY_ORIGIN || 'https://relay.niumabots.com').replace(/\/+$/, '');

export interface LocalTarget {
  /** 本机 API，如 http://127.0.0.1:4000 */
  apiBase: string;
  /** 带原始本机主机名（如 http://localhost:4000）的 API 地址，供桌面端携带登录态同步 */
  sessionApiBase?: string;
  /** 本机服务器的数据目录（写 relay/public-url.json） */
  dataDir: string | null;
}

export type RelayUiState =
  | { phase: 'unavailable'; reason: 'not-local' | 'not-configured' }
  | { phase: 'signed-out'; notice?: string }
  | { phase: 'waiting-login'; loginUrl: string }
  | { phase: 'choose-address'; email: string; hostnames: { name: string; inUseBy: string | null }[] }
  | { phase: 'on'; email: string; publicUrl: string; tunnel: TunnelState['state']; error?: string };

interface Saved {
  origin: string;
  deviceId: string;
  hostname: string;
  publicUrl: string;
  email: string;
  /** 设备私钥：能用系统钥匙串加密时存密文（keyEnc），否则存明文（keyPlain，文件权限 600） */
  keyEnc?: string;
  keyPlain?: string;
}

const POLL_EVERY = 2000;

export class RelayClient {
  private saved: Saved | null = null;
  private tunnel: RelayTunnel | null = null;
  private pending: {
    pairSecret: string;
    email: string;
    timer: NodeJS.Timeout | null;
    polling: boolean;
    registering: boolean;
    tick: (() => Promise<void>) | null;
  } | null = null;
  private state: RelayUiState = { phase: 'signed-out' };
  private lastSyncedRemote: string | null = null;
  private syncingRemoteKey: string | null = null;
  private remoteSyncSeq = 0;

  constructor(private opts: {
    userDataDir: string;
    localTarget: () => LocalTarget | null;
    syncRemotePublicUrl?: (apiBase: string, url: string | null) => Promise<boolean>;
    onState: (s: RelayUiState) => void;
    onActivity?: (a: TunnelActivity) => void;
  }) {}

  private get file() {
    return path.join(this.opts.userDataDir, 'relay.json');
  }

  init() {
    try {
      this.saved = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Saved;
    } catch {
      this.saved = null;
    }
    if (this.saved && this.saved.origin !== RELAY_ORIGIN) this.saved = null;
    if (this.saved) {
      this.syncPublicUrl();
      this.startTunnel();
    }
    this.refresh();
  }

  /** 确保本机服务器数据目录里的 relay/public-url.json 与当前已保存地址一致 */
  syncPublicUrl() {
    if (this.saved) this.writePublicUrl(this.saved.publicUrl);
  }

  getState(): RelayUiState {
    if (!RELAY_ORIGIN) return { phase: 'unavailable', reason: 'not-configured' };
    if (!this.opts.localTarget()) return { phase: 'unavailable', reason: 'not-local' };
    if (this.saved) this.syncPublicUrl();
    return this.state;
  }

  private set(s: RelayUiState) {
    this.state = s;
    this.opts.onState(this.getState());
  }

  private refresh(notice?: string) {
    if (this.saved) {
      const t = this.tunnel?.state;
      this.set({
        phase: 'on',
        email: this.saved.email,
        publicUrl: this.saved.publicUrl,
        tunnel: t?.state ?? 'stopped',
        ...(t?.state === 'offline' ? { error: t.error } : {}),
      });
    } else if (!this.pending) {
      this.set({ phase: 'signed-out', ...(notice ? { notice } : {}) });
    }
  }

  /** 窗口回到前台或页面重新查询状态时立刻轮询一次，避免等下一轮定时器 */
  pollNow() {
    const pending = this.pending;
    if (!pending || !pending.pairSecret || !pending.tick || pending.polling || pending.registering) return;
    if (this.state.phase !== 'waiting-login') return;
    if (pending.timer) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    void pending.tick();
  }

  /** 第一步：打开浏览器登录，轮询等用户授权 */
  async login(): Promise<{ ok: boolean; error?: string }> {
    if (this.getState().phase === 'unavailable') return { ok: false, error: '请在桌面端连接本机 NiumaBot 后开启' };
    if (this.saved) {
      this.refresh();
      return { ok: true };
    }
    if (this.pending) {
      this.opts.onState(this.getState());
      this.pollNow();
      return { ok: true };
    }
    const pending = {
      pairSecret: '',
      email: '',
      timer: null as NodeJS.Timeout | null,
      polling: false,
      registering: false,
      tick: null as (() => Promise<void>) | null,
    };
    this.pending = pending;
    try {
      const p = await startPair(RELAY_ORIGIN, os.hostname().replace(/\.local$/, '') || '我的电脑', process.platform);
      if (this.pending !== pending) return { ok: true };
      pending.pairSecret = p.pairSecret;
      const deadline = Date.now() + p.expiresIn * 1000;
      this.set({ phase: 'waiting-login', loginUrl: p.loginUrl });
      const tick = async () => {
        if (this.pending !== pending || pending.polling || pending.registering) return;
        pending.polling = true;
        pending.timer = null;
        let expired = false;
        try {
          const r = await pollPair(RELAY_ORIGIN, pending.pairSecret);
          if (this.pending !== pending) return;
          if (r.status === 'approved') {
            pending.email = r.email ?? '';
            const choices = r.hostnames ?? [];
            if (choices.length) this.set({ phase: 'choose-address', email: pending.email, hostnames: choices });
            else await this.finish(null);
            return;
          }
          expired = r.status === 'expired';
        } catch (error) {
          console.warn('[relay] pollPair failed:', error instanceof Error ? error.message : String(error));
          // 中转已删除或使用了配对时返回 404，网络抖动则继续重试直到超时。
          expired = error instanceof Error && 'status' in error && error.status === 404;
        } finally {
          pending.polling = false;
        }
        if (this.pending !== pending) return;
        if (expired || Date.now() >= deadline) {
          this.pending = null;
          this.refresh('登录已过期，请重新开启');
          return;
        }
        pending.timer = setTimeout(tick, POLL_EVERY);
      };
      pending.tick = tick;
      void tick();
      // 系统浏览器启动缓慢或失败时，仍可用页面上的链接授权。
      void shell.openExternal(p.loginUrl).catch(() => {});
      return { ok: true };
    } catch (e: any) {
      if (this.pending !== pending) return { ok: true };
      this.pending = null;
      this.refresh();
      return { ok: false, error: e?.message ?? '连不上外网回调服务' };
    }
  }

  /** 第二步（账号下已有地址时）：沿用原来的地址，或者用新地址 */
  async choose(reuseHostname: string | null): Promise<{ ok: boolean; error?: string }> {
    if (!this.pending || this.state.phase !== 'choose-address') return { ok: false, error: '登录已过期，请重新开启' };
    return this.finish(reuseHostname);
  }

  cancelLogin() {
    if (!this.pending || this.pending.registering) return;
    if (this.pending.timer) clearTimeout(this.pending.timer);
    this.pending = null;
    this.refresh();
  }

  private async finish(reuseHostname: string | null): Promise<{ ok: boolean; error?: string }> {
    const pending = this.pending;
    if (!pending) return { ok: false, error: '登录已过期，请重新开启' };
    if (pending.registering) return { ok: false, error: '正在开启，请稍候' };
    pending.registering = true;
    try {
      const key = generateDeviceKey();
      const name = os.hostname().replace(/\.local$/, '') || '我的电脑';
      const reg = await registerDevice(RELAY_ORIGIN, {
        pairSecret: pending.pairSecret, publicKey: key.publicKeyB64, name, platform: process.platform,
        ...(reuseHostname ? { reuseHostname } : {}),
      });
      const saved: Saved = { origin: RELAY_ORIGIN, deviceId: reg.deviceId, hostname: reg.hostname, publicUrl: reg.publicUrl, email: pending.email };
      if (safeStorage.isEncryptionAvailable()) saved.keyEnc = safeStorage.encryptString(key.privatePem).toString('base64');
      else saved.keyPlain = key.privatePem;
      fs.mkdirSync(this.opts.userDataDir, { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(saved, null, 2), { mode: 0o600 });
      this.saved = saved;
      this.pending = null;
      this.writePublicUrl(saved.publicUrl);
      this.startTunnel();
      this.refresh();
      return { ok: true };
    } catch (e: any) {
      this.pending = null;
      this.refresh(e?.message ?? '开启失败，请重试');
      return { ok: false, error: e?.message ?? '开启失败，请重试' };
    }
  }

  /** 退出登录：这台电脑的地址失效（账号保留 30 天，重新登录可以沿用） */
  async logout(): Promise<{ ok: boolean; error?: string }> {
    const saved = this.saved;
    if (!saved) return { ok: true };
    const pem = this.privatePem(saved);
    if (pem) {
      try {
        await logoutDevice(RELAY_ORIGIN, saved.deviceId, pem);
      } catch (e: any) {
        // 401：中转那边已经移除了这台设备，本地照常清掉；其它错误（断网）让用户稍后再试
        if (e?.status !== 401) return { ok: false, error: e?.message ?? '退出失败，请检查网络后重试' };
      }
    }
    this.clearLocal();
    this.refresh();
    return { ok: true };
  }

  async stats(): Promise<TunnelStats | null> {
    return this.tunnel ? this.tunnel.stats() : null;
  }

  dispose() {
    this.tunnel?.stop();
    this.tunnel = null;
    this.cancelLogin();
  }

  private clearLocal() {
    this.tunnel?.stop();
    this.tunnel = null;
    this.saved = null;
    fs.rmSync(this.file, { force: true });
    this.writePublicUrl(null);
  }

  private privatePem(s: Saved): string | null {
    try {
      if (s.keyEnc) return safeStorage.decryptString(Buffer.from(s.keyEnc, 'base64'));
      return s.keyPlain ?? null;
    } catch {
      return null;
    }
  }

  private startTunnel() {
    const s = this.saved;
    if (!s) return;
    const pem = this.privatePem(s);
    if (!pem) {
      this.clearLocal();
      this.refresh('设备密钥读取失败，请重新开启');
      return;
    }
    this.tunnel?.stop();
    this.tunnel = new RelayTunnel({
      relayOrigin: RELAY_ORIGIN,
      deviceId: s.deviceId,
      privatePem: pem,
      apiBase: () => this.opts.localTarget()?.apiBase ?? null,
      onState: (st) => {
        if (st.state === 'revoked') {
          this.clearLocal();
          this.refresh('这台电脑已在别处退出，请重新开启');
          return;
        }
        if (st.state === 'suspended') {
          this.clearLocal();
          this.refresh('这个地址已被停用');
          return;
        }
        if (st.state === 'online') this.syncPublicUrl();
        this.refresh();
      },
      onActivity: this.opts.onActivity,
    });
    this.tunnel.start();
  }

  /** 本机服务器从这个文件读 Webhook 的公网地址；null = 删除。拿不到 dataDir 时通过本机 API 同步 */
  private writePublicUrl(url: string | null) {
    const target = this.opts.localTarget();
    if (!target) return;
    const dir = target.dataDir;
    if (dir) {
      const file = path.join(dir, 'relay', 'public-url.json');
      try {
        if (url) {
          const content = JSON.stringify({ url });
          try {
            if (fs.readFileSync(file, 'utf8') === content) return;
          } catch {
            // 文件不存在或不可读，下面重新写入
          }
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, content);
        } else {
          fs.rmSync(file, { force: true });
        }
        return;
      } catch { /* 写不了就退回到本机 API 同步 */ }
    }
    const syncRemote = this.opts.syncRemotePublicUrl;
    const apiBase = target.sessionApiBase || target.apiBase;
    if (!syncRemote || !apiBase) return;
    const key = `${apiBase}|${url ?? ''}`;
    if (this.lastSyncedRemote === key || this.syncingRemoteKey === key) return;
    const seq = ++this.remoteSyncSeq;
    this.syncingRemoteKey = key;
    void syncRemote(apiBase, url).then((ok) => {
      if (this.syncingRemoteKey === key) this.syncingRemoteKey = null;
      if (ok && seq === this.remoteSyncSeq) this.lastSyncedRemote = key;
    }).catch(() => {
      if (this.syncingRemoteKey === key) this.syncingRemoteKey = null;
    });
  }
}
