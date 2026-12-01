/**
 * 把一轮里调用过的工具归成「在做什么」，用人话总结：
 * 「看了 3 个网页 · 运行了 2 条命令 · 改了 4 个文件」，而不是一串工具名。
 */
import { toolLabel } from './api';
import { getLocale, translate, type Locale } from './i18n/core';
import { commonMessages } from './i18n/locales/common';

type ToolStep = { name: string; input: unknown; output?: unknown; failed?: boolean };

const CMD = new Set(['bash', 'cloud_bash', 'Bash', 'exec_command', 'shell']);
const READ = new Set(['read_file', 'cloud_read_file', 'Read', 'list_files', 'cloud_list_files', 'LS', 'Glob', 'Grep']);
const WRITE = new Set(['write_file', 'cloud_write_file', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'edit_files']);
const PAGE = new Set(['browser_navigate', 'WebFetch']);
const BROWSE = new Set(['browser_snapshot', 'browser_click', 'browser_type', 'browser_press', 'browser_scroll', 'browser_back', 'browser_screenshot', 'browser_fill_secret']);
const SEARCH = new Set(['web_search', 'WebSearch']);
const TEAM = new Set(['delegate_task', 'handoff', 'ask_members', 'cloud_task', 'Task', 'Agent']);
const ASK = new Set(['ask_bot']);
const COMPUTER = new Set(['cua_repl', 'computer', 'computer_use']);
const QUIET = new Set(['list_bots', 'get_current_time', 'TodoWrite', 'todo_list', 'update_plan', 'deliver_files', 'list_secrets', 'list_routines', 'AskUserQuestion']);
const SKILL_TOOL = new Set(['use_skill', 'Skill']);

/** 提取本轮使用过的技能名（兼容模型 Bot 的 use_skill、Claude Code 的 Skill、以及本机引擎读取 skills/<name>/SKILL.md） */
export function usedSkills(tools: ToolStep[]): string[] {
  const out = new Set<string>();
  for (const s of tools) {
    const i = (s.input ?? {}) as any;
    if (s.name === 'use_skill' && typeof i.name === 'string' && i.name.trim()) {
      out.add(`/${i.name.trim().replace(/^\/+/, '')}`);
    } else if (s.name === 'Skill') {
      const n = String(i.skill ?? i.name ?? '').trim();
      if (n) out.add(`/${n.replace(/^\/+/, '')}`);
    } else if (READ.has(s.name)) {
      const p = String(i.path ?? i.file_path ?? i.Path ?? i.AbsolutePath ?? '');
      const m = p.match(/(?:^|[/\\])skills[/\\]([^/\\]+)[/\\]SKILL\.md$/i);
      if (m?.[1]) out.add(`/${m[1]}`);
    }
  }
  return [...out];
}

/** 过滤本机 CLI 内部读取 MCP schema 的噪音步骤（如 agy 的 ~/.gemini/antigravity-cli/mcp/…） */
export function isInternalNoise(t: { name?: string; input?: unknown }): boolean {
  if (!t.name || !READ.has(t.name)) return false;
  const i = (t.input ?? {}) as any;
  const p = String(i.path ?? i.file_path ?? i.Path ?? i.AbsolutePath ?? '');
  return /\/\.gemini\/antigravity-cli\/mcp\//.test(p);
}

/** 网页 URL → 简短域名 */
function shortHost(u: unknown): string | null {
  if (typeof u !== 'string') return null;
  try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return null; }
}

/** 识别常见命令意图，把“运行了 N 条命令”变成更直观的人话 */
function commandLabel(cmds: ToolStep[], locale: Locale): string {
  const t = (k: keyof typeof commonMessages & string, vars?: Record<string, string | number>) => translate(commonMessages, k, vars, locale);
  const texts = cmds.map((s) => String(((s.input ?? {}) as any).command ?? '').trim()).filter(Boolean);
  if (texts.length && texts.every((c) => /\b(ffmpeg|ffprobe)\b/.test(c))) return t('activity.media');
  if (texts.length && texts.every((c) => /\b(npm test|pnpm test|vitest|jest|pytest|playwright|node\s+--test)\b/.test(c))) return t('activity.tests');
  if (texts.length && texts.every((c) => /\b(npm run build|tsc\b|next build|cargo build)\b/.test(c))) return t('activity.build');
  if (texts.length && texts.every((c) => /^git\s+/.test(c))) return t('activity.git');
  return cmds.length === 1 ? t('activity.cmdOne') : t('activity.cmdMany', { n: cmds.length });
}

