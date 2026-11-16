/** 流水线：增删改、运行、停止、看运行记录 */
import { and, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { checkCron } from '../lib/cron.js';
import { cancelFactoryRun, getRun, listFactories, listRuns, nextAt, runFactory, saveFactories, type Factory } from '../lib/factories.js';
import { newId } from '../lib/id.js';
import { tenant } from '../lib/tenant.js';

const Body = z.object({
  name: z.string().trim().min(1).max(60),
  steps: z.array(z.object({ botId: z.string().min(1), instruction: z.string().trim().min(1).max(4000) })).min(1).max(10),
  cron: z.string().trim().max(100).nullish(),
  timezone: z.string().max(60).optional(),
  enabled: z.boolean().optional(),
});

async function checkBots(teamId: string, ids: string[]) {
  const rows = await db.select({ id: schema.bots.id }).from(schema.bots).where(and(eq(schema.bots.teamId, teamId), inArray(schema.bots.id, ids)));
  const ok = new Set(rows.map((r) => r.id));
  if (ids.some((id) => !ok.has(id))) throw Object.assign(new Error('步骤里有不在这个团队的 Bot'), { statusCode: 400 });
}

export async function factoryRoutes(app: FastifyInstance) {
  app.get('/api/factories', async (req) => {
    const { teamId } = tenant(req);
    const [list, runs] = await Promise.all([listFactories(teamId), listRuns(teamId, undefined, 30)]);
    return list.map((f) => ({ ...f, lastRun: runs.find((r) => r.factoryId === f.id) ?? null }));
  });

  app.post('/api/factories', async (req) => {
    const { teamId } = tenant(req);
    const b = Body.parse(req.body);
    await checkBots(teamId, b.steps.map((s) => s.botId));
    const timezone = b.timezone ?? 'Asia/Shanghai';
    if (b.cron) checkCron(b.cron, timezone);
    const now = new Date().toISOString();
    const f: Factory = { id: newId('fac'), teamId, name: b.name, steps: b.steps, cron: b.cron || null, timezone, enabled: b.enabled ?? true, nextRunAt: null, createdAt: now, updatedAt: now };
    f.nextRunAt = nextAt(f);
    const list = await listFactories(teamId);
    if (list.length >= 50) throw Object.assign(new Error('最多 50 条流水线'), { statusCode: 400 });
    await saveFactories(teamId, [...list, f]);
    return f;
  });

  app.patch<{ Params: { id: string } }>('/api/factories/:id', async (req, reply) => {
    const { teamId } = tenant(req);
    const b = Body.partial().parse(req.body);
    const list = await listFactories(teamId);
    const f = list.find((x) => x.id === req.params.id);
    if (!f) return reply.code(404).send({ error: '流水线不存在' });
    if (b.steps) await checkBots(teamId, b.steps.map((s) => s.botId));
    Object.assign(f, {
      ...(b.name !== undefined ? { name: b.name } : {}), ...(b.steps ? { steps: b.steps } : {}),
      ...(b.cron !== undefined ? { cron: b.cron || null } : {}), ...(b.timezone ? { timezone: b.timezone } : {}),
      ...(b.enabled !== undefined ? { enabled: b.enabled } : {}), updatedAt: new Date().toISOString(),
    });
    if (f.cron) checkCron(f.cron, f.timezone);
    f.nextRunAt = nextAt(f);
    await saveFactories(teamId, list);
    return f;
  });

  app.delete<{ Params: { id: string } }>('/api/factories/:id', async (req) => {
    const { teamId } = tenant(req);
    await saveFactories(teamId, (await listFactories(teamId)).filter((f) => f.id !== req.params.id));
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
}
