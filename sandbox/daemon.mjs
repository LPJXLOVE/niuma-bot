// OpenBot sandbox daemon：在执行环境（Docker 容器或本机目录）里提供命令、文件、浏览器能力。
// 只依赖 Node 内置模块；浏览器功能需要 playwright（容器镜像里已安装）。
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';

const PORT = Number(process.env.PORT || 7070);
const HOST = process.env.HOST || '0.0.0.0';
const TOKEN = process.env.SANDBOX_TOKEN || '';
const ROOT = path.resolve(process.env.WORKSPACE || '/workspace');
const STRICT_ROOT = process.env.STRICT_ROOT === '1';
const MAX_OUTPUT = 60_000;

await mkdir(ROOT, { recursive: true });

function resolvePath(p = '.') {
  const abs = path.resolve(ROOT, p);
  if (STRICT_ROOT && abs !== ROOT && !abs.startsWith(ROOT + path.sep)) throw new Error(`路径必须在工作区 ${ROOT} 内`);
  return abs;
}

const clip = (s) => (s.length > MAX_OUTPUT ? s.slice(0, MAX_OUTPUT / 2) + `\n…[已截断 ${s.length - MAX_OUTPUT} 字符]…\n` + s.slice(-MAX_OUTPUT / 2) : s);

/** 按运行（tag）记录正在跑的命令：用户点“停止”时把这次运行启动的命令连同后台子进程一起结束 */
const running = new Map();
/** tag → 进程组 ID：命令返回后还留在后台的进程（比如 http.server &）也要能结束 */
const groups = new Map();
const groupAlive = (pgid) => { try { process.kill(-pgid, 0); return true; } catch { return false; } };
const killGroup = (child) => {
  try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
};

function exec({ command, cwd, timeoutMs = 120_000, env = {}, tag }) {
  return new Promise((resolve) => {
    // detached：自成一个进程组，结束时能连带它启动的后台进程
    const child = spawn('bash', ['-lc', command], { cwd: resolvePath(cwd), env: { ...process.env, SANDBOX_TOKEN: '', ...env }, detached: true });
    if (tag) {
      if (!running.has(tag)) running.set(tag, new Set());
      running.get(tag).add(child);
      if (!groups.has(tag)) groups.set(tag, new Set());
      groups.get(tag).add(child.pid);
    }
    let stdout = '', stderr = '', timedOut = false, killed = false, done = false, exitCode = null, grace = null;
    child.killedByStop = () => (killed = true);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => { timedOut = true; killGroup(child); }, timeoutMs);
    // bash 退出后最多再等一会儿把输出收完就返回：
    // 后台启动的进程（比如 `cd dir && python3 -m http.server &` 里的子 shell）可能一直拿着输出管道，
    // 不能等它们结束，否则要一直等到超时
    child.on('exit', (code) => {
      exitCode = code;
      grace = setTimeout(() => finish(), 300);
    });
    child.on('close', (code) => finish(code));
    const finish = (code = exitCode) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(grace);
      child.stdout.destroy();
      child.stderr.destroy();
      running.get(tag)?.delete(child);
      if (tag && !running.get(tag)?.size) running.delete(tag);
      // 进程组里没有后台进程了就不再记（避免进程组 ID 被复用后误杀别的命令）
      if (tag && !groupAlive(child.pid)) {
        groups.get(tag)?.delete(child.pid);
        if (!groups.get(tag)?.size) groups.delete(tag);
      }
      resolve({ exitCode: code, timedOut, ...(killed ? { stopped: true } : {}), stdout: clip(stdout), stderr: clip(stderr) });
    };
  });
}

