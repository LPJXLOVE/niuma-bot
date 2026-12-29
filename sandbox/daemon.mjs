// Niuma Bot sandbox daemon：在执行环境（Docker 容器或本机目录）里提供命令、文件、浏览器能力。
// 只依赖 Node 内置模块；浏览器功能需要 playwright（容器镜像里已安装）。
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, createReadStream, existsSync, readFileSync } from 'node:fs';
import { chmod, chown, readFile as readFileP, realpath, rename, rm, stat as statP } from 'node:fs/promises';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OPS, ROOT, clip, resolvePath } from './fs-ops.mjs';
import { buildActionEffect, collect, elementAtPoint, fillField, hoverWithDiag, locateRef, newLines, normalizeKey, readPage, runSteps, selectOn, uploadToElement, waitAfterNavigate, waitForPaint, waitUntil } from './browser-dom.mjs';
import { acceptsBrowserDialog } from './browser-run.mjs';
import { createIsolatedWindowPage, shouldStealFocus, shouldUseIsolatedWindow } from './browser-spaces.mjs';
import { hasActiveVncViewer, resolveIdleMs, shouldCloseIdleSlot, shouldEnsureHeadedBrowser } from './browser-lifecycle.mjs';
import { createEgressProxy } from './egress-proxy.mjs';
import http from 'node:http';
import path from 'node:path';

const PORT = Number(process.env.PORT || 7070);
const HOST = process.env.HOST || '0.0.0.0';
const TOKEN = process.env.SANDBOX_TOKEN || '';
await mkdir(ROOT, { recursive: true });

// ---------------- Bot 之间的隔离（同一台云电脑里，每个 Bot 一个 Linux 用户） ----------------
// 容器里：守护进程是 pwuser（也是浏览器的用户），只能通过 sudo 调用 run-as 来「以某个 Bot 的 uid」执行命令和文件操作。
// - 每个 Bot 有私有目录 /workspace/.bots/<botId>/（0770，归这个 Bot）：其他 Bot 没有任何权限
// - /workspace 本身是共享区（组 bots，setgid、组可写）：Bot 之间交接文件
// - 浏览器登录状态（.browser-profile）归 pwuser、0700：Bot 读不到 cookie 文件
// 本机开发驱动（不是容器、没有 run-as）：不隔离，行为和以前一样。
const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUN_AS = process.env.RUN_AS || '/opt/openbot/run-as';
const ISOLATE = process.env.ISOLATE === '1' && existsSync(RUN_AS);
const BOTS_DIR = path.join(ROOT, '.bots');
const REGISTRY = path.join(BOTS_DIR, '.registry.json');
const SHARED_GID = 2000;
const UID_BASE = 20000;
const UID_MAX = 60000;
const botDirName = (as) => String(as).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);

let registry = null; // botId → uid
let registryLock = Promise.resolve();
async function loadRegistry() {
  if (registry) return registry;
  try { registry = JSON.parse(await readFileP(REGISTRY, 'utf8')); } catch { registry = {}; }
  return registry;
}
/** 给 Bot 分配（或取回）固定的 uid，并保证私有目录已经建好。所有分配串行执行，避免两个 Bot 拿到同一个 uid。 */
function identityFor(as) {
  const run = registryLock.then(async () => {
    const reg = await loadRegistry();
    const key = botDirName(as);
    if (reg[key] === undefined) {
      const used = new Set(Object.values(reg));
      let uid = UID_BASE;
      while (used.has(uid)) uid++;
      if (uid >= UID_MAX) throw new Error('Bot 太多，没有可分配的用户');
      reg[key] = uid;
      await mkdir(BOTS_DIR, { recursive: true });
      await writeFile(REGISTRY + '.tmp', JSON.stringify(reg), { mode: 0o600 });
      await rename(REGISTRY + '.tmp', REGISTRY);
    }
    const dir = path.join(BOTS_DIR, key);
    if (!prepared.has(key)) {
      await sudoRun(['prepare', String(reg[key]), dir]);
      prepared.add(key);
    }
    return { uid: reg[key], dir };
  });
  registryLock = run.catch(() => {});
  return run;
}
const prepared = new Set();

// ---------------- Bot 命令的网络出口（见 egress-proxy.mjs） ----------------
// EGRESS_ENFORCED=1：entry.sh 已经用 iptables 把 Bot 的 uid 关在回环里，只能经代理出去
const EGRESS_PORT = Number(process.env.EGRESS_PORT || 7071);
const EGRESS_ENFORCED = process.env.EGRESS_ENFORCED === '1';
const egress = ISOLATE ? createEgressProxy({ secret: TOKEN || 'dev' }) : null;
let egressSeq = 0;
egress?.server.listen(EGRESS_PORT, '127.0.0.1', () => console.log(`[sandbox] egress proxy on 127.0.0.1:${EGRESS_PORT} (${EGRESS_ENFORCED ? 'enforced' : 'advisory'})`));

function sudoRun(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn('sudo', ['-n', RUN_AS, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(err.trim() || `run-as 退出码 ${code}`))));
    child.stdin.end(input ?? '');
  });
}

/**
 * 删除前备份 / 撤销：以 Bot 的身份做（它删得了的它才备份得了），回收站在它的私有目录里。
 * 本机驱动（不隔离）：回收站放在工作区的 .trash 下。
 */
async function trashDirFor(as) {
  if (ISOLATE && as) return path.join((await identityFor(as)).dir, 'trash');
  return path.join(ROOT, '.trash', as ? botDirName(as) : '_');
}
async function fsTrashRoute({ as, ...args }) {
  const trashDir = await trashDirFor(as);
  return ISOLATE && as ? fsAs(as, 'trash', { ...args, trashDir }) : OPS.trash({ ...args, trashDir });
}
async function fsUntrashRoute({ as, ...args }) {
  const trashDir = await trashDirFor(as);
  return ISOLATE && as ? fsAs(as, 'untrash', { ...args, trashDir }) : OPS.untrash({ ...args, trashDir });
}

/** 以 Bot 的身份做文件操作：在那个 uid 下跑 fs-helper，权限由系统判断 */
async function fsAs(as, op, args) {
  const { uid } = await identityFor(as);
  const out = await sudoRun(['exec', String(uid), ROOT, 'env', `WORKSPACE=${ROOT}`, 'STRICT_ROOT=1', process.execPath, path.join(HERE, 'fs-helper.mjs')], JSON.stringify({ op, args }));
  const j = JSON.parse(out || '{}');
  if (j.error) throw Object.assign(new Error(j.code === 'EACCES' || j.code === 'EPERM' ? `没有权限访问：${args?.path ?? ''}（这是其他 Bot 的私有目录或受保护的文件）` : j.error), { code: j.code });
  return j.ok;
}

/**
 * 第一次以隔离模式启动：把已有的工作区文件交给共享组（目录组可写 + setgid，文件组可读写），并保护浏览器登录状态。
 * 新建的卷是空的，没有什么要迁；已经有数据的旧卷（文件是 pwuser:pwuser、755）不迁的话，Bot 写不进任何已有目录。
 * 用参数数组调用 find，不经过 shell（括号、引号都不会被吃掉）；chgrp -h 不跟着符号链接去改目标；
 * 三步都成功才写完成标记，失败了下次启动再试。
 */
const MIGRATION_MARKER = '.layout-v3';
const run = (cmd, args) => new Promise((resolve) => {
  const c = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  c.stderr.on('data', (d) => (err += d));
  c.on('error', (e) => resolve({ code: 1, err: String(e) }));
  c.on('close', (code) => resolve({ code, err }));
});
async function migrateLayout() {
  if (!ISOLATE) return;
  const marker = path.join(BOTS_DIR, MIGRATION_MARKER);
  await mkdir(BOTS_DIR, { recursive: true });
  chmodSync(BOTS_DIR, 0o711); // 别的 Bot 只能「穿过」这个目录，列不出里面有谁
  if (!existsSync(marker)) {
    const skip = ['(', '-path', path.join(ROOT, '.browser-profile'), '-o', '-path', BOTS_DIR, ')', '-prune', '-o'];
    // 只处理 pwuser 自己的文件（别的用户的文件 pwuser 本来就改不了，而且它们是 Bot 在共享区里建的，组已经是 bots）。
    // 每一步：改组（-h 不跟符号链接）；目录组可写 + setgid；普通文件组可读写（-type 过滤掉符号链接）。
    const results = [
      await run('find', [ROOT, ...skip, '-user', 'pwuser', '-exec', 'chgrp', '-h', String(SHARED_GID), '{}', '+']),
      await run('find', [ROOT, ...skip, '-user', 'pwuser', '-type', 'd', '-exec', 'chmod', 'g+rwxs', '{}', '+']),
      await run('find', [ROOT, ...skip, '-user', 'pwuser', '-type', 'f', '-exec', 'chmod', 'g+rw', '{}', '+']),
    ];
    const failed = results.filter((r) => r.code !== 0);
    if (failed.length) console.error('[sandbox] 工作区迁移没有全部成功，下次启动再试：', failed.map((r) => r.err.split('\n')[0]).join(' | '));
    else await writeFile(marker, new Date().toISOString());
  }
  try { chmodSync(ROOT, 0o2775); } catch {}
  try { chmodSync(path.join(ROOT, '.browser-profile'), 0o700); } catch {}
  // 修复共享区里因 tar/unzip/mv 残留的 0700/0600 权限（不含 .bots 和 .browser-profile），避免同团队 Bot 互相 Permission denied
  await sudoRun(['share', '0', ROOT]).catch(() => {});
}
await migrateLayout();
// 守护进程自己（和它启动的浏览器）在共享区创建的文件、目录也要组可写：截图、下载、上传的附件，Bot 都要能读、能往里面写
if (ISOLATE) process.umask(0o002);

