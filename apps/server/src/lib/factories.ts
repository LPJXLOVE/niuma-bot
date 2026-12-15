/**
 * 流水线（Factory）：几个 Bot 按固定顺序接力，可以手动运行，也可以定时运行。
 *
 * - 定义存在设置表里（factories:<团队>），每次运行的进度存在 Redis（保留最近 30 次）。
 * - 每一步给对应的 Bot 新开一个对话；等这个对话里的任务（包括它派出去的）全部结束，
 *   把结果和产出文件交给下一步。最后一步做完通知你；某一步失败或被停止，整条停下并通知。
 */
import { and, asc, desc, eq, inArray, like } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { CronExpressionParser } from 'cron-parser';
import { checkCron, nextRunTimes } from './cron.js';
import { newId } from './id.js';
import { redis } from './redis.js';
import { getSetting, setSetting } from './settings.js';

export interface FactoryStep { botId: string; instruction: string }
export interface Factory {
  id: string; teamId: string; name: string; steps: FactoryStep[];
  cron: string | null; timezone: string; enabled: boolean; nextRunAt: string | null;
  createdAt: string; updatedAt: string;
}
type StepStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export interface FactoryRun {
  id: string; factoryId: string; factoryName: string; teamId: string;
  status: 'running' | 'succeeded' | 'failed' | 'cancelled';
  trigger: 'manual' | 'schedule'; input: string; startedAt: string; finishedAt: string | null; error: string | null;
  current: number;
  steps: { botId: string; botName: string; status: StepStatus; conversationId: string | null; result: string | null; startedAt: string | null; finishedAt: string | null }[];
}

const KEY = (teamId: string) => `factories:${teamId}`;
const RUN = (id: string) => `frun:${id}`;
const RUNS = (teamId: string) => `fruns:${teamId}`;
const CONV = (conversationId: string) => `frun:conv:${conversationId}`;
const TTL = 30 * 86_400;
const ACTIVE = ['queued', 'running', 'waiting_approval'] as const;

export const listFactories = async (teamId: string) => (await getSetting<Factory[]>(KEY(teamId))) ?? [];
export const saveFactories = (teamId: string, list: Factory[]) => setSetting(KEY(teamId), list);
/** 下一次运行时间：从 after（默认现在）往后算。定时触发时从这次的时间点往后算，worker 停过一阵也不会算错 */
export function nextAt(f: Pick<Factory, 'cron' | 'timezone' | 'enabled'>, after?: number): string | null {
  if (!f.cron || !f.enabled) return null;
  if (after === undefined) return nextRunTimes(f.cron, f.timezone, 1)[0] ?? null;
  try {
    return CronExpressionParser.parse(f.cron, { tz: f.timezone, currentDate: new Date(after) }).next().toDate().toISOString();
  } catch {
    return null;
  }
}

export async function getRun(id: string): Promise<FactoryRun | null> {
  const raw = await redis.get(RUN(id));
  return raw ? JSON.parse(raw) : null;
}
async function putRun(r: FactoryRun) {
  await redis.set(RUN(r.id), JSON.stringify(r), 'EX', TTL);
}
export async function listRuns(teamId: string, factoryId?: string, n = 10) {
  const ids = await redis.lrange(RUNS(teamId), 0, 29);
  const runs = (await Promise.all(ids.map(getRun))).filter((r): r is FactoryRun => !!r);
  return (factoryId ? runs.filter((r) => r.factoryId === factoryId) : runs).slice(0, n);
}

const textOf = (c: any): string =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p: any) => p?.type === 'text').map((p: any) => p.text).join('\n') : '';

/** 这一步的最终结果：对话里最后一轮的回复 */
async function stepResult(conversationId: string) {
  const [last] = await db.select({ runId: schema.runs.id }).from(schema.runs).where(eq(schema.runs.conversationId, conversationId)).orderBy(asc(schema.runs.createdAt)).then((rs) => rs.slice(-1));
  if (!last) return '';
  const msgs = await db.select({ content: schema.messages.content }).from(schema.messages)
    .where(and(eq(schema.messages.runId, last.runId), eq(schema.messages.role, 'assistant'))).orderBy(asc(schema.messages.seq));
  const { fullReply } = await import('./notify.js');
  return fullReply(msgs.map((m) => m.content)).trim();
}

