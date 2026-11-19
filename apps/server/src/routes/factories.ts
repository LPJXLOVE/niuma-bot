/** 流水线：增删改、运行、停止、看运行记录 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { cancelFactoryRun, createFactory, deleteFactory, getRun, listFactories, listRuns, resumeFactoryRun, runFactory, updateFactory } from '../lib/factories.js';
import { tenant } from '../lib/tenant.js';

const Body = z.object({
  name: z.string().trim().min(1).max(60),
  steps: z.array(z.object({ botId: z.string().min(1), instruction: z.string().trim().min(1).max(4000) })).min(1).max(10),
  cron: z.string().trim().max(100).nullish(),
  timezone: z.string().max(60).optional(),
  enabled: z.boolean().optional(),
});

export async function factoryRoutes(app: FastifyInstance) {
  app.get('/api/factories', async (req) => {
    const { teamId } = tenant(req);
    const [list, runs] = await Promise.all([listFactories(teamId), listRuns(teamId, undefined, 30)]);
    return list.map((f) => ({ ...f, lastRun: runs.find((r) => r.factoryId === f.id) ?? null }));
  });

  app.post('/api/factories', async (req) => createFactory(tenant(req).teamId, Body.parse(req.body)));

  app.patch<{ Params: { id: string } }>('/api/factories/:id', async (req) => updateFactory(tenant(req).teamId, req.params.id, Body.partial().parse(req.body)));

  app.delete<{ Params: { id: string } }>('/api/factories/:id', async (req) => {
    await deleteFactory(tenant(req).teamId, req.params.id);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/factories/:id/run', async (req) => {
    const { teamId } = tenant(req);
    const { input } = z.object({ input: z.string().max(20_000).optional() }).parse(req.body ?? {});
    return runFactory(teamId, req.params.id, input ?? '', 'manual');
  });

  app.get<{ Params: { id: string } }>('/api/factories/:id/runs', async (req) => listRuns(tenant(req).teamId, req.params.id, 20));

  app.post<{ Params: { id: string } }>('/api/factory-runs/:id/cancel', async (req, reply) => {
    const run = await getRun(req.params.id);
    if (!run || run.teamId !== tenant(req).teamId) return reply.code(404).send({ error: '运行记录不存在' });
    return cancelFactoryRun(run);
  });

  app.post<{ Params: { id: string } }>('/api/factory-runs/:id/resume', async (req) => {
    return resumeFactoryRun(tenant(req).teamId, req.params.id);
  });
}
