/**
 * 失败后自救：无人值守的运行遇到临时故障时，自动「从断点继续」一次，不打扰用户。
 *
 * - 只管没人盯着的运行：群聊里的发言、并行子任务、定时任务、流水线的一步。
 *   用户在场的单聊、普通委派（委派方按子任务数汇总，换一次运行会对不上）暂不自动重试。
 * - 临时故障（网络、网关超时、服务过载、进程中断）等一会儿再继续；步数用完直接接着做。
 *   额度用完、配置或参数错误重试也没用，照旧通知用户。
 * - 中断那一刻有「发出去但没拿到结果」的改动类工具调用（不知道到底执行了没有）：不自动继续，交给用户确认。
 *   只读工具（读文件、搜索、看网页、截图）重复一次无害，不影响。
 * - 每个任务只自动重试一次：重试出来的运行再失败就照旧通知用户，并说明已经自动重试过。
 */
import { and, asc, eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { inflightToolsKey } from './events.js';
import { redis } from './redis.js';

export type FailureKind = 'transient' | 'step_limit' | 'quota' | 'other';

const QUOTA_RE = /hit your .{0,24}limit|credits? balance is too low|insufficient[_ ]quota|quota (?:exceeded|exhausted)|exceeded your current quota|余额不足|额度(?:已)?用(?:完|尽)/i;
const STEP_RE = /步上限|step limit|maximum (?:number of )?steps/i;
const TRANSIENT_RE = /执行进程中断|进程已退出|退出码|未正常完成即退出|^interrupted$|gateway time-?out|bad gateway|service unavailable|temporarily unavailable|overloaded|cannot connect to api|network error|安全连接建立失败|socket (?:hang up|disconnected)|econnreset|econnrefused|etimedout|fetch failed|failed to process successful response|internal server error|\b(?:502|503|504|529)\b|timed out|连接超时|请求超时/i;

/** 按错误信息判断这次失败是哪一类（只看文字，宁可判成「其他」也不乱重试） */
export function classifyFailure(error: string | null | undefined): FailureKind {
  const e = (error ?? '').trim();
  if (!e) return 'other';
  if (QUOTA_RE.test(e)) return 'quota';
  if (STEP_RE.test(e)) return 'step_limit';
  if (TRANSIENT_RE.test(e)) return 'transient';
  return 'other';
}

/** 重复执行一次也完全无害的只读工具。不在这里的一律当作「可能改了东西」（包括不用审批的 publish_page、delegate_task 等） */
export const RETRY_SAFE_TOOLS = new Set([
  'web_search', 'web_fetch', 'WebSearch', 'WebFetch',
  'list_files', 'read_file', 'Read', 'Glob', 'Grep', 'LS',
  'local_list_nodes', 'local_list_files', 'local_read_file',
  'browser_snapshot', 'browser_screenshot', 'browser_wait', 'browser_tabs', 'browser_extract', 'browser_network', 'browser_hover', 'browser_scroll',
  'mobile_list_devices', 'mobile_snapshot', 'mobile_screenshot', 'mobile_list_apps',
  'canvas_read', 'recall', 'recall_history', 'list_bots', 'list_secrets', 'list_factories', 'list_routines', 'list_pollable_tools',
  'get_current_time', 'update_plan',
]);

type MsgRow = Pick<typeof schema.messages.$inferSelect, 'role' | 'content'>;

/** 运行记录里「发出去但没拿到结果」的工具调用中，不是只读的那些（按工具名） */
export function unsafeInflightTools(rows: MsgRow[]): string[] {
  const calls = new Map<string, string>();
  const done = new Set<string>();
  for (const r of rows) {
    const parts = (r.content as any)?.content;
    if (!Array.isArray(parts)) continue;
    for (const p of parts) {
      if (p?.type === 'tool-call' && p.toolCallId) calls.set(p.toolCallId, String(p.toolName ?? ''));
      else if (p?.type === 'tool-result' && p.toolCallId) done.add(p.toolCallId);
    }
  }
  return [...calls].filter(([id, name]) => !done.has(id) && !RETRY_SAFE_TOOLS.has(name)).map(([, name]) => name);
}

/**
 * 「执行中」登记里还没拿到结果的改动类工具。对话记录只有做完的步骤，正在执行时进程退出的那一步只留在这里
 * （登记读不到时按「有」处理：宁可交给用户，也不冒险重复执行）
 */
export async function unsafeLiveTools(runId: string): Promise<string[]> {
  const live = await redis.hgetall(inflightToolsKey(runId)).catch(() => null);
  if (!live) return ['（无法确认）'];
  return Object.values(live).filter((name) => !RETRY_SAFE_TOOLS.has(name));
}

/** 这次运行是自动重试出来的（值是原来那次失败的运行） */
export const autoRetryKey = (runId: string) => `run:autoretry:${runId}`;

type Run = typeof schema.runs.$inferSelect;
type Conv = typeof schema.conversations.$inferSelect;

/** 不重试时：reason 写日志；note 是值得告诉用户的原因（写进失败通知），没有就不提 */
export type RecoveryPlan = { retry: true; kind: FailureKind; delayMs: number } | { retry: false; reason: string; note?: string };

/**
 * 等多久再接着做：能走到「运行失败」的临时故障，运行内部已经按退避重试过约一分钟，再等一分钟给服务恢复的时间；
 * 服务重启造成的中断不用等；步数用完直接接着做。测试里用 AUTO_RETRY_DELAY_MS 压短
 */
function retryDelayMs(kind: FailureKind, error: string | null | undefined): number {
  const base = kind === 'step_limit' ? 3_000 : /执行进程中断/.test(error ?? '') ? 5_000 : 60_000;
  const cap = Number(process.env.AUTO_RETRY_DELAY_MS);
  return Number.isFinite(cap) && cap >= 0 ? Math.min(base, cap) : base;
}

/** 没人盯着的运行：群聊里的发言、并行子任务、定时任务、流水线的一步 */
function unattended(run: Run, conv: Conv | undefined): boolean {
  if (run.fanoutId) return true;
  if (run.trigger === 'routine' || run.trigger === 'factory') return true;
  return conv?.kind === 'group' && ['user', 'group'].includes(run.trigger);
}

export async function planRecovery(run: Run, conv: Conv | undefined, error: string | null | undefined): Promise<RecoveryPlan> {
  if (!unattended(run, conv)) return { retry: false, reason: '不是无人值守的运行' };
  if (await redis.get(autoRetryKey(run.id))) return { retry: false, reason: '已自动重试过一次', note: '已自动重试过一次，仍然失败' };
  const kind = classifyFailure(error);
  if (kind === 'quota') return { retry: false, reason: '额度用完，重试也没用', note: '额度用完了，没有自动重试' };
  if (kind === 'other') return { retry: false, reason: '不是临时故障' };
  const rows = await db.select({ role: schema.messages.role, content: schema.messages.content }).from(schema.messages)
    .where(eq(schema.messages.runId, run.id)).orderBy(asc(schema.messages.seq));
  const unsafe = [...unsafeInflightTools(rows), ...(await unsafeLiveTools(run.id))];
  if (unsafe.length) {
    const note = `中断时「${unsafe[0]}」可能已经执行，为免重复操作没有自动重试，请确认后再继续`;
    return { retry: false, reason: note, note };
  }
  return { retry: true, kind, delayMs: retryDelayMs(kind, error) };
}

/** 这次运行最初收到的任务（第一条用户消息），重试时一起带上 */
async function originalTask(runId: string): Promise<string> {
  const [first] = await db.select({ content: schema.messages.content }).from(schema.messages)
    .where(and(eq(schema.messages.runId, runId), eq(schema.messages.role, 'user'))).orderBy(asc(schema.messages.seq)).limit(1);
  const c = (first?.content as any)?.content;
  const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p: any) => p?.type === 'text').map((p: any) => p.text).join('\n') : '';
  return text.replace(/<!--[\s\S]*?-->/g, '').trim().slice(0, 2000);
}