/** 按运行（tag）记录正在跑的命令：用户点“停止”时把这次运行启动的命令连同后台子进程一起结束 */
const running = new Map();
/** tag → 进程组 ID：命令返回后还留在后台的进程（比如 http.server &）也要能结束 */
const groups = new Map();
/** 进程组 ID → 这个组里命令所属 Bot 的 uid（隔离模式）：给别的用户的进程发信号要通过 run-as */
const pgUid = new Map();
const groupAlive = (pgid) => { try { process.kill(-pgid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };
const killPg = (pgid) => {
  const uid = pgUid.get(pgid);
  if (uid !== undefined) { sudoRun(['killgroup', String(uid), String(pgid)]).catch(() => {}); return; }
  try { process.kill(-pgid, 'SIGKILL'); } catch {}
};
const killGroup = (child) => {
  if (pgUid.has(child.pid)) return killPg(child.pid);
  try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
};

async function exec({ command, cwd, timeoutMs = 120_000, env = {}, tag, as, egress: allowHosts, secretRules }) {
  // 隔离模式下，带 as（Bot）的命令用那个 Bot 的 uid 跑；不带 as 的（服务端自己的操作）用 pwuser
  const ident = ISOLATE && as ? await identityFor(as) : null;
  // 这次运行允许访问的域名：没带就是一个都不允许（出口被 iptables 关着时，命令就上不了网）
  // 每条命令一个代理身份：同一次运行里后面的命令（比如不带凭据的）改不了这条命令和它后台进程的授权
  const egressKey = ident && egress && tag ? `${tag}~${++egressSeq}` : null;
  if (egressKey) {
    const rules = Array.isArray(secretRules) ? secretRules : [];
    egress.setPolicy(egressKey, Array.isArray(allowHosts) ? allowHosts.map(String) : [], rules);
    env = { ...env, ...egress.envFor(egressKey, EGRESS_PORT, { hasSecretRules: rules.length > 0 }) };
  }
  return new Promise((resolve) => {
    let child;
    if (ident) {
      // 不把显示器、守护进程令牌交给 Bot；HOME 和临时目录都在它自己的私有目录里；umask 0002 让共享区里的文件组可写
      const clean = { ...process.env, ...env };
      for (const k of ['SANDBOX_TOKEN', 'DISPLAY', 'XAUTHORITY']) delete clean[k];
      const envArgs = Object.entries({ ...clean, HOME: path.join(ident.dir, 'home'), TMPDIR: path.join(ident.dir, 'tmp'), OPENBOT_PRIVATE_DIR: ident.dir }).map(([k, v]) => `${k}=${v}`);
      child = spawn('sudo', ['-n', RUN_AS, 'exec', String(ident.uid), resolvePath(cwd), 'env', '-i', ...envArgs, 'bash', '-lc', `umask 0002; ${command}`], { detached: true });
      if (child.pid) pgUid.set(child.pid, ident.uid);
    } else {
      // detached：自成一个进程组，结束时能连带它启动的后台进程
      child = spawn('bash', ['-lc', command], { cwd: resolvePath(cwd), env: { ...process.env, SANDBOX_TOKEN: '', ...env }, detached: true });
    }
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
      if (!groupAlive(child.pid)) pgUid.delete(child.pid);
      if (tag && !groupAlive(child.pid)) {
        groups.get(tag)?.delete(child.pid);
        if (!groups.get(tag)?.size) groups.delete(tag);
      }
      const egressBlocked = egressKey ? egress.takeBlocked(egressKey) : [];
      const donePayload = { exitCode: code, timedOut, ...(killed ? { stopped: true } : {}), stdout: clip(stdout), stderr: clip(stderr), ...(egressBlocked.length ? { egressBlocked } : {}) };
      const projectsDir = path.join(ROOT, 'projects');
      if (ident && existsSync(projectsDir)) {
        // 防止 Bot 解压或从 $HOME 搬移文件到共享项目目录后留下 0700/0600，导致同团队其他 Bot 读不到
        sudoRun(['share', String(ident.uid), projectsDir]).catch(() => {}).finally(() => resolve(donePayload));
        return;
      }
      resolve(donePayload);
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
    killPg(pgid);
    killed++;
  }
  groups.delete(tag);
  return { killed };
}

// ---------------- 浏览器（多身份持久化登录状态） ----------------
const DEFAULT_PROFILE = 'default';
const PROFILES_ROOT = path.join(ROOT, '.browser-profiles');
const PROFILE_IDLE_MS = resolveIdleMs(process.env.BROWSER_IDLE_MS, 15 * 60 * 1000);
const TAB_IDLE_MS = resolveIdleMs(process.env.TAB_IDLE_MS, 15 * 60 * 1000);
const BROWSER_EAGER_START = process.env.BROWSER_EAGER_START === '1';
const MAX_TABS_PER_PROFILE = 8;
const START_URL = pathToFileURL(path.join(HERE, 'start.html')).href;
const HEADED = process.env.HEADED === '1' && !!process.env.DISPLAY;
let lastLiveViewAt = 0;
const isStart = (pg) => pg.url() === 'about:blank' || pg.url() === START_URL;
// 屏幕尺寸：和镜像里的 SCREEN_SIZE 一致（1280x800 是常见的笔记本分辨率，不常见的尺寸本身就是指纹）
const [SCREEN_W, SCREEN_H] = String(process.env.SCREEN_SIZE || '1280x800').split('x').map(Number);

// ---------------- 浏览器时区跟随出口 IP ----------------
// 时区和出口 IP 所在地对不上（比如 UTC + 美国住宅 IP + 中文）是风控最常用的矛盾信号之一。
// 每个出口（直连或某个代理）查一次所在时区并记在磁盘上；启动浏览器时用记下的时区，启动后在后台再核对一次，
// 变了（换了 VPN / 代理）就更新，下次启动生效。第一次没有记录时：查到就立刻以正确时区重启这个身份。
const TZ_CACHE = path.join(ROOT, '.browser-profiles', '.timezones.json');
const FALLBACK_TZ = process.env.BROWSER_TZ || undefined;
let tzCache = null;
async function loadTzCache() {
  if (tzCache) return tzCache;
  try { tzCache = JSON.parse(await readFileP(TZ_CACHE, 'utf8')); } catch { tzCache = {}; }
  return tzCache;
}
async function saveTz(key, tz) {
  const c = await loadTzCache();
  if (c[key] === tz) return;
  c[key] = tz;
  await mkdir(path.dirname(TZ_CACHE), { recursive: true, mode: 0o700 }).catch(() => {});
  await writeFile(TZ_CACHE + '.tmp', JSON.stringify(c), { mode: 0o600 }).then(() => rename(TZ_CACHE + '.tmp', TZ_CACHE)).catch(() => {});
}
const validTz = (tz) => {
  try { return typeof tz === 'string' && !!tz && new Intl.DateTimeFormat('en', { timeZone: tz }) && tz; } catch { return null; }
};
/** 经这个浏览器上下文自己的网络（同一个代理）查出口所在时区；查不到返回 null */
async function lookupExitTz(ctx) {
  try {
    const res = await ctx.request.get('https://ipwho.is/', { timeout: 8_000, failOnStatusCode: false });
    if (!res.ok()) return null;
    return validTz((await res.json())?.timezone?.id) || null;
  } catch {
    return null;
  }
}

function sanitizeProfile(id) {
  const s = String(id ?? '').trim();
  if (!s || s === DEFAULT_PROFILE) return DEFAULT_PROFILE;
  if (!/^[a-zA-Z0-9_-]{1,48}$/.test(s)) throw new Error('非法的浏览器身份 ID');
  return s;
}
const profileDir = (id) => (id === DEFAULT_PROFILE ? path.join(ROOT, '.browser-profile') : path.join(PROFILES_ROOT, id));

/**
 * 每个浏览器身份（Profile）各自独立的 Chromium 上下文和磁盘目录（Cookie / localStorage / IndexedDB 完全隔离）。
 * 同一个身份内，多个 Bot 各自占一个标签页（owned）互不抢页面、共享该身份的登录状态。
 */
const slots = new Map();
let frontProfile = null;
let frontOwner = '';
function getSlot(profileId) {
  const id = sanitizeProfile(profileId);
  let slot = slots.get(id);
  if (!slot) {
    slot = { id, ctx: null, page: null, launching: null, proxy: null, proxyKey: 'null', owned: new Map(), ownerOf: new WeakMap(), lastUsedAt: Date.now() };
    slots.set(id, slot);
  }
  slot.lastUsedAt = Date.now();
  return slot;
}

function normalizePlaywrightProxy(raw) {
  if (!raw || typeof raw !== 'object' || !raw.server) return null;
  const out = { server: String(raw.server) };
  if (raw.username) out.username = String(raw.username);
  if (raw.password) out.password = String(raw.password);
  if (raw.bypass) out.bypass = String(raw.bypass);
  return out;
}

async function syncSlotProxy(slot, rawProxy) {
  if (rawProxy === undefined) return;
  const next = normalizePlaywrightProxy(rawProxy);
  const nextKey = JSON.stringify(next);
  if (slot.proxyKey === nextKey) return;
  slot.proxy = next;
  slot.proxyKey = nextKey;
  if (slot.ctx) {
    // 代理变更：关闭旧 Chromium 实例，下次操作自动以新代理重启（磁盘登录态完整保留）
    await slot.ctx.close().catch(() => {});
  }
}

async function pageFor(owner, profileId = DEFAULT_PROFILE) {
  const slot = getSlot(profileId);
  const base = await getPage(slot.id);
  if (!owner) return base;
  const cur = slot.owned.get(owner);
  if (cur && !cur.isClosed()) return adoptPopup(slot, cur, owner) ?? cur;
  // ego-lite 同款 Isolated Space：子任务或多 owner 并发时在同一个 BrowserContext 里开独立 Chromium 窗口
  // （100% 共享登录态 Cookie/Storage，各自独占 Active Tab，互不抢焦点、互不触发 visibilityState=hidden）
  let pg;
  if (shouldUseIsolatedWindow(slot, owner)) {
    pg = await createIsolatedWindowPage(slot.ctx, base, { width: 1280, height: 800, background: true });
  } else {
    // 单任务时有空白、没人用的标签页就直接复用，免得多开
    const free = slot.ctx.pages().find((x) => !x.isClosed() && !slot.ownerOf.has(x) && isStart(x));
    pg = free ?? (await slot.ctx.newPage());
  }
  wirePage(pg);
  claim(slot, pg, owner);
  if (pg.url() === 'about:blank') await pg.goto(START_URL).catch(() => {});
  trimTabs(slot, { keep: [pg] }).catch(() => {});
  return pg;
}
function claim(slot, pg, owner) {
  pg.__obLastUsedAt = Date.now();
  if (!owner) {
    slot.page = pg;
    return;
  }
  slot.owned.set(owner, pg);
  slot.ownerOf.set(pg, owner);
  pg.on('close', () => {
    if (slot.owned.get(owner) !== pg) return;
    // 关掉的是当前页：换到这个 Bot 自己的另一个标签页
    const rest = slot.ctx?.pages().filter((x) => !x.isClosed() && slot.ownerOf.get(x) === owner) ?? [];
    if (rest.length) slot.owned.set(owner, rest.at(-1));
    else slot.owned.delete(owner);
  });
}
/** 这个页面后来打开、还没人认领的新标签页：认到同一个 Bot 名下并返回（只认最近 30 秒内打开的） */
function adoptPopup(slot, p, owner) {
  const np = p?.__obLastPopup;
  if (!np) return null;
  p.__obLastPopup = null;
  if (np.isClosed() || slot.ownerOf.has(np) || Date.now() - (np.__obOpenedAt ?? 0) > 30_000) return null;
  wirePage(np);
  claim(slot, np, owner);
  return np;
}
const tabsOf = (slot, owner) => (slot?.ctx?.pages() ?? []).filter((pg) => !pg.isClosed() && (!owner || slot.ownerOf.get(pg) === owner));

async function getPage(profileId = DEFAULT_PROFILE) {
  const slot = getSlot(profileId);
  if (slot.page && !slot.page.isClosed()) return slot.page;
  // 并发调用只启动一次浏览器
  if (slot.launching) return slot.launching;
  slot.launching = openPage(slot).finally(() => (slot.launching = null));
  return slot.launching;
}

async function openPage(slot) {
  if (slot.page && !slot.page.isClosed()) return slot.page;
  if (!slot.ctx) {
    const { chromium } = await import('playwright').catch(() => {
      throw new Error('执行环境中没有安装 playwright，无法使用浏览器（请使用 docker 执行环境，或在本机 npm i -g playwright && npx playwright install chromium）');
    });
    const dir = profileDir(slot.id);
    if (slot.id !== DEFAULT_PROFILE) await mkdir(PROFILES_ROOT, { recursive: true, mode: 0o700 });
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // 容器重建后主机名变了，旧容器留下的 Singleton 锁会让 Chromium 拒绝启动：先清掉
    await Promise.all(['SingletonLock', 'SingletonSocket', 'SingletonCookie'].map((f) => rm(path.join(dir, f), { force: true })));
    // HEADED=1 时浏览器显示在虚拟屏幕上，用户可以通过远程画面看到并接管
    const headed = HEADED;
    const tzKey = slot.proxy?.server ?? 'direct';
    const known = (await loadTzCache())[tzKey];
    const launch = (tz) =>
      chromium.launchPersistentContext(dir, {
        headless: !headed,
        viewport: headed ? null : { width: SCREEN_W, height: SCREEN_H },
        ...(slot.proxy ? { proxy: slot.proxy } : {}),
        // 进程级 TZ 让 Worker 里的时间也一致；timezoneId 覆盖页面里的 Date / Intl
        ...(tz ? { timezoneId: tz, env: { ...process.env, TZ: tz } } : {}),
        // 去掉 navigator.webdriver = true（最便宜、几乎所有风控都会查的自动化标记）
        ignoreDefaultArgs: ['--enable-automation'],
        args: [
          '--hide-crash-restore-bubble',
          '--lang=zh-CN',
          '--disable-features=Translate,TranslateUI',
          '--disable-blink-features=AutomationControlled',
          // 虚拟的麦克风 / 摄像头 / 扬声器：真实电脑至少有扬声器，一个设备都没有是典型的服务器信号。
          // 不加 --use-fake-ui-for-media-stream：网站要用摄像头、麦克风照样弹权限框，不会被自动放行
          '--use-fake-device-for-media-stream',
          '--no-first-run',
          '--no-default-browser-check',
          '--renderer-process-limit=6',
          ...(headed ? ['--start-maximized', '--window-position=0,0', `--window-size=${SCREEN_W},${SCREEN_H}`] : []),
        ],
        locale: 'zh-CN',
        acceptDownloads: true,
      });
    slot.ctx = await launch(known ?? FALLBACK_TZ);
    if (!known) {
      // 第一次用这个出口：查到时区就立刻以正确时区重启（只发生一次，之后都用记下的）
      const tz = await lookupExitTz(slot.ctx);
      if (tz) {
        await saveTz(tzKey, tz);
        if (tz !== FALLBACK_TZ) {
          await slot.ctx.close().catch(() => {});
          slot.ctx = await launch(tz);
        }
      }
    } else {
      // 后台核对：出口变了（换了 VPN / 代理线路）就更新记录，下次启动生效
      const ctx = slot.ctx;
      lookupExitTz(ctx).then((tz) => tz && tz !== known && saveTz(tzKey, tz)).catch(() => {});
    }
    slot.ctx.on('close', () => {
      slot.ctx = null;
      slot.page = null;
      slot.owned.clear();
      if (frontProfile === slot.id) frontProfile = null;
    });
    slot.ctx.on('page', (pg) => wirePage(pg));
    await setupRecorder(slot.ctx);
  }
  // 用户在接管时关掉了最后一个标签页：换一个还开着的，或者新开
  slot.page = slot.ctx.pages().find((p) => !p.isClosed() && !slot.ownerOf.has(p)) ?? slot.ctx.pages().find((p) => !p.isClosed()) ?? (await slot.ctx.newPage());
  slot.page.on('close', () => {
    const rest = slot.ctx?.pages().filter((p) => !p.isClosed()) ?? [];
    slot.page = rest[0] ?? null;
  });
  if (slot.page.url() === 'about:blank') await slot.page.goto(START_URL).catch(() => {});
  return slot.page;
}

// 有画面模式默认按需启动（节省空闲内存）；仅在显式 BROWSER_EAGER_START=1 或有人正连着 VNC 且窗口全关时才拉起默认浏览器
if (HEADED) {
  if (BROWSER_EAGER_START) {
    setTimeout(() => getPage(DEFAULT_PROFILE).catch((e) => console.error('[sandbox] browser start failed', e.message)), 1500);
  }
  setInterval(() => {
    const anyAlive = [...slots.values()].some((s) => s.ctx && s.page && !s.page.isClosed());
    const vncActive = hasActiveVncViewer({ lastLiveViewAt });
    if (shouldEnsureHeadedBrowser({ headed: HEADED, eagerStart: BROWSER_EAGER_START, vncActive, anyAlive })) {
      getPage(DEFAULT_PROFILE).catch(() => {});
    }
  }, 10_000);
}

function hasHumanSession(slot) {
  const now = Date.now();
  const pages = new Set(slot?.ctx?.pages() ?? []);
  for (const session of humanDialogs.values()) {
    if (session.until > now && pages.has(session.page)) return true;
  }
  return false;
}

function readCgroupSummary() {
  try {
    const read = (f) => readFileSync(`/sys/fs/cgroup/${f}`, 'utf8').trim();
    const pidsCur = read('pids.current');
    const pidsMax = read('pids.max');
    const memCur = Math.round(Number(read('memory.current')) / 1048576);
    const memMaxRaw = read('memory.max');
    const memMax = memMaxRaw === 'max' ? 'max' : `${Math.round(Number(memMaxRaw) / 1048576)}MB`;
    return `pids=${pidsCur}/${pidsMax} mem=${memCur}MB/${memMax}`;
  } catch {
    return null;
  }
}

/** 清理闲置或超出上限的 Bot 后台标签页，避免渲染进程与线程无限堆积（不误关用户在 VNC 手动打开的标签页） */
async function trimTabs(slot, { keep = [], idleOnly = false } = {}) {
  if (!slot?.ctx || slot.launching || recording.on) return;
  const pages = slot.ctx.pages().filter((pg) => !pg.isClosed());
  if (pages.length <= 1) return;
  const now = Date.now();
  const protectedPages = new Set(keep.filter(Boolean));
  if (slot.page && !slot.page.isClosed()) protectedPages.add(slot.page);
  for (const session of humanDialogs.values()) {
    if (session.until > now && session.page) protectedPages.add(session.page);
  }
  const candidates = pages
    .filter((pg) => slot.ownerOf.has(pg) && !protectedPages.has(pg))
    .sort((a, b) => (a.__obLastUsedAt ?? a.__obOpenedAt ?? 0) - (b.__obLastUsedAt ?? b.__obOpenedAt ?? 0));
  let remaining = pages.length;
  for (const pg of candidates) {
    if (remaining <= 1) break;
    const last = pg.__obLastUsedAt ?? pg.__obOpenedAt ?? slot.lastUsedAt;
    const overCap = remaining > MAX_TABS_PER_PROFILE;
    const expired = now - last > TAB_IDLE_MS;
    if (overCap || (idleOnly && expired)) {
      await pg.close().catch(() => {});
      remaining--;
    }
  }
}

// 定期回收闲置身份（含 default）与闲置/超量后台标签页，释放线程和内存（磁盘上的登录态完整保留，下次用到自动拉起）
setInterval(() => {
  if (recording.on || screenRec) return;
  const now = Date.now();
  const vncActive = hasActiveVncViewer({ now, lastLiveViewAt });
  for (const slot of slots.values()) {
    if (!slot.ctx || slot.launching || hasHumanSession(slot)) continue;
    if (
      shouldCloseIdleSlot({
        slot,
        now,
        idleMs: PROFILE_IDLE_MS,
        recordingOn: recording.on,
        screenRecording: Boolean(screenRec),
        humanSession: hasHumanSession(slot),
        vncActive,
        frontProfile,
        defaultProfile: DEFAULT_PROFILE,
      })
    ) {
      const idleMin = Math.round((now - slot.lastUsedAt) / 60_000);
      console.log(`[sandbox] closing idle browser (profile=${slot.id}, idle=${idleMin}m)`);
      slot.ctx.close().catch(() => {});
      continue;
    }
    trimTabs(slot, { idleOnly: true }).catch(() => {});
  }
}, 60_000);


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

/**
 * 把指定资料的 Chromium 窗口真正置顶到 X11 Z-order 最前面：
 * Linux X11 + Fluxbox 下，多个独立 Chromium 进程并存时，Playwright 的 page.bringToFront()
 * 只切换焦点（_NET_ACTIVE_WINDOW），不会提升窗口层级（_NET_CLIENT_LIST_STACKING）。
 * 切到另一个资料时，通过 CDP 将目标窗口先最小化再恢复最大化，迫使窗口管理器重新映射至最顶层
 * （不最小化其他后台资料窗口，避免影响后台并发 Bot 的渲染与截图）。
 */
async function focusWindow(slot, p, owner = '') {
  if (!HEADED || !slot?.ctx || !p || p.isClosed()) return;
  const multi = [...slots.values()].filter((s) => s.ctx).length > 1;
  if ((multi && frontProfile !== slot.id) || p.__obSpaceWindow) {
    let cdp = null;
    try {
      cdp = await slot.ctx.newCDPSession(p);
      const { windowId } = await cdp.send('Browser.getWindowForTarget');
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'maximized' } });
    } catch {
      // 某些无头或窗口刚关闭时忽略
    } finally {
      await cdp?.detach().catch(() => {});
    }
  }
  await p.bringToFront().catch(() => {});
  p.__obLastUsedAt = Date.now();
  frontProfile = slot.id;
  if (owner) frontOwner = owner;
  else {
    const inferred = slot.ownerOf.get(p);
    if (inferred) frontOwner = inferred;
  }
}

