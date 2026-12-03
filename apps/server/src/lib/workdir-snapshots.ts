import { execFile } from 'node:child_process';
import { constants as fsc } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { dataDir, defaultAgentCwd } from './paths.js';

const exec = promisify(execFile);

/**
 * 本机 Bot 工作目录的运行前快照：让工作目录里的删除、覆盖都能撤销。
 *
 * 为什么是「每次运行前整目录快照」而不是「删除前逐条备份」：Claude Code 在工作目录里的 rm / mv 自己就放行了，
 * 不经过 Niuma Bot 的审批（见记忆 T1），逐条备份会漏掉大部分删除；ffmpeg -y、Python 脚本覆盖文件也不是「删除」。
 * 快照不管是谁、怎么改的，都能恢复。
 *
 * - 默认暂存工作目录（data/agents/<botId>）和自己设置的工作目录（比如真实项目）都做。
 *   自己设置的目录里，Claude Code 的 rm / mv 照样不经审批（T1），有了快照至少能撤销；
 *   根目录、主目录不做，文件超过 SNAPSHOT_LIMITS.maxFiles 不做，和快照目录不在同一块磁盘时退回普通复制（受大小上限限制）
 * - 放在工作目录外（data/agent-snapshots/<botId>/<runId>），Bot 看不到也改不了
 * - 用系统的写时复制克隆：macOS 是 cp -c（clonefile），Linux 是 cp --reflink=always。瞬间完成、不占空间（文件被改或删之后才占）。
 *   注意：Node 的 COPYFILE_FICLONE 在 macOS 上不会克隆，是完整复制（实测 300 MB 的文件占了 286 MB），所以不用它做快照。
 *   都不支持的磁盘退回普通复制，超过上限就不做
 * - 跳过 node_modules、.git、虚拟环境和构建缓存（见 SKIP）：能重新生成 / 有自己的历史
 * - 每个 Bot 保留最近 5 次、最多 3 天
 */

export const snapshotsRoot = () => path.join(dataDir, 'agent-snapshots');
/** 不进快照的目录：能重新生成，或者有自己的历史（.git）。真实项目里常见的依赖、构建缓存也在这里 */
const SKIP = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', '.next', '.nuxt', '.turbo', '.gradle', '.cache', '.pnpm-store', 'DerivedData']);
/** maxFiles：自己设置的工作目录（可能指向很大的项目，甚至主目录）超过这么多文件就不做快照，免得每次运行前卡很久 */
export const SNAPSHOT_LIMITS = { keep: 5, maxAgeMs: 3 * 24 * 3600_000, maxCopyBytes: 1024 ** 3, maxListed: 500, maxFiles: 50_000 };

type BotLike = { id: string; agentConfig?: { cwd?: string } | null };
const runDir = (botId: string, runId: string) => path.join(snapshotsRoot(), botId, runId);
const metaFile = (botId: string, runId: string) => path.join(snapshotsRoot(), botId, `${runId}.json`);
const safeId = (id: string) => /^[A-Za-z0-9_-]{1,80}$/.test(id);

/** src：做快照时的工作目录（之后 Bot 换了工作目录，对比和恢复仍然对着当时那个目录；旧快照没有这一项，是默认暂存目录） */
export interface SnapshotMeta { runId: string; createdAt: number; method: 'clone' | 'copy'; files: number; bytes: number; src?: string }

/** 这个 Bot 用的是默认暂存工作目录吗（审批策略按它区分：暂存目录里的命令全部放行，见 lib/policy.ts） */
export function usesScratchWorkdir(bot: BotLike): boolean {
  const custom = bot.agentConfig?.cwd?.trim();
  return !custom || path.resolve(custom) === path.resolve(defaultAgentCwd(bot.id));
}

/** 这个 Bot 实际的本机工作目录 */
export const workdirOf = (bot: BotLike) => path.resolve(usesScratchWorkdir(bot) ? defaultAgentCwd(bot.id) : bot.agentConfig!.cwd!.trim());

/** 不给它做快照的目录：根目录、主目录和它的上级（太大，而且不像是一个项目） */
function tooBroad(dir: string): boolean {
  const d = path.resolve(dir);
  const home = path.resolve(os.homedir());
  return d === path.parse(d).root || d === home || home.startsWith(`${d}${path.sep}`);
}