/** POST /exec/kill {tag}：结束这次运行启动的所有命令（包括后台进程） */
async function execKill({ tag }) {
  if (!tag) throw new Error('缺少 tag');
  // 还在跑的命令：标记一下，结果里会写明是被停止的
  for (const child of running.get(tag) ?? []) child.killedByStop?.();
  // 每条命令自成一个进程组；已经返回、但留在后台的进程也在各自的组里
  let killed = 0;
  for (const pgid of groups.get(tag) ?? []) {
    try { process.kill(-pgid, 'SIGKILL'); killed++; } catch {}
  }
  groups.delete(tag);
  return { killed };
}

// ---------------- 浏览器（持久化登录状态） ----------------
let ctx = null;
let page = null;
let launching = null;
/**
 * 每个 Bot 一个自己的标签页：几个 Bot 同时上网不会互相抢页面。
 * 登录状态（cookie）在同一个浏览器里，所有 Bot 共享。没有 owner 的调用（用户唤醒、录制）用默认页面。
 */
const owned = new Map();
const ownerOf = new WeakMap();
const isStart = (pg) => /^(about:blank|file:\/\/\/opt\/openbot\/start\.html)/.test(pg.url());

async function pageFor(owner) {
  const base = await getPage();
  if (!owner) return base;
  const cur = owned.get(owner);
  if (cur && !cur.isClosed()) return cur;
  // 有空白、没人用的标签页就直接用，免得多开
  const free = ctx.pages().find((pg) => !pg.isClosed() && !ownerOf.has(pg) && isStart(pg));
  const pg = free ?? (await ctx.newPage());
  wirePage(pg);
  claim(pg, owner);
  if (pg.url() === 'about:blank') await pg.goto(START_URL).catch(() => {});
  return pg;
}
function claim(pg, owner) {
  if (!owner) {
    page = pg;
    return;
  }
  owned.set(owner, pg);
  ownerOf.set(pg, owner);
  pg.on('close', () => {
    if (owned.get(owner) !== pg) return;
    // 关掉的是当前页：换到这个 Bot 自己的另一个标签页
    const rest = ctx?.pages().filter((x) => !x.isClosed() && ownerOf.get(x) === owner) ?? [];
    if (rest.length) owned.set(owner, rest.at(-1));
    else owned.delete(owner);
  });
}
const tabsOf = (owner) => (ctx?.pages() ?? []).filter((pg) => !pg.isClosed() && (!owner || ownerOf.get(pg) === owner));
const START_URL = 'file:///opt/openbot/start.html';
const HEADED = process.env.HEADED === '1' && !!process.env.DISPLAY;

async function getPage() {
  if (page && !page.isClosed()) return page;
  // 并发调用只启动一次浏览器
  if (launching) return launching;
  launching = openPage().finally(() => (launching = null));
  return launching;
}

async function openPage() {
  if (page && !page.isClosed()) return page;
  if (!ctx) {
    const { chromium } = await import('playwright').catch(() => {
      throw new Error('执行环境中没有安装 playwright，无法使用浏览器（请使用 docker 执行环境，或在本机 npm i -g playwright && npx playwright install chromium）');
    });
    // 容器重建后主机名变了，旧容器留下的 Singleton 锁会让 Chromium 拒绝启动：先清掉
    const profile = path.join(ROOT, '.browser-profile');
    await Promise.all(['SingletonLock', 'SingletonSocket', 'SingletonCookie'].map((f) => rm(path.join(profile, f), { force: true })));
    // HEADED=1 时浏览器显示在虚拟屏幕上，用户可以通过远程画面看到并接管
    const headed = HEADED;
    ctx = await chromium.launchPersistentContext(profile, {
      headless: !headed,
      viewport: headed ? null : { width: 1280, height: 860 },
      args: [
        '--hide-crash-restore-bubble',
        '--lang=zh-CN',
        '--disable-features=Translate,TranslateUI',
        '--no-first-run',
        '--no-default-browser-check',
        ...(headed ? ['--start-maximized', '--window-position=0,0', '--window-size=1280,860'] : []),
      ],
      locale: 'zh-CN',
      acceptDownloads: true,
    });
    ctx.on('close', () => { ctx = null; page = null; owned.clear(); });
    ctx.on('page', (pg) => wirePage(pg));
    await setupRecorder(ctx);
  }
  // 用户在接管时关掉了最后一个标签页：换一个还开着的，或者新开
  page = ctx.pages().find((p) => !p.isClosed() && !ownerOf.has(p)) ?? ctx.pages().find((p) => !p.isClosed()) ?? (await ctx.newPage());
  page.on('close', () => {
    const rest = ctx?.pages().filter((p) => !p.isClosed()) ?? [];
    page = rest[0] ?? null;
  });
  if (page.url() === 'about:blank') await page.goto(START_URL).catch(() => {});
  return page;
}

