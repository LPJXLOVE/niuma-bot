import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { BUNDLED_PORTS, DEV_PORTS, type AppPorts } from './ports.js';
import { buildSpawnEnv } from './shell-env.js';
import { redisShutdown } from './redis-shutdown.js';

export type ServiceName = 'postgres' | 'redis' | 'api' | 'worker' | 'web';
/** 内置依赖（只在使用安装包自带服务时由桌面端托管） */
const DEP_SERVICES: ServiceName[] = ['postgres', 'redis'];
const APP_SERVICES: ServiceName[] = ['api', 'worker', 'web'];
/**
 * 内置 Postgres / Redis 用专用端口，避免和开发用的 docker compose（5433 / 6380）冲突。
 * 必须低于 49152：Windows 的动态端口段 49152–65535 里，Hyper-V / WSL2 / Docker 会预留一段段端口
 * （`netsh interface ipv4 show excludedportrange protocol=tcp`），落在里面绑定时报 Permission denied。
 */
export const EMBEDDED_PG_PORT = 38950;
export const EMBEDDED_REDIS_PORT = 38960;
export type ServiceStatus = 'stopped' | 'starting' | 'running' | 'error';

export interface ServiceState {
  name: ServiceName;
  label: string;
  status: ServiceStatus;
  pid: number | null;
  startedAt: number | null;
  exitCode: number | null;
  lastError: string | null;
}

export interface ServiceLogEntry {
  ts: number;
  service: ServiceName;
  stream: 'stdout' | 'stderr' | 'system';
  line: string;
}

export interface LocalDepsStatus {
  postgres: { host: string; port: number; ok: boolean };
  redis: { host: string; port: number; ok: boolean };
  apiPort: { port: number; ok: boolean };
  webPort: { port: number; ok: boolean };
}

const SERVICE_META: Record<ServiceName, { label: string; devArgs: string[]; prodArgs: string[] }> = {
  postgres: { label: `Postgres (:${EMBEDDED_PG_PORT})`, devArgs: [], prodArgs: [] },
  redis: { label: `Redis (:${EMBEDDED_REDIS_PORT})`, devArgs: [], prodArgs: [] },
  api: {
    label: 'API',
    devArgs: ['run', 'dev:api', '-w', '@openbot/server'],
    prodArgs: ['run', 'start:api', '-w', '@openbot/server'],
  },
  worker: {
    label: 'Worker',
    devArgs: ['run', 'dev:worker', '-w', '@openbot/server'],
    prodArgs: ['run', 'start:worker', '-w', '@openbot/server'],
  },
  web: {
    label: 'Web',
    devArgs: ['run', 'dev', '-w', '@openbot/web'],
    prodArgs: ['run', 'start', '-w', '@openbot/web'],
  },
};

/** API / Web 的就绪探测地址；Worker 没有 HTTP 端口 */
function healthUrl(name: ServiceName, ports: AppPorts): string | null {
  if (name === 'api') return `http://127.0.0.1:${ports.api}/api/auth/state`;
  if (name === 'web') return `http://127.0.0.1:${ports.web}`;
  return null;
}

export const ALL_SERVICES: ServiceName[] = [...DEP_SERVICES, ...APP_SERVICES];
const MAX_LOGS = 400;

