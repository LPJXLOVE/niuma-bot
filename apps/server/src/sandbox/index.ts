import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Docker from 'dockerode';
import { config } from '../config.js';
import { dataDir } from '../lib/paths.js';
import { redis } from '../lib/redis.js';

/**
 * 一个团队的执行环境（云电脑）。团队里的 Bot 共用同一台：共享工作区和浏览器登录状态，文件和浏览器登录状态都会持久保存；
 * 每个 Bot 又是容器里独立的 Linux 用户，私有目录 /workspace/.bots/<botId> 其他 Bot 读不到（见 sandbox/daemon.mjs）。
 */
export interface Sandbox {
  /** as：以这个 Bot 的身份读（由系统权限决定能不能读）；不带 as 是服务端自己读（用户操作、服务端管理的文件） */
  raw(filePath: string, range?: string, as?: string): Promise<Response>;
  call<T = any>(route: '/exec' | '/exec/kill' | '/cookies' | '/clipboard' | '/screen-record' | '/fs/read' | '/fs/write' | '/fs/list' | '/fs/export-dir' | '/fs/read-dir' | '/fs/trash' | '/fs/untrash' | '/browser' | '/health', body?: unknown, timeoutMs?: number): Promise<T>;
}

class HttpSandbox implements Sandbox {
  constructor(private baseUrl: string, private token: string) {}
  /** 直接取文件原始字节（流式），用于在聊天里显示图片/视频 */
  raw(filePath: string, range?: string, as?: string) {
    return fetch(`${this.baseUrl}/fs/raw?path=${encodeURIComponent(filePath)}${as ? `&as=${encodeURIComponent(as)}` : ''}`, {
      headers: { authorization: `Bearer ${this.token}`, ...(range ? { range } : {}) },
    });
  }
  async call<T>(route: string, body: unknown = {}, timeoutMs = 180_000): Promise<T> {
    const res = await fetch(this.baseUrl + route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = (await res.json()) as any;
    if (!res.ok) throw new Error(json?.error ?? `sandbox HTTP ${res.status}`);
    return json as T;
  }
}

/** 每台云电脑报告的能力（/health）：网络出口、Bot 之间的隔离、删除前备份 */
export interface SandboxCaps { egress: string; isolation: boolean; trash: boolean }
const DEFAULT_CAPS: SandboxCaps = { egress: 'unknown', isolation: false, trash: false };
const SANDBOX_STATE_TTL_SEC = 15 * 60;
const capsRedisKey = (userId: string) => `sandbox:caps:${config.sandboxPrefix}:${userId}`;
const vncRedisKey = (userId: string) => `sandbox:vnc:${config.sandboxPrefix}:${userId}`;

const egressModes = new Map<string, SandboxCaps>();
/** 只有确认强制执行了才算；还没启动、本机驱动、没有 NET_ADMIN 都是 false（审批照旧按命令判断） */
export const sandboxEgressEnforced = (userId: string) => egressModes.get(userId)?.egress === 'enforced';
/** 审批要用的能力；还不知道（云电脑没起来）时全是 false：保守地按命令判断 */
export const sandboxCaps = (userId: string): SandboxCaps => egressModes.get(userId) ?? DEFAULT_CAPS;

/** 跨进程（api / 多 worker）从 Redis 读取并回填沙箱能力，Redis 不可用时静默回退本地缓存 */
export async function loadSandboxCaps(userId: string): Promise<SandboxCaps> {
  const local = egressModes.get(userId);
  if (local) return local;
  try {
    const raw = await redis.get(capsRedisKey(userId));
    if (raw) {
      const parsed = JSON.parse(raw) as SandboxCaps;
      if (parsed && typeof parsed.egress === 'string') {
        egressModes.set(userId, parsed);
        return parsed;
      }
    }
  } catch {}
  return DEFAULT_CAPS;
}

async function waitHealthy(sb: Sandbox, userId?: string) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const h = await sb.call<{ egress?: string; isolation?: boolean; trash?: boolean }>('/health', {}, 2000);
      if (userId) {
        const caps: SandboxCaps = { egress: h?.egress ?? 'off', isolation: h?.isolation === true, trash: h?.trash === true };
        egressModes.set(userId, caps);
        await redis.set(capsRedisKey(userId), JSON.stringify(caps), 'EX', SANDBOX_STATE_TTL_SEC).catch(() => {});
      }
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  throw new Error('执行环境启动超时');
}

