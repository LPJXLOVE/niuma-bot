/**
 * 把一条 shell 命令解析成「可执行命令」列表，再交给风险判断。
 * 解析不了（引号没闭合、语法看不懂）就报失败，调用方按「不确定→询问」处理，而不是靠正则碰运气。
 *
 * 处理：引号 / 转义、; && || | & 换行分隔、$(...) 和反引号（递归解析内层）、( ) 子 shell、
 * heredoc 正文、重定向目标，以及 sudo / env / time / xargs / bash -c 这类「包装」命令（取出里面真正执行的命令）。
 */

export interface SimpleCommand {
  /** 去掉变量赋值和包装命令之后的 argv，argv[0] 是真正执行的程序 */
  argv: string[];
  /** 重定向写入的目标（> >> &>），/dev/null 不算 */
  writes: string[];
  /** 这条命令是被哪一层包装出来的（bash -c / xargs / sudo …），用于解释 */
  via?: string;
}
export interface ParsedShell {
  failed: boolean;
  reason?: string;
  commands: SimpleCommand[];
  /** for 循环变量 → 取值。只有取值全是不含 / 的字面量时才记（这时 $变量 只会是当前目录里的一个名字）；否则记 null */
  loopVars?: Record<string, string[] | null>;
}

const WRAPPERS_PASS = new Set(['sudo', 'doas', 'env', 'time', 'nohup', 'nice', 'ionice', 'command', 'builtin', 'exec', 'stdbuf', 'timeout', 'setsid', 'xargs']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
const MAX_DEPTH = 6;

interface Tok { text: string; op?: string }

/** 切成词和操作符；遇到 $(…) / 反引号时把内层原文收集到 inner */
function tokenize(src: string, inner: string[], writes: Map<number, string[]>): Tok[] | string {
  const toks: Tok[] = [];
  let cur = '';
  let has = false;
  let i = 0;
  const push = () => {
    if (has) toks.push({ text: cur });
    cur = '';
    has = false;
  };
  const pendingHeredocs: string[] = [];
  const readSub = (open: string, close: string, start: number): number | null => {
    // start 指向 open 之后；找到配对的 close
    let depth = 1;
    let j = start;
    let q = '';
    while (j < src.length) {
      const c = src[j];
      if (q) {
        if (c === '\\' && q === '"') j++;
        else if (c === q) q = '';
      } else if (c === "'" || c === '"') q = c;
      else if (c === '\\') j++;
      else if (open !== close && c === open) depth++;
      else if (c === close) {
        depth--;
        if (depth === 0) return j;
      }
      j++;
    }
    return null;
  };
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') {
      if (i + 1 >= src.length) return '末尾有悬空的转义';
      cur += src[i + 1];
      has = true;
      i += 2;
      continue;
    }
    if (c === "'") {
      const e = src.indexOf("'", i + 1);
      if (e < 0) return '单引号没有闭合';
      cur += src.slice(i + 1, e);
      has = true;
      i = e + 1;
      continue;
    }
    if (c === '"') {
      i++;
      let closed = false;
      while (i < src.length) {
        const d = src[i];
        if (d === '\\' && i + 1 < src.length) {
          cur += src[i + 1];
          i += 2;
          continue;
        }
        if (d === '"') {
          closed = true;
          i++;
          break;
        }
        if (d === '$' && src[i + 1] === '(') {
          const e = readSub('(', ')', i + 2);
          if (e === null) return '$( 没有闭合';
          inner.push(src.slice(i + 2, e));
          cur += '$SUB';
          i = e + 1;
          continue;
        }
        if (d === '`') {
          const e = readSub('`', '`', i + 1);
          if (e === null) return '反引号没有闭合';
          inner.push(src.slice(i + 1, e));
          cur += '$SUB';
          i = e + 1;
          continue;
        }
        cur += d;
        i++;
      }
      if (!closed) return '双引号没有闭合';
      has = true;
      continue;
    }
    if (c === '$' && src[i + 1] === '(') {
      const e = readSub('(', ')', i + 2);
      if (e === null) return '$( 没有闭合';
      inner.push(src.slice(i + 2, e));
      cur += '$SUB';
      has = true;
      i = e + 1;
      continue;
    }
    if (c === '`') {
      const e = readSub('`', '`', i + 1);
      if (e === null) return '反引号没有闭合';
      inner.push(src.slice(i + 1, e));
      cur += '$SUB';
      has = true;
      i = e + 1;
      continue;
    }
    if (c === '#' && !has) {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (c === '\n') {
      push();
      toks.push({ text: '\n', op: ';' });
      i++;
      // heredoc 正文：跳过
      while (pendingHeredocs.length) {
        const tag = pendingHeredocs.shift()!;
        const m = new RegExp(`(^|\\n)[ \\t]*${tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ \\t]*(\\n|$)`).exec(src.slice(i));
        if (!m) return 'heredoc 没有结束标记';
        i += m.index + m[0].length;
      }
      continue;
    }
    if (c === ' ' || c === '\t') {
      push();
      i++;
      continue;
    }
    if (c === '<' && src[i + 1] === '<' && src[i + 2] !== '<') {
      push();
      let j = i + 2;
      if (src[j] === '-') j++;
      while (src[j] === ' ' || src[j] === '\t') j++;
      const m = /^(['"]?)([A-Za-z_][\w]*)\1/.exec(src.slice(j));
      if (!m) return '看不懂的 heredoc';
      pendingHeredocs.push(m[2]);
      toks.push({ text: '<<', op: 'redir-in' });
      i = j + m[0].length;
      continue;
    }
    if ('&|;()<>'.includes(c)) {
      push();
      const two = src.slice(i, i + 2);
      const three = src.slice(i, i + 3);
      if (three === '&>>') { toks.push({ text: three, op: 'redir-out' }); i += 3; continue; }
      if (two === '&&' || two === '||') { toks.push({ text: two, op: ';' }); i += 2; continue; }
      if (two === '>>' || two === '&>' || two === '>|') { toks.push({ text: two, op: 'redir-out' }); i += 2; continue; }
      if (two === '|&') { toks.push({ text: two, op: ';' }); i += 2; continue; }
      if (two === '>&' || two === '<&') { toks.push({ text: two, op: 'redir-dup' }); i += 2; continue; }
      if (c === '>') {
        // 2> 之类：前一个词如果只是文件描述符数字，就并入重定向
        const prev = toks[toks.length - 1];
        if (prev && !prev.op && /^\d$/.test(prev.text) && src[i - 1] !== ' ') toks.pop();
        toks.push({ text: '>', op: 'redir-out' });
        i++;
        continue;
      }
      if (c === '<') {
        if (src[i + 1] === '(') return '进程替换 <( ) 无法解析';
        toks.push({ text: '<', op: 'redir-in' });
        i++;
        continue;
      }
      if (c === '(' || c === ')') { toks.push({ text: c, op: 'paren' }); i++; continue; }
      toks.push({ text: c, op: ';' }); // ; | &
      i++;
      continue;
    }
    cur += c;
    has = true;
    i++;
  }
  push();
  void writes;
  return toks;
}

function unwrap(argv: string[], via: { v?: string }): { argv: string[]; nested?: string } {
  let a = argv.slice();
  for (let guard = 0; guard < 8 && a.length; guard++) {
    // 变量赋值前缀
    while (a.length && /^[A-Za-z_]\w*=/.test(a[0])) a = a.slice(1);
    const head = (a[0] ?? '').replace(/^.*\//, '');
    if (SHELLS.has(head)) {
      const ci = a.findIndex((x, k) => k > 0 && /^-[a-z]*c[a-z]*$/.test(x));
      if (ci > 0 && a[ci + 1] !== undefined) {
        via.v = `${head} -c`;
        return { argv: a, nested: a[ci + 1] };
      }
      return { argv: a };
    }
    if (head === 'eval') {
      via.v = 'eval';
      return { argv: a, nested: a.slice(1).join(' ') };
    }
    if (WRAPPERS_PASS.has(head)) {
      via.v = head;
      let rest = a.slice(1);
      // 跳过包装命令自己的选项（-u user、-n 5、10s 这类）
      while (rest.length && (rest[0].startsWith('-') || (head === 'timeout' && /^\d/.test(rest[0])) || (head === 'env' && /^[A-Za-z_]\w*=/.test(rest[0])))) {
        // 带参数的选项：-u / -g / -n / -s / -t / -I 之类，后面跟一个值
        const takesValue = /^-(u|g|n|s|t|I|L|P|E|C|k|d)$/.test(rest[0]);
        rest = rest.slice(takesValue ? 2 : 1);
      }
      a = rest;
      continue;
    }
    return { argv: a };
  }
  return { argv: a };
}

/** 开头的这些词是 shell 语法，后面才是真正执行的命令 */
const LEADING_KEYWORDS = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', '{']);
/** 单独出现时只是结构，不执行任何程序 */
const STRUCTURE_ONLY = new Set(['done', 'fi', 'esac', '}']);
/** 去掉 shell 关键字，只留下真正执行的命令；循环头（for x in …、select、case … in）不执行程序，返回空 */
export function stripKeywords(words: string[]): string[] {
  let w = words;
  while (w.length && LEADING_KEYWORDS.has(w[0])) w = w.slice(1);
  if (w[0] === 'for' || w[0] === 'select' || w[0] === 'case') return [];
  if (w.length && w.every((x) => STRUCTURE_ONLY.has(x))) return [];
  return w;
}

export function parseShell(src: string, depth = 0): ParsedShell {
  if (depth > MAX_DEPTH) return { failed: true, reason: '命令嵌套太深', commands: [] };
  const inner: string[] = [];
  const toks = tokenize(src, inner, new Map());
  if (typeof toks === 'string') return { failed: true, reason: toks, commands: [] };

  const commands: SimpleCommand[] = [];
  const loopVars: Record<string, string[] | null> = {};
  let words: string[] = [];
  let writes: string[] = [];
  let parenDepth = 0;
  let failed: string | undefined;
  const flush = () => {
    if (!words.length && !writes.length) return;
    let k = words;
    while (k.length && LEADING_KEYWORDS.has(k[0])) k = k.slice(1);
    if (k[0] === 'for' && /^[A-Za-z_]\w*$/.test(k[1] ?? '') && k[2] === 'in') {
      const vals = k.slice(3);
      loopVars[k[1]] = vals.length && vals.every((v) => v && !/[$`/\\]/.test(v) && v !== '.' && v !== '..') ? vals : null;
    }
    // shell 关键字不是程序：for x in a; do rm -rf y; done 解析出来是 [do, rm, -rf, y]，
    // 不剥掉的话真正执行的 rm 就藏在 do 后面，删除、推送、提权都认不出来（云电脑里循环里的删除会不备份直接执行）
    words = stripKeywords(words);
    if (!words.length && !writes.length) return;
    if (words.length) {
      const via: { v?: string } = {};
      const u = unwrap(words, via);
      if (u.nested !== undefined) {
        const sub = parseShell(u.nested, depth + 1);
        if (sub.failed) failed = failed ?? `${via.v} 里的命令：${sub.reason}`;
        for (const c of sub.commands) commands.push({ ...c, via: via.v });
        // 包装本身（bash / eval）也记一条，便于判断
        commands.push({ argv: u.argv.slice(0, 1), writes, via: via.v });
      } else if (u.argv.length) {
        commands.push({ argv: u.argv, writes, via: via.v });
      } else if (words.length) {
        // 全是变量赋值 / 空包装：没有真正执行的程序
        commands.push({ argv: ['true'], writes });
      }
    } else if (writes.length) {
      commands.push({ argv: ['true'], writes });
    }
    words = [];
    writes = [];
  };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.op === ';') { flush(); continue; }
    if (t.op === 'paren') {
      parenDepth += t.text === '(' ? 1 : -1;
      if (parenDepth < 0) { failed = failed ?? '括号不匹配'; parenDepth = 0; }
      flush();
      continue;
    }
    if (t.op === 'redir-out') {
      const target = toks[i + 1];
      if (!target || target.op) { failed = failed ?? '重定向缺少目标'; continue; }
      if (target.text !== '/dev/null') writes.push(target.text);
      i++;
      continue;
    }
    if (t.op === 'redir-in') { if (toks[i + 1] && !toks[i + 1].op) i++; continue; }
    if (t.op === 'redir-dup') { if (toks[i + 1] && !toks[i + 1].op) i++; continue; }
    words.push(t.text);
  }
  flush();
  if (parenDepth !== 0) failed = failed ?? '括号不匹配';
  for (const s of inner) {
    const sub = parseShell(s, depth + 1);
    if (sub.failed) failed = failed ?? `命令替换里的命令：${sub.reason}`;
    commands.push(...sub.commands.map((c) => ({ ...c, via: c.via ?? '命令替换' })));
  }
  if (failed) return { failed: true, reason: failed, commands, loopVars };
  return { failed: false, commands, loopVars };
}

/** 一条命令的人话写法（用于规则匹配和展示） */
export const render = (c: SimpleCommand) => c.argv.join(' ');