// 有画面模式：开机就打开浏览器，并在被关掉后自动重开，避免远程画面一片黑
if (HEADED) {
  setTimeout(() => getPage().catch((e) => console.error('[sandbox] browser start failed', e.message)), 1500);
  setInterval(() => getPage().catch(() => {}), 10_000);
}


// ---------------- 录制（教 Bot 做事） ----------------
const RECORD_LIMIT_MS = 10 * 60 * 1000;
const recording = { on: false, startedAt: 0, events: [] };

function recordEvent(ev) {
  if (!recording.on) return;
  if (Date.now() - recording.startedAt > RECORD_LIMIT_MS) {
    recording.on = false;
    return;
  }
  recording.events.push({ ...ev, at: Date.now() - recording.startedAt });
}

/** 注入到页面里：监听点击、输入、选择、回车；密码等敏感输入不记录内容 */
function recorderScript() {
  if (window.__obRecInstalled) return;
  window.__obRecInstalled = true;
  const isField = (el) => el.matches('input:not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button]):not([type=file]),textarea,select');
  const describe = (el) => {
    const tag = el.tagName.toLowerCase();
    const labelText = () => { const l = el.labels && el.labels[0]; if (!l) return ''; const c = l.cloneNode(true); c.querySelectorAll('input,select,textarea,option').forEach((x) => x.remove()); return c.textContent; };
    const fieldLabel = labelText().trim() || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || el.id || '';
    const label = isField(el) ? fieldLabel : el.getAttribute('aria-label') || el.innerText || el.value || el.getAttribute('title') || el.getAttribute('alt') || '';
    return { tag, type: el.getAttribute('type') || '', label: String(label).trim().replace(/\s+/g, ' ').slice(0, 60) };
  };
  const sensitive = (el) =>
    el.type === 'password' || /pass|pwd|card|cvv|cvc|otp|token|secret|验证码|密码|卡号/i.test(`${el.name || ''} ${el.id || ''} ${el.autocomplete || ''} ${el.getAttribute('aria-label') || ''} ${el.placeholder || ''}`);
  const send = (ev) => window.__obRecord && window.__obRecord(ev);
  document.addEventListener(
    'click',
    (e) => {
      if (!(e.target instanceof Element)) return;
      const el = e.target.closest('a,button,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],input,summary,label,[onclick]') || e.target;
      if (isField(el)) return;
      const d = describe(el);
      if (el.type === 'checkbox' || el.type === 'radio') d.checked = el.checked;
      send({ kind: 'click', ...d });
    },
    true,
  );
  document.addEventListener(
    'change',
    (e) => {
      const el = e.target;
      if (!(el instanceof Element)) return;
      const d = describe(el);
      if (el.tagName === 'SELECT') return send({ kind: 'select', ...d, value: [...el.selectedOptions].map((o) => o.label).join('、') });
      if (el.type === 'file') return send({ kind: 'upload', ...d, value: [...el.files].map((f) => f.name).join('、') });
      if (!isField(el)) return;
      const s = sensitive(el);
      send({ kind: 'type', ...d, sensitive: s, value: s ? null : String(el.value).slice(0, 200) });
    },
    true,
  );
  // 逐字输入也记（合并时只保留最后的内容）；有些网站不触发 change
  document.addEventListener(
    'input',
    (e) => {
      const el = e.target;
      if (!(el instanceof Element) || !isField(el) || el.tagName === 'SELECT') return;
      const s = sensitive(el);
      send({ kind: 'type', ...describe(el), sensitive: s, value: s ? null : String(el.value).slice(0, 200) });
    },
    true,
  );
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Enter' && e.target instanceof Element && e.target.matches('input')) {
        // 回车提交前，先把输入框的最终内容记下来
        e.target.dispatchEvent(new Event('change', { bubbles: true }));
        send({ kind: 'press', key: 'Enter', ...describe(e.target) });
      }
    },
    true,
  );
}

