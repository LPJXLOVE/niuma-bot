import { MAX_SELECTOR_MEMORIES, contextualRecallQuery } from '../lib/memory-selector.js';
import { memoryOwner, ownedBy } from '../lib/memory-owner.js';
import { asSchema, stepCountIs, streamText, type ModelMessage, type ToolSet, experimental_createSteering as createSteering } from 'ai';
import { and, asc, desc, eq, inArray, max, sql } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { publish } from '../lib/events.js';
import { newId } from '../lib/id.js';
import { redis, createRedis } from '../lib/redis.js';
import { getFallbackModelForBot, getModelForBot } from '../models/registry.js';
import { isContextOverflowError, windowFromOverflowError } from '../models/resilient-fetch.js';
import { isFallbackWorthyError, type RetryNotice } from '../models/resilient-fetch.js';
import { cancelKey, deliverDelegation, nextSeq, startRun } from '../queue/index.js';
import { decide, requestApproval, type RunContext } from './approval.js';
import { skillMatchHint } from '../lib/skill-match.js';
import { STABLE_PROMPT, buildTaskContext, teamContext } from './prompt.js';
import { supportsImagesInToolResults } from '../models/registry.js';
import { deliveryTools, emailTools, imageTools, memoryTools, pageTools, reviewTools, routineTools, factoryTools, sandboxTools, skillInstallTools, skillSaveTools, skillTools, teamRoster, teamTools, vaultTools } from './tools/builtin.js';
import { modelCloudTools, modelMobileTools } from './cloud-tools.js';
import { subtaskTools } from './subtask.js';
import { registerFile } from '../lib/artifacts.js';
import { addUserNames, afterGroupRun, completeFanoutTask, groupHistoryFor, groupMembers, groupPromptForAgent, renderBoard } from '../lib/groups.js';
import { groupTools } from './group-tools.js';
import { tool } from 'ai';
import { z } from 'zod';
import { scrub, sensitiveStrings } from '../lib/vault.js';
import { audit } from '../lib/audit.js';
import { maybeNotifyQuota, normalizeUsage, usageRecorder } from '../lib/usage.js';
import { toolTitle } from './tool-names.js';
import { initialGroups, mcpPreloadGroups, toolsUsedIn, wantsImage, withToolLoading } from './toolsets.js';
import { connectMcpServers } from './tools/mcp.js';
import { sandboxCall } from '../sandbox/index.js';
import { flushReflections, scheduleReflection } from '../lib/reflect.js';
import { syncMemoryAtRunEnd } from '../lib/memory-files.js';
import { touchMemories } from '../lib/memory-service.js';
import { listRecentEpisodes } from '../lib/episodes.js';
import { selectRelevantContext } from '../lib/memory-selector.js';
import { attachMemoryContext, deduplicateMemoryContext, makeMemoryContext, memorySnapshot, recentRecallContext, replayMemoryContexts } from '../lib/memory-context.js';
import { normalizeResources } from '../lib/collab.js';
import { runExternalAgent } from './external.js';
import { engineLabel } from './adapters/types.js';
import { guardTools } from './guard.js';
import { userFormTools } from '../lib/user-forms.js';
import { secretRequestTools } from '../lib/secret-requests.js';
import { buildPortableHandoff, shouldRolloverGroupSession } from '../lib/context-handoff.js';
import { annotateStaleBotReferences } from '../lib/bot-health.js';
import { buildDelegationFailureSummary } from '../lib/delegation.js';
import { webSearchTools } from './tools/web-search.js';
import { localNodeTools } from './tools/local-node.js';
import { connectorsForBot, toolPrefix, type Connector } from '../lib/connectors.js';
import { markPrivateData, markTainted } from '../lib/auto-review.js';
import { attachmentsOf, copyToDir, copyToSandbox, resolveForModel } from './attachments.js';
import { fitContext, pruneOldBrowserSnapshots } from './context.js';
import { createProgressGuard, stallStep } from './progress.js';
import { CHARS_PER_TOKEN_NEW, compactLine, fitLine, MAX_OVERFLOW_RECOVERIES, windowAfterOverflow, calibrateCharsPerToken, charsOf, truncateNewestToolResult, compactForWindow, dropOldHistory, dropOldStepsInTurn, isTruncated, learnedWindow, openPlanItems, overWindowMessage, predictInput, silentTruncationMessage, silentlyTruncated, truncationMessage } from './context-window.js';
import { stripNul } from '../lib/strip-nul.js';
import { contextWindowOf, mayTruncateSilently, rememberWindow } from './context-window-store.js';
import { inspectScreen } from './visual-check.js';
import { progressAuditHooks } from './progress-audit.js';
import { getSlots, waitingKey } from '../lib/slots.js';
import { fullReply, notify, publishTeam, summarizeReply } from '../lib/notify.js';
import { isPatrolRun, notifyPatrolFindings, PATROL_TOOL, patrolTools } from '../lib/patrol.js';
import { forgetIntent, noteIntent, resetIntent } from '../lib/approval-evidence.js';

/** 用户在消息里 @连接器：优先用它的工具 */
function mentionHint(text: string, connectors: Connector[]) {
  const named = connectors.filter((c) => text.toLowerCase().includes(`@${c.name.toLowerCase()}`));
  return named.length ? `## 用户点名的连接器\n${named.map((c) => `- ${c.name}：用 ${toolPrefix(c.name)} 开头的工具`).join('\n')}\n优先用这些工具完成，不要改用浏览器。` : '';
}

/** 给前端展示用：去掉截图 base64 等大字段 */
function slim(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value ?? null, (k, v) => (k === 'base64' ? '[image]' : typeof v === 'string' && v.length > 20_000 ? v.slice(0, 20_000) + '…' : v)),
  );
}

/** BullMQ 已确认工作进程丢失。保留已写入的结果，结束旧审批，不重放可能有副作用的工具。 */
export async function interruptStalledRun(runId: string) {
  const error = '执行进程中断，请检查已完成的工作后重试';
  const [original] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));
  if (!original || !['running', 'waiting_approval'].includes(original.status)) return false;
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

