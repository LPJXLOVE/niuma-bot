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

export interface ImportPreview { token: string; name: string; description: string; content: string; files: SkillFile[]; warnings: string[] }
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

async function ghFetch(url: string, asJson: boolean) {
  const base = (process.env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/$/, '');
  const headers: Record<string, string> = { 'user-agent': 'openbot', ...(asJson ? { accept: 'application/vnd.github+json' } : {}) };
  if (process.env.GITHUB_TOKEN && url.startsWith(base)) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  let res: Response;
  try { res = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) }); } catch { throw bad('连不上 GitHub，请稍后再试', 502); }
  if (res.status === 404) throw bad('找不到这个地址：仓库不存在、不是公开的，或路径写错了', 404);
  if (res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')) throw bad('GitHub 访问太频繁了，请过一会儿再试', 429);
  if (!res.ok) throw bad(`GitHub 返回了错误（${res.status}）`, 502);
  return res;
}

async function fetchGithub(url: string, warnings: string[]): Promise<Raw> {
  const { owner, repo, ref, dir } = parseGithubUrl(url);
  const base = (process.env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/$/, '');
  const api = (p: string) => `${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${p.split('/').filter(Boolean).map(encodeURIComponent).join('/')}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`;
  const files = new Map<string, Buffer>();
  let total = 0;
  let count = 0;
  const walk = async (rel: string): Promise<void> => {
    const list: any = await (await ghFetch(api(rel ? `${dir.join('/')}/${rel}`.replace(/^\//, '') : dir.join('/')), true)).json();
    if (!Array.isArray(list)) throw bad('这个地址指向的是单个文件，请换成文件夹或 SKILL.md 所在的文件夹');
    if (!rel && !list.some((x: any) => x.type === 'file' && x.name === 'SKILL.md')) throw bad('这个文件夹里没有 SKILL.md');
    for (const it of list) {
      const r = rel ? `${rel}/${it.name}` : it.name;
      if (it.type === 'dir') { await walk(r); continue; }
      if (it.type !== 'file') { warnings.push(`已跳过 ${r}（不是普通文件）`); continue; }
      const isMd = r === 'SKILL.md';
      if (!isMd) {
        if (++count > MAX_FILES) throw bad(`文件太多了：一个技能最多附带 ${MAX_FILES} 个文件`);
        if (it.size > MAX_FILE_BYTES) throw bad(`文件 ${r} 太大了（单个不能超过 ${MAX_FILE_BYTES / 1024 / 1024} MB）`);
        total += it.size;
        if (total > MAX_TOTAL_BYTES) throw bad(`文件总大小超过了 ${MAX_TOTAL_BYTES / 1024 / 1024} MB`);
      }
      if (!it.download_url) throw bad(`无法下载 ${r}`);
      const buf = Buffer.from(await (await ghFetch(it.download_url, false)).arrayBuffer());
      if (buf.length > (isMd ? MAX_SKILL_MD : MAX_FILE_BYTES)) throw bad(`文件 ${r} 太大了`);
      files.set(r, buf);
    }
  };
  await walk('');
  const md = files.get('SKILL.md')!;
  files.delete('SKILL.md');
  return { name: dir[dir.length - 1] ?? repo, files, skillMd: md.toString('utf8') };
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
  if (src.type === 'github') raw = await fetchGithub(src.url, warnings);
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
