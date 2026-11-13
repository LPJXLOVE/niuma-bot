import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { chat, mockBot, newTeam, sleep, waitRun } from './helpers.js';

describe('委派与结果回流', () => {
  it('委派给同团队 Bot，结果自动送回原对话并由委派方汇总', async () => {
    const { c } = await newTeam('委派测试');
    const boss = await mockBot(c);
    const worker = await mockBot(c, { name: '研究员' });
    const r = await chat(c, boss.id, `委派给 ${worker.id}：调研开源框架`);
    // 等回流：原对话里出现第二条用户消息（委派结果）并且空闲
    let d: any;
    for (let i = 0; i < 100; i++) {
      d = await waitRun(c, r.conversationId);
      if (d.messages.filter((m: any) => m.role === 'user').length >= 2) break;
      await sleep(500);
    }
    const users = d.messages.filter((m: any) => m.role === 'user').map((m: any) => m.content.content);
    assert.match(users[1], /^【委派结果：研究员】/);
    assert.match(users[1], /<!-- child:/);
    const last = d.messages.at(-1).content.content;
    assert.match(JSON.stringify(last), /汇总/);
    // 子任务的深度为 1，触发方式为 delegate
    const convs = await c.ok('GET', `/api/conversations?botId=${worker.id}`);
    assert.equal(convs.length, 1);
    assert.match(convs[0].title, /^委派：/);
  });

  it('委派这一步本身不需要审批', async () => {
    const { c } = await newTeam('委派审批');
    const boss = await mockBot(c, { approvalMode: 'ask' });
    const worker = await mockBot(c);
    const r = await chat(c, boss.id, `委派给 ${worker.id}：x`);
    const d = await waitRun(c, r.conversationId);
    assert.equal(d.pendingApprovals.length, 0);
  });

  it('不能委派给自己', async () => {
    const { c } = await newTeam('委派自己');
    const boss = await mockBot(c);
    const r = await chat(c, boss.id, `委派给 ${boss.id}：x`);
    const d = await waitRun(c, r.conversationId);
    assert.match(JSON.stringify(d.messages), /不能委派给自己/);
  });
});