async function setupRecorder(context) {
  await context.exposeBinding('__obRecord', ({ frame }, ev) => recordEvent({ ...ev, url: frame?.url?.() ?? '' }));
  await context.addInitScript(recorderScript);
}

/** 合并：同一个输入框连续多次输入只保留最后一次；重复的跳转去掉 */
function tidy(events) {
  const out = [];
  for (const ev of events) {
    const last = out.at(-1);
    if (ev.kind === 'type' && last?.kind === 'type' && last.label === ev.label && last.url === ev.url) {
      out[out.length - 1] = ev;
      continue;
    }
    if (ev.kind === 'type' && out.slice(-3).some((o) => o.kind === 'type' && o.label === ev.label && o.value === ev.value)) continue;
    if (ev.kind === 'navigate' && (last?.kind === 'navigate' && last.url === ev.url)) continue;
    if (ev.kind === 'navigate' && /^(about:blank|file:\/\/\/opt\/openbot\/start\.html)/.test(ev.url)) continue;
    out.push(ev);
  }
  return out;
}

async function record(body) {
  if (body.action === 'record_start') {
    const p = await getPage();
    recording.on = true;
    recording.startedAt = Date.now();
    recording.events = [];
    // 已经打开的页面也装上监听
    for (const pg of ctx?.pages() ?? []) for (const f of pg.frames()) await f.evaluate(recorderScript).catch(() => {});
    recordEvent({ kind: 'navigate', url: p.url() });
    return { recording: true, limitMs: RECORD_LIMIT_MS };
  }
  if (body.action === 'record_stop') {
    const was = recording.on;
    recording.on = false;
    return { recording: false, wasRecording: was, durationMs: Date.now() - recording.startedAt, events: tidy(recording.events) };
  }
  return { recording: recording.on, count: recording.events.length, elapsedMs: recording.on ? Date.now() - recording.startedAt : 0, limitMs: RECORD_LIMIT_MS };
}

// ---------------- 页面快照 ----------------
let lastDialog = null;
/** 每个标签页：自动接受 alert / confirm，记录内容告诉模型 */
function wirePage(pg) {
  if (pg.__obWired) return;
  pg.__obWired = true;
  pg.on('framenavigated', (f) => {
    if (f === pg.mainFrame()) recordEvent({ kind: 'navigate', url: f.url() });
  });
  pg.on('dialog', async (d) => {
    lastDialog = `${d.type()}：${d.message()}`.slice(0, 300);
    await d.accept().catch(() => {});
  });
}

