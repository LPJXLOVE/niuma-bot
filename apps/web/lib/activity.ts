/**
 * 把一轮里调用过的工具归成「在做什么」，用人话总结：
 * 「看了 3 个网页 · 运行了 2 条命令 · 改了 4 个文件」，而不是一串工具名。
 */
import { toolLabel } from './api';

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
const QUIET = new Set(['list_bots', 'get_current_time', 'TodoWrite', 'todo_list', 'update_plan', 'deliver_files', 'use_skill', 'Skill', 'list_secrets', 'list_routines', 'AskUserQuestion']);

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
function commandLabel(cmds: ToolStep[]): string {
  const texts = cmds.map((t) => String(((t.input ?? {}) as any).command ?? '').trim()).filter(Boolean);
  if (texts.length && texts.every((c) => /\b(ffmpeg|ffprobe)\b/.test(c))) return '处理音视频';
  if (texts.length && texts.every((c) => /\b(npm test|pnpm test|vitest|jest|pytest|playwright|node\s+--test)\b/.test(c))) return '运行测试';
  if (texts.length && texts.every((c) => /\b(npm run build|tsc\b|next build|cargo build)\b/.test(c))) return '构建检查';
  if (texts.length && texts.every((c) => /^git\s+/.test(c))) return 'Git 操作';
  return cmds.length === 1 ? '执行命令' : `执行 ${cmds.length} 条命令`;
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

export function activityParts(rawTools: ToolStep[]): string[] {
  const tools = rawTools.filter((t) => !isInternalNoise(t));
  // Codex 的「操作电脑」是 cua_repl 这个 MCP 服务
  const isComputer = (name: string) => COMPUTER.has(name) || name.startsWith('mcp__cua_repl__');
  const n = (set: Set<string>) => tools.filter((t) => (set === COMPUTER ? isComputer(t.name) : set.has(t.name))).length;
  const parts: string[] = [];
  const searches = n(SEARCH);
  const pageSteps = tools.filter((t) => PAGE.has(t.name));
  const browse = n(BROWSE);
  if (searches) parts.push(searches === 1 ? '网页搜索' : `搜索 ${searches} 次`);
  if (pageSteps.length) {
    const hosts = [...new Set(pageSteps.map((t) => shortHost(((t.input ?? {}) as any).url)).filter((h): h is string => !!h))];
    parts.push(hosts.length === 1 ? `访问 ${hosts[0]}` : `访问 ${pageSteps.length} 个网页`);
  } else if (browse) parts.push('操作浏览器');
  const cmdSteps = tools.filter((t) => CMD.has(t.name));
  if (cmdSteps.length) parts.push(commandLabel(cmdSteps));
  const writes = writtenPaths(tools).length;
  if (writes) parts.push(`修改 ${writes} 个文件`);
  const readPaths = new Set(tools.filter((t) => READ.has(t.name)).map((t) => {
    const i = (t.input ?? {}) as any;
    return String(i.path ?? i.file_path ?? i.pattern ?? t.name);
  }));
  // 已有 2 项以上更高信号动作（改文件/跑命令/逛网页）时，不再用“查阅文件”占位置
  if (readPaths.size && parts.length < 2) parts.push(`查阅 ${readPaths.size} 处文件`);
  const team = tools.filter((t) => TEAM.has(t.name));
  if (team.length) {
    // 派给谁：优先用结果里的名字（委派时传的常常是 ID）
    const nameOf = (t: ToolStep) => {
      let o: any = t.output;
      // 工具结果可能包了一层 { type: 'text', value: '<JSON>' }
      if (o && typeof o === 'object' && o.type === 'text' && typeof o.value === 'string') o = o.value;
      if (typeof o === 'string') { try { o = JSON.parse(o); } catch { o = null; } }
      const i = (t.input ?? {}) as any;
      return o?.delegatedTo ?? (i.botId && !String(i.botId).startsWith('bot_') ? i.botId : '') ?? i.to ?? '';
    };
    const who = [...new Set(team.map(nameOf).filter(Boolean))];
    parts.push(who.length ? `请 ${who.slice(0, 2).join('、')} 帮忙` : `派出 ${team.length} 个任务`);
  }
  // 问了谁（ask_bot）
  const asks = tools.filter((t) => ASK.has(t.name));
  if (asks.length) {
    const names = [...new Set(asks.map((t) => {
      let o: any = t.output;
      if (o && typeof o === 'object' && o.type === 'text' && typeof o.value === 'string') o = o.value;
      if (typeof o === 'string') { try { o = JSON.parse(o); } catch { o = null; } }
      const i = (t.input ?? {}) as any;
      return o?.from ?? (i.botId && !String(i.botId).startsWith('bot_') ? i.botId : '');
    }).filter(Boolean))];
    parts.push(names.length ? `问了 ${names.slice(0, 2).join('、')}` : `问了队友 ${asks.length} 次`);
  }
  if (n(COMPUTER)) parts.push('操作了电脑');
  const mails = n(new Set(['send_email']));
  if (mails) parts.push(`发了 ${mails} 封邮件`);
  if (n(new Set(['publish_page']))) parts.push('发布了网页');
  if (n(new Set(['canvas_write', 'canvas_edit']))) parts.push('更新了 Canvas');
  if (n(new Set(['generate_image']))) parts.push('生成了图片');
  const mem = n(new Set(['remember', 'forget']));
  if (mem) parts.push(`更新了 ${mem} 条记忆`);
  // 连接器：用了哪些应用
  const apps = [...new Set(tools.filter((t) => t.name.startsWith('mcp__') && !isComputer(t.name)).map((t) => t.name.split('__')[1]))];
  if (apps.length) parts.push(`用了 ${apps.slice(0, 2).join('、')}${apps.length > 2 ? ' 等' : ''}`);
  // 其余没归类的
  const known = (name: string) => [CMD, READ, WRITE, PAGE, BROWSE, SEARCH, TEAM, ASK, QUIET, COMPUTER].some((s) => s.has(name)) || isComputer(name) || name.startsWith('mcp__') || ['send_email', 'publish_page', 'generate_image', 'canvas_write', 'canvas_edit', 'canvas_read', 'remember', 'forget'].includes(name);
  const other = [...new Set(tools.filter((t) => !known(t.name)).map((t) => toolLabel(t.name)))];
  if (other.length) parts.push(other.slice(0, 2).join('、'));
  return parts;
}

/** 运行失败的原始错误 → 一句能看懂的原因和建议 */
export function friendlyError(raw: string): string {
  const e = raw || '';
  if (/Bot 已被删除/.test(e)) return 'Bot 已被删除';
  if (/\b401\b|unauthorized|invalid[_ ]api[_ ]key|authentication|api key/i.test(e)) return '模型的 API 密钥无效或已过期，到「模型」设置里检查一下';
  if (/\b429\b|rate.?limit|quota|insufficient|余额|额度/i.test(e)) return '模型服务的额度或频率到上限了，稍后再试，或换一个模型';
  if (/model_not_found|model.{0,40}(not exist|not found|does not exist|unknown|invalid)|supported (api )?model names|you passed/i.test(e)) return '这个模型名不对或已经下线，到 Bot 设置里换一个模型';
  if (/context.?length|too long|maximum context|token limit|prompt is too long/i.test(e)) return '对话太长，超出了模型能处理的长度；可以开个新对话继续';
  if (/timed? ?out|timeout|ETIMEDOUT|didn'?t (start )?respond/i.test(e)) return '模型太久没有回应，可以再试一次';
  if (/ECONNREFUSED|ENOTFOUND|fetch failed|network|socket hang up|ECONNRESET/i.test(e)) return '连不上模型服务，检查网络或服务地址';
  if (/\b5\d\d\b|overloaded|internal server error|bad gateway|service unavailable/i.test(e)) return '模型服务那边暂时出错了，稍后再试';
  if (/ENOENT|command not found|not logged in|login/i.test(e)) return '本机的 Codex / Claude Code / Antigravity 没装好或没登录';
  return '运行时出错了';
}