/** 开始第 i 步 */
async function startStep(run: FactoryRun, i: number, prev: { botName: string; result: string; conversationId: string; botId: string } | null) {
  // 先记下走到了哪一步：这一步没能开始时，通知里也要说清是哪一步
  run.current = i;
  const factory = (await listFactories(run.teamId)).find((f) => f.id === run.factoryId);
  const step = factory?.steps[i];
  if (!factory || !step) return finish(run, 'failed', '流水线或这一步已被删除');
  const [bot] = await db.select().from(schema.bots).where(and(eq(schema.bots.id, step.botId), eq(schema.bots.teamId, run.teamId)));
  if (!bot) return finish(run, 'failed', `第 ${i + 1} 步的 Bot 已被删除`);

  // 上一步的产出文件：按最新更新时间排序并去重云端同步副本，放到这一步的 Bot 读得到的地方
  let files = '';
  if (prev) {
    const rawArts = await db.select({ path: schema.artifacts.path, sourcePath: schema.artifacts.sourcePath }).from(schema.artifacts)
      .where(and(eq(schema.artifacts.conversationId, prev.conversationId), eq(schema.artifacts.kind, 'file'))).orderBy(desc(schema.artifacts.updatedAt)).limit(30);
    const syncedLocal = new Set(rawArts.filter((a) => a.sourcePath && a.path?.startsWith('/workspace/')).map((a) => a.sourcePath!));
    const paths = rawArts.filter((a) => !(a.path && syncedLocal.has(a.path))).map((a) => a.path).filter((p): p is string => !!p).slice(0, 20);
    const [prevBot] = await db.select().from(schema.bots).where(eq(schema.bots.id, prev.botId));
    if (paths.length && prevBot) {
      const { handoffFiles, handedList } = await import('./handoff.js');
      files = `\n\n上一步的产出文件（已放到你读得到的地方）：\n${handedList(await handoffFiles(prevBot, bot, paths, `from-${prevBot.name}`))}`;
    }
  }
  const total = run.steps.length;
  const text = [
    `【流水线「${run.factoryName}」· 第 ${i + 1}/${total} 步】`,
    step.instruction.trim(),
    prev ? `\n## 上一步（${prev.botName}）的结果\n${prev.result || '（没有文字结果）'}${files}` : '',
    !prev && run.input.trim() ? `\n## 这次运行的输入\n${run.input.trim()}` : '',
    i < total - 1 ? '\n（你的结果会交给下一步，写清楚产出和要点；做完就结束，不用问用户。）' : '\n（这是最后一步，结果会直接给用户。）',
  ].filter(Boolean).join('\n');

  const { startRun } = await import('../queue/index.js');
  try {
    const r = await startRun({ botId: bot.id, text, trigger: 'factory', title: `流水线「${run.factoryName}」第 ${i + 1} 步` });
    run.current = i;
    run.steps[i] = { ...run.steps[i], status: 'running', conversationId: r.conversationId, startedAt: new Date().toISOString() };
    await redis.set(CONV(r.conversationId), run.id, 'EX', TTL);
    await putRun(run);
  } catch (e: any) {
    run.steps[i] = { ...run.steps[i], status: 'failed', finishedAt: new Date().toISOString() };
    await finish(run, 'failed', `第 ${i + 1} 步没能开始：${e?.message ?? e}`);
  }
}

async function finish(run: FactoryRun, status: FactoryRun['status'], error: string | null = null) {
  run.status = status;
  run.error = error;
  run.finishedAt = new Date().toISOString();
  // 正在做的那一步跟着结束；还没开始的保持「未开始」
  for (const s of run.steps) if (s.status === 'running') s.status = status === 'cancelled' ? 'cancelled' : 'failed';
  await putRun(run);
  const last = [...run.steps].reverse().find((s) => s.conversationId);
  if (!last) return;
  const { notify } = await import('./notify.js');
  if (status === 'succeeded') {
    await notify({ botId: last.botId, conversationId: last.conversationId, kind: 'done', title: `流水线「${run.factoryName}」完成`, body: (last.result ?? '').slice(0, 300) }).catch(() => {});
    import('./market.js').then((m) => m.onMarketFactoryFinished(run)).catch((e) => console.error('[market:factory]', e));
  } else if (status === 'failed') {
    await notify({ botId: last.botId, conversationId: last.conversationId, kind: 'failed', title: `流水线「${run.factoryName}」停在第 ${run.current + 1} 步`, body: error ?? '' }).catch(() => {});
  }
}

