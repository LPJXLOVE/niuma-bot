/**
 * 改动单：提单 → 审一次（可以去掉个别条目）→ 范围里的步骤对照清单复查 → 逐条回报 → 完成后授权失效 → 一键生成回滚单。
 * 直接对真实的 guardTools 和工具测（同 59-live-approval）：「当前页面」写进 Redis 的缓存里，浏览器点击用假工具代替。
 */
import './unit-env.js';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db, schema } from '../src/db/index.js';
import { guardTools } from '../src/agent/guard.js';
import { sandboxTools } from '../src/agent/tools/builtin.js';
import { redis } from '../src/lib/redis.js';
import { describeChangeSet, normalizeItems, normalizeScope, rollbackItems } from '../src/lib/change-sets.js';
import { chat, Client, mockBot, newTeam, sleep, waitRun } from './helpers.js';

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

describe('改动单：整理和预览', () => {
  it('范围只认具体的网站和连接器；条目编号 c1…，缺对象或改后的丢掉', () => {
    assert.deepEqual(normalizeScope({ kind: 'site_actions', where: 'https://seller.example.com/items' }), { kind: 'site_actions', where: 'seller.example.com' });
    assert.equal(normalizeScope({ kind: 'site_actions', where: '*' }), null);
    assert.equal(normalizeScope({ kind: 'git_push', where: 'origin' }), null);
    // 内网后台也能提单（真实测试里 localhost:8099 被拒，Bot 卡住）；公网 IP、容器的宿主机别名不收
    assert.deepEqual(normalizeScope({ kind: 'site_actions', where: 'http://localhost:8099/' }), { kind: 'site_actions', where: 'localhost' });
    assert.deepEqual(normalizeScope({ kind: 'site_actions', where: '192.168.1.20:8080' }), { kind: 'site_actions', where: '192.168.1.20' });
    assert.deepEqual(normalizeScope({ kind: 'site_actions', where: 'erp' }), { kind: 'site_actions', where: 'erp' });
    assert.equal(normalizeScope({ kind: 'site_actions', where: '8.8.8.8' }), null);
    assert.equal(normalizeScope({ kind: 'site_actions', where: 'host.docker.internal' }), null);
    const items = normalizeItems([{ target: '商品A', field: '售价', before: '99', after: '89' }, { target: '', after: '1' }, { target: '商品B', after: '' }, { target: '商品C', after: '59' }]);
    assert.deepEqual(items.map((i) => [i.id, i.target]), [['c1', '商品A'], ['c2', '商品C']]);
    const text = describeChangeSet({ title: '调价', scope: { kind: 'site_actions', where: 'seller.example.com' }, items, rollbackOf: null });
    assert.match(text, /在网站 seller\.example\.com 上改 2 条/);
    assert.match(text, /商品A · 售价：99 → 89/);
  });

  it('回滚单只包含做成功的条目，改前和改后对调', () => {
    const items = normalizeItems([{ target: 'A', field: '价', before: '1', after: '2' }, { target: 'B', before: '3', after: '4' }, { target: 'C', before: '5', after: '6' }]);
    items[0].result = 'done';
    items[1].result = 'failed';
    items[2].selected = false;
    const rb = rollbackItems({ id: 'cs_x', items } as any);
    assert.deepEqual(rb.map((i) => [i.target, i.before, i.after]), [['A', '2', '1']]);
  });
});

