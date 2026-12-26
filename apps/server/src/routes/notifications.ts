import { getPrefs, updatePrefs } from '../lib/sidebar-prefs.js';
import { getDigestConfig, getLiveDigest } from '../lib/digest.js';
import { listConnectors } from '../lib/connectors.js';
import { listFactories, listRuns as listFactoryRuns } from '../lib/factories.js';
import { and, desc, eq, gte, inArray, isNotNull, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { startSse } from '../lib/sse.js';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { publishTeam, teamChannel } from '../lib/notify.js';
import { tenant } from '../lib/tenant.js';
import { createRedis, redis } from '../lib/redis.js';
import { USER_FORM_TOOL } from '../lib/user-form-fields.js';
import { SECRET_REQUEST_TOOL } from '../lib/secret-requests.js';
import { viewUserForm } from '../lib/user-forms.js';

export async function notificationRoutes(app: FastifyInstance) {
  /** 待我处理（异步审阅收件箱）：聚合全团队待审批、待审阅、待确认记忆、异常定时任务和近期交付物 */
  app.get('/api/inbox', async (req) => {
    const { teamId } = tenant(req);
    const weekAgo = new Date(Date.now() - 7 * 86_400_000);
    // 巡视发现 + 主动跟进：等你决定「去做」还是「不用了」（定时任务、技能这类学习建议只在通知里，不算待处理）
    const findings = (
      await db
        .select({ s: schema.suggestions, botName: schema.bots.name, botAvatar: schema.bots.avatar })
        .from(schema.suggestions)
        .innerJoin(schema.bots, eq(schema.bots.id, schema.suggestions.botId))
        .where(and(eq(schema.suggestions.teamId, teamId), inArray(schema.suggestions.kind, ['patrol', 'proactive']), eq(schema.suggestions.status, 'pending')))
        .orderBy(desc(schema.suggestions.createdAt))
        .limit(50)
    ).map((r) => ({ ...r.s, botName: r.botName, botAvatar: r.botAvatar }));
    const [pendingApprovals, pendingReviews, pendingMemories, recentRoutineRuns, recentArtifacts, factories, factoryRuns, activeRunRows, recentRunRows, todayRow, connectors] = await Promise.all([
      db
        .select({
          a: schema.approvals,
          botId: schema.bots.id,
          botName: schema.bots.name,
          botAvatar: schema.bots.avatar,
          conversationTitle: schema.conversations.title,
          conversationKind: schema.conversations.kind,
          conversationParentId: schema.conversations.parentConversationId,
        })
        .from(schema.approvals)
        .innerJoin(schema.runs, eq(schema.runs.id, schema.approvals.runId))
        .innerJoin(schema.conversations, eq(schema.conversations.id, schema.approvals.conversationId))
        .innerJoin(schema.bots, eq(schema.bots.id, schema.approvals.botId))
        .where(
          and(
            eq(schema.bots.teamId, teamId),
            eq(schema.approvals.status, 'pending'),
            inArray(schema.runs.status, ['running', 'waiting_approval']),
          ),
        )
        .orderBy(desc(schema.approvals.createdAt))
        .limit(50),
      db
        .select({
          r: schema.reviews,
          botName: schema.bots.name,
          botAvatar: schema.bots.avatar,
          conversationTitle: schema.conversations.title,
          conversationKind: schema.conversations.kind,
          conversationParentId: schema.conversations.parentConversationId,
        })
        .from(schema.reviews)
        .innerJoin(schema.bots, eq(schema.bots.id, schema.reviews.botId))
        .innerJoin(schema.conversations, eq(schema.conversations.id, schema.reviews.conversationId))
        .where(and(eq(schema.reviews.teamId, teamId), eq(schema.reviews.status, 'pending')))
        .orderBy(desc(schema.reviews.createdAt))
        .limit(50),
      db
        .select({
          m: schema.memories,
          botName: schema.bots.name,
          botAvatar: schema.bots.avatar,
        })
        .from(schema.memories)
        .innerJoin(schema.bots, eq(schema.bots.id, schema.memories.botId))
        .where(and(eq(schema.bots.teamId, teamId), eq(schema.memories.trust, 'pending')))
        .orderBy(desc(schema.memories.createdAt))
        .limit(30),
      db
        .select({
          run: schema.runs,
          routineName: schema.routines.name,
          routineEnabled: schema.routines.enabled,
          botName: schema.bots.name,
          botAvatar: schema.bots.avatar,
        })
        .from(schema.runs)
        .innerJoin(schema.routines, eq(schema.routines.id, schema.runs.routineId))
        .innerJoin(schema.bots, eq(schema.bots.id, schema.runs.botId))
        .where(and(eq(schema.bots.teamId, teamId), isNotNull(schema.runs.routineId), gte(schema.runs.createdAt, weekAgo)))
        .orderBy(desc(schema.runs.createdAt))
        .limit(100),
      db
        .select({
          art: schema.artifacts,
          botName: schema.bots.name,
          botAvatar: schema.bots.avatar,
          conversationTitle: schema.conversations.title,
          conversationKind: schema.conversations.kind,
          conversationParentId: schema.conversations.parentConversationId,
        })
        .from(schema.artifacts)
        .innerJoin(schema.bots, eq(schema.bots.id, schema.artifacts.botId))
        .innerJoin(schema.conversations, eq(schema.conversations.id, schema.artifacts.conversationId))
        .where(
          and(
            eq(schema.artifacts.teamId, teamId),
            eq(schema.artifacts.tier, 'deliverable'),
            isNotNull(schema.artifacts.conversationId),
            // 兼容历史数据：过程调试截图留在资料库，不占「近期交付」的全局名额
            sql`not (coalesce(${schema.artifacts.path}, '') like '/workspace/screenshots/%' or (${schema.artifacts.kind} = 'file' and ${schema.artifacts.title} ~* '^(shot|frame)[-_]?[0-9]+\\.(png|jpe?g|webp)$'))`,
          ),
        )
        .orderBy(desc(schema.artifacts.updatedAt))
        .limit(120),
      listFactories(teamId).catch(() => []),
      listFactoryRuns(teamId, undefined, 30).catch(() => []),
      db
        .select({
          id: schema.runs.id,
          status: schema.runs.status,
          trigger: schema.runs.trigger,
          createdAt: schema.runs.createdAt,
          botId: schema.bots.id,
          botName: schema.bots.name,
          botAvatar: schema.bots.avatar,
          conversationId: schema.conversations.id,
          conversationTitle: schema.conversations.title,
          conversationKind: schema.conversations.kind,
          conversationParentId: schema.conversations.parentConversationId,
        })
        .from(schema.runs)
        .innerJoin(schema.bots, eq(schema.bots.id, schema.runs.botId))
        .innerJoin(schema.conversations, eq(schema.conversations.id, schema.runs.conversationId))
        .where(
          and(
            eq(schema.bots.teamId, teamId),
            inArray(schema.runs.status, ['queued', 'running', 'waiting_approval']),
            sql`${schema.runs.trigger} not in ('reflect', 'cloud')`,
          ),
        )
        .orderBy(desc(schema.runs.createdAt))
        .limit(12),
      db
        .select({
          id: schema.runs.id,
          status: schema.runs.status,
          trigger: schema.runs.trigger,
          error: schema.runs.error,
          createdAt: schema.runs.createdAt,
          finishedAt: schema.runs.finishedAt,
          botId: schema.bots.id,
          botName: schema.bots.name,
          botAvatar: schema.bots.avatar,
          conversationId: schema.conversations.id,
          conversationTitle: schema.conversations.title,
          conversationKind: schema.conversations.kind,
          conversationParentId: schema.conversations.parentConversationId,
        })
        .from(schema.runs)
        .innerJoin(schema.bots, eq(schema.bots.id, schema.runs.botId))
        .innerJoin(schema.conversations, eq(schema.conversations.id, schema.runs.conversationId))
        .where(
          and(
            eq(schema.bots.teamId, teamId),
            inArray(schema.runs.status, ['succeeded', 'failed', 'cancelled']),
            gte(schema.runs.finishedAt, new Date(Date.now() - 30 * 60_000)),
            sql`${schema.runs.trigger} not in ('reflect', 'cloud')`,
          ),
        )
        .orderBy(desc(schema.runs.finishedAt))
        .limit(6),
      db
        .execute(sql`
          select
            count(*) filter (where r.trigger not in ('reflect', 'cloud'))::int as runs,
            count(*) filter (where r.status = 'succeeded' and r.trigger not in ('reflect', 'cloud'))::int as succeeded,
            count(*) filter (where r.status = 'failed' and r.trigger not in ('reflect', 'cloud'))::int as failed,
            coalesce(sum(r.input_tokens + r.output_tokens), 0)::bigint as total_tokens,
            sum(r.cost_usd) as cost_usd
          from runs r join bots b on b.id = r.bot_id
          where b.team_id = ${teamId}
            and r.created_at >= (date_trunc('day', now() at time zone 'Asia/Shanghai') at time zone 'Asia/Shanghai')
        `)
        .then((res) => (res.rows as any[])[0] ?? null)
        .catch(() => null),
      listConnectors(teamId).catch(() => []),
    ]);

    // 已手动忽略的失败运行（避免不想重跑/续跑的红点永远消不掉）
    const dismissed = new Set(await redis.smembers(`inbox:dismissed:${teamId}`).catch(() => [] as string[]));

    // 只保留「启用中且最近一次运行仍失败、且未被忽略」的定时任务，一旦重跑成功或正在运行就自动消失
    const latestByRoutine = new Map<string, (typeof recentRoutineRuns)[number]>();
    for (const row of recentRoutineRuns) {
      const rid = row.run.routineId;
      if (rid && !latestByRoutine.has(rid)) latestByRoutine.set(rid, row);
    }
    const failedRoutines = [...latestByRoutine.values()]
      .filter((x) => x.routineEnabled && x.run.status === 'failed' && !dismissed.has(`routine:${x.run.id}`))
      .slice(0, 20)
      .map((x) => ({
        routineId: x.run.routineId!,
        routineName: x.routineName,
        botId: x.run.botId,
        botName: x.botName,
        botAvatar: x.botAvatar,
        conversationId: x.run.conversationId,
        runId: x.run.id,
        error: x.run.error ?? '执行失败',
        failedAt: x.run.finishedAt ?? x.run.createdAt,
      }));

    // 只保留最近一次运行仍失败、且未被忽略的流水线，支持从失败步断点续跑
    const latestByFactory = new Map<string, (typeof factoryRuns)[number]>();
    for (const r of factoryRuns) {
      if (!latestByFactory.has(r.factoryId)) latestByFactory.set(r.factoryId, r);
    }
    const enabledFactoryIds = new Set(factories.filter((f) => f.enabled).map((f) => f.id));
    const failedFactories = [...latestByFactory.values()]
      .filter((r) => enabledFactoryIds.has(r.factoryId) && r.status === 'failed' && !dismissed.has(`factory:${r.id}`))
      .slice(0, 10)
      .map((r) => {
        const idx = r.steps.findIndex((s) => s.status === 'failed');
        const stepIdx = idx >= 0 ? idx : r.current;
        const step = r.steps[stepIdx];
        return {
          runId: r.id,
          factoryId: r.factoryId,
          factoryName: r.factoryName,
          currentStep: stepIdx + 1,
          totalSteps: r.steps.length,
          botId: step?.botId ?? null,
          botName: step?.botName ?? '',
          conversationId: step?.conversationId ?? null,
          error: r.error ?? `停在第 ${stepIdx + 1} 步`,
          failedAt: r.finishedAt ?? r.startedAt,
        };
      });

    const syncedSources = new Set(
      recentArtifacts
        .filter((x) => x.art.sourcePath && x.art.path?.startsWith('/workspace/'))
        .map((x) => `${x.art.conversationId}:${x.art.botId}:${x.art.sourcePath}`),
    );
    // 按会话/群聊分桶取最近 6 组、每组最多 8 个交付物，防止单个高产对话把其他 Bot 的近期交付全挤掉
    const perGroupCount = new Map<string, number>();
    const deliveries: {
      id: string; kind: string; title: string; description: string | null; path: string | null; url: string | null; mediaType: string | null;
      size: number | null; updatedAt: Date; botId: string; botName: string; botAvatar: string;
      conversationId: string; conversationTitle: string; conversationKind: string; rootGroupId: string | null;
    }[] = [];
    for (const x of recentArtifacts) {
      if (x.art.path && syncedSources.has(`${x.art.conversationId}:${x.art.botId}:${x.art.path}`)) continue;
      const gKey = x.conversationKind === 'group' ? `group:${x.art.conversationId}` : `${x.art.conversationId}:${x.art.botId}`;
      const seen = perGroupCount.get(gKey) ?? 0;
      if (seen === 0 && perGroupCount.size >= 6) continue;
      if (seen >= 8) continue;
      perGroupCount.set(gKey, seen + 1);
      deliveries.push({
        id: x.art.id,
        kind: x.art.kind,
        title: x.art.title,
        description: x.art.description || null,
        path: x.art.path,
        url: x.art.url ?? null,
        mediaType: x.art.mediaType,
        size: x.art.size,
        updatedAt: x.art.updatedAt,
        botId: x.art.botId!,
        botName: x.botName,
        botAvatar: x.botAvatar,
        conversationId: x.art.conversationId!,
        conversationTitle: x.conversationTitle,
        conversationKind: x.conversationKind,
        rootGroupId: x.conversationKind === 'group' ? (x.conversationParentId ?? x.art.conversationId) : null,
      });
    }

    const now = Date.now();
    const pendingForms = pendingApprovals
      .filter((x) => x.a.toolName === USER_FORM_TOOL)
      .map((x) => {
        const viewed = viewUserForm(x.a);
        return {
          ...viewed,
          botId: x.botId,
          botName: x.botName,
          botAvatar: x.botAvatar,
          conversationId: x.a.conversationId,
          conversationTitle: x.conversationTitle,
          conversationKind: x.conversationKind,
          rootGroupId: x.conversationKind === 'group' ? (x.conversationParentId ?? x.a.conversationId) : null,
        };
      })
      .filter((f) => Date.parse(f.expiresAt) > now);

    const actionApprovals = pendingApprovals
      .filter((x) => x.a.toolName !== USER_FORM_TOOL && x.a.toolName !== SECRET_REQUEST_TOOL)
      .map((x) => ({
        ...x.a,
        botId: x.botId,
        botName: x.botName,
        botAvatar: x.botAvatar,
        conversationTitle: x.conversationTitle,
        conversationKind: x.conversationKind,
        rootGroupId: x.conversationKind === 'group' ? (x.conversationParentId ?? x.a.conversationId) : null,
      }));

    // 每日简报：实时过去 24h 快照（Pull，0 通知）+ 定时归档历史（Push）
    let latestDigest: {
      enabled: boolean;
      lastSentAt: string | null;
      content: string | null;
      stats: { done: number; failed: number; pending: number } | null;
      live: { sentAt: string; content: string; stats: { done: number; failed: number; pending: number } } | null;
      history: { sentAt: string; content: string; stats: { done: number; failed: number; pending: number } }[];
    } | null = null;
    try {
      const [dcfg, live] = await Promise.all([getDigestConfig(teamId), getLiveDigest(teamId)]);
      const history = dcfg.history ?? [];
      latestDigest = {
        enabled: dcfg.enabled,
        lastSentAt: dcfg.lastSentAt ?? null,
        content: dcfg.lastContent ?? live.content,
        stats: dcfg.lastStats ?? live.stats,
        live,
        history,
      };
    } catch { /* ignore */ }

    // 同一 Bot 同一对话只保留最新一条活跃卡片（避免主任务与排队/子触发重复）
    const dedupedActiveRuns: typeof activeRunRows = [];
    const seenActiveConv = new Set<string>();
    for (const r of activeRunRows) {
      const k = `${r.botId}:${r.conversationId}`;
      if (seenActiveConv.has(k)) continue;
      seenActiveConv.add(k);
      dedupedActiveRuns.push(r);
    }

    // 实时当前步骤：为正在运行的任务批量取最新一条工具调用（含同对话的 cloud 子运行），避免指挥台黑盒转圈
    const latestStepByConv = new Map<string, { tool: string | null; hint: string | null }>();
    if (dedupedActiveRuns.length > 0) {
      const activeConvIds = dedupedActiveRuns.map((r) => r.conversationId);
      const recentMsgs = await db
        .select({ conversationId: schema.messages.conversationId, content: schema.messages.content })
        .from(schema.messages)
        .where(and(inArray(schema.messages.conversationId, activeConvIds), eq(schema.messages.role, 'assistant')))
        .orderBy(desc(schema.messages.seq))
        .limit(40);
      for (const m of recentMsgs) {
        if (!m.conversationId || latestStepByConv.has(m.conversationId)) continue;
        const parts = Array.isArray(m.content) ? m.content : [];
        for (let i = parts.length - 1; i >= 0; i--) {
          const p: any = parts[i];
          if (p?.type === 'tool-call' && typeof p.toolName === 'string') {
            const input = p.input ?? p.args ?? {};
            const hint =
              (typeof input?.url === 'string' && input.url)
              || (typeof input?.task === 'string' && input.task)
              || (typeof input?.command === 'string' && input.command)
              || (typeof input?.path === 'string' && input.path)
              || (typeof input?.query === 'string' && input.query)
              || (Array.isArray(input?.steps) && input.steps[0]?.action ? String(input.steps[0].action) : null)
              || null;
            latestStepByConv.set(m.conversationId, { tool: p.toolName, hint: hint ? String(hint).slice(0, 80) : null });
            break;
          }
        }
      }
    }

    return {
      latestDigest,
      approvals: actionApprovals,
      forms: pendingForms,
      reviews: pendingReviews.map((x) => ({
        ...x.r,
        botName: x.botName,
        botAvatar: x.botAvatar,
        conversationTitle: x.conversationTitle,
        conversationKind: x.conversationKind,
        rootGroupId: x.conversationKind === 'group' ? (x.conversationParentId ?? x.r.conversationId) : null,
      })),
      memories: pendingMemories.map((x) => ({
        id: x.m.id,
        botId: x.m.botId,
        botName: x.botName,
        botAvatar: x.botAvatar,
        conversationId: x.m.conversationId,
        title: x.m.title,
        content: x.m.content,
        kind: x.m.kind,
        trustNote: x.m.trustNote,
        createdAt: x.m.createdAt,
      })),
      failedRoutines,
      failedFactories,
      deliveries,
      activeRuns: dedupedActiveRuns
        .map((r) => {
          const takeover = actionApprovals.find((a) => a.runId === r.id && a.toolName === 'request_human_takeover');
          const pendingAppr = actionApprovals.find((a) => a.runId === r.id);
          const step = latestStepByConv.get(r.conversationId);
          return {
            id: r.id,
            status: r.status,
            trigger: r.trigger,
            createdAt: r.createdAt,
            botId: r.botId,
            botName: r.botName,
            botAvatar: r.botAvatar,
            conversationId: r.conversationId,
            conversationTitle: r.conversationTitle,
            conversationKind: r.conversationKind,
            rootGroupId: r.conversationKind === 'group' ? (r.conversationParentId ?? r.conversationId) : null,
            waitingTakeover: Boolean(takeover),
            waitingTakeoverTarget: takeover ? ((takeover.input as any)?.target === 'mobile' ? 'mobile' : 'browser') : null,
            waitingApprovalId: pendingAppr?.id ?? null,
            currentTool: step?.tool ?? null,
            currentHint: step?.hint ?? null,
          };
        })
        .sort((a, b) => {
          const rank = (x: { status: string; waitingTakeover: boolean }) =>
            x.waitingTakeover ? 0 : x.status === 'waiting_approval' ? 1 : x.status === 'running' ? 2 : 3;
          return rank(a) - rank(b);
        }),
      recentRuns: recentRunRows.map((r) => ({
        id: r.id,
        status: r.status,
        trigger: r.trigger,
        error: r.error,
        createdAt: r.createdAt,
        finishedAt: r.finishedAt,
        botId: r.botId,
        botName: r.botName,
        botAvatar: r.botAvatar,
        conversationId: r.conversationId,
        conversationTitle: r.conversationTitle,
        conversationKind: r.conversationKind,
        rootGroupId: r.conversationKind === 'group' ? (r.conversationParentId ?? r.conversationId) : null,
      })),
      todayStats: {
        runs: Number(todayRow?.runs ?? 0),
        succeeded: Number(todayRow?.succeeded ?? 0),
        failed: Number(todayRow?.failed ?? 0),
        totalTokens: Number(todayRow?.total_tokens ?? 0),
        costUsd: todayRow?.cost_usd === null || todayRow?.cost_usd === undefined ? null : Number(todayRow.cost_usd),
      },
      healthAlerts: [
        ...connectors
          .filter((c) => c.status === 'error')
          .map((c) => ({
            kind: 'connector' as const,
            title: `连接器「${c.name}」连接异常`,
            detail: c.error || '授权可能已过期，请重新连接',
            href: '/connectors',
          })),
        ...(await (await import('../lib/bot-health.js')).collectBotHealthAlerts(teamId).catch(() => [])),
      ],
      findings,
      counts: {
        findings: findings.length,
        approvals: actionApprovals.length,
        forms: pendingForms.length,
        reviews: pendingReviews.length,
        memories: pendingMemories.length,
        failedRoutines: failedRoutines.length,
        failedFactories: failedFactories.length,
        total: findings.length + actionApprovals.length + pendingForms.length + pendingReviews.length + pendingMemories.length + failedRoutines.length + failedFactories.length,
      },
    };
  });

  /** 忽略某条失败的定时任务或流水线运行（使其从「待我处理」消掉，不影响下次正常触发） */
  app.post('/api/inbox/dismiss', async (req) => {
    const { teamId } = tenant(req);
    const b = z.object({ kind: z.enum(['routine', 'factory']), runId: z.string().min(1).max(120) }).parse(req.body);
    const key = `inbox:dismissed:${teamId}`;
    await redis.sadd(key, `${b.kind}:${b.runId}`);
    await redis.expire(key, 30 * 86_400);
    return { ok: true };
  });

  app.get<{ Querystring: { unread?: string } }>('/api/notifications', async (req) => {
    const rows = await db
      .select({
        n: schema.notifications,
        botName: schema.bots.name,
        botAvatar: schema.bots.avatar,
        conversationKind: schema.conversations.kind,
        conversationParentId: schema.conversations.parentConversationId,
      })
      .from(schema.notifications)
      .innerJoin(schema.bots, eq(schema.bots.id, schema.notifications.botId))
      .leftJoin(schema.conversations, eq(schema.conversations.id, schema.notifications.conversationId))
      .where(and(eq(schema.notifications.teamId, tenant(req).teamId), req.query.unread ? eq(schema.notifications.read, false) : undefined))
      .orderBy(desc(schema.notifications.createdAt))
      .limit(60);
    return rows.map((r) => ({
      ...r.n,
      botName: r.botName,
      botAvatar: r.botAvatar,
      conversationKind: r.conversationKind ?? null,
      rootGroupId: r.conversationKind === 'group' ? (r.conversationParentId ?? r.n.conversationId) : null,
    }));
  });

  // ---------- 侧栏偏好：置顶、免打扰、归档（按人保存） ----------
  app.get('/api/sidebar-prefs', async (req) => {
    const { teamId, userId } = tenant(req);
    return userId ? getPrefs(userId, teamId) : { pinned: [], muted: [], archived: [] };
  });
  app.post('/api/sidebar-prefs', async (req, reply) => {
    const { teamId, userId } = tenant(req);
    if (!userId) return reply.code(400).send({ error: '请用账号登录' });
    const b = z.object({ id: z.string().min(1), pinned: z.boolean().optional(), muted: z.boolean().optional(), archived: z.boolean().optional() }).parse(req.body);
    // 只能操作本团队的 Bot 或群聊
    const [bot] = await db.select({ id: schema.bots.id }).from(schema.bots).where(and(eq(schema.bots.id, b.id), eq(schema.bots.teamId, teamId)));
    const [conv] = bot
      ? [null]
      : await db
          .select({ id: schema.conversations.id })
          .from(schema.conversations)
          .innerJoin(schema.bots, eq(schema.bots.id, schema.conversations.botId))
          .where(and(eq(schema.conversations.id, b.id), eq(schema.bots.teamId, teamId)));
    if (!bot && !conv) return reply.code(404).send({ error: '不存在' });
    return updatePrefs(userId, teamId, b.id, b);
  });

  /** 标记已读：指定 id / 某个对话 / 某个 Bot / 全部 */
  app.post('/api/notifications/read', async (req) => {
    const b = z.object({ ids: z.array(z.string()).optional(), conversationId: z.string().optional(), botId: z.string().optional(), directOnly: z.boolean().optional(), all: z.boolean().optional() }).parse(req.body ?? {});
    const mine = eq(schema.notifications.teamId, tenant(req).teamId);
    const scoped = b.all
      ? eq(schema.notifications.read, false)
      : b.conversationId
        ? and(eq(schema.notifications.conversationId, b.conversationId), eq(schema.notifications.read, false))
        : b.botId
          ? b.directOnly
            ? and(
                eq(schema.notifications.botId, b.botId),
                eq(schema.notifications.read, false),
                sql`not exists (select 1 from conversations c where c.id = ${schema.notifications.conversationId} and c.kind = 'group')`,
              )
            : and(eq(schema.notifications.botId, b.botId), eq(schema.notifications.read, false))
        : b.ids?.length
          ? inArray(schema.notifications.id, b.ids)
          : undefined;
    if (!scoped) return { ok: true, count: 0 };
    const where = and(mine, scoped);
    const rows = await db.update(schema.notifications).set({ read: true }).where(where).returning({ id: schema.notifications.id });
    // 让每个打开的页面（其他标签页、其他设备）都刷新红点
    if (rows.length) await publishTeam(tenant(req).teamId, { type: 'notifications-read' }).catch(() => {});
    return { ok: true, count: rows.length };
  });

  /** 全局 SSE：通知 + Bot 状态变化（侧栏实时刷新） */
  app.get('/api/events', (req, reply) => {
    const { teamId } = tenant(req);
    const res = startSse(req, reply);
    const sub = createRedis();
    sub.on('error', () => {});
    sub.subscribe(teamChannel(teamId)).catch(() => {});
    sub.on('message', (_c, msg) => res.write(`data: ${msg}\n\n`));
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
    req.raw.on('close', () => {
      clearInterval(ping);
      sub.disconnect();
    });
  });
}
