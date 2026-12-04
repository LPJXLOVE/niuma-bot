import './unit-env.js';
import assert from 'node:assert/strict';
import { after, it } from 'node:test';
import { chat, lastText, mockBot, newTeam, waitRun } from './helpers.js';
import { currentIntent, denyMessage, noteIntent, resetIntent, wantsScreenshot } from '../src/lib/approval-evidence.js';

after(async () => {
  const { pool } = await import('../src/db/index.js');
  await pool.end().catch(() => {});
  setTimeout(() => process.exit(0), 500).unref();
});

it('意图：只留这一步说的话，换步清空，过长只留结尾', () => {
  noteIntent('run_t1', '上一步的话');
  resetIntent('run_t1');
  assert.equal(currentIntent('run_t1'), undefined);
  noteIntent('run_t1', '我要  点「发布」\n');
  noteIntent('run_t1', '按钮');
  assert.equal(currentIntent('run_t1'), '我要 点「发布」 按钮');
  noteIntent('run_t2', 'x'.repeat(2000) + '结尾');
  assert.ok(currentIntent('run_t2')!.endsWith('结尾'));
  assert.ok(currentIntent('run_t2')!.length <= 601);
  resetIntent('run_t2');
});

it('截图只给会改动网页 / 手机的操作；拒绝说明原样转给 Bot', () => {
  assert.ok(wantsScreenshot('browser_click'));
  assert.ok(wantsScreenshot('mobile_tap'));
  assert.ok(!wantsScreenshot('browser_snapshot'));
  assert.ok(!wantsScreenshot('bash'));
  assert.match(denyMessage('别发，先存草稿'), /「别发，先存草稿」/);
  assert.match(denyMessage(undefined), /请换个方案/);
});

it('审批带上 Bot 动手前说的话；拒绝时写的「改成…」原样交给 Bot', async () => {
  const { c } = await newTeam('审批依据测试');
  const bot = (await mockBot(c)).id;
  const r = await chat(c, bot, '先说再跑命令');
  const d = await waitRun(c, r.conversationId, 'approval');
  const a = d.pendingApprovals[0];
  assert.equal(a.toolName, 'bash');
  assert.equal(a.evidence?.intent, '我先看一下系统信息，确认环境再动手。');
  assert.equal(a.evidence?.screenshot, undefined, '命令不附截图');

  // 待我处理页也拿得到依据
  const inbox = await c.ok<any>('GET', '/api/inbox');
  assert.equal(inbox.approvals.find((x: any) => x.id === a.id)?.evidence?.intent, '我先看一下系统信息，确认环境再动手。');

  await c.ok('POST', `/api/approvals/${a.id}`, { decision: 'deny', note: '别跑了，直接告诉我你要查什么' });
  const done = await waitRun(c, r.conversationId);
  assert.match(lastText(done), /别跑了，直接告诉我你要查什么/, 'Bot 收到的拒绝结果里有用户的话');

  // 太长的说明被拒绝（不截断后悄悄转发）
  assert.equal((await c.post(`/api/approvals/${a.id}`, { decision: 'deny', note: 'x'.repeat(501) })).status, 400);
});

it('不写说明的拒绝和以前一样', async () => {
  const { c } = await newTeam('审批依据测试 2');
  const bot = (await mockBot(c)).id;
  const r = await chat(c, bot, '运行命令');
  const d = await waitRun(c, r.conversationId, 'approval');
  assert.equal(d.pendingApprovals[0].evidence, null, '没说话就没有依据');
  await c.ok('POST', `/api/approvals/${d.pendingApprovals[0].id}`, { decision: 'deny' });
  assert.match(lastText(await waitRun(c, r.conversationId)), /请换个方案或询问用户/);
});
