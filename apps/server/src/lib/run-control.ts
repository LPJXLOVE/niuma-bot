/**
 * 停止运行，以及「一个本机 Agent 同一时间只做一件事」。
 */
import { and, eq, gt, inArray, lt, ne, notInArray } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { approvalChannel, publish } from './events.js';
import { publishTeam } from './notify.js';
import { redis } from './redis.js';

const ACTIVE = ['queued', 'running', 'waiting_approval'] as const;
const INLINE_TRIGGERS = ['cloud', 'reflect'] as const;
type Run = typeof schema.runs.$inferSelect;

/** 被连带停止的子任务：不把「已停止」送回委派方（委派方就是被你停掉的那个，不要再把它唤醒） */
export const quietKey = (runId: string) => `run:quiet:${runId}`;

/** 若该对话是群聊且 inbox 里有排队中的消息（如用户 @ 其他 Bot），在非正常收尾后唤醒下一轮 */
async function drainGroupIfNeeded(conversationId: string): Promise<void> {
  const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, conversationId));
  if (!conv || conv.kind !== 'group') return;
  const [{ drain }, { startRun }] = await Promise.all([import('./groups.js'), import('../queue/index.js')]);
  await drain(conv, startRun).catch((e) => console.error('[group-drain]', e));
}

/** 没经过正常收尾就结束的并行子任务（排队时被停、僵尸记录）：也要记一笔，不然整组并行任务永远等不齐 */
async function finishFanoutTask(run: Run, reason: string): Promise<void> {
  if (!run.fanoutId) return;
  const [{ completeFanoutTask }, { startRun }] = await Promise.all([import('./groups.js'), import('../queue/index.js')]);
  await completeFanoutTask(run.fanoutId, run.id, false, reason, startRun, { cancelled: true }).catch((e) => console.error('[fanout]', e));
}

/** 兜底结束一条已无活跃进程认领的僵尸运行（并通知前端刷新状态） */
async function finalizeOrphanRun(run: Run, opts: { quiet?: boolean }): Promise<boolean> {
  const { deliverDelegation } = await import('../queue/index.js');
  const now = new Date();
  const [cancelled] = await db
    .update(schema.runs)
    .set({ status: 'cancelled', error: '已停止', finishedAt: now })
    .where(and(eq(schema.runs.id, run.id), inArray(schema.runs.status, [...ACTIVE])))
    .returning();
  if (!cancelled) return false;
  // 若是主任务被兜底停止，顺带清理同对话残留的内联 cloud/reflect 僵尸记录
  if (!(INLINE_TRIGGERS as readonly string[]).includes(run.trigger)) {
    await db
      .update(schema.runs)
      .set({ status: 'cancelled', error: '已停止', finishedAt: now })
      .where(and(
        eq(schema.runs.conversationId, run.conversationId),
        inArray(schema.runs.trigger, [...INLINE_TRIGGERS]),
        inArray(schema.runs.status, [...ACTIVE]),
      ));
  }
  await releaseBotLock(run.botId, run.id);
  await publish(run.conversationId, { type: 'run-end', runId: run.id, status: 'cancelled' });
  if (run.teamId) await publishTeam(run.teamId, { type: 'bots-changed', botId: run.botId, conversationId: run.conversationId }).catch(() => {});
  if (!opts.quiet && run.parentConversationId && run.parentBotId && !run.fanoutId) {
    const [bot] = await db.select({ name: schema.bots.name }).from(schema.bots).where(eq(schema.bots.id, run.botId));
    if (bot) await deliverDelegation(run, bot.name, 'cancelled', '任务已停止').catch(() => {});
  }
  await finishFanoutTask(run, '已被停止');
  await drainGroupIfNeeded(run.conversationId);
  return true;
}

/**
 * 停止一次运行。cascade：连带停止这个对话派出去、还在做的委派任务（一层层往下）。
 * 返回一共停了几个子任务。
 */
