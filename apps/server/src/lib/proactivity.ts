/**
 * Proactivity（主动跟进与幕僚长单一出口）：
 * - 零空转 Token：等待期完全由 DB + BullMQ 延迟/事件驱动，绝不定时轮询大模型；
 * - 单一敲门人：所有主动提醒归口到团队主助理（primaryBotId / isPrimary），避免多 Bot 弹窗轰炸；
 * - 决策闭环：落地为 suggestions(kind='proactive')，在 /inbox 与 IM 中一键「去做 / 忽略」，忽略 7 天内同签名静默。
 */
import { createHash } from 'node:crypto';
import { Queue } from 'bullmq';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { newId } from './id.js';
import { notify, publishTeam } from './notify.js';
import { createRedis, redis } from './redis.js';
import { getSetting, setSetting } from './settings.js';
import { startRun } from '../queue/index.js';

export const PROACTIVITY_KEY = (teamId: string) => `proactivity:${teamId}`;
/** 忽略过的同签名事项静默 7 天 */
export const PROACTIVITY_DISMISS_QUIET_MS = 7 * 86_400_000;
/** 已采纳处理的同签名事项静默 24 小时 */
export const PROACTIVITY_ACCEPT_QUIET_MS = 86_400_000;
/** 任务失败后的去抖延迟（2 分钟内若用户手动重跑成功则自动消解，不打扰） */
export const FAILURE_DEBOUNCE_MS = 2 * 60_000;

export const proactivityConfig = z.object({
  enabled: z.boolean().default(false),
  primaryBotId: z.string().trim().optional(),
  topics: z
    .object({
      unfinishedWork: z.boolean().default(true),
      deadlines: z.boolean().default(true),
      waitingReplies: z.boolean().default(true),
      conflicts: z.boolean().default(false),
    })
    .default({ unfinishedWork: true, deadlines: true, waitingReplies: true, conflicts: false }),
  quietHours: z
    .object({
      enabled: z.boolean().default(true),
      start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default('22:00'),
      end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default('08:30'),
      timezone: z.string().default('Asia/Shanghai'),
    })
    .default({ enabled: true, start: '22:00', end: '08:30', timezone: 'Asia/Shanghai' }),
  maxDailyWakeups: z.number().int().min(1).max(50).default(10),
  dailyBudgetUsd: z.number().min(0).max(50).default(0.5),
});

export type ProactivityConfig = z.infer<typeof proactivityConfig>;

export const proactivityQueue = new Queue<{ followUpId: string }>('proactivity', {
  connection: createRedis(),
});

export async function getProactivityConfig(teamId: string): Promise<ProactivityConfig> {
  const raw = await getSetting<Partial<ProactivityConfig>>(PROACTIVITY_KEY(teamId));
  const defaults = proactivityConfig.parse({});
  if (!raw || typeof raw !== 'object') return defaults;
  return proactivityConfig.parse({
    ...defaults,
    ...raw,
    topics: { ...defaults.topics, ...(raw.topics ?? {}) },
    quietHours: { ...defaults.quietHours, ...(raw.quietHours ?? {}) },
  });
}

export async function setProactivityConfig(teamId: string, next: ProactivityConfig): Promise<ProactivityConfig> {
  const parsed = proactivityConfig.parse(next);
  await setSetting(PROACTIVITY_KEY(teamId), parsed);
  return parsed;
}

function todayKey(teamId: string, now: Date = new Date()): string {
  const day = now.toISOString().slice(0, 10);
  return `proactivity:wakeups:${teamId}:${day}`;
}

export async function getTodayProactivityUsage(teamId: string): Promise<{ wakeups: number }> {
  const raw = await redis.get(todayKey(teamId)).catch(() => null);
  return { wakeups: raw ? Number(raw) || 0 : 0 };
}

async function incrementDailyWakeup(teamId: string): Promise<number> {
  const key = todayKey(teamId);
  const n = await redis.incr(key).catch(() => 1);
  if (n === 1) await redis.expire(key, 48 * 3600).catch(() => {});
  return n;
}

