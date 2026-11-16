import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { chat, mockBot, newTeam, sleep, waitRun } from './helpers.js';

const userTexts = (d: any) => d.messages.filter((m: any) => m.role === 'user').map((m: any) => (typeof m.content.content === 'string' ? m.content.content : JSON.stringify(m.content.content)));

async function waitUsers(c: any, conversationId: string, n: number) {
  let d: any;
  for (let i = 0; i < 120; i++) {
    d = await waitRun(c, conversationId);
    if (userTexts(d).length >= n) return d;
    await sleep(500);
  }
  return d;
}

describe('委派：并行合并、继续、状态', () => {
  it('一次派出两个任务：全部完成后合并成一条送回，委派方只被唤起一次', async () => {
    const { c } = await newTeam('并行委派');
    const boss = await mockBot(c);
    const a = await mockBot(c, { name: '甲' });
    const b = await mockBot(c, { name: '乙' });
    const r = await chat(c, boss.id, `委派多个 ${a.id}：查价格；${b.id}：查评价`);
    const d = await waitUsers(c, r.conversationId, 2);
    await sleep(3000); // 不应再有第三条
    const final = await waitRun(c, r.conversationId);
    const users = userTexts(final);
    assert.equal(users.length, 2, users.join('\n---\n'));
    assert.match(users[1], /^【委派结果汇总】2 个任务都已结束/);
    assert.match(users[1], /【委派结果：甲】/);
    assert.match(users[1], /【委派结果：乙】/);
    assert.match(JSON.stringify(final.messages.at(-1).content), /一起收到 2 份结果/);
    assert.ok(d);
  });

  it('子任务状态：GET /api/runs/:id/brief', async () => {
    const { c } = await newTeam('委派状态');
    const boss = await mockBot(c);
    const w = await mockBot(c, { name: '助理' });
    const r = await chat(c, boss.id, `委派给 ${w.id}：整理`);
    const d = await waitRun(c, r.conversationId);
    const out = d.messages.find((m: any) => m.role === 'tool').content.content[0].output.value;
    await waitRun(c, out.conversationId);
    const brief = await c.ok<any>('GET', `/api/runs/${out.runId}/brief`);
    assert.equal(brief.botName, '助理');
    assert.equal(brief.status, 'succeeded');
    assert.equal(brief.waitingApproval, null);
    // 委派任务做完不单独通知（结果交给委派方汇报）
    const overview = await c.ok<any[]>('GET', '/api/bots/overview');
    assert.equal(overview.find((x) => x.id === w.id).unread, 0);
    // 别的团队看不到
    const { c: other } = await newTeam('委派状态-别的团队');
    assert.equal((await other.req('GET', `/api/runs/${out.runId}/brief`)).status, 404);
  });

  it('让同一个队友接着上次的对话继续；不是从这里委派的对话不行', async () => {
    const { c } = await newTeam('继续委派');
    const boss = await mockBot(c);
    const w = await mockBot(c, { name: '写手' });
    const r = await chat(c, boss.id, `委派给 ${w.id}：写初稿`);
    await waitUsers(c, r.conversationId, 2);
    const first = (await waitRun(c, r.conversationId)).messages.find((m: any) => m.role === 'tool').content.content[0].output.value;
    await waitRun(c, first.conversationId);
    const cont = await chat(c, boss.id, `调用工具 delegate_task {"botId":"${w.id}","task":"改短一点","continueConversationId":"${first.conversationId}"}`, r.conversationId);
    const d = await waitRun(c, cont.conversationId);
    const out = d.messages.filter((m: any) => m.role === 'tool').at(-1).content.content[0].output.value;
    assert.equal(out.conversationId, first.conversationId);
    assert.equal(out.continued, true);
    const child = await waitUsers(c, first.conversationId, 2);
    assert.match(userTexts(child)[1], /改短一点/);
    // 随便一个对话 ID：拒绝
    const bad = await chat(c, boss.id, `调用工具 delegate_task {"botId":"${w.id}","task":"x","continueConversationId":"${r.conversationId}"}`, r.conversationId);
    const bd = await waitRun(c, bad.conversationId);
    assert.match(JSON.stringify(bd.messages.filter((m: any) => m.role === 'tool').at(-1)), /找不到之前委派给这个 Bot 的对话/);
  });
});

describe('对话：编辑重发、搜索', () => {
  it('编辑自己发的消息：后面的内容删掉，用新内容重新回答', async () => {
    const { c } = await newTeam('编辑消息');
    const bot = await mockBot(c);
    const r = await chat(c, bot.id, '第一句');
    await waitRun(c, r.conversationId);
    await waitRun(c, (await chat(c, bot.id, '第二句', r.conversationId)).conversationId);
    let d = await waitRun(c, r.conversationId);
    const firstMsg = d.messages.find((m: any) => m.role === 'user');
    await c.ok('POST', `/api/conversations/${r.conversationId}/edit`, { messageId: firstMsg.id, text: '改过的第一句' });
    d = await waitRun(c, r.conversationId);
    const users = userTexts(d);
    assert.deepEqual(users, ['改过的第一句']);
    assert.match(JSON.stringify(d.messages.at(-1).content), /收到：改过的第一句/);
    // 助手消息不能编辑
    const asst = d.messages.find((m: any) => m.role === 'assistant');
    assert.equal((await c.req('POST', `/api/conversations/${r.conversationId}/edit`, { messageId: asst.id, text: 'x' })).status, 404);
  });

  it('搜索历史对话内容，只搜本团队', async () => {
    const { c } = await newTeam('搜索对话');
    const bot = await mockBot(c);
    const r = await chat(c, bot.id, '帮我查一下青蛙牌电动牙刷的价格');
    await waitRun(c, r.conversationId);
    const hits = await c.ok<any[]>('GET', `/api/conversations/search?q=${encodeURIComponent('青蛙牌')}`);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].conversationId, r.conversationId);
    assert.match(hits[0].snippet, /青蛙牌电动牙刷/);
    const { c: other } = await newTeam('搜索对话-别的团队');
    assert.equal((await other.ok<any[]>('GET', `/api/conversations/search?q=${encodeURIComponent('青蛙牌')}`)).length, 0);
    assert.equal((await c.ok<any[]>('GET', `/api/conversations/search?q=${encodeURIComponent('100%')}`)).length, 0);
  });
});
