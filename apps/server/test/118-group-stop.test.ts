import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { Client, mockBot, newTeam, sleep } from './helpers.js';

/**
 * 群聊「停止」要真的停下：
 * - 被连带停止的并行子任务不再把派活的 Bot 叫醒（之前只有单个委派有这条保护）
 * - 打断一个 Bot 时，连带停掉它派出去、还没回来的并行子任务；别的 Bot 派的不动
 * - 群聊「全部停止」：停掉所有发言和并行子任务，丢掉 Bot 之间排队的交接
 */

const textOf = (m: any) => (typeof m.content.content === 'string' ? m.content.content : (m.content.content ?? []).filter((p: any) => p.type === 'text').map((p: any) => p.text).join(''));

async function settle(c: Client, convId: string, ms = 60_000) {
  const end = Date.now() + ms;
  let quiet = 0;
  while (Date.now() < end) {
    const d = await c.ok('GET', `/api/conversations/${convId}`);
    quiet = d.activeRun ? 0 : quiet + 1;
    if (quiet >= 6) return d;
    await sleep(500);
  }
  throw new Error('群聊没有安静下来');
}

/** 等这个群最新一次并行分派的子任务全部停在「等审批」 */
async function waitFanoutPending(c: Client, group: string, askerBotId: string) {
  for (let i = 0; i < 120; i++) {
    const { fanouts } = await c.ok('GET', `/api/groups/${group}/board`);
    const f = fanouts.find((x: any) => x.askerBotId === askerBotId && !x.completedAt);
    if (f && f.tasks.every((t: any) => t.runId)) {
      const threads = await Promise.all(f.tasks.map((t: any) => c.ok('GET', `/api/conversations/${t.threadId}`)));
      if (threads.every((t: any) => t.pendingApprovals?.length)) return f;
    }
    await sleep(400);
  }
  throw new Error('并行子任务没有停在等审批');
}

async function waitApproval(c: Client, convId: string) {
  for (let i = 0; i < 120; i++) {
    const d = await c.ok('GET', `/api/conversations/${convId}`);
    if (d.pendingApprovals.length) return d;
    await sleep(400);
  }
  throw new Error('没等到审批');
}

async function threadRunStatus(c: Client, threadId: string) {
  const t = await c.ok('GET', `/api/conversations/${threadId}`);
  return { active: !!t.activeRun, pending: t.pendingApprovals?.length ?? 0 };
}