// ---------------- Docker 驱动 ----------------
const docker = new Docker();

export interface SandboxStatus {
  driver: 'docker' | 'local';
  ready: boolean;
  /** ok = 可用；docker-unavailable = 连不上 Docker；image-missing = Docker 可用但云电脑镜像还没构建 */
  reason: 'ok' | 'docker-unavailable' | 'image-missing';
  image: string;
  /** 面向用户的说明（不可用时） */
  message?: string;
}

/** 云电脑是否可用：Docker 能连上，并且镜像存在 */
export async function sandboxStatus(): Promise<SandboxStatus> {
  const image = config.sandboxImage;
  if (config.sandboxDriver === 'local') return { driver: 'local', ready: true, reason: 'ok', image: '' };
  try {
    await docker.ping();
  } catch {
    return {
      driver: 'docker',
      ready: false,
      reason: 'docker-unavailable',
      image,
      message: '云电脑需要 Docker，但没有检测到正在运行的 Docker。请安装并启动 Docker（macOS / Windows 可用 Docker Desktop）后重试。',
    };
  }
  try {
    await docker.getImage(image).inspect();
  } catch {
    return {
      driver: 'docker',
      ready: false,
      reason: 'image-missing',
      image,
      message: config.desktop
        ? `云电脑镜像「${image}」还没有构建。请在桌面端的「本机服务托管」页，找到「云电脑」，点击「构建云电脑镜像」。`
        : `云电脑镜像「${image}」不存在。请先构建：npm run sandbox:build（服务器部署版会由 compose 自动构建）。`,
    };
  }
  return { driver: 'docker', ready: true, reason: 'ok', image };
}

/** 镜像结构变化时递增，旧容器会被自动重建（/workspace 数据卷保留） */
const SANDBOX_VERSION = '32';

/** 远程画面（VNC over WebSocket）的连接信息 */
export interface VncTarget { host: string; port: number; password: string }
const vncTargets = new Map<string, VncTarget>();
export async function getVncTarget(userId = 'default'): Promise<VncTarget | null> {
  if (config.sandboxDriver !== 'docker') return null;
  await getSandbox(userId);
  try {
    const raw = await redis.get(vncRedisKey(userId));
    if (raw) {
      const parsed = JSON.parse(raw) as VncTarget;
      if (parsed?.host && parsed?.port && parsed?.password) {
        vncTargets.set(userId, parsed);
        return parsed;
      }
    }
  } catch {}
  return vncTargets.get(userId) ?? null;
}