describe('改动单：审批、复查、回报、回滚', () => {
  let c: Client, botId: string, conversationId: string, changeSetId: string;
  const run = `run_cs_${Date.now()}`;
  const PAGE = 'https://seller.example.com/items/edit';
  const snapshot = async () => (await db.select().from(schema.bots).where(eq(schema.bots.id, botId)))[0];
  const ctx = async () => ({ runId: run, conversationId, bot: await snapshot(), userId: (await snapshot()).teamId }) as any;
  // 按坐标点击：标签里有「提交」，智能模式会问——除非落在改动单的范围里、并且对照清单是单子里的条目
  const click = async (label: string) => {
    const fake = { browser_click_xy: { description: 'x', inputSchema: z.object({ x: z.number(), y: z.number(), label: z.string() }), execute: async () => ({ clicked: label }) } } as any;
    return guardTools(await ctx(), fake, []).browser_click_xy.execute({ x: 1, y: 1, label }, {} as any);
  };
  const pending = async () => (await db.select().from(schema.approvals).where(eq(schema.approvals.runId, run))).filter((a) => a.status === 'pending');
  const nextPending = async () => {
    for (let i = 0; i < 100; i++) {
      const p = await pending();
      if (p.length) return p[0];
      await sleep(100);
    }
    throw new Error('没有等到审批');
  };

  before(async () => {
    ({ c } = await newTeam('改动单'));
    botId = (await mockBot(c, { approvalMode: 'smart' })).id;
    const r = await chat(c, botId, '你好');
    conversationId = r.conversationId;
    await waitRun(c, conversationId);
    await redis.set(`run:page:${run}`, PAGE, 'EX', 600);
  });

  it('提单后等审批；勾选不在单子里的、或一条都不勾，报错且审批保持待处理；去掉一条后批准', async () => {
    const tools = guardTools(await ctx(), sandboxTools(await ctx()), []);
    const result = tools.propose_changes.execute({
      title: '活动调价',
      scope: { kind: 'site_actions', where: 'seller.example.com' },
      items: [
        { target: '商品A', field: '售价', before: '99', after: '89' },
        { target: '商品B', field: '售价', before: '79', after: '69' },
        { target: '商品C', field: '售价', before: '59', after: '49' },
      ],
    }, {} as any) as Promise<any>;
    const a = await nextPending();
    assert.equal(a.toolName, 'propose_changes');
    assert.match(a.reason ?? '', /改动单「活动调价」：在网站 seller\.example\.com 上改 3 条/);
    assert.equal((await c.req('POST', `/api/approvals/${a.id}`, { decision: 'approve', selected: ['c9'] })).status, 400);
    assert.equal((await c.req('POST', `/api/approvals/${a.id}`, { decision: 'approve', selected: [] })).status, 400);
    assert.equal((await pending()).length, 1, '选错了审批还在');
    await c.ok('POST', `/api/approvals/${a.id}`, { decision: 'always', selected: ['c1', 'c2'] }); // 「始终允许」只算批准这一次
    const out = await result;
    changeSetId = out.changeSetId;
    assert.deepEqual(out.approved.map((i: any) => i.id), ['c1', 'c2']);
    assert.deepEqual(out.excluded, ['c3']);
    const cs = await c.ok('GET', `/api/change-sets/${changeSetId}`);
    assert.equal(cs.status, 'approved');
    assert.deepEqual(cs.items.map((i: any) => i.selected), [true, true, false]);
    assert.deepEqual((await snapshot()).alwaysAllow, [], '没有把提单工具设成始终允许');
  });

  it('范围里的步骤对照清单：批准的条目直接执行；去掉的条目改成问用户', async () => {
    assert.deepEqual(await click('提交 商品A 的新售价'), { clicked: '提交 商品A 的新售价' });
    assert.equal((await pending()).length, 0);
    const p = click('提交 商品C 的新售价');
    const a = await nextPending();
    assert.match(a.reason ?? '', /改动单复查：不在批准的条目里/);
    await c.ok('POST', `/api/approvals/${a.id}`, { decision: 'deny' });
    assert.equal(((await p) as any).denied, true);
  });

  it('逐条回报；都回报完单子就完成，之后范围授权不再生效', async () => {
    const tools = guardTools(await ctx(), sandboxTools(await ctx()), []);
    const r1: any = await tools.report_changes.execute({ changeSetId, results: [{ id: 'c1', status: 'done' }, { id: 'c3', status: 'done' }] }, {} as any);
    assert.deepEqual([r1.done, r1.remaining, r1.unknown, r1.status], [1, ['c2'], ['c3'], 'approved']);
    const r2: any = await tools.report_changes.execute({ changeSetId, results: [{ id: 'c2', status: 'failed', error: '页面报错' }] }, {} as any);
    assert.equal(r2.status, 'done');
    // 单子完成了：同样是改「商品B」，不再按改动单放行，照常问
    const p = click('提交 商品B 的新售价');
    const a = await nextPending();
    assert.doesNotMatch(a.reason ?? '', /改动单/);
    await c.ok('POST', `/api/approvals/${a.id}`, { decision: 'deny' });
    await p;
    assert.match(((await tools.report_changes.execute({ changeSetId, results: [{ id: 'c1', status: 'done' }] }, {} as any)) as any).error, /已经完成/);
  });

  it('一键回滚：只回滚做成功的那条，开始执行；同一张单子不能同时有两张回滚单', async () => {
    const r = await c.ok('POST', `/api/change-sets/${changeSetId}/rollback`);
    assert.equal(r.items, 1);
    const rb = await c.ok('GET', `/api/change-sets/${r.rollbackId}`);
    assert.deepEqual([rb.status, rb.rollbackOf, rb.items[0].target, rb.items[0].before, rb.items[0].after], ['approved', changeSetId, '商品A', '89', '99']);
    assert.equal((await c.req('POST', `/api/change-sets/${changeSetId}/rollback`)).status, 409);
    const original = await c.ok('GET', `/api/change-sets/${changeSetId}`);
    assert.deepEqual(original.rollbacks.map((x: any) => x.id), [r.rollbackId]);
    const d = await waitRun(c, conversationId);
    assert.ok(d.messages.some((m: any) => /【回滚单 /.test(JSON.stringify(m.content))), '回滚说明作为用户消息交给了 Bot');
  });

  it('内网后台：范围写 localhost，在 localhost 页面上照样按清单复查', async () => {
    const run2 = `run_cs_lan_${Date.now()}`;
    await redis.set(`run:page:${run2}`, 'http://localhost:8099/edit/A', 'EX', 600);
    const ctx2 = async () => ({ ...(await ctx()), runId: run2 });
    const tools = guardTools(await ctx2(), sandboxTools(await ctx2()), []);
    const result = tools.propose_changes.execute({ title: '内网改价', scope: { kind: 'site_actions', where: 'localhost:8099' }, items: [{ target: '商品A', field: '售价', before: '99', after: '89' }] }, {} as any) as Promise<any>;
    let a: any;
    for (let i = 0; i < 100 && !a; i++) {
      a = (await db.select().from(schema.approvals).where(eq(schema.approvals.runId, run2))).find((x) => x.status === 'pending');
      if (!a) await sleep(100);
    }
    assert.match(a.reason ?? '', /在网站 localhost 上改 1 条/);
    await c.ok('POST', `/api/approvals/${a.id}`, { decision: 'approve' });
    assert.ok((await result).changeSetId);
    const fake = { browser_click_xy: { description: 'x', inputSchema: z.object({ x: z.number(), y: z.number(), label: z.string() }), execute: async () => ({ clicked: true }) } } as any;
    assert.deepEqual(await guardTools(await ctx2(), fake, []).browser_click_xy.execute({ x: 1, y: 1, label: '提交 商品A 的新售价' }, {} as any), { clicked: true }, '清单里的直接做');
  });

  it('别的团队看不到也回滚不了', async () => {
    const { c: other } = await newTeam('改动单·别的团队');
    assert.equal((await other.req('GET', `/api/change-sets/${changeSetId}`)).status, 404);
    assert.equal((await other.req('POST', `/api/change-sets/${changeSetId}/rollback`)).status, 404);
  });
});