/** TCP 端口可达性探测 */
export function probeTcp(host: string, port: number, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

/** HTTP 端点就绪探测 */
async function probeHttp(url: string, timeoutMs = 1500): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    return res.status < 500;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** 从项目 .env 中解析 Postgres / Redis 地址（若未配置则使用 docker-compose 默认端口） */
function parseEnvEndpoints(projectDir: string): { pg: { host: string; port: number }; redis: { host: string; port: number } } {
  let pg = { host: '127.0.0.1', port: 5433 };
  let redis = { host: '127.0.0.1', port: 6380 };
  if (!projectDir) return { pg, redis };
  try {
    const content = fs.readFileSync(path.join(projectDir, '.env'), 'utf8');
    const parseUrl = (key: string, fallbackPort: number) => {
      const m = content.match(new RegExp(`^\\s*${key}\\s*=\\s*["']?([^"'\\r\\n#]+)`, 'm'));
      if (!m) return null;
      const u = new URL(m[1].trim());
      return { host: u.hostname || '127.0.0.1', port: Number(u.port) || fallbackPort };
    };
    pg = parseUrl('DATABASE_URL', 5432) ?? pg;
    redis = parseUrl('REDIS_URL', 6379) ?? redis;
  } catch {
    // 使用默认值
  }
  return { pg, redis };
}

/** 检测本机依赖（Postgres / Redis）及 API/Web 端口状态 */
export async function checkLocalDeps(projectDir: string, mode: 'dev' | 'prod' = 'dev'): Promise<LocalDepsStatus> {
  const bundled = shouldUseBundle(projectDir, mode);
  const { pg, redis } = bundled
    ? { pg: { host: '127.0.0.1', port: EMBEDDED_PG_PORT }, redis: { host: '127.0.0.1', port: EMBEDDED_REDIS_PORT } }
    : parseEnvEndpoints(projectDir);
  const ports = appPorts(projectDir, mode);
  const [pgOk, redisOk, apiOk, webOk] = await Promise.all([
    probeTcp(pg.host, pg.port),
    probeTcp(redis.host, redis.port),
    probeHttp(healthUrl('api', ports)!),
    probeHttp(healthUrl('web', ports)!),
  ]);
  return {
    postgres: { ...pg, ok: pgOk },
    redis: { ...redis, ok: redisOk },
    apiPort: { port: ports.api, ok: apiOk },
    webPort: { port: ports.web, ok: webOk },
  };
}

/** 校验所选目录是否为合法的 Niuma Bot 仓库目录 */
export function validateProjectDir(dir: string): { ok: boolean; error?: string } {
  const trimmed = dir.trim();
  if (!trimmed) return { ok: false, error: '请先选择 Niuma Bot 项目目录' };
  if (!fs.existsSync(trimmed)) return { ok: false, error: '目录不存在' };
  const pkgPath = path.join(trimmed, 'package.json');
  if (!fs.existsSync(pkgPath)) return { ok: false, error: '该目录下未找到 package.json' };
  if (!fs.existsSync(path.join(trimmed, 'apps', 'server')) || !fs.existsSync(path.join(trimmed, 'apps', 'web'))) {
    return { ok: false, error: '该目录不是有效的 Niuma Bot 仓库（缺少 apps/server 或 apps/web）' };
  }
  return { ok: true };
}

// 子进程的 PATH（从访达打开时读登录 shell 的 PATH）见 shell-env.ts；这里转出去，保持原来的导入路径可用
export { buildSpawnEnv };

/** 安装包里自带的 server / web（由 scripts/bundle.mjs 生成，electron-builder 放进 resources/bundle） */
let userDataDir = '';
export function setUserDataDir(dir: string) {
  userDataDir = dir;
}

export interface BundleInfo {
  server: string;
  web: string;
  /** 内置 Postgres 目录（含 bin/ lib/ share/）；当前平台没有打包则为 null */
  postgres: string | null;
  /** 内置 redis-server 可执行文件；当前平台没有打包则为 null */
  redis: string | null;
}

export function findBundle(): BundleInfo | null {
  const res = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const candidates = [res && path.join(res, 'bundle'), path.resolve(__dirname, '..', 'bundle')].filter(Boolean) as string[];
  const exe = process.platform === 'win32' ? '.exe' : '';
  for (const base of candidates) {
    const server = path.join(base, 'server', 'apps', 'server', 'dist', 'api.js');
    const web = path.join(base, 'web', 'apps', 'web', 'server.js');
    if (!fs.existsSync(server) || !fs.existsSync(web)) continue;
    const pg = path.join(base, 'postgres');
    const redis = path.join(base, 'redis', `redis-server${exe}`);
    return {
      server: path.dirname(path.dirname(server)),
      web: path.dirname(web),
      postgres: fs.existsSync(path.join(pg, 'bin', `postgres${exe}`)) ? pg : null,
      redis: fs.existsSync(redis) ? redis : null,
    };
  }
  return null;
}

/** 读取或生成一个保存在用户目录的随机密钥（权限 0600）；生成后不要改 */
function persistedSecret(name: string, bytes: number): string {
  const file = path.join(userDataDir, name);
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing) return existing;
  } catch {
    // 首次启动
  }
  const key = randomBytes(bytes).toString('hex');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(file, key, { mode: 0o600 });
  return key;
}

export function embeddedDatabaseUrl(): string {
  return `postgres://openbot:${persistedSecret('pg.pass', 16)}@127.0.0.1:${EMBEDDED_PG_PORT}/postgres`;
}

/** SECRET_KEY 用来加密保存的 API Key，生成后不能改 */
function ensureSecretKey(): string {
  return persistedSecret('secret.key', 32);
}

/** 本机桌面端持有的一次性管理令牌，用于仅限本机回环的维护操作（如忘记密码重置） */
export function ensureLocalAdminToken(): string {
  return persistedSecret('admin.token', 32);
}

