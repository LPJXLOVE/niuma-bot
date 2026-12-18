import { listFiles, skillDir } from '../lib/skill-files.js';
import { findActiveDiscoveredSkillByName } from '../lib/skill-discover.js';
import { createHash } from 'node:crypto';
import { Queue } from 'bullmq';
import { and, desc, eq, gte, inArray, max } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { newId } from '../lib/id.js';
import { publish } from '../lib/events.js';
import { createRedis } from '../lib/redis.js';
import { uploadRef, type Attachment } from '../lib/media.js';
import { assertWithinLimit } from '../lib/usage.js';
import { detectRework } from '../lib/outcomes.js';

export const connection = createRedis();
export const runQueue = new Queue<{ runId: string }>('runs', { connection });
export const routineQueue = new Queue<{ routineId: string }>('routines', { connection });
/** 委派结果回流：把子任务的结果送回委派方的对话 */
export interface Delivery {
  parentBotId: string; parentConversationId: string; fromBotId: string; fromBotName: string; childConversationId: string; status: string; result: string; depth: number;
  /** 直接用这段文字（审阅结果等） */ text?: string;
  taskTitle?: string;
  /** 委派方那次运行、子任务这次运行：同一次运行派出的多个任务，全部完成后合并送回 */
  parentRunId?: string; childRunId?: string;
  /** 兜底：把已经完成、还在等兄弟任务的结果直接送回 */
  flush?: boolean;
  /** 到了委派方愿意等的时间：子任务还没做完就先报告进展 */
  deadline?: boolean; waitMinutes?: number;
  /** 转交：结果直接放进原对话，不再唤醒委派方 */
  transfer?: boolean;
  /** 失败/中断后在子对话续跑或手动补交的结果 */
  resumed?: boolean;
}
export const deliveryQueue = new Queue<Delivery>('deliveries', { connection });
export async function deliverDelegation(
  run: typeof schema.runs.$inferSelect, botName: string, status: 'succeeded' | 'failed' | 'cancelled', result: string,
  opts: { resumed?: boolean } = {},
) {
  if (!run.parentConversationId || !run.parentBotId || run.fanoutId) return;
  const resumed = opts.resumed ?? run.trigger === 'user';
  // 续跑/重试再次失败时不重复打扰原委派方（此前失败时已回报），等真正成功再送回
  if (resumed && status !== 'succeeded') return;
  if (status === 'succeeded') {
    const [nested] = await db.select({ id: schema.runs.id }).from(schema.runs).where(and(
      eq(schema.runs.parentRunId, run.id), eq(schema.runs.trigger, 'delegate'),
    )).limit(1);
    // 还有下一层委派，由收到最后一批结果的 callback 汇总给上级。
    if (nested) return;
  }
  let childRunId = run.id;
  let transfer = (run.trigger === 'delegate' || resumed) && run.transfer;
  if (run.trigger === 'callback' && run.parentRunId) {
    const [original] = await db.select({ id: schema.runs.id, transfer: schema.runs.transfer }).from(schema.runs).where(and(
      eq(schema.runs.conversationId, run.conversationId), eq(schema.runs.parentRunId, run.parentRunId), eq(schema.runs.trigger, 'delegate'),
    )).limit(1);
    childRunId = original?.id ?? run.id;
    transfer = !!original?.transfer;
  }
  const jobId = `delegate-${childRunId}`;
  if (await deliveryQueue.getJob(jobId)) return;
  // 被连带停止的（委派方已经被你停掉了）：不再送回，免得把它唤醒
  if ((await connection.mget(`run:quiet:${run.id}`, `run:quiet:${childRunId}`)).some(Boolean)) return;
  // 子任务产出的文件：只取本轮运行期间（updatedAt >= run.createdAt）新增或更新的产出，并剔除已被云端副本替代的本机重复记录
  const rawFiles = await db.select({ kind: schema.artifacts.kind, title: schema.artifacts.title, path: schema.artifacts.path, sourcePath: schema.artifacts.sourcePath })
    .from(schema.artifacts)
    .where(and(eq(schema.artifacts.conversationId, run.conversationId), gte(schema.artifacts.updatedAt, run.createdAt)))
    .orderBy(desc(schema.artifacts.updatedAt))
    .limit(30);
  const syncedLocal = new Set(rawFiles.filter((f) => f.sourcePath && f.path?.startsWith('/workspace/')).map((f) => f.sourcePath!));
  const files = rawFiles.filter((f) => !(f.path && syncedLocal.has(f.path))).slice(0, 20);
  const [request] = await db.select({ content: schema.messages.content }).from(schema.messages)
    .where(and(eq(schema.messages.runId, childRunId), eq(schema.messages.role, 'user'))).limit(1);
  let requestText = (request?.content as { content?: unknown } | undefined)?.content;
  if (resumed && (typeof requestText !== 'string' || !requestText.startsWith('【来自 '))) {
    const [origReq] = await db.select({ content: schema.messages.content }).from(schema.messages)
      .where(and(eq(schema.messages.conversationId, run.conversationId), eq(schema.messages.role, 'user')))
      .orderBy(schema.messages.seq)
      .limit(1);
    requestText = (origReq?.content as { content?: unknown } | undefined)?.content;
  }
  const taskTitle = typeof requestText === 'string'
    ? requestText.match(/^【来自 [^\n]+ 的委派任务】\n([^\n]+)/)?.[1].replace(/[<>]/g, '').trim().slice(0, 100)
    : undefined;
  const filePaths = files.filter((f) => f.kind === 'file' && f.path).map((f) => f.path!);
  const [childBot] = await db.select().from(schema.bots).where(eq(schema.bots.id, run.botId));
  const [parentBot] = await db.select().from(schema.bots).where(eq(schema.bots.id, run.parentBotId));
  const moved = new Map<string, string>();
  if (childBot && parentBot && filePaths.length) {
    const { handoffFiles } = await import('../lib/handoff.js');
    for (const h of await handoffFiles(childBot, parentBot, filePaths, `from-${childBot.name}`).catch(() => [])) if (!h.error && h.to !== h.from) moved.set(h.from, h.to);
  }
  for (const [from, to] of moved) result = result.split(from).join(to);
  const produced = files.length
    ? `\n\n产出：\n${files.map((f) => (f.kind === 'page' ? `- 网页「${f.title}」` : `- ${moved.get(f.path ?? '') ?? f.path ?? f.title}`)).join('\n')}`
    : '';
  await deliveryQueue.add('deliver', {
    parentBotId: run.parentBotId, parentConversationId: run.parentConversationId,
    fromBotId: run.botId, fromBotName: botName, childConversationId: run.conversationId, taskTitle,
    status, result: `${result}${produced}`, depth: run.delegationDepth,
    parentRunId: run.parentRunId ?? undefined, childRunId, ...(transfer ? { transfer: true } : {}), ...(resumed ? { resumed: true } : {}),
  }, {
    jobId, attempts: 40, backoff: { type: 'fixed', delay: 15_000 }, removeOnComplete: 500, removeOnFail: 500,
  });
}

