import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { chat, Client, mockBot, newTeam, waitRun } from './helpers.js';

describe('每日简报', () => {
  let c: Client, primary: string, broken: string, conv: string;

  before(async () => {
    ({ c } = await newTeam('简报测试'));
    primary = (await mockBot(c, { name: '小助理', isPrimary: true, approvalMode: 'ask' })).id;
    const bad = await c.ok('POST', '/api/providers', { name: '坏的', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'x', models: ['m'] });
    broken = (await c.ok('POST', '/api/bots', { name: '坏掉的 Bot', providerId: bad.id, modelId: 'm' })).id;
    // 一个完成、一个失败、一个等确认
    await waitRun(c, (await chat(c, primary, '你好')).conversationId);
    await waitRun(c, (await chat(c, broken, '你好')).conversationId);
    conv = (await chat(c, primary, '运行命令')).conversationId;
    await waitRun(c, conv, 'approval');
  });

  it('立即发送：汇总完成、失败、待确认，保存在简报记录而不污染主 Bot 对话列表', async () => {
    const convsBefore = await c.ok('GET', `/api/bots/${primary}/conversations`);
    const r = await c.ok('POST', '/api/settings/digest/send');
    assert.equal(r.botId, primary);
    assert.equal(r.stats.done, 1);
    assert.equal(r.stats.failed, 1);
    assert.equal(r.stats.pending, 1);
    assert.match(r.content, /📋 每日简报/);
    assert.match(r.content, /等你确认[\s\S]*小助理\*\* 想 bash/);
    assert.match(r.content, /失败的任务[\s\S]*坏掉的 Bot/);
    assert.match(r.content, /\| 小助理 \| 1 \|/);
    const convsAfter = await c.ok('GET', `/api/bots/${primary}/conversations`);
    assert.equal(convsAfter.length, convsBefore.length, '不应在主 Bot 侧边栏新建简报对话');
    const inbox = await c.ok('GET', '/api/inbox');
    assert.equal(inbox.latestDigest?.stats?.done, 1);
    assert.match(inbox.latestDigest?.content ?? '', /📋 每日简报/);
    const notes = await c.ok('GET', '/api/notifications');
    assert.ok(notes.some((n: any) => n.title === '每日简报'));
    // 第二次发送，只统计上次之后的事，并追加历史记录
    const r2 = await c.ok('POST', '/api/settings/digest/send');
    assert.equal(r2.stats.done, 0);
    assert.equal(r2.stats.pending, 1, '还没处理的确认继续提醒');
    const inbox2 = await c.ok('GET', '/api/inbox');
    assert.equal(inbox2.latestDigest?.history?.length, 2);
    const run = (await c.ok('GET', `/api/conversations/${conv}`)).activeRun;
    await c.ok('POST', `/api/runs/${run.id}/cancel`);
    await waitRun(c, conv);
  });

  it('设置：开关、时间校验', async () => {
    assert.equal((await c.ok('GET', '/api/settings/digest')).enabled, false);
    await c.ok('PUT', '/api/settings/digest', { enabled: true, time: '08:30', weekdaysOnly: true, timezone: 'Asia/Shanghai' });
    const g = await c.ok('GET', '/api/settings/digest');
    assert.equal(g.enabled, true);
    assert.equal(g.time, '08:30');
    assert.ok(g.lastSentAt);
    assert.equal((await c.req('PUT', '/api/settings/digest', { enabled: true, time: '25:00' })).status, 400);
    assert.equal((await c.req('PUT', '/api/settings/digest', { enabled: true, time: '08:00', timezone: 'Mars/Base' })).status, 400);
    await c.ok('PUT', '/api/settings/digest', { enabled: false });
  });
});
