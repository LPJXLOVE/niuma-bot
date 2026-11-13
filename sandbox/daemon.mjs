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

function exec({ command, cwd, timeoutMs = 120_000, env = {} }) {
  return new Promise((resolve) => {
    const child = spawn('bash', ['-lc', command], { cwd: resolvePath(cwd), env: { ...process.env, SANDBOX_TOKEN: '', ...env } });
    let stdout = '', stderr = '', timedOut = false;
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, timedOut, stdout: clip(stdout), stderr: clip(stderr) });
    });
  });
}

// ---------------- 浏览器（持久化登录状态） ----------------
let ctx = null;
let page = null;
let launching = null;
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
    });
    ctx.on('close', () => { ctx = null; page = null; });
  }
  // 用户在接管时关掉了最后一个标签页：换一个还开着的，或者新开
  page = ctx.pages().find((p) => !p.isClosed()) ?? (await ctx.newPage());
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

async function snapshot(p) {
  const data = await p.evaluate(() => {
    const sel = 'a,button,input,textarea,select,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[contenteditable=true]';
    const out = [];
    let n = 0;
    document.querySelectorAll('[data-ob-ref]').forEach((el) => el.removeAttribute('data-ob-ref'));
    for (const el of document.querySelectorAll(sel)) {
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      if (r.width === 0 || r.height === 0 || style.visibility === 'hidden' || style.display === 'none') continue;
      const ref = String(++n);
      el.setAttribute('data-ob-ref', ref);
      // 密码框永远不读取内容
      const value = el.type === 'password' ? (el.value ? '••••••' : '') : el.value;
      const label = (el.getAttribute('aria-label') || el.innerText || value || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '').trim().replace(/\s+/g, ' ').slice(0, 80);
      const tag = el.tagName.toLowerCase();
      const type = el.getAttribute('type');
      out.push(`[${ref}] ${tag}${type ? `[${type}]` : ''} ${JSON.stringify(label)}${tag === 'a' && el.href ? ` -> ${el.href.slice(0, 120)}` : ''}`);
      if (n >= 300) break;
    }
    return { elements: out, text: document.body?.innerText?.replace(/\n{3,}/g, '\n\n').slice(0, 12000) ?? '' };
  });
  return { url: p.url(), title: await p.title(), interactiveElements: data.elements.join('\n'), text: data.text };
}

async function browser(body) {
  const p = await getPage();
  const loc = (ref) => p.locator(`[data-ob-ref="${ref}"]`).first();
  switch (body.action) {
    case 'navigate':
      await p.goto(body.url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await p.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {});
      return snapshot(p);
    case 'snapshot':
      return snapshot(p);
    case 'wake':
      await p.bringToFront().catch(() => {});
      return { url: p.url(), title: await p.title() };
    case 'click':
      await loc(body.ref).click({ timeout: 10_000 });
      await p.waitForLoadState('domcontentloaded').catch(() => {});
      await p.waitForTimeout(800);
      return snapshot(p);
    case 'type':
      await loc(body.ref).fill(body.text ?? '', { timeout: 10_000 });
      if (body.submit) await loc(body.ref).press('Enter');
      await p.waitForTimeout(800);
      return snapshot(p);
    case 'press':
      await p.keyboard.press(body.key);
      await p.waitForTimeout(500);
      return snapshot(p);
    case 'scroll':
      await p.mouse.wheel(0, body.direction === 'up' ? -700 : 700);
      await p.waitForTimeout(400);
      return snapshot(p);
    case 'back':
      await p.goBack();
      return snapshot(p);
    case 'screenshot': {
      const dir = path.join(ROOT, 'screenshots');
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, `shot-${Date.now()}.png`);
      // 有画面模式下，浏览器刚启动时窗口可能还没显示，截图会失败：稍等重试
      let buf;
      for (let i = 0; ; i++) {
        try {
          await p.bringToFront().catch(() => {});
          buf = await p.screenshot({ path: file, fullPage: !!body.fullPage, timeout: 15_000 });
          break;
        } catch (e) {
          if (i >= 3) throw e;
          await new Promise((r) => setTimeout(r, 800 * (i + 1)));
        }
      }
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

const routes = {
  '/health': async () => ({ ok: true, root: ROOT }),
  '/exec': exec,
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
