import { session } from 'electron';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { tlsTrustForHost } from './trusted-chain.js';
import type { NodeBridgeConfig } from './config.js';

export type LocalAgentCli = 'codex' | 'claude-code' | 'antigravity';
export type NodeConnectionState = 'disabled' | 'connecting' | 'connected' | 'error';

export interface NodeActivityEntry {
  ts: number;
  method: string;
  summary: string;
  ok: boolean;
  error?: string;
}

export interface NodeBridgeStatus {
  state: NodeConnectionState;
  nodeId: string | null;
  serverUrl: string | null;
  error: string | null;
  agents: LocalAgentCli[];
  connectedAt: number | null;
}

const MAX_ACTIVITY = 100;
const MAX_READ_BYTES = 200 * 1024;
const MAX_OUTPUT_CHARS = 80_000;

function enrichedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: '0' };
  if (process.platform === 'darwin' || process.platform === 'linux') {
    const home = os.homedir();
    const extra = [
      '/opt/homebrew/bin',
      '/usr/local/bin',
      `${home}/.local/bin`,
      `${home}/.volta/bin`,
      `${home}/.nodenv/shims`,
      `${home}/.npm-global/bin`,
    ];
    const current = (env.PATH ?? '').split(':').filter(Boolean);
    env.PATH = Array.from(new Set([...extra, ...current])).join(':');
  }
  return env;
}

function commandExists(cmd: string): boolean {
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', [cmd], {
      env: enrichedEnv(),
      stdio: 'ignore',
      timeout: 2500,
    });
    return true;
  } catch {
    return false;
  }
}

export function detectLocalAgents(): LocalAgentCli[] {
  const found: LocalAgentCli[] = [];
  if (commandExists('codex')) found.push('codex');
  if (commandExists('claude')) found.push('claude-code');
  if (commandExists('agy')) found.push('antigravity');
  return found;
}

/** 严格校验目标路径必须位于用户显式授权的目录白名单内（防 .. 与软链接越界） */
function resolveAuthorizedPath(rawPath: string, allowedRoots: string[], allowNonExistentLeaf = false): string {
  if (!allowedRoots.length) {
    throw new Error('桌面端尚未授权任何本机目录，请先在桌面端「本机节点桥接」中添加授权目录');
  }
  const expanded = rawPath.startsWith('~/') ? path.join(os.homedir(), rawPath.slice(2)) : rawPath;
  const resolved = path.resolve(expanded);

  let realTarget: string;
  if (fs.existsSync(resolved)) {
    realTarget = fs.realpathSync(resolved);
  } else if (allowNonExistentLeaf) {
    // 写入新文件时，逐级向上找到最近的已存在父目录做 realpath 校验
    let cursor = path.dirname(resolved);
    const tail: string[] = [path.basename(resolved)];
    while (!fs.existsSync(cursor)) {
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      tail.unshift(path.basename(cursor));
      cursor = parent;
    }
    const realParent = fs.existsSync(cursor) ? fs.realpathSync(cursor) : cursor;
    realTarget = path.join(realParent, ...tail);
  } else {
    throw new Error(`路径不存在：${rawPath}`);
  }

  for (const root of allowedRoots) {
    if (!fs.existsSync(root)) continue;
    const realRoot = fs.realpathSync(root);
    if (realTarget === realRoot || realTarget.startsWith(realRoot + path.sep)) {
      return realTarget;
    }
  }
  throw new Error(`路径「${rawPath}」不在桌面端已授权目录内，已拒绝访问`);
}

function runCommand(cmd: string, args: string[], cwd: string, timeoutMs: number): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env: enrichedEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 2000);
    }, timeoutMs);

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk.slice(0, MAX_OUTPUT_CHARS - stdout.length);
    });
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < MAX_OUTPUT_CHARS) stderr += chunk.slice(0, MAX_OUTPUT_CHARS - stderr.length);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, stdout, stderr, timedOut });
    });
  });
}

export class DesktopNodeClient {
  private ws: WebSocket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectDelay = 3000;
  private disposed = false;
  private config: NodeBridgeConfig;
  private resolveApiBase: () => Promise<string | null>;
  private onStatusChange: (status: NodeBridgeStatus) => void;
  private onActivity: (entry: NodeActivityEntry) => void;
  private activities: NodeActivityEntry[] = [];
  private status: NodeBridgeStatus;

  constructor(opts: {
    config: NodeBridgeConfig;
    resolveApiBase: () => Promise<string | null>;
    onStatusChange: (status: NodeBridgeStatus) => void;
    onActivity: (entry: NodeActivityEntry) => void;
  }) {
    this.config = opts.config;
    this.resolveApiBase = opts.resolveApiBase;
    this.onStatusChange = opts.onStatusChange;
    this.onActivity = opts.onActivity;
    this.status = {
      state: opts.config.enabled ? 'connecting' : 'disabled',
      nodeId: null,
      serverUrl: null,
      error: null,
      agents: detectLocalAgents(),
      connectedAt: null,
    };
  }

