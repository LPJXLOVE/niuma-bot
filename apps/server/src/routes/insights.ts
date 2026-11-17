import { and, desc, eq, inArray, like, lt, or, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { auditReq } from '../lib/audit.js';
import { getSetting, setSetting } from '../lib/settings.js';
import { requireTeamAdmin, tenant } from '../lib/tenant.js';
import { LIMITS_KEY, monthTokens, type Limits } from '../lib/usage.js';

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

  /** 用量统计（团队成员都能看） */
  app.get<{ Querystring: { days?: string } }>('/api/usage', async (req) => {
    const { teamId } = tenant(req);
    const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
    const since = sql`now() - make_interval(days => ${days})`;
    const [totals] = (
      await db.execute(sql`
        select count(*) filter (where r.trigger not in ('reflect', 'cloud'))::int as runs,
          count(*) filter (where r.status = 'succeeded' and r.trigger not in ('reflect', 'cloud'))::int as succeeded,
          count(*) filter (where r.status = 'failed')::int as failed,
          coalesce(sum(r.input_tokens), 0)::bigint as input_tokens,
          coalesce(sum(r.output_tokens), 0)::bigint as output_tokens,
          sum(r.cost_usd) as cost_usd
        from runs r join bots b on b.id = r.bot_id
        where b.team_id = ${teamId} and r.created_at >= ${since}`)
    ).rows as any[];
    const daily = (
      await db.execute(sql`
        select to_char(d.day, 'YYYY-MM-DD') as date,
          count(r.id) filter (where r.trigger not in ('reflect', 'cloud'))::int as runs,
          coalesce(sum(r.input_tokens), 0)::bigint as input_tokens,
          coalesce(sum(r.output_tokens), 0)::bigint as output_tokens
        from generate_series(date_trunc('day', now() at time zone 'Asia/Shanghai') - make_interval(days => ${days - 1}),
                             date_trunc('day', now() at time zone 'Asia/Shanghai'), interval '1 day') d(day)
        left join (runs r join bots b on b.id = r.bot_id and b.team_id = ${teamId})
          on date_trunc('day', r.created_at at time zone 'Asia/Shanghai') = d.day
        group by d.day order by d.day`)
    ).rows as any[];
    const byBot = (
      await db.execute(sql`
        select b.id, b.name, b.avatar, b.engine,
          count(r.id) filter (where r.trigger not in ('reflect', 'cloud'))::int as runs,
          count(r.id) filter (where r.status = 'failed')::int as failed,
          coalesce(sum(r.input_tokens), 0)::bigint as input_tokens,
          coalesce(sum(r.output_tokens), 0)::bigint as output_tokens,
          sum(r.cost_usd) as cost_usd
        from bots b left join runs r on r.bot_id = b.id and r.created_at >= ${since}
        where b.team_id = ${teamId}
        group by b.id order by coalesce(sum(r.input_tokens + r.output_tokens), 0) desc, count(r.id) desc`)
    ).rows as any[];
    // 图片生成：张数和估价（单价是用户在设置里填的，没填就只有张数）
    const imgTotals = ((await db.execute(sql`select count(*)::int as n, sum(cost_usd) as cost from image_generations where team_id = ${teamId} and created_at >= ${since}`)).rows as any[])[0];
    const imgDaily = (await db.execute(sql`select to_char(date_trunc('day', created_at at time zone 'Asia/Shanghai'), 'YYYY-MM-DD') as date, count(*)::int as n from image_generations where team_id = ${teamId} and created_at >= ${since} group by 1`)).rows as any[];
    const imgByBot = (await db.execute(sql`select bot_id, count(*)::int as n, sum(cost_usd) as cost from image_generations where team_id = ${teamId} and created_at >= ${since} group by bot_id`)).rows as any[];
    const num = (x: any) => (x === null || x === undefined ? null : Number(x));
    const limits = (await getSetting<Limits>(LIMITS_KEY(teamId))) ?? { monthlyTokens: null };
    return {
      days,
      totals: { runs: totals.runs, succeeded: totals.succeeded, failed: totals.failed, inputTokens: num(totals.input_tokens), outputTokens: num(totals.output_tokens), costUsd: num(totals.cost_usd) },
      daily: daily.map((d) => ({ date: d.date, runs: d.runs, inputTokens: num(d.input_tokens), outputTokens: num(d.output_tokens) })),
      byBot: byBot.map((b) => ({ id: b.id, name: b.name, avatar: b.avatar, engine: b.engine, runs: b.runs, failed: b.failed, inputTokens: num(b.input_tokens), outputTokens: num(b.output_tokens), costUsd: num(b.cost_usd) })),
      images: { count: imgTotals?.n ?? 0, costUsd: num(imgTotals?.cost), daily: Object.fromEntries(imgDaily.map((d) => [d.date, d.n])), byBot: Object.fromEntries(imgByBot.filter((b) => b.bot_id).map((b) => [b.bot_id, { count: b.n, costUsd: num(b.cost) }])), tests: imgByBot.find((b) => !b.bot_id)?.n ?? 0 },
      month: { usedTokens: await monthTokens(teamId), limit: limits.monthlyTokens },
    };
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