/** 邮件触发：定期检查邮箱 */
export const mailQueue = new Queue('mail', { connection });

export async function nextSeq(conversationId: string): Promise<number> {
  const [r] = await db.select({ m: max(schema.messages.seq) }).from(schema.messages).where(eq(schema.messages.conversationId, conversationId));
  return (r?.m ?? 0) + 1;
}

type NewMessage = Omit<typeof schema.messages.$inferInsert, 'seq'>;

/** 原子追加一批消息：在事务内锁住对话行，分配一段连续 seq 并整体落库，防止多 Bot 并发写消息时 seq 撞号或交错 */
export async function appendMessages(conversationId: string, rows: NewMessage[]): Promise<void> {
  if (!rows.length) return;
  await db.transaction(async (tx) => {
    await tx.select({ id: schema.conversations.id }).from(schema.conversations).where(eq(schema.conversations.id, conversationId)).for('update');
    const [r] = await tx.select({ m: max(schema.messages.seq) }).from(schema.messages).where(eq(schema.messages.conversationId, conversationId));
    let seq = (r?.m ?? 0) + 1;
    await tx.insert(schema.messages).values(rows.map((row) => ({ ...row, seq: seq++ })));
  });
}

/** 原子把已有消息挪到对话末尾（群聊排队中的用户插话轮到执行时） */
export async function moveMessagesToEnd(conversationId: string, messageIds: string[]): Promise<void> {
  if (!messageIds.length) return;
  await db.transaction(async (tx) => {
    await tx.select({ id: schema.conversations.id }).from(schema.conversations).where(eq(schema.conversations.id, conversationId)).for('update');
    const [r] = await tx.select({ m: max(schema.messages.seq) }).from(schema.messages).where(eq(schema.messages.conversationId, conversationId));
    let seq = (r?.m ?? 0) + 1;
    for (const id of messageIds) {
      await tx.update(schema.messages).set({ seq: seq++ }).where(eq(schema.messages.id, id));
    }
  });
}

