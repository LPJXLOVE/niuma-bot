import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { API } from './env.js';
import { chat, Client, mockBot, newTeam, sleep, waitRun } from './helpers.js';

const text = (m: any) => {
  const c = m.content.content;
  if (typeof c === 'string') return c;
  return c.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('') || JSON.stringify(c);
};
async function runUntil(c: Client, factoryId: string, runId: string, ok: (r: any) => boolean, ms = 40_000) {
  const end = Date.now() + ms;
  let r: any;
  while (Date.now() < end) {
    r = (await c.ok<any[]>('GET', `/api/factories/${factoryId}/runs`)).find((x) => x.id === runId);
    if (r && ok(r)) return r;
    await sleep(300);
  }
  return r;
}

describe('流水线：几个 Bot 按顺序接力', () => {
  it('手动运行：第一步拿到输入，第二步拿到第一步的结果；做完只通知一次', async () => {
    const { c } = await newTeam('流水线');
    const a = (await mockBot(c, { approvalMode: 'auto', name: '起草' })).id;
    const b = (await mockBot(c, { approvalMode: 'auto', name: '润色' })).id;
    const f = await c.ok<any>('POST', '/api/factories', { name: '写周报', steps: [{ botId: a, instruction: '写一句草稿' }, { botId: b, instruction: '把它润色一下' }] });
    const run = await c.ok<any>('POST', `/api/factories/${f.id}/run`, { input: '本周上线了搜索功能' });
    assert.equal(run.status, 'running');
    const done = await runUntil(c, f.id, run.id, (r) => r.status !== 'running');
    assert.equal(done.status, 'succeeded', JSON.stringify(done));
    assert.deepEqual(done.steps.map((s: any) => s.status), ['succeeded', 'succeeded']);
    const s1 = await c.ok<any>('GET', `/api/conversations/${done.steps[0].conversationId}`);
    assert.match(text(s1.messages[0]), /^【流水线「写周报」· 第 1\/2 步】/);
    assert.match(text(s1.messages[0]), /本周上线了搜索功能/);
    const s2 = await c.ok<any>('GET', `/api/conversations/${done.steps[1].conversationId}`);
    assert.match(text(s2.messages[0]), /## 上一步（起草）的结果/);
    assert.match(text(s2.messages[0]), /收到：【流水线「写周报」· 第 1\/2 步】/);
    // 只有整条完成这一条通知（每一步不单独通知）
    let notes: any[] = [];
    for (let i = 0; i < 20 && !notes.length; i++) {
      await sleep(200);
      notes = (await c.ok<any[]>('GET', '/api/notifications')).filter((n) => n.botId === a || n.botId === b);
    }
    assert.deepEqual(notes.map((n) => n.title), ['流水线「写周报」完成']);
    // 列表里带上最近一次运行
    const list = await c.ok<any[]>('GET', '/api/factories');
    assert.equal(list[0].lastRun.id, run.id);
  });

  it('某一步派活给别人：等派出去的结果回来，这一步才算做完', async () => {
    const { c } = await newTeam('流水线-委派');
    const a = (await mockBot(c, { approvalMode: 'auto', name: '组长' })).id;
    const helper = (await mockBot(c, { approvalMode: 'auto', name: '帮手' })).id;
    const b = (await mockBot(c, { approvalMode: 'auto', name: '收尾' })).id;
    const f = await c.ok<any>('POST', '/api/factories', { name: '分工', steps: [{ botId: a, instruction: `委派给 ${helper}：慢慢做` }, { botId: b, instruction: '总结' }] });
    const run = await c.ok<any>('POST', `/api/factories/${f.id}/run`, {});
    const done = await runUntil(c, f.id, run.id, (r) => r.status !== 'running');
    assert.equal(done.status, 'succeeded', JSON.stringify(done));
    // 第二步拿到的是委派结果回来之后的汇总，而不是「已派出」
    const s2 = await c.ok<any>('GET', `/api/conversations/${done.steps[1].conversationId}`);
    assert.match(text(s2.messages[0]), /上一步（组长）的结果\n汇总/);
  });

  it('停止：正在做的那一步停下，整条标为已停止', async () => {
    const { c } = await newTeam('流水线-停止');
    const a = (await mockBot(c, { approvalMode: 'auto' })).id;
    const b = (await mockBot(c, { approvalMode: 'auto' })).id;
    const f = await c.ok<any>('POST', '/api/factories', { name: '慢', steps: [{ botId: a, instruction: '慢慢做' }, { botId: b, instruction: '下一步' }] });
    // 指令以「【流水线…】」开头，「慢慢做」不在开头：用输入让第一步慢下来不现实，直接在跑的时候停
    const run = await c.ok<any>('POST', `/api/factories/${f.id}/run`, {});
    const stopped = await c.ok<any>('POST', `/api/factory-runs/${run.id}/cancel`);
    assert.equal(stopped.status, 'cancelled');
    const r = await runUntil(c, f.id, run.id, (x) => x.status !== 'running');
    assert.equal(r.status, 'cancelled');
    assert.equal(r.steps[1].status, 'pending');
    await sleep(1500);
    // 第二步没有开始
    const again = (await c.ok<any[]>('GET', `/api/factories/${f.id}/runs`)).find((x) => x.id === run.id);
    assert.equal(again.steps[1].conversationId, null);
  });

  it('下一步的 Bot 被删掉了：停在那一步，通知失败', async () => {
    const { c } = await newTeam('流水线-失败');
    const a = (await mockBot(c, { approvalMode: 'auto', name: '甲' })).id;
    const b = (await mockBot(c, { approvalMode: 'auto', name: '乙' })).id;
    const f = await c.ok<any>('POST', '/api/factories', { name: '断了', steps: [{ botId: a, instruction: 'x' }, { botId: b, instruction: 'y' }] });
    await c.ok('DELETE', `/api/bots/${b}`);
    const run = await c.ok<any>('POST', `/api/factories/${f.id}/run`, {});
    const r = await runUntil(c, f.id, run.id, (x) => x.status !== 'running');
    assert.equal(r.status, 'failed');
    assert.match(r.error, /第 2 步的 Bot 已被删除/);
    // 状态先写、通知后发：等一下
    let notes: any[] = [];
    for (let i = 0; i < 20 && !notes.some((n) => /流水线「断了」停在第 2 步/.test(n.title)); i++) {
      await sleep(200);
      notes = await c.ok<any[]>('GET', '/api/notifications');
    }
    assert.ok(notes.some((n) => /流水线「断了」停在第 2 步/.test(n.title)), JSON.stringify(notes.map((n) => n.title)));
  });

  it('定时运行：到点自动跑一次；上一次没跑完就跳过', async () => {
    const { c } = await newTeam('流水线-定时');
    const a = (await mockBot(c, { approvalMode: 'auto' })).id;
    const f = await c.ok<any>('POST', '/api/factories', { name: '每天', steps: [{ botId: a, instruction: '日报' }], cron: '0 9 * * *', timezone: 'Asia/Shanghai' });
    assert.ok(f.nextRunAt);
    const poll = (at: string) => fetch(`${API}/api/internal/test/poll-factories`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ at }) });
    await poll(new Date(Date.parse(f.nextRunAt) + 1000).toISOString());
    const runs = await c.ok<any[]>('GET', `/api/factories/${f.id}/runs`);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].trigger, 'schedule');
    // 下一次时间往后推了
    const after = (await c.ok<any[]>('GET', '/api/factories')).find((x) => x.id === f.id);
    assert.ok(Date.parse(after.nextRunAt) > Date.parse(f.nextRunAt));
    // 同一个时间点再检查一次：不会重复跑
    await poll(new Date(Date.parse(f.nextRunAt) + 2000).toISOString());
    assert.equal((await c.ok<any[]>('GET', `/api/factories/${f.id}/runs`)).length, 1);
  });

  it('校验：别的团队的 Bot、太频繁的定时都不行', async () => {
    const { c } = await newTeam('流水线-校验');
    const { c: other } = await newTeam('流水线-校验-别的团队');
    const mine = (await mockBot(c)).id;
    const theirs = (await mockBot(other)).id;
    assert.equal((await c.req('POST', '/api/factories', { name: 'x', steps: [{ botId: theirs, instruction: 'x' }] })).status, 400);
    assert.equal((await c.req('POST', '/api/factories', { name: 'x', steps: [{ botId: mine, instruction: 'x' }], cron: '* * * * *' })).status, 400);
    const f = await c.ok<any>('POST', '/api/factories', { name: 'x', steps: [{ botId: mine, instruction: 'x' }] });
    assert.equal((await other.req('POST', `/api/factories/${f.id}/run`, {})).status, 404);
  });

  it('聊天里创建：Bot 用 save_factory 建、改、运行、删除；Bot 名字写错会被挡下', async () => {
    const { c } = await newTeam('流水线-聊天');
    const boss = (await mockBot(c, { approvalMode: 'auto', name: '总管' })).id;
    await mockBot(c, { approvalMode: 'auto', name: '起草员' });
    await mockBot(c, { approvalMode: 'auto', name: '润色员' });
    const call = async (name: string, input: unknown) => {
      const r = await chat(c, boss, `调用工具 ${name} ${JSON.stringify(input)}`);
      await waitRun(c, r.conversationId);
    };
    // 名字不存在：不会创建
    await call('save_factory', { name: '写错的', steps: [{ bot: '不存在的人', instruction: '做点什么' }] });
    assert.equal((await c.ok<any[]>('GET', '/api/factories')).length, 0);
    // 用名字创建，带定时
    await call('save_factory', { name: '每周周报', steps: [{ bot: '起草员', instruction: '写草稿' }, { bot: '润色员', instruction: '润色' }], cron: '0 9 * * 1', timezone: 'Asia/Shanghai' });
    let list = await c.ok<any[]>('GET', '/api/factories');
    assert.equal(list.length, 1);
    assert.equal(list[0].name, '每周周报');
    assert.equal(list[0].steps.length, 2);
    assert.equal(list[0].cron, '0 9 * * 1');
    assert.ok(list[0].nextRunAt);
    // 修改：暂停定时
    await call('save_factory', { id: list[0].id, enabled: false });
    list = await c.ok<any[]>('GET', '/api/factories');
    assert.equal(list[0].enabled, false);
    assert.equal(list[0].nextRunAt, null);
    // 运行
    await call('run_factory', { id: list[0].id, input: '本周的重点' });
    const run = (await c.ok<any[]>('GET', `/api/factories/${list[0].id}/runs`))[0];
    assert.ok(run, '开始了一次运行');
    assert.equal(run.trigger, 'manual');
    assert.equal(run.input, '本周的重点');
    const done = await runUntil(c, list[0].id, run.id, (r) => r.status !== 'running');
    assert.equal(done.status, 'succeeded', JSON.stringify(done));
    // 删除
    await call('delete_factory', { id: list[0].id });
    assert.equal((await c.ok<any[]>('GET', '/api/factories')).length, 0);
  });
});
