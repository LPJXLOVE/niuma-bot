import { and, asc, desc, eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { buildDelegationFailureSummary } from '../lib/delegation.js';
import { publish } from '../lib/events.js';
import { afterGroupRun, completeFanoutTask } from '../lib/groups.js';
import { syncMemoryAtRunEnd } from '../lib/memory-files.js';
import { fullReply, notify, publishTeam, summarizeReply } from '../lib/notify.js';
import { notifyPatrolFindings } from '../lib/patrol.js';
import { scheduleReflection } from '../lib/reflect.js';
import { maybeNotifyQuota } from '../lib/usage.js';
import { deliverDelegation, startRun } from '../queue/index.js';

export interface FinalizeRunParams {
  run: typeof schema.runs.$inferSelect;
  bot: typeof schema.bots.$inferSelect | undefined;
  conv: typeof schema.conversations.$inferSelect | undefined;
  userId: string;
  group: boolean;
  patrol: boolean;
  status: 'succeeded' | 'failed' | 'cancelled';
  error: string | undefined;
}

/** 运行结束后的统一收尾：回写记忆、落库终态、清理挂起审批、委派/群聊/IM 渠道回调与复盘调度 */
export async function finalizeRun(p: FinalizeRunParams): Promise<void> {
  const { run, bot, conv, userId, group, patrol, status, error } = p;
  const runId = run.id;
  const conversationId = run.conversationId;

  // Bot 在云电脑里改过的记忆文件：校验后回写数据库（在结束通知之前，下一次运行立刻能用上）
  if (bot) await syncMemoryAtRunEnd(bot, userId, runId).catch((e) => console.error('[memory-files]', e?.message ?? e));
  await db.update(schema.runs).set({ status, error, finishedAt: new Date() }).where(eq(schema.runs.id, runId));
  // 运行已经结束：自动收敛该次运行残留的待审批项，避免僵尸记录一直挂在数据库里
  await db.update(schema.approvals).set({ status: 'expired', decidedAt: new Date() })
    .where(and(eq(schema.approvals.runId, runId), eq(schema.approvals.status, 'pending')));
  await publish(conversationId, { type: 'run-end', runId, status, error });
  import('../lib/delegation.js').then((m) => m.promoteDeliveries(conversationId)).catch((e) => console.error('[deliver]', e));
  // 流水线的一步：这一步做完了就走下一步
  import('../lib/factories.js').then((m) => m.onConversationRunEnded(conversationId, status)).catch((e) => console.error('[factory]', e));
  // 还没交给 Bot 的追加消息：这一轮结束了，接着处理
  import('../lib/followups.js').then((m) => m.drainFollowups(conversationId)).catch((e) => console.error('[followup]', e));
  if (bot) await publishTeam(bot.teamId, { type: 'bots-changed', botId: bot.id, conversationId });
  if (bot && status === 'cancelled') {
    if (run.fanoutId) await completeFanoutTask(run.fanoutId, runId, false, '已被停止', startRun).catch((e) => console.error('[fanout]', e));
    else await deliverDelegation(run, bot.name, status, '任务已停止').catch((e) => console.error('[deliver]', e));
  }
  const tail = bot
    ? await db.select().from(schema.messages).where(eq(schema.messages.runId, runId)).orderBy(asc(schema.messages.seq))
    : [];
  const assistantContents = tail.filter((m) => m.role === 'assistant').map((m) => m.content);
  const assistantFullReply = bot ? fullReply(assistantContents) : '';

  if (bot && status !== 'cancelled') {
    // 委派任务：把结果送回委派方（失败时自动附带中断前已落盘的文件与最后实质汇报，避免父 Bot 漏查产物）
    const failureSummary = async () => {
      const arts = await db
        .select({ path: schema.artifacts.path })
        .from(schema.artifacts)
        .where(eq(schema.artifacts.conversationId, conversationId))
        .orderBy(desc(schema.artifacts.updatedAt))
        .limit(12)
        .catch(() => []);
      return buildDelegationFailureSummary(error ?? '未知错误', {
        artifactPaths: arts.map((a) => a.path).filter((fp): fp is string => !!fp),
        tailMessages: tail,
      });
    };
    if (run.fanoutId) {
      const result = status === 'succeeded' ? assistantFullReply : await failureSummary();
      await completeFanoutTask(run.fanoutId, runId, status === 'succeeded', result, startRun).catch((e) => console.error('[fanout]', e));
    } else if (run.parentConversationId && run.parentBotId) {
      const result = status === 'succeeded' ? assistantFullReply : await failureSummary();
      await deliverDelegation(run, bot.name, status, result).catch((e) => console.error('[deliver]', e));
    }
    const label = run.trigger === 'routine' ? '定时任务' : run.trigger === 'delegate' ? '委派任务' : '任务';
    // 并行分派的子任务不单独通知（结果会汇总回群里）；委派任务做完了也不单独通知，结果交给委派方汇报（失败照常通知）
    // 回答别的 Bot 的问题（exchange）也不单独通知
    // 流水线的每一步也不单独通知（整条结束或停下时通知一次）
    // 巡视做完了不发「完成」：有发现时发一条汇总（没有发现什么都不发）；失败照常通知
    const quiet = !!run.fanoutId || run.trigger === 'exchange' || run.trigger === 'factory' || (run.trigger === 'delegate' && status === 'succeeded') || (patrol && status === 'succeeded');
    if (patrol) await notifyPatrolFindings(bot.id, runId, conversationId).catch((e) => console.error('[patrol]', e?.message ?? e));
    if (!quiet) await notify({
      botId: bot.id,
      conversationId,
      runId,
      kind: status === 'succeeded' ? 'done' : 'failed',
      title: status === 'succeeded' ? `${label}完成` : `${label}失败`,
      body: status === 'succeeded' ? summarizeReply(assistantContents) : (error ?? ''),
    }).catch((e) => console.error('[notify]', e));
    await maybeNotifyQuota(bot.teamId, bot.id, conversationId).catch((e) => console.error('[quota-notify]', e));
  }
  // 对话告一段落后复盘（用户还在继续聊，下一次运行结束时会重新计时；普通群聊不做无反馈后台复盘，省成本且防串群污染，仅在收到差评/反馈时定向复盘对应 Bot）
  if (bot && !group && run.trigger === 'user' && status !== 'cancelled') {
    await scheduleReflection(bot.id, conversationId).catch((e) => console.error('[reflect]', e?.message ?? e));
  }
  if (bot && group) {
    await afterGroupRun(conv!, run, bot, status, startRun).catch((e) => console.error('[group]', e));
  }
  if (bot) {
    const { telegramRunEnded } = await import('../lib/telegram/service.js');
    await telegramRunEnded(conversationId, bot, status, assistantFullReply, error).catch((e) => console.error('[telegram]', e));
    const { feishuRunEnded } = await import('../lib/feishu/service.js');
    await feishuRunEnded(conversationId, bot, status, assistantFullReply, error).catch((e) => console.error('[feishu]', e));
    const { wecomRunEnded } = await import('../lib/wecom/service.js');
    await wecomRunEnded(conversationId, bot, status, assistantFullReply, error).catch((e) => console.error('[wecom]', e));
    const { imessageRunEnded } = await import('../lib/imessage.js');
    await imessageRunEnded(conversationId, bot, status, assistantFullReply, error).catch((e) => console.error('[imessage]', e));
    const { slackRunEnded } = await import('../lib/slack/service.js');
    await slackRunEnded(conversationId, bot, status, assistantFullReply, error).catch((e) => console.error('[slack]', e));
  }
}