type Entry = { rel: string; kind: 'file' | 'dir' | 'link'; size: number; mtimeMs: number };
class TooManyFiles extends Error {}

/**
 * 遍历目录树（跳过 SKIP 里的目录和 avoid 这个路径——工作目录包含 Niuma Bot 的数据目录时，不能把快照自己也收进去），
 * 返回相对路径和类型。超过 maxFiles 抛 TooManyFiles
 */
export async function walk(root: string, opts: { avoid?: string; maxFiles?: number } = {}): Promise<Entry[]> {
  const out: Entry[] = [];
  const avoid = opts.avoid ? path.resolve(opts.avoid) : null;
  const visit = async (rel: string) => {
    let entries: import('node:fs').Dirent[];
    try { entries = await fs.readdir(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory() && SKIP.has(e.name)) continue;
      const r = rel ? path.join(rel, e.name) : e.name;
      if (avoid && path.resolve(root, r) === avoid) continue;
      if (opts.maxFiles && out.length >= opts.maxFiles) throw new TooManyFiles();
      const st = await fs.lstat(path.join(root, r)).catch(() => null);
      if (!st) continue;
      if (st.isSymbolicLink()) out.push({ rel: r, kind: 'link', size: 0, mtimeMs: st.mtimeMs });
      else if (st.isDirectory()) { out.push({ rel: r, kind: 'dir', size: 0, mtimeMs: st.mtimeMs }); await visit(r); }
      else if (st.isFile()) out.push({ rel: r, kind: 'file', size: st.size, mtimeMs: st.mtimeMs });
    }
  };
  await visit('');
  return out;
}

/** 复制一个文件：能克隆就克隆，保留修改时间（对比改动时要用） */
async function copyEntry(src: string, dst: string, kind: 'file' | 'link', mtimeMs: number) {
  await fs.mkdir(path.dirname(dst), { recursive: true });
  if (kind === 'link') {
    await fs.rm(dst, { force: true });
    await fs.symlink(await fs.readlink(src), dst);
    return;
  }
  await fs.copyFile(src, dst, fsc.COPYFILE_FICLONE);
  const t = new Date(mtimeMs);
  await fs.utimes(dst, t, t);
}

/** 这块磁盘上能用的克隆参数（macOS：cp -c；Linux：cp --reflink=always）；不支持返回 null */
export async function cloneArgs(dir: string): Promise<string[] | null> {
  const a = path.join(dir, `.clone-probe-${process.pid}`);
  const b = `${a}-copy`;
  const args = process.platform === 'darwin' ? ['-c', '-p'] : ['--reflink=always', '-p'];
  try {
    await fs.writeFile(a, 'x');
    await exec('cp', [...args, a, b], { timeout: 10_000 });
    return args;
  } catch {
    return null;
  } finally {
    await fs.rm(a, { force: true });
    await fs.rm(b, { force: true });
  }
}

/** 删掉快照里不需要的目录（node_modules、.git，可能嵌在子目录里） */
async function removeSkipped(root: string) {
  const visit = async (dir: string) => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const p = path.join(dir, e.name);
      if (SKIP.has(e.name)) await fs.rm(p, { recursive: true, force: true });
      else await visit(p);
    }
  };
  await visit(root);
}