/** 判断指定时刻是否处于勿扰时段（支持跨午夜区间，如 22:00 → 08:30） */
export function isInQuietHours(cfg: ProactivityConfig['quietHours'], now: Date = new Date()): boolean {
  if (!cfg.enabled) return false;
  const parseMin = (hhmm: string) => {
    const [h, m] = hhmm.split(':').map(Number);
    return h * 60 + m;
  };
  const start = parseMin(cfg.start);
  const end = parseMin(cfg.end);
  if (start === end) return false;

  let curMin: number;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: cfg.timezone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now);
    const h = Number(parts.find((p) => p.type === 'hour')?.value ?? '0') % 24;
    const m = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
    curMin = h * 60 + m;
  } catch {
    curMin = now.getHours() * 60 + now.getMinutes();
  }

  return start < end ? curMin >= start && curMin < end : curMin >= start || curMin < end;
}

export function buildFollowUpSignature(kind: string, key: string): string {
  return `proactive:${createHash('sha1').update(`${kind}:${key}`).digest('hex').slice(0, 16)}`;
}

async function resolvePrimaryBot(teamId: string, cfg: ProactivityConfig, fallbackBotId: string) {
  if (cfg.primaryBotId) {
    const [b] = await db
      .select()
      .from(schema.bots)
      .where(and(eq(schema.bots.id, cfg.primaryBotId), eq(schema.bots.teamId, teamId)));
    if (b) return b;
  }
  const [primary] = await db
    .select()
    .from(schema.bots)
    .where(and(eq(schema.bots.teamId, teamId), eq(schema.bots.isPrimary, true)));
  if (primary) return primary;
  const [fallback] = await db
    .select()
    .from(schema.bots)
    .where(and(eq(schema.bots.id, fallbackBotId), eq(schema.bots.teamId, teamId)));
  return fallback ?? null;
}

/**
 * 管线 A（0 Token 确定性捕获）：在每次运行结束时调用。
 * - 成功：自动消解该对话下所有未处理的 unfinished_work 跟进项与待处理建议，绝不发过时提醒；
 * - 失败：开启 Proactivity + unfinishedWork 时写入 follow_ups，延迟 2 分钟去抖后生成主助理决策卡。
 */
export async function captureRunOutcome(params: {
  run: typeof schema.runs.$inferSelect;
  bot: typeof schema.bots.$inferSelect;
  conv: typeof schema.conversations.$inferSelect | undefined;
  status: 'succeeded' | 'failed' | 'cancelled';
  error: string | undefined;
  patrol: boolean;
  recovering: boolean;
}): Promise<void> {
  const { run, bot, conv, status, error, patrol, recovering } = params;
  if (recovering || patrol) return;
  // 忽略内部辅助触发（复盘/互问/子任务），只追踪真实业务任务
  if (run.trigger === 'reflect' || run.trigger === 'exchange' || run.trigger === 'cloud') return;

  const signature = buildFollowUpSignature('unfinished_work', `${bot.id}:${run.conversationId}`);

  if (status === 'succeeded') {
    const now = new Date();
    const resolved = await db
      .update(schema.followUps)
      .set({ status: 'resolved', resolvedReason: '任务已成功完成', updatedAt: now })
      .where(
        and(
          eq(schema.followUps.teamId, bot.teamId),
          eq(schema.followUps.signature, signature),
          inArray(schema.followUps.status, ['active', 'triggered']),
        ),
      )
      .returning({ id: schema.followUps.id });

    if (resolved.length > 0) {
      await db
        .update(schema.suggestions)
        .set({ status: 'dismissed', decidedAt: now })
        .where(
          and(
            eq(schema.suggestions.teamId, bot.teamId),
            eq(schema.suggestions.kind, 'proactive'),
            eq(schema.suggestions.signature, signature),
            eq(schema.suggestions.status, 'pending'),
          ),
        );
      await publishTeam(bot.teamId, { type: 'bots-changed', botId: bot.id });
    }
    return;
  }

  if (status !== 'failed') return;

  const cfg = await getProactivityConfig(bot.teamId);
  if (!cfg.enabled || !cfg.topics.unfinishedWork) return;

  const convTitle = conv?.title?.trim() || '未命名任务';
  const errShort = (error || '执行异常中断').replace(/\s+/g, ' ').trim().slice(0, 220);
  const title = `${bot.name} 任务中断：${convTitle.slice(0, 40)}`;
  const context = `失败原因：${errShort}`;
  const triggerAt = new Date(Date.now() + FAILURE_DEBOUNCE_MS);
  const now = new Date();

  const [existing] = await db
    .select()
    .from(schema.followUps)
    .where(
      and(
        eq(schema.followUps.teamId, bot.teamId),
        eq(schema.followUps.signature, signature),
        eq(schema.followUps.status, 'active'),
      ),
    )
    .limit(1);

  let followUpId: string;
  if (existing) {
    followUpId = existing.id;
    await db
      .update(schema.followUps)
      .set({ sourceRunId: run.id, title, context, triggerAt, updatedAt: now })
      .where(eq(schema.followUps.id, existing.id));
  } else {
    followUpId = newId('fup');
    await db.insert(schema.followUps).values({
      id: followUpId,
      teamId: bot.teamId,
      sourceBotId: bot.id,
      sourceConversationId: run.conversationId,
      sourceRunId: run.id,
      kind: 'unfinished_work',
      title,
      context,
      triggerAt,
      signature,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    });
  }

  await proactivityQueue.add(
    'trigger',
    { followUpId },
    {
      jobId: `proactivity-${followUpId}-${run.id}`,
      delay: FAILURE_DEBOUNCE_MS,
      removeOnComplete: 50,
      removeOnFail: 50,
    },
  );
}

