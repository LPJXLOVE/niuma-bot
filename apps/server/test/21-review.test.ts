import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { addMember, chat, Client, lastText, mockBot, newTeam, sleep, waitRun } from './helpers.js';
import { T } from './env.js';

const texts = (d: any) =>
  d.messages.map((m: any) => (typeof m.content.content === 'string' ? m.content.content : (m.content.content ?? []).filter((p: any) => p.type === 'text').map((p: any) => p.text).join(''))).join('\n');

async function until<T>(fn: () => Promise<T | undefined | null | false>, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(400);
  }
  throw new Error('等待超时');
}

describe('审阅卡片 & 群聊里区分是谁说的', () => {
  let c: Client, member: Client, other: Client, teamId: string, bot: string, bot2: string;

  before(async () => {
    ({ c, teamId } = await newTeam('审阅测试'));
    ({ c: other } = await newTeam('审阅测试-外人'));
    member = await addMember(c, teamId, 'reviewer-bob@test.local');
    bot = (await mockBot(c, { name: '写手', approvalMode: 'auto' })).id;
    bot2 = (await mockBot(c, { name: '编辑', approvalMode: 'auto' })).id;
  });

  it('Bot 提交审阅 → 用户要求修改 → 意见回到 Bot', async () => {
    const r = await chat(c, bot, `调用工具 request_review ${JSON.stringify({ title: '周报初稿', summary: '重点看数据部分' })}`);
    await waitRun(c, r.conversationId);
    const [rev] = await c.ok('GET', `/api/reviews?conversationId=${r.conversationId}`);
    assert.equal(rev.status, 'pending');
    assert.equal(rev.title, '周报初稿');
    const notes = await c.ok('GET', '/api/notifications');
    assert.ok(notes.some((n: any) => n.title === '请你审阅：周报初稿' && n.kind === 'approval'));
    assert.equal((await other.req('GET', `/api/reviews/${rev.id}`)).status, 404);
    assert.equal((await c.req('POST', `/api/reviews/${rev.id}`, { decision: 'changes' })).status, 400, '要求修改必须写意见');

    const done = await member.ok('POST', `/api/reviews/${rev.id}`, { decision: 'changes', feedback: '第二段数据过时了' });
    assert.equal(done.status, 'changes_requested');
    assert.equal(done.decidedByName, 'reviewer-bob');
    assert.equal((await c.req('POST', `/api/reviews/${rev.id}`, { decision: 'approve' })).status, 409, '已经有结论');

    const d = await until(async () => {
      const x = await c.ok('GET', `/api/conversations/${r.conversationId}`);
      return !x.activeRun && /【审阅结果：周报初稿】需要修改（reviewer-bob）\n第二段数据过时了/.test(texts(x)) && x.messages.at(-1).role === 'assistant' ? x : null;
    });
    assert.match(lastText(d), /收到/);
  });

  it('群聊：Bot 能看出是哪位成员说的', async () => {
    const g = await c.ok('POST', '/api/groups', { title: '写作组', botIds: [bot, bot2] });
    await member.ok('POST', '/api/chat', { conversationId: g.id, text: '我是谁' });
    const d = await until(async () => {
      const x = await c.ok('GET', `/api/conversations/${g.id}`);
      return !x.activeRun && x.messages.some((m: any) => m.role === 'assistant') ? x : null;
    });
    assert.match(texts(d), /你是 reviewer-bob/);
    const userMsg = d.messages.find((m: any) => m.role === 'user');
    assert.equal(d.authors[userMsg.authorUserId], 'reviewer-bob');

    await c.ok('POST', '/api/chat', { conversationId: g.id, text: '我是谁' });
    const owner = T.owner.email.split('@')[0];
    await until(async () => {
      const x = await c.ok('GET', `/api/conversations/${g.id}`);
      return !x.activeRun && new RegExp(`你是 ${owner}`).test(texts(x)) ? x : null;
    });
  });

  it('群聊里的审阅：通过后唤醒提交的 Bot', async () => {
    const g = await c.ok('POST', '/api/groups', { title: '审阅组', botIds: [bot, bot2] });
    await c.ok('POST', '/api/chat', { conversationId: g.id, text: `@编辑 调用工具 request_review ${JSON.stringify({ title: '封面文案' })}` });
    const rev = await until(async () => (await c.ok('GET', `/api/reviews?conversationId=${g.id}`))[0]);
    assert.equal(rev.botId, bot2);
    await until(async () => !(await c.ok('GET', `/api/conversations/${g.id}`)).activeRun);
    await c.ok('POST', `/api/reviews/${rev.id}`, { decision: 'approve', feedback: '不错' });
    const d = await until(async () => {
      const x = await c.ok('GET', `/api/conversations/${g.id}`);
      const i = x.messages.findIndex((m: any) => /【审阅结果：封面文案】通过/.test(JSON.stringify(m.content)));
      return i >= 0 && !x.activeRun && x.messages.slice(i + 1).some((m: any) => m.role === 'assistant' && m.authorBotId === bot2) ? x : null;
    });
    assert.ok(d);
  });

  it('审阅取消：结案为 cancelled 且不唤醒 Bot', async () => {
    const r = await chat(c, bot, `调用工具 request_review ${JSON.stringify({ title: '待放弃选题' })}`);
    await waitRun(c, r.conversationId);
    const [rev] = await c.ok('GET', `/api/reviews?conversationId=${r.conversationId}`);
    assert.equal(rev.status, 'pending');
    const before = await c.ok('GET', `/api/conversations/${r.conversationId}`);

    const done = await member.ok('POST', `/api/reviews/${rev.id}`, { decision: 'cancel' });
    assert.equal(done.status, 'cancelled');
    assert.equal(done.decidedByName, 'reviewer-bob');
    assert.equal((await c.req('POST', `/api/reviews/${rev.id}`, { decision: 'approve' })).status, 409, '取消后不可再审批');

    await sleep(600);
    const after = await c.ok('GET', `/api/conversations/${r.conversationId}`);
    assert.equal(after.activeRun, null);
    assert.equal(after.messages.length, before.messages.length);
  });
});
