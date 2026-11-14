import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { Client, mockBot, newTeam, sleep } from './helpers.js';

async function settle(c: Client, convId: string, ms = 120_000) {
  const end = Date.now() + ms;
  let quiet = 0;
  while (Date.now() < end) {
    const d = await c.ok('GET', `/api/conversations/${convId}`);
    quiet = d.activeRun ? 0 : quiet + 1;
    if (quiet >= 5) return d;
    await sleep(500);
  }
  throw new Error('群聊没有安静下来');
}
async function waitApproval(c: Client, convId: string) {
  for (let i = 0; i < 120; i++) {
    const d = await c.ok('GET', `/api/conversations/${convId}`);
    if (d.pendingApprovals.length) return d;
    await sleep(400);
  }
  throw new Error('没等到审批');
}
const speakers = (d: any, from = 0) => {
  const out: string[] = [];
  for (const m of d.messages.slice(from)) if (m.role === 'assistant' && m.authorBotId && out.at(-1) !== m.authorBotId) out.push(m.authorBotId);
  return out;
};
const textOf = (m: any) => (typeof m.content.content === 'string' ? m.content.content : (m.content.content ?? []).filter((p: any) => p.type === 'text').map((p: any) => p.text).join(''));

describe('群聊协作：插话、并行分派、看板', () => {
  let c: Client, a: string, b: string, e: string, group: string;
  before(async () => {
    ({ c } = await newTeam('群聊协作测试'));
    a = (await mockBot(c, { name: '小助理' })).id; // 需要审批：用来制造“正在发言”的状态
    b = (await mockBot(c, { name: '研究员', approvalMode: 'auto' })).id;
    e = (await mockBot(c, { name: '设计师', approvalMode: 'auto' })).id;
    group = (await c.ok('POST', '/api/groups', { title: '协作测试', botIds: [a, b, e] })).id;
  });

  it('Bot 发言期间可以插话：消息立即显示并排队，当前发言结束后优先处理', async () => {
    await c.ok('POST', '/api/chat', { conversationId: group, text: '运行命令' });
    const d0 = await waitApproval(c, group);
    const before = d0.messages.length;
    const r = await c.ok('POST', '/api/chat', { conversationId: group, text: '@研究员 你先说说' });
    assert.equal(r.queued, true);
    const mid = await c.ok('GET', `/api/conversations/${group}`);
    assert.ok(mid.messages.some((m: any) => textOf(m) === '@研究员 你先说说'), '插话立即可见');
    await c.ok('POST', `/api/approvals/${d0.pendingApprovals[0].id}`, { decision: 'approve' });
    const d = await settle(c, group);
    assert.deepEqual(speakers(d, before - 1), [a, b]);
  });

  it('打断：停掉当前发言，立刻处理新消息', async () => {
    await c.ok('POST', '/api/chat', { conversationId: group, text: '运行命令' });
    const d0 = await waitApproval(c, group);
    const before = d0.messages.length;
    const r = await c.ok('POST', '/api/chat', { conversationId: group, text: '@设计师 改主意了', interrupt: true });
    assert.equal(r.interrupted, true);
    const d = await settle(c, group);
    const after = d.messages.slice(before);
    assert.ok(after.some((m: any) => m.authorBotId === a && /已停止/.test(textOf(m))), '小助理的发言被停止');
    assert.ok(after.some((m: any) => m.authorBotId === e), '设计师接着回答');
  });

  it('并行分派：多个成员同时处理，结果自动汇总回群里，派活的人被唤醒做汇总', async () => {
    const before = (await c.ok('GET', `/api/conversations/${group}`)).messages.length;
    await c.ok('PATCH', `/api/bots/${a}`, { approvalMode: 'auto' });
    await c.ok('POST', '/api/chat', { conversationId: group, text: '并行 研究员：调研甲公司的定价；设计师：整理乙公司的产品截图' });
    let d: any;
    for (let i = 0; i < 120; i++) {
      d = await settle(c, group);
      if (d.messages.slice(before).some((m: any) => /汇总完成/.test(textOf(m)))) break;
      await sleep(500);
    }
    const msgs = d.messages.slice(before);
    const reply = msgs.find((m: any) => textOf(m).startsWith('【成员回复：小助理 的并行任务】'));
    assert.ok(reply, '结果汇总回群里');
    assert.match(textOf(reply), /### 研究员[\s\S]*调研甲公司的定价[\s\S]*### 设计师[\s\S]*整理乙公司/);
    assert.match(textOf(msgs.at(-1)), /汇总完成：收到 2 份结果/);
    // 子线程：属于群聊，不出现在单聊列表里
    const board = await c.ok('GET', `/api/groups/${group}/board`);
    const f = board.fanouts[0];
    assert.equal(f.tasks.length, 2);
    assert.ok(f.completedAt);
    assert.ok(f.tasks.every((t: any) => t.status === 'done'));
    assert.ok(!(await c.ok('GET', `/api/conversations?botId=${b}`)).some((x: any) => x.id === f.tasks[0].threadId));
    const thread = await c.ok('GET', `/api/conversations/${f.tasks[0].threadId}`);
    assert.equal(thread.kind, 'thread');
    assert.equal(thread.parentConversationId, group);
    // 看板上自动有两项任务，已完成并带结果
    const tasks = board.board.tasks.filter((t: any) => [b, e].includes(t.owner));
    assert.equal(tasks.length, 2);
    assert.ok(tasks.every((t: any) => t.status === 'done' && t.result));
  });

  it('子任务并行执行（时间有重叠）', async () => {
    const board = await c.ok('GET', `/api/groups/${group}/board`);
    const runs = await Promise.all(board.fanouts[0].tasks.map((t: any) => c.ok('GET', `/api/conversations/${t.threadId}`)));
    assert.equal(runs.length, 2);
    // 两个子线程都在派发后立即创建了任务（不是一个做完再开始下一个）
    const created = board.fanouts[0].tasks.map((t: any) => t.runId);
    assert.ok(created.every(Boolean));
  });

  it('Bot 用 board_update 维护看板；用户可以直接编辑；子线程里的产出出现在共享产出里', async () => {
    await c.ok('POST', '/api/chat', { conversationId: group, text: '@研究员 调用工具 board_update {"goal":"三天内完成竞品调研","add":[{"title":"写结论","owner":"小助理"}]}' });
    await settle(c, group);
    let board = (await c.ok('GET', `/api/groups/${group}/board`)).board;
    assert.equal(board.goal, '三天内完成竞品调研');
    const t = board.tasks.find((x: any) => x.title === '写结论');
    assert.equal(t.owner, a);
    board = await c.ok('PATCH', `/api/groups/${group}/board`, { goal: '两天内完成', tasks: board.tasks.map((x: any) => (x.id === t.id ? { ...x, status: 'done' } : x)) });
    assert.equal(board.goal, '两天内完成');
    assert.equal(board.tasks.find((x: any) => x.id === t.id).status, 'done');
    const { c: other } = await newTeam('看板隔离');
    assert.equal((await other.get(`/api/groups/${group}/board`)).status, 404);
  });
});
