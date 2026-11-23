/**
 * 任务的工作目录：
 * - 模型引擎（Niuma Bot 自己的智能体）在云电脑容器里干活 → 用 docker exec 读写
 * - Codex / Claude Code 在本机目录里干活 → 直接读写本机文件
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface Workspace {
  /** 给 Bot 看的绝对路径 */
  dir: string;
  write(rel: string, content: string): Promise<void>;
  read(rel: string): Promise<string | null>;
  exists(rel: string): Promise<boolean>;
  list(rel?: string): Promise<string[]>;
  exec(cmd: string): Promise<{ code: number; out: string }>;
}

export class SandboxWorkspace implements Workspace {
  constructor(public container: string, public dir: string) {}
  private run(args: string[], input?: string) {
    const r = spawnSync('docker', ['exec', '-i', this.container, ...args], { input, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
    return { code: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
  }
  async write(rel: string, content: string) {
    const p = path.posix.join(this.dir, rel);
    // umask 0002：Bot 在云电脑里是独立的用户（组 bots），评测准备的目录和文件要组可写，Bot 才能往里写
    const r = this.run(['bash', '-c', `umask 0002; mkdir -p "$(dirname '${p}')" && cat > '${p}'`], content);
    if (r.code) throw new Error(`写入 ${p} 失败：${r.out}`);
  }
  async read(rel: string) {
    const r = this.run(['cat', path.posix.join(this.dir, rel)]);
    return r.code ? null : r.out;
  }
  async exists(rel: string) {
    return this.run(['test', '-e', path.posix.join(this.dir, rel)]).code === 0;
  }
  async list(rel = '.') {
    const r = this.run(['bash', '-c', `cd '${path.posix.join(this.dir, rel)}' && find . -type f | sed 's#^./##' | sort`]);
    return r.code ? [] : r.out.split('\n').filter(Boolean);
  }
  async exec(cmd: string) {
    return this.run(['bash', '-lc', `cd '${this.dir}' && ${cmd}`]);
  }
}

export class HostWorkspace implements Workspace {
  constructor(public dir: string) {
    mkdirSync(dir, { recursive: true });
  }
  async write(rel: string, content: string) {
    const p = path.join(this.dir, rel);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
  async read(rel: string) {
    const p = path.join(this.dir, rel);
    return existsSync(p) ? readFileSync(p, 'utf8') : null;
  }
  async exists(rel: string) {
    return existsSync(path.join(this.dir, rel));
  }
  async list(rel = '.') {
    try {
      return execFileSync('find', ['.', '-type', 'f', '-not', '-path', './.*'], { cwd: path.join(this.dir, rel), encoding: 'utf8' })
        .split('\n')
        .filter(Boolean)
        .map((s) => s.replace(/^\.\//, ''))
        .sort();
    } catch {
      return [];
    }
  }
  async exec(cmd: string) {
    const r = spawnSync('bash', ['-lc', cmd], { cwd: this.dir, encoding: 'utf8', timeout: 120_000 });
    return { code: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
  }
}
