import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { WebSocketServer, type WebSocket } from 'ws';
import { config } from '../config.js';
import { tokenFromCookieHeader, userFromSession } from '../lib/auth.js';
import { newId } from '../lib/id.js';
import {
  listOnlineNodes,
  nodeReqChannel,
  nodeResKey,
  registerNode,
  touchNode,
  unregisterNode,
  type LocalAgentCli,
  type NodeInfo,
} from '../lib/nodes.js';
import { auditReq } from '../lib/audit.js';
import { getPreferExtension, setPreferExtension } from '../agent/tools/browser-backend.js';
import { createRedis, redis } from '../lib/redis.js';
import { requireTeamAdmin, tenant } from '../lib/tenant.js';

const WS_PATH = '/api/nodes/ws';
const PAIR_TTL_SEC = 600;
const sha = (t: string) => createHash('sha256').update(t).digest('hex');
const pairKey = (code: string) => `nodes:pair:${code}`;
const extKey = (hash: string) => `nodes:ext:${hash}`;
const extTeamKey = (teamId: string) => `nodes:ext-team:${teamId}`;
interface ExtGrant { teamId: string; userId: string | null }
/** 给一个扩展发长期令牌：只存哈希，登记到团队名下，管理员可随时撤销 */
async function mintExtensionToken(grant: ExtGrant, name?: string) {
  const token = randomBytes(32).toString('hex');
  const id = sha(token);
  await redis.set(extKey(id), JSON.stringify(grant));
  await redis.hset(extTeamKey(grant.teamId), id, JSON.stringify({ name: String(name || 'Chrome 扩展').slice(0, 60), createdAt: Date.now() }));
  return { token, teamId: grant.teamId };
}

const VALID_AGENTS = new Set<LocalAgentCli>(['codex', 'claude-code', 'antigravity']);

function sanitizeAgents(list: unknown): LocalAgentCli[] {
  if (!Array.isArray(list)) return [];
  return list.filter((x): x is LocalAgentCli => typeof x === 'string' && VALID_AGENTS.has(x as LocalAgentCli));
}

function sanitizeRoots(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 30);
}

