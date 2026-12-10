import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildSpawnEnv, killProcessTree } from './local-services.js';

export interface SandboxImageStatus {
  /** Docker 是否可用（能连上守护进程） */
  docker: 'ok' | 'unavailable';
  /** outdated：镜像在，但不是用当前安装包里的构建文件建的（App 更新后云电脑的改动还没进镜像） */
  image: 'present' | 'outdated' | 'missing' | 'unknown';
  imageName: string;
  /** 构建用的源码目录；找不到则为 null（无法构建） */
  sourceDir: string | null;
  building: boolean;
  detail?: string;
}

export type BuildState = 'idle' | 'running' | 'done' | 'error' | 'cancelled';

export const imageName = () => process.env.SANDBOX_IMAGE || 'niumabot-sandbox:latest';

/** 云电脑镜像的构建上下文：安装包自带的 bundle/sandbox；源码运行时用仓库里的 sandbox/ */
export function findSandboxSource(): string | null {
  const res = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const candidates = [
    res && path.join(res, 'bundle', 'sandbox'),
    path.resolve(__dirname, '..', 'bundle', 'sandbox'),
    path.resolve(__dirname, '..', '..', '..', 'sandbox'),
  ].filter(Boolean) as string[];
  return candidates.find((d) => fs.existsSync(path.join(d, 'Dockerfile'))) ?? null;
}

/** 构建时写进镜像的标签：构建文件的指纹。App 更新带来新的构建文件时，指纹对不上，就知道镜像要重建 */
export const SOURCE_LABEL = 'openbot.sandbox-src';

/** 构建目录里所有文件（不含 node_modules 和隐藏文件）的路径和内容的指纹；仓库和安装包里同一份文件算出来相同 */
export function sandboxSourceHash(dir: string): string {
  const h = createHash('sha256');
  const walk = (rel: string) => {
    const abs = path.join(dir, rel);
    for (const name of fs.readdirSync(abs).sort()) {
      if (name === 'node_modules' || name.startsWith('.')) continue;
      const r = rel ? `${rel}/${name}` : name;
      const st = fs.statSync(path.join(dir, r));
      if (st.isDirectory()) walk(r);
      else if (st.isFile()) h.update(`${r}\0${st.size}\0`).update(fs.readFileSync(path.join(dir, r))).update('\0');
    }
  };
  walk('');
  return h.digest('hex').slice(0, 16);
}

/** 运行 docker 命令，返回退出码和输出；找不到 docker 命令时 code 为 null */
function docker(args: string[], timeoutMs = 8000): Promise<{ code: number | null; out: string; missing: boolean }> {
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    const done = (code: number | null, missing = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, out: out.trim(), missing });
    };
    const child = spawn('docker', args, { env: buildSpawnEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done(null);
    }, timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('error', (err: NodeJS.ErrnoException) => done(null, err.code === 'ENOENT'));
    child.on('close', (code) => done(code));
  });
}

export class SandboxImageBuilder {
  private child: ChildProcess | null = null;
  private cancelled = false;
  private state: BuildState = 'idle';
  private logs: string[] = [];
  private lastError: string | null = null;

  constructor(private onEvent: (e: { state: BuildState; error?: string }) => void, private onLog: (line: string) => void) {}

  get building() {
    return this.state === 'running';
  }

  getLogs(): string[] {
    return [...this.logs];
  }

  getState(): { state: BuildState; error: string | null } {
    return { state: this.state, error: this.lastError };
  }

  async status(): Promise<SandboxImageStatus> {
    const name = imageName();
    const base = { imageName: name, sourceDir: findSandboxSource(), building: this.building };
    const info = await docker(['version', '--format', '{{.Server.Version}}']);
    if (info.code !== 0) {
      return {
        ...base,
        docker: 'unavailable',
        image: 'unknown',
        detail: info.missing ? '没有找到 docker 命令，请先安装 Docker（macOS / Windows 可用 Docker Desktop）' : 'Docker 没有在运行，请先启动 Docker',
      };
    }
    const img = await docker(['image', 'inspect', name, '--format', `{{index .Config.Labels "${SOURCE_LABEL}"}}`]);
    if (img.code !== 0) return { ...base, docker: 'ok', image: 'missing' };
    // 找不到构建文件时没法比较，也没法重建：当作就绪
    if (!base.sourceDir) return { ...base, docker: 'ok', image: 'present' };
    const built = img.out.trim();
    return { ...base, docker: 'ok', image: built && built === sandboxSourceHash(base.sourceDir) ? 'present' : 'outdated' };
  }

  /** 在本机构建云电脑镜像（约 1GB，首次需要几分钟） */
  async build(): Promise<{ ok: boolean; error?: string }> {
    if (this.building) return { ok: false, error: '正在构建中' };
    const src = findSandboxSource();
    if (!src) return { ok: false, error: '找不到云电脑镜像的构建文件（sandbox 目录）' };
    const st = await this.status();
    if (st.docker !== 'ok') return { ok: false, error: st.detail ?? 'Docker 不可用' };

    this.cancelled = false;
    this.logs = [];
    this.lastError = null;
    this.setState('running');
    const label = `${SOURCE_LABEL}=${sandboxSourceHash(src)}`;
    this.push(`docker build -t ${imageName()} --label ${label} ${src}`);
    const child = spawn('docker', ['build', '--progress=plain', '-t', imageName(), '--label', label, src], {
      env: buildSpawnEnv(),
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    const onData = (d: Buffer) => d.toString().replace(/\r\n/g, '\n').split('\n').forEach((l) => l.trim() && this.push(l));
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (err) => this.finish('error', err.message));
    child.on('close', (code) => {
      if (this.cancelled) return this.finish('cancelled');
      if (code === 0) return this.finish('done');
      this.finish('error', `docker build 失败（退出码 ${code}），最后几行日志：\n${this.logs.slice(-6).join('\n')}`);
    });
    return { ok: true };
  }

  cancel(): void {
    if (!this.child || !this.building) return;
    this.cancelled = true;
    killProcessTree(this.child, 'SIGTERM');
  }

  private push(line: string) {
    this.logs.push(line);
    if (this.logs.length > 400) this.logs.shift();
    this.onLog(line);
  }

  private finish(state: BuildState, error?: string) {
    if (this.state !== 'running') return;
    this.child = null;
    this.lastError = error ?? null;
    this.setState(state, error);
  }

  private setState(state: BuildState, error?: string) {
    this.state = state;
    this.onEvent({ state, error });
  }
}