/** 运行一条流水线 */
export async function runFactory(teamId: string, factoryId: string, input = '', trigger: FactoryRun['trigger'] = 'manual') {
  const f = (await listFactories(teamId)).find((x) => x.id === factoryId);
  if (!f) throw Object.assign(new Error('流水线不存在'), { statusCode: 404 });
  if (!f.steps.length) throw Object.assign(new Error('流水线还没有步骤'), { statusCode: 400 });
  const bots = await db.select({ id: schema.bots.id, name: schema.bots.name }).from(schema.bots).where(and(eq(schema.bots.teamId, teamId), inArray(schema.bots.id, f.steps.map((s) => s.botId))));
  const name = new Map(bots.map((b) => [b.id, b.name]));
  const run: FactoryRun = {
    id: newId('frun'), factoryId: f.id, factoryName: f.name, teamId, status: 'running', trigger, input, current: 0,
    startedAt: new Date().toISOString(), finishedAt: null, error: null,
    steps: f.steps.map((s) => ({ botId: s.botId, botName: name.get(s.botId) ?? '（已删除）', status: 'pending', conversationId: null, result: null, startedAt: null, finishedAt: null })),
  };
  await putRun(run);
  await redis.multi().lpush(RUNS(teamId), run.id).ltrim(RUNS(teamId), 0, 29).exec();
  await startStep(run, 0, null);
  return (await getRun(run.id))!;
}

/**
 * 某个对话里的一轮结束了：如果它是流水线的一步，并且这一步（包括派出去的任务）都做完了，走下一步。
 */
export async function onConversationRunEnded(conversationId: string, status: string) {
  const runId = await redis.get(CONV(conversationId));
  if (!runId) return;
  const run = await getRun(runId);
  if (!run || run.status !== 'running') return;
  const i = run.steps.findIndex((s) => s.conversationId === conversationId);
  if (i < 0 || i !== run.current || run.steps[i].status !== 'running') return;
  // 停止 / 失败：整条停下
  if (status === 'cancelled' || status === 'failed') {
    run.steps[i] = { ...run.steps[i], status: status === 'cancelled' ? 'cancelled' : 'failed', finishedAt: new Date().toISOString() };
    return finish(run, status === 'cancelled' ? 'cancelled' : 'failed', status === 'cancelled' ? '第 ' + (i + 1) + ' 步被停止' : `第 ${i + 1} 步失败`);
  }
  // 这一步还没真正做完：对话里还有任务在跑，或派出去的还没回来
  const [busy] = await db.select({ id: schema.runs.id }).from(schema.runs).where(and(eq(schema.runs.conversationId, conversationId), inArray(schema.runs.status, [...ACTIVE]))).limit(1);
  const [out] = await db.select({ id: schema.runs.id }).from(schema.runs).where(and(eq(schema.runs.parentConversationId, conversationId), eq(schema.runs.trigger, 'delegate'), inArray(schema.runs.status, [...ACTIVE]))).limit(1);
  if (busy || out) return;
  // 简单的并发保护：同一步只推进一次
  if (!(await redis.set(`frun:advance:${run.id}:${i}`, '1', 'EX', TTL, 'NX'))) return;
  const result = await stepResult(conversationId);
  run.steps[i] = { ...run.steps[i], status: 'succeeded', result: result.slice(0, 8000), finishedAt: new Date().toISOString() };
  if (i === run.steps.length - 1) return finish(run, 'succeeded');
  await putRun(run);
  await startStep(run, i + 1, { botName: run.steps[i].botName, result, conversationId, botId: run.steps[i].botId });
}

/** 停止一次运行：停掉正在做的那一步（连同它派出去的） */
export async function cancelFactoryRun(run: FactoryRun) {
  if (run.status !== 'running') return run;
  const conv = run.steps[run.current]?.conversationId;
  if (conv) {
    const active = await db.select().from(schema.runs).where(and(eq(schema.runs.conversationId, conv), inArray(schema.runs.status, [...ACTIVE])));
    const { cancelRun, cancelDelegations } = await import('./run-control.js');
    for (const r of active) await cancelRun(r, { cascade: true });
    await cancelDelegations(conv);
  }
  run.steps[run.current] = { ...run.steps[run.current], status: 'cancelled', finishedAt: new Date().toISOString() };
  await finish(run, 'cancelled', '你停止了这次运行');
  return run;
}

/** 从失败或停止的那一步断点续跑：保留前序已完成步骤的结果与产出文件 */
export async function resumeFactoryRun(teamId: string, runId: string) {
  const run = await getRun(runId);
  if (!run || run.teamId !== teamId) throw Object.assign(new Error('运行记录不存在'), { statusCode: 404 });
  if (run.status !== 'failed' && run.status !== 'cancelled') {
    throw Object.assign(new Error('只能续跑失败或已停止的流水线'), { statusCode: 409 });
  }
  const idx = run.steps.findIndex((s) => s.status === 'failed' || s.status === 'cancelled');
  const i = idx >= 0 ? idx : Math.max(0, Math.min(run.current, run.steps.length - 1));
  run.status = 'running';
  run.error = null;
  run.finishedAt = null;
  run.current = i;
  for (let k = i; k < run.steps.length; k++) {
    run.steps[k] = { ...run.steps[k], status: 'pending', conversationId: null, result: null, startedAt: null, finishedAt: null };
    await redis.del(`frun:advance:${run.id}:${k}`);
  }
  await putRun(run);
  const prevStep = i > 0 ? run.steps[i - 1] : null;
  const prev = prevStep && prevStep.conversationId
    ? { botName: prevStep.botName, result: prevStep.result ?? '', conversationId: prevStep.conversationId, botId: prevStep.botId }
    : null;
  await startStep(run, i, prev);
  return (await getRun(run.id))!;
}

