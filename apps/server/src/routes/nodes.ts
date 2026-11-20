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
import { createRedis, redis } from '../lib/redis.js';
import { tenant } from '../lib/tenant.js';

const WS_PATH = '/api/nodes/ws';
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

  const wss = new WebSocketServer({ noServer: true, maxPayload: 5 * 1024 * 1024 });

  app.server.on('upgrade', async (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname !== WS_PATH) return;

    const fail = (code: number, msg: string) => {
      socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };

    const user = await userFromSession(tokenFromCookieHeader(req.headers.cookie)).catch(() => null);
    const tokenOk = !!config.adminToken && (
      req.headers.authorization === `Bearer ${config.adminToken}` ||
      url.searchParams.get('token') === config.adminToken
    );
    if (!user && !tokenOk) return fail(401, 'Unauthorized');

    const teamId = user?.teamId ?? ((req.headers['x-openbot-team'] as string) || 'default');
    const userId = user?.id ?? null;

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
