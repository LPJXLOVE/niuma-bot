/**
 * 巡视：定时任务打开「巡视」后只看不改——要问用户的操作直接拒绝（不弹审批），任务授权、始终允许都不算数；
 * 发现写成建议，重复的不再打扰；汇总通知一次；用户点「去做」才新开对话执行。
 * 巡视运行用真实的定时任务触发一次（mock 模型），之后对这次运行直接调真实的 guardTools / 工具（同 100-change-sets）。
 */
import './unit-env.js';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db, schema } from '../src/db/index.js';
import { guardTools } from '../src/agent/guard.js';
import { requestApproval } from '../src/agent/approval.js';
import { redis } from '../src/lib/redis.js';
import { addGrants } from '../src/lib/task-grants.js';
import { isPatrolRun, notifyPatrolFindings, patrolTools } from '../src/lib/patrol.js';
import { Client, mockBot, newTeam, waitRun } from './helpers.js';

const within = <T>(p: Promise<T>, ms = 1500) => Promise.race([p, new Promise<undefined>((r) => setTimeout(() => r(undefined), ms))]);
after(async () => {
  const q = await import('../src/queue/index.js');
  for (const x of [q.runQueue, q.routineQueue, q.deliveryQueue, q.mailQueue]) await within(x.close().catch(() => {}));
  q.connection.disconnect();
  for (const mod of ['../src/lib/reflect.js', '../src/lib/digest.js']) {
    const queue: any = Object.values(await import(mod)).find((v: any) => v && typeof v.add === 'function' && typeof v.client !== 'undefined');
    const client: any = queue ? await within(queue.client) : undefined;
    client?.disconnect();
  }
  redis.disconnect();
  const { pool } = await import('../src/db/index.js');
  await within(pool.end().catch(() => {}));
  setTimeout(() => process.exit(0), 500);
});