async function ensureDockerSandbox(userId: string): Promise<Sandbox> {
  const st = await sandboxStatus();
  if (!st.ready) throw Object.assign(new Error(st.message ?? '云电脑不可用'), { statusCode: 503, code: 'sandbox_unavailable', reason: st.reason });
  const name = `${config.sandboxPrefix}-${userId}`;
  const volume = config.sandboxPrefix === 'openbot-sandbox' ? `openbot-ws-${userId}` : `${config.sandboxPrefix}-ws-${userId}`;
  // Worker/API 自己也在容器里时：云电脑加入同一个网络，用容器名访问，不映射端口
  const net = config.sandboxNetwork;
  let container = docker.getContainer(name);
  let info = await container.inspect().catch(() => null);
  // 版本号变了，或者镜像重建/拉取过（桌面端更新后重建镜像、服务器拉了新标签）：旧容器还是老镜像，删掉重建（/workspace 数据卷保留）
  const imageId = (await docker.getImage(config.sandboxImage).inspect().catch(() => null))?.Id;
  if (info && (info.Config.Labels['openbot.version'] !== SANDBOX_VERSION || (imageId && info.Image !== imageId))) {
    await container.remove({ force: true });
    info = null;
  }
  if (!info) {
    const token = randomBytes(24).toString('hex');
    container = await docker.createContainer({
      name,
      Image: config.sandboxImage,
      Env: [`SANDBOX_TOKEN=${token}`],
      Labels: { 'openbot.user': userId, 'openbot.token': token, 'openbot.version': SANDBOX_VERSION },
      ExposedPorts: { '7070/tcp': {}, '6080/tcp': {} },
      HostConfig: {
        ...(net
          ? { NetworkMode: net }
          : { PortBindings: { '7070/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }], '6080/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }] } }),
        Binds: [`${volume}:/workspace`],
        Memory: config.sandboxMemoryMb * 1024 ** 2,
        NanoCpus: Math.round(config.sandboxCpus * 1e9),
        PidsLimit: config.sandboxPidsLimit,
        RestartPolicy: { Name: 'unless-stopped' },
        // 1 号进程用 Docker 自带的 init：回收后台命令留下的僵尸进程（否则会占满 PidsLimit，pgrep 也会看到一堆 <defunct>）
        Init: true,
        ShmSize: config.sandboxShmMb * 1024 ** 2,
        // 只给入口脚本用：以 root 给 Bot 的 uid 装网络出口规则，随即降权并丢掉这个能力（见 sandbox/entry.sh）
        CapAdd: ['NET_ADMIN'],
      },
    });
    info = await container.inspect();
  }
  if (!info.State.Running) {
    await container.start();
    info = await container.inspect();
  }
  const token = info.Config.Labels['openbot.token'];
  let host = '127.0.0.1';
  let port: string | undefined;
  let vncPort: string | undefined;
  if (net) {
    host = name;
    port = '7070';
    vncPort = '6080';
  } else {
    port = info.NetworkSettings.Ports['7070/tcp']?.[0]?.HostPort;
    vncPort = info.NetworkSettings.Ports['6080/tcp']?.[0]?.HostPort;
  }
  if (!port) throw new Error('无法获取执行环境端口');
  if (vncPort) {
    const target: VncTarget = { host, port: Number(vncPort), password: token.slice(0, 8) };
    vncTargets.set(userId, target);
    await redis.set(vncRedisKey(userId), JSON.stringify(target), 'EX', SANDBOX_STATE_TTL_SEC).catch(() => {});
  }
  const sb = new HttpSandbox(`http://${host}:${port}`, token);
  await waitHealthy(sb, userId);
  return sb;
}

// ---------------- 本机驱动（仅开发用，命令直接在宿主机执行） ----------------
const localProcs = new Map<string, ChildProcess>();
const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });

async function ensureLocalSandbox(userId: string): Promise<Sandbox> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const daemon = path.resolve(here, '../../../../sandbox/daemon.mjs');
  const workspace = path.join(dataDir, 'workspace', userId);
  mkdirSync(workspace, { recursive: true });
  const port = await freePort();
  const token = randomBytes(24).toString('hex');
  const child = spawn(process.execPath, [daemon], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', SANDBOX_TOKEN: token, WORKSPACE: workspace, STRICT_ROOT: '1' },
    stdio: 'inherit',
  });
  localProcs.set(userId, child);
  child.on('exit', () => {
    localProcs.delete(userId);
    cache.delete(userId);
  });
  const sb = new HttpSandbox(`http://127.0.0.1:${port}`, token);
  await waitHealthy(sb, userId);
  return sb;
}

process.on('exit', () => localProcs.forEach((p) => p.kill()));

const cache = new Map<string, Promise<Sandbox>>();

export function getSandbox(userId = 'default'): Promise<Sandbox> {
  let p = cache.get(userId);
  if (!p) {
    p = (config.sandboxDriver === 'local' ? ensureLocalSandbox(userId) : ensureDockerSandbox(userId)).then((sb) => {
      // 这个团队从此固定用云电脑（见 lib/workspace.ts：之后云电脑连不上就报离线，不再悄悄换到本机）
      import('../lib/workspace.js').then((w) => w.markTeamCloud(userId)).catch(() => {});
      return sb;
    }).catch((e) => {
      cache.delete(userId);
      throw e;
    });
    cache.set(userId, p);
  }
  return p;
}

/** 带一次自动重连的调用：容器被重启/删除后自动重新拉起 */
export async function sandboxCall<T = any>(userId: string, route: Parameters<Sandbox['call']>[0], body?: unknown, timeoutMs?: number): Promise<T> {
  try {
    return await (await getSandbox(userId)).call<T>(route, body, timeoutMs);
  } catch (e: any) {
    if (e?.name === 'TimeoutError' || !/fetch failed|ECONNREFUSED|socket/i.test(String(e?.message) + String(e?.cause))) throw e;
    cache.delete(userId);
    egressModes.delete(userId);
    vncTargets.delete(userId);
    await redis.del(capsRedisKey(userId), vncRedisKey(userId)).catch(() => {});
    return (await getSandbox(userId)).call<T>(route, body, timeoutMs);
  }
}

