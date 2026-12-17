/**
 * 定时任务的公共逻辑：设置页、Bot 在对话里创建、Webhook 触发都走这里，规则只有一套。
 *
 * 限制（和 Grok Bot 一致）：每个 Bot 最多 50 个；按时间执行的间隔不少于 5 分钟；
 * 每个定时任务每小时最多 200 次、每个团队每小时最多 300 次；每个定时任务保留最近 20 次运行记录。
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { checkCron, checkRunAt, localTime, nextRuns, zonedToUtc } from './cron.js';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { newId } from './id.js';
import { redis } from './redis.js';
import { decrypt, encrypt } from './crypto.js';
import { removeRoutineSchedule, startRun, syncRoutine } from '../queue/index.js';
import { eventSourceSchema } from './event-source-rules.js';
import { deleteSetting, getSetting, setSetting } from './settings.js';
import { normalizeWebhookFilter, webhookFilterSchema, type WebhookFilter } from './webhook-rules.js';
import { clearWebhookDeliveries } from './webhook-deliveries.js';
import { readRelayPublicUrl } from './relay-public-url.js';
import { dataDir } from './paths.js';

const NEW_TOPIC_KEY = (routineId: string) => `routine-new-topic:${routineId}`;
export const getRoutineNewTopic = async (routineId: string) => Boolean(await getSetting<boolean>(NEW_TOPIC_KEY(routineId)));
export async function setRoutineNewTopic(routineId: string, enabled: boolean) {
  if (enabled) await setSetting(NEW_TOPIC_KEY(routineId), true);
  else await deleteSetting(NEW_TOPIC_KEY(routineId));
}

const WEBHOOK_FILTER_KEY = (routineId: string) => `routine-webhook-filter:${routineId}`;
export const getRoutineWebhookFilter = async (routineId: string): Promise<WebhookFilter | null> =>
  normalizeWebhookFilter(await getSetting<WebhookFilter>(WEBHOOK_FILTER_KEY(routineId)));
export async function setRoutineWebhookFilter(routineId: string, filter: WebhookFilter | null | undefined) {
  const norm = normalizeWebhookFilter(filter);
  if (norm) await setSetting(WEBHOOK_FILTER_KEY(routineId), norm);
  else await deleteSetting(WEBHOOK_FILTER_KEY(routineId));
}

/**
 * 定时任务 Webhook 的公网地址前缀。环境变量是管理员明确配置的，优先；其次是桌面端外网回调（Niuma Relay）分到的地址。
 * 注意：Relay 只放行 /api/webhooks/routines/*，所以这个函数只能给定时任务用；
 * 飞书、企业微信等回调要显示公网地址时不能直接用它，否则会显示一个打不通（404）的地址。
 */