export interface PortConflict {
  port: number;
  /** 这个端口原本给哪个服务用 */
  service: ServiceName;
  label: string;
  pid: number | null;
  command: string | null;
}

function servicePorts(ports: AppPorts): Array<{ service: ServiceName; port: number }> {
  return [
    { service: 'postgres', port: EMBEDDED_PG_PORT },
    { service: 'redis', port: EMBEDDED_REDIS_PORT },
    { service: 'api', port: ports.api },
    { service: 'web', port: ports.web },
  ];
}

/** 谁在监听这个端口（macOS / Linux 用 lsof；Windows 暂不查进程，只知道被占用） */
function findListener(port: number): { pid: number; command: string } | null {
  if (process.platform === 'win32') return findListenerWindows(port);
  const r = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpc'], { encoding: 'utf8' });
  if (r.status !== 0 || !r.stdout) return null;
  const pid = /^p(\d+)/m.exec(r.stdout);
  const cmd = /^c(.+)$/m.exec(r.stdout);
  return pid ? { pid: Number(pid[1]), command: cmd ? cmd[1] : '' } : null;
}

/** 解析 `netstat -ano -p TCP` 的输出，找监听这个端口的进程号 */
export function parseNetstatListener(out: string, port: number): number | null {
  for (const line of out.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    // TCP    127.0.0.1:38940    0.0.0.0:0    LISTENING    1234
    if (cols.length >= 5 && cols[0] === 'TCP' && /LISTEN/i.test(cols[3]) && cols[1].endsWith(`:${port}`)) {
      const pid = Number(cols[4]);
      if (Number.isInteger(pid) && pid > 0) return pid;
    }
  }
  return null;
}

/** Windows：netstat 找进程号，tasklist 查进程名（端口冲突时在启动页显示「被谁占用」并可以结束它） */
function findListenerWindows(port: number): { pid: number; command: string } | null {
  const r = spawnSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  const pid = r.status === 0 && r.stdout ? parseNetstatListener(r.stdout, port) : null;
  if (!pid) return null;
  const t = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  const name = /^"([^"]+)"/m.exec(t.stdout ?? '')?.[1] ?? '';
  return { pid, command: name };
}

/** 启动前检查端口是否被别的程序占用（排除本管理器自己已启动的服务），避免启动后才报一堆难懂的 EADDRINUSE */
export async function checkPortConflicts(owned: Set<ServiceName>, ports: AppPorts): Promise<PortConflict[]> {
  const out: PortConflict[] = [];
  for (const { service, port } of servicePorts(ports)) {
    if (owned.has(service)) continue;
    const listener = findListener(port);
    const busy = listener ? true : await probeTcp('127.0.0.1', port, 400);
    if (busy) out.push({ port, service, label: SERVICE_META[service].label, pid: listener?.pid ?? null, command: listener?.command ?? null });
  }
  return out;
}

/** 删除内置数据（数据库、队列、附件、密钥）。调用前必须先停掉所有服务 */
export function resetEmbeddedData(): void {
  if (!userDataDir) throw new Error('userData 目录未设置');
  fs.rmSync(path.join(userDataDir, 'data'), { recursive: true, force: true });
  for (const f of ['pg.pass', 'secret.key', 'pg.pwfile']) fs.rmSync(path.join(userDataDir, f), { force: true });
}

/** 使用自带 server 时：不需要用户选仓库目录 */
function shouldUseBundle(projectDir: string, mode: 'dev' | 'prod'): boolean {
  if (!findBundle()) return false;
  return !(mode === 'dev' && projectDir && validateProjectDir(projectDir).ok);
}

/** 这次启动的 API / Web 用哪组端口：自带服务用专用端口，源码仓库用开发端口 */
export function appPorts(projectDir: string, mode: 'dev' | 'prod'): AppPorts {
  return shouldUseBundle(projectDir, mode) ? BUNDLED_PORTS : DEV_PORTS;
}

/** 看护脚本（pg-supervisor、lifeline）的位置：安装包里在 app.asar.unpacked（electron-builder.yml 的 asarUnpack） */
function unpackedScript(name: string): string {
  const p = path.join(__dirname, name);
  const unpacked = p.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
  return unpacked !== p && fs.existsSync(unpacked) ? unpacked : p;
}

/**
 * 以 Node 模式（ELECTRON_RUN_AS_NODE）运行后台脚本用的可执行文件。
 * macOS 上不能直接用主程序：子进程一改进程标题（Next.js 会改成 next-server），系统就把它登记成主程序包下的
 * 前台应用，程序坞里出现一个一直在跳的「exec」图标。改用 Frameworks 里的 Helper（Info.plist 是 LSUIElement），
 * 登记出来是后台应用，不出现在程序坞。找不到 Helper（非 macOS、目录结构不同）时退回主程序。
 */
