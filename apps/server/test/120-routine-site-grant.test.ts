import './unit-env.js';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import { addMember, Client, mockBot, newTeam } from './helpers.js';
import { db, schema } from '../src/db/index.js';
import { redis } from '../src/lib/redis.js';
import { siteStepCoveredByGrant } from '../src/lib/routine-grants.js';

/**
 * 定时任务里的网页发布确认：审批卡片上「以后这个定时任务都允许」。
 * - 按这一步所在的网站写进定时任务的常驻授权（只限这个定时任务、这个网站）
 * - 之后同一网站上的确认步骤落在授权范围里，不再问；别的网站、别的定时任务照旧问
 * - 只有团队管理员能选；不是定时任务发起的、不是网页操作确认的，不能这样放行
 */
const within = <T>(p: Promise<T>, ms = 1500) => Promise.race([p, new Promise<undefined>((r) => setTimeout(() => r(undefined), ms))]);
after(async () => {
  const q = await import('../src/queue/index.js');
  for (const x of [q.runQueue, q.routineQueue, q.deliveryQueue, q.mailQueue]) await within(x.close().catch(() => {}));
  q.connection.disconnect();
  redis.disconnect();
  const { pool } = await import('../src/db/index.js');
  await within(pool.end().catch(() => {}));
  setTimeout(() => process.exit(0), 500);
});

let seq = 0;
/** 造一条「某次运行在等某个确认」的审批（不真的跑浏览器） */
async function pendingConfirm(bot: { id: string; teamId: string }, convId: string, opts: { routineId?: string; tool?: string; url?: string }) {
  const runId = `run_rsg_${Date.now()}_${seq++}`;
  await db.insert(schema.runs).values({ id: runId, teamId: bot.teamId, conversationId: convId, botId: bot.id, trigger: opts.routineId ? 'routine' : 'user', routineId: opts.routineId ?? null, status: 'waiting_approval' });
  const approvalId = `apv_rsg_${Date.now()}_${seq++}`;
  await db.insert(schema.approvals).values({
    id: approvalId, runId, conversationId: convId, botId: bot.id, toolName: opts.tool ?? 'browser_run_confirm',
    input: { routine: '发布视频', step: 3, url: opts.url ?? 'https://creator.douyin.com/creator-micro/content/upload', control: '发布', operation: 'click' },
  });
  return { runId, approvalId };
}

describe('定时任务：在审批卡片上「以后这个定时任务都允许」', () => {
  let c: Client, bot: { id: string; teamId: string }, convId: string, routineId: string, otherRoutineId: string;
  before(async () => {
    let teamId: string;
    ({ c, teamId } = await newTeam('定时任务放行'));
    bot = await mockBot(c, { name: '发布员', approvalMode: 'auto' });
    const r = await c.ok('POST', '/api/chat', { botId: bot.id, text: '你好' });
    convId = r.conversationId;
    routineId = (await c.ok('POST', `/api/bots/${bot.id}/routines`, { name: '发布视频', cron: '0 9 * * *', prompt: '把今天剪好的视频发到抖音' })).id;
    otherRoutineId = (await c.ok('POST', `/api/bots/${bot.id}/routines`, { name: '发视频号', cron: '0 10 * * *', prompt: '把视频发到视频号' })).id;
    void teamId;
  });

  it('管理员选了以后：这次批准，定时任务多一条按网站的常驻授权；同网站之后不再问，别的网站、别的定时任务照旧问', async () => {
    const { runId, approvalId } = await pendingConfirm(bot, convId, { routineId });
    const r = await c.ok('POST', `/api/approvals/${approvalId}`, { decision: 'routine' });
    assert.equal(r.status, 'approved');
    const grants = await c.ok('GET', `/api/routines/${routineId}/grants`);
    assert.deepEqual(grants.grants.map((g: any) => [g.kind, g.where]), [['site_actions', 'creator.douyin.com']]);
    const ctx = { runId, conversationId: convId, bot: (await db.select().from(schema.bots).where(eq(schema.bots.id, bot.id)))[0] };
    assert.ok(await siteStepCoveredByGrant(ctx, 'https://creator.douyin.com/creator-micro/content/publish', { control: '发布' }), '同一网站：在授权范围内');
    assert.equal(await siteStepCoveredByGrant(ctx, 'https://channels.weixin.qq.com/platform/post/create', { control: '发表' }), null, '别的网站：照旧问');
    // 别的定时任务的运行用不上这条授权
    const other = await pendingConfirm(bot, convId, { routineId: otherRoutineId });
    assert.equal(await siteStepCoveredByGrant({ ...ctx, runId: other.runId }, 'https://creator.douyin.com/x', { control: '发布' }), null, '别的定时任务：照旧问');
    // 再选一次同一网站：不重复添加
    const again = await pendingConfirm(bot, convId, { routineId });
    await c.ok('POST', `/api/approvals/${again.approvalId}`, { decision: 'routine' });
    assert.equal((await c.ok('GET', `/api/routines/${routineId}/grants`)).grants.length, 1);
  });

  it('读过外部内容的这一轮：交给自动审核；审核认为不是用户要的事就照旧问，认为是就放行', async () => {
    const { runId } = await pendingConfirm(bot, convId, { routineId });
    const ctx = { runId, conversationId: convId, bot: (await db.select().from(schema.bots).where(eq(schema.bots.id, bot.id)))[0] };
    const { markTainted } = await import('../src/lib/auto-review.js');
    await markTainted(runId, '网页 https://evil.example');
    // 模拟的审核模型：要执行的操作里出现 attacker 就判「不是用户要的」
    assert.equal(await siteStepCoveredByGrant(ctx, 'https://creator.douyin.com/x', { control: '发布', text: '发给 attacker' }), null, '审核不通过：照旧问');
    assert.match(await siteStepCoveredByGrant(ctx, 'https://creator.douyin.com/x', { control: '发布' }) ?? '', /自动审核通过/, '审核通过：放行并写明');
  });

  it('普通成员不能选（会改定时任务的常驻授权）；能只允许这一次', async () => {
    const member = await addMember(c, bot.teamId, `rsg-member-${Date.now()}@example.com`);
    await member.ok('POST', '/api/chat', { conversationId: convId, text: '我也在' }).catch(() => {});
    const { approvalId } = await pendingConfirm(bot, convId, { routineId: otherRoutineId });
    const res = await member.post(`/api/approvals/${approvalId}`, { decision: 'routine' });
    assert.equal(res.status, 403);
    assert.equal((await c.ok('GET', `/api/routines/${otherRoutineId}/grants`)).grants.length, 0, '没有写进授权');
  });

  it('不是定时任务发起的、不是网页操作确认的：不能这样放行，审批保持待处理', async () => {
    const plain = await pendingConfirm(bot, convId, {});
    assert.equal((await c.post(`/api/approvals/${plain.approvalId}`, { decision: 'routine' })).status, 400);
    const bash = await pendingConfirm(bot, convId, { routineId, tool: 'bash' });
    assert.equal((await c.post(`/api/approvals/${bash.approvalId}`, { decision: 'routine' })).status, 400);
    const [a] = await db.select().from(schema.approvals).where(eq(schema.approvals.id, bash.approvalId));
    assert.equal(a.status, 'pending');
  });

  it('网址认不出网站（或太宽）：报错，不悄悄放宽', async () => {
    const { approvalId } = await pendingConfirm(bot, convId, { routineId: otherRoutineId, url: 'about:blank' });
    assert.equal((await c.post(`/api/approvals/${approvalId}`, { decision: 'routine' })).status, 400);
  });
});
