import { Queue } from 'bullmq';
import { and, eq, max } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { newId } from '../lib/id.js';
import { publish } from '../lib/events.js';
import { createRedis } from '../lib/redis.js';

export const connection = createRedis();
export const runQueue = new Queue<{ runId: string }>('runs', { connection });
export const routineQueue = new Queue<{ routineId: string }>('routines', { connection });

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
  trigger: 'user' | 'routine' | 'delegate';
  routineId?: string;
  title?: string;
}): Promise<{ conversationId: string; runId: string }> {
  let conversationId = opts.conversationId ?? null;
  if (!conversationId) {
    conversationId = newId('conv');
    await db.insert(schema.conversations).values({
      id: conversationId,
      botId: opts.botId,
      title: opts.title ?? (opts.text.replace(/\s+/g, ' ').slice(0, 30) || '新对话'),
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
  const content = await expandSlashSkill(opts.botId, opts.text);
  await db.insert(schema.messages).values({
    id: newId('msg'),
    conversationId,
    runId,
    role: 'user',
    content: { role: 'user', content } as any,
    seq: await nextSeq(conversationId),
  });
  await db.insert(schema.runs).values({ id: runId, conversationId, botId: opts.botId, trigger: opts.trigger, routineId: opts.routineId });
  await db.update(schema.conversations).set({ updatedAt: new Date() }).where(eq(schema.conversations.id, conversationId));
  await runQueue.add('run', { runId }, { jobId: runId, removeOnComplete: 1000, removeOnFail: 1000 });
  await publish(conversationId, { type: 'conversation-updated', conversationId });
  return { conversationId, runId };
}

/** 把定时任务同步到 BullMQ 的 job scheduler */
export async function syncRoutine(routine: typeof schema.routines.$inferSelect) {
  if (routine.enabled) {
    await routineQueue.upsertJobScheduler(
      routine.id,
      { pattern: routine.cron, tz: routine.timezone },
      { name: 'routine', data: { routineId: routine.id }, opts: { removeOnComplete: 100, removeOnFail: 100 } },
    );
  } else {
    await routineQueue.removeJobScheduler(routine.id);
  }
}

export const removeRoutineSchedule = (id: string) => routineQueue.removeJobScheduler(id);
export const cancelKey = (runId: string) => `cancel:${runId}`;
