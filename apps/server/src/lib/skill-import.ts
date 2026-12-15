/**
 * 导入技能：从 GitHub 链接、zip 压缩包或粘贴的文本读取 SKILL.md 和附带文件。
 * 先预览（文件放在临时目录，30 分钟有效），再确认导入。绝不执行导入的文件。
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { redis } from './redis.js';
import { importRoot, MAX_FILES, MAX_FILE_BYTES, MAX_TOTAL_BYTES, normalizeRel, removeDir, writeSkillFile, type SkillFile } from './skill-files.js';

const bad = (msg: string, statusCode = 400) => Object.assign(new Error(msg), { statusCode });
const TTL_SEC = 30 * 60;
const MAX_SKILL_MD = 500 * 1024;
const MAX_ZIP = 25 * 1024 * 1024;

export interface ImportCandidate { name: string; description: string; path: string; url: string }
export interface ImportPreview { token: string; name: string; description: string; content: string; files: SkillFile[]; warnings: string[]; candidates?: ImportCandidate[] }
export interface ImportMeta { botId: string; name: string; description: string; content: string }
export const importDirOf = (token: string) => path.join(importRoot, token);
const metaKey = (token: string) => `skill-import:${token}`;

/** 允许的技能名字符 */
export const normalizeName = (s: string) => s.trim().replace(/[^a-zA-Z0-9_\-一-龥]+/g, '-').replace(/^-+|-+$/g, '');

function unquote(v: string) {
  const s = v.trim();
  if (s.length >= 2 && ((s[0] === '"' && s.endsWith('"')) || (s[0] === "'" && s.endsWith("'")))) {
    const inner = s.slice(1, -1);
    return s[0] === '"' ? inner.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\') : inner.replace(/''/g, "'");
  }
  return s;
}

/** SKILL.md：可选的 YAML 头（name / description / disable-model-invocation）+ 正文 */
export function parseSkillMd(text: string): { name: string; description: string; body: string; hasFrontmatter: boolean; disableModelInvocation: boolean } {
  const t = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const m = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(t);
  if (!m) return { name: '', description: '', body: t.trim(), hasFrontmatter: false, disableModelInvocation: false };
  const fm: Record<string, string> = {};
  let key = '';
  let block: string | null = null; // 块标量：'>' 折叠，'|' 保留换行
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z_][\w-]*):[ \t]*(.*)$/.exec(line);
    if (kv) {
      key = kv[1];
      const v = kv[2].trim();
      if (/^[>|][+-]?$/.test(v)) { block = v[0]; fm[key] = ''; } else { block = null; fm[key] = unquote(v); }
    } else if (key && /^\s+\S/.test(line)) {
      const piece = line.trim();
      fm[key] = fm[key] ? fm[key] + (block === '|' ? '\n' : ' ') + piece : piece;
    }
  }
  const disableRaw = (fm['disable-model-invocation'] ?? '').trim().toLowerCase();
  return {
    name: fm.name ?? '',
    description: fm.description ?? '',
    body: t.slice(m[0].length).trim(),
    hasFrontmatter: true,
    disableModelInvocation: disableRaw === 'true' || disableRaw === 'yes' || disableRaw === '1',
  };
}

interface Raw { name: string; files: Map<string, Buffer>; skillMd: string }

/** GitHub 链接 → 仓库、分支、路径 */
export function parseGithubUrl(url: string) {
  let u: URL;
  try { u = new URL(url.trim()); } catch { throw bad('链接格式不对'); }
  if (u.hostname !== 'github.com' && u.hostname !== 'www.github.com') throw bad('目前只支持 github.com 的链接');
  const seg = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (seg.length < 2) throw bad('链接里要包含「用户/仓库」');
  const [owner, repoRaw, kind, ref, ...rest] = seg;
  const repo = repoRaw.replace(/\.git$/, '');
  if (!kind) return { owner, repo, ref: '', dir: [] as string[] };
  if (kind === 'tree' && ref) return { owner, repo, ref, dir: rest };
  if (kind === 'blob' && ref) return { owner, repo, ref, dir: /^skill\.md$/i.test(rest[rest.length - 1] ?? '') ? rest.slice(0, -1) : rest };
  throw bad('链接要指向仓库、文件夹（tree）或 SKILL.md（blob）');
}

