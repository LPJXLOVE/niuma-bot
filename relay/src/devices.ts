/** 设备注册、设备签名鉴权、退出登录、隧道入口 */
import { pairBySecret } from './account.js';
import { b64ToBytes, err, HOSTNAME_RE, json, now, randomHex, randomHostname, readJson, verifyEd25519, type Env } from './util.js';

export const MAX_DEVICES_PER_ACCOUNT = 3;
const SIG_WINDOW = 5 * 60_000;
const DETACHED_KEEP = 30 * 24 * 3600_000;

export const relayStub = (env: Env, hostname: string) => env.DEVICE.get(env.DEVICE.idFromName(hostname));

/** 通知设备的 DO：状态变了（退出、封禁、换设备）就断开隧道 */
export async function tellRelay(env: Env, hostname: string, action: 'detach' | 'suspend' | 'activate', deviceId?: string) {
  await relayStub(env, hostname).fetch(`https://relay.internal/__${action}`, {
    method: 'POST',
    headers: { 'x-relay-hostname': hostname, ...(deviceId ? { 'x-relay-device': deviceId } : {}) },
  });
}

/** POST /api/devices/register {pairSecret, publicKey, name, platform, reuseHostname?} */
export async function registerDevice(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{ pairSecret?: string; publicKey?: string; name?: string; platform?: string; reuseHostname?: string }>(req);
  const p = await pairBySecret(env, body?.pairSecret);
  if (!p || p.status !== 'approved' || !p.account_id || p.expires_at < now()) return err(400, '登录已过期，请重新开启');
  let pk: Uint8Array;
  try {
    pk = b64ToBytes(String(body?.publicKey ?? ''));
  } catch {
    return err(400, '设备公钥不对');
  }
  if (pk.length !== 32) return err(400, '设备公钥不对');
  const accountId = p.account_id;

  const reuse = body?.reuseHostname;
  const reused = reuse
    ? await env.DB.prepare(`SELECT name, device_id, status FROM hostnames WHERE name = ? AND account_id = ?`)
      .bind(reuse, accountId).first<{ name: string; device_id: string | null; status: string }>()
    : null;
  if (reuse && (!reused || reused.status === 'suspended')) return err(400, '这个地址不能沿用');
  // 沿用地址时原来占着它的设备会下线，不算在数量里
  const active = await env.DB.prepare('SELECT COUNT(*) AS n FROM devices WHERE account_id = ? AND revoked_at IS NULL AND id IS NOT ?')
    .bind(accountId, reused?.device_id ?? null).first<{ n: number }>();
  if ((active?.n ?? 0) >= MAX_DEVICES_PER_ACCOUNT) return err(403, `每个账号最多 ${MAX_DEVICES_PER_ACCOUNT} 台电脑，请先在其它电脑上退出`);

  const used = await env.DB.prepare(`UPDATE pairs SET status = 'used' WHERE id = ? AND status = 'approved'`).bind(p.id).run();
  if (!used.meta.changes) return err(400, '登录已过期，请重新开启');

  let hostname: string;
  if (reused) {
    if (reused.device_id) await env.DB.prepare('UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').bind(now(), reused.device_id).run();
    hostname = reused.name;
  } else {
    hostname = '';
    for (let i = 0; i < 5 && !hostname; i++) {
      const cand = randomHostname();
      const r = await env.DB.prepare(`INSERT OR IGNORE INTO hostnames (name, account_id, status, created_at) VALUES (?, ?, 'detached', ?)`)
        .bind(cand, accountId, now()).run();
      if (r.meta.changes) hostname = cand;
    }
    if (!hostname) return err(503, '暂时分配不到地址，请重试');
  }

  const deviceId = `dev_${randomHex(10)}`;
  const name = String(body?.name || p.device_name).slice(0, 60);
  const platform = String(body?.platform || p.platform).slice(0, 20);
  await env.DB.batch([
    env.DB.prepare('INSERT INTO devices (id, account_id, public_key, name, platform, hostname, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(deviceId, accountId, String(body!.publicKey), name, platform, hostname, now()),
    env.DB.prepare(`UPDATE hostnames SET device_id = ?, status = 'active', detached_at = NULL WHERE name = ?`).bind(deviceId, hostname),
  ]);
  await tellRelay(env, hostname, 'activate', deviceId);
  return json({ deviceId, hostname, publicUrl: publicUrl(env, hostname) });
}

export const publicUrl = (env: Env, hostname: string) => `https://${hostname}.${env.USER_DOMAIN}`;

interface DeviceRow { id: string; account_id: string; public_key: string; hostname: string; revoked_at: number | null }

/**
 * 设备签名：对 `niuma-relay\n<用途>\n<deviceId>\n<ts>\n<nonce>` 签名。
 * 用途区分隧道和普通接口，防止拿一个签名去做另一件事；nonce 只能用一次。
 */
export async function verifyDevice(env: Env, purpose: string, deviceId: string, ts: string, nonce: string, sig: string): Promise<DeviceRow | null> {
  if (!/^dev_[0-9a-f]{20}$/.test(deviceId) || !/^[0-9a-f]{32}$/.test(nonce) || !/^\d{10,16}$/.test(ts)) return null;
  if (Math.abs(now() - Number(ts)) > SIG_WINDOW) return null;
  const d = await env.DB.prepare('SELECT id, account_id, public_key, hostname, revoked_at FROM devices WHERE id = ?').bind(deviceId).first<DeviceRow>();
  if (!d || d.revoked_at) return null;
  if (!(await verifyEd25519(d.public_key, `niuma-relay\n${purpose}\n${deviceId}\n${ts}\n${nonce}`, sig))) return null;
  await env.DB.prepare('DELETE FROM nonces WHERE expires_at < ?').bind(now()).run();
  const r = await env.DB.prepare('INSERT OR IGNORE INTO nonces (nonce, expires_at) VALUES (?, ?)').bind(nonce, now() + 2 * SIG_WINDOW).run();
  if (!r.meta.changes) return null;
  return d;
}

function signedHeaders(req: Request) {
  const h = req.headers;
  return [h.get('x-relay-device') ?? '', h.get('x-relay-ts') ?? '', h.get('x-relay-nonce') ?? '', h.get('x-relay-sig') ?? ''] as const;
}

/** POST /api/devices/self/logout —— 退出登录：设备作废，地址留给账号 30 天，期间重新登录可以沿用 */
export async function logoutDevice(req: Request, env: Env): Promise<Response> {
  const d = await verifyDevice(env, 'logout', ...signedHeaders(req));
  if (!d) return err(401, '设备签名不对');
  await env.DB.batch([
    env.DB.prepare('UPDATE devices SET revoked_at = ? WHERE id = ?').bind(now(), d.id),
    env.DB.prepare(`UPDATE hostnames SET device_id = NULL, status = 'detached', detached_at = ? WHERE name = ? AND device_id = ? AND status = 'active'`)
      .bind(now(), d.hostname, d.id),
  ]);
  await tellRelay(env, d.hostname, 'detach', d.id);
  return json({ ok: true });
}

/** GET /tunnel?device=&ts=&nonce=&sig= —— WebSocket 升级，验签后交给这个地址的 DO */
export async function openTunnel(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return err(426, '需要 WebSocket');
  const q = url.searchParams;
  const d = await verifyDevice(env, 'tunnel', q.get('device') ?? '', q.get('ts') ?? '', q.get('nonce') ?? '', q.get('sig') ?? '');
  if (!d) return err(401, '设备签名不对');
  const h = await env.DB.prepare('SELECT status, device_id FROM hostnames WHERE name = ?').bind(d.hostname).first<{ status: string; device_id: string }>();
  if (!h || h.device_id !== d.id) return err(401, '设备已移除');
  if (h.status === 'suspended') return err(451, '这个地址已被停用');
  await env.DB.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').bind(now(), d.id).run();
  const headers = new Headers(req.headers);
  headers.set('x-relay-hostname', d.hostname);
  headers.set('x-relay-device', d.id);
  headers.set('x-relay-public-url', publicUrl(env, d.hostname));
  return relayStub(env, d.hostname).fetch(new Request('https://relay.internal/__tunnel', { headers }));
}

/** 定期清理：退出超过 30 天的地址释放 */
export async function cleanup(env: Env) {
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM hostnames WHERE status = 'detached' AND detached_at IS NOT NULL AND detached_at < ?`).bind(now() - DETACHED_KEEP),
    env.DB.prepare('DELETE FROM pairs WHERE expires_at < ?').bind(now() - 3600_000),
    env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now()),
    env.DB.prepare('DELETE FROM login_codes WHERE expires_at < ?').bind(now()),
    env.DB.prepare('DELETE FROM nonces WHERE expires_at < ?').bind(now()),
  ]);
}

export const validHostname = (s: string) => HOSTNAME_RE.test(s);