/** 在一个 frame 里给可交互元素编号，收集文字（在页面里执行） */
function collect({ prefix, max }) {
  const sel = 'a,button,input,textarea,select,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=radio],[role=switch],[role=combobox],[contenteditable=true],[onclick]';
  const out = [];
  let n = 0;
  document.querySelectorAll('[data-ob-ref]').forEach((el) => el.removeAttribute('data-ob-ref'));
  for (const el of document.querySelectorAll(sel)) {
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    if (r.width === 0 || r.height === 0 || style.visibility === 'hidden' || style.display === 'none') continue;
    const ref = prefix + String(++n);
    el.setAttribute('data-ob-ref', ref);
    // 密码框永远不读取内容
    const value = el.type === 'password' ? (el.value ? '••••••' : '') : el.value;
    const label = (el.getAttribute('aria-label') || el.innerText || value || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '')
      .trim()
      .replace(/\s+/g, ' ')
      .slice(0, 80);
    const tag = el.tagName.toLowerCase();
    const type = el.getAttribute('type');
    let extra = '';
    if (tag === 'a' && el.href) extra = ` -> ${el.href.slice(0, 120)}`;
    if (tag === 'select') extra = ` 选项: ${[...el.options].slice(0, 15).map((o) => (o.selected ? `*${o.label}` : o.label)).join(' | ')}`;
    if (type === 'checkbox' || type === 'radio') extra = el.checked ? ' [已选中]' : ' [未选中]';
    if (type === 'file') extra = ' [文件上传]';
    if (el.disabled) extra += ' [不可用]';
    out.push(`[${ref}] ${tag}${type ? `[${type}]` : ''} ${JSON.stringify(label)}${extra}`);
    if (n >= max) break;
  }
  return { elements: out, text: document.body?.innerText?.replace(/\n{3,}/g, '\n\n').slice(0, 12000) ?? '' };
}

/** 把编号画到页面上（视觉快照用），只画在当前可见区域 */
function drawLabels() {
  const box = document.createElement('div');
  box.id = '__ob_overlay';
  box.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647';
  for (const el of document.querySelectorAll('[data-ob-ref]')) {
    const r = el.getBoundingClientRect();
    if (r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) continue;
    const outline = document.createElement('div');
    outline.style.cssText = `position:fixed;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;outline:2px solid rgba(255,190,0,.9);border-radius:3px`;
    const tag = document.createElement('div');
    tag.textContent = el.getAttribute('data-ob-ref');
    tag.style.cssText = `position:fixed;left:${Math.max(0, r.left - 2)}px;top:${Math.max(0, r.top - 14)}px;background:#ffbe00;color:#000;font:bold 11px/14px sans-serif;padding:0 3px;border-radius:3px`;
    box.append(outline, tag);
  }
  document.documentElement.appendChild(box);
}

async function shoot(p, file, fullPage = false) {
  // 有画面模式下，浏览器刚启动时窗口可能还没显示，截图会失败：稍等重试
  for (let i = 0; ; i++) {
    try {
      await p.bringToFront().catch(() => {});
      return await p.screenshot({ path: file, fullPage, timeout: 15_000 });
    } catch (e) {
      if (i >= 3) throw e;
      await new Promise((r) => setTimeout(r, 800 * (i + 1)));
    }
  }
}

async function snapshot(p, opts = {}) {
  const frames = p.frames();
  const lists = [];
  let text = '';
  for (let i = 0; i < frames.length; i++) {
    try {
      const d = await frames[i].evaluate(collect, { prefix: i === 0 ? '' : `${i}.`, max: i === 0 ? 300 : 80 });
      if (d.elements.length) lists.push(i === 0 ? d.elements.join('\n') : `—— iframe ${i}（${frames[i].url().slice(0, 80)}）——\n${d.elements.join('\n')}`);
      if (i === 0) text = d.text;
      else if (d.text.trim()) text += `\n\n[iframe ${i}]\n${d.text.slice(0, 3000)}`;
    } catch {
      /* 跨域或已销毁的 frame 跳过 */
    }
  }
  const pages = ctx ? tabsOf(ownerOf.get(p)) : [p];
  const out = {
    url: p.url(),
    title: await p.title(),
    ...(pages.length > 1 ? { tabs: await Promise.all(pages.map(async (pg, i) => `${pg === p ? '▶' : ' '} [${i}] ${(await pg.title().catch(() => '')).slice(0, 40)} ${pg.url().slice(0, 80)}`)) } : {}),
    ...(lastDialog ? { dialog: `页面弹窗已自动确认 —— ${lastDialog}` } : {}),
    interactiveElements: lists.join('\n'),
    text: text.slice(0, 15000),
  };
  lastDialog = null;
  if (opts.visual) {
    await p.evaluate(drawLabels).catch(() => {});
    const dir = path.join(ROOT, 'screenshots');
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `snap-${Date.now()}.png`);
    try {
      out.base64 = (await shoot(p, file)).toString('base64');
      out.path = file;
    } finally {
      await p.evaluate(() => document.getElementById('__ob_overlay')?.remove()).catch(() => {});
    }
  }
  return out;
}