/** 按真实路径（最近一级已存在的目录）判断 dir 在不在 root 里 */
async function realInside(dir: string, root: string): Promise<boolean> {
  const realRoot = await fs.realpath(root).catch(() => root);
  let cur = dir;
  for (let i = 0; i < 64; i++) {
    const real = await fs.realpath(cur).catch(() => null);
    if (real) return real === realRoot || real.startsWith(`${realRoot}${path.sep}`);
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
  return false;
}

/**
 * 按条目整体克隆（一次 cp 一个条目，比逐个文件快得多）。
 * 某个条目包含 avoid（快照目录）时，进到它里面逐个克隆，跳过 avoid 本身
 */
export async function cloneTree(src: string, dst: string, clone: string[], avoid: string) {
  await fs.mkdir(dst, { recursive: true });
  for (const name of await fs.readdir(src).catch(() => [] as string[])) {
    if (SKIP.has(name)) continue;
    const from = path.join(src, name);
    if (from === avoid) continue;
    if (avoid.startsWith(`${from}${path.sep}`)) {
      await cloneTree(from, path.join(dst, name), clone, avoid);
      continue;
    }
    await exec('cp', [...clone, '-R', from, `${dst}${path.sep}`], { timeout: 120_000 });
  }
}

/** 两个路径在不在同一块磁盘上（克隆只能在同一块磁盘里做） */
async function sameDevice(a: string, b: string) {
  const [x, y] = await Promise.all([fs.stat(a).catch(() => null), fs.stat(b).catch(() => null)]);
  return !!x && !!y && x.dev === y.dev;
}

/**
 * 运行开始前给工作目录做快照。默认暂存目录和自己设置的目录（比如真实项目）都做。
 * 不做（目录太大、太宽、出错）时返回原因，不影响运行
 */
export async function takeSnapshot(bot: BotLike, runId: string): Promise<{ ok: true; meta: SnapshotMeta } | { ok: false; reason: string }> {
  if (!safeId(bot.id) || !safeId(runId)) return { ok: false, reason: '编号不合法' };
  const src = workdirOf(bot);
  if (tooBroad(src)) return { ok: false, reason: `工作目录 ${src} 是根目录或主目录，太大，不做快照` };
  if (!(await fs.stat(src).catch(() => null))?.isDirectory()) return { ok: false, reason: `工作目录 ${src} 不存在` };
  const avoid = path.resolve(snapshotsRoot());
  let entries: Entry[];
  try {
    entries = await walk(src, { avoid, maxFiles: SNAPSHOT_LIMITS.maxFiles });
  } catch (e) {
    if (e instanceof TooManyFiles) return { ok: false, reason: `工作目录里的文件超过 ${SNAPSHOT_LIMITS.maxFiles} 个，不做快照` };
    throw e;
  }
  const dst = runDir(bot.id, runId);
  await fs.mkdir(dst, { recursive: true });
  const clone = (await sameDevice(src, dst)) ? await cloneArgs(dst) : null;
  const bytes = entries.reduce((n, e) => n + e.size, 0);
  if (clone) {
    try {
      await cloneTree(src, dst, clone, avoid);
    } catch (e: any) {
      // 半截的快照没有元数据，清理不到：这里删掉
      await fs.rm(dst, { recursive: true, force: true });
      return { ok: false, reason: `克隆工作目录失败：${String(e?.message ?? e).slice(0, 200)}` };
    }
    await removeSkipped(dst);
  } else {
    if (bytes > SNAPSHOT_LIMITS.maxCopyBytes) {
      await fs.rm(dst, { recursive: true, force: true });
      return { ok: false, reason: `这块磁盘不支持快速克隆，工作目录有 ${Math.round(bytes / 1048576)} MB，超过上限，不做快照` };
    }
    for (const e of entries) {
      if (e.kind === 'dir') await fs.mkdir(path.join(dst, e.rel), { recursive: true });
      else await copyEntry(path.join(src, e.rel), path.join(dst, e.rel), e.kind, e.mtimeMs).catch(() => {});
    }
  }
  const meta: SnapshotMeta = { runId, createdAt: Date.now(), method: clone ? 'clone' : 'copy', files: entries.filter((e) => e.kind !== 'dir').length, bytes, src };
  await fs.writeFile(metaFile(bot.id, runId), JSON.stringify(meta));
  await prune(bot.id).catch(() => {});
  return { ok: true, meta };
}

async function listMetas(botId: string): Promise<SnapshotMeta[]> {
  const dir = path.join(snapshotsRoot(), botId);
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  const metas: SnapshotMeta[] = [];
  for (const n of names.filter((x) => x.endsWith('.json'))) {
    try { metas.push(JSON.parse(await fs.readFile(path.join(dir, n), 'utf8'))); } catch { /* 坏的元数据跳过 */ }
  }
  return metas.sort((a, b) => b.createdAt - a.createdAt);
}

/** 只留最近几次、不超过几天的快照 */
export async function prune(botId: string, now = Date.now()) {
  const metas = await listMetas(botId);
  for (const [i, m] of metas.entries()) {
    if (i < SNAPSHOT_LIMITS.keep && now - m.createdAt <= SNAPSHOT_LIMITS.maxAgeMs) continue;
    await fs.rm(runDir(botId, m.runId), { recursive: true, force: true });
    await fs.rm(metaFile(botId, m.runId), { force: true });
  }
}

/** 这个 Bot 现在有快照的运行 */
export async function snapshotRuns(botId: string): Promise<string[]> {
  if (!safeId(botId)) return [];
  return (await listMetas(botId)).map((m) => m.runId);
}

export interface WorkdirChanges { available: boolean; createdAt?: number; workdir?: string; deleted: string[]; modified: string[]; truncated: boolean }

/** 和快照比：工作目录里哪些文件被删了、被改了（新建的不算，恢复时也不动它们） */
export async function workdirChanges(bot: BotLike, runId: string): Promise<WorkdirChanges> {
  const none = { available: false, deleted: [], modified: [], truncated: false };
  if (!safeId(bot.id) || !safeId(runId)) return none;
  const meta = (await listMetas(bot.id)).find((m) => m.runId === runId);
  if (!meta) return none;
  const snap = runDir(bot.id, runId);
  const cur = meta.src ?? defaultAgentCwd(bot.id);
  const deleted: string[] = [];
  const modified: string[] = [];
  for (const e of await walk(snap)) {
    if (e.kind === 'dir') continue;
    const st = await fs.lstat(path.join(cur, e.rel)).catch(() => null);
    if (!st) { deleted.push(e.rel); continue; }
    if (e.kind === 'link') {
      const [a, b] = await Promise.all([fs.readlink(path.join(snap, e.rel)).catch(() => ''), fs.readlink(path.join(cur, e.rel)).catch(() => null)]);
      if (a !== b) modified.push(e.rel);
    } else if (!st.isFile() || st.size !== e.size || Math.abs(st.mtimeMs - e.mtimeMs) > 1) modified.push(e.rel);
  }
  const max = SNAPSHOT_LIMITS.maxListed;
  return { available: true, createdAt: meta.createdAt, workdir: cur, deleted: deleted.slice(0, max), modified: modified.slice(0, max), truncated: deleted.length > max || modified.length > max };
}

/**
 * 把被删、被改的文件恢复成快照里的样子。paths 不传就是全部。
 * 只接受快照里真有的相对路径（不能借 ../ 写到工作目录外）；新建的文件不动。
 */
export async function restoreFromSnapshot(bot: BotLike, runId: string, paths?: string[]): Promise<{ restored: string[]; skipped: string[] }> {
  const changes = await workdirChanges(bot, runId);
  if (!changes.available) throw Object.assign(new Error('这次运行没有快照（可能已经过期清理了）'), { statusCode: 404 });
  const candidates = new Set([...changes.deleted, ...changes.modified]);
  const wanted = paths ?? [...candidates];
  const snap = runDir(bot.id, runId);
  const cur = path.resolve(changes.workdir ?? defaultAgentCwd(bot.id));
  const restored: string[] = [];
  const skipped: string[] = [];
  for (const rel of wanted) {
    const target = path.resolve(cur, rel);
    if (!candidates.has(rel) || !target.startsWith(`${cur}${path.sep}`)) { skipped.push(rel); continue; }
    const st = await fs.lstat(path.join(snap, rel)).catch(() => null);
    if (!st) { skipped.push(rel); continue; }
    // 现在那个位置是个目录（运行里新建的）：不动它，跳过
    const existing = await fs.lstat(target).catch(() => null);
    if (existing?.isDirectory()) { skipped.push(rel); continue; }
    // 中间某一级被换成了指向外面的链接：不能借道写到工作目录外
    if (!(await realInside(path.dirname(target), cur))) { skipped.push(rel); continue; }
    if (existing && existing.isSymbolicLink() !== st.isSymbolicLink()) await fs.rm(target, { force: true });
    await copyEntry(path.join(snap, rel), target, st.isSymbolicLink() ? 'link' : 'file', st.mtimeMs);
    restored.push(rel);
  }
  return { restored, skipped };
}
