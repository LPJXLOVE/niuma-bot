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

  it('只读是白名单：保存按钮、勾选框、动作链接、打字、回车、交给别的 Bot、发布页面都拒绝；普通链接、翻页、查看照常', async () => {
    // 页面快照里的元素（编号 → 文字、类型）：和真实运行一样从 Redis 读
    const snapshot = [
      '[1] button "保存"',
      '[2] a "发货管理" -> https://seller.example.com/orders?tab=ship',
      '[3] input[checkbox] "只看未回复" [未选中]',
      '[4] a "取消订单" -> https://seller.example.com/orders/1001/cancel',
      '[5] button "Orders"',
      '[6] button "Save changes"',
      '[7] div "接收通知" [已选中]',
      '[8] button "下一页"',
      '[9] a "删除" -> https://seller.example.com/items#',
    ].join('\n');
    const { learnLabels } = await import('../src/agent/labels.js');
    const store = { labels: new Map<string, string>(), epoch: undefined as string | undefined };
    learnLabels(store, { interactiveElements: snapshot });
    await redis.set(`run:labels:${runId}`, JSON.stringify({ entries: [...store.labels] }), 'EX', 600);
    const any = (name: string, shape: z.ZodRawShape) => ({ [name]: { description: 'x', inputSchema: z.object(shape), execute: async (i: any) => ({ ok: name, i }) } }) as any;
    const call = async (name: string, shape: z.ZodRawShape, input: any) => guardTools(await ctx(), any(name, shape), [])[name].execute(input, {} as any) as Promise<any>;
    const clickRef = (ref: string) => call('browser_click', { ref: z.string() }, { ref });
    const refused = async (p: Promise<any>, why: RegExp) => {
      const out = await p;
      assert.equal(out.denied, true, JSON.stringify(out));
      assert.match(out.message, why);
    };
    await refused(clickRef('1'), /保存.*可能会改东西/);
    assert.equal((await clickRef('2')).ok, 'browser_click', '普通链接只是打开页面');
    await refused(clickRef('3'), /勾选框或开关/);
    await refused(clickRef('4'), /网址看起来会执行操作/);
    assert.equal((await clickRef('5')).ok, 'browser_click', '英文按整词：Orders 不是 order');
    await refused(clickRef('6'), /Save changes/);
    await refused(clickRef('7'), /勾选框或开关/);
    assert.equal((await clickRef('8')).ok, 'browser_click');
    await refused(clickRef('99'), /看不出点的是什么/);
    await refused(clickRef('9'), /删除.*可能会改东西/); // href="#" 的链接其实是按钮
    // 用户的询问规则在巡视里照样算（巡视只去掉放宽的规则）：要问的就拒绝
    await db.update(schema.bots).set({ approvalRules: [{ effect: 'ask', tool: 'browser_click', pattern: '下一页' }] }).where(eq(schema.bots.id, botId));
    await refused(clickRef('8'), /询问规则/);
    await db.update(schema.bots).set({ approvalRules: [] }).where(eq(schema.bots.id, botId));
    await refused(call('browser_type', { ref: z.string(), text: z.string() }, { ref: '1', text: '已处理' }), /不在页面上输入/);
    await refused(call('browser_press', { key: z.string() }, { key: 'Enter' }), /回车/);
    assert.equal((await call('browser_press', { key: z.string() }, { key: 'PageDown' })).ok, 'browser_press');
    // 智能模式不用问的「安全工具」里，有些会改东西：巡视里也要拒绝
    await refused(call('delegate_task', { botId: z.string(), task: z.string() }, { botId: 'bot_x', task: '把表单提交了' }), /只能查看/);
    await refused(call('publish_page', { title: z.string() }, { title: 'x' }), /只能查看/);
    await refused(call('run_routine', { id: z.string() }, { id: 'rtn_x' }), /只能查看/);
    await refused(call('mcp__shop__update_price', { sku: z.string() }, { sku: 'A' }), /可能会修改数据/);
    assert.equal((await call('browser_navigate', { url: z.string() }, { url: 'https://seller.example.com/reviews' })).ok, 'browser_navigate');
    assert.equal((await approvalsOf()).length, 0, '一张审批卡片都没有');
  });

  it('命令：只有查看类的命令能跑', async () => {
    const { patrolCheck } = await import('../src/lib/patrol.js');
    assert.equal(patrolCheck('bash', { command: 'ls -la' }, { action: 'allow', reason: '只读命令' }, new Map()), null);
    assert.match(patrolCheck('bash', { command: 'python3 fix.py' }, { action: 'allow', reason: '在云电脑里执行（不涉及删除、推送或向外发送数据）' }, new Map()) ?? '', /查看类的命令/);
    assert.match(patrolCheck('Bash', { command: 'sed -i s/a/b/ x' }, { action: 'allow', reason: '在工作目录里执行（效果不出工作目录）' }, new Map()) ?? '', /查看类的命令/);
    assert.equal(patrolCheck('mcp__notion__search', {}, { action: 'allow', reason: 'x' }, new Map()), null, '连接器的读取照常');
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
    // 「待我处理」里也有：两条都在，并算进待处理总数
    const inbox = await c.ok('GET', '/api/inbox');
    assert.deepEqual(inbox.findings.map((f: any) => f.title).sort(), ['3 条差评超过 24 小时没回复', '商品 A 库存只剩 2 件']);
    assert.equal(inbox.findings[0].botName, '助理');
    assert.equal(inbox.counts.findings, 2);
    assert.ok(inbox.counts.total >= 2);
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
    // 处理过的（去做、不用了）从「待我处理」消失，新的出现
    assert.deepEqual((await c.ok('GET', '/api/inbox')).findings.map((f: any) => f.title), ['商品 B 库存只剩 1 件']);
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