export async function executeRun(runId: string) {
  const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));
  if (!run || run.status !== 'queued') return;
  const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, run.botId));
  const conversationId = run.conversationId;

  const abort = new AbortController();
  // 云电脑按团队隔离：sandbox 的 key 就是团队 ID
  const userId = bot?.teamId ?? 'default';
  // 巡视：只读运行（见 lib/patrol.ts）
  const patrol = run.trigger === 'routine' && !!run.routineId && (await isPatrolRun(runId).catch(() => false));
  const ctx: RunContext = { runId, conversationId, bot, userId, delegationDepth: run.delegationDepth, trigger: run.trigger, abortSignal: abort.signal, abort: () => abort.abort(), patrol };
  // 停止时把这次运行在云电脑上启动的命令（包括后台进程）一起结束；本机 Agent 通过 MCP 发的命令也在内
  abort.signal.addEventListener('abort', () => {
    sandboxCall(userId, '/exec/kill', { tag: runId }, 10_000).catch(() => {});
    // 没有云电脑时在本机跑的命令（lib/local-exec.ts）
    import('../lib/local-exec.js').then((m) => m.localExecKill(runId)).catch(() => {});
  });
  // 本机 Agent（Codex / Claude Code）同一时间只做一件事：同一个 Bot 共用一个工作目录，同时做会互相覆盖文件
  // 回答别的 Bot 的问题（exchange）不排队：提问方在等，本机 Agent 回答时只读，不会和手头的任务冲突
  const local = !!bot && run.trigger !== 'exchange' && (bot.engine !== 'model' || bot.agentConfig?.oneAtATime === true);
  if (local) {
    const { tryLockBot } = await import('../lib/run-control.js');
    const lock = await tryLockBot(run);
    if (!lock.ok) {
      // 告诉前端在等谁（只说一次），3 秒后再试；排队期间可以照常停止
      if (await redis.set(`run:waitnote:${runId}`, '1', 'EX', 3600, 'NX')) {
        const [other] = lock.holder ? await db.select({ title: schema.conversations.title }).from(schema.conversations).where(eq(schema.conversations.id, lock.holder.conversationId)) : [];
        const reason = `${bot!.name} 正在做另一件事${other ? `（「${other.title}」）` : ''}，做完就轮到这个`;
        // 存起来：之后才打开页面的人也看得到
        await redis.set(`run:waitreason:${runId}`, reason, 'EX', 3600);
        await publish(conversationId, { type: 'run-queued', runId, botId: run.botId, createdAt: run.createdAt.toISOString(), reason });
      }
      const { runQueue } = await import('../queue/index.js');
      await runQueue.add('run', { runId }, { jobId: `${runId}-wait-${Date.now()}`, delay: 3000, removeOnComplete: true, removeOnFail: 100 });
      return;
    }
  }
  const releaseLock = async () => {
    // 这个任务占着的资源（浏览器、目录）：放掉，并让在等的任务马上重试
    if (bot && run.resources?.length) await import('../lib/collab.js').then((m) => m.releaseResources(run, bot.teamId)).catch(() => {});
    if (!local) return;
    const { releaseBotLock } = await import('../lib/run-control.js');
    await releaseBotLock(bot!.id, runId).catch(() => {});
    // 等着的任务不用干等 3 秒
    const [next] = await db.select({ id: schema.runs.id }).from(schema.runs).where(and(eq(schema.runs.botId, bot!.id), eq(schema.runs.status, 'queued'))).orderBy(asc(schema.runs.createdAt)).limit(1);
    if (next) {
      const { runQueue } = await import('../queue/index.js');
      await runQueue.add('run', { runId: next.id }, { jobId: `${next.id}-next-${Date.now()}`, removeOnComplete: true, removeOnFail: 100 }).catch(() => {});
    }
  };

  // 声明了要独占资源的任务（浏览器、某个目录）：和占着冲突资源的任务排队，一个做完再做下一个
  if (bot && run.resources?.length) {
    const { tryLockResources } = await import('../lib/collab.js');
    const locked = await tryLockResources(run, bot.teamId);
    if (!locked.ok) {
      // 先把 Bot 自己的锁让出来（不唤醒自己），免得占着 Bot 却在等资源
      if (local) await import('../lib/run-control.js').then((m) => m.releaseBotLock(bot.id, runId)).catch(() => {});
      // 告诉前端在等什么（只说一次），3 秒后再试；排队期间可以照常停止
      if (await redis.set(`run:waitnote:${runId}`, '1', 'EX', 3600, 'NX')) {
        await redis.set(`run:waitreason:${runId}`, locked.reason, 'EX', 3600);
        await publish(conversationId, { type: 'run-queued', runId, botId: run.botId, createdAt: run.createdAt.toISOString(), reason: locked.reason });
      }
      const { runQueue } = await import('../queue/index.js');
      await runQueue.add('run', { runId }, { jobId: `${runId}-wait-${Date.now()}`, delay: 3000, removeOnComplete: true, removeOnFail: 100 });
      return;
    }
  }

  // 运行名额：等待审批时让出，结束等待后拿回
  const slots = getSlots();
  let holding = false;
  if (slots) {
    await slots.acquire();
    holding = true;
  }
  const cancelPoll = setInterval(async () => {
    const [cancelled, waiting] = await redis.mget(cancelKey(runId), waitingKey(runId));
    if (cancelled) abort.abort();
    if (local) import('../lib/run-control.js').then((m) => m.refreshBotLock(bot!.id, runId)).catch(() => {});
    if (!slots) return;
    if (waiting && holding) {
      slots.release();
      holding = false;
    } else if (!waiting && !holding) {
      slots.forceAcquire();
      holding = true;
    }
  }, 1000);

  const [claimed] = await db.update(schema.runs).set({ status: 'running' })
    .where(and(eq(schema.runs.id, runId), eq(schema.runs.status, 'queued'))).returning({ id: schema.runs.id });
  if (!claimed) {
    clearInterval(cancelPoll);
    if (slots && holding) slots.release();
    const [current] = await db.select({ status: schema.runs.status }).from(schema.runs).where(eq(schema.runs.id, runId));
    if (!current || !['running', 'waiting_approval'].includes(current.status)) await releaseLock();
    return;
  }
  await publish(conversationId, { type: 'run-start', runId, botId: run.botId, createdAt: run.createdAt.toISOString() });
  const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, conversationId));
  const group = conv?.kind === 'group';
  // 对话中途切换的引擎/模型覆盖（仅单聊生效）
  const override = !group ? conv?.engineOverride : null;
  const activeBot =
    bot && override
      ? {
          ...bot,
          engine: override.engine,
          providerId: override.engine === 'model' ? (override.providerId ?? bot.providerId) : bot.providerId,
          modelId: override.engine === 'model' ? (override.modelId ?? bot.modelId) : bot.modelId,
          agentConfig:
            override.engine !== 'model' && override.agentModel !== undefined
              ? { ...(bot.agentConfig ?? {}), model: override.agentModel || undefined }
              : bot.agentConfig,
        }
      : bot;
  if (activeBot) {
    ctx.bot = activeBot;
    if (override) {
      await db
        .update(schema.runs)
        .set({
          providerId: activeBot.engine === 'model' ? (activeBot.providerId ?? null) : null,
          modelId: activeBot.engine === 'model' ? (activeBot.modelId ?? null) : (activeBot.agentConfig?.model ?? activeBot.engine),
        })
        .where(eq(schema.runs.id, runId))
        .catch(() => {});
    }
  }
  const members = group ? await groupMembers(conv) : [];
  const names = new Map(members.map((m) => [m.id, m.name]));
  if (group) await addUserNames(names, conv!.id);
  let boardText = group ? await renderBoard(conv!, names, { members }).catch(() => '') : '';
  // 群聊并行分派（ask_members）开启的子线程（kind='thread'）同样需要继承所属群聊的产线项目设定与看板上下文
  if (!group && conv?.kind === 'thread' && conv.parentConversationId) {
    const [parentConv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, conv.parentConversationId));
    if (parentConv?.kind === 'group') {
      const pMembers = await groupMembers(parentConv);
      const pNames = new Map(pMembers.map((m) => [m.id, m.name]));
      await addUserNames(pNames, parentConv.id);
      boardText = await renderBoard(parentConv, pNames, { readOnly: true, members: pMembers }).catch(() => '');
    }
  }
  if (activeBot) await publishTeam(activeBot.teamId, { type: 'bots-changed', botId: activeBot.id, conversationId: run.conversationId });

  // 本机 Agent 自己管理 MCP；只有模型引擎需要我们连接
  const connectors = activeBot && activeBot.engine === 'model' ? await connectorsForBot(activeBot).catch(() => []) : [];
  const mcp = await connectMcpServers(activeBot?.teamId ?? '', activeBot && activeBot.engine === 'model' ? activeBot.mcpServers : [], connectors.map((c) => ({ teamId: activeBot!.teamId, connector: c })));
  let status: 'succeeded' | 'failed' | 'cancelled' = 'succeeded';
  let error: string | undefined;
  let persistedFollowups = false;
  let stopFollowing: () => void = () => {};
  // 已经完成的步骤（模型回复 + 对应的工具结果）：任务被停止或失败时也写进记录，
  // 排查卡在哪里、下一轮接着做时都要用到；没做完的那一步不写（工具调用没有结果，历史会不合法）
  const completedSteps: ModelMessage[][] = [];
  let persistedSteps = false;
  // 追加消息是在第几步之前交给 Bot 的：写记录时插在那一步前面。
  // 步数按整次运行算（切换备用模型、撑爆后接着做会再调一次模型，新一次的步数从 0 开始，要加上之前完成的步数）
  const deliveredByStep = new Map<number, string[]>();
  const steeredText = new Map<string, string>();
  const deliveredIds = new Set<string>();
  let stepOffset = 0;
  let awaitSteering: () => Promise<void> = async () => {};
  /**
   * 再调一次模型时带上的已完成部分：模型自己的步骤，加上当时交给它的追加消息（放回原来的位置）。
   * AI SDK 把追加消息放进请求就算「已送达」，哪怕那次请求失败了：这样的消息不在任何完成的步骤里，
   * 不补上的话新的一次调用看不到它，它也不会再发。补在最后，记录里也放在新一次的第一步前面。
   */
  const resumeMessages = async (): Promise<ModelMessage[]> => {
    await awaitSteering();
    const n = completedSteps.length;
    const placed = new Set<string>();
    for (const [i, ids] of [...deliveredByStep]) {
      if (i < n) ids.forEach((id) => placed.add(id));
      else deliveredByStep.delete(i);
    }
    const orphans = [...deliveredIds].filter((id) => !placed.has(id) && steeredText.has(id));
    if (orphans.length) deliveredByStep.set(n, orphans);
    const userMsg = (id: string) => ({ role: 'user', content: steeredText.get(id)! }) as ModelMessage;
    return [
      ...completedSteps.flatMap((msgs, i) => [...(deliveredByStep.get(i) ?? []).filter((id) => steeredText.has(id)).map(userMsg), ...msgs]),
      ...orphans.map(userMsg),
    ];
  };

  try {
    if (!bot) throw new Error('Bot 已被删除');

    // 上次在别的对话里学到的东西，这次就要用上：先把还没复盘的对话复盘完
    if (run.trigger === 'user' || run.trigger === 'group') await flushReflections(bot.id, conversationId).catch((e) => console.error('[reflect]', e?.message ?? e));
    const ownerUserId = await memoryOwner({ teamId: bot.teamId, conversationId, runId });
    ctx.memoryOwnerUserId = ownerUserId;
    const [history, rawMemories, teamMemories, userProfile, skills, roster] = await Promise.all([
      db.select().from(schema.messages).where(eq(schema.messages.conversationId, conversationId)).orderBy(asc(schema.messages.seq)),
      // 最多取 1000 条；提示词里按预算放全文或只放标题，其余用 recall 读
      db.select().from(schema.memories).where(and(eq(schema.memories.botId, bot.id), eq(schema.memories.trust, 'trusted'), ownedBy(schema.memories.ownerUserId, ownerUserId))).orderBy(desc(schema.memories.updatedAt)).limit(MAX_SELECTOR_MEMORIES),
      db.select().from(schema.teamMemories).where(eq(schema.teamMemories.teamId, bot.teamId)).orderBy(desc(schema.teamMemories.updatedAt)).limit(100),
      (await import('../lib/user-profile.js')).listUserProfile(bot.teamId, ownerUserId).catch(() => []),
      db.select().from(schema.skills).where(eq(schema.skills.botId, bot.id)),
      teamRoster(bot),
    ]);
    // 仅当存在带向量的记忆时才计算当前问题的语义向量，零额外开销
    const hasEmbeddedMemory =
      rawMemories.some((m) => Array.isArray(m.embedding) && m.embedding.length > 0) ||
      teamMemories.some((m) => Array.isArray(m.embedding) && m.embedding.length > 0) ||
      userProfile.some((m) => Array.isArray(m.embedding) && m.embedding.length > 0);
    const lastUserForQuery = [...history].reverse().find((m) => m.role === 'user');
    const queryForEmbed = (() => {
      const c = (lastUserForQuery?.content as any)?.content;
      return typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n') : '';
    })();
    const queryEmbedding = hasEmbeddedMemory && queryForEmbed.trim()
      ? await (await import('../lib/memory-embed.js')).computeEmbedding(bot.teamId, contextualRecallQuery(queryForEmbed, recentRecallContext(history.slice(0, -1)))).catch(() => null)
      : null;
    // 自动标注记忆中指向已删除成员的 bot_xxx ID，防止盲调 delegate_task 报「Bot 不存在」
    const activeBotIds = new Set([bot.id, ...roster.map((r) => r.id)]);
    const memories = annotateStaleBotReferences(rawMemories, activeBotIds);
    // 邮件、Webhook 触发的定时任务：一开始就带着外部内容
    {
      const last = [...history].reverse().find((m) => m.role === 'user');
      const c = (last?.content as any)?.content;
      const t = typeof c === 'string' ? c : Array.isArray(c) ? c.map((p: any) => p.text ?? '').join('') : '';
      if (run.trigger === 'email') {
        await markTainted(runId, '邮件', bot.id);
        await markPrivateData(runId, '邮件');
      }
      else if (run.trigger === 'routine' && t.includes('\n\n---\n')) await markTainted(runId, t.includes('（收到邮件）') ? '邮件' : t.includes('（GitHub 事件）') ? 'GitHub' : t.includes('（条件触发）') ? '连接器数据' : 'Webhook', bot.id);
    }

    const delegationEnabled = !bot.enabledTools || bot.enabledTools.includes('delegate_task');
    const creationEnabled = run.trigger === 'user' && (!bot.enabledTools || bot.enabledTools.includes('create_bot'));
    const groupCreationEnabled = bot.isPrimary && run.trigger === 'user' && (!bot.enabledTools || bot.enabledTools.includes('create_group'));
    const team = teamContext(roster, run.trigger, group, bot.isPrimary, delegationEnabled, creationEnabled, groupCreationEnabled);

    // ---------- 本机 Agent 引擎（Codex / Claude Code / Antigravity / ACP） ----------
    if (activeBot!.engine !== 'model') {
      const lastUser = [...history].reverse().find((m) => m.role === 'user');
      const c = (lastUser?.content as any)?.content;
      // 群聊：把它上次发言之后群里的内容作为任务；每个成员按引擎隔离会话，避免切换引擎时把旧引擎的 sessionId 传给新 CLI
      const sessions = conv?.agentSessions ?? {};
      const engineKey = group ? `${activeBot!.id}:${activeBot!.engine}` : `engine:${activeBot!.engine}`;
      // 旧的 agentSessionId / 无引擎后缀的键已由迁移 0026 归入对应引擎，这里不再回退，避免跨引擎误用
      let sessionId: string | null = sessions[engineKey] ?? null;

      // 如果没有可续接的本机 CLI 会话（例如中途切换了引擎），或刚从其他引擎切回来，生成结构化的便携式上下文交接摘要
      let priorRecap = '';
      if (group && sessionId) {
        // 群聊长会话防膨胀：上轮输入 token 超过阈值时自动滚动重开 CLI 会话，靠看板 + 便携摘要无缝续接
        const [lastSucceeded] = await db
          .select({ inputTokens: schema.runs.inputTokens })
          .from(schema.runs)
          .where(
            and(
              eq(schema.runs.conversationId, conversationId),
              eq(schema.runs.botId, activeBot!.id),
              eq(schema.runs.status, 'succeeded'),
            ),
          )
          .orderBy(desc(schema.runs.createdAt))
          .limit(1);
        if (shouldRolloverGroupSession(lastSucceeded?.inputTokens)) {
          console.log(
            `[agent] ${activeBot!.name}：群聊 CLI 会话上轮输入 ${((lastSucceeded!.inputTokens ?? 0) / 1e6).toFixed(2)}M tokens，自动滚动开新会话并注入摘要`,
          );
          sessionId = null;
          await db
            .update(schema.conversations)
            .set({ agentSessions: sql`${schema.conversations.agentSessions} - ${engineKey}::text` })
            .where(eq(schema.conversations.id, conversationId));
          priorRecap = buildPortableHandoff(history, {
            botName: activeBot!.name,
            authorNames: names,
            fromLabel: '群聊长会话自动压缩续接',
            beforeSeq: lastUser?.seq,
          });
        }
      } else if (!group && lastUser) {
        if (!sessionId) {
          priorRecap = buildPortableHandoff(history, {
            botName: activeBot!.name,
            fromLabel: override?.handoffFromLabel,
            beforeSeq: lastUser.seq,
          });
        } else if (override?.handoffFromSeq && override.handoffFromSeq < lastUser.seq) {
          // 切回之前用过的本机引擎时，把中间其他引擎产生的增量对话交接给它
          priorRecap = buildPortableHandoff(history, {
            botName: activeBot!.name,
            fromLabel: override.handoffFromLabel,
            afterSeq: override.handoffFromSeq,
            beforeSeq: lastUser.seq,
          });
        }
      }

      const rawPrompt = typeof c === 'string' ? c : (c ?? []).map((p: any) => p.text ?? '').join('');
      const prompt = group
        ? `${groupContext(conv!, members, activeBot!.id)}\n\n${boardText}\n\n## 群聊新消息\n${groupPromptForAgent(history, activeBot!.id, names)}`
        : boardText
          ? `${boardText}\n\n## 当前子任务\n${rawPrompt}`
          : rawPrompt;
      const callAgent = (sid: string | null, recap: string) =>
        runExternalAgent(ctx, {
          prompt: `${team}${recap}\n\n## 当前请求\n${prompt}`,
          attachments: attachmentsOf(c),
          sessionId: sid,
          sessionKey: engineKey,
          memories,
          teamMemories,
          userProfile,
          queryEmbedding,
          skills,
        });
      let r = await callAgent(sessionId, priorRecap);
      if (r.staleSession) {
        // 续接的会话在 CLI 里已不存在（文件被删、ID 来自别的引擎……）：丢弃它，用上下文交接摘要重开一个新会话
        console.warn(`[agent] ${activeBot!.name}：会话 ${sessionId} 无法续接，改开新会话`);
        await db
          .update(schema.conversations)
          .set({ agentSessions: sql`${schema.conversations.agentSessions} - ${engineKey}::text` })
          .where(eq(schema.conversations.id, conversationId));
        const recap = lastUser
          ? buildPortableHandoff(history, {
              botName: activeBot!.name,
              ...(group ? { authorNames: names } : {}),
              fromLabel: override?.handoffFromLabel,
              beforeSeq: lastUser.seq,
            })
          : '';
        r = await callAgent(null, recap);
      }
      let seq = await nextSeq(conversationId);
      if (r.messages.length) {
        await db.insert(schema.messages).values(r.messages.map((m) => ({ id: newId('msg'), conversationId, runId, role: m.role, authorBotId: activeBot!.id, content: stripNul(m) as any, seq: seq++ })));
      }
      await db.update(schema.runs).set({ usage: r.usage as any, ...normalizeUsage(r.usage) }).where(eq(schema.runs.id, runId));
      const results = new Map<string, boolean>();
      for (const m of r.messages) for (const p of m.content) if (p.type === 'tool-result') results.set(p.toolCallId, p.output?.type === 'error-text');
      for (const m of r.messages)
        for (const p of m.content) {
          if (p.type !== 'tool-call' || results.get(p.toolCallId)) continue;
          const inp = p.input as any;
          const paths: string[] = p.toolName === 'edit_files' ? (inp?.changes ?? []).filter((c: any) => c.kind !== 'delete').map((c: any) => c.path) : ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(p.toolName) && inp?.file_path ? [inp.file_path] : [];
          for (const fp of paths) await registerFile(activeBot!, conversationId, fp).catch(() => {});
        }
      for (const m of r.messages)
        for (const p of m.content)
          if (p.type === 'tool-call')
            await audit({
              teamId: activeBot!.teamId,
              actor: { type: 'bot', id: activeBot!.id, name: activeBot!.name },
              action: 'tool.call',
              target: { type: 'conversation', id: conversationId },
              summary: `${toolTitle(p.toolName)}（${engineLabel(activeBot!.engine)}）`,
              detail: { tool: p.toolName, runId, input: p.input },
              status: results.get(p.toolCallId) ? 'error' : 'ok',
            });
      if (r.failure) throw new Error(r.failure);
      return;
    }

    // 按任务类型分级重试：交互式对话控制等待时长，后台无人值守任务（定时/Webhook/委派/流水线）给更高容错预算
    const isBackgroundRun = run.trigger !== 'user' && run.trigger !== 'group';
    const sdkMaxRetries = isBackgroundRun ? 5 : 3;
    const networkRetries = isBackgroundRun ? 3 : 2;
    const notifyRetry = (label: string) => (info: RetryNotice) => {
      console.warn(`[run ${runId}] ${label} retry ${info.attempt}/${info.maxAttempts}: ${info.reason}`);
      void publish(conversationId, {
        type: 'run-status',
        runId,
        status: `${info.reason}，正在重连（第 ${info.attempt}/${info.maxAttempts} 次）…`,
      }).catch(() => {});
    };

    const model = await getModelForBot(activeBot!, {
      maxNetworkRetries: networkRetries,
      onRetry: notifyRetry('primary'),
    });
    ctx.imagesInToolResults = supportsImagesInToolResults(model);

    // 选择器与工作区/附件准备并行；快照固定，召回作为独立事件追加并在后续轮次重放。
    const memoryState = memorySnapshot(history.map(m => m.content as ModelMessage), bot.id, memories, teamMemories, userProfile);
    const useMemorySelector = run.trigger === 'user' || run.trigger === 'group';
    const recalledContext = useMemorySelector
      ? listRecentEpisodes(bot.id, 20, ownerUserId, conversationId).catch(() => []).then((episodes) => selectRelevantContext({
          bot: activeBot!,
          runId,
          conversationId,
          query: queryForEmbed,
          recentContext: recentRecallContext(history.slice(0, -1)),
          queryEmbedding,
          overflowMemories: memories.filter(m => !memoryState.inlineIds.includes(m.id)),
          episodes,
        }))
      : Promise.resolve(null);

    // 本次消息的附件放进 Bot 工作区（有云电脑放云电脑，没有时放本机工作目录），历史里的附件引用换成真实内容
    const { botWorkspace, localWorkspaceNote, CLOUD_OFFLINE } = await import('../lib/workspace.js');
    const workspace = await botWorkspace(activeBot!, userId);
    const lastUser = [...history].reverse().find((m) => m.role === 'user');
    const newAtts = attachmentsOf((lastUser?.content as any)?.content);
    // 云电脑暂时连不上时不让整轮失败：图片照样直接给模型，其他附件告诉它现在拿不到
    let attachmentsOffline = false;
    if (newAtts.length) {
      if (workspace.kind === 'local') await copyToDir(workspace.root, newAtts);
      else await copyToSandbox(userId, newAtts).catch((e) => {
        if (e?.code !== 'sandbox_unavailable' && !/fetch failed|ECONNREFUSED|超时/.test(String(e?.message))) throw e;
        attachmentsOffline = true;
      });
    }
    const fitted = await fitContext(model, conv!, group ? groupHistoryFor(history, bot.id, names) : history);
    if (workspace.kind === 'local') {
      // 之前在云电脑上发的附件（或别的 Bot 收到的）也放进本机工作目录，模型看到的位置才对得上；已放过的跳过
      const older = fitted.messages.filter((m) => m.role === 'user').flatMap((m) => attachmentsOf(m.content));
      if (older.length) await copyToDir(workspace.root, older, { skipExisting: true });
    }
    const { supportsPdfInput } = await import('../models/registry.js');
    const recalled = await recalledContext;
    // Persist the exact context alongside the anchor message. Later turns replay it instead of removing last turn's recall.
    const event = deduplicateMemoryContext(makeMemoryContext(run.createdAt, recalled?.note ?? '', recalled?.memories ?? [], ownerUserId), fitted.messages, bot.id, [...memories, ...teamMemories, ...userProfile]);
    // Store a snapshot only when it changes; repeating it on every user row inflates storage and context estimates.
    if (!history.some(m => (m.content as any).memoryContexts?.[bot.id]?.snapshot === memoryState)) event.snapshot = memoryState;
    if (lastUserForQuery) {
      await db.update(schema.messages).set({
        content: sql`jsonb_set(${schema.messages.content}, '{memoryContexts}', coalesce(${schema.messages.content}->'memoryContexts', '{}'::jsonb) || ${JSON.stringify({ [bot.id]: event })}::jsonb)`,
      }).where(and(eq(schema.messages.id, lastUserForQuery.id), eq(schema.messages.conversationId, conversationId)));
    }
    const anchored = attachMemoryContext(fitted.messages, bot.id, event);
    const withContext = replayMemoryContexts(anchored, bot.id, [...memories, ...teamMemories, ...userProfile], ownerUserId);
    const modelMessages = await resolveForModel(withContext, workspace.kind === 'local' ? { localRoot: workspace.root, nativePdf: supportsPdfInput(model) } : {});
    if (recalled?.memories.length) touchMemories({ bot: recalled.memories.map((m) => m.id) });

    // 配置了图片生成模型才给 Bot 这个工具（没配置时让模型看到只会白白浪费一轮）
    const imageOn = !!(await (await import('../lib/image-gen.js')).resolveImageTarget(bot).catch(() => null));
    const activeBrowserBackend = await (await import('./tools/browser-backend.js')).browserBackend(userId);
    const cloud = await modelCloudTools(ctx);
    const mobile = await modelMobileTools(ctx);
    let tools: ToolSet = {
      ...cloud.tools,
      ...await localNodeTools(ctx),
      ...mobile.tools,
      ...await webSearchTools(ctx),
      ...userFormTools(ctx, { notify: true }),
      ...secretRequestTools(ctx),
      ...pageTools(ctx),
      ...deliveryTools(ctx),
      ...(imageOn ? imageTools(ctx) : {}),
      ...reviewTools(ctx),
      ...memoryTools(ctx),
      ...skillTools(ctx, skills.map((s) => s.name)),
      ...skillSaveTools(ctx),
      ...skillInstallTools(ctx),
      // 定时任务自己触发的运行里不给：避免定时任务再去创建定时任务
      ...(run.trigger === 'routine' ? {} : routineTools(ctx)),
      ...(patrol ? patrolTools(ctx) : {}),
      ...emailTools(ctx),
      // 流水线自己触发的运行里不给：避免流水线再去创建 / 运行流水线
      ...(run.trigger === 'factory' ? {} : factoryTools(ctx)),
      ...teamTools(ctx),
      ...mcp.tools,
      ...(group ? groupTools(ctx, conv!, members, run, startRun) : {}),
    };
    if (bot.enabledTools) {
      const allow = new Set(bot.enabledTools);
      // 能用 bash 就能申请网络授权：命令的网络出口默认是关着的，没有这个工具就只能被拦
      if (allow.has('bash')) allow.add('request_network_access');
      // 申请任务级授权本身什么也不做，只是请用户批准范围：总是可用
      allow.add('request_task_permissions');
      // 改动单本身就是请用户审批（提单时会弹审批卡片）；回报结果只是记账：总是可用
      allow.add('propose_changes');
      allow.add('report_changes');
      allow.add(PATROL_TOOL);
      tools = Object.fromEntries(Object.entries(tools).filter(([n]) => allow.has(n) || n.startsWith('mcp__') || (n === 'cloud_task' && cloud.delegated) || (n === 'mobile_task' && mobile.delegated)));
    }
    // 在「连接与工具」里被禁用的 MCP 工具：直接拿掉，模型看不到
    for (const [k, v] of Object.entries(bot.agentConfig?.mcpToolPolicy ?? {})) if (v === 'block') delete tools[k];
    // 临时子 Agent（run_subtask）：每个子任务使用独立 browserOwner 构造隔离的沙箱/浏览器工具（兼容 cloudDelegate 且并发不抢标签页）
    const buildSubtaskSandboxTools = async (subCtx: RunContext): Promise<ToolSet> => {
      let direct: ToolSet = { ...sandboxTools(subCtx), ...vaultTools(subCtx), ...deliveryTools(subCtx) };
      if (workspace.kind === 'local') {
        const { withoutCloudOnly } = await import('../lib/workspace.js');
        direct = withoutCloudOnly(direct, cloud.local ?? { browser: false, commands: false });
      }
      if (bot.enabledTools) {
        const allow = new Set(bot.enabledTools);
        if (allow.has('bash')) allow.add('request_network_access');
        allow.add('request_task_permissions');
        direct = Object.fromEntries(Object.entries(direct).filter(([n]) => allow.has(n)));
      }
      return direct;
    };
    const subtaskPool: ToolSet = { ...tools, ...(cloud.delegated ? await buildSubtaskSandboxTools(ctx) : {}) };
    tools = {
      ...tools,
      ...subtaskTools(ctx, {
        model,
        providerId: activeBot!.providerId ?? run.providerId ?? null,
        modelId: activeBot!.modelId ?? run.modelId ?? null,
        poolTools: subtaskPool,
        buildTools: buildSubtaskSandboxTools,
      }),
    };
    // 按任务加载工具：浏览器、保险箱、团队协作按需加载（工具定义是每次请求最大的固定开销）
    const lastText = (() => {
      const c = (lastUser?.content as any)?.content;
      return typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n') : '';
    })();
    const groups = initialGroups({ text: lastText, usedTools: toolsUsedIn(history), isPrimary: bot.isPrimary, trigger: run.trigger });
    if (roster.some((member) => lastText.toLowerCase().includes(`@${member.name.toLowerCase()}`))) groups.add('team');
    // 体积大的 MCP 连接器按需加载：这次提到了它（或 Bot 本身就是为它设的）、或对话里用过，就预先加载
    for (const g of mcpPreloadGroups(tools, { text: `${lastText}\n${bot.name}\n${bot.role ?? ''}`, usedTools: toolsUsedIn(history) })) groups.add(g);
    // 动态只读注入当前浏览器身份：仅当绑定了非默认身份且真正启用 browser 分组时注入（平时 0 token）
    const { getBrowserProfileHint } = await import('../lib/browser-profiles.js');
    const customProfileId = bot.agentConfig?.browserProfileId;
    const browserProfileHint = groups.has('browser') ? await getBrowserProfileHint(bot.teamId, customProfileId) : null;
    const loading = withToolLoading(tools, groups, {
      onEnable: async (newly) => (newly.includes('browser') ? getBrowserProfileHint(bot.teamId, customProfileId) : null),
    });
    tools = loading.tools;

    // 追加消息：Bot 工作时你又发的话，下一步开始前交给它（只有模型 API 的单聊支持）
    const fu = await import('../lib/followups.js');
    // 一个 steering 只能给一次 streamText 用：撑爆后接着做、切换备用模型时都要再调一次，换一个新的。
    // 旧的上面没送达的消息，AI SDK 在流出错时会标成「未送达」，下面的处理会把它放回队列，新的 steering 开始时重新发送
    let steering = group ? undefined : createSteering();
    let steeringUsed = false;
    const outcomes: Promise<void>[] = [];
    let steerChain = Promise.resolve();
    awaitSteering = async () => {
      await steerChain;
      await Promise.race([Promise.all(outcomes), new Promise((r) => setTimeout(r, 3000))]);
    };
    const steerPending = () => {
      steerChain = steerChain.then(async () => {
        if (!steering) return;
        for (const f of await fu.listFollowups(conversationId)) {
          if (f.status !== 'queued') continue;
          // 带附件的等这一轮结束后再处理；为了保持顺序，它后面的也一起等
          if (f.attachments.length) break;
          await fu.updateFollowup(conversationId, f.id, { status: 'sending', runId });
          steeredText.set(f.id, f.text);
          outcomes.push(steering.steer(f.text, { id: f.id }).then(async (o) => {
            if (o.type === 'delivered') deliveredIds.add(f.id);
            await fu.updateFollowup(conversationId, f.id, o.type === 'delivered' ? { status: 'delivered', step: o.stepNumber, runId } : { status: 'queued', runId: undefined });
          }));
        }
      }).catch((e) => console.error('[followup]', e));
    };
    const followSub = steering ? createRedis() : null;
    stopFollowing = () => followSub?.disconnect();
    if (followSub) {
      await followSub.subscribe(fu.followupChannel(conversationId));
      followSub.on('message', steerPending);
    }

    // 进展检测：连续很多次工具调用都没有新结果时分级提醒，最后让 Bot 停下来向用户说明卡点（见 progress.ts）
    let stallNotified = false;
    const progressHooks = progressAuditHooks({ teamId: bot.teamId, bot, conversationId, runId });
    const progress = createProgressGuard({
      ...progressHooks,
      onEscalate: (c) => {
        progressHooks.onEscalate(c);
        // 第一次卡住就告诉用户：人看一眼往往就能判断，比 Bot 自己再转几圈便宜。每次运行只通知一次；
        // 最后让 Bot 停下来时不再单独通知（运行结束本来就有通知）
        if (!stallNotified && !c.stop) {
          stallNotified = true;
          const doing = c.repeating.slice(0, 3).map(toolTitle).join('、');
          notify({
            botId: bot.id,
            conversationId,
            runId,
            kind: 'stalled',
            title: '可能卡住了',
            // 群聊不支持运行中途追加消息（没有 steering），只能停止后再说
            body: `连续 ${c.sinceNew} 次操作没有新进展${doing ? `，一直在重复：${doing}` : ''}。${group ? '可以停止任务后告诉它卡点' : '可以直接发消息告诉它（比如“已经设置好了，直接下一步”），或者停止任务'}；不管的话它会再试一会儿，仍然没有进展就自己停下来说明卡点。`,
          }).catch((e) => console.error('[notify]', e));
        }
      },
    });

    const taskSystemContent = buildTaskContext({
      bot,
      memories,
      teamMemories,
      userProfile,
      queryEmbedding,
      memoryText: memoryState.text,
      skills,
      mcpErrors: mcp.errors,
      trigger: run.trigger,
      // 交互运行的动态召回已在 user 消息里；不再让 query 改动系统背景里的记忆索引。
      query: useMemorySelector ? undefined : lastText,
      extra: [
        group ? `${groupContext(conv!, members, bot.id)}\n\n${boardText}` : boardText,
        team,
        attachmentsOffline ? `## 注意\n${CLOUD_OFFLINE}（这次发来的附件没能放进云电脑：图片你能直接看到，其他附件现在读不到。）` : '',
        workspace.kind === 'local' ? localWorkspaceNote(workspace.root, { browser: !!cloud.local?.browser, commands: !!cloud.local?.commands }) : '',
        workspace.kind !== 'local' && activeBrowserBackend === 'local'
          ? '## 浏览器环境（本次以这里为准，与角色描述冲突时听这里的）\n- 本次浏览器操作使用的是**用户本机的 Chrome 浏览器**（通过 Niuma Bot 扩展），不是云电脑里的浏览器。回复用户时请如实说明是在本机 Chrome 浏览器中打开/操作的，不要说成「云电脑」。登录状态是用户本人的账号，只在扩展允许的网站里操作，输入并提交前会先问用户。'
          : '',
        cloud.delegated ? '## 云电脑\n本 Bot 已配置独立的云电脑操作模型。需要操作浏览器、执行命令、在工作区读写文件或使用保险箱时，用 cloud_task 一次交代完整目标。云电脑助手会返回结果和产物路径；根据结果继续回复。' : '',
        browserProfileHint ? `## 浏览器身份\n${browserProfileHint}` : '',
        fitted.summary ? `## 本对话较早部分的摘要（原始消息已省略）\n${fitted.summary}` : '',
        mentionHint(lastText, connectors),
        skillMatchHint(skills, lastText, 'model'),
        // 没配置图片生成、用户却想要图：告诉 Bot 怎么回答，别自己用代码画一张凑数
        !imageOn && wantsImage(lastText) ? `## 图片生成没有配置\n你还没有选图片模型，没有生成图片的工具。用户想要 AI 生成的图片时，直接告诉他：先在「模型 · 图片模型」页（/models?tab=image）登记一个图片模型（如 gpt-image-1）并给这个 Bot 启用，也可以在这个 Bot 的设置（/b/${bot.id}/settings）里选择「图片模型」。不要用代码或脚本画一张图来凑数，除非用户明确要这样做（比如要图表、简单的几何图形）。` : '',
      ],
    });
    const guardedTools = guardTools(ctx, tools, await sensitiveStrings(bot.teamId), mcp.toolAccess);

    // 已知的模型窗口（Bot 设置里写明的，或以前被截断时学到的）；换了备用模型就不再按它处理
    let ctxWindow = await contextWindowOf(activeBot ?? bot);
    const watchSilentTruncation = await mayTruncateSilently(activeBot ?? bot);
    // 工具定义的字符量（发送前估算请求大小用）：zod 写的工具要先转成 JSON Schema 才量得准
    const toolCharsCache = new Map<string, number>();
    const fixedCharsOf = (active: string[] | undefined) => {
      let n = STABLE_PROMPT.length;
      for (const name of active ?? Object.keys(guardedTools)) {
        let c = toolCharsCache.get(name);
        if (c === undefined) {
          const t: any = (guardedTools as any)[name];
          let size = name.length + (typeof t?.description === 'string' ? t.description.length : 0);
          try { size += JSON.stringify(asSchema(t?.inputSchema).jsonSchema ?? {}).length; } catch {}
          toolCharsCache.set(name, size);
          c = size;
        }
        n += c ?? 0;
      }
      return n;
    };
    // 每一步发送前的预计输入、丢掉的历史条数：记进用量明细，和真实输入对照估算准不准
    const windowTrace: { predicted?: number; dropped?: number; droppedSteps?: number; cutNewest?: boolean }[] = [];
    // 撑爆后学窗口用：最近一步成功的真实输入；最近一步发送前的预计大小（撑爆的那一步没有真实值）
    let lastOkInput: number | null = null;
    let lastPredicted: number | null = null;
    const runStreamWithModel = async (activeModel: typeof model, priorMessages: ModelMessage[], modelTag: string) => {
      if (steering && steeringUsed) {
        // 上一次调用没送达的追加消息，会被标成「未送达」放回队列；这个标记是异步写的，
        // 先等它写完再开始，不然新的一次会看到它还在「发送中」而跳过，之后再也没人发它
        await awaitSteering();
        steering = createSteering();
      }
      steeringUsed = true;
      stepOffset = completedSteps.length;
      // 发送前估算用：上一步实际发出的量；每一步是否删过内容（判断「输入变少」是不是我们自己删的）
      let lastSent: { chars: number; fixedChars: number } | null = null;
      const sentLog: { chars: number; fixedChars: number }[] = [];
      let charsPerToken = CHARS_PER_TOKEN_NEW;
      const removedAt: boolean[] = [];
      let keepFrom = -1;
      let windowRechecked = false;
      windowTrace.length = 0;
      const res = streamText({
        experimental_steering: steering,
        onLanguageModelCallEnd: usageRecorder({ runId }),
        onStepEnd: (st) => {
          completedSteps.push(st.response.messages as ModelMessage[]);
          const used = (st as any).usage?.inputTokens;
          if (typeof used === 'number' && used > 0) lastOkInput = used;
        },
        model: activeModel,
        // 固定的提示词在前、每次不同的背景作为第二条系统消息：让工具定义能命中服务商的提示词缓存（见 prompt.ts）
        system: STABLE_PROMPT,
        allowSystemInMessages: true,
        messages: [
          { role: 'system', content: taskSystemContent },
          ...modelMessages,
          ...priorMessages,
        ],
        tools: guardedTools,
        prepareStep: async ({ stepNumber, messages, steps }) => {
          const lastIn = (steps.at(-1) as any)?.usage?.inputTokens as number | undefined;
          // 运行中被服务端悄悄截断（Ollama 超窗时不报错，只留系统提示和最后一条消息）：模型已看不到任务说明，立刻停下
          const prevIn = (steps.at(-2) as any)?.usage?.inputTokens as number | undefined;
          if (watchSilentTruncation && modelTag === 'primary' && steps.length >= 2 && silentlyTruncated(prevIn, lastIn, removedAt[steps.length - 1] ?? false)) {
            throw new Error(silentTruncationMessage(prevIn!, lastIn!, ctxWindow));
          }
          // 第一步之后模型已经加载，Ollama 这时才报得出运行时窗口
          if (!ctxWindow && !windowRechecked && stepNumber >= 1 && modelTag === 'primary') {
            windowRechecked = true;
            ctxWindow = await contextWindowOf(activeBot ?? bot);
          }
          if (keepFrom < 0) keepFrom = messages.map((m) => m.role).lastIndexOf('user');
          // 上一步的输入已经接近模型窗口：先把较早的工具输出截短，免得下一步被窗口截断（见 context-window.ts）
          let pruned = compactForWindow(pruneOldBrowserSnapshots(messages), lastIn, ctxWindow);
          // 发送前再算一次这一步的请求有多大：放不下就先强制截短工具输出，再丢掉最早的历史；还是放不下就不发
          const fixedChars = fixedCharsOf(loading.activeTools());
          // 用前两步的实测校准新增内容的密度（纯数字、生僻字比网页文字密得多）
          if (steps.length >= 2 && prevIn && lastIn && sentLog[steps.length - 2] && sentLog[steps.length - 1]) {
            charsPerToken = calibrateCharsPerToken(charsPerToken, { inputTokens: prevIn, ...sentLog[steps.length - 2] }, { inputTokens: lastIn, ...sentLog[steps.length - 1] }, removedAt[steps.length - 1] ?? false);
          }
          if (ctxWindow) {
            const last = lastSent && lastIn ? { inputTokens: lastIn, ...lastSent } : null;
            const predict = (ms: typeof messages) => predictInput({ chars: charsOf(ms), fixedChars, last, charsPerToken });
            let p = predict(pruned);
            const fit = fitLine(ctxWindow);
            if (p > fit) {
              pruned = compactForWindow(pruned, ctxWindow, ctxWindow);
              p = predict(pruned);
            }
            if (p > fit) {
              const target = compactLine(ctxWindow);
              const r = dropOldHistory(pruned, keepFrom, (ms) => predict(ms) <= target);
              if (r.dropped) {
                windowTrace[stepNumber] = { ...windowTrace[stepNumber], dropped: r.dropped };
                pruned = r.messages;
                keepFrom = keepFrom - r.dropped + 1;
                p = predict(pruned);
              }
            }
            // 还放不下：多半是这一步新来的一条结果特别大，把它截到刚好放得下，而不是让整个运行失败
            if (p > fit) {
              const cut = truncateNewestToolResult(pruned, (ms) => predict(ms) <= fit);
              if (cut) {
                pruned = cut;
                p = predict(pruned);
                windowTrace[stepNumber] = { ...windowTrace[stepNumber], cutNewest: true };
              }
            }
            // 单轮超长运行仍放不下：保留系统提示、本轮原始任务和最近 2 步，按完整步骤成对省略本轮最早的已完成步骤
            if (p > fit) {
              const target = compactLine(ctxWindow);
              const s = dropOldStepsInTurn(pruned, keepFrom, (ms) => predict(ms) <= target);
              if (s.droppedSteps) {
                pruned = s.messages;
                p = predict(pruned);
                windowTrace[stepNumber] = { ...windowTrace[stepNumber], droppedSteps: s.droppedSteps };
              }
            }
            windowTrace[stepNumber] = { ...windowTrace[stepNumber], predicted: p };
            if (p > ctxWindow) throw new Error(overWindowMessage(p, ctxWindow));
          }
          removedAt[stepNumber] = pruned !== messages && charsOf(pruned) < charsOf(messages);
          lastPredicted = predictInput({ chars: charsOf(pruned), fixedChars, last: lastSent && lastIn ? { inputTokens: lastIn, ...lastSent } : null, charsPerToken });
          // 进展检测；第一次卡住时，能看图的模型再请一个独立观察者看一眼当前截图（换观察者，而不是让它再看仔细点）
          const { stall: _stall, ...stallResult } = await stallStep(progress, steps, messages, pruned, {
            inspect: ctx.imagesInToolResults ? (img) => inspectScreen(activeModel, img, { abortSignal: abort.signal, onLanguageModelCallEnd: usageRecorder({ runId }) }) : undefined,
          });
          // 到了步数上限的最后一步：不能再调用工具，必须给出最终回复。否则运行会停在半路——没有结论，却被记为「成功」
          if (bot.maxSteps > 0 && stepNumber >= bot.maxSteps - 1) {
            lastSent = sentLog[stepNumber] = { chars: charsOf(pruned), fixedChars };
            return {
              activeTools: loading.activeTools() as any,
              toolChoice: 'none' as const,
              messages: [...pruned, { role: 'user' as const, content: `【系统提示】已经到了步数上限（${bot.maxSteps} 步），这是最后一步，不能再调用工具。请基于目前已经得到的信息，直接给出最终回复：先说结论和已完成的部分，再明确列出还没做完的事和下一步该怎么继续。不要说你还要去查。` }],
            };
          }
          // 提示只在升级的那一步追加一次：返回的 messages 会延续到后面的步骤
          lastSent = sentLog[stepNumber] = { chars: charsOf((stallResult as any).messages ?? pruned), fixedChars };
          return {
            activeTools: loading.activeTools() as any,
            ...stallResult,
          };
        },
        // 0 = 不限制：让模型自己决定什么时候做完（用户随时可以停止）
        stopWhen: stepCountIs(
          run.trigger === 'delegate'
            ? (bot.maxSteps > 0 ? Math.min(bot.maxSteps, Number(process.env.DELEGATE_MAX_STEPS ?? 80)) : Number(process.env.DELEGATE_MAX_STEPS ?? 80))
            : (bot.maxSteps > 0 ? bot.maxSteps : Number.MAX_SAFE_INTEGER),
        ),
        // 开启显式推理强度时省略 temperature，避免 OpenAI 推理模型与 Anthropic Extended Thinking 报错
        temperature: bot.agentConfig?.reasoningEffort ? undefined : (bot.temperature ?? undefined),
        abortSignal: abort.signal,
        maxRetries: sdkMaxRetries,
        // 同一会话、同一 Bot 的请求带上相同的缓存键，让服务商（尤其是多后端的中转站）把它们路由到同一处命中提示词缓存
        providerOptions: { openai: { promptCacheKey: `${conversationId}:${bot.id}:${modelTag}` } },
      });

      steerPending();
      for await (const part of res.fullStream) {
        switch (part.type) {
          case 'steering-message': {
            const p = part as any;
            const at = stepOffset + p.stepNumber;
            deliveredByStep.set(at, [...(deliveredByStep.get(at) ?? []), p.id]);
            break;
          }
          case 'text-delta':
            noteIntent(runId, part.text);
            await publish(conversationId, { type: 'text-delta', runId, text: part.text });
            break;
          // 新的一步：上一步说的话不再算这一步动手的理由（审批依据，见 lib/approval-evidence.ts）
          case 'start-step':
            resetIntent(runId);
            break;
          case 'reasoning-delta':
            await publish(conversationId, { type: 'reasoning-delta', runId, text: (part as any).text });
            break;
          // 模型一开始生成工具参数就先告诉前端：写长文件时参数要生成一两分钟，否则这段时间只能显示「正在想下一步」。
          // 参数生成完后的 tool-call 用同一个 id 补上 input
          case 'tool-input-start':
            await publish(conversationId, { type: 'tool-call', runId, toolCallId: part.id, toolName: part.toolName, input: undefined });
            break;
          case 'tool-call':
            await publish(conversationId, { type: 'tool-call', runId, toolCallId: part.toolCallId, toolName: part.toolName, input: slim(part.input) });
            break;
          case 'tool-result':
            await publish(conversationId, { type: 'tool-result', runId, toolCallId: part.toolCallId, toolName: part.toolName, output: slim(part.output) });
            break;
          case 'tool-error':
            await publish(conversationId, {
              type: 'tool-result',
              runId,
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              output: { error: String((part as any).error?.message ?? (part as any).error) },
              isError: true,
            });
            break;
          case 'error':
            throw (part as any).error;
        }
      }
      return res;
    };

    let preFallbackMessages: ModelMessage[] = [];
    let result!: Awaited<ReturnType<typeof runStreamWithModel>>;
    // 撑爆后的自动修复：云端超窗时整个请求被拒、那一步没有执行，可以学到窗口、从已完成的步骤接着做，
    // 这时发送前的压缩（截旧输出、丢最早历史、截最新结果）会自动接上。学到的窗口记下来，下次运行一开始就知道
    const overflowLog: { afterStep: number; window: number; source: string }[] = [];
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          result = await runStreamWithModel(model, preFallbackMessages, 'primary');
          break;
        } catch (err: any) {
          if (abort.signal.aborted || !isContextOverflowError(err)) throw err;
          if (attempt >= MAX_OVERFLOW_RECOVERIES) {
            throw new Error(`上下文超过了模型窗口，已自动压缩后重试 ${MAX_OVERFLOW_RECOVERIES} 次仍然放不下（目前记下的窗口约 ${ctxWindow} token）。可以换用窗口更大的模型，或把任务拆小后重试。服务商的报错：${String(err?.message ?? err).slice(0, 200)}`);
          }
          const learned = windowAfterOverflow({ parsed: windowFromOverflowError(err), lastOkInput, failedPredicted: lastPredicted, current: ctxWindow });
          if (!learned) throw err;
          ctxWindow = learned.window;
          await rememberWindow(activeBot ?? bot, learned.window, { guess: learned.source !== 'error' });
          preFallbackMessages = await resumeMessages();
          overflowLog.push({ afterStep: completedSteps.length, window: learned.window, source: learned.source });
          console.warn(`[run ${runId}] context overflow after ${completedSteps.length} steps, window ${learned.window} (${learned.source}); compacting and continuing`);
          await publish(conversationId, { type: 'run-status', runId, status: `上下文超过了模型窗口，已记下窗口约 ${learned.window} token，压缩后继续` });
        }
      }
    } catch (primaryErr: any) {
      if (abort.signal.aborted || !isFallbackWorthyError(primaryErr)) throw primaryErr;
      const fb = await getFallbackModelForBot(activeBot!, {
        maxNetworkRetries: networkRetries,
        onRetry: notifyRetry('fallback'),
      });
      if (!fb) throw primaryErr;
      console.warn(`[run ${runId}] primary model failed (${primaryErr?.message ?? primaryErr}), switching to fallback ${fb.providerName}/${fb.modelId}`);
      await publish(conversationId, {
        type: 'run-status',
        runId,
        status: `主模型暂时不可用，已自动切换至备用模型 ${fb.providerName} · ${fb.modelId}`,
      });
      preFallbackMessages = await resumeMessages();
      ctxWindow = null;
      ctx.imagesInToolResults = supportsImagesInToolResults(fb.model);
      result = await runStreamWithModel(fb.model, preFallbackMessages, `fallback:${fb.modelId}`);
    }

    // 输出被截断（多半是上下文窗口满了）不是正常结束：如实记为失败，并记下窗口大小供下次提前截短。
    // 已完成的步骤由下面的失败处理写进记录
    {
      const finish = await result.finishReason;
      if (isTruncated(finish)) {
        const last = (await result.steps).at(-1) as any;
        const learned = learnedWindow(last?.usage);
        if (learned && !ctxWindow && !preFallbackMessages.length) await rememberWindow(activeBot ?? bot, learned);
        throw new Error(truncationMessage(last?.usage, ctxWindow ?? learned));
      }
    }

    // 等追加消息都有了结果（交给 Bot / 没来得及），再写记录
    followSub?.disconnect();
    await steerChain;
    await Promise.all(outcomes);
    const responseMessages = [...preFallbackMessages, ...(await result.responseMessages)];
    let seq = await nextSeq(conversationId);
    if (deliveredByStep.size) {
      // 追加消息按交给 Bot 的位置插进这一轮的记录：第 N 步之前
      const items = new Map((await fu.listFollowups(conversationId)).map((f) => [f.id, f]));
      const rows: (typeof schema.messages.$inferInsert)[] = [];
      // 整次运行的所有步骤（含切换备用模型、撑爆接着做之前完成的），不只是最后一次调用的
      completedSteps.forEach((msgs, i) => {
        for (const id of deliveredByStep.get(i) ?? []) {
          const f = items.get(id);
          if (f) rows.push({ id: newId('msg'), conversationId, runId, role: 'user', authorUserId: f.authorUserId, content: { role: 'user', content: f.text } as any, seq: seq++ });
        }
        for (const m of msgs) rows.push({ id: newId('msg'), conversationId, runId, role: m.role as 'assistant' | 'tool', authorBotId: bot.id, content: stripNul(m) as any, seq: seq++ });
      });
      if (rows.length) await db.insert(schema.messages).values(rows);
      await fu.removeFollowups(conversationId, [...deliveredByStep.values()].flat());
      persistedFollowups = true;
    } else if (responseMessages.length) {
      await db.insert(schema.messages).values(
        responseMessages.map((m) => ({ id: newId('msg'), conversationId, runId, role: m.role as 'assistant' | 'tool', authorBotId: bot.id, content: stripNul(m) as any, seq: seq++ })),
      );
    }
    persistedSteps = true;
    const total = await result.totalUsage;
    // 每一步的用量（分析 token 花在哪一步、哪个工具结果上）
    const steps = (await result.steps).map((st: any, i: number) => ({
      ...(windowTrace[i] ?? {}),
      in: st.usage?.inputTokens ?? 0,
      cached: st.usage?.inputTokenDetails?.cacheReadTokens ?? 0,
      out: st.usage?.outputTokens ?? 0,
      tools: (st.toolCalls ?? []).map((c: any) => c.toolName),
      resultChars: (st.toolResults ?? []).map((r: any) => JSON.stringify(r.output ?? '').length),
    }));
    const planOpen = openPlanItems(responseMessages as any);
    await db.update(schema.runs).set({ usage: { ...total, steps, ...(planOpen?.length ? { planOpen: planOpen.length } : {}), ...(overflowLog.length ? { overflow: overflowLog } : {}) } as any, ...normalizeUsage(total) }).where(eq(schema.runs.id, runId));
  } catch (e: any) {
    if (abort.signal.aborted) {
      status = 'cancelled';
      error = '已停止';
    } else {
      status = 'failed';
      error = e?.responseBody ? `${e.message}: ${String(e.responseBody).slice(0, 500)}` : (e?.message ?? String(e));
    }
    // 已经完成的步骤：停止 / 失败也写进记录（追加消息按交给 Bot 的位置插在对应步骤前面）
    if (!persistedSteps && completedSteps.length) {
      try {
        const { listFollowups, removeFollowups } = await import('../lib/followups.js');
        const items = new Map((await listFollowups(conversationId)).filter((f) => f.status === 'delivered' && f.runId === runId).map((f) => [f.id, f]));
        const placed: string[] = [];
        let seq = await nextSeq(conversationId);
        const rows: (typeof schema.messages.$inferInsert)[] = [];
        completedSteps.forEach((msgs, i) => {
          for (const id of deliveredByStep.get(i) ?? []) {
            const f = items.get(id);
            if (!f) continue;
            placed.push(id);
            rows.push({ id: newId('msg'), conversationId, runId, role: 'user', authorUserId: f.authorUserId, content: { role: 'user', content: f.text } as any, seq: seq++ });
          }
          for (const m of msgs) rows.push({ id: newId('msg'), conversationId, runId, role: m.role as 'assistant' | 'tool', authorBotId: run.botId, content: stripNul(m) as any, seq: seq++ });
        });
        if (rows.length) await db.insert(schema.messages).values(rows);
        if (placed.length) await removeFollowups(conversationId, placed);
      } catch (err: any) {
        console.error('[run] 保存已完成的步骤失败', err?.message ?? err);
      }
    }
    // 已经交给 Bot 的追加消息：这一轮失败 / 停止也要留在记录里
    if (!persistedFollowups) {
      const { listFollowups, removeFollowups } = await import('../lib/followups.js');
      const delivered = (await listFollowups(conversationId)).filter((f) => f.status === 'delivered' && f.runId === runId);
      for (const f of delivered) {
        await db.insert(schema.messages).values({ id: newId('msg'), conversationId, runId, role: 'user', authorUserId: f.authorUserId, content: { role: 'user', content: f.text } as any, seq: await nextSeq(conversationId) });
      }
      await removeFollowups(conversationId, delivered.map((f) => f.id));
    }
    // 把失败信息作为助手消息记下来，保证对话可以继续
    await db.insert(schema.messages).values({
      id: newId('msg'),
      conversationId,
      runId,
      authorBotId: run.botId,
      role: 'assistant',
      content: { role: 'assistant', content: `⚠️ 任务${status === 'cancelled' ? '已停止' : `失败：${error}`}` } as any,
      seq: await nextSeq(conversationId),
    });
  } finally {
    stopFollowing();
    forgetIntent(runId);
    clearInterval(cancelPoll);
    await releaseLock();
    if (slots && holding) slots.release();
    await mcp.close();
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
    if (bot) await publishTeam(bot.teamId, { type: 'bots-changed', botId: bot.id, conversationId: run.conversationId });
    if (bot && status === 'cancelled') {
      if (run.fanoutId) await completeFanoutTask(run.fanoutId, runId, false, '已被停止', startRun).catch((e) => console.error('[fanout]', e));
      else await deliverDelegation(run, bot.name, status, '任务已停止').catch((e) => console.error('[deliver]', e));
    }
    if (bot && status !== 'cancelled') {
      const tail = await db.select().from(schema.messages).where(eq(schema.messages.runId, runId)).orderBy(asc(schema.messages.seq));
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
          artifactPaths: arts.map((a) => a.path).filter((p): p is string => !!p),
          tailMessages: tail,
        });
      };
      if (run.fanoutId) {
        const result = status === 'succeeded' ? fullReply(tail.filter((m) => m.role === 'assistant').map((m) => m.content)) : await failureSummary();
        await completeFanoutTask(run.fanoutId, runId, status === 'succeeded', result, startRun).catch((e) => console.error('[fanout]', e));
      } else if (run.parentConversationId && run.parentBotId) {
        const result = status === 'succeeded' ? fullReply(tail.filter((m) => m.role === 'assistant').map((m) => m.content)) : await failureSummary();
        await deliverDelegation(run, bot.name, status, result)
          .catch((e) => console.error('[deliver]', e));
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
        body: status === 'succeeded' ? summarizeReply(tail.filter((m) => m.role === 'assistant').map((m) => m.content)) : (error ?? ''),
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
      const tail = await db.select().from(schema.messages).where(eq(schema.messages.runId, runId)).orderBy(asc(schema.messages.seq));
      const { telegramRunEnded } = await import('../lib/telegram/service.js');
      await telegramRunEnded(conversationId, bot, status, fullReply(tail.filter((m) => m.role === 'assistant').map((m) => m.content)), error).catch((e) => console.error('[telegram]', e));
      const { feishuRunEnded } = await import('../lib/feishu/service.js');
      await feishuRunEnded(conversationId, bot, status, fullReply(tail.filter((m) => m.role === 'assistant').map((m) => m.content)), error).catch((e) => console.error('[feishu]', e));
      const { wecomRunEnded } = await import('../lib/wecom/service.js');
      await wecomRunEnded(conversationId, bot, status, fullReply(tail.filter((m) => m.role === 'assistant').map((m) => m.content)), error).catch((e) => console.error('[wecom]', e));
      const { imessageRunEnded } = await import('../lib/imessage.js');
      await imessageRunEnded(conversationId, bot, status, fullReply(tail.filter((m) => m.role === 'assistant').map((m) => m.content)), error).catch((e) => console.error('[imessage]', e));
      const { slackRunEnded } = await import('../lib/slack/service.js');
      await slackRunEnded(conversationId, bot, status, fullReply(tail.filter((m) => m.role === 'assistant').map((m) => m.content)), error).catch((e) => console.error('[slack]', e));
    }
  }
}

