import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { chat, Client, mockBot, newTeam, waitRun } from './helpers.js';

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

  it('仍然可以给某个 Bot 单独设上限；设置接受 0（不限制），拒绝负数', async () => {
    assert.equal((await c.req('PATCH', `/api/bots/${bot}`, { maxSteps: -1 })).status, 400);
    assert.equal((await c.ok<any>('PATCH', `/api/bots/${bot}`, { maxSteps: 0 })).maxSteps, 0);
    assert.equal((await c.ok<any>('PATCH', `/api/bots/${bot}`, { maxSteps: 500 })).maxSteps, 500, '也不再限制在 200 以内');
  });
});