  getStatus(): NodeBridgeStatus {
    return { ...this.status };
  }

  getActivities(): NodeActivityEntry[] {
    return [...this.activities];
  }

  clearActivities() {
    this.activities = [];
  }

  private setStatus(patch: Partial<NodeBridgeStatus>) {
    this.status = { ...this.status, ...patch };
    this.onStatusChange(this.getStatus());
  }

  private recordActivity(method: string, summary: string, ok: boolean, error?: string) {
    const entry: NodeActivityEntry = { ts: Date.now(), method, summary, ok, ...(error ? { error } : {}) };
    this.activities.unshift(entry);
    if (this.activities.length > MAX_ACTIVITY) this.activities.pop();
    this.onActivity(entry);
  }

  updateConfig(next: NodeBridgeConfig) {
    const wasEnabled = this.config.enabled;
    this.config = next;
    if (!next.enabled) {
      this.disconnect();
      this.setStatus({ state: 'disabled', nodeId: null, error: null, connectedAt: null });
      return;
    }
    if (!wasEnabled || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      void this.connect();
      return;
    }
    // 已在线时热更新能力与授权目录，无需断线重连
    this.ws.send(JSON.stringify({
      type: 'capabilities',
      name: this.config.deviceName,
      allowedRoots: this.config.allowedRoots,
      allowWrite: this.config.allowWrite,
      allowShell: this.config.allowShell,
      allowAgents: this.config.allowAgents,
      agents: this.status.agents,
    }));
  }

  reconnectNow() {
    if (!this.config.enabled) return;
    this.disconnect();
    this.reconnectDelay = 3000;
    void this.connect();
  }

  disconnect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  dispose() {
    this.disposed = true;
    this.disconnect();
  }