/** 带一次自动重连的原始文件读取：容器重建换端口后预览/下载不会一直报连不上；支持 timeoutMs 防止 Docker 卡死耗尽浏览器连接池 */
export async function sandboxRaw(userId: string, filePath: string, range?: string, as?: string, timeoutMs?: number): Promise<Response> {
  const run = async () => {
    try {
      return await (await getSandbox(userId)).raw(filePath, range, as);
    } catch (e: any) {
      if (e?.name === 'TimeoutError' || !/fetch failed|ECONNREFUSED|socket/i.test(String(e?.message) + String(e?.cause))) throw e;
      cache.delete(userId);
      return (await getSandbox(userId)).raw(filePath, range, as);
    }
  };
  if (!timeoutMs) return run();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('云电脑响应超时'), { name: 'TimeoutError', statusCode: 503 })), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type SandboxDirPeek =
  | { status: 'ok'; items: { name: string; type: 'dir' | 'file'; size: number }[] }
  | { status: 'missing' }
  | { status: 'offline' };

/**
 * 轻量只读查看云电脑目录结构：绝不冷启动容器，超时 2.5s，失败静默降级为 offline。
 * 用于群聊产线动态感知共享工作目录，不阻塞正常对话。
 */
export async function peekSandboxDir(userId: string, dirPath: string): Promise<SandboxDirPeek> {
  const normalized = path.posix.resolve('/workspace', dirPath || '/workspace');
  if (normalized !== '/workspace' && !normalized.startsWith('/workspace/')) return { status: 'offline' };

  const callRunning = async (): Promise<SandboxDirPeek> => {
    try {
      const res = await sandboxCall<{ items?: { name: string; type: 'dir' | 'file'; size?: number }[] }>(
        userId,
        '/fs/list',
        { path: normalized },
        2500,
      );
      const items = Array.isArray(res?.items)
        ? res.items.map((x) => ({ name: x.name, type: x.type, size: Number(x.size ?? 0) }))
        : [];
      return { status: 'ok', items };
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (/ENOENT|no such file|不存在/i.test(msg)) return { status: 'missing' };
      return { status: 'offline' };
    }
  };

  if (cache.has(userId)) return callRunning();

  if (config.sandboxDriver === 'local') {
    const root = path.resolve(dataDir, 'workspace', userId);
    const rel = normalized === '/workspace' ? '' : normalized.slice('/workspace/'.length);
    const abs = path.resolve(root, rel);
    if (abs !== root && !abs.startsWith(root + path.sep)) return { status: 'offline' };
    try {
      const entries = await readdir(abs, { withFileTypes: true });
      const items = await Promise.all(
        entries
          .filter((e) => e.name !== '.browser-profile' && e.name !== '.bots')
          .slice(0, 200)
          .map(async (e) => {
            const st = await stat(path.join(abs, e.name)).catch(() => null);
            return { name: e.name, type: (e.isDirectory() ? 'dir' : 'file') as 'dir' | 'file', size: st?.size ?? 0 };
          }),
      );
      return { status: 'ok', items };
    } catch (e: any) {
      if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return { status: 'missing' };
      return { status: 'offline' };
    }
  }

  // Docker 驱动：仅当容器已经在运行中才探测，不因只读快照触发冷启动
  try {
    const name = `${config.sandboxPrefix}-${userId}`;
    const info = await docker.getContainer(name).inspect();
    if (!info?.State?.Running) return { status: 'offline' };
    return callRunning();
  } catch {
    return { status: 'offline' };
  }
}

/** 删除团队时：移除它的云电脑容器和数据卷（文件、浏览器登录状态） */
export async function destroySandbox(teamId: string) {
  cache.delete(teamId);
  egressModes.delete(teamId);
  vncTargets.delete(teamId);
  await redis.del(capsRedisKey(teamId), vncRedisKey(teamId)).catch(() => {});
  if (config.sandboxDriver !== 'docker') return;
  const name = `${config.sandboxPrefix}-${teamId}`;
  const volume = config.sandboxPrefix === 'openbot-sandbox' ? `openbot-ws-${teamId}` : `${config.sandboxPrefix}-ws-${teamId}`;
  await docker.getContainer(name).remove({ force: true }).catch(() => {});
  await docker.getVolume(volume).remove().catch(() => {});
}
