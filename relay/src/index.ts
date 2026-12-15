/**
 * Niuma Relay 入口 Worker。
 * - RELAY_HOST：登录页、账号与设备接口、隧道入口
 * - <子域名>.USER_DOMAIN：只放行 POST /api/webhooks/routines/<id>，转给这个地址的 DO
 */
import { approvePair, getPair, pollPair, sessionAccount, startLogin, startPair, verifyLogin } from './account.js';
import { type HookPayload } from './device-relay.js';
import { cleanup, logoutDevice, openTunnel, registerDevice, relayStub, tellRelay, validHostname } from './devices.js';
import { loginPage } from './pages.js';
import { bytesToB64, clientIp, err, isDev, json, randomHex, type Env } from './util.js';

export { DeviceRelay } from './device-relay.js';

const ROUTINE_HOOK_RE = /^\/api\/webhooks\/routines\/[A-Za-z0-9_-]{1,100}$/;
const MARKET_HOOK_RE = /^\/api\/webhooks\/market\/(orders|ping)$/;
const BODY_MAX = 1024 * 1024;
/** 转给本机的请求头：去掉 Cookie、Cloudflare 内部头、代理头（由中转重新设置） */
const DROP_HEADERS = /^(host|cookie|connection|content-length|transfer-encoding|upgrade|keep-alive|te|trailer|proxy-.*|forwarded|x-forwarded-.*|x-real-ip|cf-.*|cdn-loop|x-relay-.*)$/i;

async function handleWebhook(req: Request, env: Env, hostname: string, path: string, search: string): Promise<Response> {
  if (!validHostname(hostname)) return err(404, 'not found');
  if (req.method !== 'POST' || (!ROUTINE_HOOK_RE.test(path) && !MARKET_HOOK_RE.test(path))) return err(404, 'not found');
  const len = Number(req.headers.get('content-length') ?? 0);
  if (len > BODY_MAX) return err(413, '请求体超过 1MB');
  const body = new Uint8Array(await req.arrayBuffer());
  if (body.length > BODY_MAX) return err(413, '请求体超过 1MB');

  const headers: Record<string, string> = {};
  req.headers.forEach((v, k) => {
    if (!DROP_HEADERS.test(k)) headers[k] = v.slice(0, 4096);
  });
  // 用真实访客 IP 覆盖，不能追加：本机服务器信任代理头，登录和鉴权限流按它算
  headers['x-forwarded-for'] = clientIp(req);
  headers['x-forwarded-proto'] = 'https';
  headers['x-forwarded-host'] = `${hostname}.${env.USER_DOMAIN}`;
  const id = `rd_${randomHex(12)}`;
  // 补发时编号不变，本机按它去重（apps/server/src/lib/webhook-dedup-rules.ts）
  headers['x-relay-delivery-id'] = id;

  const payload: HookPayload = { id, method: 'POST', path: path + search, headers, bodyB64: bytesToB64(body) };
  return relayStub(env, hostname).fetch('https://relay.internal/__hook', { method: 'POST', body: JSON.stringify(payload) });
}

async function handleRelayHost(req: Request, env: Env, url: URL): Promise<Response> {
  const p = url.pathname;
  const m = req.method;
  if (p === '/health') return json({ ok: true });
  if (p === '/login' && m === 'GET') return loginPage();
  if (p === '/tunnel') return openTunnel(req, env, url);
  if (p === '/api/auth/start' && m === 'POST') return startLogin(req, env);
  if (p === '/api/auth/verify' && m === 'POST') return verifyLogin(req, env);
  if (p === '/api/me' && m === 'GET') {
    const acc = await sessionAccount(req, env);
    return acc ? json({ email: acc.email }) : err(401, '未登录');
  }
  if (p === '/api/pair/start' && m === 'POST') return startPair(req, env, url.origin);
  if (p === '/api/pair/poll' && m === 'POST') return pollPair(req, env);
  const pm = p.match(/^\/api\/pair\/([0-9a-f]{24})(\/approve)?$/);
  if (pm && m === 'GET' && !pm[2]) return getPair(env, pm[1]);
  if (pm && m === 'POST' && pm[2]) return approvePair(req, env, pm[1]);
  if (p === '/api/devices/register' && m === 'POST') return registerDevice(req, env);
  if (p === '/api/devices/self/logout' && m === 'POST') return logoutDevice(req, env);
  if (p === '/api/admin/suspend' && m === 'POST') {
    if (!env.ADMIN_TOKEN || req.headers.get('authorization') !== `Bearer ${env.ADMIN_TOKEN}`) return err(401, 'unauthorized');
    const { hostname } = (await req.json()) as { hostname?: string };
    if (!hostname || !validHostname(hostname)) return err(400, 'hostname');
    await env.DB.prepare(`UPDATE hostnames SET status = 'suspended' WHERE name = ?`).bind(hostname).run();
    await tellRelay(env, hostname, 'suspend');
    return json({ ok: true });
  }
  return err(404, 'not found');
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const host = url.hostname.toLowerCase();
    try {
      // 本地开发：/__h/<子域名>/... 代替真实子域名
      if (isDev(env)) {
        const dm = url.pathname.match(/^\/__h\/([a-z0-9]+)(\/.*)$/);
        if (dm) return await handleWebhook(req, env, dm[1], dm[2], url.search);
      }
      if (host === env.RELAY_HOST) return await handleRelayHost(req, env, url);
      const suffix = `.${env.USER_DOMAIN}`;
      if (host.endsWith(suffix)) return await handleWebhook(req, env, host.slice(0, -suffix.length), url.pathname, url.search);
      return err(404, 'not found');
    } catch (e: any) {
      console.error('[relay]', e?.stack ?? e);
      return err(500, '服务出错，请稍后再试');
    }
  },

  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    await cleanup(env);
  },
} satisfies ExportedHandler<Env>;