  private scheduleReconnect() {
    if (this.disposed || !this.config.enabled) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, this.reconnectDelay);
    this.reconnectDelay = Math.min(30_000, Math.round(this.reconnectDelay * 1.5));
  }

  async connect(): Promise<void> {
    if (this.disposed || !this.config.enabled) return;
    this.disconnect();
    this.setStatus({ state: 'connecting', error: null });

    const apiBase = await this.resolveApiBase();
    if (!apiBase) {
      this.setStatus({ state: 'error', error: '无法连接 Niuma Bot 服务器，稍后自动重试', serverUrl: null });
      this.scheduleReconnect();
      return;
    }

    // 复用主窗口已登录的 Cookie
    const cookies = await session.defaultSession.cookies.get({ url: apiBase }).catch(() => []);
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    if (!cookieHeader) {
      this.setStatus({ state: 'error', serverUrl: apiBase, error: '尚未登录 Niuma Bot，请先在主窗口登录后自动重连' });
      this.scheduleReconnect();
      return;
    }

    const wsUrl = `${apiBase.replace(/^http/, 'ws')}/api/nodes/ws`;
    // 公司内部 CA 的服务器：复用 Chromium 已验证通过的证书链（Node 自己看不到系统证书）
    let trust: ReturnType<typeof tlsTrustForHost>;
    try {
      trust = wsUrl.startsWith('wss:') ? tlsTrustForHost(new URL(wsUrl).hostname) : undefined;
    } catch {
      trust = undefined;
    }
    const ws = new WebSocket(wsUrl, {
      headers: { cookie: cookieHeader },
      handshakeTimeout: 10_000,
      ...(trust ?? {}),
    });
    this.ws = ws;

    ws.on('open', () => {
      this.reconnectDelay = 3000;
      const agents = detectLocalAgents();
      this.setStatus({ agents, serverUrl: apiBase });
      ws.send(JSON.stringify({
        type: 'hello',
        name: this.config.deviceName,
        platform: process.platform,
        hostname: os.hostname(),
        allowedRoots: this.config.allowedRoots,
        allowWrite: this.config.allowWrite,
        allowShell: this.config.allowShell,
        allowAgents: this.config.allowAgents,
        agents,
      }));
    });

    ws.on('message', (raw) => {
      let msg: any;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (msg.type === 'welcome') {
        this.setStatus({ state: 'connected', nodeId: msg.nodeId, connectedAt: Date.now(), error: null });
        this.heartbeatTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'heartbeat', ts: Date.now() }));
          }
        }, 15_000);
        return;
      }
      if (msg.type === 'req' && msg.payload) {
        void this.handleRpc(ws, msg.payload);
      }
    });

    ws.on('unexpected-response', (_req, res) => {
      const code = res.statusCode ?? 0;
      const err = code === 401 ? '登录态未就绪或已过期，请先在主窗口登录' : `握手失败（HTTP ${code}）`;
      this.setStatus({ state: 'error', nodeId: null, error: err, connectedAt: null });
      this.scheduleReconnect();
    });

    ws.on('error', (err) => {
      this.setStatus({ state: 'error', nodeId: null, error: err.message, connectedAt: null });
    });

    ws.on('close', () => {
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      if (this.ws === ws) this.ws = null;
      if (this.config.enabled && !this.disposed) {
        if (this.status.state === 'connected') {
          this.setStatus({ state: 'connecting', nodeId: null, error: '连接已断开，正在重连…', connectedAt: null });
        }
        this.scheduleReconnect();
      }
    });
  }

  private async handleRpc(ws: WebSocket, req: { callId: string; method: string; params: Record<string, any> }) {
    const { callId, method, params } = req;
    const summary = method === 'bash'
      ? String(params?.command ?? '').slice(0, 80)
      : method === 'agent_task'
        ? `${params?.agent}: ${String(params?.prompt ?? '').slice(0, 60)}`
        : String(params?.path ?? '');

    try {
      const result = await this.executeMethod(method, params ?? {});
      this.recordActivity(method, summary, true);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'res', callId, ok: true, result }));
      }
    } catch (err: any) {
      const msg = err?.message ?? '执行失败';
      this.recordActivity(method, summary, false, msg);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'res', callId, ok: false, error: msg }));
      }
    }
  }

  private async executeMethod(method: string, params: Record<string, any>): Promise<unknown> {
    if (method === 'list_files') {
      const target = resolveAuthorizedPath(String(params.path ?? ''), this.config.allowedRoots);
      const entries = fs.readdirSync(target, { withFileTypes: true }).slice(0, 200).map((d) => ({
        name: d.name,
        type: d.isDirectory() ? 'dir' : d.isSymbolicLink() ? 'symlink' : 'file',
      }));
      return { path: target, entries };
    }

    if (method === 'read_file') {
      const target = resolveAuthorizedPath(String(params.path ?? ''), this.config.allowedRoots);
      const stat = fs.statSync(target);
      if (stat.isDirectory()) throw new Error('目标是目录，请使用 local_list_files');
      const fd = fs.openSync(target, 'r');
      try {
        const buf = Buffer.alloc(Math.min(stat.size, MAX_READ_BYTES));
        fs.readSync(fd, buf, 0, buf.length, 0);
        const lines = buf.toString('utf8').split('\n');
        const offset = Math.max(1, Number(params.offset) || 1);
        const limit = Math.min(1000, Math.max(1, Number(params.limit) || 300));
        const slice = lines.slice(offset - 1, offset - 1 + limit);
        return {
          path: target,
          totalLines: lines.length,
          offset,
          truncated: stat.size > MAX_READ_BYTES || offset - 1 + limit < lines.length,
          content: slice.join('\n'),
        };
      } finally {
        fs.closeSync(fd);
      }
    }

    if (method === 'write_file') {
      if (!this.config.allowWrite) {
        throw new Error('桌面端未开启「允许写入本机文件」权限');
      }
      const target = resolveAuthorizedPath(String(params.path ?? ''), this.config.allowedRoots, true);
      const content = String(params.content ?? '');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf8');
      return { ok: true, path: target, bytes: Buffer.byteLength(content, 'utf8') };
    }

    if (method === 'bash') {
      if (!this.config.allowShell) {
        throw new Error('桌面端未开启「允许执行本机命令」权限');
      }
      const cwd = resolveAuthorizedPath(String(params.cwd ?? ''), this.config.allowedRoots);
      const command = String(params.command ?? '').trim();
      if (!command) throw new Error('command 不能为空');
      const timeoutMs = Math.min(300, Math.max(1, Number(params.timeoutSec) || 60)) * 1000;
      const shellCmd = process.platform === 'win32' ? 'cmd.exe' : '/bin/zsh';
      const shellArgs = process.platform === 'win32' ? ['/c', command] : ['-lc', command];
      return runCommand(shellCmd, shellArgs, cwd, timeoutMs);
    }

    if (method === 'agent_task') {
      if (!this.config.allowAgents) {
        throw new Error('桌面端未开启「允许调用本机 Agent」权限');
      }
      const agent = String(params.agent ?? '') as LocalAgentCli;
      if (!this.status.agents.includes(agent)) {
        throw new Error(`本机未检测到 ${agent} CLI（当前可用：${this.status.agents.join(', ') || '无'}）`);
      }
      const cwd = resolveAuthorizedPath(String(params.cwd ?? ''), this.config.allowedRoots);
      const prompt = String(params.prompt ?? '').trim();
      if (!prompt) throw new Error('prompt 不能为空');
      const timeoutMs = Math.min(600, Math.max(10, Number(params.timeoutSec) || 300)) * 1000;

      const cmdMap: Record<LocalAgentCli, { cmd: string; args: string[] }> = {
        codex: { cmd: 'codex', args: ['exec', '--skip-git-repo-check', prompt] },
        'claude-code': { cmd: 'claude', args: ['-p', prompt] },
        antigravity: { cmd: 'agy', args: ['-p', prompt] },
      };
      const spec = cmdMap[agent];
      return runCommand(spec.cmd, spec.args, cwd, timeoutMs);
    }

    throw new Error(`不支持的方法：${method}`);
  }
}
