import './unit-env.js';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { autoRetryKey, classifyFailure, planRecovery, unsafeInflightTools } from '../src/lib/auto-recover.js';
import { inflightToolsKey } from '../src/lib/events.js';
import { redis } from '../src/lib/redis.js';
import { MOCK_LLM } from './env.js';
import { Client, mockBot, newTeam, sleep } from './helpers.js';

// 直接调用了用到 Redis / 数据库的函数：测试结束时断开，不然进程退不出去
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

/**
 * 失败后自救：无人值守的运行（群聊、并行子任务、定时任务、流水线）遇到临时故障，自动从断点继续一次；
 * 额度用完、配置错误、或中断时有「可能已经执行」的改动类操作，不自动重试，照旧交给用户。
 */

describe('失败分类', () => {
  it('按错误信息分成临时故障 / 步数用完 / 额度用完 / 其他', () => {
    const cases: [string, ReturnType<typeof classifyFailure>][] = [
      ['执行进程中断，请检查已完成的工作后重试', 'transient'],
      ['Failed after 3 attempts. Last error: AI_APICallError: Gateway Time-out', 'transient'],
      ['Failed after 3 attempts. Last error: AI_APICallError: Cannot connect to API: connect ECONNREFUSED', 'transient'],
      ['Network error: 安全连接建立失败：可能被防火墙或代理拦截了 HTTPS 流量（Client network socket disconnected）', 'transient'],
      ['Failed to process successful response', 'transient'],
      ['ACP 进程已退出（退出码 1）', 'transient'],
      ['The server is overloaded, please try again later', 'transient'],
      ["You've hit your 5-hour limit · resets 4am (America/Los_Angeles)", 'quota'],
      ['Your AI credits balance is too low to continue.', 'quota'],
      ['子任务已达到 30 步上限，尚未完成', 'step_limit'],
      ["Invalid 'input[3].name': string does not match pattern. Expected a string that matches", 'other'],
      ['这一步的请求预计约 300000 token，压缩工具输出、省略较早的对话、截短最新的工具结果之后仍超过模型窗口 200000。', 'other'],
      ['Bot 已被删除', 'other'],
      ['', 'other'],
    ];
    for (const [err, kind] of cases) assert.equal(classifyFailure(err), kind, err);
  });

  it('找出发出去但没拿到结果的改动类工具调用；只读工具不算', () => {
    const call = (id: string, toolName: string) => ({ role: 'assistant', content: { role: 'assistant', content: [{ type: 'tool-call', toolCallId: id, toolName, input: {} }] } });
    const result = (id: string, toolName: string) => ({ role: 'tool', content: { role: 'tool', content: [{ type: 'tool-result', toolCallId: id, toolName, output: { type: 'text', value: 'ok' } }] } });
    assert.deepEqual(unsafeInflightTools([call('a', 'bash'), result('a', 'bash')] as any), [], '拿到结果的不算');
    assert.deepEqual(unsafeInflightTools([call('b', 'bash')] as any), ['bash'], '命令没拿到结果');
    assert.deepEqual(unsafeInflightTools([call('c', 'web_search'), call('d', 'read_file')] as any), [], '只读工具没拿到结果也没关系');
    assert.deepEqual(unsafeInflightTools([call('e', 'publish_page')] as any), ['publish_page'], '不用审批但会改东西的工具照样算');
    assert.deepEqual(unsafeInflightTools([call('f', 'mcp__Wiki__create_page'), call('g', 'browser_snapshot')] as any), ['mcp__Wiki__create_page']);
  });

  it('进程中途退出时还在执行的改动类操作（只在「执行中」登记里）挡住自动重试；只读的不挡', async () => {
    const id = `run_test_${Date.now()}`;
    const run = { id, trigger: 'routine', fanoutId: null } as any;
    const err = '执行进程中断，请检查已完成的工作后重试';
    try {
      await redis.hset(inflightToolsKey(id), 'c1', 'web_search');
      assert.equal((await planRecovery(run, undefined, err)).retry, true, '只读的在执行中：可以接着做');
      await redis.hset(inflightToolsKey(id), 'c2', 'bash');
      const plan = await planRecovery(run, undefined, err);
      assert.equal(plan.retry, false, '命令可能已经执行：交给用户');
      assert.match((plan as any).reason, /bash/);
      await redis.del(inflightToolsKey(id));
      await redis.set(autoRetryKey(id), 'run_prev');
      assert.equal((await planRecovery(run, undefined, err)).retry, false, '已经是自动重试出来的：不再重试');
      assert.equal((await planRecovery({ ...run, id: `${id}_x`, trigger: 'user' }, { kind: 'direct' } as any, err)).retry, false, '用户在场的单聊不重试');
    } finally {
      await redis.del(inflightToolsKey(id), autoRetryKey(id));
    }
  });
});

