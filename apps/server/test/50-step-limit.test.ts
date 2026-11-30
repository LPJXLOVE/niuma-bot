import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { chat, Client, lastText, mockBot, newTeam, sleep, waitRun } from './helpers.js';

describe('步数上限：不能停在半路', () => {
  let c: Client, bot: string;
  before(async () => {
    ({ c } = await newTeam('步数上限'));
    bot = (await mockBot(c, { approvalMode: 'auto', maxSteps: 3 })).id;
  });

  it('到了步数上限，最后一步强制给出最终回复（不再调用工具），不会停在工具调用上', async () => {
    const r = await chat(c, bot, '一直查时间，不要停');
    const d = await waitRun(c, r.conversationId);
    const assistant = d.messages.filter((m: any) => m.role === 'assistant');
    const parts = assistant.flatMap((m: any) => (Array.isArray(m.content.content) ? m.content.content : []));
    assert.equal(parts.filter((p: any) => p.type === 'tool-call').length, 2, '前两步调用工具，第三步不再调用');
    const last = assistant[assistant.length - 1].content.content;
    const text = (Array.isArray(last) ? last : []).filter((p: any) => p.type === 'text').map((p: any) => p.text).join('');
    assert.match(text, /已到步数上限/, '最后一条是文字回复');
    assert.equal(d.messages[d.messages.length - 1].role, 'assistant', '对话不是停在工具结果上');
    const overview = (await c.ok<any[]>('GET', '/api/bots/overview')).find((b) => b.id === bot);
    assert.equal(overview.busy, false);
    assert.doesNotMatch(overview.preview, /正在/, '侧栏不再写「正在…」');
    assert.match(overview.preview, /已到步数上限/);
  });

  it('默认不限制：需要几十步的任务一直做到完成，没有被截断', async () => {
    const { c: c2 } = await newTeam('不限制步数');
    const free = await mockBot(c2, { approvalMode: 'auto' });
    assert.equal((await c2.ok<any>('GET', `/api/bots/${free.id}`)).maxSteps, 0, '新建的 Bot 默认不限制');
    const r = await chat(c2, free.id, '连续查45次时间');
    const d = await waitRun(c2, r.conversationId, 'idle', 180_000);
    const calls = d.messages.flatMap((m: any) => (Array.isArray(m.content.content) ? m.content.content : [])).filter((p: any) => p.type === 'tool-call').length;
    assert.equal(calls, 45, '超过原来的 30 步上限，照样做完');
    const last = d.messages[d.messages.length - 1];
    assert.equal(last.role, 'assistant');
    assert.match(JSON.stringify(last.content), /查完了：共 45 次/);
  });

  it('原地打转（同一个调用反复失败）：分级提醒后停下来向用户说明卡点，并记进审计', async () => {
    const { c: c3 } = await newTeam('原地打转');
    const stuck = await mockBot(c3, { approvalMode: 'auto' });
    const r = await chat(c3, stuck.id, '原地打转');
    const d = await waitRun(c3, r.conversationId, 'idle', 180_000);
    const calls = d.messages.flatMap((m: any) => (Array.isArray(m.content.content) ? m.content.content : [])).filter((p: any) => p.type === 'tool-call').length;
    // 第一次失败是新结果，之后再重复 36 次就停（STALL_LEVELS.stop）；没有进展检测的话会一直转下去
    assert.equal(calls, 37);
    const last = d.messages[d.messages.length - 1];
    assert.equal(last.role, 'assistant');
    assert.match(JSON.stringify(last.content), /卡住了/);
    const { items } = await c3.ok<any>('GET', '/api/audit?limit=200');
    const stalls = items.filter((i: any) => i.action === 'run.stalled');
    assert.deepEqual(stalls.map((i: any) => i.detail.level).sort(), [1, 2, 3]);
    // 第一次卡住就通知用户（只通知一次），说清在重复什么、用户可以做什么
    const notes = (await c3.ok<any[]>('GET', '/api/notifications')).filter((n) => n.botId === stuck.id && n.kind === 'stalled');
    assert.equal(notes.length, 1);
    assert.match(notes[0].body, /一直在重复：查看时间/);
    assert.match(notes[0].body, /发消息/);
  });

  it('中途停止：已经完成的步骤留在记录里，每个工具调用都有结果，之后还能接着聊', async () => {
    const { c: c4 } = await newTeam('中途停止');
    const slow = await mockBot(c4, { approvalMode: 'auto' });
    const r = await chat(c4, slow.id, '慢慢一直查时间');
    await sleep(2500);
    await c4.ok('POST', `/api/runs/${r.runId}/cancel`);
    const d = await waitRun(c4, r.conversationId);
    const parts = d.messages.filter((m: any) => m.runId === r.runId).flatMap((m: any) => (Array.isArray(m.content.content) ? m.content.content : []));
    const calls = parts.filter((p: any) => p.type === 'tool-call').map((p: any) => p.toolCallId);
    const results = new Set(parts.filter((p: any) => p.type === 'tool-result').map((p: any) => p.toolCallId));
    assert.ok(calls.length >= 3, `停止前做过的步骤应该保留，实际 ${calls.length} 个`);
    assert.ok(calls.every((id: string) => results.has(id)), '没做完的那一步不写：每个工具调用都要有结果');
    assert.match(lastText(d), /已停止/);
    const r2 = await chat(c4, slow.id, '连续查1次时间', r.conversationId);
    const d2 = await waitRun(c4, r2.conversationId);
    assert.match(lastText(d2), /查完了/);
  });

  it('仍然可以给某个 Bot 单独设上限；设置接受 0（不限制），拒绝负数', async () => {
    assert.equal((await c.req('PATCH', `/api/bots/${bot}`, { maxSteps: -1 })).status, 400);
    assert.equal((await c.ok<any>('PATCH', `/api/bots/${bot}`, { maxSteps: 0 })).maxSteps, 0);
    assert.equal((await c.ok<any>('PATCH', `/api/bots/${bot}`, { maxSteps: 500 })).maxSteps, 500, '也不再限制在 200 以内');
  });
});