async function record(body) {
  if (body.action === 'record_start') {
    const slot = getSlot(body.profile);
    await syncSlotProxy(slot, body.proxy);
    const p = await getPage(slot.id);
    await focusWindow(slot, p);
    recording.on = true;
    recording.startedAt = Date.now();
    recording.events = [];
    // 已经打开的页面也装上监听
    for (const pg of slot.ctx?.pages() ?? []) for (const f of pg.frames()) await f.evaluate(recorderScript).catch(() => {});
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
const dialogNotes = new WeakMap();
const humanDialogs = new Map();
/** 弹窗计数：等待时据此判断「等的过程中弹出了新对话框」（同样的内容可能连弹两次，只比内容不够） */
let dialogSeq = 0;
/** 每个 Bot 的操作序号：等待期间这个 Bot 又发来新的操作（或被停止后重新开始），旧的等待就让出来 */
const actionSeq = new Map();
/** 最近动作落点环形缓冲（供前端 LiveView 观看模式叠加轻量涟漪，零侵入远程网页 DOM） */
let visualActionSeq = 0;
const visualActions = [];
async function recordVisualAction(slot, owner, pg, action, targetOrCoords) {
  try {
    let x = null;
    let y = null;
    let label = '';
    if (targetOrCoords && typeof targetOrCoords.x === 'number' && typeof targetOrCoords.y === 'number') {
      const off = await pg.evaluate(() => ({
        ox: (window.screenX || 0) + Math.floor(Math.max(0, (window.outerWidth || 0) - (window.innerWidth || 0)) / 2),
        oy: (window.screenY || 0) + Math.max(0, (window.outerHeight || 0) - (window.innerHeight || 0)),
      })).catch(() => ({ ox: 0, oy: 0 }));
      x = Math.round(targetOrCoords.x + off.ox);
      y = Math.round(targetOrCoords.y + off.oy);
      label = String(targetOrCoords.label ?? '').slice(0, 40);
    } else if (targetOrCoords && typeof targetOrCoords.boundingBox === 'function') {
      if (typeof targetOrCoords.scrollIntoViewIfNeeded === 'function') {
        await targetOrCoords.scrollIntoViewIfNeeded({ timeout: 500 }).catch(() => {});
      }
      const [box, off, text] = await Promise.all([
        targetOrCoords.boundingBox({ timeout: 500 }).catch(() => null),
        pg.evaluate(() => ({
          ox: (window.screenX || 0) + Math.floor(Math.max(0, (window.outerWidth || 0) - (window.innerWidth || 0)) / 2),
          oy: (window.screenY || 0) + Math.max(0, (window.outerHeight || 0) - (window.innerHeight || 0)),
        })).catch(() => ({ ox: 0, oy: 0 })),
        targetOrCoords.evaluate((el) => (el.innerText || el.getAttribute?.('aria-label') || el.getAttribute?.('placeholder') || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 40)).catch(() => ''),
      ]);
      if (box && box.width > 0 && box.height > 0) {
        x = Math.round(box.x + box.width / 2 + off.ox);
        y = Math.round(box.y + box.height / 2 + off.oy);
      }
      label = text || '';
    }
    if (x === null || y === null) return;
    visualActions.push({
      seq: ++visualActionSeq,
      at: Date.now(),
      owner: owner || '',
      profile: slot?.id || 'default',
      action,
      label,
      x,
      y,
    });
    if (visualActions.length > 30) visualActions.splice(0, visualActions.length - 30);
  } catch {}
}
function recentVisualActions(slot, since = 0) {
  const cutoff = Date.now() - 8_000;
  return visualActions.filter((a) => a.profile === slot.id && a.seq > since && a.at >= cutoff);
}
/** 每个页面的 XHR/Fetch 捕获环形缓冲（最多 100 条），供 browser_network 和 wait xhr 使用 */
const networkLogs = new WeakMap();
const MAX_NET_LOGS = 100;
let netSeq = 0;
function pushNetLog(pg, entry) {
  let list = networkLogs.get(pg);
  if (!list) { list = []; networkLogs.set(pg, list); }
  list.push(entry);
  if (list.length > MAX_NET_LOGS) list.splice(0, list.length - MAX_NET_LOGS);
  return entry;
}
/** alert 只是通知；需要用户作决定的原生弹窗取消。 */
function wirePage(pg) {
  if (pg.__obWired) return;
  pg.__obWired = true;
  if (!pg.__obLastUsedAt) pg.__obLastUsedAt = Date.now();
  pg.on('response', (res) => {
    const req = res.request();
    const type = req.resourceType();
    if (type !== 'xhr' && type !== 'fetch') return;
    const ct = String(res.headers()['content-type'] || '').slice(0, 120);
    const entry = pushNetLog(pg, {
      id: `n${++netSeq}`,
      method: req.method(),
      url: res.url().slice(0, 500),
      resourceType: type,
      status: res.status(),
      contentType: ct,
      ts: Date.now(),
      finished: true,
      _body: null,
    });
    if (/json|text|xml|javascript|urlencoded/i.test(ct)) {
      res.text().then((t) => { entry._body = String(t).slice(0, 32_768); }).catch(() => {});
    }
  });
  pg.on('requestfailed', (req) => {
    const type = req.resourceType();
    if (type !== 'xhr' && type !== 'fetch') return;
    pushNetLog(pg, {
      id: `n${++netSeq}`,
      method: req.method(),
      url: req.url().slice(0, 500),
      resourceType: type,
      status: null,
      contentType: '',
      ts: Date.now(),
      finished: true,
      error: String(req.failure()?.errorText || 'failed').slice(0, 120),
      _body: null,
    });
  });
  // 记下新标签页是哪个页面打开的：带 noopener 打开的（B站登录后的搜索就是这样）opener() 是 null，但 popup 事件照样会发
  pg.on('popup', (np) => {
    np.__obOpener = pg;
    np.__obOpenedAt = Date.now();
    pg.__obLastPopup = np; // 晚到的新标签页：下一次操作时由 adoptPopup 接住
  });
  pg.on('framenavigated', (f) => {
    if (f === pg.mainFrame()) {
      pg.__obLastUsedAt = Date.now();
      recordEvent({ kind: 'navigate', url: f.url() });
    }
  });
  pg.on('crash', () => {
    const cg = readCgroupSummary();
    console.error(`[sandbox] page crashed url=${pg.url().slice(0, 120)}${cg ? ` ${cg}` : ''}`);
  });
  pg.on('dialog', async (d) => {
    const human = HEADED && [...humanDialogs.values()].find(({ page, until }) => until > Date.now() && (pg === page || pg.__obOpener === page));
    if (human) {
      human.pending.add(d);
      return;
    }
    const accept = acceptsBrowserDialog(d.type());
    const message = `${d.type()}：${d.message()}`.slice(0, 250);
    dialogNotes.set(pg, { seq: ++dialogSeq, message: `${message}（${accept ? '已关闭' : '已取消，未确认'}）` });
    await (accept ? d.accept() : d.dismiss()).catch(() => {});
  });
}

/** 在一个 frame 里给可交互元素编号，收集文字（在页面里执行） */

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

async function shoot(p, file, fullPage = false, { background = false } = {}) {
  // 有画面模式下，浏览器刚启动时窗口可能还没显示，截图会失败：稍等重试
  // 保持 1280×800 原分辨率，使用 JPEG q=80 压缩体积 5–8×，无损文字/坐标识别
  // 后台并发 Space 窗口（background=true）直接走 Target 级 CDP 截屏，禁止 bringToFront() 抢前台焦点
  for (let i = 0; ; i++) {
    try {
      if (!background) await p.bringToFront().catch(() => {});
      return await p.screenshot({ path: file, fullPage, type: 'jpeg', quality: 80, timeout: 15_000 });
    } catch (e) {
      if (i >= 3) throw e;
      await new Promise((r) => setTimeout(r, 800 * (i + 1)));
    }
  }
}

async function snapshot(p, opts = {}, slot = null) {
  const frames = p.frames();
  const lists = [];
  let text = '';
  let canvases = 0;
  const collected = await Promise.all(
    frames.map((f, i) => f.evaluate(collect, { prefix: i === 0 ? '' : `${i}.`, max: i === 0 ? 300 : 80 }).catch(() => null)),
  );
  for (let i = 0; i < collected.length; i++) {
    const d = collected[i];
    if (!d) continue;
    canvases += d.canvases ?? 0;
    if (d.elements.length) lists.push(i === 0 ? d.elements.join('\n') : `—— iframe ${i}（${frames[i].url().slice(0, 80)}）——\n${d.elements.join('\n')}`);
    if (i === 0) text = d.text;
    else if (d.text.trim()) text += `\n\n[iframe ${i}]\n${d.text.slice(0, 3000)}`;
  }
  const pages = slot?.ctx ? tabsOf(slot, slot.ownerOf.get(p)) : [p];
  const interactiveElements = lists.join('\n');
  const out = {
    url: p.url(),
    title: await p.title(),
    ...(pages.length > 1 ? { tabs: await Promise.all(pages.map(async (pg, i) => `${pg === p ? '▶' : ' '} [${i}] ${(await pg.title().catch(() => '')).slice(0, 40)} ${pg.url().slice(0, 80)}`)) } : {}),
    ...(dialogNotes.has(p) ? { dialog: `页面弹窗：${dialogNotes.get(p).message}` } : {}),
    interactiveElements,
    ...(canvases > 0 && interactiveElements.split('\n').length < 8 ? { hint: '页面上有大块画布（canvas）或脚本进不去的区域，里面的内容没有元素编号：用 browser_screenshot 看画面，再用 browser_click_xy 按坐标点击。' } : {}),
    text: text.slice(0, 15000),
  };
  dialogNotes.delete(p);
  if (opts.visual) {
    await p.evaluate(drawLabels).catch(() => {});
    const dir = path.join(ROOT, 'screenshots');
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `snap-${Date.now()}-${randomBytes(3).toString('hex')}.jpg`);
    try {
      out.base64 = (await shoot(p, file, false, { background: Boolean(opts.background) })).toString('base64');
      out.mediaType = 'image/jpeg';
      out.path = file;
    } finally {
      await p.evaluate(() => document.getElementById('__ob_overlay')?.remove()).catch(() => {});
    }
  }
  return out;
}

/** 点击等操作后：等待绘制完成，如果打开了新标签页则切过去（不再无条件盲等 700ms / 2000ms） */
async function settle(p, before, owner, slot, { popupWaitMs = 0, textBefore = null } = {}) {
  const url0 = p.url();
  await p.waitForLoadState('domcontentloaded').catch(() => {});
  await waitForPaint(p);
  // 回车提交后如果 URL 与页面文字均未变化且未弹出新标签页，说明可能是延迟打开新标签页（如 B 站搜索 1.5s 后 window.open）：
  // 将 popup 事件与 DOM 变化竞速，任一发生立刻返回，既不卡死 AJAX/SPA，也不漏掉延迟 popup。
  if (popupWaitMs && p.url() === url0 && !p.__obLastPopup) {
    const mutatedAlready = textBefore !== null
      && (await p.evaluate(() => document.body?.innerText ?? '').catch(() => textBefore)) !== textBefore;
    if (!mutatedAlready) {
      await Promise.race([
        p.waitForEvent('popup', { timeout: popupWaitMs }).catch(() => {}),
        p.evaluate((ms) => new Promise((resolve) => {
          let done = false;
          const finish = () => { if (done) return; done = true; obs.disconnect(); clearTimeout(t); resolve(); };
          const obs = new MutationObserver(() => finish());
          if (document.body) obs.observe(document.body, { childList: true, subtree: true, characterData: true });
          const t = setTimeout(finish, ms);
        }), popupWaitMs).catch(() => {}),
      ]);
    }
  }
  const late = adoptPopup(slot, p, owner);
  if (late) {
    await late.waitForLoadState('domcontentloaded').catch(() => {});
    return late;
  }
  // 这个页面弹出的新标签页（多个 Bot 同时操作时，不能简单取最后一个）
  const opened = () => (slot.ctx?.pages() ?? []).filter((pg) => !before.has(pg) && !pg.isClosed() && !slot.ownerOf.has(pg));
  const fromP = async (pg) => pg.__obOpener === p || (await pg.opener().catch(() => null)) === p;
  let mine = null;
  // 有新标签页、但还没认出是谁打开的：popup 事件可能晚一点到，短暂等一会儿
  for (let k = 0; k < 6 && !mine; k++) {
    const list = opened();
    for (const pg of list) if (await fromP(pg)) mine = pg;
    if (mine || !list.length) break;
    await p.waitForTimeout(50);
  }
  if (!mine) {
    const left = opened();
    // 有新标签页却认不出是谁开的：记一笔，方便排查（不认领，免得抢了别的 Bot 的页面）
    if (left.length) console.warn('[sandbox] new tab not attributed', JSON.stringify(await Promise.all(left.map(async (pg) => ({ url: pg.url().slice(0, 120), marked: !!pg.__obOpener, markedSame: pg.__obOpener === p, opener: !!(await pg.opener().catch(() => null)), openerSame: (await pg.opener().catch(() => null)) === p, pWired: !!p.__obWired })))));
  }
  if (mine) {
    wirePage(mine);
    claim(slot, mine, owner);
    await mine.waitForLoadState('domcontentloaded').catch(() => {});
    trimTabs(slot, { keep: [mine, p] }).catch(() => {});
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

/**
 * 浏览器是 pwuser 运行的，系统权限上读得到所有 Bot 的私有目录：不能让一个 Bot 借浏览器去读（file://）或上传（setInputFiles）别的 Bot 的文件。
 * 路径按真实路径（跟着符号链接）判断；owner 是发起操作的 Bot，自己的私有目录可以。
 */
async function assertNotOthersPrivate(file, owner) {
  if (!ISOLATE) return;
  const real = await realpath(file).catch(() => path.resolve(file));
  for (const protectedDir of [path.join(ROOT, '.browser-profile'), PROFILES_ROOT]) {
    if (real === protectedDir || real.startsWith(protectedDir + path.sep)) throw new Error('不能访问浏览器的登录状态目录');
  }
  if (real === BOTS_DIR || real.startsWith(BOTS_DIR + path.sep)) {
    const baseOwner = owner ? String(owner).split(':')[0] : '';
    const mine = baseOwner ? path.join(BOTS_DIR, botDirName(baseOwner)) : null;
    if (!mine || !(real === mine || real.startsWith(mine + path.sep))) throw new Error('不能访问别的 Bot 的私有目录');
  }
}
async function assertBrowsable(url, owner) {
  const m = /^(?:view-source:)?(file:\/\/[^\s]*)/i.exec(String(url ?? '').trim());
  if (!m) return;
  let file;
  try { file = fileURLToPath(m[1]); } catch { return; }
  await assertNotOthersPrivate(file, owner);
}

async function browser(body) {
  if (String(body.action).startsWith('record_')) return record(body);
  if (body.action === 'restart_profile') {
    const id = sanitizeProfile(body.profile);
    const slot = slots.get(id);
    if (slot) {
      if (body.proxy !== undefined) {
        const next = normalizePlaywrightProxy(body.proxy);
        slot.proxy = next;
        slot.proxyKey = JSON.stringify(next);
      }
      if (slot.ctx) await slot.ctx.close().catch(() => {});
    }
    return { restarted: true, profile: id };
  }
  if (body.action === 'test_proxy') {
    const proxy = normalizePlaywrightProxy(body.proxy);
    const { chromium } = await import('playwright').catch(() => {
      throw new Error('执行环境中没有安装 playwright，无法检测代理');
    });
    const started = Date.now();
    const browserInst = await chromium.launch({ headless: true, ...(proxy ? { proxy } : {}) });
    try {
      const ctx = await browserInst.newContext();
      const pg = await ctx.newPage();
      const endpoints = [
        { url: 'https://ipwho.is/', parse: (j) => ({ ip: j.ip, location: [j.country, j.city].filter(Boolean).join(' · '), isp: j.connection?.isp || j.connection?.org }) },
        { url: 'https://api.ipify.org?format=json', parse: (j) => ({ ip: j.ip }) },
        { url: 'https://httpbin.org/ip', parse: (j) => ({ ip: String(j.origin || '').split(',')[0].trim() }) },
      ];
      let lastErr = '无法连接出口检测服务';
      for (const ep of endpoints) {
        try {
          const resp = await pg.goto(ep.url, { waitUntil: 'domcontentloaded', timeout: 12_000 });
          if (!resp || !resp.ok()) { lastErr = `HTTP ${resp?.status() ?? 'ERR'}`; continue; }
          const text = await pg.evaluate(() => document.body?.innerText || '');
          const data = ep.parse(JSON.parse(text));
          if (data?.ip) {
            return { ok: true, ip: data.ip, location: data.location || '', isp: data.isp || '', latencyMs: Date.now() - started, viaProxy: !!proxy };
          }
        } catch (e) {
          lastErr = e?.message || String(e);
        }
      }
      throw new Error(`代理连通性检测失败：${lastErr}`);
    } finally {
      await browserInst.close().catch(() => {});
    }
  }
  if (body.action === 'delete_profile') {
    const id = sanitizeProfile(body.profile);
    if (id === DEFAULT_PROFILE) throw new Error('不能删除默认浏览器身份');
    const slot = slots.get(id);
    if (slot) {
      if (slot.ctx) await slot.ctx.close().catch(() => {});
      slots.delete(id);
    }
    await rm(profileDir(id), { recursive: true, force: true }).catch(() => {});
    return { deleted: true, profile: id };
  }
  const slot = getSlot(body.profile);
  await syncSlotProxy(slot, body.proxy);
  const owner = body.owner ? String(body.owner) : '';
  const humanKey = JSON.stringify([slot.id, owner]);
  if (body.action === 'takeover_end') {
    const human = humanDialogs.get(humanKey);
    humanDialogs.delete(humanKey);
    if (human) await Promise.all([...human.pending].map((dialog) => dialog.dismiss().catch(() => {})));
    // 人工接管结束后清空 X11 剪贴板，避免用户接管期间粘贴的密码/验证码残留给 Bot
    if (humanDialogs.size === 0 && HEADED) await clipboard({ action: 'set', text: '' }).catch(() => {});
    return { done: true };
  }
  if (body.action === 'list_spaces') {
    lastLiveViewAt = Date.now();
    const spaces = [];
    const now = Date.now();
    if (slot.ctx) {
      for (const [ownerKey, pg] of slot.owned.entries()) {
        if (!pg || pg.isClosed()) continue;
        const url = pg.url() || '';
        let title = '';
        try {
          title = await Promise.race([pg.title(), new Promise((r) => setTimeout(() => r(''), 600))]);
        } catch {}
        const lastUsedAt = pg.__obLastUsedAt ?? 0;
        spaces.push({
          owner: ownerKey,
          profile: slot.id,
          url,
          title: String(title || '').slice(0, 120),
          spaceWindow: Boolean(pg.__obSpaceWindow),
          isSubtask: ownerKey.includes(':sub:'),
          tabs: tabsOf(slot, ownerKey).length,
          lastUsedAt,
          active: now - lastUsedAt < 15_000,
          focused: frontProfile === slot.id && frontOwner === ownerKey,
        });
      }
      spaces.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
    }
    const since = Number(body.since) || 0;
    return { profile: slot.id, spaces, actions: recentVisualActions(slot, since) };
  }
  if (body.action === 'pick_element') {
    const sx = Number(body.x);
    const sy = Number(body.y);
    const pages = slot.ctx ? slot.ctx.pages().filter((pg) => pg && !pg.isClosed()) : [];
    if (!pages.length || !Number.isFinite(sx) || !Number.isFinite(sy)) {
      return { found: false, url: '', pageTitle: '', x: sx, y: sy };
    }
    // 只读检测当前屏幕真正可见的页面，绝不调用 pageFor / focusWindow / bringToFront，避免切换页面
    let target = null;
    for (const pg of [...pages].reverse()) {
      const vis = await pg.evaluate(() => ({
        visible: document.visibilityState === 'visible',
        focused: document.hasFocus(),
      })).catch(() => null);
      if (vis?.visible && vis?.focused) { target = pg; break; }
      if (vis?.visible && !target) target = pg;
    }
    if (!target) {
      const front = frontProfile === slot.id && frontOwner ? slot.owned.get(frontOwner) : null;
      target = (front && !front.isClosed()) ? front : pages[pages.length - 1];
    }
    const url = target.url();
    const pageTitle = await target.title().catch(() => '');
    const info = await target.evaluate(({ screenX, screenY }) => {
      const chromeY = Math.max(0, (window.outerHeight || 0) - (window.innerHeight || 0));
      const chromeX = Math.max(0, (window.outerWidth || 0) - (window.innerWidth || 0));
      const offsetX = (window.screenX || 0) + Math.floor(chromeX / 2);
      const offsetY = (window.screenY || 0) + chromeY;
      const vx = Math.round(screenX - offsetX);
      const vy = Math.round(screenY - offsetY);
      if (vx < 0 || vy < 0 || vx > window.innerWidth || vy > window.innerHeight) {
        return { found: false, vx, vy };
      }
      let el = document.elementFromPoint(vx, vy);
      let cx = vx;
      let cy = vy;
      let frameOffsetX = 0;
      let frameOffsetY = 0;
      for (let depth = 0; depth < 4 && el; depth++) {
        if (el.shadowRoot) {
          const inner = el.shadowRoot.elementFromPoint(cx, cy);
          if (inner && inner !== el) { el = inner; continue; }
        }
        if (el.tagName === 'IFRAME') {
          try {
            const doc = el.contentDocument;
            if (doc) {
              const fr = el.getBoundingClientRect();
              cx -= fr.left;
              cy -= fr.top;
              frameOffsetX += fr.left;
              frameOffsetY += fr.top;
              const inner = doc.elementFromPoint(cx, cy);
              if (inner) { el = inner; continue; }
            }
          } catch {}
        }
        break;
      }
      if (!el) return { found: false, vx, vy };
      const cssEscape = (s) => {
        try { return CSS.escape(s); } catch { return s.replace(/[^a-zA-Z0-9_-]/g, '\\$&'); }
      };
      const buildSelector = (node) => {
        if (node.id) return `#${cssEscape(node.id)}`;
        const parts = [];
        let cur = node;
        for (let i = 0; i < 4 && cur && cur.nodeType === 1 && cur.tagName !== 'HTML' && cur.tagName !== 'BODY'; i++) {
          let part = cur.tagName.toLowerCase();
          if (cur.id) { parts.unshift(`#${cssEscape(cur.id)}`); break; }
          const testId = cur.getAttribute('data-testid') || cur.getAttribute('name');
          if (testId) {
            part += cur.getAttribute('data-testid')
              ? `[data-testid="${testId.replace(/"/g, '\\"')}"]`
              : `[name="${testId.replace(/"/g, '\\"')}"]`;
            parts.unshift(part);
            break;
          }
          const cls = typeof cur.className === 'string'
            ? cur.className.trim().split(/\s+/).filter((c) => c && !/^(hover:|focus:|active:|sm:|md:|lg:|xl:)/.test(c)).slice(0, 2)
            : [];
          if (cls.length) part += '.' + cls.map(cssEscape).join('.');
          const parent = cur.parentElement;
          if (parent) {
            const same = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
            if (same.length > 1) part += `:nth-of-type(${same.indexOf(cur) + 1})`;
          }
          parts.unshift(part);
          cur = parent;
        }
        return parts.join(' > ') || node.tagName.toLowerCase();
      };
      const interactive = el.closest('a,button,input,textarea,select,[role="button"],[role="textbox"],[contenteditable],[data-ob-ref]') || el;
      const refEl = el.closest('[data-ob-ref]');
      const ref = refEl ? refEl.getAttribute('data-ob-ref') : null;
      const rawText = (interactive.innerText || interactive.textContent || interactive.getAttribute('value') || '').replace(/\s+/g, ' ').trim();
      const r = interactive.getBoundingClientRect();
      return {
        found: true,
        vx,
        vy,
        tag: interactive.tagName.toLowerCase(),
        role: interactive.getAttribute('role') || null,
        text: rawText.slice(0, 80),
        ariaLabel: interactive.getAttribute('aria-label') || null,
        placeholder: interactive.getAttribute('placeholder') || null,
        href: interactive.getAttribute('href') || null,
        ref,
        selector: buildSelector(interactive),
        screenRect: {
          x: Math.round(r.x + frameOffsetX + offsetX),
          y: Math.round(r.y + frameOffsetY + offsetY),
          width: Math.round(r.width),
          height: Math.round(r.height),
        },
      };
    }, { screenX: sx, screenY: sy }).catch(() => ({ found: false, vx: sx, vy: sy }));
    return { ...info, url, pageTitle, x: sx, y: sy };
  }
  if (body.action === 'close_owner') {
    if (!owner) return { closed: 0 };
    const pages = slot.ctx ? tabsOf(slot, owner) : [];
    for (const pg of pages) await pg.close().catch(() => {});
    slot.owned.delete(owner);
    actionSeq.delete(owner);
    return { closed: pages.length };
  }
  // 只有会改变页面状态的写动作才递增 actionSeq，只读截屏/快照/查网络/wake 不应打断同 owner 正在进行的 browser_run / wait
  const readonlyAction = body.action === 'snapshot' || body.action === 'screenshot' || body.action === 'network' || body.action === 'extract' || body.action === 'wake';
  const seq = readonlyAction ? (actionSeq.get(owner) ?? 0) : (actionSeq.get(owner) ?? 0) + 1;
  if (!readonlyAction) actionSeq.set(owner, seq);
  const mine = slot.owned.get(owner);
  let p = body.action === 'wake' && !(mine && !mine.isClosed()) ? await getPage(slot.id) : await pageFor(owner, slot.id);
  p.__obLastUsedAt = Date.now();
  wirePage(p); // 开机时的第一个标签页不经过 ctx 的 page 事件：补上，弹出新标签页时才认得出是它打开的
  // 仅在单任务常规观看或人工接管（wake）时置顶窗口；多 owner 并发、子任务或人工接管期间禁止抢焦点
  const allowFocus = shouldStealFocus({
    action: body.action,
    headed: HEADED,
    slot,
    owner,
    humanTakingOver: humanDialogs.size > 0,
  });
  if (allowFocus) await focusWindow(slot, p, owner);
  const bgOpts = { background: !allowFocus };
  const count = () => new Set(slot.ctx?.pages() ?? []);
  try {
  switch (body.action) {
    case 'navigate':
      await assertBrowsable(body.url, owner);
      await p.goto(body.url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await waitAfterNavigate(p);
      return snapshot(p, body, slot);
    case 'snapshot':
      return snapshot(p, { ...body, ...bgOpts }, slot);
    case 'wake':
      // 只是把画面切到这个身份 / Bot 的页面，它还没有自己的页面时不新开（上面已置顶）
      if (body.manualDialogs === true && HEADED) {
        // 人工接管开始前立即停止正在进行的录屏，防止录到用户登录/输入敏感信息
        if (screenRec) await stopScreenRecord(true).catch(() => {});
        const session = { page: p, until: Date.now() + 31 * 60_000, pending: new Set() };
        humanDialogs.set(humanKey, session);
        const timer = setTimeout(() => {
          if (humanDialogs.get(humanKey) === session) {
            humanDialogs.delete(humanKey);
            for (const dialog of session.pending) dialog.dismiss().catch(() => {});
            if (humanDialogs.size === 0 && HEADED) clipboard({ action: 'set', text: '' }).catch(() => {});
          }
        }, 31 * 60_000);
        timer.unref();
      }
      return { profile: slot.id, url: p.url(), title: await p.title() };
    case 'click': {
      const before = count();
      const beforeState = await readPage(p).catch(() => null);
      const loc = await locateRef(p, body.ref);
      await recordVisualAction(slot, owner, p, 'click', loc);
      await loc.click({ timeout: 10_000, clickCount: body.double ? 2 : 1, button: body.button ?? 'left' });
      const afterPage = await settle(p, before, owner, slot);
      const afterState = await readPage(afterPage).catch(() => null);
      const actionEffect = buildActionEffect({ action: 'click', target: String(body.ref), before: beforeState, after: afterState });
      const snap = await snapshot(afterPage, {}, slot);
      return actionEffect ? { actionEffect, ...snap } : snap;
    }
    case 'click_xy': {
      const x = Number(body.x), y = Number(body.y);
      const before = count();
      const [beforeState, hit] = await Promise.all([readPage(p).catch(() => null), elementAtPoint(p, x, y)]);
      await recordVisualAction(slot, owner, p, 'click', { x, y });
      await p.mouse.click(x, y, { clickCount: body.double ? 2 : 1, button: body.button ?? 'left' });
      const afterPage = await settle(p, before, owner, slot);
      const afterState = await readPage(afterPage).catch(() => null);
      const actionEffect = buildActionEffect({ action: 'click_xy', target: `(${x}, ${y})`, hit, before: beforeState, after: afterState });
      const snap = await snapshot(afterPage, {}, slot);
      return actionEffect ? { actionEffect, ...snap } : snap;
    }
    case 'hover': {
      const loc = await locateRef(p, body.ref);
      await recordVisualAction(slot, owner, p, 'hover', loc);
      await hoverWithDiag(loc, 3500);
      await waitForPaint(p);
      return snapshot(p, {}, slot);
    }
    case 'type': {
      const loc = await locateRef(p, body.ref);
      await recordVisualAction(slot, owner, p, 'type', loc);
      await fillField(loc, body.text ?? '');
      if (body.submit) {
        const before = count();
        const textBefore = await p.evaluate(() => document.body?.innerText ?? '').catch(() => null);
        await loc.press('Enter');
        return snapshot(await settle(p, before, owner, slot, { popupWaitMs: 2000, textBefore }), {}, slot);
      }
      await waitForPaint(p);
      return snapshot(p, {}, slot);
    }
    case 'select': {
      const loc = await locateRef(p, body.ref);
      const values = [].concat(body.values ?? body.value ?? []).map(String);
      // 原生下拉框先按显示文字匹配，不行再按 value；单选框、勾选框、开关确保选中（和 browser_run 的 select 同一套判断）
      const before = count();
      const toggled = await selectOn(p, loc, values);
      if (toggled) return snapshot(await settle(p, before, owner, slot), {}, slot);
      await waitForPaint(p);
      return snapshot(p, {}, slot);
    }
    case 'drag':
      await (await locateRef(p, body.from)).dragTo((await locateRef(p, body.to)), { timeout: 15_000 });
      await waitForPaint(p);
      return snapshot(p, {}, slot);
    case 'upload': {
      const files = [].concat(body.paths).map((x) => resolvePath(x));
      for (const f of files) await assertNotOthersPrivate(f, owner);
      await uploadToElement(p, (await locateRef(p, body.ref)), files);
      await waitForPaint(p);
      return snapshot(p, {}, slot);
    }
    case 'download': {
      // 按 owner 分目录保存，避免多 Bot 并发下载同名文件（如 report.csv / export.xlsx）互相覆盖
      const dir = owner ? path.join(ROOT, 'downloads', botDirName(owner)) : path.join(ROOT, 'downloads');
      await mkdir(dir, { recursive: true });
      const [dl] = await Promise.all([
        p.waitForEvent('download', { timeout: 30_000 }),
        body.ref ? (await locateRef(p, body.ref)).click({ timeout: 10_000 }) : p.goto(body.url).catch(() => {}),
      ]);
      const name = (dl.suggestedFilename() || `download-${Date.now()}`).replace(/[\\/\0]/g, '_');
      const file = path.join(dir, name);
      await dl.saveAs(file);
      await chmod(file, 0o664).catch(() => {});
      const st = await stat(file);
      return { path: file, filename: name, size: st.size, url: dl.url().slice(0, 200) };
    }
    case 'network': {
      if (body.clear) {
        networkLogs.set(p, []);
        return { cleared: true, total: 0, entries: [] };
      }
      const all = networkLogs.get(p) ?? [];
      if (body.detail) {
        const found = all.find((e) => e.id === String(body.detail));
        if (!found) throw new Error(`找不到请求 ID「${body.detail}」，可能已被新请求覆盖或页面已关闭。`);
        const { _body, ...entry } = found;
        return { entry, body: _body ?? '' };
      }
      let filtered = all;
      if (body.url) filtered = filtered.filter((e) => e.url.includes(String(body.url)));
      if (body.method) filtered = filtered.filter((e) => e.method.toUpperCase() === String(body.method).toUpperCase());
      const limit = Math.min(Math.max(Number(body.limit) || 30, 1), MAX_NET_LOGS);
      return { total: filtered.length, entries: filtered.slice(-limit).map(({ _body, ...e }) => e) };
    }
    case 'wait': {
      if (body.xhr) {
        const started = Date.now();
        const needle = String(body.xhr);
        const wantStatus = body.xhrStatus !== undefined && body.xhrStatus !== null ? Number(body.xhrStatus) : null;
        const limit = Math.min(Number(body.timeoutSec) * 1000 || 60_000, 10 * 60_000);
        const res = await p.waitForResponse(
          (r) => ['xhr', 'fetch'].includes(r.request().resourceType())
            && r.url().includes(needle)
            && (wantStatus === null || r.status() === wantStatus),
          { timeout: limit },
        ).catch(() => null);
        const waitedSec = Math.round((Date.now() - started) / 100) / 10;
        let wait;
        if (!res) {
          wait = { result: 'timeout', waitedSec };
        } else {
          const ct = String(res.headers()['content-type'] || '');
          const bodyPreview = /json|text|xml|javascript/i.test(ct)
            ? (await res.text().catch(() => '')).slice(0, 4096)
            : '';
          wait = {
            result: 'met',
            matched: res.url().slice(0, 500),
            method: res.request().method(),
            status: res.status(),
            ...(bodyPreview ? { bodyPreview } : {}),
            waitedSec,
          };
        }
        return { wait, ...(await snapshot(await pageFor(owner, slot.id).catch(() => p), {}, slot)) };
      }
      const until = [].concat(body.until ?? [], body.text ?? []).filter(Boolean);
      const failOn = [].concat(body.failOn ?? []).filter(Boolean);
      if (!until.length && !failOn.length && !body.gone) {
        await p.waitForTimeout(Math.min(Number(body.ms) || 15_000, 30_000));
        return snapshot(p, {}, slot);
      }
      const dialogAt = dialogSeq;
      const wait = await waitUntil(p, { until, failOn, gone: body.gone, ref: body.ref, timeoutMs: body.timeoutSec ? Number(body.timeoutSec) * 1000 : Number(body.ms) || 60_000 }, {
        dialog: () => dialogNotes.get(p)?.seq > dialogAt ? dialogNotes.get(p).message : null,
        cancelled: () => actionSeq.get(owner) !== seq,
      });
      return { wait, ...(await snapshot(await pageFor(owner, slot.id).catch(() => p), {}, slot)) };
    }
    case 'run':
    case 'run_checked': {
      let pagesBefore = count();
      let dialogSeen = dialogSeq;
      const r = await runSteps(p, body.steps, {
        mark: () => { pagesBefore = count(); },
        onAction: (pg, act, target) => recordVisualAction(slot, owner, pg, act, target),
        settle: (pg, o) => settle(pg, pagesBefore, owner, slot, { popupWaitMs: o?.enter ? 2000 : 0 }),
        adopt: (pg) => adoptPopup(slot, pg, owner),
        files: async (paths) => {
          const files = paths.map((x) => resolvePath(x));
          for (const f of files) await assertNotOthersPrivate(f, owner);
          return files;
        },
        checkUrl: (u) => assertBrowsable(u, owner),
        dialog: (pg) => {
          const note = [dialogNotes.get(p), dialogNotes.get(pg)].find((n) => n?.seq > dialogSeen);
          if (!note) return null;
          dialogSeen = note.seq;
          return note.message;
        },
        cancelled: () => actionSeq.get(owner) !== seq,
        confirmedAction: body.action === 'run_checked' ? body.confirmedAction : undefined,
        approvalSteps: body.action === 'run_checked' ? body.approvalSteps : undefined,
      });
      // 全部通过：默认只给元素列表（下一批要用编号）和新出现的文字；没通过：给完整快照，模型要看清现场
      const view = body.view ?? (r.ok ? 'elements' : 'full');
      const end = r.end ?? (await readPage(r.page).catch(() => null));
      const run = { ok: r.ok, completed: r.completed, total: body.steps.length, results: r.results, ...(r.failed ? { failed: r.failed } : {}), ...(r.confirmation ? { confirmation: r.confirmation } : {}), ...(r.ok && end ? { newText: newLines(r.start.text, end.text, 20) } : {}) };
      if (view === 'none') return { run, url: r.page.url(), title: await r.page.title().catch(() => '') };
      const snap = await snapshot(r.page, {}, slot);
      if (view === 'elements') delete snap.text;
      return { run, ...snap };
    }
    case 'tabs': {
      const pages = tabsOf(slot, owner);
      if (body.op === 'new') {
        const pg = await slot.ctx.newPage();
        wirePage(pg);
        claim(slot, pg, owner);
        if (body.url) await pg.goto(body.url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
        trimTabs(slot, { keep: [pg] }).catch(() => {});
      } else if (body.op === 'switch' || body.op === 'close') {
        const target = pages[Number(body.index)];
        if (!target) throw new Error(`没有第 ${body.index} 个标签页`);
        if (body.op === 'close') await target.close();
        else {
          claim(slot, target, owner);
          if (allowFocus) await target.bringToFront().catch(() => {});
        }
      }
      return snapshot(await pageFor(owner, slot.id), {}, slot);
    }
    case 'extract': {
      if (body.ref) {
        const loc = await locateRef(p, body.ref);
        const tables = await tableMarkdown(p, await loc.elementHandle());
        return { text: (await loc.innerText({ timeout: 10_000 })).slice(0, 20000), tables };
      }
      return { url: p.url(), tables: await tableMarkdown(p, null) };
    }
    case 'scroll':
      await p.mouse.wheel(0, body.direction === 'up' ? -700 : 700);
      await waitForPaint(p);
      return snapshot(p, {}, slot);
    case 'press': {
      // 回车、Ctrl+Enter 这类按键也可能在新标签页打开结果；先归一化快捷键大小写（如 CTRL+V → Control+V）
      const key = normalizeKey(body.key);
      const before = count();
      const isEnter = /Enter$/.test(key);
      const textBefore = isEnter ? await p.evaluate(() => document.body?.innerText ?? '').catch(() => null) : null;
      await p.keyboard.press(key);
      return snapshot(await settle(p, before, owner, slot, { popupWaitMs: isEnter ? 2000 : 0, textBefore }), {}, slot);
    }
    case 'back':
      await p.goBack();
      return snapshot(p, {}, slot);
    case 'screenshot': {
      const dir = path.join(ROOT, 'screenshots');
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, `shot-${Date.now()}-${randomBytes(3).toString('hex')}.jpg`);
      const buf = await shoot(p, file, !!body.fullPage, bgOpts);
      return { path: file, url: p.url(), base64: buf.toString('base64'), mediaType: 'image/jpeg' };
    }
    default:
      throw new Error(`未知的浏览器操作: ${body.action}`);
  }
  } catch (e) {
    // 单步 ref 操作遇到元素失效（弹窗异步关闭、React/Vue 重渲染等）时，像 browser_run 一样直接附带当前页面最新快照返回，
    // 让模型当轮就能看到最新状态或新编号，省去再花一整轮调 browser_snapshot（省 5–8 万 tokens + 1 轮延迟）。
    const msg = String(e?.message ?? e);
    if (
      ['click', 'hover', 'type', 'select', 'drag', 'upload', 'download'].includes(body.action)
      && (msg.includes('找不到编号') || msg.includes('页面结构已经变化'))
    ) {
      const snap = await snapshot(p, bgOpts, slot).catch(() => null);
      if (snap) {
        return {
          error: `${msg}（已自动附带当前页面最新快照，请直接核对最新状态或新编号，无需再调 browser_snapshot）`,
          ...snap,
        };
      }
    }
    throw e;
  }
}

// ---------------- 文件 ----------------
// 读、写、列目录的实现在 fs-ops.mjs；带 as（Bot）时在那个 Bot 的 uid 下执行
const fsRead = ({ as, ...a }) => (ISOLATE && as ? fsAs(as, 'read', a) : OPS.read(a));
const fsWrite = ({ as, ...a }) => (ISOLATE && as ? fsAs(as, 'write', a) : OPS.write(a));
const fsList = ({ as, ...a }) => (ISOLATE && as ? fsAs(as, 'list', a) : OPS.list(a));
const fsExportDir = ({ as, ...a }) => (ISOLATE && as ? fsAs(as, 'exportDir', a) : OPS.exportDir(a));
const fsReadDir = ({ as, ...a }) => (ISOLATE && as ? fsAs(as, 'readDir', a) : OPS.readDir(a));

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
  const as = url.searchParams.get('as');
  // 以 Bot 的身份读：在那个 uid 下 cat，能不能读由系统权限决定（符号链接、别人的私有目录都绕不过）；不支持 Range
  if (ISOLATE && as) {
    const ident = await identityFor(as);
    const type = MIME[path.extname(abs).slice(1).toLowerCase()] || 'application/octet-stream';
    const child = spawn('sudo', ['-n', RUN_AS, 'exec', String(ident.uid), ROOT, 'cat', '--', abs], { stdio: ['ignore', 'pipe', 'pipe'] });
    let started = false;
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    child.stdout.once('data', (first) => {
      started = true;
      res.writeHead(200, { 'content-type': type, 'accept-ranges': 'none' });
      res.write(first);
      child.stdout.pipe(res);
    });
    child.on('close', (code) => {
      if (started) return;
      const denied = /denied|Permission/i.test(err);
      res.writeHead(code === 0 ? 200 : denied ? 403 : 404, { 'content-type': code === 0 ? type : 'application/json' });
      res.end(code === 0 ? '' : JSON.stringify({ error: denied ? '没有权限读取这个文件' : '找不到这个文件' }));
    });
    return;
  }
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
/** POST /cookies {cookies, profile?}：把从本机浏览器导入的登录状态写进云电脑指定身份的浏览器 */
async function addCookies({ cookies, profile }) {
  if (!Array.isArray(cookies)) throw new Error('缺少 cookies');
  if (!cookies.length) return { added: 0, failed: 0 };
  const slot = getSlot(profile);
  await getPage(slot.id);
  // 先整批写入（快得多）；如果有单条不合规导致整批报错，再退回逐条写入并记录原因
  try {
    await slot.ctx.addCookies(cookies);
    return { added: cookies.length, failed: 0 };
  } catch {
    let added = 0, failed = 0;
    for (const c of cookies) {
      try {
        await slot.ctx.addCookies([c]);
        added++;
      } catch (e) {
        failed++;
        console.warn('[sandbox] addCookie failed:', c?.name, c?.domain ?? c?.url, e?.message ?? e);
      }
    }
    return { added, failed };
  }
}

/** 记录最近一次剪贴板写入者，便于并发多 Bot 时提示内容已被其他任务覆盖 */
let clipboardMeta = { writer: '', at: 0 };

/** POST /clipboard {action: 'get' | 'set', text?, as?}：通过 xclip 读写云电脑 X11 剪贴板（完整支持 UTF-8 / 中文） */
async function clipboard({ action = 'get', text = '', as } = {}) {
  // 带 as 说明是 Bot 工具调用（网页端用户操作不带 as）：人工接管期间禁止 Bot 读写剪贴板
  if (as && humanDialogs.size > 0) throw new Error('当前正处于用户人工接管期间，为保护隐私禁止读写剪贴板');
  if (action === 'set') {
    const val = String(text ?? '').slice(0, 512 * 1024);
    const res = await new Promise((resolve) => {
      // xclip -i 会 fork 后台进程持有 X11 selection；stdout/stderr 必须 ignore，否则管道不关闭会一直挂起
      const p = spawn('xclip', ['-i', '-selection', 'clipboard'], { stdio: ['pipe', 'ignore', 'ignore'] });
      let done = false;
      const finish = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
      const timer = setTimeout(() => { try { p.kill(); } catch {} finish({ ok: false, error: 'timeout' }); }, 5000);
      p.on('error', (err) => finish({ ok: false, unavailable: err?.code === 'ENOENT', error: err?.message }));
      p.on('close', (code) => finish({ ok: code === 0 }));
      p.stdin.on('error', () => {});
      p.stdin.end(val, 'utf8');
    });
    if (res.ok) {
      clipboardMeta = val ? { writer: as ? String(as) : 'human', at: Date.now() } : { writer: '', at: 0 };
    }
    return res;
  }
  const res = await new Promise((resolve) => {
    const p = spawn('xclip', ['-o', '-selection', 'clipboard'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let total = 0;
    let done = false;
    const finish = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    const timer = setTimeout(() => { try { p.kill(); } catch {} finish({ text: '' }); }, 5000);
    p.stdout.on('data', (d) => {
      if (total < 512 * 1024) { chunks.push(d); total += d.length; }
    });
    p.on('error', (err) => finish({ text: '', unavailable: err?.code === 'ENOENT' }));
    p.on('close', (code) => finish({ text: code === 0 ? Buffer.concat(chunks).toString('utf8') : '' }));
  });
  if (as && res.text && clipboardMeta.writer && clipboardMeta.writer !== 'human' && clipboardMeta.writer !== String(as)) {
    return {
      ...res,
      writtenByOther: true,
      note: '提示：剪贴板内容最近由另一个并发任务写入，使用前请确认是否为你需要的内容。',
    };
  }
  return res;
}

/** ---------------- 受控屏幕录屏（pwuser 通过 ffmpeg x11grab 录制 :99，不向 Bot 暴露 XAUTHORITY） ---------------- */
let screenRec = null;

function parseVideoSize() {
  const m = /^(\d+)x(\d+)/.exec(String(process.env.SCREEN_SIZE || '1280x800x24'));
  return m ? `${m[1]}x${m[2]}` : '1280x800';
}

function resolveScreenRecordPath(rawPath, as) {
  let abs;
  if (rawPath && String(rawPath).trim()) {
    abs = resolvePath(String(rawPath).trim());
    if (!abs.toLowerCase().endsWith('.mp4')) abs = `${abs}.mp4`;
  } else {
    abs = path.join(ROOT, 'recordings', `screen-${Date.now()}.mp4`);
  }
  const rel = path.relative(ROOT, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('录屏输出路径必须在 /workspace 目录内');
  if (rel === '.browser-profile' || rel.startsWith(`.browser-profile${path.sep}`)) {
    throw new Error('不能把录屏写入浏览器资料目录');
  }
  if (rel === '.bots' || rel.startsWith(`.bots${path.sep}`)) {
    const seg = rel.split(path.sep)[1];
    if (!as || seg !== botDirName(as)) throw new Error('不能把录屏写入其他 Bot 的私有目录');
  }
  return abs;
}

async function stopScreenRecord(byTakeover = false) {
  const cur = screenRec;
  if (!cur) return { recording: false, wasRecording: false };
  screenRec = null;
  if (byTakeover) cur.autoStoppedByTakeover = true;
  if (!cur.exited) {
    try { cur.proc.stdin.write('q\n'); } catch {}
    try { cur.proc.kill('SIGINT'); } catch {}
    await Promise.race([
      cur.exitPromise,
      new Promise((r) => setTimeout(() => {
        try { cur.proc.kill('SIGKILL'); } catch {}
        r();
      }, 5000)),
    ]);
  }
  await chmod(cur.path, 0o664).catch(() => {});
  const st = await stat(cur.path).catch(() => null);
  return {
    recording: false,
    wasRecording: true,
    path: cur.path,
    durationMs: (cur.endedAt || Date.now()) - cur.startedAt,
    size: st?.size ?? 0,
    fps: cur.fps,
    videoSize: cur.videoSize,
    ...(cur.autoStoppedByTakeover ? { autoStoppedByTakeover: true } : {}),
    ...(cur.stderr && !st?.size ? { error: cur.stderr.trim().slice(-400) } : {}),
  };
}

async function screenRecord({ action = 'status', path: outPath, fps, maxDurationSec, profile, as, force } = {}) {
  if (action === 'status') {
    if (!screenRec) return { recording: false };
    return {
      recording: true,
      path: screenRec.path,
      elapsedMs: Date.now() - screenRec.startedAt,
      fps: screenRec.fps,
      maxDurationSec: screenRec.maxDurationSec,
      videoSize: screenRec.videoSize,
      owner: screenRec.owner,
    };
  }
  if (action === 'stop') {
    if (screenRec && as && !force && screenRec.owner && screenRec.owner !== String(as)) {
      throw new Error(`当前录屏正由另一个 Bot（${screenRec.owner}）发起，无法跨任务停止；如需查看状态请用 action="status"`);
    }
    return stopScreenRecord(false);
  }
  if (action !== 'start') throw new Error(`未知的录屏操作: ${action}`);
  if (!HEADED) throw new Error('当前云电脑未启用虚拟显示器，无法录屏');
  if (humanDialogs.size > 0) throw new Error('当前正处于用户人工接管期间，为保护隐私禁止录屏');
  if (screenRec) {
    const elapsedSec = Math.max(0, Math.round((Date.now() - screenRec.startedAt) / 1000));
    const who = screenRec.owner ? `，发起方：${screenRec.owner}` : '';
    throw new Error(`已有正在进行的录屏（${screenRec.path}${who}，已录制 ${elapsedSec} 秒），请等待其结束或先停止当前录屏`);
  }

  // 如果指定了浏览器身份，优先把当前 Bot 自己的窗口置顶，避免录到其他 Bot 的后台页面
  if (profile) {
    const slot = getSlot(profile);
    if (slot.ctx) {
      const owned = as ? slot.owned.get(String(as)) : null;
      const p = (owned && !owned.isClosed() ? owned : null) ?? slot.ctx.pages().find((pg) => !pg.isClosed());
      if (p) await focusWindow(slot, p, as ? String(as) : '').catch(() => {});
    }
  }

  const abs = resolveScreenRecordPath(outPath, as);
  await mkdir(path.dirname(abs), { recursive: true });
  const rate = Math.min(30, Math.max(5, Math.round(Number(fps) || 24)));
  const maxSec = Math.min(300, Math.max(1, Math.round(Number(maxDurationSec) || 120)));
  const videoSize = parseVideoSize();
  const display = `${process.env.DISPLAY || ':99'}.0`;

  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'x11grab', '-video_size', videoSize, '-framerate', String(rate), '-i', display,
    '-t', String(maxSec),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
    abs,
  ];
  const proc = spawn('ffmpeg', args, { stdio: ['pipe', 'ignore', 'pipe'] });
  const rec = {
    proc,
    path: abs,
    fps: rate,
    maxDurationSec: maxSec,
    videoSize,
    owner: as ? String(as) : '',
    startedAt: Date.now(),
    endedAt: 0,
    exited: false,
    exitCode: null,
    stderr: '',
    autoStoppedByTakeover: false,
    exitPromise: null,
  };
  proc.stderr.on('data', (d) => {
    if (rec.stderr.length < 4096) rec.stderr += d.toString('utf8');
  });
  let spawnErr = null;
  rec.exitPromise = new Promise((resolve) => {
    proc.on('error', (e) => {
      spawnErr = e;
      rec.exited = true;
      rec.endedAt = Date.now();
      if (screenRec === rec) screenRec = null;
      resolve();
    });
    proc.on('close', (code) => {
      rec.exited = true;
      rec.exitCode = code;
      rec.endedAt = Date.now();
      chmod(abs, 0o664).catch(() => {});
      if (screenRec === rec) screenRec = null;
      resolve();
    });
  });
  screenRec = rec;

  // 稍微等一下，确认 ffmpeg 没有因缺依赖或 X11 问题立刻退出
  await Promise.race([rec.exitPromise, new Promise((r) => setTimeout(r, 400))]);
  if (spawnErr) {
    throw new Error(spawnErr.code === 'ENOENT' ? '云电脑镜像未安装 ffmpeg，请重新构建沙箱镜像' : `启动录屏失败：${spawnErr.message}`);
  }
  if (rec.exited && rec.exitCode !== 0) {
    throw new Error(`启动录屏失败：${rec.stderr.trim() || `ffmpeg 退出码 ${rec.exitCode}`}`);
  }
  return { recording: true, path: abs, fps: rate, maxDurationSec: maxSec, videoSize, startedAt: rec.startedAt };
}

const routes = {
  '/health': async () => ({ ok: true, root: ROOT, isolation: ISOLATE, egress: egress ? (EGRESS_ENFORCED ? 'enforced' : 'advisory') : 'off', trash: true }),
  '/cookies': addCookies,
  '/clipboard': clipboard,
  '/screen-record': screenRecord,
  '/exec': exec,
  '/exec/kill': execKill,
  '/fs/read': fsRead,
  '/fs/write': fsWrite,
  '/fs/trash': fsTrashRoute,
  '/fs/untrash': fsUntrashRoute,
  '/fs/list': fsList,
  '/fs/export-dir': fsExportDir,
  '/fs/read-dir': fsReadDir,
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
