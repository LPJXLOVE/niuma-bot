import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { chat, Client, mockBot, newTeam, sleep, waitRun } from './helpers.js';

const text = (m: any) => {
  const c = m.content.content;
  if (typeof c === 'string') return c;
  const t = c.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('');
  return t || JSON.stringify(c);
};
const shape = (d: any) => d.messages.map((m: any) => `${m.role}:${m.role === 'tool' ? '-' : text(m).slice(0, 30)}`);

async function settle(c: Client, conversationId: string, until: (d: any) => boolean) {
  let d: any;
  for (let i = 0; i < 60; i++) {
    d = await waitRun(c, conversationId);
    if (until(d) && !d.followups.length) return d;
    await sleep(500);
  }
  return d;
}

describe('Bot 工作时继续发消息（追加消息）', () => {
  let c: Client, bot: string;
  before(async () => {
    ({ c } = await newTeam('追加消息'));
    bot = (await mockBot(c, { approvalMode: 'auto' })).id;
  });

  it('下一步开始前交给 Bot：同一轮里接着处理，记录按实际顺序', async () => {
    const r = await chat(c, bot, '慢慢做');
    await sleep(500);
    const f = await c.ok<any>('POST', '/api/chat', { botId: bot, conversationId: r.conversationId, text: '顺便说声你好' });
    assert.equal(f.queued, true);
    assert.equal(f.runId, r.runId);
    // 详情里能看到这条追加消息
    const mid = await c.ok<any>('GET', `/api/conversations/${r.conversationId}`);
    assert.equal(mid.followups.length, 1);
    assert.match(mid.followups[0].text, /顺便说声你好/);
    const d = await settle(c, r.conversationId, (x) => x.messages.some((m: any) => /收到：顺便说声你好/.test(text(m))));
    assert.deepEqual(shape(d), [
      'user:慢慢做',
      'assistant:-'.replace('-', shape(d)[1].slice(10)),
      'tool:-',
      'user:顺便说声你好',
      'assistant:收到：顺便说声你好',
    ]);
    // 只有一次运行：交给了正在执行的任务，没有另开一轮
    assert.ok(d.messages.every((m: any) => m.runId === r.runId));
    assert.equal(d.followups.length, 0);
  });

  it('打断：停下当前任务，马上处理这条', async () => {
    const r = await chat(c, bot, '慢慢做');
    await sleep(300);
    const f = await c.ok<any>('POST', '/api/chat', { botId: bot, conversationId: r.conversationId, text: '算了，改成说再见', interrupt: true });
    assert.equal(f.interrupted, true);
    const d = await settle(c, r.conversationId, (x) => x.messages.some((m: any) => /收到：算了，改成说再见/.test(text(m))));
    const s = shape(d);
    assert.ok(s.includes('assistant:⚠️ 任务已停止'), s.join(' | '));
    assert.ok(s.at(-1)!.startsWith('assistant:收到：算了，改成说再见'), s.join(' | '));
  });

  it('带附件的追加消息等这一轮结束再处理；还没交给 Bot 时可以撤回', async () => {
    const fd = new FormData();
    fd.append('file', new Blob(['hello'], { type: 'text/plain' }), 'a.txt');
    const atts = await c.ok<any[]>('POST', '/api/uploads', fd);
    const r = await chat(c, bot, '慢慢做');
    await sleep(300);
    const keep = await c.ok<any>('POST', '/api/chat', { botId: bot, conversationId: r.conversationId, text: '看看这个文件', attachments: atts });
    const drop = await c.ok<any>('POST', '/api/chat', { botId: bot, conversationId: r.conversationId, text: '这条撤回' });
    // 带附件的排在前面，后面这条为了保持顺序也在等
    const mid = await c.ok<any>('GET', `/api/conversations/${r.conversationId}`);
    assert.deepEqual(mid.followups.map((x: any) => x.status), ['queued', 'queued']);
    await c.ok('DELETE', `/api/conversations/${r.conversationId}/followups/${drop.followupId}`);
    const d = await settle(c, r.conversationId, (x) => x.messages.some((m: any) => /看看这个文件/.test(text(m))) && x.messages.at(-1).role === 'assistant' && x.messages.at(-1).runId !== r.runId);
    const users = d.messages.filter((m: any) => m.role === 'user').map(text);
    assert.equal(users.length, 2);
    assert.match(users[1], /看看这个文件/);
    assert.ok(!JSON.stringify(d.messages).includes('这条撤回'));
    assert.ok(keep.followupId);
    // 已处理的不能再撤回
    assert.equal((await c.req('DELETE', `/api/conversations/${r.conversationId}/followups/${keep.followupId}`)).status, 404);
  });
});
