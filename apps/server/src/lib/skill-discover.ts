/**
 * 自动识别工作区与本机全局环境中的原生 SKILL.md 技能（只读发现，不自动入库）。
 *
 * 设计原则：
 * - 真相披露：区分“当前引擎实际生效（activeForEngine）”与“本机其他工具中发现（仅可安装/复制）”。
 * - 跳过 OpenBot 自己同步出去的 `.openbot-managed` 目录，避免循环发现。
 * - 支持软链接去重（`npx skills add` 常在 .agents/skills 与 .claude/skills 之间建软链）。
 * - 发现阶段仅读每个 SKILL.md 头部（前 16KB）解析 frontmatter，并做短期内存缓存。
 */
import { createHash } from 'node:crypto';
import { open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { defaultAgentCwd } from './paths.js';
import { MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES, type SkillFile } from './skill-files.js';
import { normalizeName, parseSkillMd } from './skill-import.js';
import { getAcpPreset } from '../agent/adapters/acp-presets.js';

const MARK = '.openbot-managed';
const HEADER_BYTES = 16 * 1024;
const CACHE_TTL_MS = 20_000;
const MAX_SKILL_MD = 500 * 1024;

export interface DiscoveredSkill {
  id: string;
  name: string;
  description: string;
  scope: 'workspace' | 'global';
  source: string;
  path: string;
  activeForEngine: boolean;
  shadowedByBot: boolean;
  disableModelInvocation: boolean;
  fileCount: number;
}

export interface DiscoveredSkillList {
  items: DiscoveredSkill[];
  scannedRoots: string[];
}

interface InternalEntry extends DiscoveredSkill {
  absDir: string;
  absSkillMd: string;
  realDir: string;
}

interface CacheBucket {
  at: number;
  entries: InternalEntry[];
  scannedRoots: string[];
}

const cache = new Map<string, CacheBucket>();

export function clearSkillDiscoverCache() {
  cache.clear();
}

interface ScanRoot {
  scope: 'workspace' | 'global';
  absPath: string;
  label: string;
  activeForEngine: boolean;
}

function nativeRootsForEngine(engine: string): { workspace: string[]; global: string[] } {
  if (engine === 'model') return { workspace: [], global: [] };
  const preset = getAcpPreset(engine);
  if (preset) {
    return {
      workspace: [path.join(preset.skillsDir, 'skills')],
      global: [path.join(preset.skillsDir, 'skills')],
    };
  }
  switch (engine) {
    case 'claude-code':
      return { workspace: [path.join('.claude', 'skills')], global: [path.join('.claude', 'skills')] };
    case 'codex':
      return {
        workspace: [path.join('.agents', 'skills'), path.join('.codex', 'skills')],
        global: [path.join('.agents', 'skills'), path.join('.codex', 'skills')],
      };
    case 'antigravity':
      return {
        workspace: [path.join('.agents', 'skills')],
        global: [path.join('.agents', 'skills'), path.join('.gemini', 'antigravity', 'skills')],
      };
    default:
      return { workspace: [path.join('.claude', 'skills')], global: [path.join('.claude', 'skills')] };
  }
}

const ALL_WORKSPACE_RELS = [
  path.join('.agents', 'skills'),
  path.join('.claude', 'skills'),
  path.join('.codex', 'skills'),
  path.join('.dsh', 'skills'),
  path.join('.codebuddy', 'skills'),
];

const ALL_GLOBAL_RELS = [
  path.join('.agents', 'skills'),
  path.join('.claude', 'skills'),
  path.join('.codex', 'skills'),
  path.join('.gemini', 'antigravity', 'skills'),
  path.join('.dsh', 'skills'),
  path.join('.codebuddy', 'skills'),
];

function buildScanRoots(engine: string, cwd: string | null, home: string): ScanRoot[] {
  const native = nativeRootsForEngine(engine);
  const wsNative = new Set(native.workspace);
  const glNative = new Set(native.global);
  const roots: ScanRoot[] = [];
  const seen = new Set<string>();

  if (cwd) {
    for (const rel of ALL_WORKSPACE_RELS) {
      const absPath = path.resolve(cwd, rel);
      if (seen.has(absPath)) continue;
      seen.add(absPath);
      roots.push({
        scope: 'workspace',
        absPath,
        label: rel.split(path.sep).join('/'),
        activeForEngine: wsNative.has(rel),
      });
    }
  }

  for (const rel of ALL_GLOBAL_RELS) {
    const absPath = path.resolve(home, rel);
    if (seen.has(absPath)) continue;
    seen.add(absPath);
    roots.push({
      scope: 'global',
      absPath,
      label: `~/${rel.split(path.sep).join('/')}`,
      activeForEngine: glNative.has(rel),
    });
  }

  return roots;
}

async function readHead(filePath: string, maxBytes: number): Promise<string> {
  const fh = await open(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    await fh.close();
  }
}

async function countSupportingFiles(dir: string): Promise<number> {
  let count = 0;
  const walk = async (cur: string, isRoot: boolean): Promise<void> => {
    const entries = await readdir(cur, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      if (isRoot && /^skill\.md$/i.test(e.name)) continue;
      const full = path.join(cur, e.name);
      if (e.isDirectory()) {
        await walk(full, false);
      } else if (e.isFile()) {
        count++;
      }
    }
  };
  await walk(dir, true);
  return count;
}

async function scanRoots(engine: string, cwd: string | null, home: string, refresh: boolean): Promise<{ entries: InternalEntry[]; scannedRoots: string[] }> {
  const key = `${engine}|${cwd ?? ''}|${home}`;
  const hit = cache.get(key);
  if (!refresh && hit && Date.now() - hit.at < CACHE_TTL_MS) {
    return { entries: hit.entries, scannedRoots: hit.scannedRoots };
  }

  const roots = buildScanRoots(engine, cwd, home);
  const byRealDir = new Map<string, InternalEntry>();
  const scannedRoots: string[] = [];

  for (const root of roots) {
    const dirents = await readdir(root.absPath, { withFileTypes: true }).catch(() => null);
    if (!dirents) continue;
    scannedRoots.push(root.label);

    for (const d of dirents) {
      if (d.name.startsWith('.') || d.name === 'node_modules') continue;
      if (!d.isDirectory() && !d.isSymbolicLink()) continue;

      const absDir = path.join(root.absPath, d.name);
      const dirStat = await stat(absDir).catch(() => null);
      if (!dirStat?.isDirectory()) continue;

      // 跳过 OpenBot 自己同步生成的目录
      if (await stat(path.join(absDir, MARK)).catch(() => null)) continue;

      const absSkillMd = path.join(absDir, 'SKILL.md');
      const mdStat = await stat(absSkillMd).catch(() => null);
      if (!mdStat?.isFile()) continue;

      const realDir = await realpath(absDir).catch(() => absDir);
      const existing = byRealDir.get(realDir);
      if (existing) {
        // 同一物理目录通过软链同时出现在多个根目录：保留更高优先级（workspace > global，active > inactive）
        if (root.activeForEngine && !existing.activeForEngine) {
          existing.activeForEngine = true;
          existing.source = root.label;
          existing.scope = root.scope;
          existing.path = `${root.label}/${d.name}`;
        }
        continue;
      }

      let head = '';
      try {
        head = await readHead(absSkillMd, HEADER_BYTES);
      } catch {
        continue;
      }
      const parsed = parseSkillMd(head);
      const rawName = parsed.name || d.name;
      const name = normalizeName(rawName) || normalizeName(d.name);
      if (!name) continue;

      const fileCount = await countSupportingFiles(absDir);
      const id = createHash('sha1').update(`${realDir}`).digest('hex').slice(0, 16);

      byRealDir.set(realDir, {
        id,
        name,
        description: parsed.description,
        scope: root.scope,
        source: root.label,
        path: `${root.label}/${d.name}`,
        activeForEngine: root.activeForEngine,
        shadowedByBot: false,
        disableModelInvocation: parsed.disableModelInvocation,
        fileCount,
        absDir,
        absSkillMd,
        realDir,
      });
    }
  }

  const entries = [...byRealDir.values()].sort((a, b) => {
    if (a.activeForEngine !== b.activeForEngine) return a.activeForEngine ? -1 : 1;
    if (a.scope !== b.scope) return a.scope === 'workspace' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  cache.set(key, { at: Date.now(), entries, scannedRoots });
  return { entries, scannedRoots };
}

export interface DiscoverBotRef {
  id: string;
  engine: string;
  agentConfig?: { cwd?: string } | null;
}

export interface DiscoverOptions {
  homeDir?: string;
  cwd?: string | null;
  refresh?: boolean;
}

function resolveBotCwd(bot: DiscoverBotRef, opts?: DiscoverOptions): string | null {
  if (opts?.cwd !== undefined) return opts.cwd;
  const custom = bot.agentConfig?.cwd?.trim();
  if (custom) return path.resolve(custom);
  // 默认暂存目录里只有 OpenBot 托管的技能（会被 .openbot-managed 过滤），但允许用户手动放进来的也能发现
  return bot.engine === 'model' ? null : path.resolve(defaultAgentCwd(bot.id));
}

function toPublic(e: InternalEntry, dbNames: Set<string>): DiscoveredSkill {
  return {
    id: e.id,
    name: e.name,
    description: e.description,
    scope: e.scope,
    source: e.source,
    path: e.path,
    activeForEngine: e.activeForEngine,
    shadowedByBot: dbNames.has(e.name),
    disableModelInvocation: e.disableModelInvocation,
    fileCount: e.fileCount,
  };
}

export async function discoverBotSkills(bot: DiscoverBotRef, dbSkillNames: Iterable<string>, opts?: DiscoverOptions): Promise<DiscoveredSkillList> {
  const home = opts?.homeDir ?? homedir();
  const cwd = resolveBotCwd(bot, opts);
  const dbNames = new Set(dbSkillNames);
  const { entries, scannedRoots } = await scanRoots(bot.engine, cwd, home, !!opts?.refresh);
  return {
    items: entries.map((e) => toPublic(e, dbNames)),
    scannedRoots,
  };
}

async function resolveEntry(bot: DiscoverBotRef, id: string, opts?: DiscoverOptions): Promise<InternalEntry | null> {
  const home = opts?.homeDir ?? homedir();
  const cwd = resolveBotCwd(bot, opts);
  const { entries } = await scanRoots(bot.engine, cwd, home, !!opts?.refresh);
  return entries.find((e) => e.id === id) ?? null;
}

export async function readDiscoveredSkillContent(
  bot: DiscoverBotRef,
  dbSkillNames: Iterable<string>,
  id: string,
  opts?: DiscoverOptions,
): Promise<{ skill: DiscoveredSkill; content: string; files: SkillFile[] } | null> {
  const entry = await resolveEntry(bot, id, opts);
  if (!entry) return null;
  const raw = await readFile(entry.absSkillMd, 'utf8');
  const parsed = parseSkillMd(raw);
  const files: SkillFile[] = [];
  const walk = async (cur: string, rel: string, isRoot: boolean): Promise<void> => {
    const dirents = await readdir(cur, { withFileTypes: true }).catch(() => []);
    for (const d of dirents) {
      if (d.name.startsWith('.') || d.name === 'node_modules') continue;
      if (isRoot && /^skill\.md$/i.test(d.name)) continue;
      const full = path.join(cur, d.name);
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) {
        await walk(full, r, false);
      } else if (d.isFile()) {
        const st = await stat(full).catch(() => null);
        if (st) files.push({ path: r, size: st.size });
      }
    }
  };
  await walk(entry.absDir, '', true);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return {
    skill: toPublic(entry, new Set(dbSkillNames)),
    content: parsed.body,
    files,
  };
}

export async function readDiscoveredSkillRaw(
  bot: DiscoverBotRef,
  id: string,
  opts?: DiscoverOptions,
): Promise<{ name: string; skillMd: string; files: Map<string, Buffer> } | null> {
  const entry = await resolveEntry(bot, id, opts);
  if (!entry) return null;
  const mdBuf = await readFile(entry.absSkillMd);
  if (mdBuf.length > MAX_SKILL_MD) throw Object.assign(new Error('SKILL.md 太大了'), { statusCode: 400 });

  const files = new Map<string, Buffer>();
  let total = 0;
  const walk = async (cur: string, rel: string, isRoot: boolean): Promise<void> => {
    const dirents = await readdir(cur, { withFileTypes: true }).catch(() => []);
    for (const d of dirents) {
      if (d.name.startsWith('.') || d.name === 'node_modules') continue;
      if (isRoot && /^skill\.md$/i.test(d.name)) continue;
      const full = path.join(cur, d.name);
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) {
        await walk(full, r, false);
      } else if (d.isFile()) {
        if (files.size + 1 > MAX_FILES) throw Object.assign(new Error(`文件太多了：一个技能最多附带 ${MAX_FILES} 个文件`), { statusCode: 400 });
        const buf = await readFile(full);
        if (buf.length > MAX_FILE_BYTES) throw Object.assign(new Error(`文件 ${r} 太大了`), { statusCode: 400 });
        total += buf.length;
        if (total > MAX_TOTAL_BYTES) throw Object.assign(new Error('技能附带文件总大小超限'), { statusCode: 400 });
        files.set(r, buf);
      }
    }
  };
  await walk(entry.absDir, '', true);
  return { name: entry.name, skillMd: mdBuf.toString('utf8'), files };
}

/** 查找当前引擎已生效的自动发现技能（用于聊天 /技能名 展开） */
export async function findActiveDiscoveredSkillByName(
  bot: DiscoverBotRef,
  name: string,
  opts?: DiscoverOptions,
): Promise<{ name: string; content: string; path: string; fileCount: number } | null> {
  const home = opts?.homeDir ?? homedir();
  const cwd = resolveBotCwd(bot, opts);
  const { entries } = await scanRoots(bot.engine, cwd, home, !!opts?.refresh);
  const hit = entries.find((e) => e.activeForEngine && e.name === name);
  if (!hit) return null;
  const raw = await readFile(hit.absSkillMd, 'utf8').catch(() => null);
  if (!raw) return null;
  const parsed = parseSkillMd(raw);
  if (!parsed.body) return null;
  return { name: hit.name, content: parsed.body, path: hit.path, fileCount: hit.fileCount };
}
