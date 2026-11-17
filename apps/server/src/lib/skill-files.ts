/**
 * 技能附带的文件：放在 data/skill-files/<技能ID>/ 下，不进数据库。
 * 所有路径都是相对路径；拒绝绝对路径、.. 和软链接。
 */
import { lstat, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { repoRoot } from './paths.js';

export const MAX_FILES = 200;
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 20 * 1024 * 1024;

export interface SkillFile { path: string; size: number }

const bad = (msg: string) => Object.assign(new Error(msg), { statusCode: 400 });

export const skillFilesRoot = path.join(repoRoot, 'data', 'skill-files');
export const skillDir = (skillId: string) => path.join(skillFilesRoot, skillId);
export const teamSkillDir = (id: string) => path.join(skillFilesRoot, 'team', id);
export const importRoot = path.join(repoRoot, 'data', 'skill-import');

/** 规范化相对路径：统一成 / 分隔，拒绝绝对路径、.. 、空字节 */
export function normalizeRel(p: string): string {
  if (typeof p !== 'string' || !p) throw bad('文件路径不能为空');
  if (p.includes('\0')) throw bad('文件路径不合法');
  const s = p.replace(/\\/g, '/');
  if (s.startsWith('/') || /^[a-zA-Z]:/.test(s)) throw bad('文件路径必须是相对路径');
  const parts = s.split('/').filter((x) => x && x !== '.');
  if (!parts.length || parts.some((x) => x === '..')) throw bad('文件路径不能包含 ..');
  const out = parts.join('/');
  if (out.length > 300) throw bad('文件路径太长');
  if (out === 'SKILL.md' || out === '.openbot-managed') throw bad('这个文件名是保留的');
  return out;
}

function abs(dir: string, rel: string) {
  const full = path.join(dir, ...rel.split('/'));
  if (full !== dir && !full.startsWith(dir + path.sep)) throw bad('文件路径不合法');
  return full;
}

async function walk(dir: string, prefix = ''): Promise<SkillFile[]> {
  const entries = await readdir(path.join(dir, prefix), { withFileTypes: true }).catch(() => []);
  const out: SkillFile[] = [];
  for (const e of entries) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) out.push(...(await walk(dir, rel)));
    else if (e.isFile()) out.push({ path: rel, size: (await stat(path.join(dir, rel))).size });
  }
  return out;
}

export async function listFiles(dir: string): Promise<SkillFile[]> {
  return (await walk(dir)).sort((a, b) => a.path.localeCompare(b.path));
}

export async function readSkillFile(dir: string, rel: string): Promise<Buffer | null> {
  const full = abs(dir, normalizeRel(rel));
  const st = await lstat(full).catch(() => null);
  if (!st || !st.isFile()) return null; // 软链接不是普通文件，也会被挡掉
  return readFile(full);
}

/** 写入一个文件，检查数量和大小限制（覆盖同名文件时不重复计数） */
export async function writeSkillFile(dir: string, rel: string, data: Buffer) {
  const r = normalizeRel(rel);
  if (data.length > MAX_FILE_BYTES) throw bad(`单个文件不能超过 ${MAX_FILE_BYTES / 1024 / 1024} MB`);
  const others = (await listFiles(dir)).filter((f) => f.path !== r);
  if (others.length >= MAX_FILES) throw bad(`一个技能最多附带 ${MAX_FILES} 个文件`);
  if (others.reduce((n, f) => n + f.size, 0) + data.length > MAX_TOTAL_BYTES) throw bad(`一个技能的文件总大小不能超过 ${MAX_TOTAL_BYTES / 1024 / 1024} MB`);
  const full = abs(dir, r);
  // 路径上任何一段是软链接都拒绝
  let cur = dir;
  for (const seg of r.split('/').slice(0, -1)) {
    cur = path.join(cur, seg);
    const st = await lstat(cur).catch(() => null);
    if (st?.isSymbolicLink()) throw bad('文件路径不合法');
  }
  await mkdir(path.dirname(full), { recursive: true });
  const ex = await lstat(full).catch(() => null);
  if (ex?.isSymbolicLink()) await rm(full);
  await writeFile(full, data);
  return r;
}

export async function removeSkillFile(dir: string, rel: string): Promise<boolean> {
  const full = abs(dir, normalizeRel(rel));
  const st = await lstat(full).catch(() => null);
  if (!st) return false;
  await rm(full, { force: true });
  // 清理空目录
  let d = path.dirname(full);
  while (d !== dir && d.startsWith(dir + path.sep)) {
    const left = await readdir(d).catch(() => ['x']);
    if (left.length) break;
    await rm(d, { recursive: true, force: true });
    d = path.dirname(d);
  }
  return true;
}

export const removeDir = (dir: string) => rm(dir, { recursive: true, force: true });

/** 把 from 里的文件整体换到 to（先清空 to）；from 不存在时只清空 */
export async function replaceDir(from: string, to: string) {
  const files = await listFiles(from);
  await removeDir(to);
  for (const f of files) {
    const data = await readFile(abs(from, f.path));
    await writeSkillFile(to, f.path, data);
  }
  return files;
}

export const contentTypeOf = (name: string) => {
  const ext = path.extname(name).toLowerCase();
  const m: Record<string, string> = {
    '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.json': 'application/json', '.csv': 'text/csv; charset=utf-8',
    '.html': 'text/plain; charset=utf-8', '.js': 'text/plain; charset=utf-8', '.ts': 'text/plain; charset=utf-8', '.py': 'text/plain; charset=utf-8',
    '.sh': 'text/plain; charset=utf-8', '.yml': 'text/plain; charset=utf-8', '.yaml': 'text/plain; charset=utf-8',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf',
  };
  return m[ext] ?? 'application/octet-stream';
};