export function nodeExecPath(): string {
  if (process.platform !== 'darwin') return process.execPath;
  const name = path.basename(process.execPath);
  const helper = path.join(path.dirname(process.execPath), '..', 'Frameworks', `${name} Helper.app`, 'Contents', 'MacOS', `${name} Helper`);
  return fs.existsSync(helper) ? helper : process.execPath;
}

/** 按 postmaster.pid 结束数据库主进程（连同子进程）：看护进程没能正常关库时的最后手段，下次启动会做崩溃恢复 */
function killPostmasterOf(dataDir: string): void {
  let pid: number;
  try {
    pid = Number(fs.readFileSync(path.join(dataDir, 'postmaster.pid'), 'utf8').split(/\r?\n/)[0]);
  } catch {
    return;
  }
  if (!Number.isInteger(pid) || pid <= 1) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
  else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // 已经退出
    }
  }
}

/**
 * 内置 Postgres 默认交给看护进程（pg-supervisor.ts）管理：
 * Windows 上必须这样（Postgres 拒绝在管理员权限下直接运行，pg_ctl 会降权）；
 * macOS / Linux 也这样：桌面端崩溃或被强制结束时，看护进程会正常关库，不留下占着端口的数据库，三个平台走同一套代码。
 * NIUMA_PG_SUPERVISOR=0 可以退回直接运行 postgres（排查问题用，Windows 上无效）。
 */
function usePgSupervisor(): boolean {
  return process.platform === 'win32' || process.env.NIUMA_PG_SUPERVISOR !== '0';
}

export function killProcessTree(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM') {
  const pid = child.pid;
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(-pid, signal);
    }
  } catch {
    try {
      child.kill(signal);
    } catch {
      // 进程已退出
    }
  }
}

export class LocalServiceManager {
  private children = new Map<ServiceName, ChildProcess>();
  private healthTimers = new Map<ServiceName, NodeJS.Timeout>();
  private stopping = new Set<ServiceName>();
  /** 由看护进程（pg-supervisor）管理的服务：停止时请它正常关库，而不是直接结束进程 */
  private supervised = new Set<ServiceName>();
  /** 内置 Redis：停止时发 SHUTDOWN 让它写盘后自己退出（Windows 上没有 SIGTERM，否则只能强制结束） */
  private gracefulRedis = false;
  /** 正在等内置数据库就绪、还没真正启动的服务 */
  private depsWait = new Set<ServiceName>();
  private states = new Map<ServiceName, ServiceState>();
  private logs: ServiceLogEntry[] = [];
  private onStateChange: (states: ServiceState[]) => void;
  private onLog: (entry: ServiceLogEntry) => void;
  /** 最近一次启动用的端口（就绪探测、等待就绪都看它） */
  private ports: AppPorts = DEV_PORTS;

  constructor(opts: {
    onStateChange: (states: ServiceState[]) => void;
    onLog: (entry: ServiceLogEntry) => void;
  }) {
    this.onStateChange = opts.onStateChange;
    this.onLog = opts.onLog;
    for (const name of ALL_SERVICES) {
      this.states.set(name, {
        name,
        label: SERVICE_META[name].label,
        status: 'stopped',
        pid: null,
        startedAt: null,
        exitCode: null,
        lastError: null,
      });
    }
  }

  /** 当前由本管理器托管（有子进程）的服务 */
  ownedServices(): Set<ServiceName> {
    return new Set(this.children.keys());
  }

  getStates(): ServiceState[] {
    return ALL_SERVICES.map((n) => ({ ...this.states.get(n)! }));
  }

  getLogs(service?: ServiceName | 'all'): ServiceLogEntry[] {
    if (!service || service === 'all') return [...this.logs];
    return this.logs.filter((l) => l.service === service);
  }

  clearLogs(service?: ServiceName | 'all') {
    if (!service || service === 'all') {
      this.logs = [];
    } else {
      this.logs = this.logs.filter((l) => l.service !== service);
    }
  }

  runningCount(): number {
    return this.getStates().filter((s) => s.status === 'running' || s.status === 'starting').length;
  }

  private clearHealthTimer(name: ServiceName) {
    const t = this.healthTimers.get(name);
    if (t) {
      clearInterval(t);
      this.healthTimers.delete(name);
    }
  }