/** 群聊里给 Bot 的说明：成员、怎么接力 */
function groupContext(conv: typeof schema.conversations.$inferSelect, members: (typeof schema.bots.$inferSelect)[], selfId: string) {
  const others = members.filter((m) => m.id !== selfId);
  const coordinator = members[0];
  const isCoordinator = coordinator?.id === selfId;
  return [
    `## 群聊「${conv.title}」`,
    `你和以下成员在同一个群聊里协作（用户也在）：`,
    ...others.map((m) => `- ${m.name}${m.role ? `：${m.role.replace(/\s+/g, ' ').slice(0, 80)}` : ''}`),
    '规则：别人发言以「[名字]：」开头；用户用 @名字 点名谁回答。只回答自己负责的部分，不要重复别人说过的内容，保持简洁。',
    others.length
      ? '分工方式：可以拆开同时做的，用 ask_members 并行分派（结果会自动汇总回来）；只需要某一个人接着做的，用 handoff 交给他。都不需要时自己回答，不要为了交接而交接。'
      : '',
    '用 board_update 维护群聊看板：多人协作开始时写当期目标和分工，完成关键阶段或交付文件后及时把最新状态写回任务和备注（不要让看板停留在过时状态）；看板和共享产出所有成员都能看到。',
    isCoordinator
      ? '产线项目设定自动维护（你作为协调者主责）：成员技能、保险箱凭据名和共享目录文件已由系统自动实时感知，无需手抄；只需把人为约定的共享工作目录（workdir）、实测过的脚本/API 调用注意事项（capabilities）以及用户拍板的长期 SOP/规范（sop）用 board_update 的 project 字段增量沉淀下来（保留已有有效条目，不放单期进度）。'
      : '产线项目设定（跨期共享）：成员技能、保险箱凭据名和目录文件已由系统自动感知；project 一般由协调者维护，但当你亲手建好共享目录或验证了新的脚本/API 注意事项时，也可以用 board_update 的 project 字段补充对应字段（保留已有有效内容）。',
    '记忆优先级：本群的「产线项目设定」「实时环境与能力」与群看板优先于你的个人长期记忆；个人记忆仅用于了解用户跨群通用偏好。本群的工作目录、SOP 和期次进展请用 board_update 维护，不要用 remember 写进个人长期记忆（以免污染单聊和其他群）。',
    '重要：协作对象已经是本群成员时，必须用 handoff（顺序交接，对方直接在群里发言让用户可见）或 ask_members（并行派发并自动同步看板），不要对本群成员用私聊委派 delegate_task。',
  ]
    .filter(Boolean)
    .join('\n');
}