const IGNORED_DIRS = new Set(['.git', '.github', '.vscode', '.idea', 'node_modules', '__MACOSX', '.pytest_cache', '__pycache__']);
const IGNORED_FILES = new Set([
  '.gitignore', '.gitattributes', '.ds_store', '.editorconfig', '.npmrc',
  'license', 'license.md', 'license.txt', 'changelog.md', 'code_of_conduct.md', 'contributing.md',
]);

/** 过滤 Git 仓库里的非技能杂项文件（CI、编辑器配置、许可证、缓存等），避免污染技能包 */
export function isRepoNoisePath(relPath: string): boolean {
  const segs = relPath.replace(/\\/g, '/').split('/').filter(Boolean);
  if (!segs.length) return true;
  for (let i = 0; i < segs.length - 1; i++) {
    if (IGNORED_DIRS.has(segs[i])) return true;
  }
  const base = segs[segs.length - 1].toLowerCase();
  if (IGNORED_FILES.has(base)) return true;
  return false;
}

function classifyNetworkError(err: unknown): string {
  const e = err as any;
  const name = e?.name ?? '';
  const code = e?.cause?.code ?? e?.code ?? '';
  if (name === 'TimeoutError' || name === 'AbortError' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT') {
    return '连接 GitHub 超时，请检查网络或代理后重试';
  }
  if (code) return `连不上 GitHub（${code}），请检查网络或代理后重试`;
  return '连不上 GitHub，请稍后再试';
}

async function ghFetch(url: string, asJson: boolean) {
  const base = (process.env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/$/, '');
  const headers: Record<string, string> = { 'user-agent': 'openbot', ...(asJson ? { accept: 'application/vnd.github+json' } : {}) };
  if (process.env.GITHUB_TOKEN && url.startsWith(base)) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  let res: Response | null = null;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      res = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
      break;
    } catch (e) {
      lastErr = e;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
  }
  if (!res) {
    console.warn('[skill-import] ghFetch failed:', url, (lastErr as any)?.cause?.code ?? (lastErr as any)?.message ?? lastErr);
    throw bad(classifyNetworkError(lastErr), 502);
  }
  if (res.status === 404) throw bad('找不到这个地址：仓库不存在、不是公开的，或路径写错了', 404);
  if (res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')) throw bad('GitHub 访问太频繁了，请过一会儿再试', 429);
  if (!res.ok) throw bad(`GitHub 返回了错误（${res.status}）`, 502);
  return res;
}

type GithubFetchResult =
  | { kind: 'raw'; raw: Raw }
  | { kind: 'candidates'; candidates: ImportCandidate[] };