/** ref → 元素（支持 iframe 里的 “2.5” 形式） */
function locate(p, ref) {
  const m = String(ref ?? '').match(/^(?:(\d+)\.)?(\d+)$/);
  if (!m) throw new Error(`元素编号格式不对：${ref}`);
  const frame = m[1] ? p.frames()[Number(m[1])] : p.mainFrame();
  if (!frame) throw new Error('页面结构已经变化，请重新获取快照');
  return frame.locator(`[data-ob-ref="${ref}"]`).first();
}

/** 点击等操作后：如果打开了新标签页，切过去 */
async function settle(p, before, owner) {
  await p.waitForLoadState('domcontentloaded').catch(() => {});
  await p.waitForTimeout(700);
  // 这个页面弹出的新标签页（多个 Bot 同时操作时，不能简单取最后一个）
  const opened = (ctx?.pages() ?? []).filter((pg) => !before.has(pg) && !pg.isClosed() && !ownerOf.has(pg) && true);
  let mine = null;
  for (const pg of opened) if ((await pg.opener().catch(() => null)) === p) mine = pg;
  if (mine) {
    wirePage(mine);
    claim(mine, owner);
    await mine.waitForLoadState('domcontentloaded').catch(() => {});
    return mine;
  }
  return p;
}

async function tableMarkdown(p, handle) {
  return p.evaluate((root) => {
    const el = root || document;
    const tables = el.tagName === 'TABLE' ? [el] : [...el.querySelectorAll('table')];
    const md = (t) => {
      const rows = [...t.rows].map((r) => [...r.cells].map((c) => c.innerText.trim().replace(/\s+/g, ' ').replace(/\|/g, '\\|')));
      if (!rows.length) return '';
      const w = Math.max(...rows.map((r) => r.length));
      const pad = (r) => [...r, ...Array(w - r.length).fill('')];
      return [`| ${pad(rows[0]).join(' | ')} |`, `| ${Array(w).fill('---').join(' | ')} |`, ...rows.slice(1).map((r) => `| ${pad(r).join(' | ')} |`)].join('\n');
    };
    return tables.slice(0, 10).map(md).filter(Boolean);
  }, handle);
}

