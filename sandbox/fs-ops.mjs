// 文件操作（读、写、列目录）。守护进程直接调用；以某个 Bot 的身份操作时，由 fs-helper.mjs 在那个 Bot 的 uid 下调用，
// 这样「能不能读写」由系统权限决定，不靠路径检查（符号链接、并发替换都绕不过去）。
import { copyFile, glob, link, lstat, mkdir, readdir, readFile, readlink, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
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

// ---------------- 删除前备份（回收站）和撤销 ----------------
// 删除命令执行前，把要删的路径硬链接进这个 Bot 私有目录里的回收站：不复制数据，几乎不占时间和空间，
// rm 之后内容还在回收站里。用户点「撤销」就搬回去。以 Bot 自己的 uid 执行：它删得了的，它就备份得了。
// 回收站在私有目录里（别的 Bot 读不到）；保留 7 天。

const TRASH_KEEP_MS = 7 * 86_400_000;
/** 硬链接不了（别人的、不可写的文件）时退回复制，复制有上限 */
const MAX_COPY_BYTES = 500 * 1024 ** 2;

/**
 * 把 src 原样「搬一份」到 dest：目录逐层新建，文件建硬链接（不复制数据），符号链接照原样重建。
 * 硬链接不了（别人的、不可写的文件，或跨文件系统）就复制，复制累计不超过 MAX_COPY_BYTES。
 * 不用 cp --link：macOS（本机开发驱动）的 cp 没有这个选项。
 */
async function linkTree(src, dest, budget) {
  const st = await lstat(src);
  if (st.isSymbolicLink()) return symlink(await readlink(src), dest);
  if (st.isDirectory()) {
    await mkdir(dest, { mode: st.mode & 0o7777 });
    for (const e of await readdir(src)) await linkTree(path.join(src, e), path.join(dest, e), budget);
    await utimes(dest, st.atime, st.mtime).catch(() => {});
    return;
  }
  if (!st.isFile()) return; // 设备、管道之类不备份
  try {
    await link(src, dest);
  } catch {
    budget.copied += st.size;
    if (budget.copied > MAX_COPY_BYTES) throw new Error(`${src} 不能硬链接，需要复制的内容超过 ${MAX_COPY_BYTES / 1024 ** 2} MB`);
    await copyFile(src, dest);
  }
}

const within = (p, dir) => p === dir || p.startsWith(dir + path.sep);

async function pruneTrash(trashRoot) {
  for (const e of await readdir(trashRoot, { withFileTypes: true }).catch(() => [])) {
    if (!e.isDirectory()) continue;
    const dir = path.join(trashRoot, e.name);
    const s = await stat(dir).catch(() => null);
    if (s && Date.now() - s.mtimeMs > TRASH_KEEP_MS) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** {id, paths, cwd, trashDir}：把 paths（可以带通配符）备份到 trashDir/id。不存在的路径跳过。 */
export async function fsTrash({ id, paths, cwd = '.', trashDir }) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(id))) throw new Error('备份编号不对');
  if (!trashDir || !Array.isArray(paths) || !paths.length) throw new Error('缺少要备份的路径');
  const trashRoot = path.resolve(trashDir);
  const dest = path.join(trashRoot, id);
  await mkdir(trashRoot, { recursive: true });
  await pruneTrash(trashRoot);
  const base = resolvePath(cwd);
  const targets = new Set();
  for (const p of paths.map(String)) {
    const abs = path.resolve(base, p);
    if (/[*?[]/.test(p)) for await (const m of glob(abs)) targets.add(path.resolve(m));
    else targets.add(abs);
  }
  for (const t of targets) {
    resolvePath(t); // 必须在工作区里
    if (t === ROOT || within(trashRoot, t) || within(t, trashRoot)) throw new Error(`不能备份 ${t}（是工作区本身或回收站）`);
    if (within(t, path.join(ROOT, '.browser-profile')) || t === path.join(ROOT, '.bots')) throw new Error(`不能备份 ${t}`);
  }
  await mkdir(dest, { recursive: true });
  const items = [];
  const budget = { copied: 0 };
  try {
    for (const t of targets) {
      const st = await lstat(t).catch(() => null);
      if (!st) continue;
      const slot = String(items.length);
      await mkdir(path.join(dest, slot));
      const to = path.join(dest, slot, path.basename(t));
      try {
        await linkTree(t, to, budget);
      } catch (e) {
        throw new Error(`备份 ${t} 失败：${e?.message ?? e}`);
      }
      items.push({ slot, name: path.basename(t), original: t, type: st.isDirectory() ? 'dir' : st.isSymbolicLink() ? 'link' : 'file' });
    }
  } catch (e) {
    await rm(dest, { recursive: true, force: true });
    throw e;
  }
  if (!items.length) {
    await rm(dest, { recursive: true, force: true });
    return { id, items: [] };
  }
  await writeFile(path.join(dest, 'manifest.json'), JSON.stringify({ id, at: new Date().toISOString(), items }));
  return { id, items: items.map((x) => ({ path: x.original, type: x.type })) };
}

/** {id, trashDir}：把备份搬回原处；原处已经有同名的东西就放在旁边（.restored-时间），不覆盖 */
export async function fsUntrash({ id, trashDir }) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(id))) throw new Error('备份编号不对');
  const dest = path.join(path.resolve(trashDir), id);
  const manifest = JSON.parse(await readFile(path.join(dest, 'manifest.json'), 'utf8').catch(() => { throw new Error('备份不存在或已经过期（保留 7 天）'); }));
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
  const restored = [];
  for (const it of manifest.items) {
    const from = path.join(dest, it.slot, it.name);
    if (!(await lstat(from).catch(() => null))) continue;
    const original = resolvePath(it.original);
    const taken = await lstat(original).catch(() => null);
    const to = taken ? `${original}.restored-${stamp}` : original;
    await mkdir(path.dirname(to), { recursive: true });
    await rename(from, to);
    restored.push({ path: to, renamed: !!taken, original });
  }
  await rm(dest, { recursive: true, force: true });
  return { id, restored };
}

export const OPS = { read: fsRead, write: fsWrite, list: fsList, exportDir: fsExportDir, readDir: fsReadDir, trash: fsTrash, untrash: fsUntrash };
