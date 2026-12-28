import { and, asc, desc, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { startSse } from '../lib/sse.js';
import { hostUploadPath } from '../agent/attachments.js';
import { z } from 'zod';
import { listFollowups, view } from '../lib/followups.js';
import { db, schema } from '../db/index.js';
import { actorOf } from '../lib/audit.js';
import { decideApproval } from '../lib/approvals.js';
import { approvalChannel, conversationStream, publish, streamEvent } from '../lib/events.js';
import { createRedis, redis } from '../lib/redis.js';
import { appendMessages, cancelKey, deliverDelegation, startRun } from '../queue/index.js';
import { newId } from '../lib/id.js';
import { undoKey } from '../lib/undo.js';
import { sandboxCall } from '../sandbox/index.js';
import { approvalOf, botOf, conversationOf, runOf, tenant } from '../lib/tenant.js';
import { forDisplay } from '../lib/display.js';
import { buildDisplayTurns, enrichApproval } from '../lib/mobile-view.js';
import { USER_FORM_TOOL } from '../lib/user-form-fields.js';
import { dismissUserForm, listUserForms, submitUserForm } from '../lib/user-forms.js';
import { restoreFromSnapshot, snapshotRuns, workdirChanges } from '../lib/workdir-snapshots.js';
import { auditReq } from '../lib/audit.js';
import { markDelegationReturned, pendingDelegationReturn } from '../lib/delegation.js';
import { fullReply } from '../lib/notify.js';
import { denySecretRequest, listSecretRequests, SECRET_REQUEST_TOOL, submitSecretRequest } from '../lib/secret-requests.js';
import { ALL_ENGINES, engineLabel } from '../agent/adapters/types.js';

const ACTIVE = ['queued', 'running', 'waiting_approval'] as const;

export async function chatRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { botId?: string } }>('/api/conversations', async (req) => {
    const { teamId } = tenant(req);
    const rows = await db
      .select({ c: schema.conversations, active: sql<boolean>`exists (
        select 1 from runs where conversation_id = ${schema.conversations.id}
        and status in ('queued', 'running', 'waiting_approval')
      )` })
      .from(schema.conversations)
      .innerJoin(schema.bots, eq(schema.bots.id, schema.conversations.botId))
      // 单聊，以及这个 Bot 回答过的问答（exchange）
      .where(and(eq(schema.bots.teamId, teamId), inArray(schema.conversations.kind, ['direct', 'exchange']), req.query.botId ? eq(schema.conversations.botId, req.query.botId) : undefined))
      .orderBy(desc(schema.conversations.updatedAt))
      .limit(200);
    return rows.map(({ c, active }) => ({ ...c, active }));
  });

  app.get<{ Params: { id: string } }>('/api/conversations/:id', async (req) => {
    const conv = await conversationOf(req, req.params.id);
    const [messages, activeRuns, pending] = await Promise.all([
      db.select().from(schema.messages).where(eq(schema.messages.conversationId, conv.id)).orderBy(asc(schema.messages.seq)),
      db.select().from(schema.runs).where(and(eq(schema.runs.conversationId, conv.id), inArray(schema.runs.status, [...ACTIVE]))),
      db.select().from(schema.approvals).where(and(eq(schema.approvals.conversationId, conv.id), eq(schema.approvals.status, 'pending'), ne(schema.approvals.toolName, USER_FORM_TOOL), ne(schema.approvals.toolName, SECRET_REQUEST_TOOL))),
    ]);
    let groupMembers: { id: string; name: string; avatar: string; engine: string; role: string; ready: boolean }[] | undefined;
    let rootGroupId: string | undefined;
    let rootGroupTitle: string | undefined;
    let groupProject: schema.GroupProject | null | undefined;
    let isTopic: boolean | undefined;
    if (conv.kind === 'group') {
      const { rootGroupOf } = await import('../lib/groups.js');
      const root = await rootGroupOf(conv);
      rootGroupId = root.id;
      rootGroupTitle = root.title;
      groupProject = root.board?.project ?? null;
      isTopic = root.id !== conv.id;
      const ids = conv.members ?? [];
      const rows = ids.length
        ? await db
            .select({
              id: schema.bots.id,
              name: schema.bots.name,
              avatar: schema.bots.avatar,
              engine: schema.bots.engine,
              role: schema.bots.role,
              providerId: schema.bots.providerId,
              modelId: schema.bots.modelId,
            })
            .from(schema.bots)
            .where(inArray(schema.bots.id, ids))
        : [];
      groupMembers = ids
        .map((id) => rows.find((r) => r.id === id))
        .filter((x): x is NonNullable<typeof x> => !!x)
        .map(({ id, name, avatar, engine, role, providerId, modelId }) => ({
          id,
          name,
          avatar,
          engine,
          role: role.replace(/\s+/g, ' ').trim().slice(0, 160),
          ready: engine !== 'model' || !!(providerId && modelId),
        }));
    }
    // 发消息的成员（群聊里显示是谁说的）
    const authorIds = [...new Set(messages.map((m) => m.authorUserId).filter((x): x is string => !!x))];
    const authorRows = authorIds.length ? await db.select({ id: schema.users.id, email: schema.users.email }).from(schema.users).where(inArray(schema.users.id, authorIds)) : [];
    const authors = Object.fromEntries(authorRows.map((u) => [u.id, u.email.split('@')[0]]));
    const [source] = await db.select({ botId: schema.conversations.botId, conversationId: schema.conversations.id, kind: schema.conversations.kind })
      .from(schema.runs)
      .innerJoin(schema.conversations, eq(schema.conversations.id, schema.runs.parentConversationId))
      .where(and(eq(schema.runs.conversationId, conv.id), eq(schema.runs.trigger, 'delegate')))
      .limit(1);
    const followups = conv.kind === 'group' ? [] : (await listFollowups(conv.id)).map(view);
    // 这个对话派出去、还在做的任务
    const { teamId } = tenant(req);
    const descendants = sql`(
      with recursive descendant(id) as (
        select ${conv.id}::text
        union
        select r.conversation_id from runs r join descendant d on d.id = r.parent_conversation_id
          join bots b on b.id = r.bot_id and b.team_id = ${teamId}
        where r.trigger in ('delegate', 'callback')
      )
      select id from descendant
    )`;
    const delegations = await db.select({
      runId: schema.runs.id, botId: schema.runs.botId, botName: schema.bots.name, status: schema.runs.status, conversationId: schema.runs.conversationId,
      waitingForInput: sql<boolean>`exists (select 1 from approvals as pending where pending.run_id = ${schema.runs.id}
        and pending.tool_name = ${USER_FORM_TOOL} and pending.status = 'pending')`,
    })
      .from(schema.runs).innerJoin(schema.bots, eq(schema.bots.id, schema.runs.botId))
      .where(and(eq(schema.bots.teamId, teamId), inArray(schema.runs.parentConversationId, descendants),
        inArray(schema.runs.trigger, ['delegate', 'callback']), inArray(schema.runs.status, [...ACTIVE])));
    const enrichedActiveRuns = await Promise.all(
      activeRuns.map(async (r) => ({
        ...r,
        reason: r.status === 'queued' ? (await redis.get(`run:waitreason:${r.id}`)) ?? undefined : undefined,
      })),
    );
    const activeRun = enrichedActiveRuns[0] ?? null;
    // 问答对话（exchange）：提问方的对话在哪
    const [askedFrom] = conv.kind === 'exchange' && conv.parentConversationId
      ? await db.select({ botId: schema.conversations.botId, conversationId: schema.conversations.id, kind: schema.conversations.kind }).from(schema.conversations).where(eq(schema.conversations.id, conv.parentConversationId))
      : [];
    const formRunIds = [...new Set([
      ...activeRuns.map((run) => run.id),
      ...messages.flatMap((message) => message.role === 'assistant' && message.runId ? [message.runId] : []),
    ])];
    const [userForms, secretRequests, statRows, artifactRows] = await Promise.all([
      listUserForms(conv.id, formRunIds),
      listSecretRequests(conv.id, formRunIds),
      formRunIds.length
        ? db
            .select({
              id: schema.runs.id,
              inputTokens: schema.runs.inputTokens,
              cachedInputTokens: schema.runs.cachedInputTokens,
              outputTokens: schema.runs.outputTokens,
              costUsd: schema.runs.costUsd,
              createdAt: schema.runs.createdAt,
              finishedAt: schema.runs.finishedAt,
            })
            .from(schema.runs)
            .where(inArray(schema.runs.id, formRunIds))
        : Promise.resolve([]),
      formRunIds.length
        ? db
            .select({
              id: schema.artifacts.id,
              runId: schema.artifacts.runId,
              botId: schema.artifacts.botId,
              kind: schema.artifacts.kind,
              title: schema.artifacts.title,
              description: schema.artifacts.description,
              url: schema.artifacts.url,
              path: schema.artifacts.path,
              sourcePath: schema.artifacts.sourcePath,
              version: schema.artifacts.version,
              canvas: sql<boolean>`${schema.artifacts.source} is not null`,
            })
            .from(schema.artifacts)
            .where(and(
              eq(schema.artifacts.teamId, tenant(req).teamId),
              eq(schema.artifacts.conversationId, conv.id),
              eq(schema.artifacts.tier, 'deliverable'),
              inArray(schema.artifacts.runId, formRunIds),
              inArray(schema.artifacts.kind, ['page', 'file', 'link']),
            ))
            .orderBy(asc(schema.artifacts.createdAt))
        : Promise.resolve([]),
    ]);
    const runArtifacts: Record<string, Array<{ id: string; kind: 'page' | 'file' | 'link'; botId: string | null; title: string; description: string; url: string | null; path: string | null; sourcePath: string | null; version: number; canvas: boolean }>> = {};
    for (const a of artifactRows) {
      if (!a.runId || (a.kind !== 'page' && a.kind !== 'file' && a.kind !== 'link')) continue;
      (runArtifacts[a.runId] ??= []).push({
        id: a.id,
        kind: a.kind,
        botId: a.botId,
        title: a.title,
        description: a.description,
        url: a.url,
        path: a.path,
        sourcePath: a.sourcePath,
        version: a.version,
        canvas: Boolean(a.canvas),
      });
    }
    const runStats = Object.fromEntries(
      statRows.map((r) => [
        r.id,
        {
          inputTokens: r.inputTokens,
          cachedInputTokens: r.cachedInputTokens,
          outputTokens: r.outputTokens,
          costUsd: r.costUsd,
          durationMs: r.finishedAt ? Math.max(0, +new Date(r.finishedAt) - +new Date(r.createdAt)) : null,
        },
      ]),
    );
    // 本机 Bot 的运行前快照：哪些运行可以「恢复到这次运行之前」
    const snapRuns = new Set(await snapshotRuns(conv.botId).catch(() => [] as string[]));
    const workdirSnapshots = [...new Set(messages.map((m) => m.runId).filter((id): id is string => !!id && snapRuns.has(id)))];
    const delegationReturn = conv.kind === 'direct' && source ? await pendingDelegationReturn(conv.id).catch(() => null) : null;
    const displayMessages = messages.map((m) => forDisplay(m));
    const memberNames = Object.fromEntries((groupMembers ?? []).map((b) => [b.id, b.name]));
    const displayTurns = buildDisplayTurns(displayMessages, conv.botId, memberNames);
    const enrichedApprovals = pending.map(enrichApproval);
    return { ...conv, workdirSnapshots, askedFrom, userForms, secretRequests, runStats, runArtifacts, messages: displayMessages, displayTurns, activeRun, activeRuns: enrichedActiveRuns, pendingApprovals: enrichedApprovals, groupMembers, rootGroupId, rootGroupTitle, groupProject, isTopic, authors, delegatedFrom: source, delegationReturn, followups, activeDelegations: delegations };
  });

  /**
   * 重新生成最后一轮回复：删掉最后一条用户消息之后的回复，用同一条消息再跑一次。
   * 只支持模型引擎的单聊：Codex / Claude Code 的会话在本机，删掉界面上的回复它们仍然记得。
   */
  app.post<{ Params: { id: string } }>('/api/conversations/:id/regenerate', async (req, reply) => {
    const conv = await conversationOf(req, req.params.id);
    if (conv.kind !== 'direct') return reply.code(400).send({ error: '群聊不支持重新生成' });
    const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, conv.botId));
    if (!bot || bot.engine !== 'model') return reply.code(400).send({ error: '本机 Agent 的会话保存在本机，不支持重新生成；可以直接再发一次' });
    const active = await db.select({ id: schema.runs.id }).from(schema.runs).where(and(eq(schema.runs.conversationId, conv.id), inArray(schema.runs.status, [...ACTIVE])));
    if (active.length) return reply.code(409).send({ error: '这个对话还有任务在执行，请等待完成或先停止' });
    const [lastUser] = await db
      .select({ seq: schema.messages.seq })
      .from(schema.messages)
      .where(and(eq(schema.messages.conversationId, conv.id), eq(schema.messages.role, 'user')))
      .orderBy(desc(schema.messages.seq))
      .limit(1);
    if (!lastUser) return reply.code(400).send({ error: '没有可以重新生成的回复' });
    const after = and(eq(schema.messages.conversationId, conv.id), gt(schema.messages.seq, lastUser.seq));
    const gone = (await db.select({ id: schema.messages.id }).from(schema.messages).where(after)).map((m) => m.id);
    if (gone.length) await db.delete(schema.feedback).where(inArray(schema.feedback.messageId, gone));
    const body = z.object({ returnDelegation: z.boolean().optional() }).optional().parse(req.body);
    const pendingReturn = body?.returnDelegation ? await pendingDelegationReturn(conv.id).catch(() => null) : null;
    await db.delete(schema.messages).where(after);
    return startRun({
      botId: conv.botId, conversationId: conv.id, text: '', trigger: 'user', noMessage: true, regenerate: true, authorUserId: actorOf(req).id ?? null,
      ...(pendingReturn ? {
        parent: { runId: pendingReturn.parentRunId ?? undefined, conversationId: pendingReturn.parentConversationId, botId: pendingReturn.parentBotId, depth: pendingReturn.depth },
        transfer: pendingReturn.transfer,
      } : {}),
    });
  });

  /** 委派子对话中断后已在子对话重新完成：手动把最新成功结果回传给原委派方 */
  app.post<{ Params: { id: string } }>('/api/conversations/:id/return-delegation', async (req, reply) => {
    const conv = await conversationOf(req, req.params.id);
    if (conv.kind !== 'direct') return reply.code(400).send({ error: '仅单聊委派子对话支持回传' });
    const ret = await pendingDelegationReturn(conv.id);
    if (!ret) return reply.code(409).send({ error: '没有待回传的委派任务（可能已回传或原对话已删除）' });
    if (!ret.latestSucceededRunId) return reply.code(400).send({ error: '这个对话里还没有已完成的执行结果，请先继续完成任务' });
    const [latestRun] = await db.select().from(schema.runs).where(eq(schema.runs.id, ret.latestSucceededRunId));
    if (!latestRun) return reply.code(404).send({ error: '找不到已完成的运行记录' });
    const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, conv.botId));
    if (!bot) return reply.code(404).send({ error: 'Bot 不存在' });
    const msgs = await db
      .select({ content: schema.messages.content })
      .from(schema.messages)
      .where(and(eq(schema.messages.runId, latestRun.id), eq(schema.messages.role, 'assistant')))
      .orderBy(asc(schema.messages.seq));
    const replyText = fullReply(msgs.map((m) => m.content)) || '（已完成，详见子对话）';
    const syntheticRun = {
      ...latestRun,
      parentBotId: ret.parentBotId,
      parentConversationId: ret.parentConversationId,
      parentRunId: ret.parentRunId,
      delegationDepth: ret.depth + 1,
      transfer: ret.transfer,
    };
    await deliverDelegation(syntheticRun, bot.name, 'succeeded', replyText, { resumed: true });
    await markDelegationReturned(conv.id, latestRun.id);
    await publish(conv.id, { type: 'conversation-updated', conversationId: conv.id });
    return { ok: true, parentBotId: ret.parentBotId, parentBotName: ret.parentBotName, parentConversationId: ret.parentConversationId };
  });

  /** 展开被截断的工具输入输出：返回这条消息的完整内容（仍然去掉截图的 base64） */
  app.get<{ Params: { id: string } }>('/api/messages/:id/full', async (req, reply) => {
    const [m] = await db.select().from(schema.messages).where(eq(schema.messages.id, req.params.id));
    if (!m) return reply.code(404).send({ error: '消息不存在' });
    await conversationOf(req, m.conversationId);
    return forDisplay(m, null);
  });

  app.patch<{ Params: { id: string } }>('/api/conversations/:id', async (req) => {
    await conversationOf(req, req.params.id);
    const { title } = z.object({ title: z.string().min(1) }).parse(req.body);
    const [c] = await db.update(schema.conversations).set({ title }).where(eq(schema.conversations.id, req.params.id)).returning();
    return c;
  });

  app.delete<{ Params: { id: string } }>('/api/conversations/:id', async (req) => {
    const conv = await conversationOf(req, req.params.id);
    const { cleanupConversationRoutines } = await import('../lib/routines.js');
    if (conv.kind === 'group' && !conv.parentConversationId) {
      // 删除根群聊时一并清理所有子话题及其定时任务
      const topics = await db
        .select({ id: schema.conversations.id })
        .from(schema.conversations)
        .where(and(eq(schema.conversations.kind, 'group'), eq(schema.conversations.parentConversationId, conv.id)));
      for (const t of topics) await cleanupConversationRoutines(t.id, true);
      if (topics.length) await db.delete(schema.conversations).where(inArray(schema.conversations.id, topics.map((t) => t.id)));
    }
    await cleanupConversationRoutines(conv.id, conv.kind === 'group');
    await db.delete(schema.conversations).where(eq(schema.conversations.id, req.params.id));
    if (conv.kind === 'group') {
      const { publishTeam } = await import('../lib/notify.js');
      await publishTeam(tenant(req).teamId, { type: 'groups-changed' }).catch(() => {});
    }
    return { ok: true };
  });

  app.post('/api/chat', async (req) => {
    const b = z
      .object({
        botId: z.string().optional(),
        conversationId: z.string().nullish(),
        text: z.string().default(''),
        /** 群聊里 Bot 正在发言时：true = 打断当前发言，false = 排队 */
        interrupt: z.boolean().default(false),
        /** 委派子对话中断后续跑：true = 本轮成功后自动回传结果给原委派方 */
        returnDelegation: z.boolean().optional(),
        attachments: z.array(z.object({ id: z.string().regex(/^up_[a-z0-9]+$/), name: z.string(), mediaType: z.string(), size: z.number() })).max(10).default([]),
      })
      .parse(req.body);
    if (!b.text.trim() && !b.attachments.length) throw Object.assign(new Error('消息不能为空'), { statusCode: 400 });
    const { teamId, userId } = tenant(req);
    let botId = b.botId;
    let groupConv: typeof schema.conversations.$inferSelect | null = null;
    let groupTrailingQueue: string[] = [];
    const enqueueGroupUser = async (conv: typeof schema.conversations.$inferSelect, busyIds: string[], targetBotId?: string, queue?: string[]) => {
      const groups = await import('../lib/groups.js');
      // 目标 Bot 正在发言：消息先显示出来并按目标 Bot 排队；可选打断该 Bot
      if (b.attachments.length) throw Object.assign(new Error('Bot 发言期间暂不支持发附件，请稍后再发或先打断'), { statusCode: 409 });
      const messageId = newId('msg');
      await appendMessages(conv.id, [{ id: messageId, conversationId: conv.id, role: 'user', authorUserId: userId, content: { role: 'user', content: b.text } as any }]);
      if (b.interrupt && busyIds.length) {
        const { cancelRun } = await import('../lib/run-control.js');
        const busyRuns = await db.select().from(schema.runs).where(inArray(schema.runs.id, busyIds));
        for (const r of busyRuns) await cancelRun(r);
        // 打断 = 停下这个 Bot，连同它派出去、还没回来的并行子任务（别的 Bot 派的不动）
        await groups.stopFanoutsOf(conv.id, [...new Set(busyRuns.map((r) => r.botId))]);
      }
      await groups.enqueueInbox(conv, { kind: 'user', text: b.text, messageId, ...(targetBotId ? { targetBotId } : {}), ...(queue?.length ? { queue } : {}) }, startRun);
      await publish(conv.id, { type: 'conversation-updated', conversationId: conv.id });
      return { conversationId: conv.id, queued: true, interrupted: b.interrupt };
    };
    if (b.conversationId) {
      const conv = await conversationOf(req, b.conversationId);
      if (conv.kind === 'group') {
        groupConv = conv;
        const groups = await import('../lib/groups.js');
        const busyRuns = await db
          .select({ id: schema.runs.id, botId: schema.runs.botId })
          .from(schema.runs)
          .where(and(eq(schema.runs.conversationId, conv.id), inArray(schema.runs.status, [...ACTIVE])));
        const speakers = await groups.resolveSpeakers(conv, b.text);
        const targetBotId = speakers[0];
        groupTrailingQueue = speakers.slice(1);
        const busyForTarget = targetBotId ? busyRuns.filter((r) => r.botId === targetBotId) : busyRuns;
        if (busyForTarget.length) return enqueueGroupUser(conv, busyForTarget.map((r) => r.id), targetBotId, groupTrailingQueue);
        if (b.interrupt && busyRuns.length) {
          const { cancelRun } = await import('../lib/run-control.js');
          const allBusy = await db.select().from(schema.runs).where(inArray(schema.runs.id, busyRuns.map((r) => r.id)));
          for (const r of allBusy) await cancelRun(r);
          await groups.stopFanoutsOf(conv.id, [...new Set(allBusy.map((r) => r.botId))]);
        }
        // 目标 Bot 空闲：即使其他 Bot 正在工作，也立即并行启动目标 Bot
        botId = targetBotId;
      } else if (botId && conv.botId !== botId) {
        throw Object.assign(new Error('对话不属于这个 Bot'), { statusCode: 400 });
      } else botId = conv.botId;
    }
    const asFollowup = async (conversationId: string, active: string[]) => {
      // Bot 正在工作：变成追加消息（下一步交给它，或这一轮结束后接着处理）；打断 = 先停下当前任务
      const { addFollowup } = await import('../lib/followups.js');
      const f = await addFollowup(conversationId, { text: b.text, attachments: b.attachments as any, authorUserId: userId ?? null });
      if (b.interrupt) {
        // 打断：停下当前任务，连同它派出去的
        const { cancelRun } = await import('../lib/run-control.js');
        for (const id of active) {
          const [r] = await db.select().from(schema.runs).where(eq(schema.runs.id, id));
          if (r) await cancelRun(r, { cascade: true });
        }
      }
      return { conversationId, runId: active[0] ?? null, queued: true, followupId: f.id, interrupted: b.interrupt };
    };
    if (!botId) throw Object.assign(new Error('请指定 Bot'), { statusCode: 400 });
    await botOf(req, botId);
    for (const a of b.attachments) {
      const [u] = await db.select().from(schema.uploads).where(and(eq(schema.uploads.id, a.id), eq(schema.uploads.teamId, teamId)));
      if (!u || !existsSync(hostUploadPath({ id: u.id, name: u.name }))) throw Object.assign(new Error(`附件 ${a.name} 不存在，请重新上传`), { statusCode: 400 });
      Object.assign(a, { name: u.name, mediaType: u.mediaType, size: u.size });
    }
    if (b.conversationId) {
      const activeWhere = groupConv
        ? and(eq(schema.runs.conversationId, b.conversationId), eq(schema.runs.botId, botId), inArray(schema.runs.status, [...ACTIVE]))
        : and(eq(schema.runs.conversationId, b.conversationId), inArray(schema.runs.status, [...ACTIVE]));
      const active = (await db.select({ id: schema.runs.id }).from(schema.runs).where(activeWhere)).map((r) => r.id);
      if (active.length) return groupConv ? enqueueGroupUser(groupConv, active, botId, groupTrailingQueue) : asFollowup(b.conversationId, active);
    }
    const pendingReturn = b.conversationId && b.returnDelegation ? await pendingDelegationReturn(b.conversationId).catch(() => null) : null;
    try {
      const res = await startRun({
        ...b, botId, trigger: 'user', authorUserId: userId,
        ...(pendingReturn ? {
          parent: { runId: pendingReturn.parentRunId ?? undefined, conversationId: pendingReturn.parentConversationId, botId: pendingReturn.parentBotId, depth: pendingReturn.depth },
          transfer: pendingReturn.transfer,
        } : {}),
      });
      if (groupConv) {
        const { attachChain, dropStaleUserInboxForBot } = await import('../lib/groups.js');
        if (groupTrailingQueue.length) await attachChain(res.runId, { queue: groupTrailingQueue });
        await dropStaleUserInboxForBot(groupConv, botId).catch(() => {});
      }
      return res;
    } catch (e: any) {
      // 刚好有任务开始了（比如委派结果送回来或群聊目标 Bot 刚忙起来）：群聊进 inbox，单聊进追加消息
      if (e?.statusCode === 409 && b.conversationId) {
        const activeWhere = groupConv
          ? and(eq(schema.runs.conversationId, b.conversationId), eq(schema.runs.botId, botId), inArray(schema.runs.status, [...ACTIVE]))
          : and(eq(schema.runs.conversationId, b.conversationId), inArray(schema.runs.status, [...ACTIVE]));
        const active = (await db.select({ id: schema.runs.id }).from(schema.runs).where(activeWhere)).map((r) => r.id);
        return groupConv ? enqueueGroupUser(groupConv, active, botId, groupTrailingQueue) : asFollowup(b.conversationId, active);
      }
      throw e;
    }
  });

  /** 撤回还没交给 Bot 的追加消息 */
  app.delete<{ Params: { id: string; fid: string } }>('/api/conversations/:id/followups/:fid', async (req, reply) => {
    await conversationOf(req, req.params.id);
    const { cancelFollowup } = await import('../lib/followups.js');
    const r = await cancelFollowup(req.params.id, req.params.fid);
    if (r === 'sending') return reply.code(409).send({ error: '这条已经在交给 Bot，不能撤回了' });
    if (r === 'missing') return reply.code(404).send({ error: '这条消息已经处理了' });
    return { ok: true };
  });

  /** 委派出去的子任务现在怎么样：状态、正在做的步骤、是否在等批准（委派卡片轮询） */
  app.get<{ Params: { id: string } }>('/api/runs/:id/brief', async (req) => {
    const run = await runOf(req, req.params.id);
    const [bot] = await db.select({ name: schema.bots.name, avatar: schema.bots.avatar }).from(schema.bots).where(eq(schema.bots.id, run.botId));
    const waiting = await db.select({ id: schema.approvals.id, toolName: schema.approvals.toolName, input: schema.approvals.input, reason: schema.approvals.reason }).from(schema.approvals)
      .where(and(eq(schema.approvals.runId, run.id), eq(schema.approvals.status, 'pending')));
    const pending = waiting.find((item) => item.toolName !== USER_FORM_TOOL);
    const recent = await db.select({ content: schema.messages.content }).from(schema.messages)
      .where(and(eq(schema.messages.runId, run.id), eq(schema.messages.role, 'assistant'))).orderBy(desc(schema.messages.seq)).limit(5);
    let lastTool: { name: string; input: unknown } | null = null;
    for (const m of recent) {
      const parts = Array.isArray((m.content as any)?.content) ? (m.content as any).content : [];
      const call = [...parts].reverse().find((p: any) => p?.type === 'tool-call');
      if (call) {
        const input = JSON.stringify(call.input ?? {});
        lastTool = { name: call.toolName, input: input.length > 300 ? `${input.slice(0, 300)}…` : call.input };
        break;
      }
    }
    return {
      id: run.id, conversationId: run.conversationId, botId: run.botId, botName: bot?.name ?? '', avatar: bot?.avatar ?? '',
      status: run.status, error: run.error, createdAt: run.createdAt, finishedAt: run.finishedAt,
      waitingForInput: waiting.some((item) => item.toolName === USER_FORM_TOOL),
      waitingApproval: pending ? { id: pending.id, toolName: pending.toolName, input: pending.input, reason: pending.reason } : null, lastTool,
      usage: { inputTokens: run.inputTokens, outputTokens: run.outputTokens, costUsd: run.costUsd },
    };
  });

  /** 编辑自己发的消息并重新发送：这条之后的内容删掉，用新内容重新回答（附件保留） */
  app.post<{ Params: { id: string } }>('/api/conversations/:id/edit', async (req, reply) => {
    const conv = await conversationOf(req, req.params.id);
    const b = z.object({ messageId: z.string(), text: z.string().trim().min(1).max(100_000) }).parse(req.body);
    if (conv.kind !== 'direct') return reply.code(400).send({ error: '群聊不支持编辑消息' });
    const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, conv.botId));
    if (!bot || bot.engine !== 'model') return reply.code(400).send({ error: '本机 Agent 的会话保存在本机，不支持编辑；可以直接再发一条' });
    const active = await db.select({ id: schema.runs.id }).from(schema.runs).where(and(eq(schema.runs.conversationId, conv.id), inArray(schema.runs.status, [...ACTIVE])));
    if (active.length) return reply.code(409).send({ error: '这个对话还有任务在执行，请等待完成或先停止' });
    const [msg] = await db.select().from(schema.messages).where(and(eq(schema.messages.id, b.messageId), eq(schema.messages.conversationId, conv.id)));
    if (!msg || msg.role !== 'user') return reply.code(404).send({ error: '只能编辑你发的消息' });
    const old = (msg.content as any).content;
    const content = Array.isArray(old)
      ? [{ type: 'text', text: b.text }, ...old.filter((p: any) => p?.type !== 'text')]
      : b.text;
    const after = and(eq(schema.messages.conversationId, conv.id), gt(schema.messages.seq, msg.seq));
    const gone = (await db.select({ id: schema.messages.id }).from(schema.messages).where(after)).map((m) => m.id);
    if (gone.length) await db.delete(schema.feedback).where(inArray(schema.feedback.messageId, gone));
    await db.delete(schema.messages).where(after);
    await db.update(schema.messages).set({ content: { ...(msg.content as any), content } }).where(eq(schema.messages.id, msg.id));
    return startRun({ botId: conv.botId, conversationId: conv.id, text: '', trigger: 'user', noMessage: true, authorUserId: actorOf(req).id ?? null });
  });

  /** 搜索历史对话内容（单聊和群聊） */
  app.get<{ Querystring: { q?: string; botId?: string } }>('/api/conversations/search', async (req) => {
    const { teamId } = tenant(req);
    const q = (req.query.q ?? '').trim();
    if (q.length < 1) return [];
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const rows = await db
      .select({
        conversationId: schema.conversations.id, title: schema.conversations.title, kind: schema.conversations.kind,
        botId: schema.conversations.botId, seq: schema.messages.seq, role: schema.messages.role,
        content: schema.messages.content, createdAt: schema.messages.createdAt,
      })
      .from(schema.messages)
      .innerJoin(schema.conversations, eq(schema.conversations.id, schema.messages.conversationId))
      .innerJoin(schema.bots, eq(schema.bots.id, schema.conversations.botId))
      .where(and(
        eq(schema.bots.teamId, teamId), inArray(schema.messages.role, ['user', 'assistant']),
        req.query.botId ? eq(schema.conversations.botId, req.query.botId) : undefined,
        sql`(${schema.messages.content}->'content')::text ilike ${like}`,
      ))
      .orderBy(desc(schema.messages.createdAt))
      .limit(200);
    const textOf = (c: any): string => typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p) => p?.type === 'text').map((p) => p.text).join('\n') : '';
    const seen = new Set<string>();
    const out = [];
    for (const r of rows) {
      // 摘要去掉 Markdown 符号，读起来像正文
      const text = textOf((r.content as any)?.content).replace(/<!--[\s\S]*?-->/g, '')
        .replace(/^\s*(?:#{1,6}\s|>\s?|[-*]\s|\d+\.\s|-{3,}\s*$|\|)/gm, '').replace(/\*\*|__|`+|\|/g, '').replace(/\s+/g, ' ').trim();
      const i = text.toLowerCase().indexOf(q.toLowerCase());
      if (i < 0) continue; // 只匹配到工具参数之类的，不算
      if (seen.has(r.conversationId)) continue; // 每个对话只给最近一处
      seen.add(r.conversationId);
      out.push({
        conversationId: r.conversationId, title: r.title, kind: r.kind, botId: r.botId, role: r.role, seq: r.seq, createdAt: r.createdAt,
        snippet: `${i > 40 ? '…' : ''}${text.slice(Math.max(0, i - 40), i + q.length + 60)}${i + q.length + 60 < text.length ? '…' : ''}`,
      });
      if (out.length >= 30) break;
    }
    return out;
  });

  /** 全团队统一检索：同时搜索群聊/期次标题、历史消息正文与成果交付物 */
  app.get<{ Querystring: { q?: string } }>('/api/search', async (req) => {
    const { teamId } = tenant(req);
    const q = (req.query.q ?? '').trim();
    if (!q) return { topics: [], messages: [], artifacts: [] };
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

    const [topicRows, msgRows, artRows] = await Promise.all([
      db
        .select({
          id: schema.conversations.id,
          title: schema.conversations.title,
          kind: schema.conversations.kind,
          botId: schema.conversations.botId,
          botName: schema.bots.name,
          parentId: schema.conversations.parentConversationId,
          updatedAt: schema.conversations.updatedAt,
        })
        .from(schema.conversations)
        .innerJoin(schema.bots, eq(schema.bots.id, schema.conversations.botId))
        .where(and(eq(schema.bots.teamId, teamId), sql`${schema.conversations.title} ilike ${like}`))
        .orderBy(desc(schema.conversations.updatedAt))
        .limit(10),
      db
        .select({
          conversationId: schema.conversations.id,
          title: schema.conversations.title,
          kind: schema.conversations.kind,
          parentId: schema.conversations.parentConversationId,
          botId: schema.conversations.botId,
          botName: schema.bots.name,
          role: schema.messages.role,
          content: schema.messages.content,
          createdAt: schema.messages.createdAt,
        })
        .from(schema.messages)
        .innerJoin(schema.conversations, eq(schema.conversations.id, schema.messages.conversationId))
        .innerJoin(schema.bots, eq(schema.bots.id, schema.conversations.botId))
        .where(
          and(
            eq(schema.bots.teamId, teamId),
            inArray(schema.messages.role, ['user', 'assistant']),
            sql`(${schema.messages.content}->'content')::text ilike ${like}`,
          ),
        )
        .orderBy(desc(schema.messages.createdAt))
        .limit(80),
      db
        .select({
          id: schema.artifacts.id,
          kind: schema.artifacts.kind,
          title: schema.artifacts.title,
          path: schema.artifacts.path,
          botId: schema.artifacts.botId,
          conversationId: schema.artifacts.conversationId,
          updatedAt: schema.artifacts.updatedAt,
          botName: schema.bots.name,
          convKind: schema.conversations.kind,
          convParentId: schema.conversations.parentConversationId,
          convTitle: schema.conversations.title,
        })
        .from(schema.artifacts)
        .leftJoin(schema.bots, eq(schema.bots.id, schema.artifacts.botId))
        .leftJoin(schema.conversations, eq(schema.conversations.id, schema.artifacts.conversationId))
        .where(
          and(
            eq(schema.artifacts.teamId, teamId),
            sql`(${schema.artifacts.title} ilike ${like} or coalesce(${schema.artifacts.path}, '') ilike ${like})`,
          ),
        )
        .orderBy(desc(schema.artifacts.updatedAt))
        .limit(10),
    ]);

    const parentIds = [
      ...new Set(
        [
          ...topicRows.map((t) => t.parentId),
          ...msgRows.map((m) => m.parentId),
          ...artRows.map((a) => a.convParentId),
        ].filter(Boolean),
      ),
    ] as string[];
    const parents = parentIds.length
      ? await db.select({ id: schema.conversations.id, title: schema.conversations.title }).from(schema.conversations).where(inArray(schema.conversations.id, parentIds))
      : [];
    const parentTitle = new Map(parents.map((p) => [p.id, p.title]));

    const textOf = (c: any): string =>
      typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p) => p?.type === 'text').map((p) => p.text).join('\n') : '';
    const seenConv = new Set<string>();
    const messages: {
      conversationId: string;
      title: string;
      kind: string;
      rootGroupId: string | null;
      groupTitle: string | null;
      botId: string;
      botName: string;
      snippet: string;
      createdAt: Date;
    }[] = [];
    for (const r of msgRows) {
      const text = textOf((r.content as any)?.content)
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/^\s*(?:#{1,6}\s|>\s?|[-*]\s|\d+\.\s|-{3,}\s*$|\|)/gm, '')
        .replace(/\*\*|__|`+|\|/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      const i = text.toLowerCase().indexOf(q.toLowerCase());
      if (i < 0 || seenConv.has(r.conversationId)) continue;
      seenConv.add(r.conversationId);
      const isGroup = r.kind === 'group';
      messages.push({
        conversationId: r.conversationId,
        title: r.title,
        kind: r.kind,
        rootGroupId: isGroup ? (r.parentId ?? r.conversationId) : null,
        groupTitle: isGroup ? (r.parentId ? (parentTitle.get(r.parentId) ?? r.title) : r.title) : null,
        botId: r.botId,
        botName: r.botName,
        snippet: `${i > 36 ? '…' : ''}${text.slice(Math.max(0, i - 36), i + q.length + 56)}${i + q.length + 56 < text.length ? '…' : ''}`,
        createdAt: r.createdAt,
      });
      if (messages.length >= 10) break;
    }

    return {
      topics: topicRows.map((t) => {
        const isGroup = t.kind === 'group';
        return {
          id: t.id,
          title: t.title,
          kind: t.kind,
          botId: t.botId,
          botName: t.botName,
          rootGroupId: isGroup ? (t.parentId ?? t.id) : null,
          groupTitle: isGroup ? (t.parentId ? (parentTitle.get(t.parentId) ?? t.title) : t.title) : null,
          updatedAt: t.updatedAt,
        };
      }),
      messages,
      artifacts: artRows.map((a) => {
        const isGroup = a.convKind === 'group';
        return {
          id: a.id,
          kind: a.kind,
          title: a.title,
          path: a.path,
          botId: a.botId,
          botName: a.botName,
          conversationId: a.conversationId,
          conversationKind: a.convKind,
          rootGroupId: isGroup ? (a.convParentId ?? a.conversationId) : null,
          groupTitle: isGroup ? (a.convParentId ? (parentTitle.get(a.convParentId) ?? a.convTitle) : a.convTitle) : null,
          updatedAt: a.updatedAt,
        };
      }),
    };
  });

  app.post<{ Params: { id: string } }>('/api/runs/:id/cancel', async (req) => {
    const run = await runOf(req, req.params.id);
    // 连带停止这个对话派出去、还在做的委派任务
    const { cancelRun } = await import('../lib/run-control.js');
    const stoppedDelegations = await cancelRun(run, { cascade: true });
    return { ok: true, stoppedDelegations };
  });

  /** 群聊按失败/已停止的 runId 重试：保留目标 Bot 并继承原接力链（后续队列 / 交回协调者） */
  app.post<{ Params: { id: string } }>('/api/runs/:id/retry', async (req) => {
    const run = await runOf(req, req.params.id);
    const conv = await conversationOf(req, run.conversationId);
    const { prompt } = z.object({ prompt: z.string().max(20_000).optional() }).parse(req.body ?? {});
    const { retryGroupRun } = await import('../lib/groups.js');
    return retryGroupRun(conv, run, { prompt, authorUserId: tenant(req).userId }, startRun);
  });

  /** 对话没在跑、但派出去的任务还在做：一起停掉 */
  app.post<{ Params: { id: string } }>('/api/conversations/:id/stop-delegations', async (req) => {
    await conversationOf(req, req.params.id);
    const { cancelDelegations } = await import('../lib/run-control.js');
    return { ok: true, stoppedDelegations: await cancelDelegations(req.params.id) };
  });

  app.post<{ Params: { id: string } }>('/api/approvals/:id', async (req) => {
    // selected：改动单批准时勾上的条目编号（不传就是全部）
    // note：拒绝时写的「改成…」，原样转给 Bot
    const { decision, selected, note } = z.object({ decision: z.enum(['approve', 'deny', 'always', 'routine']), selected: z.array(z.string().max(20)).max(200).optional(), note: z.string().max(500).optional() }).parse(req.body);
    const a = await approvalOf(req, req.params.id);
    const status = await decideApproval(a, decision, actorOf(req), tenant(req).teamId, { selected, note });
    return { ok: true, status };
  });

  /** 撤销一次删除：把删除前备份进回收站的文件搬回原处（原处已有同名的就放在旁边，不覆盖） */
  app.post<{ Params: { id: string } }>('/api/undo/:id', async (req, reply) => {
    const raw = await redis.get(undoKey(req.params.id));
    const u = raw ? (JSON.parse(raw) as { teamId: string; botId: string; userId: string; conversationId: string; items: { path: string }[] }) : null;
    if (!u || u.teamId !== tenant(req).teamId) return reply.code(404).send({ error: '这次删除已经撤销过，或者备份已经过期（保留 7 天）' });
    const r = await sandboxCall<{ restored: { path: string; renamed: boolean; original: string }[] }>(u.userId, '/fs/untrash', { as: u.botId, id: req.params.id }, 120_000);
    await redis.del(undoKey(req.params.id));
    const { audit } = await import('../lib/audit.js');
    await audit({
      teamId: u.teamId,
      actor: actorOf(req),
      action: 'undo.restore',
      target: { type: 'conversation', id: u.conversationId },
      summary: `撤销删除：恢复了 ${r.restored.length} 项`,
      detail: { undoId: req.params.id, restored: r.restored },
    });
    return { ok: true, restored: r.restored };
  });

  /** 对话中途切换引擎/模型（启用便携式上下文交接，不影响 Bot 默认设置） */
  app.patch<{ Params: { id: string } }>('/api/conversations/:id/engine', async (req, reply) => {
    const conv = await conversationOf(req, req.params.id);
    if (conv.kind !== 'direct') return reply.code(400).send({ error: '仅单聊支持中途切换引擎或模型' });
    const body = z
      .object({
        reset: z.boolean().optional(),
        engine: z.enum(ALL_ENGINES).optional(),
        providerId: z.string().nullish(),
        modelId: z.string().nullish(),
        agentModel: z.string().max(160).nullish(),
      })
      .parse(req.body);

    const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, conv.botId));
    if (!bot) return reply.code(404).send({ error: 'Bot 不存在' });

    if (body.reset) {
      await db.update(schema.conversations).set({ engineOverride: null }).where(eq(schema.conversations.id, conv.id));
      await publish(conv.id, { type: 'conversation-updated', conversationId: conv.id });
      return { engineOverride: null };
    }

    if (!body.engine) return reply.code(400).send({ error: '请指定要切换的引擎' });
    if (body.engine === 'model' && (!body.providerId || !body.modelId)) {
      return reply.code(400).send({ error: '切换到模型 API 时请选择服务商和模型' });
    }

    const prevEngine = conv.engineOverride?.engine ?? bot.engine;
    const prevModel =
      prevEngine === 'model'
        ? (conv.engineOverride?.modelId ?? bot.modelId ?? '模型 API')
        : (conv.engineOverride?.agentModel ?? bot.agentConfig?.model ?? engineLabel(prevEngine));
    const fromLabel = prevEngine === 'model' ? prevModel : `${engineLabel(prevEngine)}${prevModel && prevModel !== engineLabel(prevEngine) ? ` (${prevModel})` : ''}`;

    const [lastMsg] = await db
      .select({ seq: schema.messages.seq })
      .from(schema.messages)
      .where(eq(schema.messages.conversationId, conv.id))
      .orderBy(desc(schema.messages.seq))
      .limit(1);

    const nextOverride: schema.ConversationOverride = {
      engine: body.engine,
      providerId: body.engine === 'model' ? (body.providerId ?? null) : null,
      modelId: body.engine === 'model' ? (body.modelId ?? null) : null,
      agentModel: body.engine !== 'model' ? (body.agentModel?.trim() || null) : null,
      switchedAt: new Date().toISOString(),
      handoffFromSeq: lastMsg?.seq ?? 0,
      handoffFromLabel: fromLabel,
    };

    await db.update(schema.conversations).set({ engineOverride: nextOverride }).where(eq(schema.conversations.id, conv.id));
    await publish(conv.id, { type: 'conversation-updated', conversationId: conv.id });
    return { engineOverride: nextOverride };
  });

  /** 本机 Bot：和这次运行前的快照比，工作目录里哪些文件被删了、被改了 */
  app.get<{ Params: { id: string } }>('/api/runs/:id/workdir-changes', async (req, reply) => {
    const run = await runOf(req, req.params.id);
    const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, run.botId));
    if (!bot) return reply.code(404).send({ error: '只有本机 Bot 有工作目录快照' });
    return workdirChanges(bot, run.id);
  });

  // ---------- 改动单（见 lib/change-sets.ts） ----------
  app.get<{ Params: { id: string } }>('/api/change-sets/:id', async (req, reply) => {
    const { getChangeSet } = await import('../lib/change-sets.js');
    const cs = await getChangeSet(req.params.id, tenant(req).teamId);
    if (!cs) return reply.code(404).send({ error: '改动单不存在' });
    const rollbacks = await db.select({ id: schema.changeSets.id, status: schema.changeSets.status }).from(schema.changeSets).where(eq(schema.changeSets.rollbackOf, cs.id));
    return { ...cs, rollbacks };
  });

  /**
   * 按改前的值生成回滚单并开始执行：用户在确认框里看过要改回的条目，点确认就算审过这一次。
   * 门槛和审批一样（发起任务的人或团队管理员）；同一张单子只能有一张还没做完的回滚单
   */
  app.post<{ Params: { id: string } }>('/api/change-sets/:id/rollback', async (req, reply) => {
    const { teamId } = tenant(req);
    const cs = await import('../lib/change-sets.js');
    const original = await cs.getChangeSet(req.params.id, teamId);
    if (!original) return reply.code(404).send({ error: '改动单不存在' });
    const { assertRequesterOrAdmin } = await import('../lib/approvals.js');
    await assertRequesterOrAdmin({ runId: original.runId, conversationId: original.conversationId }, actorOf(req), teamId);
    const items = cs.rollbackItems(original);
    if (!items.length) return reply.code(400).send({ error: '这张改动单还没有做成功的条目，没有可以回滚的' });
    const open = await db.select({ id: schema.changeSets.id }).from(schema.changeSets).where(and(eq(schema.changeSets.rollbackOf, original.id), inArray(schema.changeSets.status, ['pending', 'approved'])));
    if (open.length) return reply.code(409).send({ error: '这张改动单的回滚单还在执行' });
    const actor = actorOf(req);
    const rb = await cs.createChangeSet({ teamId, botId: original.botId, conversationId: original.conversationId, runId: original.runId, title: `回滚：${original.title}`, scope: original.scope, items, status: 'approved', rollbackOf: original.id, decidedBy: actor.id ?? undefined });
    const { addGrants } = await import('../lib/task-grants.js');
    await addGrants(original.conversationId, [{ kind: rb.scope.kind, where: rb.scope.where, detail: rb.title, changeSetId: rb.id }]);
    const r = await startRun({ botId: original.botId, conversationId: original.conversationId, text: cs.rollbackInstruction(rb, original), trigger: 'user', authorUserId: actor.id ?? null, title: `↩️ ${rb.title}`.slice(0, 40) });
    await db.update(schema.changeSets).set({ runId: r.runId }).where(eq(schema.changeSets.id, rb.id));
    await auditReq(req, { action: 'changeset.rollback', target: { type: 'conversation', id: original.conversationId }, summary: `按改前的值回滚改动单「${original.title}」的 ${items.length} 条`, detail: { changeSetId: original.id, rollbackId: rb.id, runId: r.runId } });
    await publish(original.conversationId, { type: 'change-set-updated', changeSetId: original.id });
    return { rollbackId: rb.id, runId: r.runId, items: items.length };
  });

  /** 把被删、被改的文件恢复成这次运行之前的样子（新建的文件不动） */
  app.post<{ Params: { id: string } }>('/api/runs/:id/workdir-restore', async (req, reply) => {
    const { paths } = z.object({ paths: z.array(z.string().max(1000)).max(2000).optional() }).parse(req.body ?? {});
    const run = await runOf(req, req.params.id);
    const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, run.botId));
    if (!bot) return reply.code(404).send({ error: '只有本机 Bot 有工作目录快照' });
    const r = await restoreFromSnapshot(bot, run.id, paths);
    await auditReq(req, { action: 'workdir.restore', target: { type: 'bot', id: bot.id }, summary: `把「${bot.name}」工作目录里的 ${r.restored.length} 个文件恢复到运行前`, detail: { runId: run.id, restored: r.restored.slice(0, 200), skipped: r.skipped.slice(0, 200) } });
    return r;
  });

  app.post<{ Params: { id: string } }>('/api/user-forms/:id/submit', async (req, reply) => {
    const { values } = z.object({
      values: z.record(z.string().max(48), z.union([z.string().max(2000), z.boolean(), z.array(z.string().max(300)).max(21)])),
    }).parse(req.body);
    const row = await approvalOf(req, req.params.id);
    await conversationOf(req, row.conversationId);
    const result = await submitUserForm(row, values);
    if (result.missing) return reply.code(404).send({ error: '表单不存在' });
    if (result.closed) return reply.code(409).send({ error: '这个表单已超时或关闭，你可以直接把已填内容作为消息发给 Bot 继续', status: result.status });
    if (result.errors) return reply.code(422).send({ error: '请检查标记的字段', fields: result.errors });
    return result.form;
  });

  app.post<{ Params: { id: string } }>('/api/user-forms/:id/dismiss', async (req, reply) => {
    const { reason } = z.object({ reason: z.string().max(300).optional() }).parse(req.body ?? {});
    const row = await approvalOf(req, req.params.id);
    await conversationOf(req, row.conversationId);
    const result = await dismissUserForm(row, reason);
    if (result.missing) return reply.code(404).send({ error: '表单不存在' });
    if (result.closed) return reply.code(409).send({ error: '这个表单已关闭，请刷新对话', status: result.status });
    return result.form;
  });

  app.post<{ Params: { id: string } }>('/api/secret-requests/:id/submit', async (req, reply) => {
    const payload = z
      .object({
        username: z.string().max(500).optional(),
        password: z.string().max(5000).optional(),
        value: z.string().max(20000).optional(),
      })
      .parse(req.body);
    const row = await approvalOf(req, req.params.id);
    await conversationOf(req, row.conversationId);
    const result = await submitSecretRequest(row, tenant(req).teamId, payload, actorOf(req));
    if ('missing' in result) return reply.code(404).send({ error: '凭据请求不存在' });
    if ('closed' in result) return reply.code(409).send({ error: '这个凭据请求已关闭，请刷新对话' });
    if ('error' in result) return reply.code(422).send({ error: result.error });
    return result.request;
  });

  app.post<{ Params: { id: string } }>('/api/secret-requests/:id/deny', async (req, reply) => {
    const row = await approvalOf(req, req.params.id);
    await conversationOf(req, row.conversationId);
    const result = await denySecretRequest(row);
    if ('missing' in result) return reply.code(404).send({ error: '凭据请求不存在' });
    if ('closed' in result) return reply.code(409).send({ error: '这个凭据请求已关闭，请刷新对话' });
    return result.request;
  });

  /** SSE：先恢复当前运行，再从同一游标继续读取实时进度。 */
  app.get<{ Params: { id: string } }>('/api/conversations/:id/events', async (req, reply) => {
    await conversationOf(req, req.params.id);
    const res = startSse(req, reply);
    const reader = createRedis();
    const abort = new AbortController();
    res.on('close', () => {
      abort.abort();
      reader.disconnect();
    });
    const write = async (data: string) => {
      if (!abort.signal.aborted && !res.write(data)) await once(res, 'drain', { signal: abort.signal });
    };
    const key = conversationStream(req.params.id);
    try {
      // 在读数据库前固定游标，此后发生的事件都会有机会被读取。
      const [latest] = await redis.xrevrange(key, '+', '-', 'COUNT', 1);
      const [activeRunRows, pending, followups] = await Promise.all([
        db.select({ id: schema.runs.id, botId: schema.runs.botId, status: schema.runs.status, createdAt: schema.runs.createdAt })
          .from(schema.runs).where(and(eq(schema.runs.conversationId, req.params.id), inArray(schema.runs.status, [...ACTIVE])))
          .orderBy(asc(schema.runs.createdAt)),
        db.select().from(schema.approvals).where(and(eq(schema.approvals.conversationId, req.params.id), eq(schema.approvals.status, 'pending'), ne(schema.approvals.toolName, USER_FORM_TOOL), ne(schema.approvals.toolName, SECRET_REQUEST_TOOL))),
        listFollowups(req.params.id),
      ]);
      const activeRunIds = new Set(activeRunRows.map((r) => r.id));
      const pendingApprovals = pending.filter((approval) => activeRunIds.has(approval.runId));
      let cursor = latest?.[0] ?? '0-0';
      const entries = activeRunRows.length && latest ? await redis.xrange(key, '-', cursor) : [];
      const events = entries.map(([, fields]) => streamEvent(fields)).filter((e) =>
        'runId' in e && activeRunIds.has(e.runId) && ['text-delta', 'reasoning-delta', 'tool-call', 'tool-result'].includes(e.type),
      );
      const activeRuns = await Promise.all(
        activeRunRows.map(async (r) => ({
          ...r,
          reason: r.status === 'queued' ? (await redis.get(`run:waitreason:${r.id}`)) ?? undefined : undefined,
        })),
      );
      const activeRun = activeRuns[0] ?? null;
      await write(`data: ${JSON.stringify({ type: 'run-snapshot', activeRun, activeRuns, pendingApprovals, events, followups: followups.map(view) })}\n\n`);
      while (!abort.signal.aborted) {
        const batches = await reader.xread('COUNT', 128, 'BLOCK', 15_000, 'STREAMS', key, cursor);
        if (!batches) await write(': ping\n\n');
        for (const [, batch] of batches ?? []) {
          for (const [id, fields] of batch) {
            await write(`data: ${fields[1]}\n\n`);
            cursor = id;
          }
        }
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        req.log.warn({ err: error }, 'conversation event stream interrupted');
        res.end();
      }
    }
  });

  // ---------- 云电脑文件 ----------
  app.get<{ Querystring: { path?: string } }>('/api/workspace/files', async (req) => {
    const { teamId } = tenant(req);
    const dir = req.query.path || '/workspace';
    // 没有云电脑时列各个模型 Bot 的本机工作目录（lib/workspace.ts）
    const { teamLocalListing } = await import('../lib/workspace.js');
    const res: { path: string; realBase?: string; local?: true; items: { name: string; type: 'dir' | 'file'; size: number; modified?: string; label?: string }[] } =
      (await teamLocalListing(teamId, dir)) ?? (await sandboxCall(teamId, '/fs/list', { path: dir }));
    const base = (res.realBase ?? res.path).replace(/\/$/, '');
    const filePaths = res.items.filter((it) => it.type === 'file').map((it) => `${base}/${it.name}`);
    const dirPaths = res.items.filter((it) => it.type === 'dir').map((it) => `${base}/${it.name}`);

    const [artRows, groupRows] = await Promise.all([
      filePaths.length
        ? db
            .select({
              id: schema.artifacts.id,
              path: schema.artifacts.path,
              botId: schema.artifacts.botId,
              conversationId: schema.artifacts.conversationId,
              updatedAt: schema.artifacts.updatedAt,
            })
            .from(schema.artifacts)
            .where(and(eq(schema.artifacts.teamId, teamId), eq(schema.artifacts.kind, 'file'), inArray(schema.artifacts.path, filePaths)))
            .orderBy(desc(schema.artifacts.updatedAt))
            .catch(() => [])
        : Promise.resolve([]),
      dirPaths.length
        ? db
            .select({ id: schema.conversations.id, title: schema.conversations.title, board: schema.conversations.board })
            .from(schema.conversations)
            .innerJoin(schema.bots, eq(schema.bots.id, schema.conversations.botId))
            .where(and(eq(schema.bots.teamId, teamId), eq(schema.conversations.kind, 'group'), isNull(schema.conversations.parentConversationId)))
            .catch(() => [])
        : Promise.resolve([]),
    ]);

    const latestByPath = new Map<string, (typeof artRows)[number]>();
    for (const a of artRows) {
      if (a.path && !latestByPath.has(a.path)) latestByPath.set(a.path, a);
    }
    const matchedArts = [...latestByPath.values()];
    const botIds = [...new Set(matchedArts.map((a) => a.botId).filter(Boolean))] as string[];
    const convIds = [...new Set(matchedArts.map((a) => a.conversationId).filter(Boolean))] as string[];
    const [bots, convs] = await Promise.all([
      botIds.length ? db.select({ id: schema.bots.id, name: schema.bots.name, avatar: schema.bots.avatar }).from(schema.bots).where(inArray(schema.bots.id, botIds)).catch(() => []) : Promise.resolve([]),
      convIds.length
        ? db
            .select({
              id: schema.conversations.id,
              title: schema.conversations.title,
              kind: schema.conversations.kind,
              parentConversationId: schema.conversations.parentConversationId,
            })
            .from(schema.conversations)
            .where(inArray(schema.conversations.id, convIds))
            .catch(() => [])
        : Promise.resolve([]),
    ]);
    const parentIds = [...new Set(convs.map((c) => c.parentConversationId).filter(Boolean))] as string[];
    const parents = parentIds.length
      ? await db.select({ id: schema.conversations.id, title: schema.conversations.title }).from(schema.conversations).where(inArray(schema.conversations.id, parentIds)).catch(() => [])
      : [];
    const parentTitle = new Map(parents.map((p) => [p.id, p.title]));
    const byBot = new Map(bots.map((b) => [b.id, b]));
    const byConv = new Map(convs.map((c) => [c.id, c]));

    const groupByDir = new Map<string, { id: string; title: string }>();
    for (const g of groupRows) {
      const wd = (g.board as schema.GroupBoard | null)?.project?.workdir?.replace(/\/$/, '');
      if (wd) groupByDir.set(wd, { id: g.id, title: g.title });
    }

    return {
      path: res.path,
      ...(res.local ? { local: true } : {}),
      items: res.items.map((it) => {
        const full = `${base}/${it.name}`;
        if (it.type === 'dir') {
          const gp = groupByDir.get(full);
          return gp ? { ...it, groupProject: gp } : it;
        }
        const a = latestByPath.get(full);
        if (!a) return it;
        const b = a.botId ? byBot.get(a.botId) : null;
        const c = a.conversationId ? byConv.get(a.conversationId) : null;
        const isGroup = c?.kind === 'group';
        const rootGroupId = isGroup ? (c.parentConversationId ?? c.id) : null;
        const groupTitle = isGroup ? (c.parentConversationId ? (parentTitle.get(c.parentConversationId) ?? c.title) : c.title) : null;
        return {
          ...it,
          source: {
            artifactId: a.id,
            botId: a.botId,
            botName: b?.name ?? null,
            botAvatar: b?.avatar ?? null,
            conversationId: a.conversationId,
            conversationKind: c?.kind ?? null,
            rootGroupId,
            groupTitle,
            conversationTitle: c?.title ?? null,
            updatedAt: a.updatedAt,
          },
        };
      }),
    };
  });
  app.get<{ Querystring: { path: string } }>('/api/workspace/file', async (req) => {
    const { teamLocalRead } = await import('../lib/workspace.js');
    return (await teamLocalRead(tenant(req).teamId, req.query.path)) ?? sandboxCall(tenant(req).teamId, '/fs/read', { path: req.query.path, limit: 5000 });
  });
}
