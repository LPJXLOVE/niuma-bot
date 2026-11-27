/**
 * 从本机 Chrome（以及 Edge、Brave）导入登录状态到云电脑的浏览器。
 *
 * - 列网站时只读 cookie 数据库里的域名，不解密
 * - 导入时只解密用户勾选的网站；解密密钥在 macOS 钥匙串里（「Chrome Safe Storage」），第一次会弹窗请用户授权
 * - cookie 的值只在内存里经过，不写日志、不给模型
 */
import { execFile } from 'node:child_process';
import { createDecipheriv, createHash, pbkdf2Sync } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// 测试时用假的浏览器目录和钥匙串密码，不碰本机真实数据
const TEST = process.env.NODE_ENV === 'test';
const SUPPORT = TEST && process.env.OPENBOT_TEST_BROWSER_DIR ? process.env.OPENBOT_TEST_BROWSER_DIR : path.join(os.homedir(), 'Library', 'Application Support');
export const BROWSERS = [
  { id: 'chrome', name: 'Chrome', dir: path.join(SUPPORT, 'Google', 'Chrome'), keychain: 'Chrome Safe Storage' },
  { id: 'edge', name: 'Edge', dir: path.join(SUPPORT, 'Microsoft Edge'), keychain: 'Microsoft Edge Safe Storage' },
  { id: 'brave', name: 'Brave', dir: path.join(SUPPORT, 'BraveSoftware', 'Brave-Browser'), keychain: 'Brave Safe Storage' },
] as const;
type BrowserId = (typeof BROWSERS)[number]['id'];

const bad = (msg: string, statusCode = 400) => Object.assign(new Error(msg), { statusCode });

function browserOf(id: string) {
  if (process.platform !== 'darwin' && !TEST) throw bad('目前只支持在 macOS 上从本机浏览器导入');
  const b = BROWSERS.find((x) => x.id === id);
  if (!b || !existsSync(b.dir)) throw bad('本机没有找到这个浏览器');
  return b;
}

/** 本机装了哪些浏览器、各有哪些用户资料 */
export function listProfiles() {
  if (process.platform !== 'darwin' && !TEST) return [];
  return BROWSERS.filter((b) => existsSync(b.dir)).map((b) => {
    let names: Record<string, string> = {};
    try {
      const state = JSON.parse(readFileSync(path.join(b.dir, 'Local State'), 'utf8'));
      names = Object.fromEntries(Object.entries(state?.profile?.info_cache ?? {}).map(([k, v]: [string, any]) => [k, v?.name ?? k]));
    } catch {
      // 没有 Local State：按目录名列
    }
    const dirs = readdirSync(b.dir).filter((d) => (d === 'Default' || /^Profile \d+$/.test(d)) && cookieFile(b.dir, d));
    return { id: b.id, name: b.name, profiles: dirs.map((d) => ({ id: d, name: names[d] ?? d })) };
  }).filter((b) => b.profiles.length > 0);
}

function cookieFile(dir: string, profile: string) {
  if (!/^(Default|Profile \d+)$/.test(profile)) return null;
  return [path.join(dir, profile, 'Network', 'Cookies'), path.join(dir, profile, 'Cookies')].find((f) => existsSync(f)) ?? null;
}