  private pushLog(service: ServiceName, stream: ServiceLogEntry['stream'], raw: string) {
    const lines = raw.replace(/\r\n/g, '\n').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      const entry: ServiceLogEntry = { ts: Date.now(), service, stream, line };
      this.logs.push(entry);
      if (this.logs.length > MAX_LOGS) this.logs.shift();
      this.onLog(entry);
    }
  }

  private setState(name: ServiceName, patch: Partial<ServiceState>) {
    const prev = this.states.get(name)!;
    this.states.set(name, { ...prev, ...patch });
    this.onStateChange(this.getStates());
  }

  /** 启动后持续探测端口真实就绪，避免“假运行” */
  private watchReadiness(name: ServiceName) {
    this.clearHealthTimer(name);
    const url = healthUrl(name, this.ports);
    if (DEP_SERVICES.includes(name)) {
      const port = name === 'postgres' ? EMBEDDED_PG_PORT : EMBEDDED_REDIS_PORT;
      const timer = setInterval(async () => {
        if (!this.children.has(name)) {
          this.clearHealthTimer(name);
          return;
        }
        if (await probeTcp('127.0.0.1', port)) {
          this.clearHealthTimer(name);
          if (this.states.get(name)?.status !== 'running') {
            this.setState(name, { status: 'running' });
            this.pushLog(name, 'system', `${SERVICE_META[name].label} 已就绪`);
          }
        }
      }, 400);
      this.healthTimers.set(name, timer);
      return;
    }
    if (!url) {
      // Worker 无 HTTP 端口：存活 1.8 秒未崩溃即视为就绪
      const timer = setTimeout(() => {
        this.healthTimers.delete(name);
        if (this.children.has(name) && this.states.get(name)?.status === 'starting') {
          this.setState(name, { status: 'running' });
          this.pushLog(name, 'system', `${SERVICE_META[name].label} 已就绪`);
        }
      }, 1800);
      this.healthTimers.set(name, timer as unknown as NodeJS.Timeout);
      return;
    }

    const timer = setInterval(async () => {
      if (!this.children.has(name)) {
        this.clearHealthTimer(name);
        return;
      }
      const ok = await probeHttp(url);
      if (ok && this.children.has(name)) {
        this.clearHealthTimer(name);
        if (this.states.get(name)?.status !== 'running') {
          this.setState(name, { status: 'running' });
          this.pushLog(name, 'system', `${SERVICE_META[name].label} 已就绪（${url}）`);
        }
      }
    }, 800);
    this.healthTimers.set(name, timer);
  }

  /** 等内置 Postgres / Redis 的端口真正可连 */
  async waitForDeps(timeoutMs = 60000): Promise<{ ok: boolean; error?: string }> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const [pg, redis] = await Promise.all([probeTcp('127.0.0.1', EMBEDDED_PG_PORT), probeTcp('127.0.0.1', EMBEDDED_REDIS_PORT)]);
      if (pg && redis) return { ok: true };
      for (const dep of DEP_SERVICES) {
        const st = this.states.get(dep);
        if (st?.status === 'error') return { ok: false, error: `${SERVICE_META[dep].label} 启动失败：${st.lastError ?? '请查看日志'}` };
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    return { ok: false, error: '等待内置数据库就绪超时（60 秒）' };
  }

  start(name: ServiceName, projectDir: string, mode: 'dev' | 'prod' = 'dev', depsReady = false): { ok: boolean; error?: string } {
    if (this.children.has(name)) {
      return { ok: true };
    }
    const bundle = shouldUseBundle(projectDir, mode) ? findBundle() : null;
    const embedded = !!(bundle && bundle.postgres && bundle.redis);
    this.ports = appPorts(projectDir, mode);

    if (DEP_SERVICES.includes(name)) {
      // 内置依赖只在使用安装包自带服务时才托管；开发模式用 docker compose
      if (!bundle) return { ok: true };
      const bin = name === 'postgres' ? bundle.postgres : bundle.redis;
      if (!bin) {
        this.setState(name, { status: 'error', lastError: `当前平台的安装包没有内置 ${name === 'postgres' ? 'Postgres' : 'Redis'}，请自行安装并启动` });
        return { ok: false, error: this.states.get(name)?.lastError ?? '' };
      }
    } else if (embedded && (name === 'api' || name === 'worker') && !depsReady) {
      // API / Worker 先拉起内置数据库和队列，等端口可连后再启动
      if (this.depsWait.has(name)) return { ok: true };
      this.depsWait.add(name);
      this.stopping.delete(name);
      this.setState(name, { status: 'starting', pid: null, startedAt: Date.now(), exitCode: null, lastError: null });
      this.pushLog(name, 'system', '等待内置 Postgres / Redis 就绪…');
      this.start('postgres', projectDir, mode);
      this.start('redis', projectDir, mode);
      void this.waitForDeps().then((res) => {
        if (!this.depsWait.delete(name)) return; // 等待期间被用户停止
        if (!res.ok) {
          this.pushLog(name, 'system', res.error ?? '依赖未就绪');
          this.setState(name, { status: 'error', lastError: res.error ?? '依赖未就绪' });
          return;
        }
        this.start(name, projectDir, mode, true);
      });
      return { ok: true };
    }
    if (!bundle) {
      const check = validateProjectDir(projectDir);
      if (!check.ok) {
        this.setState(name, { status: 'error', lastError: check.error ?? '目录无效' });
        return check;
      }
    }

    const meta = SERVICE_META[name];
    const args = mode === 'prod' ? meta.prodArgs : meta.devArgs;
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';

    this.stopping.delete(name);
    this.setState(name, { status: 'starting', pid: null, startedAt: Date.now(), exitCode: null, lastError: null });
    let child: ChildProcess;
    const detached = process.platform !== 'win32';
    if (bundle && DEP_SERVICES.includes(name)) {
      const dataRoot = path.join(userDataDir, 'data');
      if (name === 'postgres') {
        const pgDir = bundle.postgres!;
        const exe = process.platform === 'win32' ? '.exe' : '';
        const dir = path.join(dataRoot, 'pgdata');
        const initialized = (() => {
          try {
            return fs.existsSync(path.join(dir, 'PG_VERSION'));
          } catch {
            return false;
          }
        })();
        if (!initialized) {
          // 只在目录不存在或确认是空目录时才初始化；目录里有东西但认不出来（损坏 / 无权限）时绝不自动删除，避免误删用户数据
          let empty: boolean;
          try {
            empty = !fs.existsSync(dir) || fs.readdirSync(dir).length === 0;
          } catch {
            empty = false;
          }
          if (!empty) {
            const msg = `数据库目录无法使用（无法读取或不是有效的数据库）：${dir}。为避免误删数据没有自动处理；确认不需要旧数据后可选择「重置本机数据」`;
            this.pushLog(name, 'system', msg);
            this.setState(name, { status: 'error', lastError: msg });
            return { ok: false, error: msg };
          }
          this.pushLog(name, 'system', '首次启动：初始化数据库…');
          fs.mkdirSync(dir, { recursive: true });
          const pwfile = path.join(userDataDir, 'pg.pwfile');
          fs.writeFileSync(pwfile, persistedSecret('pg.pass', 16), { mode: 0o600 });
          const init = spawnSync(path.join(pgDir, 'bin', `initdb${exe}`), ['-D', dir, '-U', 'openbot', '--pwfile', pwfile, '-A', 'scram-sha-256', '-E', 'UTF8', '--locale=C'], { encoding: 'utf8' });
          fs.rmSync(pwfile, { force: true });
          if (init.status !== 0) {
            const msg = `initdb 失败：${(init.stderr || init.stdout || String(init.error ?? '')).slice(-300)}`;
            try {
              fs.rmSync(dir, { recursive: true, force: true }); // 这个目录是本次刚建的空目录，清掉半成品
            } catch {
              // 清不掉就留着，下次启动会因为目录非空而给出明确提示
            }
            this.pushLog(name, 'system', msg);
            this.setState(name, { status: 'error', lastError: msg });
            return { ok: false, error: msg };
          }
        }
        this.stopping.delete(name);
        this.setState(name, { status: 'starting', pid: null, startedAt: Date.now(), exitCode: null, lastError: null });
        this.pushLog(name, 'system', `启动 ${meta.label}（内置）`);
        if (usePgSupervisor()) {
          // 交给 pg_ctl + 看护进程（Windows 上 Postgres 拒绝在管理员权限下直接运行；崩溃时也能正常关库），见 pg-supervisor.ts
          const logFile = path.join(dataRoot, 'postgres.log');
          child = spawn(nodeExecPath(), [unpackedScript('pg-supervisor.js'), pgDir, dir, String(EMBEDDED_PG_PORT), logFile], {
            env: { ...buildSpawnEnv(), ELECTRON_RUN_AS_NODE: '1' },
            detached,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
          });
          this.supervised.add(name);
        } else {
          child = spawn(path.join(pgDir, 'bin', `postgres${exe}`), ['-D', dir, '-p', String(EMBEDDED_PG_PORT), '-c', 'listen_addresses=127.0.0.1', '-c', 'unix_socket_directories='], {
            env: { ...buildSpawnEnv(), LC_ALL: 'C' },
            detached,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          this.supervised.delete(name);
        }
      } else {
        const dir = path.join(dataRoot, 'redis');
        fs.mkdirSync(dir, { recursive: true });
        this.stopping.delete(name);
        this.setState(name, { status: 'starting', pid: null, startedAt: Date.now(), exitCode: null, lastError: null });
        this.pushLog(name, 'system', `启动 ${meta.label}（内置）`);
        // Windows 版 Redis 用 MSYS2 编译，路径写成 C:/Users/… 最稳（反斜杠在它那里不一定认）
        const redisDir = process.platform === 'win32' ? dir.replace(/\\/g, '/') : dir;
        // 包一层 lifeline：桌面端崩溃或被结束时 Redis 跟着退出，不留下占着端口的进程
        child = spawn(nodeExecPath(), [unpackedScript('lifeline.js'), '--wrap', bundle.redis!, '--port', String(EMBEDDED_REDIS_PORT), '--bind', '127.0.0.1', '--dir', redisDir, '--appendonly', 'yes', '--save', '60 1'], {
          // NIUMA_REDIS_PORT：桌面端崩溃时 lifeline 先发 SHUTDOWN 让 Redis 写盘再退出，而不是直接结束它
          env: { ...buildSpawnEnv(), ELECTRON_RUN_AS_NODE: '1', NIUMA_REDIS_PORT: String(EMBEDDED_REDIS_PORT) },
          detached,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
        this.gracefulRedis = true;
      }
    } else if (bundle) {
      // 用 Electron 自带的 Node 运行打包好的产物：用户不需要安装 Node / npm，也不需要源码仓库
      const dataDir = path.join(userDataDir, 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      const isWeb = name === 'web';
      const entry = isWeb ? path.join(bundle.web, 'server.js') : path.join(bundle.server, 'dist', name === 'api' ? 'api.js' : 'worker.js');
      this.stopping.delete(name);
      this.setState(name, { status: 'starting', pid: null, startedAt: Date.now(), exitCode: null, lastError: null });
      this.pushLog(name, 'system', `启动 ${meta.label}（内置运行时）: ${entry}`);
      // -r lifeline：桌面端崩溃或被结束时（stdin 管道断开）服务跟着退出
      child = spawn(nodeExecPath(), ['-r', unpackedScript('lifeline.js'), entry], {
        cwd: isWeb ? bundle.web : bundle.server,
        env: {
          ...buildSpawnEnv(),
          ELECTRON_RUN_AS_NODE: '1',
          NIUMA_LIFELINE: '1',
          OPENBOT_DESKTOP: '1',
          NODE_ENV: 'production',
          DATA_DIR: dataDir,
          SECRET_KEY: process.env.SECRET_KEY || ensureSecretKey(),
          ADMIN_TOKEN: process.env.ADMIN_TOKEN || ensureLocalAdminToken(),
          RUN_MIGRATIONS: '1',
          ...(embedded && !isWeb ? { DATABASE_URL: embeddedDatabaseUrl(), REDIS_URL: `redis://127.0.0.1:${EMBEDDED_REDIS_PORT}` } : {}),
          // API 要知道网页的地址（跨域、通知里的链接）；网页里的 API 地址是 bundle.mjs 构建时写进去的
          ...(!isWeb ? { API_HOST: '127.0.0.1', API_PORT: String(this.ports.api), WEB_ORIGIN: `http://localhost:${this.ports.web}`, WEB_URL: `http://localhost:${this.ports.web}` } : {}),
          ...(isWeb ? { PORT: String(this.ports.web), HOSTNAME: '127.0.0.1' } : {}),
        },
        detached,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } else {
      this.stopping.delete(name);
      this.setState(name, { status: 'starting', pid: null, startedAt: Date.now(), exitCode: null, lastError: null });
      this.pushLog(name, 'system', `启动 ${meta.label}: ${npmCmd} ${args.join(' ')}`);
      child = spawn(npmCmd, args, {
        cwd: projectDir,
        env: buildSpawnEnv(),
        detached,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    }

    this.children.set(name, child);
    this.setState(name, { pid: child.pid ?? null });
    this.watchReadiness(name);

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => this.pushLog(name, 'stdout', chunk));
    child.stderr?.on('data', (chunk: string) => this.pushLog(name, 'stderr', chunk));

    child.on('error', (err) => {
      this.clearHealthTimer(name);
      this.children.delete(name);
      this.pushLog(name, 'system', `启动失败: ${err.message}`);
      this.setState(name, { status: 'error', pid: null, lastError: err.message });
    });

    child.on('exit', (code, signal) => {
      this.clearHealthTimer(name);
      this.children.delete(name);
      const intentional = this.stopping.has(name);
      this.stopping.delete(name);
      if (intentional) {
        this.pushLog(name, 'system', `已停止 (${signal ?? `code ${code}`})`);
        this.setState(name, { status: 'stopped', pid: null, exitCode: code ?? 0, lastError: null });
      } else {
        const msg = `进程异常退出（code=${code ?? 'null'}, signal=${signal ?? 'none'}）`;
        this.pushLog(name, 'system', msg);
        this.setState(name, { status: code === 0 ? 'stopped' : 'error', pid: null, exitCode: code, lastError: code === 0 ? null : msg });
      }
    });

    return { ok: true };
  }

  async stop(name: ServiceName): Promise<void> {
    this.clearHealthTimer(name);
    this.depsWait.delete(name);
    const child = this.children.get(name);
    if (!child) {
      this.setState(name, { status: 'stopped', pid: null });
      return;
    }
    this.stopping.add(name);
    this.pushLog(name, 'system', `正在停止 ${SERVICE_META[name].label}…`);

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(forceTimer);
        resolve();
      };
      child.once('exit', done);
      if (this.supervised.has(name) && child.stdin && !child.stdin.destroyed) {
        // 看护进程会用 pg_ctl stop 正常关库，然后自己退出
        child.stdin.write('stop\n');
      } else if (name === 'redis' && this.gracefulRedis) {
        // Redis 收到 SHUTDOWN 会写盘后退出，包着它的 lifeline 随之退出；发不出去才强制结束
        void redisShutdown(EMBEDDED_REDIS_PORT).then((ok) => {
          if (!ok) {
            this.pushLog(name, 'system', 'Redis 没有接受 SHUTDOWN，强制结束');
            killProcessTree(child, 'SIGTERM');
          }
        });
      } else {
        // Postgres 收到 SIGTERM 会等所有连接断开；SIGINT 是快速关闭，并给它时间写完检查点，避免下次启动做崩溃恢复
        killProcessTree(child, name === 'postgres' ? 'SIGINT' : 'SIGTERM');
      }
      const forceTimer = setTimeout(() => {
        if (this.children.has(name)) {
          this.pushLog(name, 'system', `${SERVICE_META[name].label} 没有按时停下，强制结束`);
          // 看护进程管的数据库是 pg_ctl 启动的，不在看护进程的进程树里（Windows 上尤其如此）：只结束看护进程会留下数据库，所以按 postmaster.pid 一起结束
          if (this.supervised.has(name)) killPostmasterOf(path.join(userDataDir, 'data', 'pgdata'));
          killProcessTree(child, 'SIGKILL');
        }
        done();
      }, this.supervised.has(name) ? 45000 : name === 'postgres' ? 10000 : name === 'redis' && this.gracefulRedis ? 15000 : 3000);
    });
  }

  startAll(projectDir: string, mode: 'dev' | 'prod' = 'dev'): { ok: boolean; error?: string } {
    if (!shouldUseBundle(projectDir, mode)) {
      const check = validateProjectDir(projectDir);
      if (!check.ok) return check;
    }
    for (const name of [...DEP_SERVICES, ...APP_SERVICES]) {
      const res = this.start(name, projectDir, mode);
      if (!res.ok) return res;
    }
    return { ok: true };
  }

  /** 等待本机 API 与 Web 端口真正就绪（用于“一键启动并打开”） */
  async waitUntilReady(timeoutMs = 90000): Promise<{ ok: boolean; error?: string }> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const [apiOk, webOk] = await Promise.all([
        probeHttp(healthUrl('api', this.ports)!),
        probeHttp(healthUrl('web', this.ports)!),
      ]);
      if (apiOk && webOk) return { ok: true };

      for (const name of ALL_SERVICES) {
        const st = this.states.get(name);
        if (st?.status === 'error') return { ok: false, error: `${SERVICE_META[name].label} 启动失败：${st.lastError ?? '请查看日志'}` };
      }

      await new Promise((r) => setTimeout(r, 600));
    }
    return { ok: false, error: `等待服务就绪超时（${Math.round(timeoutMs / 1000)} 秒），请查看日志排查` };
  }

  async stopAll(): Promise<void> {
    // 先停应用，再停它们依赖的数据库和队列
    await Promise.all(APP_SERVICES.map((n) => this.stop(n)));
    await Promise.all(DEP_SERVICES.map((n) => this.stop(n)));
  }

  async restartAll(projectDir: string, mode: 'dev' | 'prod' = 'dev'): Promise<{ ok: boolean; error?: string }> {
    await this.stopAll();
    return this.startAll(projectDir, mode);
  }
}
