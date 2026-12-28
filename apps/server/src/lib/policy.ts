/**
 * 审批策略：决定一次工具调用是直接执行，还是先问用户。
 *
 * 判断顺序：
 *   1. 必须由人参与的（接管云电脑）→ 询问
 *   2. 只读的内置工具 → 放行
 *   3. 用户写的规则：命中「询问」规则 → 询问（询问优先）；命中「允许」规则 → 放行
 *   4. 模式：auto 全部放行；ask 全部询问；smart 按风险判断
 */

import { realpathSync } from 'node:fs';
import os from 'node:os';
import { posix } from 'node:path';
import { inferMcpToolAccess, type McpToolAccess } from './mcp-approval.js';
import { parseShell, render } from './shell-parse.js';

import type { ApprovalEffect as Effect, ApprovalRule } from '@openbot/contracts';
export type { ApprovalEffect as Effect, ApprovalRule } from '@openbot/contracts';
/** basis：这个结论从哪来（自动审核只复查按风险猜出来的放行，用户自己定的规则照常生效） */
export interface Decision {
  /** basis = grant：落在用户批准的任务范围里（见 lib/task-grants.ts），读过外部内容后照样复查 */
  action: Effect | 'deny'; reason: string; rule?: ApprovalRule; basis?: 'human' | 'safe' | 'rule' | 'always' | 'mode' | 'smart' | 'grant';
  /** 放行前先备份这些路径（删除命令改成「可撤销」，不再问；见 guard.ts 和 sandbox/fs-ops.mjs 的回收站） */
  undo?: { paths: string[]; cwd: string };
}
/** 云电脑报告的能力（sandboxCaps）：决定哪些操作可以改成「直接做、可撤销」 */
export interface SandboxOpts {
  egressEnforced?: boolean; isolated?: boolean; undoable?: boolean;
  /** 浏览器工具跑在用户自己的 Chrome 里（扩展），碰的是真实账号 */
  localBrowser?: boolean;
  /** 批次里按惯例需要询问的动作，由执行器找到实际控件后确认。 */
  deferBrowserApproval?: (step: number) => void;
  /** 本机 Agent 的工作目录（绝对路径）。改文件的工具按它判断是否越界 */
  localRoot?: string;
  /** 工作目录是 Niuma Bot 默认的暂存目录（data/agents/<botId>）：本机命令只要效果不出这个目录就全部放行（见 assessLocalBounded） */
  localScratch?: boolean;
  /** 模型 Bot 的 bash 在本机工作目录里执行（没有云电脑时，lib/local-exec.ts），不是在云电脑上 */
  localCommand?: boolean;
}

export const MAX_RULES_PER_EFFECT = 20;

/** 不需要审批的只读工具 */
export const SAFE_TOOLS = new Set([
  'web_search', 'web_fetch', 'list_files', 'read_file', 'Read', 'Glob', 'Grep', 'LS', 'WebSearch', 'WebFetch',
  'browser_snapshot', 'browser_screenshot', 'cloud_screen_record', 'cloud_clipboard', 'browser_navigate', 'browser_scroll', 'browser_back',
  'browser_wait', 'browser_tabs', 'browser_extract', 'browser_network', 'browser_hover', 'publish_page', 'canvas_write', 'canvas_edit', 'canvas_read', 'deliver_files', 'deliver_link', 'update_plan', 'remember', 'update_memory', 'recall', 'recall_history', 'forget', 'use_skill',
  'list_bots', 'generate_image', 'propose_changes', 'report_changes', 'report_findings', 'list_pollable_tools', 'preview_event_source', 'get_current_time', 'delegate_task', 'transfer_task', 'stop_delegation', 'ask_bot', 'list_secrets', 'handoff', 'ask_members', 'board_update', 'request_review', 'enable_tools', 'save_skill', 'list_factories', 'list_routines', 'run_routine',
  'local_list_nodes', 'local_list_files', 'local_read_file',
  'mobile_list_devices', 'mobile_snapshot', 'mobile_screenshot', 'mobile_list_apps', 'mobile_swipe', 'mobile_open_app',
]);

/** 规则匹配的“主参数”：命令、网址、路径、元素名称 */
export function primaryArg(tool: string, input: any, labels?: Map<string, string>): string {
  if (!input || typeof input !== 'object') return '';
  if (tool === 'bash' || tool === 'Bash') return String(input.command ?? '');
  if (tool === 'browser_click_xy') return String(input.label ?? '');
  if (tool === 'mobile_tap' || tool === 'mobile_type') {
    const fromCache = input.ref !== undefined && labels ? labels.get(`m:${input.ref}`) : undefined;
    return String(fromCache ?? input.label ?? '');
  }
  if (input.url) return String(input.url);
  if (input.path || input.file_path) return String(input.path ?? input.file_path);
  if (input.ref !== undefined && labels) return labels.get(String(input.ref)) ?? String(input.ref);
  if (input.name) return String(input.name);
  if (tool === 'create_group' && input.title) return String(input.title);
  return JSON.stringify(input);
}

/** 简单通配：* 匹配任意字符 */
export function globMatch(pattern: string, text: string) {
  const re = new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\S]*')}$`, 'i');
  return re.test(text.trim());
}

/** 「git status *」也匹配不带参数的「git status」（否则末尾的空格让它永远对不上） */
const patternHits = (pattern: string, text: string) => globMatch(pattern, text) || (pattern.endsWith(' *') && globMatch(pattern.slice(0, -2), text));
const ruleHits = (r: ApprovalRule, tool: string, arg: string) => (r.tool === '*' || r.tool === tool) && (!r.pattern || patternHits(r.pattern, arg));