/**
 * BullMQ 消费：到期触发跟进项（Phase 1 全程 0 Token，确定性生成主助理待决策卡片）。
 */
export async function processFollowUpTrigger(followUpId: string): Promise<{ skipped?: string; suggestionId?: string }> {
  const [fup] = await db.select().from(schema.followUps).where(eq(schema.followUps.id, followUpId));
  if (!fup || fup.status !== 'active') return { skipped: 'not_active' };

  const cfg = await getProactivityConfig(fup.teamId);
  if (!cfg.enabled) return { skipped: 'disabled' };

  // 去重 & 静默冷却期（同签名已有 pending、7 天内被忽略、24 小时内被采纳 → 跳过）
  const [prev] = await db
    .select({ status: schema.suggestions.status, decidedAt: schema.suggestions.decidedAt })
    .from(schema.suggestions)
    .where(and(eq(schema.suggestions.teamId, fup.teamId), eq(schema.suggestions.signature, fup.signature)))
    .orderBy(desc(schema.suggestions.createdAt))
    .limit(1);

  if (prev) {
    if (prev.status === 'pending') {
      await db.update(schema.followUps).set({ status: 'triggered', updatedAt: new Date() }).where(eq(schema.followUps.id, fup.id));
      return { skipped: 'already_pending' };
    }
    const quietMs = prev.status === 'dismissed' ? PROACTIVITY_DISMISS_QUIET_MS : PROACTIVITY_ACCEPT_QUIET_MS;
    if (prev.decidedAt && Date.now() - prev.decidedAt.getTime() < quietMs) {
      await db.update(schema.followUps).set({ status: 'expired', resolvedReason: '冷却期内跳过', updatedAt: new Date() }).where(eq(schema.followUps.id, fup.id));
      return { skipped: 'cooldown' };
    }
  }

  const primaryBot = await resolvePrimaryBot(fup.teamId, cfg, fup.sourceBotId);
  if (!primaryBot) return { skipped: 'no_bot' };

  const [sourceBot] = await db.select({ id: schema.bots.id, name: schema.bots.name }).from(schema.bots).where(eq(schema.bots.id, fup.sourceBotId));
  const targetBotId = sourceBot?.id ?? primaryBot.id;
  const targetBotName = sourceBot?.name ?? primaryBot.name;

  const usage = await getTodayProactivityUsage(fup.teamId);
  const overLimit = usage.wakeups >= cfg.maxDailyWakeups;
  const quiet = overLimit || isInQuietHours(cfg.quietHours);
  const urgency: 'alert' | 'quiet' = quiet ? 'quiet' : 'alert';

  const actionPrompt =
    `上次执行异常中断（${fup.context}）。请先检查当前进度和已保存的文件/页面状态，不要重复已完成步骤，从断点继续完成任务；如遇登录失效或需人工确认，请直接发起接管或审批。`;

  const suggestionId = newId('sug');
  await db.insert(schema.suggestions).values({
    id: suggestionId,
    teamId: fup.teamId,
    botId: primaryBot.id,
    kind: 'proactive',
    title: fup.title,
    reason: fup.context,
    signature: fup.signature,
    payload: {
      followUpId: fup.id,
      followUpKind: fup.kind,
      targetBotId,
      targetBotName,
      actionPrompt,
      urgency,
      ...(fup.sourceConversationId ? { sourceConversationId: fup.sourceConversationId } : {}),
      ...(fup.sourceRunId ? { sourceRunId: fup.sourceRunId } : {}),
    },
  });

  await db
    .update(schema.followUps)
    .set({ status: 'triggered', updatedAt: new Date() })
    .where(eq(schema.followUps.id, fup.id));

  await incrementDailyWakeup(fup.teamId);
  await publishTeam(fup.teamId, { type: 'bots-changed', botId: primaryBot.id });

  if (urgency === 'alert') {
    await notify({
      botId: primaryBot.id,
      conversationId: fup.sourceConversationId ?? undefined,
      kind: 'suggestion',
      title: `主动跟进：${fup.title}`,
      body: `${fup.context}\n可在收件箱一键续跑或忽略。`,
    }).catch((e) => console.error('[proactivity] notify failed', e));
  }

  return { suggestionId };
}