const textOf = (m: any) => (typeof m.content.content === 'string' ? m.content.content : (m.content.content ?? []).filter((p: any) => p.type === 'text').map((p: any) => p.text).join(''));

async function settle(c: Client, convId: string, ms = 90_000) {
  const end = Date.now() + ms;
  let quiet = 0;
  while (Date.now() < end) {
    const d = await c.ok('GET', `/api/conversations/${convId}`);
    quiet = d.activeRun ? 0 : quiet + 1;
    if (quiet >= 6) return d;
    await sleep(500);
  }
  throw new Error('对话没有安静下来');
}

describe('进程中断后的恢复', () => {
  it('执行到一半的那一步里有改动类操作（没写进记录，只在「执行中」登记里）：不从头重新执行，按失败处理且不自动重试', async () => {
    const { c } = await newTeam('中断恢复');
    const bot = await mockBot(c, { name: '中断', approvalMode: 'auto' });
    const r = await c.ok('POST', '/api/chat', { botId: bot.id, text: '你好' });
    await settle(c, r.conversationId);
    const { db, schema } = await import('../src/db/index.js');
    const { eq } = await import('drizzle-orm');
    const { interruptStalledRun } = await import('../src/agent/run-recovery.js');
    // 一次定时任务正在执行命令时进程退出：这一步还没做完，对话记录里没有任何工具调用
    const runId = `run_crash_${Date.now()}`;
    await db.insert(schema.runs).values({ id: runId, teamId: bot.teamId, conversationId: r.conversationId, botId: bot.id, trigger: 'routine', status: 'running' });
    await redis.hset(inflightToolsKey(runId), 'call_1', 'bash');
    try {
      assert.equal(await interruptStalledRun(runId), true);
      const [after] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));
      assert.equal(after.status, 'failed', '不能当成没有副作用从头再跑一遍');
      const d = await c.ok('GET', `/api/conversations/${r.conversationId}`);
      assert.equal(d.messages.filter((m: any) => textOf(m).startsWith('【自动重试】')).length, 0, '命令可能已经执行：不自动重试');
      const notes = (await c.ok<any[]>('GET', '/api/notifications')).filter((n) => n.runId === runId && n.kind === 'failed');
      assert.equal(notes.length, 1, '中断导致的失败也要通知用户');
      assert.match(notes[0].body ?? '', /「bash」可能已经执行/, '写清为什么没有自动重试');
    } finally {
      await redis.del(inflightToolsKey(runId));
    }
  });
});