/** 改了哪些文件（去重） */
export function writtenPaths(tools: ToolStep[]): string[] {
  const out = new Set<string>();
  for (const t of tools) {
    if (t.failed || !WRITE.has(t.name)) continue;
    const i = (t.input ?? {}) as any;
    if (t.name === 'edit_files') for (const c of i.changes ?? []) { if (c?.kind !== 'delete' && c?.path) out.add(c.path); }
    else if (i.path || i.file_path) out.add(i.path ?? i.file_path);
  }
  return [...out];
}

export function activityParts(rawTools: ToolStep[], locale: Locale = getLocale()): string[] {
  const t = (k: keyof typeof commonMessages & string, vars?: Record<string, string | number>) => translate(commonMessages, k, vars, locale);
  const sep = t('activity.listSep');
  const tools = rawTools.filter((s) => !isInternalNoise(s));
  // Codex 的「操作电脑」是 cua_repl 这个 MCP 服务
  const isComputer = (name: string) => COMPUTER.has(name) || name.startsWith('mcp__cua_repl__');
  const n = (set: Set<string>) => tools.filter((s) => (set === COMPUTER ? isComputer(s.name) : set.has(s.name))).length;
  const parts: string[] = [];
  const skills = usedSkills(tools);
  if (skills.length) {
    parts.push(skills.length > 2 ? t('activity.usedSkillMore', { skills: skills.slice(0, 2).join(sep) }) : t('activity.usedSkill', { skills: skills.join(sep) }));
  }
  const searches = n(SEARCH);
  const pageSteps = tools.filter((s) => PAGE.has(s.name));
  const browse = n(BROWSE);
  if (searches) parts.push(searches === 1 ? t('activity.searchOne') : t('activity.searchMany', { n: searches }));
  if (pageSteps.length) {
    const hosts = [...new Set(pageSteps.map((s) => shortHost(((s.input ?? {}) as any).url)).filter((h): h is string => !!h))];
    parts.push(hosts.length === 1 ? t('activity.visitHost', { host: hosts[0] }) : t('activity.visitMany', { n: pageSteps.length }));
  } else if (browse) parts.push(t('activity.browse'));
  const cmdSteps = tools.filter((s) => CMD.has(s.name));
  if (cmdSteps.length) parts.push(commandLabel(cmdSteps, locale));
  const writes = writtenPaths(tools).length;
  if (writes) parts.push(writes === 1 ? t('activity.writeOneFile') : t('activity.writeFiles', { n: writes }));
  const readPaths = new Set(tools.filter((s) => READ.has(s.name)).map((s) => {
    const i = (s.input ?? {}) as any;
    return String(i.path ?? i.file_path ?? i.pattern ?? s.name);
  }));
  // 已有 2 项以上更高信号动作（改文件/跑命令/逛网页）时，不再用“查阅文件”占位置
  if (readPaths.size && parts.length < 2) parts.push(readPaths.size === 1 ? t('activity.readOneFile') : t('activity.readFiles', { n: readPaths.size }));
  const team = tools.filter((s) => TEAM.has(s.name));
  if (team.length) {
    // 派给谁：优先用结果里的名字（委派时传的常常是 ID）
    const nameOf = (s: ToolStep) => {
      let o: any = s.output;
      // 工具结果可能包了一层 { type: 'text', value: '<JSON>' }
      if (o && typeof o === 'object' && o.type === 'text' && typeof o.value === 'string') o = o.value;
      if (typeof o === 'string') { try { o = JSON.parse(o); } catch { o = null; } }
      const i = (s.input ?? {}) as any;
      return o?.delegatedTo ?? (i.botId && !String(i.botId).startsWith('bot_') ? i.botId : '') ?? i.to ?? '';
    };
    const who = [...new Set(team.map(nameOf).filter(Boolean))];
    parts.push(who.length ? t('activity.delegateTo', { who: who.slice(0, 2).join(sep) }) : t('activity.delegateMany', { n: team.length }));
  }
  // 问了谁（ask_bot）
  const asks = tools.filter((s) => ASK.has(s.name));
  if (asks.length) {
    const names = [...new Set(asks.map((s) => {
      let o: any = s.output;
      if (o && typeof o === 'object' && o.type === 'text' && typeof o.value === 'string') o = o.value;
      if (typeof o === 'string') { try { o = JSON.parse(o); } catch { o = null; } }
      const i = (s.input ?? {}) as any;
      return o?.from ?? (i.botId && !String(i.botId).startsWith('bot_') ? i.botId : '');
    }).filter(Boolean))];
    parts.push(names.length ? t('activity.askWho', { who: names.slice(0, 2).join(sep) }) : t('activity.askMany', { n: asks.length }));
  }
  if (n(COMPUTER)) parts.push(t('activity.computer'));
  const mails = n(new Set(['send_email']));
  if (mails) parts.push(mails === 1 ? t('activity.emailOne') : t('activity.emailMany', { n: mails }));
  if (n(new Set(['publish_page']))) parts.push(t('activity.publishPage'));
  if (n(new Set(['canvas_write', 'canvas_edit']))) parts.push(t('activity.updateCanvas'));
  if (n(new Set(['generate_image']))) parts.push(t('activity.generateImage'));
  const mem = n(new Set(['remember', 'forget']));
  if (mem) parts.push(mem === 1 ? t('activity.updateMemoryOne') : t('activity.updateMemoryMany', { n: mem }));
  // 连接器：用了哪些应用
  const apps = [...new Set(tools.filter((s) => s.name.startsWith('mcp__') && !isComputer(s.name)).map((s) => s.name.split('__')[1]))];
  if (apps.length) parts.push(apps.length > 2 ? t('activity.usedAppsMore', { apps: apps.slice(0, 2).join(sep) }) : t('activity.usedApps', { apps: apps.slice(0, 2).join(sep) }));
  // 其余没归类的
  const known = (name: string) => [CMD, READ, WRITE, PAGE, BROWSE, SEARCH, TEAM, ASK, QUIET, COMPUTER, SKILL_TOOL].some((s) => s.has(name)) || isComputer(name) || name.startsWith('mcp__') || ['send_email', 'publish_page', 'generate_image', 'canvas_write', 'canvas_edit', 'canvas_read', 'remember', 'update_memory', 'recall', 'recall_history', 'forget'].includes(name);
  const other = [...new Set(tools.filter((s) => !known(s.name)).map((s) => toolLabel(s.name, locale)))];
  if (other.length) parts.push(other.slice(0, 2).join(sep));
  return parts;
}