describe('群聊停止：说停就停', () => {
  let c: Client, boss: string, jia: string, yi: string, bing: string;
  before(async () => {
    ({ c } = await newTeam('群聊停止测试'));
    boss = (await mockBot(c, { name: '协调者', approvalMode: 'auto' })).id;
    // 阿甲、阿乙需要审批：子任务跑到命令就停在「等审批」，模拟还在做
    jia = (await mockBot(c, { name: '阿甲' })).id;
    yi = (await mockBot(c, { name: '阿乙' })).id;
    bing = (await mockBot(c, { name: '阿丙', approvalMode: 'auto' })).id;
  });

  it('停掉并行子任务后，派活的 Bot 不会被叫醒去汇总', async () => {
    const group = (await c.ok('POST', '/api/groups', { title: '停子任务', botIds: [boss, jia, yi] })).id;
    await c.ok('POST', '/api/chat', { conversationId: group, text: '并行 阿甲：运行命令一；阿乙：运行命令二' });
    const f = await waitFanoutPending(c, group, boss);
    const before = (await settle(c, group)).messages.length;

    const r = await c.ok('POST', `/api/conversations/${group}/stop-delegations`);
    assert.equal(r.stoppedDelegations, 2);

    const d = await settle(c, group);
    const after = d.messages.slice(before);
    assert.ok(!after.some((m: any) => textOf(m).startsWith('【成员回复')), '停止后不该把子任务结果发回群里');
    assert.ok(!after.some((m: any) => /汇总完成/.test(textOf(m))), '派活的 Bot 不该被叫醒');
    // 并行任务本身要收尾：标记结束、看板上不再显示进行中
    const board = await c.ok('GET', `/api/groups/${group}/board`);
    const fo = board.fanouts.find((x: any) => x.id === f.id);
    assert.ok(fo.completedAt, '并行任务应标记为结束');
    assert.ok(fo.tasks.every((t: any) => t.status !== 'running'));
    const tasks = board.board.tasks.filter((t: any) => fo.tasks.some((x: any) => x.boardTaskId === t.id));
    assert.ok(tasks.every((t: any) => t.status !== 'doing'), '看板任务不应停在进行中');
  });

  it('逐个手动停掉全部子任务：派活的 Bot 不会被叫醒；只停一项时其他结果照常汇总', async () => {
    const group = (await c.ok('POST', '/api/groups', { title: '逐个停', botIds: [boss, jia, yi] })).id;
    await c.ok('POST', '/api/chat', { conversationId: group, text: '并行 阿甲：运行命令一；阿乙：运行命令二' });
    const f = await waitFanoutPending(c, group, boss);
    let before = (await settle(c, group)).messages.length;
    for (const t of f.tasks) await c.ok('POST', `/api/runs/${t.runId}/cancel`);
    let d = await settle(c, group);
    assert.ok(!d.messages.slice(before).some((m: any) => textOf(m).startsWith('【成员回复') || /汇总完成/.test(textOf(m))), '全部手动停掉后不该叫醒派活的 Bot');
    assert.ok((await c.ok('GET', `/api/groups/${group}/board`)).fanouts.find((x: any) => x.id === f.id).completedAt);

    // 只停阿甲，批准阿乙：阿乙做完后照常汇总，阿甲标注为被停止
    await c.ok('POST', '/api/chat', { conversationId: group, text: '并行 阿甲：运行命令三；阿乙：运行命令四' });
    const f2 = await waitFanoutPending(c, group, boss);
    before = (await settle(c, group)).messages.length;
    await c.ok('POST', `/api/runs/${f2.tasks[0].runId}/cancel`);
    const yiThread = await c.ok('GET', `/api/conversations/${f2.tasks[1].threadId}`);
    await c.ok('POST', `/api/approvals/${yiThread.pendingApprovals[0].id}`, { decision: 'approve' });
    for (let i = 0; i < 60; i++) {
      d = await settle(c, group);
      if (d.messages.slice(before).some((m: any) => /汇总完成/.test(textOf(m)))) break;
      await sleep(500);
    }
    const reply = d.messages.slice(before).find((m: any) => textOf(m).startsWith('【成员回复'));
    assert.ok(reply, '还有正常完成的子任务时，照常汇总');
    assert.match(textOf(reply), /### 阿甲（已被用户停止）/);
    assert.ok(d.messages.slice(before).some((m: any) => /汇总完成/.test(textOf(m))));
  });

  it('打断一个 Bot：连带停掉它派出去的并行子任务，别人派的不动', async () => {
    const group = (await c.ok('POST', '/api/groups', { title: '打断', botIds: [boss, jia, yi, bing] })).id;
    // 协调者派给阿甲，阿丙派给阿乙
    await c.ok('POST', '/api/chat', { conversationId: group, text: '并行 阿甲：运行命令一' });
    const fBoss = await waitFanoutPending(c, group, boss);
    await settle(c, group);
    await c.ok('POST', '/api/chat', { conversationId: group, text: '@阿丙 并行 阿乙：运行命令二' });
    const fBing = await waitFanoutPending(c, group, bing);
    await settle(c, group);

    // 协调者正在发言（命令等审批）时被打断
    await c.ok('PATCH', `/api/bots/${boss}`, { approvalMode: 'ask' });
    await c.ok('POST', '/api/chat', { conversationId: group, text: '@协调者 运行命令' });
    await waitApproval(c, group);
    const r = await c.ok('POST', '/api/chat', { conversationId: group, text: '@协调者 改主意了', interrupt: true });
    assert.equal(r.interrupted, true);
    await settle(c, group);
    await c.ok('PATCH', `/api/bots/${boss}`, { approvalMode: 'auto' });

    const jiaThread = await threadRunStatus(c, fBoss.tasks[0].threadId);
    assert.equal(jiaThread.active, false, '协调者派出去的子任务应被停掉');
    const yiThread = await threadRunStatus(c, fBing.tasks[0].threadId);
    assert.equal(yiThread.pending, 1, '阿丙派出去的子任务不受影响，仍在等审批');

    const d = await c.ok('GET', `/api/conversations/${group}`);
    assert.ok(!d.messages.some((m: any) => textOf(m).startsWith('【成员回复：协调者')), '被打断后不该收到旧子任务的结果');
  });

  it('全部停止：停掉所有发言和并行子任务，排队的交接不再继续', async () => {
    const group = (await c.ok('POST', '/api/groups', { title: '全部停止', botIds: [boss, jia, yi] })).id;
    // 阿乙在做并行子任务
    await c.ok('POST', '/api/chat', { conversationId: group, text: '并行 阿乙：运行命令二' });
    const f = await waitFanoutPending(c, group, boss);
    await settle(c, group);
    // 阿甲在群里发言（等审批），协调者要把话头交给忙着的阿甲：交接进入排队
    await c.ok('POST', '/api/chat', { conversationId: group, text: '@阿甲 运行命令' });
    await waitApproval(c, group);
    await c.ok('POST', '/api/chat', { conversationId: group, text: '@协调者 交给 阿甲：顺便写个总结' });
    for (let i = 0; i < 40; i++) {
      const d = await c.ok('GET', `/api/conversations/${group}`);
      if ((d.activeRuns ?? []).every((x: any) => x.botId !== boss)) break;
      await sleep(300);
    }
    const before = (await c.ok('GET', `/api/conversations/${group}`)).messages.length;

    const r = await c.ok('POST', `/api/groups/${group}/stop`);
    assert.ok(r.stoppedRuns >= 1);
    assert.ok(r.stoppedDelegations >= 1);

    const d = await settle(c, group);
    const after = d.messages.slice(before);
    assert.ok(!after.some((m: any) => /交接：协调者 → 阿甲/.test(textOf(m))), '排队的交接不该在停止后继续');
    assert.ok(!after.some((m: any) => m.role === 'assistant' && m.authorBotId === jia && !/已停止/.test(textOf(m))), '阿甲不该再发言');
    assert.ok(!after.some((m: any) => /汇总完成/.test(textOf(m))), '协调者不该被叫醒');
    assert.equal((await threadRunStatus(c, f.tasks[0].threadId)).active, false, '并行子任务应被停掉');

    const { c: other } = await newTeam('停止隔离');
    assert.equal((await other.post(`/api/groups/${group}/stop`)).status, 404);
  });
});