async function browser(body) {
  if (String(body.action).startsWith('record_')) return record(body);
  const owner = body.owner ? String(body.owner) : '';
  const mine = owned.get(owner);
  let p = body.action === 'wake' && !(mine && !mine.isClosed()) ? await getPage() : await pageFor(owner);
  wirePage(p);
  // 实时画面里显示正在操作的 Bot 的页面
  if (HEADED && owner) await p.bringToFront().catch(() => {});
  const count = () => new Set(ctx?.pages() ?? []);
  switch (body.action) {
    case 'navigate':
      await p.goto(body.url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await p.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {});
      return snapshot(p, body);
    case 'snapshot':
      return snapshot(p, body);
    case 'wake':
      // 只是把画面切到这个 Bot 的页面，它还没有自己的页面时不新开
      await p.bringToFront().catch(() => {});
      return { url: p.url(), title: await p.title() };
    case 'click': {
      const before = count();
      await locate(p, body.ref).click({ timeout: 10_000, clickCount: body.double ? 2 : 1, button: body.button ?? 'left' });
      return snapshot(await settle(p, before, owner));
    }
    case 'click_xy': {
      const before = count();
      await p.mouse.click(Number(body.x), Number(body.y), { clickCount: body.double ? 2 : 1, button: body.button ?? 'left' });
      return snapshot(await settle(p, before, owner));
    }
    case 'hover':
      await locate(p, body.ref).hover({ timeout: 10_000 });
      await p.waitForTimeout(500);
      return snapshot(p);
    case 'type':
      await locate(p, body.ref).fill(body.text ?? '', { timeout: 10_000 });
      if (body.submit) {
        const before = count();
        await locate(p, body.ref).press('Enter');
        return snapshot(await settle(p, before, owner));
      }
      await p.waitForTimeout(500);
      return snapshot(p);
    case 'select': {
      const loc = locate(p, body.ref);
      const values = [].concat(body.values ?? body.value ?? []);
      // 先按显示文字匹配，不行再按 value
      await loc.selectOption(values.map((label) => ({ label })), { timeout: 10_000 }).catch(() => loc.selectOption(values, { timeout: 10_000 }));
      await p.waitForTimeout(400);
      return snapshot(p);
    }
    case 'drag':
      await locate(p, body.from).dragTo(locate(p, body.to), { timeout: 15_000 });
      await p.waitForTimeout(500);
      return snapshot(p);
    case 'upload':
      await locate(p, body.ref).setInputFiles([].concat(body.paths).map((x) => resolvePath(x)), { timeout: 15_000 });
      await p.waitForTimeout(500);
      return snapshot(p);
    case 'download': {
      const dir = path.join(ROOT, 'downloads');
      await mkdir(dir, { recursive: true });
      const [dl] = await Promise.all([
        p.waitForEvent('download', { timeout: 30_000 }),
        body.ref ? locate(p, body.ref).click({ timeout: 10_000 }) : p.goto(body.url).catch(() => {}),
      ]);
      const name = (dl.suggestedFilename() || `download-${Date.now()}`).replace(/[\\/\0]/g, '_');
      const file = path.join(dir, name);
      await dl.saveAs(file);
      const st = await stat(file);
      return { path: file, filename: name, size: st.size, url: dl.url().slice(0, 200) };
    }
    case 'wait': {
      const ms = Math.min(Number(body.ms) || 15_000, 60_000);
      if (body.text) await p.getByText(body.text).first().waitFor({ timeout: ms });
      else await p.waitForTimeout(Math.min(ms, 30_000));
      return snapshot(p);
    }
    case 'tabs': {
      const pages = tabsOf(owner);
      if (body.op === 'new') {
        const pg = await ctx.newPage();
        wirePage(pg);
        claim(pg, owner);
        if (body.url) await pg.goto(body.url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      } else if (body.op === 'switch' || body.op === 'close') {
        const target = pages[Number(body.index)];
        if (!target) throw new Error(`没有第 ${body.index} 个标签页`);
        if (body.op === 'close') await target.close();
        else {
          claim(target, owner);
          await target.bringToFront().catch(() => {});
        }
      }
      return snapshot(await pageFor(owner));
    }
    case 'extract': {
      if (body.ref) {
        const loc = locate(p, body.ref);
        const tables = await tableMarkdown(p, await loc.elementHandle());
        return { text: (await loc.innerText({ timeout: 10_000 })).slice(0, 20000), tables };
      }
      return { url: p.url(), tables: await tableMarkdown(p, null) };
    }
    case 'scroll':
      await p.mouse.wheel(0, body.direction === 'up' ? -700 : 700);
      await p.waitForTimeout(400);
      return snapshot(p);
    case 'press':
      await p.keyboard.press(body.key);
      await p.waitForTimeout(500);
      return snapshot(p);
    case 'back':
      await p.goBack();
      return snapshot(p);
    case 'screenshot': {
      const dir = path.join(ROOT, 'screenshots');
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, `shot-${Date.now()}.png`);
      const buf = await shoot(p, file, !!body.fullPage);
      return { path: file, url: p.url(), base64: buf.toString('base64') };
    }
    default:
      throw new Error(`未知的浏览器操作: ${body.action}`);
  }
}

