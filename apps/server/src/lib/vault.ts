import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { and, eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { decrypt, encrypt } from './crypto.js';

const execFileAsync = promisify(execFile);

export interface SecretValue { username?: string; password?: string; value?: string }
type Row = typeof schema.secrets.$inferSelect;

export const SECRET_NAME = /^[A-Z][A-Z0-9_]{1,63}$/;
/** 1Password Secret Reference 格式：op://<vault>/<item>/<field>[/<sub-field>] */
export const OP_REF = /^op:\/\/[^/\s]+\/[^/\s]+(?:\/[^/\s]+)+$/;

export const isOpRef = (s?: string | null): s is string => typeof s === 'string' && OP_REF.test(s.trim());

const OP_CACHE_TTL_MS = 30_000;
const opCache = new Map<string, { value: string; expiresAt: number }>();
const recentResolvedOpValues = new Set<string>();

export function clearOpCache() {
  opCache.clear();
  recentResolvedOpValues.clear();
}

/** 通过本机 1Password CLI (`op read`) 实时读取 op:// 引用，不落库 */
export async function resolveOpRef(ref: string, opts?: { bypassCache?: boolean; command?: string }): Promise<string> {
  const clean = ref.trim();
  if (!isOpRef(clean)) throw new Error(`无效的 1Password 引用格式：${clean}`);
  const now = Date.now();
  if (!opts?.bypassCache) {
    const cached = opCache.get(clean);
    if (cached && cached.expiresAt > now) return cached.value;
  }
  try {
    const { stdout } = await execFileAsync(opts?.command ?? 'op', ['read', clean, '--no-newline'], { timeout: 15_000 });
    const val = stdout;
    if (!opts?.bypassCache) opCache.set(clean, { value: val, expiresAt: now + OP_CACHE_TTL_MS });
    if (val.length >= 4) {
      if (recentResolvedOpValues.size > 200) recentResolvedOpValues.clear();
      recentResolvedOpValues.add(val);
    }
    return val;
  } catch (err: any) {
    const code = err?.code;
    if (code === 'ENOENT') {
      throw new Error('未检测到 1Password CLI（op），请先在运行服务的机器上安装并登录 op');
    }
    const detail = String(err?.stderr ?? err?.message ?? err).trim().split('\n')[0]?.slice(0, 200);
    throw new Error(`读取 1Password 引用 ${clean} 失败${detail ? `：${detail}` : ''}`);
  }
}

/** 测试能否读取 op:// 引用（仅返回脱敏摘要，不返回明文） */
export async function testOpRef(ref: string, opts?: { command?: string }): Promise<{ ok: true; masked: string } | { ok: false; error: string }> {
  try {
    const val = await resolveOpRef(ref, { bypassCache: true, command: opts?.command });
    return { ok: true, masked: mask(val) ?? '***' };
  } catch (err: any) {
    return { ok: false, error: String(err?.message ?? err) };
  }
}

/** 将凭据对象中的 op:// 引用解析为真实值 */
export async function resolveSecretValue(v: SecretValue): Promise<SecretValue> {
  const out: SecretValue = { ...v };
  if (isOpRef(out.username)) out.username = await resolveOpRef(out.username);
  if (isOpRef(out.password)) out.password = await resolveOpRef(out.password);
  if (isOpRef(out.value)) out.value = await resolveOpRef(out.value);
  return out;
}

export const sealSecret = (v: SecretValue) => encrypt(JSON.stringify(v));
export const openSecret = (row: Row): SecretValue => JSON.parse(decrypt(row.valueEnc));

const mask = (s?: string) => (!s ? null : s.length <= 4 ? '***' : `${s.slice(0, 2)}***${s.slice(-2)}`);

/** 给网页 / 模型看的公开信息（不含明文；op:// 路径本身不是明文，可安全展示） */
export function publicSecret(row: Row) {
  const v = openSecret(row);
  const passwordIsOpRef = isOpRef(v.password);
  const valueIsOpRef = isOpRef(v.value);
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    description: row.description,
    domain: row.domain,
    username: isOpRef(v.username) ? v.username : mask(v.username),
    hasPassword: !!v.password,
    hasValue: !!v.value,
    passwordIsOpRef,
    valueIsOpRef,
    passwordRef: passwordIsOpRef ? v.password!.trim() : null,
    valueRef: valueIsOpRef ? v.value!.trim() : null,
    updatedAt: row.updatedAt,
  };
}

export async function getSecret(teamId: string, name: string): Promise<{ row: Row; value: SecretValue } | null> {
  const [row] = await db.select().from(schema.secrets).where(and(eq(schema.secrets.teamId, teamId), eq(schema.secrets.name, name)));
  if (!row) return null;
  return { row, value: await resolveSecretValue(openSecret(row)) };
}

/** 环境变量形式：登录类 → NAME_USERNAME / NAME_PASSWORD；其他 → NAME */
export function secretEnv(name: string, v: SecretValue): Record<string, string> {
  const env: Record<string, string> = {};
  if (v.value) env[name] = v.value;
  if (v.username) env[`${name}_USERNAME`] = v.username;
  if (v.password) env[`${name}_PASSWORD`] = v.password;
  return env;
}

/** 所有需要从输出里抹掉的敏感值（密码、令牌；用户名不算；op:// 引用本身不算，但近期解析出的真实值会被抹掉） */
export async function sensitiveStrings(teamId: string): Promise<string[]> {
  const rows = await db.select().from(schema.secrets).where(eq(schema.secrets.teamId, teamId));
  const literals = rows
    .flatMap((r) => {
      const v = openSecret(r);
      return [v.password, v.value].filter((x): x is string => !!x && !isOpRef(x));
    });
  return [...new Set([...literals, ...recentResolvedOpValues])]
    .filter((x) => x.length >= 4)
    .sort((a, b) => b.length - a.length);
}

/** 递归替换输出中的敏感值 */
export function scrub<T>(value: T, needles: string[]): T {
  if (!needles.length) return value;
  const fix = (s: string) => needles.reduce((acc, n) => (acc.includes(n) ? acc.split(n).join('***') : acc), s);
  const walk = (v: any): any => {
    if (typeof v === 'string') return fix(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object' && !(v instanceof Uint8Array)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value);
}

/** 校验当前浏览器页面 URL 是否属于凭据绑定的适用域名（防止钓鱼页或提示词注入跨站窃密） */
export function domainMatches(allowedDomain: string, pageUrl: string): boolean {
  let host: string;
  try {
    const u = new URL(pageUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    host = u.hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return false;
  }
  const rules = allowedDomain
    .split(/[\s,，;；]+/)
    .map((raw) =>
      raw
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .replace(/\/.*$/, '')
        .replace(/:\d+$/, '')
        .replace(/^\*\./, '')
        .replace(/\.$/, ''),
    )
    .filter(Boolean);
  if (!rules.length) return true;
  return rules.some((d) => host === d || host.endsWith(`.${d}`));
}
