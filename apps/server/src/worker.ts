import { Worker } from 'bullmq';
import { sendDigest } from './lib/digest.js';
import { eq } from 'drizzle-orm';
import { killAllAgents } from './agent/external.js';
import { executeRun } from './agent/run.js';
import { config } from './config.js';

// 兜底：单个请求/任务里漏掉的异步错误只记录，不让整个进程退出
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
import { db, schema } from './db/index.js';
import { createRedis } from './lib/redis.js';
import { initSlots } from './lib/slots.js';
import { mailQueue, startRun, type Delivery } from './queue/index.js';
import { pollAllMailboxes } from './lib/mailbox.js';
import { startTelegramManager } from './lib/telegram/poller.js';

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

// 委派结果回流：委派方对话忙时抛错，BullMQ 会稍后重试
const deliveryWorker = new Worker<Delivery>(
  'deliveries',
  async (job) => {
    const d = job.data;
    await startRun({
      botId: d.parentBotId,
      conversationId: d.parentConversationId,
      text: d.text ?? `【委派结果：${d.fromBotName}】${d.status === 'succeeded' ? '' : '（失败）'}\n${d.result || '（没有文字结果）'}\n\n<!-- child:${d.fromBotId}:${d.childConversationId} -->`,
      trigger: 'callback',
    });
  },
  { connection: createRedis(), concurrency: 4 },
);

// 邮件触发：每分钟检查一次邮箱（单并发，避免重复处理）
const mailWorker = new Worker('mail', async () => pollAllMailboxes(), { connection: createRedis(), concurrency: 1 });
await mailQueue.upsertJobScheduler('mail-poll', { every: 60_000 }, { name: 'poll', opts: { removeOnComplete: true, removeOnFail: 50 } });

// 每日简报
const digestWorker = new Worker<{ teamId: string }>('digests', async (job) => { await sendDigest(job.data.teamId); }, { connection: createRedis(), concurrency: 2 });

for (const w of [runWorker, routineWorker, deliveryWorker, mailWorker, digestWorker]) {
  w.on('failed', (job, err) => console.error(`[${w.name}] job ${job?.id} failed:`, err));
}

// 进程重启时，把上次中断的任务标记为失败
await db.update(schema.runs).set({ status: 'failed', error: 'worker 重启，任务中断' }).where(eq(schema.runs.status, 'running'));

const stopTelegram = startTelegramManager();

console.log(`[worker] started, concurrency=${config.workerConcurrency}, sandbox=${config.sandboxDriver}`);

const shutdown = async () => {
  killAllAgents();
  stopTelegram();
  await Promise.all([runWorker.close(), routineWorker.close(), deliveryWorker.close(), mailWorker.close()]);
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