// ---------------- 文件 ----------------
async function fsRead({ path: p, offset = 0, limit = 2000 }) {
  const text = await readFile(resolvePath(p), 'utf8');
  const lines = text.split('\n');
  return { path: resolvePath(p), totalLines: lines.length, content: clip(lines.slice(offset, offset + limit).join('\n')) };
}
async function fsWrite({ path: p, content, encoding }) {
  const abs = resolvePath(p);
  await mkdir(path.dirname(abs), { recursive: true });
  const data = encoding === 'base64' ? Buffer.from(content ?? '', 'base64') : (content ?? '');
  await writeFile(abs, data);
  return { path: abs, bytes: Buffer.byteLength(data) };
}

const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/mp4',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg', flac: 'audio/flac',
  pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', json: 'application/json', csv: 'text/csv; charset=utf-8', html: 'text/plain; charset=utf-8',
};

/** GET /fs/raw?path=…：按原始字节返回文件，支持 Range（视频拖动进度） */
async function fsRaw(req, res) {
  const url = new URL(req.url, 'http://x');
  const abs = resolvePath(url.searchParams.get('path') || '');
  const st = await stat(abs);
  if (!st.isFile()) throw new Error('不是文件');
  const type = MIME[path.extname(abs).slice(1).toLowerCase()] || 'application/octet-stream';
  const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  if (range) {
    const start = range[1] ? Number(range[1]) : 0;
    const end = range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
    res.writeHead(206, { 'content-type': type, 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${st.size}`, 'accept-ranges': 'bytes' });
    createReadStream(abs, { start, end }).pipe(res);
  } else {
    res.writeHead(200, { 'content-type': type, 'content-length': st.size, 'accept-ranges': 'bytes' });
    createReadStream(abs).pipe(res);
  }
}
async function fsList({ path: p = '.' }) {
  const abs = resolvePath(p);
  const entries = await readdir(abs, { withFileTypes: true });
  const items = await Promise.all(
    entries.filter((e) => e.name !== '.browser-profile').slice(0, 500).map(async (e) => {
      const s = await stat(path.join(abs, e.name)).catch(() => null);
      return { name: e.name, type: e.isDirectory() ? 'dir' : 'file', size: s?.size ?? 0, modified: s?.mtime.toISOString() };
    }),
  );
  return { path: abs, items };
}

/** POST /cookies {cookies}：把从本机浏览器导入的登录状态写进云电脑的浏览器 */
async function addCookies({ cookies }) {
  if (!Array.isArray(cookies)) throw new Error('缺少 cookies');
  await getPage();
  let added = 0, failed = 0;
  // 一条格式不对不影响其他的
  for (const c of cookies) {
    try { await ctx.addCookies([c]); added++; } catch { failed++; }
  }
  return { added, failed };
}

const routes = {
  '/health': async () => ({ ok: true, root: ROOT }),
  '/cookies': addCookies,
  '/exec': exec,
  '/exec/kill': execKill,
  '/fs/read': fsRead,
  '/fs/write': fsWrite,
  '/fs/list': fsList,
  '/browser': browser,
};

http
  .createServer(async (req, res) => {
    const send = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (TOKEN && req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: 'unauthorized' });
    if (req.url.startsWith('/fs/raw')) {
      return fsRaw(req, res).catch((e) => send(e?.code === 'ENOENT' ? 404 : 500, { error: e?.message ?? String(e) }));
    }
    const handler = routes[req.url];
    if (!handler) return send(404, { error: 'not found' });
    let raw = '';
    for await (const chunk of req) raw += chunk;
    try {
      send(200, await handler(raw ? JSON.parse(raw) : {}));
    } catch (e) {
      send(500, { error: e?.message ?? String(e) });
    }
  })
  .listen(PORT, HOST, () => console.log(`[sandbox] listening on ${HOST}:${PORT}, workspace=${ROOT}`));
