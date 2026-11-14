import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { chat, Client, lastText, lastToolOutput, mockBot, newTeam, sleep, waitRun } from './helpers.js';

describe('对话、审批与运行', () => {
  let c: Client, bot: string;
  before(async () => {
    ({ c } = await newTeam('对话测试'));
    bot = (await mockBot(c)).id;
  });

  it('普通对话：模型回复并保存', async () => {
    const r = await chat(c, bot, '你好');
    const d = await waitRun(c, r.conversationId);
    assert.equal(lastText(d), '收到：你好');
    assert.equal(d.title, '你好');
  });

  it('空消息被拒绝', async () => {
    assert.equal((await c.post('/api/chat', { botId: bot, text: '  ' })).status, 400);
  });

  it('需要审批的工具：批准后在云电脑执行', async () => {
    const r = await chat(c, bot, '运行命令');
    const d = await waitRun(c, r.conversationId, 'approval');
    assert.equal(d.pendingApprovals[0].toolName, 'bash');
    await c.ok('POST', `/api/approvals/${d.pendingApprovals[0].id}`, { decision: 'approve' });
    const done = await waitRun(c, r.conversationId);
    assert.match(lastToolOutput(done).stdout, /hello from sandbox/);
  });

  it('拒绝后不执行，模型收到拒绝说明', async () => {
    const r = await chat(c, bot, '运行命令');
    const d = await waitRun(c, r.conversationId, 'approval');
    await c.ok('POST', `/api/approvals/${d.pendingApprovals[0].id}`, { decision: 'deny' });
    const done = await waitRun(c, r.conversationId);
    assert.equal(lastToolOutput(done).denied, true);
  });

  it('始终允许后不再弹审批；重复审批返回 409', async () => {
    const r = await chat(c, bot, '运行命令');
    const d = await waitRun(c, r.conversationId, 'approval');
    const id = d.pendingApprovals[0].id;
    await c.ok('POST', `/api/approvals/${id}`, { decision: 'always' });
    assert.equal((await c.post(`/api/approvals/${id}`, { decision: 'approve' })).status, 409);
    await waitRun(c, r.conversationId);
    // 命令的“始终允许”只放行同一类命令（按第一个词），不是所有命令
    const rules = (await c.ok('GET', `/api/bots/${bot}`)).approvalRules;
    assert.deepEqual(rules, [{ effect: 'allow', tool: 'bash', pattern: 'echo *' }]);
    const r2 = await chat(c, bot, '运行命令', r.conversationId);
    const d2 = await waitRun(c, r2.conversationId);
    assert.match(lastToolOutput(d2).stdout, /hello from sandbox/);
    await c.ok('PATCH', `/api/bots/${bot}`, { approvalRules: [] });
  });

  it('等待审批时停止：任务标记为已停止', async () => {
    const r = await chat(c, bot, '运行命令');
    await waitRun(c, r.conversationId, 'approval');
    await c.ok('POST', `/api/runs/${r.runId}/cancel`);
    const d = await waitRun(c, r.conversationId);
    assert.match(lastText(d), /已停止/);
  });

  it('同一对话有任务在跑时，再发消息返回 409', async () => {
    const r = await chat(c, bot, '运行命令');
    await waitRun(c, r.conversationId, 'approval');
    assert.equal((await c.post('/api/chat', { botId: bot, conversationId: r.conversationId, text: 'x' })).status, 409);
    await c.ok('POST', `/api/runs/${r.runId}/cancel`);
    await waitRun(c, r.conversationId);
  });

  it('等待审批的任务不占运行名额（上限 4）', async () => {
    const waiting = [];
    for (let i = 0; i < 5; i++) waiting.push(await chat(c, bot, `运行命令 ${i}`));
    for (const w of waiting) await waitRun(c, w.conversationId, 'approval');
    const r = await chat(c, bot, '这条应该照常完成');
    const d = await waitRun(c, r.conversationId, 'idle', 20_000);
    assert.match(lastText(d), /收到/);
    for (const w of waiting) await c.ok('POST', `/api/runs/${w.runId}/cancel`);
    for (const w of waiting) await waitRun(c, w.conversationId);
  });

  it('任务完成、等待审批都会产生通知；可以标记已读', async () => {
    await sleep(500);
    const list = await c.ok('GET', '/api/notifications');
    assert.ok(list.some((n: any) => n.kind === 'done'));
    assert.ok(list.some((n: any) => n.kind === 'approval'));
    await c.ok('POST', '/api/notifications/read', { all: true });
    assert.equal((await c.ok('GET', '/api/notifications?unread=1')).length, 0);
  });

  it('记忆工具写入长期记忆', async () => {
    const r = await chat(c, bot, '记住：周报用表格');
    await waitRun(c, r.conversationId);
    const mem = await c.ok('GET', `/api/bots/${bot}/memories`);
    assert.ok(mem.some((m: any) => m.content === '周报用表格'));
  });

  it('技能：/技能名 会内联技能说明', async () => {
    await c.ok('POST', `/api/bots/${bot}/skills`, { name: 'daily', description: '日报', content: '第一步：看新闻' });
    const r = await chat(c, bot, '/daily 今天');
    const d = await waitRun(c, r.conversationId);
    const user = d.messages.find((m: any) => m.role === 'user').content.content;
    assert.match(user, /<skill name="daily">[\s\S]*第一步：看新闻/);
  });

  it('定时任务：无效 cron 被拒绝，立即运行会产生对话', async () => {
    assert.equal((await c.post(`/api/bots/${bot}/routines`, { name: 'bad', cron: 'nope', prompt: 'x' })).status, 400);
    const rt = await c.ok('POST', `/api/bots/${bot}/routines`, { name: '早报', cron: '0 9 * * *', prompt: '汇总新闻' });
    const r = await c.ok('POST', `/api/routines/${rt.id}/run`);
    const d = await waitRun(c, r.conversationId);
    assert.equal(d.title, '⏰ 早报');
  });
});
