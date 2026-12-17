import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { Client, mockBot, newTeam, sleep } from './helpers.js';

const MAX_GROUP_TURNS = Math.max(1, Math.floor(Number(process.env.MAX_GROUP_TURNS) || 20));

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
const msgText = (m: any) =>
  typeof m.content.content === 'string'
    ? m.content.content
    : (m.content.content ?? []).filter((p: any) => p.type === 'text').map((p: any) => p.text).join('');
const texts = (d: any) => d.messages.map(msgText).join('\n');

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
    const chain = Array.from({ length: MAX_GROUP_TURNS + 4 }, (_, i) => `交给 ${i % 2 ? '小助理' : '研究员'}：`).join('') + '结束';
    const before = (await c.ok('GET', `/api/conversations/${group}`)).messages.length;
    await c.ok('POST', '/api/chat', { conversationId: group, text: `@小助理 ${chain}` });
    const d = await settle(c, group, 240_000);
    assert.match(texts(d), new RegExp(`已经连续接力 ${MAX_GROUP_TURNS} 次`));
    const handoffs = d.messages.slice(before).filter((m: any) => typeof m.content.content === 'string' && m.content.content.startsWith('【交接：'));
    assert.equal(handoffs.length, MAX_GROUP_TURNS);
  });

  it('改名、改成员；成员必须在本团队', async () => {
    const u = await c.ok('PATCH', `/api/groups/${group}`, { title: '产品讨论 v2', botIds: [b, a] });
    assert.equal(u.title, '产品讨论 v2');
    assert.equal(u.botId, b, '第一个成员成为协调者');
    await c.ok('POST', '/api/chat', { conversationId: group, text: '新的协调者是谁' });
    const d = await settle(c, group);
    assert.equal(speakers(d).at(-1), b);
  });

  it('并发契约：一个 Bot 工作中 @ 其他空闲 Bot 立刻并行启动，且消息 seq 严格递增', async () => {
    await c.ok('PATCH', `/api/groups/${group}`, { title: '产品讨论 v2', botIds: [a, b, e] });
    const before = (await c.ok('GET', `/api/conversations/${group}`)).messages.length;
    await c.ok('POST', '/api/chat', { conversationId: group, text: '@小助理 耗时任务A' });
    await sleep(400);
    const second = await c.ok('POST', '/api/chat', { conversationId: group, text: '@研究员 立刻回复B' });
    assert.ok(second.runId && !second.queued, '空闲的 @研究员 应该立刻并行启动而不是排队');
    const mid = await c.ok('GET', `/api/conversations/${group}`);
    const midRunBots = new Set((mid.activeRuns ?? []).map((r: any) => r.botId));
    assert.ok(midRunBots.has(a), '小助理此时仍在执行耗时任务');
    const d = await settle(c, group);
    const tail = d.messages.slice(before);
    const tailText = tail.map(msgText).join('\n');
    assert.match(tailText, /收到：.*立刻回复B/);
    assert.match(tailText, /耗时任务完成：耗时任务A/);
    // 验证并发写入的 seq 严格递增、无重复
    const seqs = d.messages.map((m: any) => m.seq);
    for (let i = 1; i < seqs.length; i++) assert.ok(seqs[i] > seqs[i - 1], `seq 应严格递增，但 ${seqs[i - 1]} -> ${seqs[i]}`);
  });

  it('并发契约：并行插入的 Bot 先结束时不抢走另一条接力链的交回协调者', async () => {
    const before = (await c.ok('GET', `/api/conversations/${group}`)).messages.length;
    await c.ok('POST', '/api/chat', { conversationId: group, text: '@小助理 交给 研究员：耗时任务C' });
    // 等研究员接手并处于活跃状态
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const cur = await c.ok('GET', `/api/conversations/${group}`);
      if ((cur.activeRuns ?? []).some((r: any) => r.botId === b)) break;
      await sleep(150);
    }
    const side = await c.ok('POST', '/api/chat', { conversationId: group, text: '@工程师 并行快问' });
    assert.ok(side.runId && !side.queued, '工程师应立即并行运行');
    const d = await settle(c, group);
    const tail = d.messages.slice(before);
    const idxResearcherDone = tail.findIndex((m: any) => m.authorBotId === b && msgText(m).includes('耗时任务完成：耗时任务C'));
    const idxReturn = tail.findIndex((m: any) => m.role === 'user' && msgText(m).startsWith('【交回：研究员 → 小助理】'));
    assert.ok(idxResearcherDone >= 0, '研究员应完成耗时任务C');
    assert.ok(idxReturn > idxResearcherDone, '交回协调者必须发生在研究员完成之后，不能被先结束的工程师抢走');
  });

  it('并发契约：目标 Bot 正在本群忙着时，ask_members 重复派活会被执行边界实时拦截', async () => {
    const before = (await c.ok('GET', `/api/conversations/${group}`)).messages.length;
    await c.ok('POST', '/api/chat', { conversationId: group, text: '@研究员 耗时任务D' });
    await sleep(400);
    const coord = await c.ok('POST', '/api/chat', { conversationId: group, text: '@小助理 并行 研究员：重复派活检查' });
    assert.ok(coord.runId && !coord.queued, '小助理应立即并行运行');
    const d = await settle(c, group);
    const tail = d.messages.slice(before);
    const toolText = tail
      .filter((m: any) => m.role === 'tool' || m.role === 'assistant')
      .map((m: any) => JSON.stringify(m.content))
      .join('\n');
    assert.match(toolText, /alreadyBusy|防止重复派活/, 'ask_members 应实时检测到研究员在忙并拦截重复派活');
  });

  it('群聊接力链中途停止后按 runId 重试，成功后仍自动交回协调者', async () => {
    const before = (await c.ok('GET', `/api/conversations/${group}`)).messages.length;
    await c.ok('POST', '/api/chat', { conversationId: group, text: '@小助理 交给 研究员：耗时任务E' });
    // 等研究员接手并运行
    let researcherRunId = '';
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const cur = await c.ok('GET', `/api/conversations/${group}`);
      const r = (cur.activeRuns ?? []).find((x: any) => x.botId === b);
      if (r) { researcherRunId = r.id; break; }
      await sleep(150);
    }
    assert.ok(researcherRunId, '应获取到研究员的 runId');
    await c.ok('POST', `/api/runs/${researcherRunId}/cancel`);
    await settle(c, group);

    // 按失败/停止的 runId 重试：应保留原交回协调者的 GroupChain
    const retried = await c.ok('POST', `/api/runs/${researcherRunId}/retry`, { prompt: '继续完成：已搞定' });
    assert.ok(retried.runId, '应成功创建重试运行');
    const d = await settle(c, group);
    const tailText = d.messages.slice(before).map(msgText).join('\n');
    assert.match(tailText, /【交回：研究员 → 小助理】/, '按 runId 重试成功后应自动继承原接力链并交回协调者');
  });
});