/** 运行失败的原始错误 → 一句能看懂的原因和建议 */
export function friendlyError(raw: string, locale: Locale = getLocale()): string {
  const t = (k: keyof typeof commonMessages & string) => translate(commonMessages, k, undefined, locale);
  const e = raw || '';
  if (/Bot 已被删除/.test(e)) return t('err.botDeleted');
  if (/\b401\b|unauthorized|invalid[_ ]api[_ ]key|authentication|api key/i.test(e)) return t('err.invalidApiKey');
  if (/\b429\b|rate.?limit|quota|insufficient|余额|额度/i.test(e)) return t('err.rateLimit');
  if (/model_not_found|model.{0,40}(not exist|not found|does not exist|unknown|invalid)|supported (api )?model names|you passed/i.test(e)) return t('err.modelNotFound');
  if (/context.?length|too long|maximum context|token limit|prompt is too long/i.test(e)) return t('err.contextLength');
  if (/timed? ?out|timeout|ETIMEDOUT|didn'?t (start )?respond/i.test(e)) return t('err.timeout');
  if (/ECONNREFUSED|ENOTFOUND|fetch failed|network|socket hang up|ECONNRESET/i.test(e)) return t('err.network');
  if (/\b5\d\d\b|overloaded|internal server error|bad gateway|service unavailable/i.test(e)) return t('err.serverError');
  if (/ENOENT|command not found|not logged in|login/i.test(e)) return t('err.localAgent');
  return t('err.generic');
}
