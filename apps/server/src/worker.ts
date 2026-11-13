import { Worker } from 'bullmq';
import { eq } from 'drizzle-orm';
import { killAllAgents } from './agent/external.js';
import { executeRun } from './agent/run.js';
import { config } from './config.js';
import { db, schema } from './db/index.js';
import { createRedis } from './lib/redis.js';
import { initSlots } from './lib/slots.js';
import { startRun } from './queue/index.js';

initSlots(config.workerConcurrency);

// 队列层面多接一些任务（等待审批的不占真正的运行名额，由 slots 控制）
const runWorker = new Worker<{ runId: string }>('runs', (job) => executeRun(job.data.runId), {
  connection: createRedis(),
  concurrency: Math.max(config.workerConcurrency * 8, 32),
  // 等待审批的任务可能挂起很久，锁时间放宽，避免被判定为卡死
  lockDuration: 5 * 60 * 1000,
});

const routineWorker = new Worker<{ routineId: string }>(
  'routines',
  async (job) => {
    const [r] = await db.select().from(schema.routines).where(eq(schema.routines.id, job.data.routineId));
    if (!r || !r.enabled) return;
    try {
      const { conversationId } = await startRun({
        botId: r.botId,
        conversationId: r.conversationId,
        text: `【定时任务：${r.name}】\n${r.prompt}`,
        trigger: 'routine',
        routineId: r.id,
        title: `⏰ ${r.name}`,
      });
      await db.update(schema.routines).set({ lastRunAt: new Date(), conversationId }).where(eq(schema.routines.id, r.id));
    } catch (e: any) {
      // 上一次还没跑完：跳过本次
      console.warn(`[routine ${r.name}] skipped: ${e.message}`);
    }
  },
  { connection: createRedis() },
);

for (const w of [runWorker, routineWorker]) {
  w.on('failed', (job, err) => console.error(`[${w.name}] job ${job?.id} failed:`, err));
}

// 进程重启时，把上次中断的任务标记为失败
await db.update(schema.runs).set({ status: 'failed', error: 'worker 重启，任务中断' }).where(eq(schema.runs.status, 'running'));

console.log(`[worker] started, concurrency=${config.workerConcurrency}, sandbox=${config.sandboxDriver}`);

const shutdown = async () => {
  killAllAgents();
  await Promise.all([runWorker.close(), routineWorker.close()]);
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
