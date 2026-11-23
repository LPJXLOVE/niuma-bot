import { newId } from './id.js';
import { createRedis, redis } from './redis.js';

export type LocalAgentCli = 'codex' | 'claude-code' | 'antigravity';

export interface NodeInfo {
  id: string;
  /** desktop = 桌面端本机节点；browser = 浏览器扩展（只提供 browser 方法） */
  kind?: 'desktop' | 'browser';
  teamId: string;
  userId: string | null;
  name: string;
  platform: string;
  hostname: string;
  allowedRoots: string[];
  allowWrite: boolean;
  allowShell: boolean;
  allowAgents: boolean;
  agents: LocalAgentCli[];
  connectedAt: number;
  lastSeenAt: number;
}

export interface NodeRpcRequest {
  callId: string;
  method: 'list_files' | 'read_file' | 'write_file' | 'bash' | 'agent_task' | 'browser';
  params: Record<string, unknown>;
}

export interface NodeRpcResponse {
  ok: boolean;
  result?: unknown;
  error?: string;
}

const NODE_TTL_SEC = 45;
export const teamNodesKey = (teamId: string) => `nodes:team:${teamId}`;
export const nodeAliveKey = (nodeId: string) => `nodes:alive:${nodeId}`;
export const nodeReqChannel = (nodeId: string) => `node:req:${nodeId}`;
export const nodeResKey = (callId: string) => `node:res:${callId}`;

export async function registerNode(info: NodeInfo): Promise<void> {
  await redis.hset(teamNodesKey(info.teamId), info.id, JSON.stringify(info));
  await redis.set(nodeAliveKey(info.id), info.teamId, 'EX', NODE_TTL_SEC);
}

export async function touchNode(info: NodeInfo): Promise<void> {
  info.lastSeenAt = Date.now();
  await redis.hset(teamNodesKey(info.teamId), info.id, JSON.stringify(info));
  await redis.set(nodeAliveKey(info.id), info.teamId, 'EX', NODE_TTL_SEC);
}

export async function unregisterNode(teamId: string, nodeId: string): Promise<void> {
  await redis.hdel(teamNodesKey(teamId), nodeId).catch(() => {});
  await redis.del(nodeAliveKey(nodeId)).catch(() => {});
}

export async function listOnlineNodes(teamId: string): Promise<NodeInfo[]> {
  try {
    const raw = await redis.hgetall(teamNodesKey(teamId));
    const entries = Object.entries(raw);
    if (!entries.length) return [];
    const alive = await Promise.all(entries.map(([id]) => redis.exists(nodeAliveKey(id))));
    const online: NodeInfo[] = [];
    const staleIds: string[] = [];
    for (let i = 0; i < entries.length; i++) {
      const [id, json] = entries[i];
      if (!alive[i]) {
        staleIds.push(id);
        continue;
      }
      try {
        online.push(JSON.parse(json) as NodeInfo);
      } catch {
        staleIds.push(id);
      }
    }
    if (staleIds.length) {
      await redis.hdel(teamNodesKey(teamId), ...staleIds).catch(() => {});
    }
    return online.sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  } catch {
    return [];
  }
}

export async function callNode(
  teamId: string,
  nodeId: string | undefined,
  method: NodeRpcRequest['method'],
  params: Record<string, unknown>,
  timeoutMs = 60_000,
  kind: 'desktop' | 'browser' = method === 'browser' ? 'browser' : 'desktop',
): Promise<NodeRpcResponse> {
  const nodes = (await listOnlineNodes(teamId)).filter((n) => (n.kind ?? 'desktop') === kind);
  if (!nodes.length) {
    return { ok: false, error: kind === 'browser' ? 'Chrome 扩展不在线。请告诉用户打开 Chrome，并确认 Niuma Bot 扩展显示「已连接」。' : '当前团队没有在线的 Niuma Bot 桌面端本机节点' };
  }
  const target = nodeId ? nodes.find((n) => n.id === nodeId) : nodes[0];
  if (!target) {
    return { ok: false, error: `找不到在线节点 ${nodeId}，请先调用 local_list_nodes 查看可用节点` };
  }

  const callId = newId('ncall');
  const reqPayload: NodeRpcRequest = { callId, method, params };
  const sub = createRedis();
  try {
    const subscribers = await redis.publish(nodeReqChannel(target.id), JSON.stringify(reqPayload));
    if (subscribers === 0) {
      return { ok: false, error: `节点「${target.name}」已离线，请确认桌面端处于连接状态` };
    }
    const res = await sub.blpop(nodeResKey(callId), Math.max(5, Math.ceil(timeoutMs / 1000)));
    if (!res) {
      return { ok: false, error: `调用本机节点「${target.name}」超时（${Math.round(timeoutMs / 1000)}s）` };
    }
    return JSON.parse(res[1]) as NodeRpcResponse;
  } catch (err: any) {
    return { ok: false, error: err?.message ?? '调用本机节点失败' };
  } finally {
    sub.disconnect();
  }
}

/** 团队里是否有在线的浏览器扩展 */
export async function hasBrowserNode(teamId: string): Promise<boolean> {
  return (await listOnlineNodes(teamId)).some((n) => n.kind === 'browser');
}