/** 把用户输入的 /技能名 展开成明确的指令（优先 Bot 托管技能，其次当前本机引擎已生效的原生技能） */
async function expandSlashSkill(botId: string, text: string): Promise<string> {
  const m = text.match(/^\/(\S+)\s*([\s\S]*)$/);
  if (!m) return text;
  const [s] = await db.select().from(schema.skills).where(and(eq(schema.skills.botId, botId), eq(schema.skills.name, m[1])));
  if (s) {
    const hasFiles = (await listFiles(skillDir(s.id))).length > 0;
    const fileNote = hasFiles ? '\n（这个技能附带文件，需要时调用 use_skill 获取。）' : '';
    return `【用户调用了技能 /${s.name}】\n<skill name="${s.name}">\n${s.content}\n</skill>${fileNote}\n\n${m[2] || '（无额外输入）'}`;
  }
  const [bot] = await db.select({ id: schema.bots.id, engine: schema.bots.engine, agentConfig: schema.bots.agentConfig }).from(schema.bots).where(eq(schema.bots.id, botId)).limit(1);
  if (!bot) return text;
  const disc = await findActiveDiscoveredSkillByName(bot, m[1]).catch(() => null);
  if (!disc) return text;
  const fileNote = disc.fileCount > 0 ? `\n（这个本机技能附带 ${disc.fileCount} 个文件，位于 ${disc.path} 目录内。）` : '';
  return `【用户调用了技能 /${disc.name}】\n<skill name="${disc.name}">\n${disc.content}\n</skill>${fileNote}\n\n${m[2] || '（无额外输入）'}`;
}