function retryText(kind: FailureKind, error: string | null | undefined, delayMs: number, original: string): string {
  const task = original ? `\n\n原任务：${original}` : '';
  if (kind === 'step_limit') return `【自动重试】上一次运行用完了步数，还没做完。请从断点接着做完剩下的部分：先看看已经完成了什么，不要重复已经完成的步骤。${task}`;
  const reason = (error ?? '').replace(/\s+/g, ' ').slice(0, 160);
  const wait = Math.round(delayMs / 1000);
  return `【自动重试】上一次运行出错了（${reason}），系统${wait >= 1 ? `等待 ${wait} 秒后` : ''}自动从断点继续。请先检查已经完成的部分（已有的文件、已经做过的操作），不要重复已经完成的步骤，接着把任务做完。${task}`;
}

/**
 * 运行失败时调用：能自救就安排一次「从断点继续」，返回 recovering（调用方不要再走失败的收尾：不通知、不交回失败结果、流水线不停）；
 * 不能自救照旧处理，note 是要写进失败通知的原因（比如已经自动重试过、某个操作可能已经执行）。
 */
export async function tryAutoRecover(run: Run, conv: Conv | undefined, error: string | null | undefined): Promise<{ recovering: boolean; note?: string }> {
  const plan = await planRecovery(run, conv, error);
  if (!plan.retry) {
    if (unattended(run, conv)) console.log(`[auto-recover] ${run.id} 不自动重试：${plan.reason}`);
    return { recovering: false, note: plan.note };
  }
  const [{ startRun }, groups] = await Promise.all([import('../queue/index.js'), import('./groups.js')]);
  let started: { runId: string };
  try {
    started = await startRun({
      botId: run.botId,
      conversationId: run.conversationId,
      text: retryText(plan.kind, error, plan.delayMs, await originalTask(run.id)),
      // 群聊里用户发起的那次：重试不是用户又说了一遍（不算返工、不按用户消息处理）
      trigger: (conv?.kind === 'group' && run.trigger === 'user' ? 'group' : run.trigger) as Parameters<typeof startRun>[0]['trigger'],
      routineId: run.routineId ?? undefined,
      parent: run.parentConversationId && run.parentBotId
        ? { runId: run.parentRunId ?? undefined, conversationId: run.parentConversationId, botId: run.parentBotId, depth: Math.max(0, run.delegationDepth - 1) }
        : undefined,
      fanoutId: run.fanoutId ?? undefined,
      resources: run.resources ?? [],
      transfer: run.transfer,
      delayMs: plan.delayMs,
    });
  } catch (e: any) {
    // 对话里已经有别的任务在跑（比如用户刚发了新消息）：不抢，照旧按失败处理
    console.log(`[auto-recover] ${run.id} 没能安排重试：${e?.message ?? e}`);
    return { recovering: false };
  }
  await redis.set(autoRetryKey(started.runId), run.id, 'EX', 7 * 86_400);
  // 并行子任务：这一项改由新的运行完成
  if (run.fanoutId) await groups.reassignFanoutTask(run.fanoutId, run.id, started.runId);
  // 群聊：原来挂着的接力链交给新的运行，做完照常往下接力；别的 Bot 排队的消息照常处理
  if (conv?.kind === 'group') {
    await groups.moveRunGroupState(run.id, started.runId);
    await groups.drain(conv, startRun).catch((e) => console.error('[group-drain]', e));
  }
  console.log(`[auto-recover] ${run.id} → ${started.runId}（${plan.kind}，${plan.delayMs}ms 后继续）`);
  return { recovering: true };
}
