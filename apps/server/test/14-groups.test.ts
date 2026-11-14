import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { Client, mockBot, newTeam, sleep } from './helpers.js';

/** 等群聊彻底安静：没有进行中的任务，且一段时间内没有新任务 */
async function settle(c: Client, convId: string, ms = 120_000) {
  const end = Date.now() + ms;
  let quiet = 0;
  while (Date.now() < end) {
    const d = await c.ok('GET', `/api/conversations/${convId}`);
    quiet = d.activeRun ? 0 : quiet + 1;
    if (quiet >= 4) return d;
    await sleep(500);
  }
  throw new Error('群聊没有安静下来');
}

const speakers = (d: any, from = 0) => {
  const out: string[] = [];
  for (const m of d.messages.slice(from)) if (m.role === 'assistant' && m.authorBotId && out.at(-1) !== m.authorBotId) out.push(m.authorBotId);
  return out;
};
const texts = (d: any) =>
  d.messages.map((m: any) => (typeof m.content.content === 'string' ? m.content.content : (m.content.content ?? []).filter((p: any) => p.type === 'text').map((p: any) => p.text).join(''))).join('\n');

describe('群聊协作', () => {
  let c: Client, a: string, b: string, e: string, group: string;
  before(async () => {
    ({ c } = await newTeam('群聊测试'));
    a = (await mockBot(c, { name: '小助理', approvalMode: 'auto' })).id;
    b = (await mockBot(c, { name: '研究员', approvalMode: 'auto' })).id;
    e = (await mockBot(c, { name: '工程师', approvalMode: 'auto' })).id;
  });

  it('创建群聊：至少 2 个 Bot，不能加别的团队的 Bot', async () => {
    assert.equal((await c.post('/api/groups', { title: 'x', botIds: [a] })).status, 400);
    assert.equal((await c.post('/api/groups', { title: 'x', botIds: [a, a] })).status, 400);
    const { c: other } = await newTeam('群聊别队');
    const foreign = (await mockBot(other)).id;
    assert.equal((await c.post('/api/groups', { title: 'x', botIds: [a, foreign] })).status, 404);
    const g = await c.ok('POST', '/api/groups', { title: '产品讨论', botIds: [a, b, e] });
    group = g.id;
    assert.equal(g.kind, 'group');
    const list = await c.ok('GET', '/api/groups');
    assert.deepEqual(list[0].members.map((m: any) => m.name), ['小助理', '研究员', '工程师']);
    // 单聊列表里不出现群聊
    assert.ok(!(await c.ok('GET', `/api/conversations?botId=${a}`)).some((x: any) => x.id === group));
    assert.equal((await other.get(`/api/conversations/${group}`)).status, 404);
  });

  it('不 @ 时由协调者回答', async () => {
    await c.ok('POST', '/api/chat', { conversationId: group, text: '大家好' });
    const d = await settle(c, group);
    assert.deepEqual(speakers(d), [a]);
  });

  it('@ 多个成员时按顺序依次回答；后发言的能看到前面的人说了什么', async () => {
    const before = (await c.ok('GET', `/api/conversations/${group}`)).messages.length;
    await c.ok('POST', '/api/chat', { conversationId: group, text: '@研究员 @工程师 复述你看到的' });
    const d = await settle(c, group);
    assert.deepEqual(speakers(d, before), [b, e]);
    const last = d.messages.filter((m: any) => m.authorBotId === e).at(-1).content.content;
    const text = typeof last === 'string' ? last : last.map((p: any) => p.text).join('');
    assert.match(text, /\[研究员\]：收到/, '工程师应该看到研究员的发言');
    assert.match(text, /@研究员 @工程师 复述你看到的/);
  });

  it('handoff：协调者交给研究员，研究员做完自动交回协调者汇总', async () => {
    const before = (await c.ok('GET', `/api/conversations/${group}`)).messages.length;
    await c.ok('POST', '/api/chat', { conversationId: group, text: '@小助理 交给 研究员：查一下竞品资料' });
    const d = await settle(c, group);
    assert.deepEqual(speakers(d, before), [a, b, a]);
    assert.match(texts(d), /【交接：小助理 → 研究员】查一下竞品资料/);
    assert.match(texts(d), /【交回：研究员 → 小助理】/);
    assert.match(texts(d), /最终结论/);
  });

  it('Bot 之间连续接力有上限，超过后停下来等用户', async () => {
    const chain = Array.from({ length: 12 }, (_, i) => `交给 ${i % 2 ? '小助理' : '研究员'}：`).join('') + '结束';
    const before = (await c.ok('GET', `/api/conversations/${group}`)).messages.length;
    await c.ok('POST', '/api/chat', { conversationId: group, text: `@小助理 ${chain}` });
    const d = await settle(c, group, 240_000);
    assert.match(texts(d), /已经连续接力 8 次/);
    const handoffs = d.messages.slice(before).filter((m: any) => typeof m.content.content === 'string' && m.content.content.startsWith('【交接：'));
    assert.equal(handoffs.length, 8);
  });

  it('改名、改成员；成员必须在本团队', async () => {
    const u = await c.ok('PATCH', `/api/groups/${group}`, { title: '产品讨论 v2', botIds: [b, a] });
    assert.equal(u.title, '产品讨论 v2');
    assert.equal(u.botId, b, '第一个成员成为协调者');
    await c.ok('POST', '/api/chat', { conversationId: group, text: '新的协调者是谁' });
    const d = await settle(c, group);
    assert.equal(speakers(d).at(-1), b);
  });
});
