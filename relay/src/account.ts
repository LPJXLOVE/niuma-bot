/** Niuma 账号：邮箱验证码登录、网页会话、桌面端配对 */
import { clientIp, cookie, err, isDev, json, maskEmail, now, randomCode, randomHex, rateLimit, readJson, sha256Hex, type Env } from './util.js';

const CODE_TTL = 10 * 60_000;
const CODE_MAX_ATTEMPTS = 5;
const RESEND_COOLDOWN = 60_000;
const SESSION_TTL = 30 * 24 * 3600_000;
const PAIR_TTL = 15 * 60_000;
export const SESSION_COOKIE = 'nr_session';

const EMAIL_RE = /^[^\s@]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,}$/;
/** 常见一次性邮箱（不求全，挡住最常见的） */
const DISPOSABLE = new Set([
  'mailinator.com', 'guerrillamail.com', 'guerrillamail.info', 'sharklasers.com', '10minutemail.com', 'temp-mail.org',
  'tempmail.com', 'yopmail.com', 'trashmail.com', 'getnada.com', 'dispostable.com', 'maildrop.cc', 'mohmal.com',
  'throwawaymail.com', 'fakeinbox.com', 'mintemail.com', 'emailondeck.com', 'tempail.com', 'moakt.com', 'mail.tm',
]);

export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const email = raw.trim().toLowerCase();
  return EMAIL_RE.test(email) ? email : null;
}

async function sendCodeMail(env: Env, email: string, code: string): Promise<boolean> {
  if (isDev(env)) {
    console.log(`[dev] 验证码 ${email}: ${code}`);
    return true;
  }
  if (!env.RESEND_API_KEY) return false;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      from: env.MAIL_FROM,
      to: [email],
      subject: `NiumaBot 验证码：${code}`,
      text: `${code}\n\n10 分钟内有效。不是你本人操作，请忽略。`,
    }),
  });
  return res.ok;
}

/** POST /api/auth/start {email} */
export async function startLogin(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{ email?: string }>(req);
  const email = normalizeEmail(body?.email);
  if (!email) return err(400, '邮箱格式不对');
  if (DISPOSABLE.has(email.split('@')[1])) return err(400, '请使用常用邮箱');
  const ip = clientIp(req);
  if (!(await rateLimit(env, `send-ip:${ip}`, 20, 3600_000))) return err(429, '请求太频繁，请稍后再试');
  if (!(await rateLimit(env, `send-email:${email}`, 5, 3600_000))) return err(429, '请求太频繁，请稍后再试');
  const prev = await env.DB.prepare('SELECT sent_at FROM login_codes WHERE email = ?').bind(email).first<{ sent_at: number }>();
  if (prev && now() - prev.sent_at < RESEND_COOLDOWN) return err(429, '请 60 秒后再试');

  const code = randomCode();
  await env.DB.prepare(
    `INSERT INTO login_codes (email, code_hash, expires_at, attempts, sent_at) VALUES (?1, ?2, ?3, 0, ?4)
     ON CONFLICT(email) DO UPDATE SET code_hash = ?2, expires_at = ?3, attempts = 0, sent_at = ?4`,
  ).bind(email, await sha256Hex(`${email}:${code}`), now() + CODE_TTL, now()).run();
  if (!(await sendCodeMail(env, email, code))) return err(502, '验证码发送失败，请稍后再试');
  return json({ ok: true, sentTo: maskEmail(email) });
}

