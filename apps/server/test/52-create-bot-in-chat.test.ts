import assert from 'node:assert/strict';
import { it } from 'node:test';
import { chat, lastToolOutput, mockBot, newTeam, waitRun } from './helpers.js';

it('聊天中审批后创建同事，沿用模型，重复请求返回现有 Bot', async () => {
  const { c } = await newTeam('聊天创建同事');
  const boss = await mockBot(c, { approvalMode: 'smart' });
  const input = '调用工具 create_bot {"name":"科技编辑","role":"负责选题和写初稿"}';

  const run = await chat(c, boss.id, input);
  const pending = await waitRun(c, run.conversationId, 'approval');
  assert.equal(pending.pendingApprovals[0].toolName, 'create_bot');
  assert.equal((await c.ok('GET', '/api/bots')).length, 1);
  await c.ok('POST', `/api/approvals/${pending.pendingApprovals[0].id}`, { decision: 'approve' });

  const result = lastToolOutput(await waitRun(c, run.conversationId));
  assert.equal(result.created, true);
  assert.equal(result.ready, true);
  assert.equal(result.chatUrl, `/b/${result.botId}`);
  const bot = await c.ok('GET', `/api/bots/${result.botId}`);
  assert.equal(bot.role, '负责选题和写初稿');
  assert.equal(bot.modelId, 'mock-1');
  assert.equal(bot.isPrimary, false);
  assert.deepEqual(await c.ok('GET', `/api/bots/${bot.id}/routines`), []);

  await c.ok('PATCH', `/api/bots/${boss.id}`, { approvalMode: 'auto' });
  const duplicate = await chat(c, boss.id, input);
  const repeated = lastToolOutput(await waitRun(c, duplicate.conversationId));
  assert.equal(repeated.created, false);
  assert.equal(repeated.botId, bot.id);
  assert.equal((await c.ok('GET', '/api/bots')).length, 2);

  const delegation = await chat(c, boss.id, `委派给 ${bot.id}：列三个科技选题`);
  const sent = lastToolOutput(await waitRun(c, delegation.conversationId));
  assert.equal(sent.botId, bot.id);
});