/** 新建一次运行：写入用户消息 → 创建 run → 投递到队列 */
export async function startRun(opts: {
  botId: string;
  conversationId?: string | null;
  text: string;
  trigger: 'user' | 'routine' | 'delegate' | 'callback' | 'group' | 'email' | 'exchange' | 'factory';
  /** 群聊里轮到下一个 Bot 发言：不新增用户消息 */
  noMessage?: boolean;
  /** 回流重试时复用同一条记录 */
  deliveryKey?: string;
  routineId?: string;
  parent?: { runId?: string; conversationId: string; botId: string; depth: number };
  /** 群聊并行分派的子任务 */
  fanoutId?: string;
  title?: string;
  /** 要独占的资源（见 lib/collab.ts）：声明了冲突资源的任务排队 */
  resources?: string[];
  /** 转交给对方：对方做完的结果直接作为回复放进原对话 */
  transfer?: boolean;
  attachments?: Attachment[];
  /** 发消息的账号（群聊里区分是谁说的） */
  authorUserId?: string | null;
  /** 用户点了「重新生成」：这次运行一定是对上一次的返工 */
  regenerate?: boolean;
  /** 过一会儿再开始（自动重试等故障恢复）：这段时间显示为排队中，可以直接停掉 */
  delayMs?: number;
}): Promise<{ conversationId: string; runId: string }> {
  const [owner] = await db.select({ teamId: schema.bots.teamId, engine: schema.bots.engine, providerId: schema.bots.providerId, modelId: schema.bots.modelId }).from(schema.bots).where(eq(schema.bots.id, opts.botId));
  if (!owner) throw Object.assign(new Error('Bot 不存在'), { statusCode: 404 });
  await assertWithinLimit(owner.teamId);
  const atts = opts.attachments ?? [];
  const titleText = opts.text || (atts.length ? `附件：${atts.map((a) => a.name).join('、')}` : '');
  const conversationId = opts.conversationId ?? newId('conv');
  const runId = opts.deliveryKey ? `run_${createHash('sha256').update(opts.deliveryKey).digest('hex').slice(0, 32)}` : newId('run');
  const text = await expandSlashSkill(opts.botId, opts.text);
  // 有附件时用多段内容；附件用 openbot-upload:// 引用，运行时再换成真实内容
  const content = atts.length
    ? [
        ...(text ? [{ type: 'text', text }] : []),
        ...atts.map((a) =>
          a.mediaType.startsWith('image/')
            ? { type: 'image', image: uploadRef(a), mediaType: a.mediaType }
            : { type: 'file', data: uploadRef(a), mediaType: a.mediaType || 'application/octet-stream', filename: a.name },
        ),
      ]
    : text;
  const createdAt = new Date();
  const existing = await db.transaction(async (tx) => {
    if (opts.conversationId) {
      // 用户消息和多个委派结果可能同时到达同一个对话。
      const [conversation] = await tx.select({ id: schema.conversations.id, kind: schema.conversations.kind }).from(schema.conversations)
        .where(eq(schema.conversations.id, conversationId)).for('update');
      if (!conversation) throw Object.assign(new Error('对话不存在'), { statusCode: 404 });
      if (opts.deliveryKey) {
        const [previous] = await tx.select({ status: schema.runs.status }).from(schema.runs)
          .where(and(eq(schema.runs.id, runId), eq(schema.runs.conversationId, conversationId))).limit(1);
        if (previous) return previous;
      }
      // 群聊按 (conversationId, botId) 互斥：不同 Bot 可并行工作；单聊等按 conversationId 互斥
      const activeWhere = conversation.kind === 'group'
        ? and(eq(schema.runs.conversationId, conversationId), eq(schema.runs.botId, opts.botId), inArray(schema.runs.status, ['queued', 'running', 'waiting_approval']))
        : and(eq(schema.runs.conversationId, conversationId), inArray(schema.runs.status, ['queued', 'running', 'waiting_approval']));
      const [active] = await tx.select({ id: schema.runs.id }).from(schema.runs).where(activeWhere).limit(1);
      if (active) throw Object.assign(new Error('这个对话还有任务在执行，请等待完成或先停止'), { statusCode: 409 });
    } else {
      await tx.insert(schema.conversations).values({
        id: conversationId, botId: opts.botId, title: opts.title ?? (titleText.replace(/\s+/g, ' ').slice(0, 30) || '新对话'),
      });
    }
    // 返工检测放在插入之前：此时对话里「上一次运行」还没有被这次运行盖住
    const rework = opts.conversationId ? await detectRework({ conversationId, trigger: opts.trigger, text: opts.text, regenerate: opts.regenerate }, tx).catch(() => null) : null;
    await tx.insert(schema.runs).values({
      id: runId, teamId: owner.teamId, conversationId, botId: opts.botId, ...(rework ?? {}),
      providerId: owner.engine === 'model' ? owner.providerId : null,
      modelId: owner.engine === 'model' ? owner.modelId : owner.engine,
      trigger: opts.trigger, routineId: opts.routineId,
      parentRunId: opts.parent?.runId, parentConversationId: opts.parent?.conversationId, parentBotId: opts.parent?.botId,
      delegationDepth: opts.parent ? opts.parent.depth + 1 : 0, fanoutId: opts.fanoutId ?? null, resources: opts.resources ?? [], transfer: !!opts.transfer, createdAt,
    });
    if (!opts.noMessage) {
      const [last] = await tx.select({ seq: max(schema.messages.seq) }).from(schema.messages).where(eq(schema.messages.conversationId, conversationId));
      await tx.insert(schema.messages).values({
        id: newId('msg'), conversationId, runId, role: 'user', authorUserId: opts.authorUserId ?? null,
        content: { role: 'user', content } as any, seq: (last?.seq ?? 0) + 1,
      });
    }
    await tx.update(schema.conversations).set({ updatedAt: createdAt }).where(eq(schema.conversations.id, conversationId));
  });
  if (existing) {
    if (existing.status === 'queued') await runQueue.add('run', { runId }, { jobId: runId, removeOnComplete: 1000, removeOnFail: 1000 });
    return { conversationId, runId };
  }
  try {
    await publish(conversationId, { type: 'run-queued', runId, botId: opts.botId, createdAt: createdAt.toISOString() });
    await runQueue.add('run', { runId }, { jobId: runId, removeOnComplete: 1000, removeOnFail: 1000, ...(opts.delayMs ? { delay: opts.delayMs } : {}) });
  } catch (error) {
    if (opts.deliveryKey) throw error;
    await db.update(schema.runs).set({ status: 'failed', error: '任务未能加入队列', finishedAt: new Date() })
      .where(and(eq(schema.runs.id, runId), eq(schema.runs.status, 'queued')));
    await publish(conversationId, { type: 'run-end', runId, status: 'failed' }).catch(() => {});
    throw error;
  }
  return { conversationId, runId };
}

/** 把定时任务同步到 BullMQ 的 job scheduler */
export async function syncRoutine(routine: typeof schema.routines.$inferSelect) {
  if (routine.enabled && routine.triggerType === 'cron') {
    await routineQueue.upsertJobScheduler(
      routine.id,
      { pattern: routine.cron, tz: routine.timezone },
      { name: 'routine', data: { routineId: routine.id }, opts: { removeOnComplete: 100, removeOnFail: 100 } },
    );
  } else {
    await routineQueue.removeJobScheduler(routine.id);
  }
  // 一次性：到点执行一次（延迟任务）
  await routineQueue.remove(`once-${routine.id}`).catch(() => {});
  if (routine.enabled && routine.triggerType === 'once' && routine.runAt) {
    await routineQueue.add('routine', { routineId: routine.id }, { jobId: `once-${routine.id}`, delay: Math.max(0, routine.runAt.getTime() - Date.now()), removeOnComplete: true, removeOnFail: 100 });
  }
}

export const removeRoutineSchedule = async (id: string) => {
  await routineQueue.removeJobScheduler(id);
  await routineQueue.remove(`once-${id}`).catch(() => {});
};
export const cancelKey = (runId: string) => `cancel:${runId}`;