describe('巡视：只看不改，发现写成建议', () => {
  let c: Client, botId: string, routineId: string, runId: string, conversationId: string;
  const snapshot = async () => (await db.select().from(schema.bots).where(eq(schema.bots.id, botId)))[0];
  const ctx = async () => ({ runId, conversationId, bot: await snapshot(), userId: (await snapshot()).teamId }) as any;
  const approvalsOf = async () => db.select().from(schema.approvals).where(eq(schema.approvals.runId, runId));
  const click = async (label: string) => {
    const fake = { browser_click_xy: { description: 'x', inputSchema: z.object({ x: z.number(), y: z.number(), label: z.string() }), execute: async () => ({ clicked: label }) } } as any;
    return guardTools(await ctx(), fake, []).browser_click_xy.execute({ x: 1, y: 1, label }, {} as any) as Promise<any>;
  };
  // 和真实运行一样经过 guardTools：报告发现本身不能被只读拦下
  const report = async (items: any[]) => {
    const c0 = await ctx();
    return (guardTools(c0, patrolTools(c0), []).report_findings.execute as any)({ findings: items }, {});
  };

  before(async () => {
    ({ c } = await newTeam('巡视'));
    botId = (await mockBot(c, { approvalMode: 'smart' })).id;
    const r = await c.ok('POST', `/api/bots/${botId}/routines`, { name: '差评巡检', triggerType: 'cron', cron: '0 9 * * *', prompt: '看看店铺后台有没有没回复的差评', patrol: true });
    routineId = r.id;
    assert.equal(r.patrol, true);
    ({ runId, conversationId } = await c.ok('POST', `/api/routines/${routineId}/run`));
    await waitRun(c, conversationId);
    await redis.set(`run:page:${runId}`, 'https://seller.example.com/reviews', 'EX', 600);
  });

  it('巡视的运行带着「只看不改」的说明；运行结束没有发现，不发「完成」通知', async () => {
    assert.equal(await isPatrolRun(runId), true);
    const [msg] = await db.select().from(schema.messages).where(eq(schema.messages.conversationId, conversationId)).limit(1);
    assert.match(JSON.stringify(msg.content), /【巡视：差评巡检】/);
    assert.match(JSON.stringify(msg.content), /只看不改/);
    const notes = await db.select().from(schema.notifications).where(eq(schema.notifications.botId, botId));
    assert.equal(notes.length, 0, JSON.stringify(notes.map((n) => n.title)));
  });

  it('要问用户的操作直接拒绝、不弹审批；任务授权和「始终允许」在巡视里都不算数；普通操作照常', async () => {
    await addGrants(conversationId, [{ kind: 'site_actions', where: 'seller.example.com', detail: '回复差评' }]);
    await db.update(schema.bots).set({ alwaysAllow: ['browser_click_xy'] }).where(eq(schema.bots.id, botId));
    const out = await click('提交回复');
    assert.equal(out.denied, true);
    assert.match(out.message, /巡视只读/);
    assert.deepEqual(await click('下一页'), { clicked: '下一页' });
    assert.equal(await requestApproval(await ctx(), 'bash', { command: 'x' }, '兜底'), 'denied');
    assert.equal((await approvalsOf()).length, 0, '一张审批卡片都没有');
  });

  it('记下发现；同一件事（同 key）还没处理时不重复报；汇总通知一次', async () => {
    const r1 = await report([
      { title: '3 条差评超过 24 小时没回复', detail: '订单 1001、1002、1003', action: '按模板回复这 3 条差评', key: 'reviews-unanswered' },
      { title: '商品 A 库存只剩 2 件', action: '提醒补货', key: 'stock-A' },
    ]);
    assert.equal(r1.recorded, 2);
    const r2 = await report([{ title: '差评没回复（又看了一遍）', action: '回复', key: 'reviews-unanswered' }]);
    assert.equal(r2.recorded, 0);
    assert.equal(r2.alreadyReported.length, 1);
    assert.equal(await notifyPatrolFindings(botId, runId, conversationId), 2);
    const [n] = await db.select().from(schema.notifications).where(eq(schema.notifications.botId, botId));
    assert.equal(n.kind, 'suggestion');
    assert.match(n.title, /巡视「差评巡检」发现 2 件事/);
  });

  it('点「去做」新开对话、按建议执行；重复点只开一次；忽略的同一件事一段时间内不再报', async () => {
    const list = await c.ok('GET', '/api/suggestions');
    const reviews = list.find((s: any) => s.title.startsWith('3 条差评'));
    const stock = list.find((s: any) => s.title.startsWith('商品 A'));
    assert.equal(reviews.kind, 'patrol');
    assert.equal(reviews.payload.routineName, '差评巡检');
    const r = await c.ok('POST', `/api/suggestions/${reviews.id}/accept`);
    assert.notEqual(r.conversationId, conversationId, '新开了一个对话');
    assert.equal((await c.req('POST', `/api/suggestions/${reviews.id}/accept`)).status, 409);
    const d = await waitRun(c, r.conversationId);
    assert.ok(d.messages.some((m: any) => /【巡视建议：去做】3 条差评/.test(JSON.stringify(m.content)) && /按模板回复这 3 条差评/.test(JSON.stringify(m.content))));
    await c.ok('POST', `/api/suggestions/${stock.id}/dismiss`);
    assert.equal((await report([{ title: '商品 A 库存只剩 1 件', action: '提醒补货', key: 'stock-A' }])).recorded, 0, '忽略过的不再报');
    assert.equal((await report([{ title: '商品 B 库存只剩 1 件', action: '提醒补货', key: 'stock-B' }])).recorded, 1, '新的照常报');
  });

  it('不是巡视的运行不能报告发现；关掉巡视后新的运行恢复正常', async () => {
    await c.ok('PATCH', `/api/routines/${routineId}`, { patrol: false });
    const next = await c.ok('POST', `/api/routines/${routineId}/run`);
    await waitRun(c, next.conversationId);
    assert.equal(await isPatrolRun(next.runId), false);
    const out = await (patrolTools({ runId: next.runId, conversationId: next.conversationId, bot: await snapshot() } as any).report_findings.execute as any)({ findings: [{ title: 'x', action: 'y' }] }, {});
    assert.match(out.error, /只有巡视/);
  });
});