/** 定时运行：每分钟检查一次到点的流水线（上一次还没跑完就跳过这次） */
export async function pollFactories(at = Date.now()) {
  const rows = await db.select({ key: schema.settings.key }).from(schema.settings).where(like(schema.settings.key, 'factories:%'));
  const now = at;
  for (const { key } of rows) {
    const teamId = key.slice('factories:'.length);
    const list = await listFactories(teamId);
    let changed = false;
    for (const f of list) {
      if (!f.enabled || !f.cron || !f.nextRunAt || Date.parse(f.nextRunAt) > now) continue;
      // 抢占这一次（多个 worker 时只跑一次）
      if (!(await redis.set(`frun:tick:${f.id}:${f.nextRunAt}`, '1', 'EX', 86_400, 'NX'))) continue;
      // 从这次的时间点往后算；错过了好几次（worker 停过）也只补跑一次
      f.nextRunAt = nextAt(f, Math.max(now, Date.parse(f.nextRunAt)));
      changed = true;
      const running = (await listRuns(teamId, f.id, 1))[0];
      if (running?.status === 'running') continue;
      await runFactory(teamId, f.id, '', 'schedule').catch((e) => console.error('[factory]', f.name, e?.message ?? e));
    }
    if (changed) await saveFactories(teamId, list);
  }
}


// ---------- 创建 / 修改 / 删除（页面、接口和 Bot 的聊天工具共用同一套校验） ----------
const bad = (msg: string, statusCode = 400) => Object.assign(new Error(msg), { statusCode });

export interface FactoryInput {
  name: string; steps: FactoryStep[]; cron?: string | null; timezone?: string; enabled?: boolean;
}

async function assertTeamBots(teamId: string, ids: string[]) {
  const rows = await db.select({ id: schema.bots.id }).from(schema.bots).where(and(eq(schema.bots.teamId, teamId), inArray(schema.bots.id, ids)));
  const ok = new Set(rows.map((r) => r.id));
  if (ids.some((id) => !ok.has(id))) throw bad('步骤里有不在这个团队的 Bot');
}

export async function createFactory(teamId: string, b: FactoryInput): Promise<Factory> {
  await assertTeamBots(teamId, b.steps.map((s) => s.botId));
  const timezone = b.timezone ?? 'Asia/Shanghai';
  if (b.cron) checkCron(b.cron, timezone);
  const now = new Date().toISOString();
  const f: Factory = { id: newId('fac'), teamId, name: b.name, steps: b.steps, cron: b.cron || null, timezone, enabled: b.enabled ?? true, nextRunAt: null, createdAt: now, updatedAt: now };
  f.nextRunAt = nextAt(f);
  const list = await listFactories(teamId);
  if (list.length >= 50) throw bad('最多 50 条流水线');
  await saveFactories(teamId, [...list, f]);
  return f;
}

export async function updateFactory(teamId: string, id: string, b: Partial<FactoryInput>): Promise<Factory> {
  const list = await listFactories(teamId);
  const f = list.find((x) => x.id === id);
  if (!f) throw bad('流水线不存在', 404);
  if (b.steps) await assertTeamBots(teamId, b.steps.map((s) => s.botId));
  Object.assign(f, {
    ...(b.name !== undefined ? { name: b.name } : {}), ...(b.steps ? { steps: b.steps } : {}),
    ...(b.cron !== undefined ? { cron: b.cron || null } : {}), ...(b.timezone ? { timezone: b.timezone } : {}),
    ...(b.enabled !== undefined ? { enabled: b.enabled } : {}), updatedAt: new Date().toISOString(),
  });
  if (f.cron) checkCron(f.cron, f.timezone);
  f.nextRunAt = nextAt(f);
  await saveFactories(teamId, list);
  return f;
}

export async function deleteFactory(teamId: string, id: string) {
  await saveFactories(teamId, (await listFactories(teamId)).filter((f) => f.id !== id));
}