/** 优先走 codeload 单次 zip 下载（1 次请求、不消耗 GitHub API 限额、避免多连接闪断）；失败时返回 null 回退到 Contents API */
async function tryFetchGithubZip(owner: string, repo: string, ref: string, dir: string[], warnings: string[]): Promise<GithubFetchResult | null> {
  if (process.env.GITHUB_API_BASE || process.env.GITHUB_TOKEN) return null;
  const zipUrl = `https://codeload.github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/zip/${encodeURIComponent(ref || 'HEAD')}`;
  let res: Response | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      res = await fetch(zipUrl, { headers: { 'user-agent': 'openbot' }, signal: AbortSignal.timeout(30_000) });
      break;
    } catch {
      if (attempt < 1) await new Promise((r) => setTimeout(r, 400));
    }
  }
  if (!res || !res.ok) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_ZIP) return null;

  const entries: { name: string; repoRel: string; size: number }[] = [];
  let rootPrefix = '';
  try {
    unzipSync(new Uint8Array(buf), {
      filter: (f) => {
        if (f.name.endsWith('/')) return false;
        const slash = f.name.indexOf('/');
        if (slash < 0) return false;
        if (!rootPrefix) rootPrefix = f.name.slice(0, slash);
        const repoRel = f.name.slice(slash + 1);
        if (!repoRel || isRepoNoisePath(repoRel)) return false;
        entries.push({ name: f.name, repoRel, size: f.originalSize });
        return false;
      },
    });
  } catch {
    return null;
  }

  const subPrefix = dir.length ? `${dir.join('/')}/` : '';
  const scoped = subPrefix
    ? entries.filter((e) => e.repoRel.startsWith(subPrefix)).map((e) => ({ ...e, rel: e.repoRel.slice(subPrefix.length) }))
    : entries.map((e) => ({ ...e, rel: e.repoRel }));

  if (!scoped.length) return null;

  let targetPrefix = '';
  let mdEntry = scoped.find((e) => /^skill\.md$/i.test(e.rel));

  // 根目录没有 SKILL.md 时：扫描子目录里的 SKILL.md（单技能自动定位，多技能返回候选列表供点选）
  if (!mdEntry) {
    const nestedMds = scoped
      .filter((e) => /^skill\.md$/i.test(path.posix.basename(e.rel)))
      .sort((a, b) => a.rel.split('/').length - b.rel.split('/').length || a.rel.localeCompare(b.rel));
    if (!nestedMds.length) throw bad('这个文件夹里没有 SKILL.md');
    if (nestedMds.length === 1) {
      mdEntry = nestedMds[0];
      targetPrefix = mdEntry.rel.slice(0, mdEntry.rel.length - path.posix.basename(mdEntry.rel).length);
      warnings.push(`已自动定位到子目录 ${targetPrefix.replace(/\/$/, '')}/SKILL.md`);
    } else {
      // 多技能仓库：直接从内存 zip 中提取所有候选技能的 name 和 description
      const keepMds = new Set(nestedMds.slice(0, 60).map((e) => e.name));
      const extracted = unzipSync(new Uint8Array(buf), { filter: (f) => keepMds.has(f.name) });
      // 从 zip 顶层目录推断分支名（codeload 命名格式：<repo>-<ref>），否则用传入 ref 或 HEAD
      const guessedRef = ref || (rootPrefix.startsWith(`${repo}-`) ? rootPrefix.slice(repo.length + 1) : 'HEAD');
      const candidates: ImportCandidate[] = nestedMds.slice(0, 60).map((e) => {
        const subDir = e.repoRel.slice(0, e.repoRel.length - path.posix.basename(e.repoRel).length).replace(/\/$/, '');
        const parsed = parseSkillMd(Buffer.from(extracted[e.name]).toString('utf8'));
        const folderName = subDir.split('/').filter(Boolean).pop() ?? repo;
        return {
          name: parsed.name || folderName,
          description: parsed.description,
          path: subDir,
          url: `https://github.com/${owner}/${repo}/tree/${encodeURIComponent(guessedRef)}/${subDir.split('/').map(encodeURIComponent).join('/')}`,
        };
      });
      return { kind: 'candidates', candidates };
    }
  }

  if (mdEntry.size > MAX_SKILL_MD) throw bad('SKILL.md 太大了');
  const others = scoped
    .filter((e) => e.rel.startsWith(targetPrefix) && e.name !== mdEntry!.name)
    .map((e) => ({ ...e, rel: e.rel.slice(targetPrefix.length) }));

  if (others.length > MAX_FILES) throw bad(`文件太多了：一个技能最多附带 ${MAX_FILES} 个文件`);
  let total = 0;
  for (const it of others) {
    if (it.size > MAX_FILE_BYTES) throw bad(`文件 ${it.rel} 太大了（单个不能超过 ${MAX_FILE_BYTES / 1024 / 1024} MB）`);
    total += it.size;
  }
  if (total > MAX_TOTAL_BYTES) throw bad(`文件总大小超过了 ${MAX_TOTAL_BYTES / 1024 / 1024} MB`);

  const keep = new Set([mdEntry.name, ...others.map((e) => e.name)]);
  const out = unzipSync(new Uint8Array(buf), { filter: (f) => keep.has(f.name) });
  const files = new Map<string, Buffer>();
  for (const it of others) files.set(it.rel, Buffer.from(out[it.name]));
  const finalFolder = targetPrefix ? targetPrefix.split('/').filter(Boolean).pop() : dir[dir.length - 1];
  return { kind: 'raw', raw: { name: finalFolder ?? repo, files, skillMd: Buffer.from(out[mdEntry.name]).toString('utf8') } };
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      await fn(items[idx]);
    }
  });
  await Promise.all(workers);
}