export async function cancelRun(run: Run, opts: { cascade?: boolean; quiet?: boolean } = {}): Promise<number> {
  const { cancelKey, deliverDelegation, runQueue } = await import('../queue/index.js');
  await redis.set(cancelKey(run.id), '1', 'EX', 3600);
  if (opts.quiet) await redis.set(quietKey(run.id), '1', 'EX', 3600);
  if (run.status === 'queued') {
    const [cancelled] = await db.update(schema.runs).set({ status: 'cancelled', finishedAt: new Date() })
      .where(and(eq(schema.runs.id, run.id), eq(schema.runs.status, 'queued'))).returning();
    if (cancelled) {
      await publish(run.conversationId, { type: 'run-end', runId: run.id, status: 'cancelled' });
      if (run.teamId) await publishTeam(run.teamId, { type: 'bots-changed', botId: run.botId, conversationId: run.conversationId }).catch(() => {});
      if (!opts.quiet && run.parentConversationId && run.parentBotId && !run.fanoutId) {
        const [bot] = await db.select({ name: schema.bots.name }).from(schema.bots).where(eq(schema.bots.id, run.botId));
        if (bot) await deliverDelegation(run, bot.name, 'cancelled', '任务在排队时已停止').catch(() => {});
      }
      await finishFanoutTask(run, '任务在排队时已停止');
      await drainGroupIfNeeded(run.conversationId);
    }
  } else if (run.status === 'running' || run.status === 'waiting_approval') {
    const isInline = (INLINE_TRIGGERS as readonly string[]).includes(run.trigger);
    if (isInline) {
      // cloud / reflect 属于内联子记录，没有独立的 BullMQ cancelPoll 循环：
      // 若有活跃父任务则一并通知父任务停止；若已无活跃主任务（进程重启留下的僵尸记录），直接兜底结束。
      if (run.parentRunId) await redis.set(cancelKey(run.parentRunId), '1', 'EX', 3600);
      const [liveParent] = await db
        .select({ id: schema.runs.id })
        .from(schema.runs)
        .where(and(
          eq(schema.runs.conversationId, run.conversationId),
          notInArray(schema.runs.trigger, [...INLINE_TRIGGERS]),
          inArray(schema.runs.status, [...ACTIVE]),
        ))
        .limit(1);
      if (liveParent) {
        await redis.set(cancelKey(liveParent.id), '1', 'EX', 3600);
      } else {
        await finalizeOrphanRun(run, opts);
      }
    } else {
      // 普通运行：如果 BullMQ 队列里已无对应活跃 Job（进程异常退出留下的僵尸记录），直接兜底结束
      const job = await runQueue.getJob(run.id).catch(() => null);
      const jobState = job ? await job.getState().catch(() => null) : null;
      if (!job || jobState === 'completed' || jobState === 'failed') {
        await finalizeOrphanRun(run, opts);
      }
    }
  }
  // 正在等审批的，直接拒绝掉以便尽快退出
  const pend = await db.select().from(schema.approvals).where(and(eq(schema.approvals.runId, run.id), eq(schema.approvals.status, 'pending')));
  for (const a of pend) {
    await db.update(schema.approvals).set({ status: 'denied', decidedAt: new Date() }).where(and(eq(schema.approvals.id, a.id), eq(schema.approvals.status, 'pending')));
    await redis.rpush(approvalChannel(a.id), 'denied');
  }
  return opts.cascade ? cancelDelegations(run.conversationId) : 0;
}

/** 停止这个对话派出去、还在做的委派任务（连同它们再往下派的） */
export async function cancelDelegations(conversationId: string, seen = new Set<string>()): Promise<number> {
  if (seen.has(conversationId)) return 0;
  seen.add(conversationId);
  const children = await db.select().from(schema.runs).where(and(
    eq(schema.runs.parentConversationId, conversationId), inArray(schema.runs.trigger, ['delegate', 'callback']),
  ));
  let n = 0;
  for (const c of children) {
    if ((ACTIVE as readonly string[]).includes(c.status)) n += 1 + await cancelRun(c, { quiet: true });
    n += await cancelDelegations(c.conversationId, seen);
  }
  // 已经做完、在等兄弟任务一起送回的结果：委派方已经停了，不再送
  const parents = await db.selectDistinct({ id: schema.runs.parentRunId }).from(schema.runs)
    .where(and(eq(schema.runs.parentConversationId, conversationId), eq(schema.runs.trigger, 'delegate')));
  for (const p of parents) if (p.id) await redis.del(`deleg:held:${p.id}`);
  return n;
}

// ---------------- 本机 Agent：同一时间只做一件事 ----------------

const LOCK = (botId: string) => `botlock:${botId}`;
const LOCK_MS = 10 * 60_000;

/**
 * 试着占用这个 Bot。被占用时返回正在做的那次运行；排在前面（更早）的任务先做。
 * 锁 10 分钟过期，运行中每秒续期；进程挂了也不会一直锁着。
 */
export async function tryLockBot(run: Run): Promise<{ ok: true } | { ok: false; holder: Run | null }> {
  const holderId = await redis.get(LOCK(run.botId));
  if (holderId === run.id) return { ok: true };
  if (holderId) {
    const [holder] = await db.select().from(schema.runs).where(eq(schema.runs.id, holderId));
    // 占着锁的已经结束了（比如进程挂了没来得及释放）：清掉
    if (!holder || !(ACTIVE as readonly string[]).includes(holder.status)) await redis.del(LOCK(run.botId));
    else return { ok: false, holder };
  }
  // 更早排队、还在等的任务先做（2 小时以前的不算，避免卡死）
  const [older] = await db.select().from(schema.runs).where(and(
    eq(schema.runs.botId, run.botId), eq(schema.runs.status, 'queued'), ne(schema.runs.id, run.id),
    lt(schema.runs.createdAt, run.createdAt), gt(schema.runs.createdAt, new Date(Date.now() - 2 * 3600_000)),
  )).limit(1);
  if (older) return { ok: false, holder: older };
  const set = await redis.set(LOCK(run.botId), run.id, 'PX', LOCK_MS, 'NX');
  if (set) return { ok: true };
  const [holder] = await db.select().from(schema.runs).where(eq(schema.runs.id, (await redis.get(LOCK(run.botId))) ?? ''));
  return { ok: false, holder: holder ?? null };
}

export async function refreshBotLock(botId: string, runId: string) {
  if ((await redis.get(LOCK(botId))) === runId) await redis.pexpire(LOCK(botId), LOCK_MS);
}

export async function releaseBotLock(botId: string, runId: string) {
  // 只释放自己持有的锁
  await redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", 1, LOCK(botId), runId);
}
