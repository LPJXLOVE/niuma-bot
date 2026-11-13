import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { addMember, chat, Client, mockBot, newTeam, sleep, waitRun } from './helpers.js';

describe('审计日志与用量', () => {
  let c: Client, teamId: string, bot: string, member: Client;
  before(async () => {
    ({ c, teamId } = await newTeam('审计测试'));
    bot = (await mockBot(c)).id;
    await c.ok('POST', '/api/secrets', { name: 'TEST_TOKEN', kind: 'token', value: 'audit-secret-value-1' });
    member = await addMember(c, teamId, 'audit-member@test.local');
    // 一次需要审批的工具调用（批准） + 一次被拒绝 + 一次使用凭据
    const r1 = await chat(c, bot, '运行命令');
    const d1 = await waitRun(c, r1.conversationId, 'approval');
    await c.ok('POST', `/api/approvals/${d1.pendingApprovals[0].id}`, { decision: 'approve' });
    await waitRun(c, r1.conversationId);
    const r2 = await chat(c, bot, '运行命令');
    const d2 = await waitRun(c, r2.conversationId, 'approval');
    await c.ok('POST', `/api/approvals/${d2.pendingApprovals[0].id}`, { decision: 'deny' });
    await waitRun(c, r2.conversationId);
    await c.ok('PATCH', `/api/bots/${bot}`, { approvalMode: 'auto' });
    const r3 = await chat(c, bot, '用密钥测试一下');
    await waitRun(c, r3.conversationId);
    await sleep(500);
  });

  it('记录工具调用（成功 / 被拒绝）、审批决定、凭据增加与使用、成员变更', async () => {
    const { items } = await c.ok('GET', '/api/audit?limit=200');
    const has = (action: string, pred: (l: any) => boolean = () => true) => items.some((l: any) => l.action === action && pred(l));
    assert.ok(has('tool.call', (l) => l.actorType === 'bot' && l.status === 'ok' && l.detail.tool === 'bash'), '成功的工具调用');
    assert.ok(has('tool.call', (l) => l.status === 'denied'), '被拒绝的工具调用');
    assert.ok(has('approval.decide', (l) => l.actorType === 'user' && l.status === 'denied'), '拒绝的审批');
    assert.ok(has('approval.decide', (l) => l.status === 'ok'), '批准的审批');
    assert.ok(has('secret.create'));
    assert.ok(has('secret.use', (l) => l.summary.includes('TEST_TOKEN')));
    assert.ok(has('member.add', (l) => l.summary.includes('audit-member@test.local')));
    assert.ok(has('bot.create') && has('provider.create'));
  });

  it('审计记录里没有凭据明文', async () => {
    const { items } = await c.ok('GET', '/api/audit?limit=200');
    assert.doesNotMatch(JSON.stringify(items), /audit-secret-value-1/);
  });

  it('按类别、状态过滤，分页', async () => {
    const tools = await c.ok('GET', '/api/audit?category=tools');
    assert.ok(tools.items.length > 0 && tools.items.every((l: any) => l.action === 'tool.call'));
    const problems = await c.ok('GET', '/api/audit?status=error,denied');
    assert.ok(problems.items.every((l: any) => l.status !== 'ok'));
    const page1 = await c.ok('GET', '/api/audit?limit=2');
    assert.equal(page1.items.length, 2);
    assert.equal(page1.hasMore, true);
    const page2 = await c.ok('GET', `/api/audit?limit=2&before=${encodeURIComponent(page1.items[1].createdAt)}`);
    assert.ok(!page2.items.some((l: any) => page1.items.some((x: any) => x.id === l.id)));
  });

  it('普通成员看不到审计日志，但能看用量', async () => {
    assert.equal((await member.get('/api/audit')).status, 403);
    assert.equal((await member.get('/api/usage')).status, 200);
    assert.equal((await member.req('PUT', '/api/settings/limits', { monthlyTokens: 1 })).status, 403);
  });

  it('用量统计：总数、每日、按 Bot', async () => {
    const u = await c.ok('GET', '/api/usage?days=7');
    assert.equal(u.daily.length, 7);
    assert.ok(u.totals.runs >= 3);
    assert.ok(u.totals.inputTokens > 0 && u.totals.outputTokens > 0, JSON.stringify(u.totals));
    const today = u.daily.at(-1);
    assert.ok(today.runs >= 3, JSON.stringify(today));
    assert.equal(u.byBot[0].id, bot);
    assert.ok(u.month.usedTokens > 0);
  });

  it('超过团队每月额度后新任务被拒绝，取消额度后恢复', async () => {
    await c.ok('PUT', '/api/settings/limits', { monthlyTokens: 1 });
    const r = await c.post('/api/chat', { botId: bot, text: '你好' });
    assert.equal(r.status, 429);
    assert.match(r.json.error, /本月 token 用量已达团队上限/);
    await c.ok('PUT', '/api/settings/limits', { monthlyTokens: null });
    const ok = await chat(c, bot, '你好');
    await waitRun(c, ok.conversationId);
    const { items } = await c.ok('GET', '/api/audit?category=admin');
    assert.ok(items.some((l: any) => l.action === 'settings.limits'));
  });
});
