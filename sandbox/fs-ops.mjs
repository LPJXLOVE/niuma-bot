// 文件操作（读、写、列目录）。守护进程直接调用；以某个 Bot 的身份操作时，由 fs-helper.mjs 在那个 Bot 的 uid 下调用，
// 这样「能不能读写」由系统权限决定，不靠路径检查（符号链接、并发替换都绕不过去）。
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const ROOT = path.resolve(process.env.WORKSPACE || '/workspace');
const STRICT_ROOT = process.env.STRICT_ROOT === '1';
const MAX_OUTPUT = 60_000;

export function resolvePath(p = '.') {
  const abs = path.resolve(ROOT, p);
  if (STRICT_ROOT && abs !== ROOT && !abs.startsWith(ROOT + path.sep)) throw new Error(`路径必须在工作区 ${ROOT} 内`);
  return abs;
}

export const clip = (s) => (s.length > MAX_OUTPUT ? s.slice(0, MAX_OUTPUT / 2) + `\n…[已截断 ${s.length - MAX_OUTPUT} 字符]…\n` + s.slice(-MAX_OUTPUT / 2) : s);

export async function fsRead({ path: p, offset = 0, limit = 2000 }) {
  const text = await readFile(resolvePath(p), 'utf8');
  const lines = text.split('\n');
  return { path: resolvePath(p), totalLines: lines.length, content: clip(lines.slice(offset, offset + limit).join('\n')) };
}

export async function fsWrite({ path: p, content, encoding }) {
  const abs = resolvePath(p);
  await mkdir(path.dirname(abs), { recursive: true });
  const data = encoding === 'base64' ? Buffer.from(content ?? '', 'base64') : (content ?? '');
  await writeFile(abs, data);
  return { path: abs, bytes: Buffer.byteLength(data) };
}

export async function fsList({ path: p = '.' }) {
  const abs = resolvePath(p);
  const entries = await readdir(abs, { withFileTypes: true });
  const items = await Promise.all(
    entries.filter((e) => e.name !== '.browser-profile' && e.name !== '.bots').slice(0, 500).map(async (e) => {
      const s = await stat(path.join(abs, e.name)).catch(() => null);
      return { name: e.name, type: e.isDirectory() ? 'dir' : 'file', size: s?.size ?? 0, modified: s?.mtime.toISOString() };
    }),
  );
  return { path: abs, items };
}

/**
 * 用一组文件整体替换一个目录的内容（先写到旁边的临时目录，再换过去）。
 * files: [{path: 相对 dir 的路径, content}]；路径不能跳出 dir。
 */
export async function fsExportDir({ path: p, files }) {
  const dir = resolvePath(p);
  const tmp = `${dir}.tmp-${process.pid}`;
  await rm(tmp, { recursive: true, force: true });
  await mkdir(tmp, { recursive: true });
  for (const f of files ?? []) {
    const abs = path.resolve(tmp, f.path);
    if (abs !== tmp && !abs.startsWith(tmp + path.sep)) throw new Error(`文件路径不能跳出目录：${f.path}`);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, f.content ?? '');
  }
  await rm(dir, { recursive: true, force: true });
  await rename(tmp, dir);
  return { path: dir, files: (files ?? []).length };
}

/** 递归读一个目录下指定后缀的文本文件；超过数量或大小的跳过并说明 */
export async function fsReadDir({ path: p, ext = '.md', maxFiles = 500, maxBytes = 100_000 }) {
  const dir = resolvePath(p);
  const files = [];
  const skipped = [];
  const walk = async (d) => {
    let entries;
    try { entries = await readdir(d, { withFileTypes: true }); } catch (e) { if (e?.code === 'ENOENT') return; throw e; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(d, e.name);
      if (e.isDirectory()) { await walk(abs); continue; }
      if (!e.isFile() || !e.name.endsWith(ext)) continue;
      const rel = path.relative(dir, abs);
      if (files.length >= maxFiles) { skipped.push({ path: rel, reason: '文件太多' }); continue; }
      const st = await stat(abs);
      if (st.size > maxBytes) { skipped.push({ path: rel, reason: '文件太大' }); continue; }
      files.push({ path: rel, content: await readFile(abs, 'utf8'), modified: st.mtime.toISOString() });
    }
  };
  await walk(dir);
  return { path: dir, files, skipped };
}

export const OPS = { read: fsRead, write: fsWrite, list: fsList, exportDir: fsExportDir, readDir: fsReadDir };