/** 浏览器开着时数据库被锁：复制一份再读（临时副本用读写模式打开，确保能正常应用 -wal 日志） */
function withDb<T>(file: string, fn: (db: DatabaseSync) => T): T {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'ob-cookies-'));
  try {
    const copy = path.join(tmp, 'Cookies');
    copyFileSync(file, copy);
    for (const ext of ['-wal', '-shm', '-journal']) if (existsSync(file + ext)) copyFileSync(file + ext, copy + ext);
    const db = new DatabaseSync(copy);
    try {
      return fn(db);
    } finally {
      db.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** 粗略的“站点”：example.com、example.com.cn、example.co.uk */
export function siteOf(host: string) {
  const h = host.replace(/^\./, '').toLowerCase();
  const parts = h.split('.');
  if (parts.length <= 2 || /^\d+$/.test(parts.at(-1)!)) return h;
  const two = parts.slice(-2).join('.');
  return /^(com|net|org|gov|edu|co|ac)\.[a-z]{2}$/.test(two) ? parts.slice(-3).join('.') : two;
}

/** 有登录状态的网站（按站点合并） */
export function listSites(browser: string, profile: string) {
  const b = browserOf(browser);
  const file = cookieFile(b.dir, profile);
  if (!file) throw bad('这个用户资料里没有 cookie 数据库');
  const rows = withDb(file, (db) => db.prepare('SELECT host_key AS host, COUNT(*) AS n FROM cookies GROUP BY host_key').all() as { host: string; n: number }[]);
  const sites = new Map<string, number>();
  for (const r of rows) sites.set(siteOf(r.host), (sites.get(siteOf(r.host)) ?? 0) + Number(r.n));
  return [...sites.entries()].map(([site, cookies]) => ({ site, cookies })).sort((a, b) => b.cookies - a.cookies);
}

function keychainPassword(service: string): Promise<string> {
  if (TEST && process.env.OPENBOT_TEST_KEYCHAIN) return Promise.resolve(process.env.OPENBOT_TEST_KEYCHAIN);
  return new Promise((resolve, reject) =>
    execFile('security', ['find-generic-password', '-w', '-s', service], { timeout: 120_000 }, (err, stdout) =>
      err ? reject(bad('没能从钥匙串取到浏览器的解密密钥（需要在弹窗里点「允许」）', 403)) : resolve(stdout.trim()),
    ),
  );
}

/** Chrome 的 v10 加密：AES-128-CBC，密钥由钥匙串里的密码派生；新版本明文前面多 32 字节域名哈希 */
function decryptValue(enc: Uint8Array, key: Buffer, host: string, dbVersion: number): string | null {
  const buf = Buffer.from(enc);
  if (buf.length === 0) return '';
  if (buf.subarray(0, 3).toString() !== 'v10') return null;
  try {
    const d = createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '));
    let out = Buffer.concat([d.update(buf.subarray(3)), d.final()]);
    if (dbVersion >= 24 && out.length >= 32 && out.subarray(0, 32).equals(createHash('sha256').update(host).digest())) out = out.subarray(32);
    return out.toString('utf8');
  } catch {
    return null;
  }
}

export interface PlaywrightCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  url?: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: 'Strict' | 'Lax' | 'None';
}

/** 解密选中网站的 cookie，转成 Playwright 的格式 */
export async function readCookies(browser: string, profile: string, sites: string[]): Promise<{ cookies: PlaywrightCookie[]; skipped: number }> {
  const b = browserOf(browser);
  const file = cookieFile(b.dir, profile);
  if (!file) throw bad('这个用户资料里没有 cookie 数据库');
  const wanted = new Set(sites.map((s) => s.toLowerCase()));
  const rows = withDb(file, (db) => {
    const version = Number((db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as any)?.value ?? 0);
    const stmt = db.prepare('SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite FROM cookies');
    // 过期时间是 1601 年起的微秒，超出普通数字的范围
    stmt.setReadBigInts(true);
    const all = stmt.all() as any[];
    return { version, rows: all.filter((r) => wanted.has(siteOf(r.host_key))) };
  });
  if (!rows.rows.length) return { cookies: [], skipped: 0 };
  const key = pbkdf2Sync(await keychainPassword(b.keychain), 'saltysalt', 1003, 16, 'sha1');
  const cookies: PlaywrightCookie[] = [];
  let skipped = 0;
  const now = Date.now() / 1000;
  for (const r of rows.rows) {
    const value = r.value || decryptValue(r.encrypted_value, key, r.host_key, rows.version);
    if (value === null) {
      skipped++;
      continue;
    }
    // Chrome 的时间：1601 年起的微秒；0 表示会话 cookie
    const expires = BigInt(r.expires_utc) > 0n ? Number(BigInt(r.expires_utc) / 1000000n) - 11644473600 : -1;
    if (expires !== -1 && expires < now) continue;
    const sameSite = ({ 0: 'None', 1: 'Lax', 2: 'Strict' } as const)[Number(r.samesite) as 0 | 1 | 2] ?? 'Lax';
    const isHostPrefix = r.name.startsWith('__Host-');
    const secure = !!r.is_secure || sameSite === 'None' || isHostPrefix || r.name.startsWith('__Secure-');
    const rawPath = r.path || '/';
    const cookiePath = isHostPrefix ? '/' : (rawPath.startsWith('/') ? rawPath : `/${rawPath}`);
    // __Host-* 和不带前导点的 host_key 都是 host-only cookie：Playwright 必须传 url（不传 domain/path），否则 __Host- 会被 Chromium 拒绝
    const isDomainCookie = r.host_key.startsWith('.') && !isHostPrefix;
    const host = r.host_key.replace(/^\./, '');
    cookies.push(
      isDomainCookie
        ? { name: r.name, value, domain: r.host_key, path: cookiePath, expires, httpOnly: !!r.is_httponly, secure, sameSite }
        : { name: r.name, value, url: `${secure ? 'https' : 'http'}://${host}${cookiePath}`, expires, httpOnly: !!r.is_httponly, secure, sameSite },
    );
  }
  return { cookies, skipped };
}

export type { BrowserId };
