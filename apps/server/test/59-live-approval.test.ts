/**
 * 审批配置对正在运行的任务实时生效：运行途中把模式从「每次询问」切到「智能」（或反过来），
 * 下一次工具调用就按新的来，不用等下一次运行。
 * 直接对真实的 guardTools 测：数据库里改 Bot 的配置，而传进去的 ctx.bot 还是运行开始时的旧快照。
 */
import './unit-env.js';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db, schema } from '../src/db/index.js';
import { guardTools } from '../src/agent/guard.js';
import { redis } from '../src/lib/redis.js';
import { chat, Client, mockBot, newTeam, sleep } from './helpers.js';

// guard.ts 导入时会连带建立任务队列（BullMQ）的 Redis 连接和数据库连接池：测试结束要全部断开，否则进程退不出来。
// 每一步都带超时（关闭一个已经断开的队列可能一直等），直接断开底层连接。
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
  // 导入 guard.js 连带的连接还有没找全的（BullMQ 内部）：兜底，等结果汇报完就退出，不让这个文件拖住整个套件
  setTimeout(() => process.exit(0), 500);
});

describe('审批配置实时生效', () => {
  let c: Client, botId: string, conversationId: string;
  const tools = () => ({ bash: { description: 'x', inputSchema: z.object({ command: z.string() }), execute: async ({ command }: { command: string }) => ({ ran: true, command }) } }) as any;
  const snapshot = async () => (await db.select().from(schema.bots).where(eq(schema.bots.id, botId)))[0];
  const pendingFor = async (runId: string) => (await db.select().from(schema.approvals).where(eq(schema.approvals.runId, runId))).filter((a) => a.status === 'pending');
  const ctxFor = async (runId: string, bot: any) => ({ runId, conversationId, bot, userId: bot.teamId }) as any;

  before(async () => {
    ({ c } = await newTeam('审批实时生效'));
    botId = (await mockBot(c, { approvalMode: 'ask' })).id;
    conversationId = (await chat(c, botId, '你好')).conversationId;
  });

  it('运行开始时是「每次询问」，途中切到「智能」：只读命令马上不再问', async () => {
    const stale = await snapshot(); // 运行开始时的快照：ask
    assert.equal(stale.approvalMode, 'ask');
    await c.ok('PATCH', `/api/bots/${botId}`, { approvalMode: 'smart' });
    const run = 'run_live_a';
    const out = await guardTools(await ctxFor(run, stale), tools(), []).bash.execute({ command: 'ls -la' }, {} as any);
    assert.deepEqual(out, { ran: true, command: 'ls -la' });
    assert.equal((await pendingFor(run)).length, 0, '没有产生审批');
  });

  // 删除命令现在是「先备份、可撤销」直接放行（见 policy.ts），这里用提权命令测「仍然会问」
  it('智能模式下危险的命令仍然会问（只是不再对什么都问）', async () => {
    const run = 'run_live_b';
    const pending = guardTools(await ctxFor(run, await snapshot()), tools(), []).bash.execute({ command: 'sudo apt-get install -y curl' }, {} as any);
    let apr: any;
    for (let i = 0; i < 40 && !apr; i++) { apr = (await pendingFor(run))[0]; if (!apr) await sleep(150); }
    assert.ok(apr, '提权命令要审批');
    assert.match(apr.reason, /提升权限/);
    await c.ok('POST', `/api/approvals/${apr.id}`, { decision: 'deny' });
    assert.equal((await pending).denied, true);
  });

  it('反过来：运行开始时是「智能」，途中切到「每次询问」：马上开始问', async () => {
    const stale = await snapshot(); // smart
    assert.equal(stale.approvalMode, 'smart');
    await c.ok('PATCH', `/api/bots/${botId}`, { approvalMode: 'ask' });
    const run = 'run_live_c';
    const pending = guardTools(await ctxFor(run, stale), tools(), []).bash.execute({ command: 'ls' }, {} as any);
    let apr: any;
    for (let i = 0; i < 40 && !apr; i++) { apr = (await pendingFor(run))[0]; if (!apr) await sleep(150); }
    assert.ok(apr, '切到每次询问之后，只读命令也要审批');
    assert.match(apr.reason, /每次都需要确认/);
    await c.ok('POST', `/api/approvals/${apr.id}`, { decision: 'deny' });
    assert.equal((await pending).denied, true);
  });

  it('运行途中点了「始终允许」或加了规则：当前任务马上生效', async () => {
    const stale = await snapshot(); // ask，没有规则
    await c.ok('PATCH', `/api/bots/${botId}`, { approvalRules: [{ effect: 'allow', tool: 'bash', pattern: 'ls *' }] });
    const out = await guardTools(await ctxFor('run_live_d', stale), tools(), []).bash.execute({ command: 'ls -la /workspace' }, {} as any);
    assert.equal(out.ran, true);
    assert.equal((await pendingFor('run_live_d')).length, 0);
  });

  // 临时子任务超时（abortSignal 中止）时可能正卡在审批上：不能再等 30 分钟，事后点「允许」也不能执行
  it('等审批期间任务中止：立刻收起审批，之后批准也不执行；子任务标签写在说明最前面', async () => {
    const run = 'run_live_e';
    const ac = new AbortController();
    let ran = false;
    const t = { bash: { description: 'x', inputSchema: z.object({ command: z.string() }), execute: async () => { ran = true; return { ran: true }; } } } as any;
    const ctx = { ...(await ctxFor(run, await snapshot())), abortSignal: ac.signal, approvalLabel: '子任务（workspace）：清理日志' };
    const pending = guardTools(ctx, t, []).bash.execute({ command: 'sudo rm -rf /var/log/x' }, {} as any);
    let apr: any;
    for (let i = 0; i < 40 && !apr; i++) { apr = (await pendingFor(run))[0]; if (!apr) await sleep(150); }
    assert.ok(apr, '需要审批');
    assert.match(apr.reason, /^子任务（workspace）：清理日志\n/);
    const t0 = Date.now();
    ac.abort();
    await assert.rejects(pending, /中止/);
    assert.ok(Date.now() - t0 < 3000, '中止后不再等审批');
    assert.equal(ran, false);
    const [row] = await db.select().from(schema.approvals).where(eq(schema.approvals.id, apr.id));
    assert.equal(row.status, 'expired');
    await c.req('POST', `/api/approvals/${apr.id}`, { decision: 'approve' }).catch(() => {});
    await sleep(300);
    assert.equal(ran, false, '事后批准也不执行');
  });
});