interface Segment { text: string; argv: string[]; via?: string; writes: string[] }
const NAV_CMDS = new Set(['cd', 'pushd', 'popd']);
const cmdName = (word: string | undefined) => (word ?? '').replace(/^.*\//, '');
/** 提权包装：解析时 sudo 会被剥掉，规则只看得见里面的命令；所以这类子命令永远不能靠允许规则放行 */
const ELEVATED_VIA = /^(sudo|doas)\b/;

/**
 * bash 命令按子命令拆开再匹配规则（cd x && rm -rf y、a; b、$(…)、bash -c '…' 里的命令都要逐条过）。
 * 只比对整条命令的开头会让「cd *」「python3 *」这类允许规则放行后面串联的任意命令。
 * 解析失败返回 null：允许规则不生效，交给风险判断去问。
 */
function bashSegments(tool: string, arg: string): Segment[] | null {
  if (tool !== 'bash' && tool !== 'Bash') return null;
  const parsed = parseShell(arg);
  return parsed.failed || !parsed.commands.length ? null : parsed.commands.map((c) => ({ text: render(c), argv: c.argv, via: c.via, writes: c.writes }));
}

/** 询问规则：整条或任一子命令命中即问 */
const askRuleHits = (r: ApprovalRule, tool: string, arg: string, segs: Segment[] | null) => ruleHits(r, tool, arg) || !!segs?.some((x) => ruleHits(r, tool, x.text));

/**
 * 允许规则：bash 要每条子命令都被某条允许规则覆盖（纯 cd / pushd 不用覆盖）；
 * sudo / doas 包着的子命令不能被覆盖。其他工具照旧整体匹配。
 */
function allowRuleFor(rules: ApprovalRule[], tool: string, arg: string, segs: Segment[] | null): ApprovalRule | undefined {
  const allows = rules.filter((r) => r.effect === 'allow');
  if (tool !== 'bash' && tool !== 'Bash') return allows.find((r) => ruleHits(r, tool, arg));
  if (!segs) return undefined;
  if (segs.some((x) => x.via && ELEVATED_VIA.test(x.via))) return undefined;
  const real = segs.filter((x) => !(NAV_CMDS.has(cmdName(x.argv[0])) && !x.writes.length));
  if (!real.length) return undefined;
  // 只读的片段（head、tail、true…）不需要规则也算覆盖：否则 npx … | grep … | head 会因为 head 没有规则整条失效
  const readOnly = (x: Segment) => !x.writes.length && (cmdName(x.argv[0]) === 'true' || (READONLY_CMDS.has(cmdName(x.argv[0])) && !(cmdName(x.argv[0]) === 'sed' && x.argv.some((w) => /^(-i|--in-place)/.test(w)))));
  const hits = real.map((x) => allows.find((r) => ruleHits(r, tool, x.text)) ?? (readOnly(x) ? null : undefined));
  const first = hits.find((h): h is ApprovalRule => !!h);
  return hits.every((h) => h !== undefined) && first ? first : undefined;
}

// ---------------- 风险判断（smart 模式） ----------------

const READONLY_CMDS = new Set([
  'ls', 'cat', 'head', 'tail', 'less', 'more', 'grep', 'egrep', 'rg', 'wc', 'echo', 'printf', 'pwd', 'date', 'whoami', 'uname', 'id', 'hostname',
  'which', 'type', 'file', 'stat', 'du', 'df', 'tree', 'sort', 'uniq', 'cut', 'tr', 'jq', 'diff', 'cmp', 'md5sum', 'sha256sum', 'basename',
  'dirname', 'realpath', 'readlink', 'true', 'false', 'test', '[', 'sleep', 'seq', 'nl', 'column', 'awk', 'sed', 'xxd', 'od', 'strings', 'free', 'uptime', 'ps',
  'ffprobe', 'fc-list',
]);
const SAFE_GIT = new Set(['status', 'log', 'diff', 'show', 'branch', 'remote', 'blame', 'ls-files', 'rev-parse', 'describe', 'tag']);
/**
 * 危险命令：按解析出来真正执行的程序（argv）判断，不在原始文本里找关键词——
 * 否则 ls report-rm.txt、echo "please su" 这种也会被当成删除、提权。
 * net：只跟「数据往哪去」有关。云电脑的网络出口已经强制按域名授权时（见 lib/egress.ts）不再按命令猜。
 */
interface Danger { why: string; net?: boolean; hit: (argv: string[]) => boolean }
const DELETE_CMDS = ['rm', 'shred', 'unlink', 'rmdir', 'srm'];
/** git 的子命令：跳过 -C <目录>、-c <配置> 这类全局选项（git -C x push 也是 push） */
function gitSub(argv: string[]): string[] {
  let i = 1;
  while (i < argv.length && argv[i].startsWith('-')) i += ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path'].includes(argv[i]) ? 2 : 1;
  return argv.slice(i);
}
const DANGER: Danger[] = [
  { why: '删除文件', hit: (a) => DELETE_CMDS.includes(cmdName(a[0])) || (cmdName(a[0]) === 'find' && (a.includes('-delete') || a.some((w, i) => /^-(exec|execdir|ok|okdir)$/.test(w) && DELETE_CMDS.includes(cmdName(a[i + 1]))))) },
  { why: '提升权限', hit: (a) => ['sudo', 'su', 'doas', 'pkexec'].includes(cmdName(a[0])) },
  { why: '改写或推送代码', hit: (a) => {
    if (cmdName(a[0]) !== 'git') return false;
    const [sub, ...rest] = gitSub(a);
    return ['push', 'clean', 'rebase'].includes(sub) || (sub === 'reset' && rest.includes('--hard')) || (sub === 'commit' && rest.includes('--amend'));
  } },
  { why: '发布包', hit: (a) => (['npm', 'pnpm', 'yarn'].includes(cmdName(a[0])) && a[1] === 'publish') || (cmdName(a[0]) === 'docker' && a[1] === 'push') || (cmdName(a[0]) === 'twine' && a[1] === 'upload') },
  { why: '连接远程主机', net: true, hit: (a) => ['ssh', 'scp', 'rsync', 'sftp'].includes(cmdName(a[0])) },
  { why: '结束进程或关机', hit: (a) => ['kill', 'pkill', 'killall', 'shutdown', 'reboot', 'halt', 'poweroff'].includes(cmdName(a[0])) },
  { why: '修改权限或磁盘', hit: (a) => ['chmod', 'chown', 'chgrp', 'dd'].includes(cmdName(a[0])) || cmdName(a[0]).startsWith('mkfs') },
  { why: '向外部发送数据', net: true, hit: (a) =>
    (cmdName(a[0]) === 'curl' && a.some((w, i) => /^(-d|--data(-\w+)?|-F|--form(-string)?|-T|--upload-file|--json)$/.test(w) || /^-d./.test(w) || /^-[A-Za-z]*[dFT][A-Za-z]*$/.test(w) || /^-X(POST|PUT|DELETE|PATCH)$/i.test(w) || (/^(-X|--request)$/.test(w) && /^(POST|PUT|DELETE|PATCH)$/i.test(a[i + 1] ?? '')))) ||
    (cmdName(a[0]) === 'wget' && a.some((w) => /^--(post-data|post-file|method|body-data|body-file)/.test(w))) },
];
/** 管道把下载的内容直接交给解释器：要看管道结构，解析结果里没有，在去掉引号内容的文本上看 */
const PIPE_TO_SHELL = /\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(sh|bash|zsh|python3?)\b/;

/** 去掉 heredoc 的正文（里面是脚本代码，不是 shell 语法），避免把代码里的 > $( 当成重定向 */
const stripHeredocs = (cmd: string) => cmd.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\s|$)/g, '<<HEREDOC');
/** 去掉单引号字符串（shell 不会展开里面的内容） */
const stripSingleQuoted = (cmd: string) => cmd.replace(/'[^']*'/g, "''");

/** 写到哪里：重定向的目标路径 */
const redirectTargets = (cmd: string) => [...cmd.matchAll(/(?:^|[^2&<])>>?\s*([^\s;&|]+)/g)].map((m) => m[1]).filter((t) => t !== '/dev/null' && !t.startsWith('&'));
const insideSandboxDirs = (p: string) => !p.startsWith('/') || p.startsWith('/workspace/') || p === '/workspace' || p.startsWith('/tmp/');

/**
 * bash 命令的风险。
 * - 云电脑里（Niuma Bot 自己的 bash 工具）：容器本身就是边界，跑脚本、装依赖、改工作目录里的文件都直接执行；
 *   只有删除、提权、推送/发布、向外发数据、连远程主机、写工作目录以外的位置才问。
 * - 本机（Claude Code 的 Bash）：只读命令放行，其余都问。
 */
const SANDBOX_ROOT = '/workspace';
/** rm / rmdir / unlink 认得的选项；不认得的（比如 shred 式的覆盖）就不当成可撤销 */
const RM_OPT = /^(-[rRfidv]+|--(recursive|force|dir|verbose|one-file-system|preserve-root|interactive=never))$/;
/** 包装命令里这些不改变参数的含义（xargs、bash -c、sudo 会，见 deleteTargets） */
const PLAIN_VIA = /^(env|time|nohup|timeout|nice|ionice|command|builtin|stdbuf|setsid)\b/;

