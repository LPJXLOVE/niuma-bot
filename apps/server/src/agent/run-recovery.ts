import { and, asc, eq, inArray, max } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { publish } from '../lib/events.js';
import { clearRunGroupState, completeFanoutTask, drain } from '../lib/groups.js';
import { newId } from '../lib/id.js';
import { fullReply, publishTeam } from '../lib/notify.js';
import { redis } from '../lib/redis.js';
import { deliverDelegation, runQueue, startRun } from '../queue/index.js';

const AUTO_WAKE_TRIGGERS = new Set(['user', 'group', 'routine', 'delegate']);

/**
 * 进程重启/崩溃自愈（借鉴 Managed Agents wake(sessionId)）：
 * 若中断的运行尚未执行任何工具调用（严格无副作用）且未自动恢复过，直接无感重入队续跑；
 * 否则保留已增量落盘的已完成步骤，结束旧审批并标为失败，交由用户确认后从断点继续。
 */
export async function interruptStalledRun(runId: string) {
  const error = '执行进程中断，请检查已完成的工作后重试';
  const [original] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));
  if (!original || !['running', 'waiting_approval'].includes(original.status)) return false;

  // 0 次工具调用且仅允许自动恢复一次：严格无副作用，直接 wake 重入队
  if (original.status === 'running' && AUTO_WAKE_TRIGGERS.has(original.trigger)) {
    const [hadTool] = await db
      .select({ id: schema.messages.id })
      .from(schema.messages)
      .where(and(eq(schema.messages.runId, runId), eq(schema.messages.role, 'tool')))
      .limit(1);
    if (!hadTool) {
      const firstWake = await redis.set(`run:autorecovered:${runId}`, '1', 'EX', 600, 'NX').catch(() => null);
      if (firstWake === 'OK') {
        const [requeued] = await db
          .update(schema.runs)
          .set({ status: 'queued' })
          .where(and(eq(schema.runs.id, runId), eq(schema.runs.status, 'running')))
          .returning();
        if (requeued) {
          const { releaseBotLock } = await import('../lib/run-control.js');
          await releaseBotLock(requeued.botId, runId);
          await publish(requeued.conversationId, {
            type: 'run-queued',
            runId,
            botId: requeued.botId,
            createdAt: requeued.createdAt.toISOString(),
            reason: '服务重启，正在自动恢复任务',
          });
          await runQueue.add('run', { runId }, { jobId: `${runId}-wake-${Date.now()}`, removeOnComplete: 1000, removeOnFail: 1000 });
          console.log(`[recovery] 无副作用任务自动唤醒续跑：${runId}`);
          return true;
        }
      }
    }
  }
  const { listFollowups, removeFollowups, drainFollowups } = await import('../lib/followups.js');
  const alreadySent = (await listFollowups(original.conversationId)).filter((f) =>
    f.runId === runId && ['sending', 'delivered'].includes(f.status));
  const interrupted = await db.transaction(async (tx) => {
    const [run] = await tx.update(schema.runs).set({ status: 'failed', error, finishedAt: new Date() })
      .where(and(eq(schema.runs.id, runId), inArray(schema.runs.status, ['running', 'waiting_approval']))).returning();
    if (!run) return null;
    // 连带清理同对话下残留的 cloud / reflect 内联子任务记录，防止主进程崩溃后留下永远停不掉的僵尸 running 行
    await tx.update(schema.runs).set({ status: 'failed', error, finishedAt: new Date() })
      .where(and(
        eq(schema.runs.conversationId, run.conversationId),
        inArray(schema.runs.trigger, ['cloud', 'reflect']),
        inArray(schema.runs.status, ['queued', 'running', 'waiting_approval']),
      ));
    await tx.update(schema.approvals).set({ status: 'expired', decidedAt: new Date() })
      .where(and(eq(schema.approvals.runId, runId), eq(schema.approvals.status, 'pending')));
    const [last] = await tx.select({ seq: max(schema.messages.seq) }).from(schema.messages).where(eq(schema.messages.conversationId, run.conversationId));
    let seq = (last?.seq ?? 0) + 1;
    if (alreadySent.length) await tx.insert(schema.messages).values(alreadySent.map((f) => ({
      id: newId('msg'), runId, conversationId: run.conversationId, authorUserId: f.authorUserId, role: 'user' as const,
      content: { role: 'user', content: f.text }, seq: seq++,
    })));
    await tx.insert(schema.messages).values({
      id: newId('msg'), runId, conversationId: run.conversationId, authorBotId: run.botId, role: 'assistant',
      content: { role: 'assistant', content: `⚠️ 任务失败：${error}` }, seq,
    });
    return run;
  });
  if (!interrupted) return false;
  const run = interrupted;
  const { releaseBotLock } = await import('../lib/run-control.js');
  const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, run.botId));
  await releaseBotLock(run.botId, runId);
  await publish(run.conversationId, { type: 'run-end', runId, status: 'failed', error });
  if (alreadySent.length) await removeFollowups(run.conversationId, alreadySent.map((f) => f.id));
  await drainFollowups(run.conversationId).catch((e) => console.error('[followup]', e));
  if (bot) await publishTeam(bot.teamId, { type: 'bots-changed', botId: bot.id, conversationId: run.conversationId });
  if (run.fanoutId) await completeFanoutTask(run.fanoutId, runId, false, error, startRun);
  else if (bot) await deliverDelegation(run, bot.name, 'failed', error);
  // 若是群聊任务中断：保留失败链条快照供重试继承，并唤醒 inbox 里等待该 Bot 的排队消息
  await clearRunGroupState(runId, { preserveChainForRetry: true }).catch(() => {});
  const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, run.conversationId));
  if (conv?.kind === 'group') {
    await drain(conv, startRun).catch((e) => console.error('[group-drain]', e));
  }
  return true;
}

/** 当进程在写入最终状态后退出，只补发已持久化的委派结果。 */
export async function recoverStalledRun(runId: string) {
  if (await interruptStalledRun(runId)) return;
  const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));
  if (!run?.parentConversationId || !run.parentBotId || run.fanoutId) return;
  const status = run.status;
  if (status !== 'succeeded' && status !== 'failed' && status !== 'cancelled') return;
  const [bot] = await db.select({ name: schema.bots.name }).from(schema.bots).where(eq(schema.bots.id, run.botId));
  if (!bot) return;
  const saved = status === 'succeeded'
    ? await db.select({ content: schema.messages.content }).from(schema.messages)
      .where(and(eq(schema.messages.runId, runId), eq(schema.messages.role, 'assistant'))).orderBy(asc(schema.messages.seq))
    : [];
  await deliverDelegation(run, bot.name, status, status === 'succeeded' ? fullReply(saved.map((m) => m.content)) : (run.error ?? '任务中断'));
}
