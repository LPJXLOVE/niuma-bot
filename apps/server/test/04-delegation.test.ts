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
    const child = await c.ok('GET', `/api/conversations/${convs[0].id}`);
    assert.deepEqual(child.delegatedFrom, { botId: boss.id, conversationId: r.conversationId, kind: 'direct' });
  });

  it('多级委派只在末级有结果后回流，原对话收到一条汇总', async () => {
    const { c } = await newTeam('多级委派');
    const root = await mockBot(c, { name: '主管' });
    const middle = await mockBot(c, { name: '协调员' });
    const leaf = await mockBot(c, { name: '执行员' });
    const run = await chat(c, root.id, `委派给 ${middle.id}：委派给 ${leaf.id}：慢慢做`);
    let returned: string[] = [];
    for (let i = 0; i < 60; i++) {
      const detail = await waitRun(c, run.conversationId);
      returned = detail.messages.filter((m: any) => m.role === 'user').map((m: any) => m.content.content)
        .filter((message: string) => message.startsWith('【委派结果：协调员】'));
      if (returned.length) break;
      await sleep(500);
    }
    assert.equal(returned.length, 1);
    assert.match(returned[0], /慢慢做完了/);
    assert.doesNotMatch(returned[0], /已经安排给/);
  });

  it('委派这一步本身不需要审批', async () => {
    const { c } = await newTeam('委派审批');
    const boss = await mockBot(c, { approvalMode: 'ask' });
    const worker = await mockBot(c);
    const r = await chat(c, boss.id, `委派给 ${worker.id}：x`);
    const d = await waitRun(c, r.conversationId);
    assert.equal(d.pendingApprovals.length, 0);
  });

  it('主 Bot 能发现同团队角色，并按队友名称派活', async () => {
    const { c } = await newTeam('角色识别');
    const boss = await mockBot(c);
    const worker = await mockBot(c, { name: '上线官', role: '负责上线与验收' });
    const { c: other } = await newTeam('其他团队');
    const outsider = await mockBot(other, { name: '另一团队的上线官' });
    const lookup = await chat(c, boss.id, '调用工具 list_bots');
    const detail = await waitRun(c, lookup.conversationId);
    const roster = detail.messages.find((m: any) => m.role === 'tool').content.content[0].output.value;
    assert.equal(roster.find((bot: any) => bot.id === worker.id)?.role, '负责上线与验收');
    assert.ok(!roster.some((bot: any) => bot.id === outsider.id));

    const delegated = await chat(c, boss.id, '调用工具 delegate_task {"botId":"上线官","task":"整理上线检查项"}');
    const done = await waitRun(c, delegated.conversationId);
    const result = done.messages.find((m: any) => m.role === 'tool').content.content[0].output.value;
    assert.equal(result.botId, worker.id);
    const child = await waitRun(c, result.conversationId);
    assert.match(child.messages[0].content.content, /整理上线检查项/);
  });

  it('不能委派给自己', async () => {
    const { c } = await newTeam('委派自己');
    const boss = await mockBot(c);
    const r = await chat(c, boss.id, `委派给 ${boss.id}：x`);
    const d = await waitRun(c, r.conversationId);
    assert.match(JSON.stringify(d.messages), /不能委派给自己/);
  });
});