/** POST /api/auth/verify {email, code} → 设置会话 Cookie */
export async function verifyLogin(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{ email?: string; code?: string }>(req);
  const email = normalizeEmail(body?.email);
  const code = String(body?.code ?? '').trim();
  if (!email || !/^\d{6}$/.test(code)) return err(400, '验证码不对');
  const row = await env.DB.prepare('SELECT code_hash, expires_at, attempts FROM login_codes WHERE email = ?')
    .bind(email).first<{ code_hash: string; expires_at: number; attempts: number }>();
  if (!row || row.expires_at < now() || row.attempts >= CODE_MAX_ATTEMPTS) return err(400, '验证码已失效，请重新获取');
  if (row.code_hash !== (await sha256Hex(`${email}:${code}`))) {
    await env.DB.prepare('UPDATE login_codes SET attempts = attempts + 1 WHERE email = ?').bind(email).run();
    return err(400, '验证码不对');
  }
  await env.DB.prepare('DELETE FROM login_codes WHERE email = ?').bind(email).run();

  let account = await env.DB.prepare('SELECT id, status FROM accounts WHERE email = ?').bind(email).first<{ id: string; status: string }>();
  if (!account) {
    const ip = clientIp(req);
    if (!(await rateLimit(env, `signup-ip:${ip}`, 5, 3600_000))) return err(429, '这个网络注册太频繁，请稍后再试');
    account = { id: `acc_${randomHex(10)}`, status: 'active' };
    await env.DB.prepare('INSERT INTO accounts (id, email, status, created_ip, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(account.id, email, 'active', ip, now(), now()).run();
  } else {
    if (account.status !== 'active') return err(403, '账号已停用');
    await env.DB.prepare('UPDATE accounts SET last_login_at = ? WHERE id = ?').bind(now(), account.id).run();
  }
  const token = randomHex(32);
  await env.DB.prepare('INSERT INTO sessions (token_hash, account_id, expires_at) VALUES (?, ?, ?)')
    .bind(await sha256Hex(token), account.id, now() + SESSION_TTL).run();
  const secure = isDev(env) ? '' : ' Secure;';
  return json({ ok: true }, 200, {
    'set-cookie': `${SESSION_COOKIE}=${token}; Path=/; HttpOnly;${secure} SameSite=Lax; Max-Age=${SESSION_TTL / 1000}`,
  });
}

export async function sessionAccount(req: Request, env: Env): Promise<{ id: string; email: string } | null> {
  const token = cookie(req, SESSION_COOKIE);
  if (!token) return null;
  return await env.DB.prepare(
    `SELECT a.id, a.email FROM sessions s JOIN accounts a ON a.id = s.account_id
     WHERE s.token_hash = ? AND s.expires_at > ? AND a.status = 'active'`,
  ).bind(await sha256Hex(token), now()).first<{ id: string; email: string }>();
}

/** POST /api/pair/start {name, platform} —— 桌面端调用，拿到 secret 和登录页地址 */
export async function startPair(req: Request, env: Env, origin: string): Promise<Response> {
  const body = await readJson<{ name?: string; platform?: string }>(req);
  if (!(await rateLimit(env, `pair-ip:${clientIp(req)}`, 30, 3600_000))) return err(429, '请求太频繁，请稍后再试');
  const id = randomHex(12);
  const secret = randomHex(32);
  const name = String(body?.name || '我的电脑').slice(0, 60);
  const platform = String(body?.platform || 'unknown').slice(0, 20);
  await env.DB.prepare('INSERT INTO pairs (id, secret_hash, device_name, platform, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(id, await sha256Hex(secret), name, platform, 'pending', now(), now() + PAIR_TTL).run();
  return json({ pairId: id, pairSecret: secret, loginUrl: `${origin}/login?pair=${id}`, expiresIn: PAIR_TTL / 1000 });
}

/** GET /api/pair/:id —— 登录页显示要授权的电脑 */
export async function getPair(env: Env, id: string): Promise<Response> {
  const p = await env.DB.prepare('SELECT device_name, platform, status, expires_at FROM pairs WHERE id = ?')
    .bind(id).first<{ device_name: string; platform: string; status: string; expires_at: number }>();
  if (!p || p.expires_at < now()) return err(404, '登录链接已过期，请回到 NiumaBot 重新开启');
  return json({ deviceName: p.device_name, platform: p.platform, status: p.status });
}

/** POST /api/pair/:id/approve —— 用户已登录，批准这台电脑 */
export async function approvePair(req: Request, env: Env, id: string): Promise<Response> {
  const acc = await sessionAccount(req, env);
  if (!acc) return err(401, '请先登录');
  const r = await env.DB.prepare(`UPDATE pairs SET status = 'approved', account_id = ? WHERE id = ? AND status = 'pending' AND expires_at > ?`)
    .bind(acc.id, id, now()).run();
  if (!r.meta.changes) return err(404, '登录链接已过期，请回到 NiumaBot 重新开启');
  return json({ ok: true });
}

export async function pairBySecret(env: Env, secret: unknown) {
  if (typeof secret !== 'string' || !/^[0-9a-f]{64}$/.test(secret)) return null;
  return await env.DB.prepare('SELECT id, status, account_id, device_name, platform, expires_at FROM pairs WHERE secret_hash = ?')
    .bind(await sha256Hex(secret))
    .first<{ id: string; status: string; account_id: string | null; device_name: string; platform: string; expires_at: number }>();
}

/** POST /api/pair/poll {pairSecret} —— 桌面端轮询；批准后返回账号下可以沿用的地址 */
export async function pollPair(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{ pairSecret?: string }>(req);
  const p = await pairBySecret(env, body?.pairSecret);
  if (!p || p.status === 'used') return err(404, '配对不存在');
  if (p.expires_at < now()) return json({ status: 'expired' });
  if (p.status !== 'approved' || !p.account_id) return json({ status: 'pending' });
  const acc = await env.DB.prepare('SELECT email FROM accounts WHERE id = ?').bind(p.account_id).first<{ email: string }>();
  const { results } = await env.DB.prepare(
    `SELECT h.name, h.status, d.name AS device_name FROM hostnames h LEFT JOIN devices d ON d.id = h.device_id
     WHERE h.account_id = ? AND h.status IN ('active', 'detached') ORDER BY h.created_at DESC`,
  ).bind(p.account_id).all<{ name: string; status: string; device_name: string | null }>();
  return json({
    status: 'approved',
    email: acc ? maskEmail(acc.email) : '',
    hostnames: results.map((h) => ({ name: h.name, inUseBy: h.status === 'active' ? h.device_name : null })),
  });
}