/** 用户点击「去处理 / 一键续跑」：在源对话（若空闲）或新对话里启动目标 Bot 继续执行 */
export async function acceptProactiveSuggestion(
  s: typeof schema.suggestions.$inferSelect,
  actor: { type: string; id?: string | null; name?: string },
): Promise<{ botId: string; conversationId: string; runId: string }> {
  const [claimed] = await db
    .update(schema.suggestions)
    .set({ status: 'accepted', decidedAt: new Date() })
    .where(and(eq(schema.suggestions.id, s.id), eq(schema.suggestions.status, 'pending')))
    .returning();
  if (!claimed) throw Object.assign(new Error('这条主动跟进已经处理过了'), { statusCode: 409 });

  const targetBotId = s.payload.targetBotId || s.botId;
  const [bot] = await db
    .select()
    .from(schema.bots)
    .where(and(eq(schema.bots.id, targetBotId), eq(schema.bots.teamId, s.teamId)));
  if (!bot) throw Object.assign(new Error('目标 Bot 已不存在'), { statusCode: 404 });

  const prompt = s.payload.actionPrompt?.trim() || `请继续处理：${s.title}\n\n${s.reason}`;
  const sourceConvId = s.payload.sourceConversationId;

  // 优先复用原对话（如果存在且当前没有活跃运行），否则交给 startRun 新开对话
  let conversationId: string | null = null;
  if (sourceConvId) {
    const [conv] = await db
      .select({ id: schema.conversations.id })
      .from(schema.conversations)
      .where(and(eq(schema.conversations.id, sourceConvId), eq(schema.conversations.botId, bot.id)));
    if (conv) {
      const [busy] = await db
        .select({ id: schema.runs.id })
        .from(schema.runs)
        .where(and(eq(schema.runs.conversationId, conv.id), inArray(schema.runs.status, ['queued', 'running', 'waiting_approval'])))
        .limit(1);
      if (!busy) conversationId = conv.id;
    }
  }

  try {
    const r = await startRun({
      botId: bot.id,
      conversationId,
      text: prompt,
      trigger: 'user',
      authorUserId: actor.type === 'user' ? actor.id ?? null : null,
      title: `⚡ ${s.title}`.slice(0, 40),
    });
    if (s.payload.followUpId) {
      await db
        .update(schema.followUps)
        .set({ status: 'resolved', resolvedReason: '用户已采纳并触发续跑', updatedAt: new Date() })
        .where(eq(schema.followUps.id, s.payload.followUpId));
    }
    await db
      .update(schema.suggestions)
      .set({ payload: { ...s.payload, acceptedRunId: r.runId, acceptedConversationId: r.conversationId } })
      .where(eq(schema.suggestions.id, s.id));
    await publishTeam(s.teamId, { type: 'bots-changed', botId: bot.id });
    return { botId: bot.id, conversationId: r.conversationId, runId: r.runId };
  } catch (e) {
    await db.update(schema.suggestions).set({ status: 'pending', decidedAt: null }).where(eq(schema.suggestions.id, s.id));
    throw e;
  }
}
