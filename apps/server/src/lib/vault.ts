import { and, eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { decrypt, encrypt } from './crypto.js';

export interface SecretValue { username?: string; password?: string; value?: string }
type Row = typeof schema.secrets.$inferSelect;

export const SECRET_NAME = /^[A-Z][A-Z0-9_]{1,63}$/;

export const sealSecret = (v: SecretValue) => encrypt(JSON.stringify(v));
export const openSecret = (row: Row): SecretValue => JSON.parse(decrypt(row.valueEnc));

const mask = (s?: string) => (!s ? null : s.length <= 4 ? '***' : `${s.slice(0, 2)}***${s.slice(-2)}`);

/** 给网页 / 模型看的公开信息（不含明文） */
export function publicSecret(row: Row) {
  const v = openSecret(row);
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    description: row.description,
    domain: row.domain,
    username: mask(v.username),
    hasPassword: !!v.password,
    hasValue: !!v.value,
    updatedAt: row.updatedAt,
  };
}

export async function getSecret(teamId: string, name: string): Promise<{ row: Row; value: SecretValue } | null> {
  const [row] = await db.select().from(schema.secrets).where(and(eq(schema.secrets.teamId, teamId), eq(schema.secrets.name, name)));
  return row ? { row, value: openSecret(row) } : null;
}

/** 环境变量形式：登录类 → NAME_USERNAME / NAME_PASSWORD；其他 → NAME */
export function secretEnv(name: string, v: SecretValue): Record<string, string> {
  const env: Record<string, string> = {};
  if (v.value) env[name] = v.value;
  if (v.username) env[`${name}_USERNAME`] = v.username;
  if (v.password) env[`${name}_PASSWORD`] = v.password;
  return env;
}

/** 所有需要从输出里抹掉的敏感值（密码、令牌；用户名不算） */
export async function sensitiveStrings(teamId: string): Promise<string[]> {
  const rows = await db.select().from(schema.secrets).where(eq(schema.secrets.teamId, teamId));
  return rows
    .flatMap((r) => {
      const v = openSecret(r);
      return [v.password, v.value];
    })
    .filter((x): x is string => !!x && x.length >= 4)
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
