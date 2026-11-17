import { Worker } from 'bullmq';
import { sendDigest } from './lib/digest.js';
import { eq } from 'drizzle-orm';
import { killAllAgents } from './agent/external.js';
import { executeRun, recoverStalledRun } from './agent/run.js';
import { config } from './config.js';

// 兜底：单个请求/任务里漏掉的异步错误只记录，不让整个进程退出
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
import { db, schema } from './db/index.js';
import { createRedis } from './lib/redis.js';
import { initSlots } from './lib/slots.js';
import { mailQueue, routineQueue, type Delivery } from './queue/index.js';
import { fireHeartbeat, resyncAllHeartbeats } from './lib/heartbeat.js';
import { pollAllMailboxes } from './lib/mailbox.js';
import { pollGithubRoutines } from './lib/github-watch.js';
import { fireRoutine } from './lib/routines.js';
import { reflectConversation } from './lib/reflect.js';
import { startTelegramManager } from './lib/telegram/poller.js';
import { startFeishuManager } from './lib/feishu/ws.js';
import { startSlackManager } from './lib/slack/socket.js';
import { pollImessage } from './lib/imessage.js';

initSlots(config.workerConcurrency);

// 队列层面多接一些任务（等待审批的不占真正的运行名额，由 slots 控制）
const runWorker = new Worker<{ runId: string }>('runs', async (job) => {
  if (job.stalledCounter > 0) await recoverStalledRun(job.data.runId);
  await executeRun(job.data.runId);
}, {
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
      await fireRoutine(r, { source: 'cron' });
    } catch (e: any) {
      // 一次性提醒不能丢：对话正忙时 2 分钟后再试（最多 1 小时）
      const attempt = (job.data as any).attempt ?? 0;
      if (r.triggerType === 'once' && e?.statusCode === 409 && attempt < 30) {
        await routineQueue.add('routine', { routineId: r.id, attempt: attempt + 1 } as any, { jobId: `once-${r.id}-${attempt + 1}`, delay: 120_000, removeOnComplete: true });
        return;
      }
      // 上一次还没跑完、超过次数限制：跳过本次
      console.warn(`[routine ${r.name}] skipped: ${e.message}`);
    }
  },
  { connection: createRedis() },
);

// 心跳：Bot 定期醒来巡检；启动时按保存的配置重新对齐调度
const heartbeatWorker = new Worker<{ botId: string }>(
  'heartbeats',
  async (job) => { await fireHeartbeat(job.data.botId); },
  { connection: createRedis() },
);
resyncAllHeartbeats().catch((e) => console.error('[heartbeat] resync', e));

// 委派结果回流：委派方对话忙时抛错，BullMQ 会稍后重试
const deliveryWorker = new Worker<Delivery>(
  'deliveries',
  async (job) => {
    const { handleDelivery } = await import('./lib/delegation.js');
    await handleDelivery(job.data);
  },
  { connection: createRedis(), concurrency: 4 },
);

// 邮件触发：每分钟检查一次邮箱（单并发，避免重复处理）
// 邮件触发、GitHub 触发：每分钟检查一次（单并发，避免重复处理）
const mailWorker = new Worker('mail', async () => {
  const { pollFactories } = await import('./lib/factories.js');
  await Promise.allSettled([pollAllMailboxes(), pollGithubRoutines(), pollFactories()]);
}, { connection: createRedis(), concurrency: 1 });
await mailQueue.upsertJobScheduler('mail-poll', { every: 60_000 }, { name: 'poll', opts: { removeOnComplete: true, removeOnFail: 50 } });

// 每日简报
const reflectWorker = new Worker<{ conversationId: string }>('reflections', async (job) => { await reflectConversation(job.data.conversationId); }, { connection: createRedis(), concurrency: 4 });
const digestWorker = new Worker<{ teamId: string }>('digests', async (job) => { await sendDigest(job.data.teamId); }, { connection: createRedis(), concurrency: 2 });

for (const w of [runWorker, routineWorker, heartbeatWorker, deliveryWorker, mailWorker, digestWorker]) {
  w.on('failed', (job, err) => console.error(`[${w.name}] job ${job?.id} failed:`, err));
}

// 多次失联的任务由 BullMQ 判为失败时，也要清理运行状态。
runWorker.on('failed', (job) => {
  if (job?.stalledCounter) void recoverStalledRun(job.data.runId).catch((e) => console.error('[runs] 清理中断运行失败', e));
});

const stopTelegram = startTelegramManager();
// 测试环境用模拟的飞书接口，只测事件回调方式
const stopFeishu = process.env.NODE_ENV === 'test' ? () => {} : startFeishuManager();
const stopSlack = startSlackManager();
// iMessage：每几秒读一次本机「信息」的新消息（没有配置、没有权限时什么都不做）
let imsgBusy = false;
const imsgTimer = setInterval(async () => {
  if (imsgBusy) return;
  imsgBusy = true;
  await pollImessage().catch((e) => console.error('[imessage]', e?.message ?? e));
  imsgBusy = false;
}, Number(process.env.IMESSAGE_POLL_MS || 5000));

console.log(`[worker] started, concurrency=${config.workerConcurrency}, sandbox=${config.sandboxDriver}`);

const shutdown = async () => {
  killAllAgents();
  stopTelegram();
  stopFeishu();
  await stopSlack();
  clearInterval(imsgTimer);
  await Promise.all([runWorker.close(), routineWorker.close(), heartbeatWorker.close(), deliveryWorker.close(), mailWorker.close(), reflectWorker.close(), digestWorker.close()]);
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
