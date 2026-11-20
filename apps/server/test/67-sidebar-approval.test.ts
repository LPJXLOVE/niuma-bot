import './unit-env.js';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { eq } from 'drizzle-orm';
import { db, pool, schema } from '../src/db/index.js';
import { botRoutes } from '../src/routes/bots.js';
import { decideApproval } from '../src/lib/approvals.js';
import { redis, createRedis } from '../src/lib/redis.js';
import { teamChannel } from '../src/lib/notify.js';
import { approvalChannel } from '../src/lib/events.js';
import { connection, runQueue, routineQueue, deliveryQueue, mailQueue } from '../src/queue/index.js';

it('审批决定即时广播到侧栏；worker 尚未恢复时不再显示待批准，保留其他待审批任务', async () => {
  const id = randomUUID();
  const teamId = `approval-team-${id}`, botId = `bot-${id}`, conversationId = `conv-${id}`, runId = `run-${id}`, approvalId = `apr-${id}`;
  const app = Fastify();
  const subscriber = createRedis();
  app.addHook('preHandler', async (req) => { (req as any).tenant = { teamId, teamRole: 'owner', userId: null }; });
  await app.register(botRoutes);
  await db.insert(schema.teams).values({ id: teamId, name: 'Sidebar Test' });
  await db.insert(schema.bots).values({ id: botId, teamId, name: 'Approval Bot' });
  await db.insert(schema.conversations).values({ id: conversationId, botId });
  await db.insert(schema.runs).values({ id: runId, botId, conversationId, trigger: 'user', status: 'waiting_approval' });
  const [approval] = await db.insert(schema.approvals).values({ id: approvalId, runId, botId, conversationId, toolName: 'browser_upload', input: {} }).returning();
  const overview = async () => {
    const r = await app.inject({ method: 'GET', url: '/api/bots/overview' });
    assert.equal(r.statusCode, 200);
    return r.json()[0];
  };
  try {
    assert.equal((await overview()).waiting, true);
    await subscriber.subscribe(teamChannel(teamId));
    let timer: ReturnType<typeof setTimeout>;
    const changed = new Promise<any>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('未收到团队状态更新')), 3000);
      subscriber.once('message', (_channel, message) => { clearTimeout(timer); resolve(JSON.parse(message)); });
    });
    await decideApproval(approval, 'approve', { type: 'system', name: 'Test' }, teamId);
    assert.equal((await changed).type, 'bots-changed');
    const current = await overview();
    assert.equal(current.waiting, false);
    assert.equal(current.busy, true);
    const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));
    assert.equal(run.status, 'waiting_approval', '模拟 worker 尚未收到唤醒');
    await db.insert(schema.approvals).values({ id: `${approvalId}-other`, runId, botId, conversationId, toolName: 'bash', input: {} });
    assert.equal((await overview()).waiting, true, '另一个审批仍待处理时保留提醒');
    await db.update(schema.runs).set({ status: 'cancelled' }).where(eq(schema.runs.id, runId));
    assert.equal((await overview()).waiting, false, '已结束任务的遗留审批不能挂住状态');
  } finally {
    subscriber.disconnect();
    await redis.del(approvalChannel(approvalId));
    await db.delete(schema.approvals).where(eq(schema.approvals.botId, botId));
    await db.delete(schema.teams).where(eq(schema.teams.id, teamId));
    await app.close();
    await Promise.all([runQueue, routineQueue, deliveryQueue, mailQueue].map((q) => q.close()));
    connection.disconnect(); redis.disconnect();
    await pool.end();
  }
});
