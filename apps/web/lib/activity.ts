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
const QUIET = new Set(['list_bots', 'get_current_time', 'TodoWrite', 'todo_list', 'use_skill', 'Skill', 'list_secrets', 'list_routines']);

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

export function activityParts(tools: ToolStep[]): string[] {
  // Codex 的「操作电脑」是 cua_repl 这个 MCP 服务
  const isComputer = (name: string) => COMPUTER.has(name) || name.startsWith('mcp__cua_repl__');
  const n = (set: Set<string>) => tools.filter((t) => (set === COMPUTER ? isComputer(t.name) : set.has(t.name))).length;
  const parts: string[] = [];
  const searches = n(SEARCH);
  const pages = n(PAGE);
  const browse = n(BROWSE);
  if (searches) parts.push(`搜索了 ${searches} 次`);
  if (pages) parts.push(`看了 ${pages} 个网页`);
  else if (browse) parts.push('操作了浏览器');
  const cmds = n(CMD);
  if (cmds) parts.push(`运行了 ${cmds} 条命令`);
  const reads = n(READ);
  if (reads) parts.push(`读了 ${reads} 次文件`);
  const writes = writtenPaths(tools).length;
  if (writes) parts.push(`改了 ${writes} 个文件`);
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
