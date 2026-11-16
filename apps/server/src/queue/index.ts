import { Queue } from 'bullmq';
import { and, eq, max } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { newId } from '../lib/id.js';
import { publish } from '../lib/events.js';
import { createRedis } from '../lib/redis.js';
import { uploadRef, type Attachment } from '../lib/media.js';
import { assertWithinLimit } from '../lib/usage.js';

export const connection = createRedis();
export const runQueue = new Queue<{ runId: string }>('runs', { connection });
export const routineQueue = new Queue<{ routineId: string }>('routines', { connection });
/** 委派结果回流：把子任务的结果送回委派方的对话 */
export interface Delivery { parentBotId: string; parentConversationId: string; fromBotId: string; fromBotName: string; childConversationId: string; status: string; result: string; depth: number; /** 直接用这段文字（审阅结果等） */ text?: string }
export const deliveryQueue = new Queue<Delivery>('deliveries', { connection });
/** 邮件触发：定期检查邮箱 */
export const mailQueue = new Queue('mail', { connection });

export async function nextSeq(conversationId: string): Promise<number> {
  const [r] = await db.select({ m: max(schema.messages.seq) }).from(schema.messages).where(eq(schema.messages.conversationId, conversationId));
  return (r?.m ?? 0) + 1;
}

/** 把用户输入的 /技能名 展开成明确的指令 */
async function expandSlashSkill(botId: string, text: string): Promise<string> {
  const m = text.match(/^\/(\S+)\s*([\s\S]*)$/);
  if (!m) return text;
  const [s] = await db.select().from(schema.skills).where(and(eq(schema.skills.botId, botId), eq(schema.skills.name, m[1])));
  if (!s) return text;
  return `【用户调用了技能 /${s.name}】\n<skill name="${s.name}">\n${s.content}\n</skill>\n\n${m[2] || '（无额外输入）'}`;
}

/** 新建一次运行：写入用户消息 → 创建 run → 投递到队列 */
export async function startRun(opts: {
  botId: string;
  conversationId?: string | null;
  text: string;
  trigger: 'user' | 'routine' | 'delegate' | 'callback' | 'group' | 'email';
  /** 群聊里轮到下一个 Bot 发言：不新增用户消息 */
  noMessage?: boolean;
  routineId?: string;
  parent?: { runId: string; conversationId: string; botId: string; depth: number };
  /** 群聊并行分派的子任务 */
  fanoutId?: string;
  title?: string;
  attachments?: Attachment[];
  /** 发消息的账号（群聊里区分是谁说的） */
  authorUserId?: string | null;
}): Promise<{ conversationId: string; runId: string }> {
  const [owner] = await db.select({ teamId: schema.bots.teamId }).from(schema.bots).where(eq(schema.bots.id, opts.botId));
  if (!owner) throw Object.assign(new Error('Bot 不存在'), { statusCode: 404 });
  await assertWithinLimit(owner.teamId);
  const atts = opts.attachments ?? [];
  const titleText = opts.text || (atts.length ? `附件：${atts.map((a) => a.name).join('、')}` : '');
  let conversationId = opts.conversationId ?? null;
  if (!conversationId) {
    conversationId = newId('conv');
    await db.insert(schema.conversations).values({
      id: conversationId,
      botId: opts.botId,
      title: opts.title ?? (titleText.replace(/\s+/g, ' ').slice(0, 30) || '新对话'),
    });
  } else {
    const active = await db
      .select({ id: schema.runs.id, status: schema.runs.status })
      .from(schema.runs)
      .where(eq(schema.runs.conversationId, conversationId));
    if (active.some((r) => ['queued', 'running', 'waiting_approval'].includes(r.status))) {
      throw Object.assign(new Error('这个对话还有任务在执行，请等待完成或先停止'), { statusCode: 409 });
    }
  }
  const runId = newId('run');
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
  // 先建任务、再写消息：任何时刻看到新消息时，对话都已经处于“进行中”
  await db.insert(schema.runs).values({
    id: runId,
    conversationId,
    botId: opts.botId,
    trigger: opts.trigger,
    routineId: opts.routineId,
    parentRunId: opts.parent?.runId,
    parentConversationId: opts.parent?.conversationId,
    parentBotId: opts.parent?.botId,
    delegationDepth: opts.parent ? opts.parent.depth + 1 : 0,
    fanoutId: opts.fanoutId ?? null,
  });
  if (!opts.noMessage) {
    await db.insert(schema.messages).values({
      id: newId('msg'),
      conversationId,
      runId,
      role: 'user',
      authorUserId: opts.authorUserId ?? null,
      content: { role: 'user', content } as any,
      seq: await nextSeq(conversationId),
    });
  }
  await db.update(schema.conversations).set({ updatedAt: new Date() }).where(eq(schema.conversations.id, conversationId));
  await runQueue.add('run', { runId }, { jobId: runId, removeOnComplete: 1000, removeOnFail: 1000 });
  await publish(conversationId, { type: 'conversation-updated', conversationId });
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
