import { and, desc, eq, inArray, like, lt, or, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { auditReq } from '../lib/audit.js';
import { getSetting, setSetting } from '../lib/settings.js';
import { requireTeamAdmin, tenant } from '../lib/tenant.js';
import { estimateCostUsd, LIMITS_KEY, monthTokens, type Limits } from '../lib/usage.js';

const CATEGORY: Record<string, (t: typeof schema.auditLogs) => any> = {
  tools: (t) => eq(t.action, 'tool.call'),
  approvals: (t) => eq(t.action, 'approval.decide'),
  secrets: (t) => like(t.action, 'secret.%'),
  admin: (t) => or(like(t.action, 'member.%'), like(t.action, 'team.%'), like(t.action, 'settings.%'), like(t.action, 'bot.%'), like(t.action, 'provider.%'), like(t.action, 'auth.%')),
};

export async function insightRoutes(app: FastifyInstance) {
  /** 审计日志（团队管理员）：按类别 / 状态 / Bot 过滤，按时间倒序分页 */
  app.get<{ Querystring: { category?: string; status?: string; actorId?: string; before?: string; limit?: string } }>('/api/audit', async (req) => {
    const { teamId } = requireTeamAdmin(req);
    const q = req.query;
    const t = schema.auditLogs;
    const limit = Math.min(Number(q.limit) || 50, 200);
    const rows = await db
      .select()
      .from(t)
      .where(
        and(
          eq(t.teamId, teamId),
          q.category && CATEGORY[q.category] ? CATEGORY[q.category](t) : undefined,
          q.status ? inArray(t.status, q.status.split(',') as any) : undefined,
          q.actorId ? eq(t.actorId, q.actorId) : undefined,
          q.before ? lt(t.createdAt, new Date(q.before)) : undefined,
        ),
      )
      .orderBy(desc(t.createdAt))
      .limit(limit + 1);
    return { items: rows.slice(0, limit), hasMore: rows.length > limit };
  });

  /**
   * 协作效果：群聊和私聊的返工率、目标达成情况对比（团队成员都能看）。
   * 返工率 = 返工的运行 ÷ 用户发起的运行（只数用户亲自发起的，委派和回调不算）。
   * 目标达成只统计用户给出过明确信号（👍/👎、看板任务完成）的运行，coverage 说明这样的运行占多少，覆盖率低时别下结论。
   */
  app.get<{ Querystring: { days?: string } }>('/api/collab-stats', async (req) => {
    const { teamId } = tenant(req);
    const days = Math.min(Math.max(Math.trunc(Number(req.query.days)) || 30, 1), 365);
    const rows = (await db.execute(sql`
      select c.kind,
        count(*) filter (where r.trigger = 'user')::int as user_runs,
        count(*) filter (where r.trigger = 'user' and r.rework_kind is not null)::int as rework_runs,
        count(*) filter (where r.rework_kind = 'regenerate')::int as regenerate_runs,
        count(*) filter (where r.rework_kind = 'correction')::int as correction_runs,
        count(*) filter (where r.outcome = 'achieved')::int as achieved,
        count(*) filter (where r.outcome = 'partial')::int as partial,
        count(*) filter (where r.outcome = 'failed')::int as failed,
        count(*) filter (where r.outcome is not null)::int as rated,
        count(*)::int as runs,
        coalesce(avg(r.input_tokens - r.cached_input_tokens + r.output_tokens), 0)::float as avg_billable_tokens
      from runs r
        join conversations c on c.id = r.conversation_id
        join bots b on b.id = r.bot_id
      where b.team_id = ${teamId} and c.kind in ('direct', 'group', 'thread')
        and r.trigger not in ('reflect', 'cloud')
        and r.created_at >= now() - make_interval(days => ${days})
      group by c.kind order by c.kind`)).rows as any[];
    const rate = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 1000 : null);
    return {
      days,
      kinds: rows.map((r) => ({
        kind: r.kind as string,
        runs: r.runs as number,
        userRuns: r.user_runs as number,
        reworkRuns: r.rework_runs as number,
        regenerateRuns: r.regenerate_runs as number,
        correctionRuns: r.correction_runs as number,
        reworkRate: rate(r.rework_runs, r.user_runs),
        achieved: r.achieved as number,
        partial: r.partial as number,
        failed: r.failed as number,
        rated: r.rated as number,
        ratedCoverage: rate(r.rated, r.runs),
        achievedRate: rate(r.achieved, r.rated),
        avgBillableTokens: Math.round(r.avg_billable_tokens as number),
      })),
    };
  });

  /** 用量统计（团队成员都能看） */
  app.get<{ Querystring: { days?: string; botId?: string } }>('/api/usage', async (req) => {
    const { teamId } = tenant(req);
    const botId = req.query.botId?.trim() || null;
    return db.transaction(async (tx) => {
      const days = Math.min(Math.max(Math.trunc(Number(req.query.days)) || 30, 1), 365);
      // All cards and charts use the same Asia/Shanghai calendar dates, including today.
      const since = sql`((date_trunc('day', now() at time zone 'Asia/Shanghai') - make_interval(days => ${days - 1})) at time zone 'Asia/Shanghai')`;
      const until = sql`now()`;
      const botFilter = botId ? sql`and r.bot_id = ${botId}` : sql``;
      const imgBotFilter = botId ? sql`and bot_id = ${botId}` : sql``;
      const [totals] = (
        await tx.execute(sql`
          select count(*) filter (where r.trigger not in ('reflect', 'cloud'))::int as runs,
            count(*) filter (where r.status = 'succeeded' and r.trigger not in ('reflect', 'cloud'))::int as succeeded,
            count(*) filter (where r.status = 'failed' and r.trigger not in ('reflect', 'cloud'))::int as failed,
            coalesce(sum(r.input_tokens), 0)::bigint as input_tokens,
            coalesce(sum(r.output_tokens), 0)::bigint as output_tokens,
            coalesce(sum(r.cached_input_tokens), 0)::bigint as cached_input_tokens,
            coalesce(sum(r.input_tokens + r.output_tokens) filter (where r.status in ('failed', 'cancelled')), 0)::bigint as wasted_tokens,
            round(avg(extract(epoch from (r.finished_at - r.created_at)) * 1000) filter (where r.finished_at is not null and r.finished_at >= r.created_at and r.trigger not in ('reflect', 'cloud')))::bigint as avg_duration_ms,
            count(*) filter (where r.cost_usd is null and r.input_tokens + r.output_tokens > 0)::int as cost_unreported_runs,
            sum(r.cost_usd) as cost_usd
          from runs r join bots b on b.id = r.bot_id
          where b.team_id = ${teamId} ${botFilter} and r.created_at >= ${since} and r.created_at <= ${until}`)
      ).rows as any[];
      const daily = (
        await tx.execute(sql`
          select to_char(d.day, 'YYYY-MM-DD') as date,
            count(r.id) filter (where r.trigger not in ('reflect', 'cloud'))::int as runs,
            coalesce(sum(r.input_tokens), 0)::bigint as input_tokens,
            coalesce(sum(r.cached_input_tokens), 0)::bigint as cached_input_tokens,
            coalesce(sum(r.output_tokens), 0)::bigint as output_tokens,
            sum(r.cost_usd) as cost_usd
          from generate_series(date_trunc('day', now() at time zone 'Asia/Shanghai') - make_interval(days => ${days - 1}),
                               date_trunc('day', now() at time zone 'Asia/Shanghai'), interval '1 day') d(day)
          left join (runs r join bots b on b.id = r.bot_id and b.team_id = ${teamId} ${botFilter})
            on date_trunc('day', r.created_at at time zone 'Asia/Shanghai') = d.day and r.created_at >= ${since} and r.created_at <= ${until}
          group by d.day order by d.day`)
      ).rows as any[];
      const byBot = (
        await tx.execute(sql`
          select b.id, b.name, b.avatar, b.engine,
            count(r.id) filter (where r.trigger not in ('reflect', 'cloud'))::int as runs,
            count(r.id) filter (where r.status = 'failed' and r.trigger not in ('reflect', 'cloud'))::int as failed,
            coalesce(sum(r.input_tokens), 0)::bigint as input_tokens,
            coalesce(sum(r.output_tokens), 0)::bigint as output_tokens,
            coalesce(sum(r.cached_input_tokens), 0)::bigint as cached_input_tokens,
            coalesce(sum(r.input_tokens + r.output_tokens) filter (where r.status in ('failed', 'cancelled')), 0)::bigint as wasted_tokens,
            round(avg(extract(epoch from (r.finished_at - r.created_at)) * 1000) filter (where r.finished_at is not null and r.finished_at >= r.created_at and r.trigger not in ('reflect', 'cloud')))::bigint as avg_duration_ms,
            count(*) filter (where r.cost_usd is null and r.input_tokens + r.output_tokens > 0)::int as cost_unreported_runs,
            sum(r.cost_usd) as cost_usd
          from bots b left join runs r on r.bot_id = b.id and r.created_at >= ${since} and r.created_at <= ${until}
          where b.team_id = ${teamId}
          group by b.id order by coalesce(sum(r.input_tokens + r.output_tokens), 0) desc, count(r.id) desc`)
      ).rows as any[];
      const byTrigger = (
        await tx.execute(sql`
          select r.trigger,
            count(*)::int as runs,
            coalesce(sum(r.input_tokens), 0)::bigint as input_tokens,
            coalesce(sum(r.cached_input_tokens), 0)::bigint as cached_input_tokens,
            coalesce(sum(r.output_tokens), 0)::bigint as output_tokens,
            sum(r.cost_usd) as cost_usd
          from runs r join bots b on b.id = r.bot_id
          where b.team_id = ${teamId} ${botFilter} and r.created_at >= ${since} and r.created_at <= ${until}
          group by r.trigger
          order by coalesce(sum(r.input_tokens + r.output_tokens), 0) desc, count(*) desc`)
      ).rows as any[];
      const byGroup = (
        await tx.execute(sql`
          select coalesce(c.parent_conversation_id, c.id) as id,
            coalesce(p.title, c.title) as title,
            count(distinct c.id)::int as topic_count,
            count(r.id) filter (where r.trigger not in ('reflect', 'cloud'))::int as runs,
            count(r.id) filter (where r.status = 'failed' and r.trigger not in ('reflect', 'cloud'))::int as failed,
            coalesce(sum(r.input_tokens), 0)::bigint as input_tokens,
            coalesce(sum(r.cached_input_tokens), 0)::bigint as cached_input_tokens,
            coalesce(sum(r.output_tokens), 0)::bigint as output_tokens,
            sum(r.cost_usd) as cost_usd,
            max(r.created_at) as last_run_at
          from runs r
          join conversations c on c.id = r.conversation_id and c.kind = 'group'
          left join conversations p on p.id = c.parent_conversation_id
          join bots b on b.id = r.bot_id
          where b.team_id = ${teamId} ${botFilter} and r.created_at >= ${since} and r.created_at <= ${until}
          group by 1, 2
          order by coalesce(sum(r.input_tokens + r.output_tokens), 0) desc, count(r.id) desc
          limit 20`)
      ).rows as any[];
      const byRoutine = (
        await tx.execute(sql`
          select rt.id, rt.name, rt.trigger_type, rt.enabled,
            case when c.kind = 'group' then 'group' else 'bot' end as target_kind,
            case when c.kind = 'group' then coalesce(c.parent_conversation_id, c.id) else rt.bot_id end as target_id,
            case when c.kind = 'group' then coalesce(c.title, '未命名群聊') else b.name end as target_name,
            count(r.id) filter (where r.trigger not in ('reflect', 'cloud'))::int as runs,
            count(r.id) filter (where r.status = 'failed' and r.trigger not in ('reflect', 'cloud'))::int as failed,
            coalesce(sum(r.input_tokens), 0)::bigint as input_tokens,
            coalesce(sum(r.cached_input_tokens), 0)::bigint as cached_input_tokens,
            coalesce(sum(r.output_tokens), 0)::bigint as output_tokens,
            sum(r.cost_usd) as cost_usd,
            max(r.created_at) as last_run_at
          from runs r
          join routines rt on rt.id = r.routine_id
          join bots b on b.id = rt.bot_id
          left join conversations c on c.id = rt.conversation_id
          where b.team_id = ${teamId} ${botFilter} and r.created_at >= ${since} and r.created_at <= ${until}
          group by rt.id, c.kind, c.parent_conversation_id, c.id, c.title, b.name
          order by coalesce(sum(r.input_tokens + r.output_tokens), 0) desc, count(r.id) desc
          limit 20`)
      ).rows as any[];
      const topConversations = (
        await tx.execute(sql`
          select c.id, c.title, c.kind, c.bot_id, b.name as bot_name, b.avatar as bot_avatar,
            count(r.id) filter (where r.trigger not in ('reflect', 'cloud'))::int as runs,
            coalesce(sum(r.input_tokens), 0)::bigint as input_tokens,
            coalesce(sum(r.cached_input_tokens), 0)::bigint as cached_input_tokens,
            coalesce(sum(r.output_tokens), 0)::bigint as output_tokens,
            sum(r.cost_usd) as cost_usd,
            max(r.created_at) as last_run_at
          from runs r
          join conversations c on c.id = r.conversation_id
          join bots b on b.id = c.bot_id
          where b.team_id = ${teamId} ${botFilter} and r.created_at >= ${since} and r.created_at <= ${until}
          group by c.id, b.id
          having coalesce(sum(r.input_tokens + r.output_tokens), 0) > 0
          order by coalesce(sum(r.input_tokens + r.output_tokens), 0) desc
          limit 10`)
      ).rows as any[];
      const byModelRaw = (
        await tx.execute(sql`
          select coalesce(r.model_id, case when b.engine = 'model' then b.model_id else b.engine end) as model_id,
            count(*) filter (where r.trigger not in ('reflect', 'cloud'))::int as runs,
            coalesce(sum(r.input_tokens), 0)::bigint as input_tokens,
            coalesce(sum(r.cached_input_tokens), 0)::bigint as cached_input_tokens,
            coalesce(sum(r.output_tokens), 0)::bigint as output_tokens,
            coalesce(sum(r.input_tokens) filter (where r.cost_usd is null), 0)::bigint as unrep_in,
            coalesce(sum(r.cached_input_tokens) filter (where r.cost_usd is null), 0)::bigint as unrep_cached,
            coalesce(sum(r.output_tokens) filter (where r.cost_usd is null), 0)::bigint as unrep_out,
            sum(r.cost_usd) as cost_usd
          from runs r join bots b on b.id = r.bot_id
          where b.team_id = ${teamId} ${botFilter} and r.created_at >= ${since} and r.created_at <= ${until}
          group by 1
          having coalesce(sum(r.input_tokens + r.output_tokens), 0) > 0
          order by coalesce(sum(r.input_tokens + r.output_tokens), 0) desc`)
      ).rows as any[];
      const botModelUnrep = (
        await tx.execute(sql`
          select r.bot_id,
            coalesce(r.model_id, case when b.engine = 'model' then b.model_id else b.engine end) as model_id,
            coalesce(sum(r.input_tokens), 0)::bigint as unrep_in,
            coalesce(sum(r.cached_input_tokens), 0)::bigint as unrep_cached,
            coalesce(sum(r.output_tokens), 0)::bigint as unrep_out
          from runs r join bots b on b.id = r.bot_id
          where b.team_id = ${teamId} and r.cost_usd is null and r.created_at >= ${since} and r.created_at <= ${until}
          group by r.bot_id, 2`)
      ).rows as any[];
      const num = (x: any) => (x === null || x === undefined ? null : Number(x));
      const byModel = byModelRaw.map((m) => {
        const reported = num(m.cost_usd);
        const estUnrep = estimateCostUsd(m.model_id, Number(m.unrep_in), Number(m.unrep_cached), Number(m.unrep_out));
        const estimatedCostUsd = reported === null && estUnrep === null ? null : (reported ?? 0) + (estUnrep ?? 0);
        return {
          modelId: m.model_id || '未知模型',
          runs: m.runs,
          inputTokens: num(m.input_tokens),
          cachedInputTokens: num(m.cached_input_tokens),
          outputTokens: num(m.output_tokens),
          costUsd: reported,
          estimatedCostUsd,
        };
      });
      const estByBot = new Map<string, number>();
      for (const row of botModelUnrep) {
        const est = estimateCostUsd(row.model_id, Number(row.unrep_in), Number(row.unrep_cached), Number(row.unrep_out));
        if (est !== null) estByBot.set(row.bot_id, (estByBot.get(row.bot_id) ?? 0) + est);
      }
      const totalEstimated = byModel.reduce<number | null>((acc, m) => (m.estimatedCostUsd === null ? acc : (acc ?? 0) + m.estimatedCostUsd), null);
      // 图片生成：张数和估价（单价是用户在设置里填的，没填就只有张数）
      const imgTotals = ((await tx.execute(sql`select count(*)::int as n, sum(cost_usd) as cost from image_generations where team_id = ${teamId} ${imgBotFilter} and created_at >= ${since} and created_at <= ${until}`)).rows as any[])[0];
      const imgDaily = (await tx.execute(sql`select to_char(date_trunc('day', created_at at time zone 'Asia/Shanghai'), 'YYYY-MM-DD') as date, count(*)::int as n from image_generations where team_id = ${teamId} ${imgBotFilter} and created_at >= ${since} and created_at <= ${until} group by 1`)).rows as any[];
      const imgByBot = (await tx.execute(sql`select bot_id, count(*)::int as n, sum(cost_usd) as cost from image_generations where team_id = ${teamId} and created_at >= ${since} and created_at <= ${until} group by bot_id`)).rows as any[];
      const limits = (await getSetting<Limits>(LIMITS_KEY(teamId))) ?? { monthlyTokens: null };
      return {
        days, botId, timezone: 'Asia/Shanghai',
        totals: { runs: totals.runs, succeeded: totals.succeeded, failed: totals.failed, inputTokens: num(totals.input_tokens), outputTokens: num(totals.output_tokens), costUsd: num(totals.cost_usd), estimatedCostUsd: totalEstimated, cachedInputTokens: num(totals.cached_input_tokens), wastedTokens: num(totals.wasted_tokens), avgDurationMs: num(totals.avg_duration_ms), costUnreportedRuns: totals.cost_unreported_runs },
        daily: daily.map((d) => ({ date: d.date, runs: d.runs, inputTokens: num(d.input_tokens), cachedInputTokens: num(d.cached_input_tokens), outputTokens: num(d.output_tokens), costUsd: num(d.cost_usd) })),
        byBot: byBot.map((b) => {
          const reported = num(b.cost_usd);
          const extra = estByBot.get(b.id) ?? null;
          return { id: b.id, name: b.name, avatar: b.avatar, engine: b.engine, runs: b.runs, failed: b.failed, inputTokens: num(b.input_tokens), outputTokens: num(b.output_tokens), costUsd: reported, estimatedCostUsd: reported === null && extra === null ? null : (reported ?? 0) + (extra ?? 0), cachedInputTokens: num(b.cached_input_tokens), wastedTokens: num(b.wasted_tokens), avgDurationMs: num(b.avg_duration_ms), costUnreportedRuns: b.cost_unreported_runs };
        }),
        byModel,
        byGroup: byGroup.map((g) => ({
          id: g.id as string,
          title: g.title as string,
          topicCount: Number(g.topic_count ?? 1),
          runs: g.runs,
          failed: g.failed,
          inputTokens: num(g.input_tokens),
          cachedInputTokens: num(g.cached_input_tokens),
          outputTokens: num(g.output_tokens),
          costUsd: num(g.cost_usd),
          lastRunAt: g.last_run_at,
        })),
        byRoutine: byRoutine.map((rt) => ({
          id: rt.id as string,
          name: rt.name as string,
          triggerType: rt.trigger_type as string,
          enabled: !!rt.enabled,
          targetKind: rt.target_kind as 'group' | 'bot',
          targetId: rt.target_id as string,
          targetName: rt.target_name as string,
          runs: rt.runs,
          failed: rt.failed,
          inputTokens: num(rt.input_tokens),
          cachedInputTokens: num(rt.cached_input_tokens),
          outputTokens: num(rt.output_tokens),
          costUsd: num(rt.cost_usd),
          lastRunAt: rt.last_run_at,
        })),
        byTrigger: byTrigger.map((t) => ({ trigger: t.trigger, runs: t.runs, inputTokens: num(t.input_tokens), cachedInputTokens: num(t.cached_input_tokens), outputTokens: num(t.output_tokens), costUsd: num(t.cost_usd) })),
        topConversations: topConversations.map((c) => ({ id: c.id, title: c.title, kind: c.kind, botId: c.bot_id, botName: c.bot_name, botAvatar: c.bot_avatar, runs: c.runs, inputTokens: num(c.input_tokens), cachedInputTokens: num(c.cached_input_tokens), outputTokens: num(c.output_tokens), costUsd: num(c.cost_usd), lastRunAt: c.last_run_at })),
        images: { count: imgTotals?.n ?? 0, costUsd: num(imgTotals?.cost), daily: Object.fromEntries(imgDaily.map((d) => [d.date, d.n])), byBot: Object.fromEntries(imgByBot.filter((b) => b.bot_id).map((b) => [b.bot_id, { count: b.n, costUsd: num(b.cost) }])), tests: imgByBot.find((b) => !b.bot_id)?.n ?? 0 },
        month: { usedTokens: await monthTokens(teamId, tx), limit: limits.monthlyTokens },
      };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  });

  /** 团队每月 token 额度（管理员；null 表示不限） */
  app.put('/api/settings/limits', async (req) => {
    requireTeamAdmin(req);
    const { monthlyTokens } = z.object({ monthlyTokens: z.number().int().positive().nullable() }).parse(req.body);
    await setSetting(LIMITS_KEY(tenant(req).teamId), { monthlyTokens });
    await auditReq(req, { action: 'settings.limits', summary: monthlyTokens ? `每月 token 额度设为 ${monthlyTokens.toLocaleString()}` : '取消每月 token 额度' });
    return { ok: true };
  });
}
