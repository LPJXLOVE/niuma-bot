import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { chat, Client, mockBot, newTeam, sleep, waitRun } from './helpers.js';

const text = (m: any) => {
  const c = m.content.content;
  if (typeof c === 'string') return c;
  return c.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('') || JSON.stringify(c);
};
const users = (d: any) => d.messages.filter((m: any) => m.role === 'user').map(text);
async function until(c: Client, id: string, ok: (d: any) => boolean, ms = 30_000) {
  const end = Date.now() + ms;
  let d: any;
  while (Date.now() < end) {
    d = await c.ok<any>('GET', `/api/conversations/${id}`);
    if (ok(d)) return d;
    await sleep(300);
  }
  return d;
}
const toolOut = (d: any, name: string) => {
  for (const m of d.messages) if (m.role === 'tool') for (const p of m.content.content) if (p.toolName === name) return p.output.value;
  return null;
};

describe('Bot 协作：一次只做一件事、连带停止、等待有截止时间', () => {
  it('同一时间只做一件事：第二个任务排队，第一个做完才开始', async () => {
    const { c } = await newTeam('一次一件事');
    const bot = (await mockBot(c, { approvalMode: 'auto' })).id;
    await c.ok('PATCH', `/api/bots/${bot}`, { agentConfig: { oneAtATime: true } });
    const a = await chat(c, bot, '慢慢做');
    await sleep(400);
    const b = await chat(c, bot, '第二件事');
    // A 在做的时候，B 还在排队
    await sleep(1000);
    const mid = await c.ok<any>('GET', `/api/conversations/${b.conversationId}`);
    assert.equal(mid.activeRun?.status, 'queued');
    const da = await waitRun(c, a.conversationId);
    const db = await waitRun(c, b.conversationId);
    assert.match(text(db.messages.at(-1)), /收到：第二件事/);
    // B 的回复在 A 做完之后
    assert.ok(new Date(db.messages.at(-1).createdAt) >= new Date(da.messages.at(-1).createdAt));
  });

  it('停止主任务：连带停止它派出去的任务，且不会把主 Bot 再唤醒', async () => {
    const { c } = await newTeam('连带停止');
    const boss = (await mockBot(c, { approvalMode: 'auto' })).id;
    const worker = (await mockBot(c, { approvalMode: 'auto', name: '慢工' })).id;
    // 主 Bot 先派活，再自己慢慢做（这时停止它）
    const r = await chat(c, boss, `委派给 ${worker}：慢慢做`);
    const d1 = await until(c, r.conversationId, (d) => !!toolOut(d, 'delegate_task'));
    const child = toolOut(d1, 'delegate_task');
    const r2 = await chat(c, boss, '慢慢做', r.conversationId);
    await sleep(300);
    const run2 = (await c.ok<any>('GET', `/api/conversations/${r.conversationId}`)).activeRun;
    const res = await c.ok<any>('POST', `/api/runs/${run2?.id ?? r2.runId}/cancel`);
    assert.ok(res.stoppedDelegations >= 1, JSON.stringify(res));
    const cd = await until(c, child.conversationId, (d) => !d.activeRun);
    assert.match(JSON.stringify(cd.messages), /任务已停止/);
    // 等一会：主对话不会收到「委派任务已停止」再被唤醒
    await sleep(2500);
    const pd = await waitRun(c, r.conversationId);
    assert.ok(!users(pd).some((t: string) => /委派结果/.test(t)), users(pd).join(' | '));
  });

  it('主 Bot 已停下、派出去的还在做：「全部停止」', async () => {
    const { c } = await newTeam('全部停止');
    const boss = (await mockBot(c, { approvalMode: 'auto' })).id;
    const worker = (await mockBot(c, { approvalMode: 'auto' })).id;
    const r = await chat(c, boss, `委派给 ${worker}：慢慢做`);
    const d = await until(c, r.conversationId, (x) => !x.activeRun && (x.activeDelegations?.length ?? 0) > 0);
    assert.equal(d.activeDelegations.length, 1);
    const res = await c.ok<any>('POST', `/api/conversations/${r.conversationId}/stop-delegations`);
    assert.equal(res.stoppedDelegations, 1);
    const after = await until(c, r.conversationId, (x) => !x.activeDelegations?.length);
    assert.equal(after.activeDelegations.length, 0);
  });

  it('超过等待时间：先报告进展，最后结果照常送回', async () => {
    const { c } = await newTeam('截止时间');
    const boss = (await mockBot(c, { approvalMode: 'auto' })).id;
    const worker = (await mockBot(c, { approvalMode: 'auto', name: '拖延者' })).id;
    // 测试里「一分钟」= 400ms；子任务要 3.5 秒
    const r = await chat(c, boss, `委派给 ${worker} 限时 1：慢慢做`);
    const d = await until(c, r.conversationId, (x) => users(x).some((t: string) => /委派结果/.test(t)) && !x.activeRun, 40_000);
    const u = users(d);
    const pi = u.findIndex((t: string) => /^【委派进度：拖延者】/.test(t));
    const ri = u.findIndex((t: string) => /^【委派结果：拖延者】/.test(t));
    assert.ok(pi > 0, u.join(' | '));
    assert.ok(ri > pi, u.join(' | '));
    assert.match(u[pi], /还在做|还在排队/);
    assert.match(JSON.stringify(d.messages), /知道了，继续等它/);
  });

  it('还没到等待时间：主 Bot 结束本轮时不会提前收到进展报告', async () => {
    const { c } = await newTeam('不提前报告');
    const boss = (await mockBot(c, { approvalMode: 'auto' })).id;
    const worker = (await mockBot(c, { approvalMode: 'auto', name: '准时' })).id;
    // 等 100「分钟」= 40 秒；子任务 3.5 秒就做完
    const r = await chat(c, boss, `委派给 ${worker} 限时 100：慢慢做`);
    const d = await until(c, r.conversationId, (x) => users(x).some((t: string) => /委派结果/.test(t)) && !x.activeRun, 30_000);
    const u = users(d);
    assert.ok(u.some((t: string) => /^【委派结果：准时】/.test(t)), u.join(' | '));
    assert.ok(!u.some((t: string) => /委派进度/.test(t)), u.join(' | '));
  });

  it('主 Bot 用 stop_delegation 停掉自己派出去的任务；别的对话的不行', async () => {
    const { c } = await newTeam('停掉委派');
    const boss = (await mockBot(c, { approvalMode: 'auto' })).id;
    const worker = (await mockBot(c, { approvalMode: 'auto' })).id;
    const r = await chat(c, boss, `委派给 ${worker}：慢慢做`);
    const d1 = await until(c, r.conversationId, (d) => !!toolOut(d, 'delegate_task') && !d.activeRun);
    const child = toolOut(d1, 'delegate_task');
    const other = await chat(c, boss, `调用工具 stop_delegation {"runId":"${child.runId}"}`);
    const od = await waitRun(c, other.conversationId);
    assert.match(JSON.stringify(toolOut(od, 'stop_delegation')), /找不到/);
    const s = await chat(c, boss, `调用工具 stop_delegation {"runId":"${child.runId}"}`, r.conversationId);
    const sd = await until(c, s.conversationId, (x) => !x.activeRun && (toolOut(x, 'stop_delegation')?.ok || /stopped/.test(JSON.stringify(x.messages))));
    assert.ok(/"ok":true|stopped/.test(JSON.stringify(sd.messages)));
    await until(c, child.conversationId, (x) => !x.activeRun);
  });
});