describe('失败后自动重试一次', () => {
  let c: Client, provider: string;
  const bot = async (name: string, modelId: string) =>
    (await c.ok<{ id: string }>('POST', '/api/bots', { name, providerId: provider, modelId, approvalMode: 'auto' })).id;
  const failedNotes = async (convId: string) =>
    (await c.ok<any[]>('GET', '/api/notifications')).filter((n) => n.conversationId === convId && n.kind === 'failed');

  before(async () => {
    ({ c } = await newTeam('自动重试'));
    provider = (await c.ok<{ id: string }>('POST', '/api/providers', {
      name: 'Mock', kind: 'openai-compatible', baseUrl: MOCK_LLM, apiKey: 'sk-test',
      models: ['mock-1', 'mock-outage-a', 'mock-outage-forever-a'],
    })).id;
  });

  it('群聊里临时故障：自动从断点继续，成功后不发失败通知', async () => {
    const b = await bot('临时故障', 'mock-outage-a');
    const group = (await c.ok('POST', '/api/groups', { title: '自动重试', botIds: [b, await bot('旁观者', 'mock-1')] })).id;
    await c.ok('POST', '/api/chat', { conversationId: group, text: '你好' });
    const d = await settle(c, group);
    const retry = d.messages.filter((m: any) => textOf(m).startsWith('【自动重试】'));
    assert.equal(retry.length, 1, '自动重试一次');
    assert.match(textOf(retry[0]), /从断点继续/);
    assert.match(textOf(retry[0]), /你好/, '带上原任务');
    assert.ok(d.messages.at(-1).role === 'assistant' && textOf(d.messages.at(-1)).length > 0, '重试后给出了回复');
    assert.equal((await failedNotes(group)).length, 0, '自救成功就不打扰用户');
  });

  it('一直失败：只自动重试一次，然后照旧通知用户', async () => {
    const b = await bot('一直故障', 'mock-outage-forever-a');
    const group = (await c.ok('POST', '/api/groups', { title: '一直失败', botIds: [b, await bot('旁观者2', 'mock-1')] })).id;
    await c.ok('POST', '/api/chat', { conversationId: group, text: '你好' });
    let d = await settle(c, group);
    await sleep(2000);
    d = await settle(c, group);
    assert.equal(d.messages.filter((m: any) => textOf(m).startsWith('【自动重试】')).length, 1, '只重试一次');
    const notes = await failedNotes(group);
    assert.equal(notes.length, 1, '最后失败时通知一次');
    assert.match(notes[0].body ?? '', /已自动重试/, '通知里说明已经自动重试过');
  });

  it('并行子任务临时故障：子任务自动重试，派活的 Bot 拿到完整结果', async () => {
    const boss = await bot('派活的', 'mock-1');
    const flaky = await bot('阿甲', 'mock-outage-a');
    const ok = await bot('阿乙', 'mock-1');
    const group = (await c.ok('POST', '/api/groups', { title: '并行重试', botIds: [boss, flaky, ok] })).id;
    await c.ok('POST', '/api/chat', { conversationId: group, text: '并行 阿甲：调研甲公司；阿乙：调研乙公司' });
    let d: any;
    for (let i = 0; i < 60; i++) {
      d = await settle(c, group);
      if (d.messages.some((m: any) => /汇总完成/.test(textOf(m)))) break;
      await sleep(500);
    }
    const reply = d.messages.find((m: any) => textOf(m).startsWith('【成员回复'));
    assert.ok(reply, '结果汇总回群里');
    assert.doesNotMatch(textOf(reply), /（失败）/, '重试成功后不再是失败结果');
    const board = await c.ok('GET', `/api/groups/${group}/board`);
    const f = board.fanouts[0];
    assert.ok(f.completedAt);
    assert.ok(f.tasks.every((t: any) => t.status === 'done'), '两项都完成');
    const thread = await c.ok('GET', `/api/conversations/${f.tasks.find((t: any) => t.botId === flaky).threadId}`);
    assert.equal(thread.messages.filter((m: any) => textOf(m).startsWith('【自动重试】')).length, 1, '子任务自己重试了一次');
  });

  it('用户在场的单聊：不自动重试（第一版只管无人值守的运行）', async () => {
    const b = await bot('单聊故障', 'mock-outage-a');
    const r = await c.ok('POST', '/api/chat', { botId: b, text: '你好' });
    const d = await settle(c, r.conversationId);
    assert.equal(d.messages.filter((m: any) => textOf(m).startsWith('【自动重试】')).length, 0);
    assert.equal((await failedNotes(r.conversationId)).length, 1);
  });
});