export function webhookPublicBaseUrl(): string | null {
  const raw = (process.env.WEBHOOK_PUBLIC_URL || process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  return raw || readRelayPublicUrl(dataDir);
}

export type Routine = typeof schema.routines.$inferSelect;

export const MAX_ROUTINES_PER_BOT = 50;
export const RUN_HISTORY = 20;
const PER_ROUTINE_HOURLY = 200;
const PER_TEAM_HOURLY = 300;

export const routineBody = z.object({
  name: z.string().trim().min(1).max(80),
  triggerType: z.enum(['cron', 'email', 'webhook', 'once', 'github', 'event_source']).default('cron'),
  eventSource: eventSourceSchema.nullish(),
  cron: z.string().default(''),
  /** 一次性：ISO 时间（带时区），或本地时间 "YYYY-MM-DD HH:mm"（按 timezone 换算） */
  runAt: z.union([z.string(), z.date()]).nullish(),
  /** 一次性提醒在哪个对话里执行（Bot 在对话里创建时就是那个对话，到时候能接着上下文） */
  conversationId: z.string().nullish(),
  emailFilter: z.object({ from: z.string().optional(), subject: z.string().optional() }).nullish(),
  githubFilter: z.object({ repo: z.string().trim().regex(/^[\w.-]+\/[\w.-]+$/, '仓库写成 owner/name'), events: z.array(z.enum(['pull_request', 'issues', 'comment', 'review', 'push', 'ci'])).min(1, '至少选一种事件'), secret: z.string().min(1, '选择保险箱里的 GitHub 令牌'), includeSelf: z.boolean().optional() }).nullish(),
  timezone: z.string().default('Asia/Shanghai'),
  prompt: z.string().trim().min(1),
  enabled: z.boolean().default(true),
  /** 定时任务：每次触发自动新开独立会话/期次（群聊新开子话题，单聊新开独立对话，不污染历史上下文） */
  newTopic: z.boolean().optional(),
  /** 巡视：只看不改，发现的问题写成建议（见 lib/patrol.ts） */
  patrol: z.boolean().optional(),
  /** Webhook 前置事件过滤（不命中直接返回 ignored，不唤醒模型） */
  webhookFilter: webhookFilterSchema.nullish(),
});
export type RoutineInput = z.infer<typeof routineBody>;
/** 修改用：不能带默认值，否则只改 enabled 时也会把触发方式重置成 cron */
export const routinePatch = z.object({
  name: z.string().trim().min(1).max(80),
  triggerType: z.enum(['cron', 'email', 'webhook', 'once', 'github', 'event_source']),
  eventSource: eventSourceSchema.nullish(),
  cron: z.string(),
  runAt: z.union([z.string(), z.date()]).nullish(),
  emailFilter: z.object({ from: z.string().optional(), subject: z.string().optional() }).nullish(),
  githubFilter: z.object({ repo: z.string().trim().regex(/^[\w.-]+\/[\w.-]+$/, '仓库写成 owner/name'), events: z.array(z.enum(['pull_request', 'issues', 'comment', 'review', 'push', 'ci'])).min(1, '至少选一种事件'), secret: z.string().min(1, '选择保险箱里的 GitHub 令牌'), includeSelf: z.boolean().optional() }).nullish(),
  timezone: z.string(),
  prompt: z.string().trim().min(1),
  enabled: z.boolean(),
  newTopic: z.boolean(),
  patrol: z.boolean(),
  webhookFilter: webhookFilterSchema.nullish(),
}).partial();

export { checkCron, nextRuns };

/** runAt 统一成 Date：带时区的 ISO 直接解析；不带时区的按 Bot 的时区当本地时间 */
function toDate(v: string | Date | null | undefined, timezone: string): Date | null {
  if (!v) return null;
  if (v instanceof Date) return v;
  return /[zZ]|[+-]\d{2}:?\d{2}$/.test(v.trim()) ? new Date(v) : zonedToUtc(v, timezone);
}

const bad = (msg: string) => Object.assign(new Error(msg), { statusCode: 400 });

function validate(b: { triggerType: string; cron: string; timezone: string; runAt?: Date | null; githubFilter?: unknown; eventSource?: unknown }) {
  if (b.triggerType === 'cron') {
    if (!b.cron.trim()) throw bad('请填写执行时间（cron 表达式）');
    checkCron(b.cron, b.timezone);
  }
  if (b.triggerType === 'event_source' && !b.eventSource) throw bad('请填写条件触发的设置');
  if (b.triggerType === 'github' && !b.githubFilter) throw bad('请填写 GitHub 仓库、事件和令牌');
  if (b.triggerType === 'once') {
    if (!b.runAt) throw bad('请填写提醒时间');
    checkRunAt(b.runAt);
  }
}

/** 条件触发：连接器要在这个团队里，工具必须是只读的 */
async function checkEventSource(botId: string, cfg: NonNullable<RoutineInput['eventSource']>) {
  const [bot] = await db.select({ teamId: schema.bots.teamId }).from(schema.bots).where(eq(schema.bots.id, botId));
  if (!bot) throw bad('Bot 不存在');
  await (await import('./event-source.js')).assertReadOnlyTool(bot.teamId, cfg.connectorId, cfg.tool);
}

/** GitHub 触发用的令牌要在这个团队的保险箱里 */
async function checkGithubSecret(botId: string, name?: string) {
  const [bot] = await db.select({ teamId: schema.bots.teamId }).from(schema.bots).where(eq(schema.bots.id, botId));
  const { getSecret } = await import('./vault.js');
  if (!name || !bot || !(await getSecret(bot.teamId, name))) throw bad(`保险箱里没有名为 ${name ?? '（未填）'} 的令牌，先到保险箱添加 GitHub 令牌`);
}

export async function createRoutine(botId: string, raw: RoutineInput): Promise<Routine> {
  const { newTopic, webhookFilter, ...restRaw } = raw;
  const input = { ...restRaw, runAt: restRaw.triggerType === 'once' ? toDate(restRaw.runAt, restRaw.timezone) : null };
  validate(input);
  if (input.triggerType === 'github') await checkGithubSecret(botId, input.githubFilter?.secret);
  if (input.triggerType === 'event_source') await checkEventSource(botId, input.eventSource!);
  const [targetConv] = input.conversationId
    ? await db.select({ kind: schema.conversations.kind }).from(schema.conversations).where(eq(schema.conversations.id, input.conversationId))
    : [];
  const isGroup = targetConv?.kind === 'group';
  const count = isGroup ? (await listGroupRoutines(input.conversationId!)).length : (await listBotRoutines(botId)).length;
  if (count >= MAX_ROUTINES_PER_BOT) throw bad(`每个${isGroup ? '群聊' : 'Bot'}最多 ${MAX_ROUTINES_PER_BOT} 个定时任务`);
  const [r] = await db
    .insert(schema.routines)
    .values({ id: newId('rtn'), botId, ...input, cron: input.triggerType === 'cron' ? input.cron.trim() : '', eventSource: input.triggerType === 'event_source' ? input.eventSource : null, webhookKey: input.triggerType === 'webhook' ? encrypt(newWebhookKey()) : null })
    .returning();
  if (newTopic) await setRoutineNewTopic(r.id, true);
  if (input.triggerType === 'webhook' && webhookFilter) await setRoutineWebhookFilter(r.id, webhookFilter);
  try {
    await syncRoutine(r);
  } catch (e: any) {
    await deleteSetting(NEW_TOPIC_KEY(r.id)).catch(() => {});
    await deleteSetting(WEBHOOK_FILTER_KEY(r.id)).catch(() => {});
    await db.delete(schema.routines).where(eq(schema.routines.id, r.id));
    throw bad(`定时任务保存失败：${e.message}`);
  }
  return r;
}

export async function updateRoutine(r: Routine, raw: Partial<RoutineInput>): Promise<Routine> {
  const { newTopic, webhookFilter, ...restRaw } = raw;
  const tz = restRaw.timezone ?? r.timezone;
  const patch = { ...restRaw, ...(restRaw.runAt !== undefined ? { runAt: toDate(restRaw.runAt, tz) } : {}) } as Omit<Partial<RoutineInput>, 'runAt' | 'newTopic' | 'webhookFilter'> & { runAt?: Date | null };
  const next = { ...r, ...patch };
  // 已经执行过（自动关闭）的一次性提醒，只改别的字段时不再检查时间
  if (!(next.triggerType === 'once' && restRaw.runAt === undefined && !restRaw.enabled)) validate(next);
  if (next.triggerType === 'github' && restRaw.githubFilter) await checkGithubSecret(r.botId, restRaw.githubFilter.secret);
  const esChanged = restRaw.eventSource !== undefined || (restRaw.triggerType !== undefined && restRaw.triggerType !== r.triggerType);
  if (next.triggerType === 'event_source' && esChanged && next.eventSource) await checkEventSource(r.botId, next.eventSource as NonNullable<RoutineInput['eventSource']>);
  const set: Partial<Routine> = { ...patch } as Partial<Routine>;
  if (next.triggerType === 'webhook' && !r.webhookKey) set.webhookKey = encrypt(newWebhookKey());
  if (patch.cron !== undefined) set.cron = patch.cron.trim();
  // 常驻授权是针对「这件事」批准的：说明或触发方式变了，就不再适用，要用户重新批准
  if (r.grants?.length && ((patch.prompt !== undefined && patch.prompt !== r.prompt) || (patch.triggerType !== undefined && patch.triggerType !== r.triggerType))) set.grants = null;
  const [u] = Object.keys(set).length ? await db.update(schema.routines).set(set).where(eq(schema.routines.id, r.id)).returning() : [r];
  if (newTopic !== undefined) await setRoutineNewTopic(r.id, newTopic);
  if (webhookFilter !== undefined) await setRoutineWebhookFilter(r.id, next.triggerType === 'webhook' ? webhookFilter : null);
  await syncRoutine(u);
  // 条件触发改了设置：重新建立基线
  if (esChanged || restRaw.enabled === true) await (await import('./event-source.js')).resetEventState(r.id);
  return u;
}

export async function deleteRoutine(id: string) {
  await removeRoutineSchedule(id);
  await deleteSetting(NEW_TOPIC_KEY(id)).catch(() => {});
  await deleteSetting(WEBHOOK_FILTER_KEY(id)).catch(() => {});
  await clearWebhookDeliveries(id).catch(() => {});
  await (await import('./event-source.js')).resetEventState(id).catch(() => {});
  await db.delete(schema.routines).where(eq(schema.routines.id, id));
}

// ---------------- Webhook ----------------

const newWebhookKey = () => `obk_${randomBytes(24).toString('base64url')}`;

export function webhookKeyOf(r: Routine): string | null {
  try {
    return r.webhookKey ? decrypt(r.webhookKey) : null;
  } catch {
    return null;
  }
}

export async function rotateWebhookKey(r: Routine): Promise<string> {
  const key = newWebhookKey();
  await db.update(schema.routines).set({ webhookKey: encrypt(key) }).where(eq(schema.routines.id, r.id));
  return key;
}

export function checkWebhookKey(r: Routine, given: string): boolean {
  const key = webhookKeyOf(r);
  if (!key || !given) return false;
  const a = Buffer.from(key);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------------- Webhook 去重 ----------------

/** 第一次见到这次投递返回 null（调用方继续执行）；重复的返回之前那次的 runId（可能还没生成，是空串） */
export async function claimDelivery(d: { key: string; ttl: number }): Promise<string | null> {
  const ok = await redis.set(d.key, '', 'EX', d.ttl, 'NX');
  if (ok) return null;
  return (await redis.get(d.key)) ?? '';
}
export const finishDelivery = (d: { key: string; ttl: number }, runId: string) => redis.set(d.key, runId, 'EX', d.ttl);
/** 没有真正开始（被限频、出错）时放开，对方重试才有机会成功 */
export const releaseDelivery = (d: { key: string }) => redis.del(d.key);

// ---------------- 运行 ----------------

/** 每小时次数限制：超过时抛出 Automation run rate limit exceeded */
async function takeQuota(r: Routine, teamId: string) {
  const hour = Math.floor(Date.now() / 3_600_000);
  const keys = [`routine-rate:${r.id}:${hour}`, `routine-rate:team:${teamId}:${hour}`];
  const [a, b] = await Promise.all(keys.map((k) => redis.incr(k)));
  await Promise.all(keys.map((k) => redis.expire(k, 3700)));
  if (a > PER_ROUTINE_HOURLY || b > PER_TEAM_HOURLY) {
    await Promise.all(keys.map((k) => redis.decr(k)));
    throw Object.assign(new Error(`Automation run rate limit exceeded（每个定时任务每小时最多 ${PER_ROUTINE_HOURLY} 次，每个团队最多 ${PER_TEAM_HOURLY} 次）`), { statusCode: 429, retryable: true }); // 一小时内就恢复，和「团队每月额度用完」（同样是 429，但不会很快恢复）要分开
  }
}

export function serializeRoutine(r: Routine, newTopic?: boolean, webhookFilter?: WebhookFilter | null) {
  return {
    ...r,
    ...(newTopic !== undefined ? { newTopic } : {}),
    ...(webhookFilter !== undefined ? { webhookFilter } : {}),
    webhookKey: undefined,
    webhookPath: r.triggerType === 'webhook' ? `/api/webhooks/routines/${r.id}` : null,
    nextRunAt: r.enabled
      ? (r.triggerType === 'cron' ? (nextRuns(r.cron, r.timezone, 1)[0] ?? null) : r.triggerType === 'once' ? (r.runAt?.toISOString() ?? null) : null)
      : null,
  };
}

export async function serializeRoutineWithOpts(r: Routine) {
  const [newTopic, webhookFilter] = await Promise.all([
    getRoutineNewTopic(r.id),
    r.triggerType === 'webhook' ? getRoutineWebhookFilter(r.id) : Promise.resolve(null),
  ]);
  return serializeRoutine(r, newTopic, webhookFilter);
}

/** 查询单个 Bot 自己的定时任务（排除绑定到群聊的定时任务） */
export async function listBotRoutines(botId: string): Promise<Routine[]> {
  const rows = await db
    .select({ routine: schema.routines, convKind: schema.conversations.kind })
    .from(schema.routines)
    .leftJoin(schema.conversations, eq(schema.routines.conversationId, schema.conversations.id))
    .where(eq(schema.routines.botId, botId))
    .orderBy(schema.routines.createdAt);
  return rows.filter((x) => x.convKind !== 'group').map((x) => x.routine);
}

/** 查询某个群聊的定时任务 */
export async function listGroupRoutines(groupId: string): Promise<Routine[]> {
  return db
    .select()
    .from(schema.routines)
    .where(eq(schema.routines.conversationId, groupId))
    .orderBy(schema.routines.createdAt);
}

/** 删除群聊时一并移除所有绑定到该群的定时任务与调度；普通对话删除时仅解绑历史 conversationId */
export async function cleanupConversationRoutines(conversationId: string, isGroup: boolean) {
  if (isGroup) {
    const rows = await listGroupRoutines(conversationId);
    for (const r of rows) await deleteRoutine(r.id);
  } else {
    await db.update(schema.routines).set({ conversationId: null }).where(eq(schema.routines.conversationId, conversationId));
  }
}

/** 运行一次定时任务（定时、测试、Webhook、邮件都走这里），结果进入它自己的对话或群聊 */
export async function fireRoutine(r: Routine, opts: { source: 'cron' | 'test' | 'webhook' | 'email' | 'github' | 'event'; extra?: string; title?: string; attachments?: any[]; conversationId?: string }) {
  const reuseConvId = opts.conversationId ?? null;
  const [conv] = (reuseConvId ?? r.conversationId)
    ? await db.select().from(schema.conversations).where(eq(schema.conversations.id, (reuseConvId ?? r.conversationId)!))
    : [];
  const isGroup = conv?.kind === 'group';

  const label = { cron: r.triggerType === 'once' ? '（到了你约定的时间）' : '', test: '（测试运行）', webhook: '（Webhook 触发）', email: '（收到邮件）', github: '（GitHub 事件）', event: '（条件触发）' }[opts.source];
  const { PATROL_INSTRUCTION } = await import('./patrol.js');
  const text = `【${r.patrol ? '巡视' : '定时任务'}：${r.name}】${label}\n${r.prompt}${r.patrol ? `\n\n${PATROL_INSTRUCTION}` : ''}${opts.extra ? `\n\n---\n${opts.extra}` : ''}`;

  if (isGroup && conv) {
    const { attachChain, createGroupTopic, enqueueInbox, groupMembers, resolveSpeakers, rootGroupOf } = await import('./groups.js');
    const root = await rootGroupOf(conv);
    const members = await groupMembers(root);
    if (!members.length) throw bad('群聊没有可用成员');
    await takeQuota(r, members[0].teamId);
    let targetConv = conv;
    if (!reuseConvId && (await getRoutineNewTopic(r.id))) {
      const stamp = new Date().toLocaleDateString('sv-SE', { timeZone: r.timezone || 'Asia/Shanghai' });
      const topicTitle = `${r.name} · ${stamp}`.slice(0, 60);
      targetConv = await createGroupTopic(root, { title: topicTitle, goal: r.prompt.replace(/\s+/g, ' ').slice(0, 140) });
      const { publishTeam } = await import('./notify.js');
      await publishTeam(members[0].teamId, { type: 'groups-changed' }).catch(() => {});
    }
    const speakers = await resolveSpeakers(targetConv, r.prompt);
    const speakerId = speakers[0] || members[0].id;
    const trailingQueue = speakers.slice(1);
    let res: { conversationId: string; runId: string; queued?: boolean };
    try {
      res = await startRun({
        botId: speakerId,
        conversationId: targetConv.id,
        text,
        trigger: 'routine',
        routineId: r.id,
        attachments: opts.attachments,
      });
      if (trailingQueue.length) await attachChain(res.runId, { queue: trailingQueue });
    } catch (e: any) {
      if (e?.statusCode === 409) {
        // 目标 Bot 正在发言：排进群聊 inbox 并保留后续链条，等它空闲后自动运行，不丢任务
        await enqueueInbox(
          targetConv,
          { kind: 'wake', botId: speakerId, note: text, routineId: r.id, trigger: 'routine', ...(trailingQueue.length ? { chain: { queue: trailingQueue } } : {}) },
          startRun,
        );
        res = { conversationId: targetConv.id, runId: '', queued: true };
      } else {
        throw e;
      }
    }
    await db
      .update(schema.routines)
      .set({
        lastRunAt: new Date(),
        ...(r.botId !== members[0].id ? { botId: members[0].id } : {}),
        ...(r.triggerType === 'once' && opts.source === 'cron' ? { enabled: false } : {}),
      })
      .where(eq(schema.routines.id, r.id));
    await pruneHistory(r.id);
    return res;
  }

  const [bot] = await db.select({ teamId: schema.bots.teamId }).from(schema.bots).where(eq(schema.bots.id, r.botId));
  if (!bot) throw bad('Bot 不存在');
  await takeQuota(r, bot.teamId);
  const perEvent = opts.source === 'email' || opts.source === 'github';
  const freshConv = !reuseConvId && (perEvent || (await getRoutineNewTopic(r.id)));
  const stamp = new Date().toLocaleDateString('sv-SE', { timeZone: r.timezone || 'Asia/Shanghai' });
  const res = await startRun({
    botId: r.botId,
    // 邮件、GitHub 或开启「每次触发新开对话」的定时任务，每次新开独立对话，避免上下文无限滚雪球；失败重试时留在原对话
    conversationId: reuseConvId ?? (freshConv ? null : r.conversationId),
    text,
    trigger: 'routine',
    routineId: r.id,
    title: opts.title ?? (!perEvent && freshConv ? `⏰ ${r.name} · ${stamp}` : `⏰ ${r.name}`),
    attachments: opts.attachments,
  });
  await db
    .update(schema.routines)
    .set({ lastRunAt: new Date(), ...(reuseConvId || freshConv ? {} : { conversationId: res.conversationId }), ...(r.triggerType === 'once' && opts.source === 'cron' ? { enabled: false } : {}) })
    .where(eq(schema.routines.id, r.id));
  await pruneHistory(r.id);
  const { publishTeam } = await import('./notify.js');
  await publishTeam(bot.teamId, { type: 'bots-changed', botId: r.botId, conversationId: res.conversationId }).catch(() => {});
  return res;
}

/** 只保留最近 20 次运行记录的关联（运行本身和对话不删，只是不再算在这个定时任务名下） */
async function pruneHistory(routineId: string) {
  const rows = await db.select({ id: schema.runs.id }).from(schema.runs).where(eq(schema.runs.routineId, routineId)).orderBy(desc(schema.runs.createdAt));
  const old = rows.slice(RUN_HISTORY).map((x) => x.id);
  if (old.length) await db.update(schema.runs).set({ routineId: null }).where(and(eq(schema.runs.routineId, routineId), inArray(schema.runs.id, old)));
}

export async function routineHistory(routineId: string) {
  return db
    .select({ id: schema.runs.id, conversationId: schema.runs.conversationId, status: schema.runs.status, error: schema.runs.error, createdAt: schema.runs.createdAt, finishedAt: schema.runs.finishedAt })
    .from(schema.runs)
    .where(eq(schema.runs.routineId, routineId))
    .orderBy(desc(schema.runs.createdAt))
    .limit(RUN_HISTORY);
}

/** 给模型和前端看的定时任务描述 */
export function describeRoutine(r: Routine) {
  return {
    id: r.id,
    name: r.name,
    enabled: r.enabled,
    ...(r.patrol ? { patrol: '巡视：只看不改，发现的问题写成建议给用户' } : {}),
    trigger:
      r.triggerType === 'cron'
        ? `按时间：${r.cron}（${r.timezone}）`
        : r.triggerType === 'once'
          ? `一次性：${r.runAt ? localTime(r.runAt, r.timezone) : '未设置'}（${r.timezone}）${r.enabled ? '' : '，已执行或已暂停'}`
          : r.triggerType === 'event_source'
          ? `条件触发：每 ${r.eventSource?.everyMinutes ?? '?'} 分钟查一次「${r.eventSource?.tool ?? ''}」，有符合条件的${r.eventSource?.fireOn === 'changed' ? '新内容或变化' : '新内容'}才执行`
          : r.triggerType === 'github'
          ? `GitHub 事件：${r.githubFilter?.repo}（${r.githubFilter?.events.join('、')}）`
          : r.triggerType === 'email'
          ? `收到邮件时${r.emailFilter?.from ? `，发件人包含「${r.emailFilter.from}」` : ''}${r.emailFilter?.subject ? `，主题包含「${r.emailFilter.subject}」` : ''}`
          : '外部系统调用 Webhook 时',
    ...(r.triggerType === 'cron' && r.enabled ? { nextRuns: nextRuns(r.cron, r.timezone) } : {}),
    prompt: r.prompt,
    lastRunAt: r.lastRunAt,
  };
}