async function fetchGithub(url: string, warnings: string[]): Promise<GithubFetchResult> {
  const { owner, repo, ref, dir } = parseGithubUrl(url);
  const zipped = await tryFetchGithubZip(owner, repo, ref, dir, warnings);
  if (zipped) return zipped;

  const base = (process.env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/$/, '');
  const api = (p: string) => `${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${p.split('/').filter(Boolean).map(encodeURIComponent).join('/')}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`;
  const files = new Map<string, Buffer>();
  const toDownload: { rel: string; downloadUrl: string; isMd: boolean }[] = [];
  let total = 0;
  let count = 0;

  const walk = async (rel: string): Promise<void> => {
    const list: any = await (await ghFetch(api(rel ? `${dir.join('/')}/${rel}`.replace(/^\//, '') : dir.join('/')), true)).json();
    if (!Array.isArray(list)) throw bad('这个地址指向的是单个文件，请换成文件夹或 SKILL.md 所在的文件夹');
    if (!rel && !list.some((x: any) => x.type === 'file' && x.name === 'SKILL.md')) throw bad('这个文件夹里没有 SKILL.md');
    const subdirs: string[] = [];
    for (const it of list) {
      const r = rel ? `${rel}/${it.name}` : it.name;
      if (it.type === 'dir') {
        if (!IGNORED_DIRS.has(it.name)) subdirs.push(r);
        continue;
      }
      if (it.type !== 'file') { warnings.push(`已跳过 ${r}（不是普通文件）`); continue; }
      const isMd = r === 'SKILL.md';
      if (!isMd) {
        if (isRepoNoisePath(r)) continue;
        if (++count > MAX_FILES) throw bad(`文件太多了：一个技能最多附带 ${MAX_FILES} 个文件`);
        if (it.size > MAX_FILE_BYTES) throw bad(`文件 ${r} 太大了（单个不能超过 ${MAX_FILE_BYTES / 1024 / 1024} MB）`);
        total += it.size;
        if (total > MAX_TOTAL_BYTES) throw bad(`文件总大小超过了 ${MAX_TOTAL_BYTES / 1024 / 1024} MB`);
      }
      if (!it.download_url) throw bad(`无法下载 ${r}`);
      toDownload.push({ rel: r, downloadUrl: it.download_url, isMd });
    }
    if (subdirs.length) await mapLimit(subdirs, 4, (sub) => walk(sub));
  };

  await walk('');
  await mapLimit(toDownload, 4, async ({ rel, downloadUrl, isMd }) => {
    const buf = Buffer.from(await (await ghFetch(downloadUrl, false)).arrayBuffer());
    if (buf.length > (isMd ? MAX_SKILL_MD : MAX_FILE_BYTES)) throw bad(`文件 ${rel} 太大了`);
    files.set(rel, buf);
  });

  const md = files.get('SKILL.md')!;
  files.delete('SKILL.md');
  return { kind: 'raw', raw: { name: dir[dir.length - 1] ?? repo, files, skillMd: md.toString('utf8') } };
}

async function fromZip(buf: Buffer, warnings: string[]): Promise<Raw> {
  if (buf.length > MAX_ZIP) throw bad('压缩包太大了');
  const names: { name: string; size: number }[] = [];
  try {
    unzipSync(new Uint8Array(buf), { filter: (f) => { names.push({ name: f.name, size: f.originalSize }); return false; } });
  } catch { throw bad('无法读取这个压缩包，请确认是 zip 格式'); }
  const real = names.filter((n) => !n.name.endsWith('/') && !n.name.startsWith('__MACOSX/') && !n.name.includes('/__MACOSX/') && path.posix.basename(n.name) !== '.DS_Store');
  const mds = real.filter((n) => /^skill\.md$/i.test(path.posix.basename(n.name))).sort((a, b) => a.name.split('/').length - b.name.split('/').length || a.name.localeCompare(b.name));
  if (!mds.length) throw bad('压缩包里没有 SKILL.md');
  const md = mds[0];
  if (mds[1] && mds[1].name.split('/').length === md.name.split('/').length) warnings.push(`压缩包里有多个 SKILL.md，使用了 ${md.name}`);
  const prefix = md.name.slice(0, md.name.length - path.posix.basename(md.name).length);
  const inside = real.filter((n) => n.name.startsWith(prefix) && n.name !== md.name);
  if (inside.length > MAX_FILES) throw bad(`文件太多了：一个技能最多附带 ${MAX_FILES} 个文件`);
  let total = 0;
  for (const n of inside) {
    if (n.size > MAX_FILE_BYTES) throw bad(`文件 ${n.name.slice(prefix.length)} 太大了（单个不能超过 ${MAX_FILE_BYTES / 1024 / 1024} MB）`);
    total += n.size;
  }
  if (total > MAX_TOTAL_BYTES) throw bad(`文件总大小超过了 ${MAX_TOTAL_BYTES / 1024 / 1024} MB`);
  if (md.size > MAX_SKILL_MD) throw bad('SKILL.md 太大了');
  const keep = new Set([md.name, ...inside.map((n) => n.name)]);
  const out = unzipSync(new Uint8Array(buf), { filter: (f) => keep.has(f.name) });
  const files = new Map<string, Buffer>();
  for (const n of inside) files.set(n.name.slice(prefix.length), Buffer.from(out[n.name]));
  const folder = prefix.split('/').filter(Boolean).pop() ?? '';
  return { name: folder, files, skillMd: Buffer.from(out[md.name]).toString('utf8') };
}

/** 清理超过 30 分钟的临时目录（尽力而为） */
async function sweep() {
  const dirs = await readdir(importRoot).catch(() => [] as string[]);
  for (const d of dirs) {
    const st = await stat(path.join(importRoot, d)).catch(() => null);
    if (st && Date.now() - st.mtimeMs > TTL_SEC * 1000) await rm(path.join(importRoot, d), { recursive: true, force: true }).catch(() => {});
  }
}

export type ImportSource =
  | { type: 'github'; url: string }
  | { type: 'zip'; uploadId: string; file: () => Promise<Buffer> }
  | { type: 'text'; content: string }
  /** 已经读出来的技能：SKILL.md 文本 + 相对路径 → 内容（例如 Bot 在云电脑里装好的技能目录） */
  | { type: 'raw'; name: string; skillMd: string; files: Map<string, Buffer> };

export async function previewImport(botId: string, src: ImportSource): Promise<ImportPreview> {
  await sweep();
  const warnings: string[] = [];
  let raw: Raw;
  if (src.type === 'github') {
    const res = await fetchGithub(src.url, warnings);
    if (res.kind === 'candidates') {
      return { token: '', name: '', description: '', content: '', files: [], warnings, candidates: res.candidates };
    }
    raw = res.raw;
  }
  else if (src.type === 'zip') raw = await fromZip(await src.file(), warnings);
  else if (src.type === 'raw') {
    if (src.skillMd.length > MAX_SKILL_MD) throw bad('SKILL.md 太大了');
    if (src.files.size > MAX_FILES) throw bad(`文件太多了：一个技能最多附带 ${MAX_FILES} 个文件`);
    raw = { name: src.name, files: src.files, skillMd: src.skillMd };
  } else {
    if (!src.content.trim()) throw bad('内容不能为空');
    if (src.content.length > MAX_SKILL_MD) throw bad('内容太长了');
    raw = { name: '', files: new Map(), skillMd: src.content };
  }
  const p = parseSkillMd(raw.skillMd);
  if (!p.body) throw bad('SKILL.md 的正文是空的');
  let name = '';
  const wanted = p.name || raw.name;
  if (wanted) {
    name = normalizeName(wanted);
    if (name !== wanted.trim()) warnings.push(name ? `技能名「${wanted.trim()}」包含不支持的字符，已改成「${name}」` : `技能名「${wanted.trim()}」不能用，请自己起一个名字`);
  } else warnings.push('没有找到技能名，请填写一个');
  if (!p.description) warnings.push('没有找到说明（description），建议补充一句话说明什么时候用');
  const token = randomBytes(12).toString('hex');
  const dir = importDirOf(token);
  await mkdir(dir, { recursive: true });
  const files: SkillFile[] = [];
  try {
    for (const [rel, buf] of raw.files) {
      let r: string;
      try { r = normalizeRel(rel); } catch { warnings.push(`已跳过 ${rel}（路径不合法）`); continue; }
      files.push({ path: await writeSkillFile(dir, r, buf), size: buf.length });
    }
  } catch (e) { await removeDir(dir); throw e; }
  files.sort((a, b) => a.path.localeCompare(b.path));
  const meta: ImportMeta = { botId, name, description: p.description, content: p.body };
  await redis.set(metaKey(token), JSON.stringify(meta), 'EX', TTL_SEC);
  return { token, name, description: p.description, content: p.body, files, warnings };
}

export async function takeImport(token: string, botId: string): Promise<ImportMeta> {
  const raw = /^[0-9a-f]{24}$/.test(token) ? await redis.get(metaKey(token)) : null;
  const meta = raw ? (JSON.parse(raw) as ImportMeta) : null;
  if (!meta || meta.botId !== botId) throw bad('预览已过期，请重新导入', 410);
  return meta;
}

export async function finishImport(token: string) {
  await redis.del(metaKey(token)).catch(() => {});
  await removeDir(importDirOf(token));
}
