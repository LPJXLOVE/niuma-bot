export interface Env {
  DB: D1Database;
  DEVICE: DurableObjectNamespace;
  RELAY_HOST: string;
  USER_DOMAIN: string;
  MAIL_FROM: string;
  DEV_MODE: string;
  RESEND_API_KEY?: string;
  ADMIN_TOKEN?: string;
}

export const now = () => Date.now();
export const isDev = (env: Env) => env.DEV_MODE === '1';

const enc = new TextEncoder();

export function randomHex(bytes: number): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** 子域名：8 位，去掉容易看错的 0/o/1/l */
const HOST_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
export function randomHostname(): string {
  const b = crypto.getRandomValues(new Uint8Array(8));
  return [...b].map((x) => HOST_ALPHABET[x % HOST_ALPHABET.length]).join('');
}
export const HOSTNAME_RE = /^[a-km-np-z2-9]{8}$/;

export function randomCode(): string {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000;
  return String(n).padStart(6, '0');
}

export async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(text));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

export function b64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const s = atob(b64.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function bytesToB64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** 设备签名：Ed25519，公钥是 32 字节原始格式（base64） */
export async function verifyEd25519(publicKeyB64: string, message: string, sigB64: string): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey('raw', b64ToBytes(publicKeyB64), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, b64ToBytes(sigB64), enc.encode(message));
  } catch {
    return false;
  }
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

export const err = (status: number, error: string) => json({ error }, status);

export async function readJson<T = any>(req: Request, maxBytes = 16 * 1024): Promise<T | null> {
  const buf = await req.arrayBuffer();
  if (buf.byteLength > maxBytes) return null;
  try {
    return JSON.parse(new TextDecoder().decode(buf)) as T;
  } catch {
    return null;
  }
}

export function clientIp(req: Request): string {
  return req.headers.get('cf-connecting-ip') || '0.0.0.0';
}

/** 固定窗口限流：窗口内超过 limit 次返回 false */
export async function rateLimit(env: Env, key: string, limit: number, windowMs: number): Promise<boolean> {
  const t = now();
  const start = t - (t % windowMs);
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (key, window_start, count) VALUES (?1, ?2, 1)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE WHEN rate_limits.window_start = ?2 THEN rate_limits.count + 1 ELSE 1 END,
       window_start = ?2
     RETURNING count`,
  ).bind(key, start).first<{ count: number }>();
  return (row?.count ?? 1) <= limit;
}

export function cookie(req: Request, name: string): string | null {
  const raw = req.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

export function maskEmail(email: string): string {
  const [user, domain] = email.split('@');
  return `${user.slice(0, 1)}***@${domain}`;
}
