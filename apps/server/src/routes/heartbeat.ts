import type { FastifyInstance } from 'fastify';
import { auditReq } from '../lib/audit.js';
import { DEFAULT_CHECKLIST, fireHeartbeat, getHeartbeat, heartbeatPatch, setHeartbeat } from '../lib/heartbeat.js';
import { heartbeatQueue } from '../queue/index.js';
import { botOf } from '../lib/tenant.js';

export async function heartbeatRoutes(app: FastifyInstance) {
  const view = async (botId: string) => {
    const { config, state } = await getHeartbeat(botId);
    const next = config.enabled ? await heartbeatQueue.getJobScheduler(`hb-${botId}`).catch(() => null) : null;
    return { config, state, defaultChecklist: DEFAULT_CHECKLIST, nextAt: next?.next ? new Date(next.next).toISOString() : null };
  };

  app.get<{ Params: { id: string } }>('/api/bots/:id/heartbeat', async (req) => {
    await botOf(req, req.params.id);
    return view(req.params.id);
  });

  app.put<{ Params: { id: string } }>('/api/bots/:id/heartbeat', async (req) => {
    const bot = await botOf(req, req.params.id);
    const patch = heartbeatPatch.parse(req.body);
    const before = (await getHeartbeat(bot.id)).config;
    const next = await setHeartbeat(bot.id, patch);
    if (patch.enabled !== undefined && patch.enabled !== before.enabled) {
      await auditReq(req, { action: 'heartbeat.update', target: { type: 'bot', id: bot.id }, summary: `${next.enabled ? '开启' : '关闭'}「${bot.name}」的心跳（每 ${next.everyMinutes} 分钟）` });
    }
    return view(bot.id);
  });

  /** 立即巡检一次（测试用，会执行真实操作；不看开关和活跃时段） */
  app.post<{ Params: { id: string } }>('/api/bots/:id/heartbeat/run', async (req, reply) => {
    const bot = await botOf(req, req.params.id);
    const r = await fireHeartbeat(bot.id, { force: true });
    if (!r.started) return reply.code(409).send({ error: r.reason ?? '没能开始心跳' });
    return r;
  });
}