/** 桌面端本机节点桥接：查询在线节点 + WebSocket 长连接注册与 RPC 转发 */
export async function nodeRoutes(app: FastifyInstance) {
  app.get('/api/nodes', async (req) => {
    const nodes = await listOnlineNodes(tenant(req).teamId);
    return { nodes };
  });

  // 浏览器扩展配对：网页里生成一次性配对码（10 分钟有效），扩展用它换一个长期令牌；令牌只存哈希，可随时撤销
  // 扩展一旦上线，团队里所有 Bot 的浏览器操作都会落到它所在的 Chrome 上，所以只有管理员能配对和撤销
  app.post('/api/nodes/pair-code', async (req) => {
    requireTeamAdmin(req);
    const t = tenant(req);
    const code = randomBytes(5).toString('hex').toUpperCase();
    await redis.set(pairKey(code), JSON.stringify({ teamId: t.teamId, userId: t.userId } satisfies ExtGrant), 'EX', PAIR_TTL_SEC);
    return { code, expiresInSec: PAIR_TTL_SEC };
  });
  // 免配对码：扩展带着用户在这个 Chrome 里的登录状态来换令牌（需要先申请服务器的主机权限，否则浏览器不会带 cookie）。
  // 防护有三层：只有管理员能做；登录 cookie 是 SameSite=Lax，别的网站发起的 POST 带不上；
  // 再要求 Origin 是 chrome-extension://（网页里的脚本没法伪造这个头），所以网页没法冒充扩展来换令牌。
  app.post<{ Body: { name?: string } | null }>('/api/nodes/extension-token', async (req, reply) => {
    requireTeamAdmin(req);
    if (!String(req.headers.origin ?? '').startsWith('chrome-extension://')) return reply.code(403).send({ error: '这个接口只给 Chrome 扩展用' });
    const t = tenant(req);
    const r = await mintExtensionToken({ teamId: t.teamId, userId: t.userId }, req.body?.name);
    await auditReq(req, { action: 'node.pair', summary: '连接了一个 Chrome 扩展（凭登录状态）' });
    return r;
  });
  app.get('/api/nodes/extensions', async (req) => {
    requireTeamAdmin(req);
    const teamId = tenant(req).teamId;
    const [raw, preferExtension] = await Promise.all([
      redis.hgetall(extTeamKey(teamId)),
      getPreferExtension(teamId),
    ]);
    return {
      extensions: Object.entries(raw).map(([id, v]) => ({ id, ...JSON.parse(v) })),
      preferExtension,
    };
  });
  app.patch<{ Body: { preferExtension?: boolean } }>('/api/nodes/extensions/preference', async (req) => {
    requireTeamAdmin(req);
    const prefer = Boolean(req.body?.preferExtension);
    await setPreferExtension(tenant(req).teamId, prefer);
    await auditReq(req, { action: 'node.preference', summary: prefer ? '开启优先使用 Chrome 扩展' : '恢复优先使用云电脑' });
    return { preferExtension: prefer };
  });
  app.delete<{ Params: { id: string } }>('/api/nodes/extensions/:id', async (req) => {
    requireTeamAdmin(req);
    const t = tenant(req);
    if (!(await redis.hexists(extTeamKey(t.teamId), req.params.id))) return { ok: true };
    await redis.del(extKey(req.params.id));
    await redis.hdel(extTeamKey(t.teamId), req.params.id);
    return { ok: true };
  });
  // 公开接口（见 api.ts 的 PUBLIC）：凭配对码换令牌。配对码一次性，且按 IP 限制尝试次数
  app.post<{ Body: { code?: string; name?: string } }>('/api/nodes/pair/exchange', async (req, reply) => {
    const tries = await redis.incr(`nodes:pair-tries:${req.ip}`);
    if (tries === 1) await redis.expire(`nodes:pair-tries:${req.ip}`, 600);
    if (tries > 10) return reply.code(429).send({ error: '尝试次数过多，请稍后再试' });
    const code = String(req.body?.code ?? '').trim().toUpperCase();
    const grantRaw = code ? await redis.getdel(pairKey(code)) : null;
    if (!grantRaw) return reply.code(400).send({ error: '配对码无效或已过期，请回到网页重新生成' });
    const grant = JSON.parse(grantRaw) as ExtGrant;
    return mintExtensionToken(grant, req.body?.name);
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 5 * 1024 * 1024 });

  app.server.on('upgrade', async (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname !== WS_PATH) return;

    const fail = (code: number, msg: string) => {
      socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };

    // 浏览器扩展：?ext=<配对时拿到的令牌>，只能注册 browser 类型的节点
    const extToken = url.searchParams.get('ext');
    const extRaw = extToken ? await redis.get(extKey(sha(extToken))).catch(() => null) : null;
    const ext = extRaw ? (JSON.parse(extRaw) as ExtGrant) : null;
    if (extToken && !ext) return fail(401, 'Unauthorized');
    const user = ext ? null : await userFromSession(tokenFromCookieHeader(req.headers.cookie)).catch(() => null);
    const tokenOk = !!config.adminToken && (
      req.headers.authorization === `Bearer ${config.adminToken}` ||
      url.searchParams.get('token') === config.adminToken
    );
    if (!ext && !user && !tokenOk) return fail(401, 'Unauthorized');

    const teamId = ext?.teamId ?? user?.teamId ?? ((req.headers['x-openbot-team'] as string) || 'default');
    const userId = ext?.userId ?? user?.id ?? null;

    wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
      const nodeId = newId('node');
      let info: NodeInfo | null = null;
      const sub = createRedis();

      sub.on('message', (_channel, message) => {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: 'req', payload: JSON.parse(message) }));
        }
      });

      const cleanup = async () => {
        sub.disconnect();
        if (info) {
          await unregisterNode(info.teamId, info.id);
          info = null;
        }
      };

      ws.on('message', async (raw) => {
        let msg: any;
        try {
          msg = JSON.parse(String(raw));
        } catch {
          return;
        }

        if (msg.type === 'hello') {
          const now = Date.now();
          info = {
            id: nodeId,
            kind: ext ? 'browser' : 'desktop',
            teamId,
            userId,
            name: String(msg.name || msg.hostname || '我的电脑').slice(0, 80),
            platform: String(msg.platform || 'unknown').slice(0, 32),
            hostname: String(msg.hostname || '').slice(0, 100),
            allowedRoots: sanitizeRoots(msg.allowedRoots),
            allowWrite: Boolean(msg.allowWrite),
            allowShell: Boolean(msg.allowShell),
            allowAgents: Boolean(msg.allowAgents),
            agents: sanitizeAgents(msg.agents),
            connectedAt: now,
            lastSeenAt: now,
          };
          await registerNode(info);
          await sub.subscribe(nodeReqChannel(nodeId));
          ws.send(JSON.stringify({ type: 'welcome', nodeId, teamId }));
          return;
        }

        if (msg.type === 'heartbeat' && info) {
          await touchNode(info);
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
          return;
        }

        if (msg.type === 'capabilities' && info) {
          if (typeof msg.name === 'string' && msg.name.trim()) info.name = msg.name.trim().slice(0, 80);
          if (Array.isArray(msg.allowedRoots)) info.allowedRoots = sanitizeRoots(msg.allowedRoots);
          if (typeof msg.allowWrite === 'boolean') info.allowWrite = msg.allowWrite;
          if (typeof msg.allowShell === 'boolean') info.allowShell = msg.allowShell;
          if (typeof msg.allowAgents === 'boolean') info.allowAgents = msg.allowAgents;
          if (Array.isArray(msg.agents)) info.agents = sanitizeAgents(msg.agents);
          await touchNode(info);
          return;
        }

        if (msg.type === 'res' && typeof msg.callId === 'string') {
          const payload = JSON.stringify({
            ok: Boolean(msg.ok),
            ...(msg.result !== undefined ? { result: msg.result } : {}),
            ...(msg.error ? { error: String(msg.error) } : {}),
          });
          await redis.rpush(nodeResKey(msg.callId), payload);
          await redis.expire(nodeResKey(msg.callId), 60);
        }
      });

      ws.on('close', () => { void cleanup(); });
      ws.on('error', () => { void cleanup(); });
    });
  });
}