/**
 * 删除命令要删哪些路径（绝对路径，可以带通配符，备份时在云电脑里展开）。
 * 认不准就返回 null（按原来的办法问）：变量、~、命令替换、xargs/bash -c 传进来的参数、不认得的选项、
 * 前面有 cd 又用相对路径、要删工作区本身或受保护的目录。/tmp 下的不用备份（容器重建就没了）。
 */
export function deleteTargets(commands: { argv: string[]; via?: string }[], cwd: string): { backup: string[]; scratch: string[] } | null {
  const backup = new Set<string>();
  const scratch = new Set<string>();
  let sawCd = false;
  for (const c of commands) {
    const name = cmdName(c.argv[0]);
    if (NAV_CMDS.has(name)) {
      sawCd = true;
      continue;
    }
    if (!DANGER[0].hit(c.argv)) continue;
    if (!['rm', 'rmdir', 'unlink'].includes(name)) return null;
    if (c.via && !PLAIN_VIA.test(c.via)) return null;
    let endOpts = false;
    const args: string[] = [];
    for (const w of c.argv.slice(1)) {
      if (!endOpts && w === '--') endOpts = true;
      else if (!endOpts && w.startsWith('-')) {
        if (!RM_OPT.test(w)) return null;
      } else args.push(w);
    }
    if (!args.length) return null;
    for (const w of args) {
      if (!w || /[$`~\\\n]/.test(w)) return null;
      if (!w.startsWith('/') && sawCd) return null;
      const abs = posix.resolve(cwd, w);
      if (abs.startsWith('/tmp/')) scratch.add(abs);
      else if (
        abs.startsWith(`${SANDBOX_ROOT}/`) &&
        !abs.startsWith(`${SANDBOX_ROOT}/.browser-profile`) &&
        abs !== `${SANDBOX_ROOT}/.bots` &&
        !/^\/workspace\/[*?[]/.test(abs) // /workspace/* 这种等于清空工作区
      ) backup.add(abs);
      else return null;
    }
  }
  return backup.size || scratch.size ? { backup: [...backup], scratch: [...scratch] } : null;
}

function assessCommand(cmd: string, sandboxed: boolean, opts: SandboxOpts & { cwd?: string } = {}): Decision {
  const { egressEnforced = false } = opts;
  const rules = sandboxed && egressEnforced ? DANGER.filter((d) => !d.net) : DANGER;
  // 先解析成命令列表：看不懂的命令不猜，直接问；bash -c / sudo / xargs 包着的命令也逐条检查
  const parsed = parseShell(cmd);
  if (parsed.failed) return { action: 'ask', reason: `命令无法解析（${parsed.reason}），无法判断是否安全` };
  const shell = stripSingleQuoted(stripHeredocs(cmd));
  if (!(sandboxed && egressEnforced) && PIPE_TO_SHELL.test(shell)) return { action: 'ask', reason: '命令可能下载并执行脚本' };
  let deletes = false;
  let ownKills = false;
  for (const c of parsed.commands) {
    if (c.via && ELEVATED_VIA.test(c.via)) return { action: 'ask', reason: '命令可能提升权限' };
    const d = rules.find((x) => x.hit(c.argv));
    if (d) {
      // 云电脑里能撤销的删除：先备份再做（下面算出要备份的路径，认不准再问）
      if (d === DANGER[0] && sandboxed && opts.undoable) {
        deletes = true;
        continue;
      }
      // 隔离的云电脑里，Bot 只能结束自己启动的进程（浏览器、其他 Bot 的进程它没权限动）
      if (d.why === '结束进程或关机' && sandboxed && opts.isolated && ['kill', 'pkill', 'killall'].includes(cmdName(c.argv[0]))) {
        ownKills = true;
        continue;
      }
      return { action: 'ask', reason: `命令可能${d.why}${c.via ? `（藏在 ${c.via} 里）` : ''}` };
    }
    if (cmdName(c.argv[0]) === 'eval') return { action: 'ask', reason: 'eval 会执行拼出来的命令，无法判断' };
  }
  let undo: Decision['undo'];
  if (deletes) {
    const cwd = opts.cwd ?? SANDBOX_ROOT;
    const t = deleteTargets(parsed.commands, cwd);
    if (!t) return { action: 'ask', reason: '命令可能删除文件（认不准要删哪些路径，没法先备份）' };
    if (t.backup.length) undo = { paths: t.backup, cwd };
  }
  const extra = [undo ? '删除前会先备份，可以撤销' : deletes ? '只删 /tmp 里的临时文件' : '', ownKills ? '只能结束自己启动的进程' : ''].filter(Boolean).join('；');
  if (sandboxed) {
    const outside = redirectTargets(shell).find((t) => !insideSandboxDirs(t));
    if (outside) return { action: 'ask', reason: `会写入工作目录以外的 ${outside}` };
    if (extra) return { action: 'allow', reason: `在云电脑里执行（${extra}${egressEnforced ? '；网络只能访问授权的网站' : ''}）`, ...(undo ? { undo } : {}) };
    return { action: 'allow', reason: egressEnforced ? '在云电脑里执行（不涉及删除、推送；网络只能访问授权的网站）' : '在云电脑里执行（不涉及删除、推送或向外发送数据）' };
  }
  // 本机：只要有重定向写文件或命令替换，就不算只读
  if (/[^2&]>|>>|`|\$\(/.test(shell.replace(/2>&1|2>\/dev\/null|>\s*\/dev\/null/g, ''))) return { action: 'ask', reason: '命令会写文件或执行子命令' };
  const segments = parsed.commands.map((c) => ({ seg: render(c), words: c.argv }));
  for (const { seg, words } of segments) {
    const c = words[0]?.replace(/^.*\//, '');
    if (['cd', 'pushd', 'popd'].includes(c)) continue;
    if (c === 'git' && SAFE_GIT.has(words[1])) continue;
    if (c === 'find' && !/-delete|-exec|-ok/.test(seg)) continue;
    if (c === 'sed' && /\s-i\b/.test(seg)) return { action: 'ask', reason: 'sed -i 会修改文件' };
    if ((c === 'python3' || c === 'python' || c === 'node') && /^(--version|-V|-v)$/.test(words[1] ?? '')) continue;
    if (!READONLY_CMDS.has(c)) return { action: 'ask', reason: `「${c}」不在只读命令列表里` };
  }
  return { action: 'allow', reason: '只读命令' };
}

export const RISKY_LABEL = /(支付|付款|购买|下单|结算|提交订单|删除|移除|注销|转账|发送|发布|提交|确认|授权|同意|订阅|退订|pay|buy|purchase|checkout|order|delete|remove|send|publish|submit|confirm|authorize|transfer|subscribe)/i;

function assessSmart(tool: string, input: any, arg: string, opts: SandboxOpts = {}): Decision {
  switch (tool) {
    case 'bash':
      if (opts.localCommand && opts.localRoot) return opts.localScratch ? assessLocalBounded(String(input?.command ?? ''), opts.localRoot) : assessCommand(String(input?.command ?? ''), false);
      return assessCommand(String(input?.command ?? ''), true, { ...opts, cwd: posix.resolve(SANDBOX_ROOT, String(input?.cwd ?? '.')) });
    case 'Bash':
      if (opts.localScratch && opts.localRoot) return assessLocalBounded(String(input?.command ?? ''), opts.localRoot);
      return assessCommand(String(input?.command ?? ''), false);
    case 'write_file':
      return String(input?.path ?? '').startsWith('/workspace/') || !String(input?.path ?? '').startsWith('/') ? { action: 'allow', reason: '只写云电脑工作目录' } : { action: 'ask', reason: '写工作目录以外的位置' };
    case 'browser_click':
    case 'browser_click_xy':
    case 'browser_press':
    case 'browser_select':
    case 'browser_drag':
      if (tool === 'browser_click_xy') {
        const label = arg.trim();
        if (!label) return { action: 'ask', reason: '按坐标点击，无法判断点的是什么' };
        return RISKY_LABEL.test(label) ? { action: 'ask', reason: `按坐标点击「${label.slice(0, 30)}」可能提交表单、付款或删除内容` } : { action: 'allow', reason: `按坐标点击「${label.slice(0, 30)}」` };
      }
      if (tool === 'browser_press' && !/^(Enter|Return)$/i.test(String(input?.key ?? ''))) return { action: 'allow', reason: '普通按键' };
      return RISKY_LABEL.test(arg) ? { action: 'ask', reason: `「${arg.slice(0, 30)}」可能提交表单、付款或删除内容` } : { action: 'allow', reason: '普通的页面操作' };
    case 'browser_type':
      if (opts.localBrowser && input?.submit) return { action: 'ask', reason: '这一步会在你自己的 Chrome 里输入并提交，用的是你已经登录的真实账号' };
      return input?.submit && RISKY_LABEL.test(arg) ? { action: 'ask', reason: '输入后会提交' } : { action: 'allow', reason: '只是输入文字' };
    case 'browser_download':
      return { action: 'allow', reason: '下载到云电脑' };
    case 'browser_upload':
      return { action: 'ask', reason: '会把文件上传到网站' };
    case 'create_bot':
      return { action: 'ask', reason: '将在当前团队新增一位 Bot' };
    case 'update_bot': {
      const fields = [input?.name !== undefined && '名称', input?.avatar !== undefined && '头像', input?.role !== undefined && '岗位职责'].filter(Boolean).join('、');
      return {
        action: 'ask',
        reason: `将修改成员${input?.target ? `「${String(input.target).slice(0, 40)}」` : ''}的${fields || '设定'}`,
      };
    }
    case 'create_group': {
      const count = Array.isArray(input?.botIds) ? input.botIds.length : 0;
      const start = input?.openingMessage ? '，并立即发出开场消息启动讨论' : '';
      const sched = input?.routine ? `，同时配置定时任务${input.routine.cron ? `（${input.routine.cron}）` : input.routine.at ? `（${input.routine.at}）` : ''}` : '';
      return {
        action: 'ask',
        reason: `将在当前团队创建群聊${input?.title ? `「${String(input.title).slice(0, 40)}」` : ''}${count ? `（指定 ${count} 位成员）` : ''}${sched}${start}`,
      };
    }
    case 'create_routine':
    case 'update_routine': {
      if (tool === 'update_routine' && input?.enabled === false && Object.keys(input).every((k) => k === 'id' || k === 'enabled')) return { action: 'allow', reason: '只是暂停定时任务' };
      const es = input?.event_source;
      const when = input?.trigger === 'event_source' || es ? `每 ${es?.everyMinutes ?? '?'} 分钟查询连接器工具「${es?.tool ?? ''}」，有符合条件的新内容时自动执行` : input?.trigger === 'webhook' ? '外部系统调用 Webhook 时' : input?.trigger === 'once' && input?.at ? `在 ${input.at}${input.timezone ? `（${input.timezone}）` : ''} 执行一次` : input?.cron ? `按「${input.cron}」${input.timezone ? `（${input.timezone}）` : ''}` : '';
      return { action: 'ask', reason: `${tool === 'create_routine' ? '新建' : '修改'}的定时任务会在你不在时自动执行${when ? `：${when}` : ''}` };
    }
    case 'save_factory': {
      const when = input?.cron ? `，并按「${input.cron}」${input.timezone ? `（${input.timezone}）` : ''}定时自动运行` : '';
      return { action: 'ask', reason: `${input?.id ? '修改' : '新建'}流水线${input?.name ? `「${input.name}」` : ''}：让多个 Bot 按顺序接力${when}` };
    }
    case 'run_factory':
      return { action: 'ask', reason: '会让多个 Bot 依次开始工作' };
    case 'delete_factory':
      return { action: 'ask', reason: '删除流水线不能恢复' };
    case 'delete_routine':
      return { action: 'ask', reason: '删除定时任务不能恢复' };
    case 'request_task_permissions': {
      const kinds: Record<string, string> = { site_actions: '在网站上上传/提交/发布', connector_write: '通过连接器新建/修改', git_push: '推送代码', use_credential: '使用凭据' };
      const items = (Array.isArray(input?.permissions) ? input.permissions : []).slice(0, 10).map((p: any) => `${kinds[p?.kind] ?? p?.kind}：${String(p?.where ?? '').slice(0, 60)}`);
      return { action: 'ask', reason: `${input?.purpose ? `为了「${String(input.purpose).slice(0, 80)}」，` : ''}请批准这次任务的范围：${items.join('；') || '（未填写）'}（批准后这个对话里 24 小时内，范围内的步骤不再逐一询问；删除、付款照样问）` };
    }
    case 'request_network_access': {
      const domains = (Array.isArray(input?.domains) ? input.domains : []).map(String).slice(0, 10);
      return { action: 'ask', reason: `命令要访问这些网站：${domains.join('、') || '（未填写）'}${input?.reason ? `。用途：${String(input.reason).slice(0, 120)}` : ''}（批准后这个对话里都可以访问）` };
    }
    case 'browser_fill_secret':
      return { action: 'ask', reason: `要把凭据 ${input?.name ?? ''} 填进网页` };
    case 'mobile_fill_secret':
      return { action: 'ask', reason: `要把凭据 ${input?.name ?? ''} 填进手机应用` };
    case 'Read':
    case 'Glob':
    case 'Grep':
    case 'WebSearch':
    case 'WebFetch':
    case 'LS':
      return { action: 'allow', reason: '只读操作' };
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit': {
      // 以前不看路径一律放行（理由却写着「工作目录里」）；Claude 的钩子放行后 Claude Code 不再自己检查，工作目录外的改动也就没人拦了
      if (!opts.localRoot) return { action: 'allow', reason: '修改工作目录里的文件' };
      const target = String(input?.file_path ?? input?.notebook_path ?? input?.path ?? '');
      const abs = target ? resolveLocalPath(target, opts.localRoot) : null;
      if (abs && insideLocal(abs, opts.localRoot)) return { action: 'allow', reason: '修改工作目录里的文件' };
      return { action: 'ask', reason: `会修改工作目录以外的文件${target ? `：${target.slice(0, 80)}` : ''}` };
    }
    case 'local_write_file':
      return { action: 'ask', reason: `将在你的本机电脑写入文件：${input?.path ?? ''}` };
    case 'local_bash':
      return { action: 'ask', reason: `将在你的本机电脑执行命令：${String(input?.command ?? '').slice(0, 80)}` };
    case 'local_agent_task':
      return { action: 'ask', reason: `将在你的本机电脑调用 ${input?.agent ?? '本机 Agent'}（目录：${input?.cwd ?? ''}）` };
    case 'mobile_tap': {
      const label = (arg || String(input?.label ?? '')).trim();
      if (label && RISKY_LABEL.test(label)) return { action: 'ask', reason: `点击手机上的「${label.slice(0, 30)}」可能涉及付款、提交或删除` };
      if (!label && input?.ref === undefined) return { action: 'ask', reason: '按坐标点击手机屏幕，无法判断点击目标是什么' };
      return { action: 'allow', reason: label ? `点击手机上的「${label.slice(0, 30)}」` : '普通手机点击操作' };
    }
    case 'mobile_type':
      return input?.submit && (RISKY_LABEL.test(arg) || RISKY_LABEL.test(String(input?.text ?? '')))
        ? { action: 'ask', reason: '在手机上输入并提交' }
        : { action: 'allow', reason: '在手机输入框中输入文字' };
    case 'mobile_press_key':
      return { action: 'allow', reason: '按下手机系统按键' };
    case 'mobile_push_file':
      return { action: 'allow', reason: `把云电脑文件 ${String(input?.cloudPath ?? '')} 推送到手机` };
    case 'mobile_pull_file':
      if (input?.listOnly || !input?.remotePath) return { action: 'allow', reason: '查看手机目录中的最近文件' };
      return { action: 'ask', reason: `将从手机拉取文件 ${String(input.remotePath)} 到云电脑` };
    default:
      return { action: 'ask', reason: '未知操作' };
  }
}

/** 一条 shell 命令里「睡很久再继续」的写法：整个任务会被占着，用户却看不出在等什么 */
const LONG_WAIT_SECONDS = 300;
export const LONG_WAIT_MESSAGE = '不要用 sleep 长时间等待（任务会一直占着，用户也看不出在等什么）。遇到额度用完、限流、要等一段时间才恢复这类情况：立刻停下，告诉用户卡在哪里、大概要等多久，让用户决定是换个办法、等恢复后再叫你，还是别的。已经做好的部分先说明并交付。如果你有 create_routine 工具，也可以在用户同意后建一个一次性定时任务（trigger=once），到点自动叫你回来继续，这次运行正常结束。';
export function longWaitIn(command: string): string | null {
  for (const m of command.matchAll(/\bsleep\s+((?:\d+(?:\.\d+)?[smhd]?\s*)+)(?=$|[\s;&|)])/g)) {
    const secs = [...m[1].matchAll(/(\d+(?:\.\d+)?)([smhd]?)/g)].reduce((sum, p) => sum + Number(p[1]) * ({ '': 1, s: 1, m: 60, h: 3600, d: 86400 } as Record<string, number>)[p[2]], 0);
    if (secs >= LONG_WAIT_SECONDS) return `sleep ${m[1].trim()}`;
  }
  // 先用 date 算出要等到几点，再 sleep 那个变量
  if (/\bsleep\s+"?\$\{?\w+/.test(command) && /\bdate\b/.test(command)) return '等到某个时间点再继续';
  return null;
}

// ---------------- 本机：按工作目录边界判断（暂存工作目录的本机 Bot） ----------------
//
// 第一性原理：风险不在命令叫什么，而在效果落在哪里。本机 Bot 默认的工作目录 data/agents/<botId> 是它自己的暂存区，
// 删掉、改掉的都只是它自己的产物（2026-11-23 用户同意：工作目录内全部放行，越界才问）。
// 所以这里不再看「是不是只读命令」，而是看：写到哪、删到哪、会不会动到工作目录以外的系统和应用、会不会往外发。
// 认不出的路径（变量、命令替换）一律按越界处理；任意程序（ffmpeg、python3 脚本）内部写到哪里，文本上看不出来，这一点只能接受。

const TMP_ROOTS = [...new Set(['/tmp', '/private/tmp', posix.resolve(os.tmpdir()), '/var/folders'])];

/**
 * 命令里的一个路径参数 → 绝对路径；认不出（$变量、`命令`、~别人）返回 null。
 * loopVars：for 循环变量里取值全是不含 / 的字面量的，引用它（$f、${f}、${f%.png}）只会是当前目录里的一个名字，换成占位名再判断
 */
function resolveLocalPath(word: string, cwd: string | null, loopVars: Record<string, string[] | null> = {}): string | null {
  if (!word) return null;
  word = word.replace(/\$\{([A-Za-z_]\w*)([^}/]*)\}|\$([A-Za-z_]\w*)/g, (m, a, _mod, b) => (loopVars[a ?? b] ? '_v_' : m));
  if (/[$`\\\n]/.test(word)) return null;
  let p = word;
  if (p === '~' || p.startsWith('~/')) p = os.homedir() + p.slice(1);
  else if (p.startsWith('~')) return null;
  if (p.startsWith('/')) return posix.resolve(p);
  return cwd ? posix.resolve(cwd, p) : null;
}

/** 已存在的最近一级目录的真实路径：工作目录里放一个指向外面的符号链接，也不能借道写出去 */
function realOf(abs: string): string {
  let cur = abs;
  const rest: string[] = [];
  for (let i = 0; i < 64; i++) {
    try { return posix.join(realpathSync(cur), ...rest.reverse()); } catch { /* 还不存在：往上找 */ }
    const parent = posix.dirname(cur);
    if (parent === cur) break;
    rest.push(posix.basename(cur));
    cur = parent;
  }
  return abs;
}

const within = (p: string, root: string) => p === root || p.startsWith(root.endsWith('/') ? root : `${root}/`);
/** 在工作目录或临时目录里（按真实路径） */
function insideLocal(abs: string, root: string): boolean {
  const glob = abs.search(/[*?[]/);
  const fixed = glob >= 0 ? posix.dirname(abs.slice(0, glob) + 'x') : abs; // 通配符只看固定的前缀部分
  const real = realOf(fixed);
  const realRoot = realOf(posix.resolve(root));
  // 只按真实路径判断：字面上在临时目录里、实际通过链接指向别处的，不算
  return within(real, realRoot) || TMP_ROOTS.some((t) => within(real, realOf(t)));
}

/** 会动到工作目录以外的系统或应用：不管路径，都要问 */
const LOCAL_ESCAPES: { why: string; hit: (a: string[]) => boolean }[] = [
  { why: '控制其他应用或系统界面', hit: (a) => ['osascript', 'open', 'shortcuts'].includes(cmdName(a[0])) },
  { why: '修改系统设置、计划任务或钥匙串', hit: (a) => ['launchctl', 'crontab', 'security', 'diskutil', 'networksetup', 'systemsetup', 'scutil', 'pmset', 'csrutil', 'spctl', 'tccutil'].includes(cmdName(a[0])) || (cmdName(a[0]) === 'defaults' && ['write', 'delete', 'import'].includes(a[1])) },
  { why: '在系统里安装或卸载软件', hit: (a) => cmdName(a[0]) === 'brew' || cmdName(a[0]) === 'installer' || (['npm', 'pnpm', 'yarn'].includes(cmdName(a[0])) && (a.includes('-g') || a.includes('--global') || a[1] === 'global')) || (['pip', 'pip3'].includes(cmdName(a[0])) && a.includes('--user')) },
];

/** 一条命令的非选项参数（-- 之后的都算参数） */
function positional(argv: string[]): string[] {
  const out: string[] = [];
  let end = false;
  for (const w of argv.slice(1)) {
    if (!end && w === '--') end = true;
    else if (!end && w.startsWith('-') && w !== '-') continue;
    else out.push(w);
  }
  return out;
}

/** 取选项的值：-C dir、--prefix dir、--prefix=dir */
function flagValue(argv: string[], ...flags: string[]): string | undefined {
  for (let i = 1; i < argv.length; i++) {
    for (const f of flags) {
      if (argv[i] === f) return argv[i + 1];
      if (f.startsWith('--') && argv[i].startsWith(`${f}=`)) return argv[i].slice(f.length + 1);
    }
  }
  return undefined;
}

/** 这条命令会写 / 删的路径（按命令的参数位置）；不写文件的命令返回空 */
function localWriteTargets(argv: string[]): { paths: string[]; deletes: boolean } | 'remote' {
  const name = cmdName(argv[0]);
  const args = positional(argv);
  const optValue = (...flags: string[]) => flagValue(argv, ...flags);
  if (DELETE_CMDS.includes(name)) return { paths: args, deletes: true };
  if (name === 'find' && DANGER[0].hit(argv)) {
    // find 的搜索起点：表达式（-name、( 、!）之前的参数；没写就是当前目录
    const roots: string[] = [];
    for (const w of argv.slice(1)) { if (w.startsWith('-') || w === '(' || w === '!') break; roots.push(w); }
    return { paths: roots.length ? roots : ['.'], deletes: true };
  }
  if (name === 'mv') return { paths: args, deletes: true };  // 源文件会被移走：源和目标都得在工作目录里
  if (['cp', 'ln', 'install'].includes(name)) { const t = optValue('-t', '--target-directory'); return { paths: t ? [t] : args.slice(-1), deletes: false }; }
  if (['mkdir', 'touch', 'tee', 'truncate', 'rmdir'].includes(name)) return { paths: args, deletes: false };
  if (['chmod', 'chown', 'chgrp'].includes(name)) return { paths: args.slice(1), deletes: false };
  if (name === 'dd') { const of = argv.find((w) => w.startsWith('of=')); return { paths: of ? [of.slice(3)] : [], deletes: false }; }
  if (name === 'sed' || name === 'perl') {
    // 就地修改：-i、-i.bak、--in-place，或合在一起的 -Ei / -pi
    if (!argv.some((w) => w.startsWith('--in-place') || /^-[a-zA-Z]*i/.test(w))) return { paths: [], deletes: false };
    const script = argv.some((w) => w === '-e' || w === '-f' || w.startsWith('--expression') || w.startsWith('--file'));
    return { paths: script ? args : args.slice(1), deletes: false };
  }
  if (name === 'curl') { const o = optValue('-o', '--output'); return { paths: o ? [o] : [], deletes: false }; }
  if (name === 'wget') { const o = optValue('-O', '--output-document', '-P', '--directory-prefix'); return { paths: o ? [o] : ['.'], deletes: false }; }
  if (name === 'rsync' || name === 'scp') {
    if (args.some((w) => /^[^/\s]*[^/\\\s]:/.test(w) && !/^[A-Za-z]:/.test(w))) return 'remote';
    return { paths: [...args.slice(-1), ...(argv.includes('--remove-source-files') ? args.slice(0, -1) : [])], deletes: argv.includes('--delete') };
  }
  if (name === 'tar' && argv.some((w) => /^-?[a-zA-Z]*x/.test(w) && !w.startsWith('--'))) { const c = optValue('-C', '--directory'); return { paths: [c ?? '.'], deletes: false }; }
  if (name === 'unzip') { const d = optValue('-d'); return { paths: [d ?? '.'], deletes: false }; }
  return { paths: [], deletes: false };
}

function assessLocalBounded(cmd: string, root: string): Decision {
  const parsed = parseShell(cmd);
  if (parsed.failed) return { action: 'ask', reason: `命令无法解析（${parsed.reason}），无法判断效果落在哪里` };
  const shell = stripSingleQuoted(stripHeredocs(cmd));
  if (PIPE_TO_SHELL.test(shell)) return { action: 'ask', reason: '命令可能下载并执行脚本' };
  let cwd: string | null = posix.resolve(root);
  const vars = parsed.loopVars ?? {};
  for (const c of parsed.commands) {
    const name = cmdName(c.argv[0]);
    if (c.via && ELEVATED_VIA.test(c.via)) return { action: 'ask', reason: '命令可能提升权限' };
    // 切换目录：跟踪当前目录（cd 到外面本身没关系，之后的写入会按外面的路径判断）
    if (name === 'cd' || name === 'pushd') {
      const target = c.argv[1];
      cwd = !target || target === '~' ? os.homedir() : target === '-' ? null : resolveLocalPath(target, cwd, vars);
      continue;
    }
    if (name === 'popd') { cwd = null; continue; }
    const escape = LOCAL_ESCAPES.find((e) => e.hit(c.argv));
    if (escape) return { action: 'ask', reason: `命令会${escape.why}` };
    // 删除、复制、改权限这些按路径判断；其余危险操作照旧要问（提权、推送、发布、连远程、结束进程、往外发数据）
    const danger = DANGER.find((d) => d.hit(c.argv));
    const pathJudged = danger && ['删除文件', '连接远程主机', '修改权限或磁盘'].includes(danger.why) && !(danger.why === '连接远程主机' && !['rsync', 'scp'].includes(name)) && !(danger.why === '修改权限或磁盘' && name.startsWith('mkfs'));
    if (danger && !pathJudged) return { action: 'ask', reason: `命令可能${danger.why}${c.via ? `（藏在 ${c.via} 里）` : ''}` };
    // 程序默认写到「当前目录」：当前目录在工作目录外（或认不出），只读命令以外的都要问。
    // git -C / make -C / npm --prefix 这类「到别处去执行」的参数同理
    const readOnlyCmd = READONLY_CMDS.has(name) || name === 'true' || (name === 'git' && SAFE_GIT.has(gitSub(c.argv)[0]));
    if (!readOnlyCmd) {
      const elsewhere = ['git', 'make', 'pnpm'].includes(name) ? flagValue(c.argv, '-C', '--dir') : ['npm', 'yarn', 'pnpm'].includes(name) ? flagValue(c.argv, '--prefix', '--cwd') : undefined;
      const runDir = elsewhere !== undefined ? resolveLocalPath(elsewhere, cwd, vars) : cwd;
      if (!runDir) return { action: 'ask', reason: `认不出「${name}」在哪个目录执行，无法确认是否在工作目录里` };
      if (!insideLocal(runDir, root)) return { action: 'ask', reason: `会在工作目录以外（${runDir.slice(0, 60)}）运行「${name}」，可能写到那里` };
    }
    const t = localWriteTargets(c.argv);
    if (t === 'remote') return { action: 'ask', reason: '命令可能连接远程主机' };
    for (const w of [...t.paths, ...c.writes]) {
      const abs = resolveLocalPath(w, cwd, vars);
      if (!abs) return { action: 'ask', reason: `认不出「${w.slice(0, 40)}」指向哪里（变量或命令替换），无法确认是否在工作目录里` };
      if (!insideLocal(abs, root)) return { action: 'ask', reason: `会${t.deletes ? '删除或移动' : '写入'}工作目录以外的 ${abs.slice(0, 80)}` };
      if (t.deletes && realOf(abs) === realOf(posix.resolve(root))) return { action: 'ask', reason: '会删除整个工作目录' };
    }
  }
  return { action: 'allow', reason: '在工作目录里执行（效果不出工作目录）' };
}

export function decide(
  bot: { approvalMode: string; alwaysAllow: string[]; approvalRules?: ApprovalRule[] | null; agentConfig?: { mcpToolPolicy?: Record<string, 'allow' | 'ask' | 'block'> | null } | null },
  tool: string,
  input: unknown,
  labels?: Map<string, string>,
  mcpAccess?: McpToolAccess,
  /** 云电脑的能力（sandboxCaps）：出口已强制按域名授权、Bot 之间已隔离、支持删除前备份 */
  opts?: SandboxOpts,
): Decision {
  if (tool === 'request_human_takeover') return { action: 'ask', reason: '需要你本人操作', basis: 'human' };
  if (tool === 'request_user_form') return { action: 'allow', reason: '仅向用户询问普通任务参数', basis: 'safe' };
  if (tool === 'cloud_task') return { action: 'allow', reason: '云电脑助手的每个操作独立审批', basis: 'safe' };
  if (tool === 'mobile_task') return { action: 'allow', reason: '手机助手的每个操作独立审批', basis: 'safe' };
  if (tool === 'run_subtask' || tool === 'run_subtasks') return { action: 'allow', reason: '子任务的每个操作独立审批', basis: 'safe' };
  if (SAFE_TOOLS.has(tool)) {
    const allow = allowRuleFor(bot.approvalRules ?? [], tool, primaryArg(tool, input, labels), null);
    if (allow) return { action: 'allow', reason: `命中允许规则「${allow.tool}${allow.pattern ? ` ${allow.pattern}` : ''}」`, rule: allow, basis: 'rule' };
    if (bot.alwaysAllow.includes(tool)) return { action: 'allow', reason: '已设为始终允许', basis: 'always' };
    if (bot.approvalMode === 'auto') return { action: 'allow', reason: '全部自动执行', basis: 'mode' };
    return { action: 'allow', reason: '只读工具', basis: 'safe' };
  }
  if (tool === 'browser_run') return decideBrowserRun(bot, input, labels, mcpAccess, opts);
  if (tool === 'mobile_run') return decideMobileRun(bot, input, labels, mcpAccess, opts);
  const arg = primaryArg(tool, input, labels);
  if (tool === 'bash' || tool === 'Bash') {
    const wait = longWaitIn(arg);
    if (wait) return { action: 'deny', reason: `命令里有长时间等待（${wait}）。${LONG_WAIT_MESSAGE}`, basis: 'rule' };
  }
  const toolPolicy = tool.startsWith('mcp__') ? bot.agentConfig?.mcpToolPolicy?.[tool] : undefined;
  if (toolPolicy === 'block') return { action: 'deny', reason: '这个工具已被禁用', basis: 'rule' };
  const rules = bot.approvalRules ?? [];
  const segs = bashSegments(tool, arg);
  const ask = rules.find((r) => r.effect === 'ask' && askRuleHits(r, tool, arg, segs));
  if (ask) return { action: 'ask', reason: `命中询问规则「${ask.tool}${ask.pattern ? ` ${ask.pattern}` : ''}」`, rule: ask, basis: 'rule' };
  if (toolPolicy === 'ask') return { action: 'ask', reason: '你在「连接与工具」里设为每次询问', basis: 'rule' };
  if (toolPolicy === 'allow') return { action: 'allow', reason: '你在「连接与工具」里设为自动执行', basis: 'rule' };
  const allow = allowRuleFor(rules, tool, arg, segs);
  if (allow) return { action: 'allow', reason: `命中允许规则「${allow.tool}${allow.pattern ? ` ${allow.pattern}` : ''}」`, rule: allow, basis: 'rule' };
  if (bot.alwaysAllow.includes(tool)) return { action: 'allow', reason: '已设为始终允许', basis: 'always' };
  // 发邮件：不管什么模式都先给用户看草稿
  if (tool === 'send_email') return { action: 'ask', reason: '发邮件前请你确认（这是草稿）', basis: 'human' };
  if (bot.approvalMode === 'auto') return { action: 'allow', reason: '全部自动执行', basis: 'mode' };
  if (bot.approvalMode === 'ask') return { action: 'ask', reason: '每次都需要确认', basis: 'mode' };
  if (tool.startsWith('mcp__')) {
    // mcp__<服务>__<工具>：把服务名交给推断，去掉工具名上的服务前缀（notion-fetch → fetch）
    const [, server, ...rest] = tool.split('__');
    switch (mcpAccess ?? inferMcpToolAccess(rest.join('__'), undefined, server)) {
      case 'declared-read': return { action: 'allow', reason: '连接器已声明为只读操作', basis: 'safe' };
      case 'inferred-read': return { action: 'allow', reason: '识别为外部工具的读取操作', basis: 'smart' };
      case 'may-write': return { action: 'ask', reason: '外部工具可能修改数据', basis: 'smart' };
      case 'unknown': return { action: 'ask', reason: '无法确认此工具是否只读', basis: 'smart' };
    }
  }
  return { ...assessSmart(tool, input, arg, opts), basis: 'smart' };
}

/**
 * browser_run：一串浏览器动作。每一步按单独调用对应工具时的判断来算，取最严格的那个——
 * 批量执行不能绕过审批：只要其中有一步（比如点「发布」「删除」）单独做时要问，整串就要问，原因写明是第几步。
 * 用文字指定的元素（target.text），按坐标点击的规则看这段文字（看不出是什么就要问）。
 */
function decideBrowserRun(bot: Parameters<typeof decide>[0], input: any, labels: Map<string, string> | undefined, mcpAccess: McpToolAccess | undefined, opts: SandboxOpts | undefined): Decision {
  const steps: any[] = Array.isArray(input?.steps) ? input.steps : [];
  if (!steps.length) return { action: 'allow', reason: '没有要执行的步骤', basis: 'safe' };
  const rank = { allow: 0, ask: 1, deny: 2 } as Record<string, number>;
  let worst: Decision | null = null;
  let worstStep = 0;
  steps.forEach((s, i) => {
    const t = s?.target ?? (s?.ref !== undefined ? { ref: s.ref } : s?.text && s?.action !== 'type' ? { text: s.text } : undefined);
    const ref = t?.ref !== undefined ? String(t.ref) : undefined;
    const named = t ? String(t.text ?? t.label ?? t.placeholder ?? '') : '';
    let tool: string, sub: any;
    switch (s?.action) {
      case 'click': tool = ref ? 'browser_click' : 'browser_click_xy'; sub = ref ? { ref } : { label: named }; break;
      case 'hover': tool = 'browser_hover'; sub = { ref }; break;
      case 'type': tool = ref ? 'browser_type' : 'browser_click_xy'; sub = ref ? { ref, text: s.text, submit: !!s.submit } : s.submit ? { label: `${named} 提交` } : null; break;
      case 'press': tool = 'browser_press'; sub = { key: s.key }; break;
      case 'select': tool = ref ? 'browser_select' : 'browser_click_xy'; sub = ref ? { ref, values: s.values ?? s.value } : { label: named }; break;
      case 'upload': tool = 'browser_upload'; sub = { ref, paths: s.paths }; break;
      case 'navigate': tool = 'browser_navigate'; sub = { url: s.url }; break;
      case 'scroll': tool = 'browser_scroll'; sub = { direction: s.direction }; break;
      case 'wait': tool = 'browser_wait'; sub = {}; break;
      default: tool = ''; sub = null;
    }
    // 用文字指定输入框、不提交：只是打字
    if (s?.action === 'type' && !ref && !s.submit) { tool = 'browser_type'; sub = { text: s.text }; }
    let d: Decision = tool ? decide(bot, tool, sub ?? {}, labels, mcpAccess, opts) : { action: 'ask', reason: `第 ${i + 1} 步的动作「${s?.action}」认不出来`, basis: 'smart' };
    const canCheckLive = ['click', 'select', 'press'].includes(s?.action) || (s?.action === 'type' && s.submit);
    if (opts?.deferBrowserApproval && d.action === 'ask' && d.basis === 'smart' && canCheckLive) {
      opts.deferBrowserApproval(i);
      d = { action: 'allow', reason: '找到实际控件后确认', basis: 'smart' };
    }
    if (!worst || rank[d.action] > rank[worst.action]) { worst = d; worstStep = i + 1; }
  });
  const w = worst as unknown as Decision;
  if (w.action === 'allow') return { action: 'allow', reason: `${steps.length} 步都不需要确认`, basis: w.basis };
  return { ...w, reason: `第 ${worstStep} 步：${w.reason}` };
}

/**
 * mobile_run：一串手机动作。每一步按单独调用对应 mobile_* 工具时的规则判断，取最严格的那个，
 * 确保批量执行不能绕过付款、发布、删除等高风险按钮的审批。
 */
function decideMobileRun(bot: Parameters<typeof decide>[0], input: any, labels: Map<string, string> | undefined, mcpAccess: McpToolAccess | undefined, opts: SandboxOpts | undefined): Decision {
  const steps: any[] = Array.isArray(input?.steps) ? input.steps : [];
  if (!steps.length) return { action: 'allow', reason: '没有要执行的步骤', basis: 'safe' };
  const rank = { allow: 0, ask: 1, deny: 2 } as Record<string, number>;
  let worst: Decision | null = null;
  let worstStep = 0;
  steps.forEach((s, i) => {
    const named = String(s?.target?.text ?? s?.target?.resourceId ?? s?.label ?? '').trim();
    let tool: string, sub: any;
    switch (s?.action) {
      case 'tap':
        tool = 'mobile_tap';
        sub = s?.ref !== undefined ? { ref: s.ref, label: named || undefined } : { x: s?.x, y: s?.y, label: named || undefined };
        break;
      case 'type':
        tool = 'mobile_type';
        sub = { ref: s?.ref, text: s?.text, label: named || undefined, submit: !!s?.submit };
        break;
      case 'swipe':
        tool = 'mobile_swipe';
        sub = { direction: s?.direction };
        break;
      case 'press_key':
        tool = 'mobile_press_key';
        sub = { key: s?.key };
        break;
      case 'open_app':
        tool = 'mobile_open_app';
        sub = { app: s?.app };
        break;
      case 'wait':
        tool = 'mobile_snapshot';
        sub = {};
        break;
      default:
        tool = '';
        sub = null;
    }
    const d: Decision = tool ? decide(bot, tool, sub ?? {}, labels, mcpAccess, opts) : { action: 'ask', reason: `第 ${i + 1} 步的动作「${s?.action}」认不出来`, basis: 'smart' };
    if (!worst || rank[d.action] > rank[worst.action]) { worst = d; worstStep = i + 1; }
  });
  const w = worst as unknown as Decision;
  if (w.action === 'allow') return { action: 'allow', reason: `${steps.length} 步都不需要确认`, basis: w.basis };
  return { ...w, reason: `第 ${worstStep} 步：${w.reason}` };
}

/** 解释器：「python3 *」等于放行任意代码，只能按具体脚本或模块放行 */
const INTERPRETERS = new Set(['python', 'python3', 'node', 'bash', 'sh', 'zsh', 'dash', 'ruby', 'perl', 'php', 'deno', 'bun', 'lua', 'Rscript', 'osascript', 'pwsh']);
/** 按包名运行任意程序的启动器：按包放行 */
const RUNNERS = new Set(['npx', 'bunx', 'pnpx', 'uvx']);
/** 带子命令的工具：按子命令放行（git status *，不是 git *） */
const SUBCOMMAND_TOOLS = new Set(['git', 'npm', 'pnpm', 'yarn', 'docker', 'kubectl', 'gh', 'cargo', 'go', 'uv', 'pip', 'pip3', 'brew', 'poetry', 'make']);
/** 不能概括成规则的：拼出来再执行的命令 */
const NO_RULE = new Set(['eval', 'source', '.', 'exec']);
/** 规则里不能有通配符、空白、变量和命令替换（$X、`…` 拼出来的命令不知道是什么） */
const globSafe = (w: string) => !/[*?\s$`]/.test(w);

/**
 * 「以后这类都允许」：从命令里真正干活的那一条（跳过开头的 cd）生成一条范围尽量小的规则。
 * 生成不了安全的规则（内联代码 -c/-e、eval、sudo 包着的、解析不了）返回 null：只算这一次允许。
 */
export function ruleFromExample(tool: string, input: any): ApprovalRule | null {
  if (tool !== 'bash' && tool !== 'Bash') return null;
  const parsed = parseShell(String(input?.command ?? ''));
  if (parsed.failed) return null;
  // 单独的变量赋值（d=x;）解析出来是一条 true：跳过它，找真正干活的命令（否则对 d=x; ffmpeg … 生成的是没用的「true *」）
  const c = parsed.commands.find((x) => !NAV_CMDS.has(cmdName(x.argv[0])) && !(cmdName(x.argv[0]) === 'true' && x.argv.length === 1));
  if (!c || (c.via && ELEVATED_VIA.test(c.via))) return null;
  const [p0, p1, p2] = c.argv;
  const name = cmdName(p0);
  if (!p0 || NO_RULE.has(name) || !globSafe(p0)) return null;
  let head = p0;
  if (INTERPRETERS.has(name) || /^python3?\.\d+$/.test(name)) {
    if (p1 === '-m' && p2 && globSafe(p2) && !p2.startsWith('-')) head = `${p0} -m ${p2}`;
    else if (p1 && !p1.startsWith('-') && globSafe(p1)) head = `${p0} ${p1}`;
    else return null;
  } else if (RUNNERS.has(name)) {
    if (!p1 || p1.startsWith('-') || !globSafe(p1)) return null;
    head = `${p0} ${p1}`;
  } else if (SUBCOMMAND_TOOLS.has(name)) {
    // git -C x push 这种：第二个词是选项，就认不出子命令，宁可不生成（否则成了 git *）
    if (!p1 || p1.startsWith('-') || !globSafe(p1)) return null;
    head = `${p0} ${p1}`;
    // npm run / pnpm exec…：跑的是项目里的任意脚本，按具体脚本放行
    if (['run', 'exec', 'x', 'dlx', 'run-script'].includes(p1)) {
      if (!p2 || p2.startsWith('-') || !globSafe(p2)) return null;
      head = `${p0} ${p1} ${p2}`;
    }
  }
  return { effect: 'allow', tool, pattern: `${head} *` };
}
