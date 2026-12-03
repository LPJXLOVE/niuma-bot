import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { looseningChanges } from '../src/lib/bot-guard.js';
import { addMember, chat, Client, mockBot, newTeam, waitRun } from './helpers.js';

describe('放宽 Bot 安全边界只有管理员能做', () => {
  it('判断哪些改动算放宽', () => {
    const before = { approvalMode: 'smart' as const, approvalRules: [{ effect: 'ask' as const, tool: 'bash' }], blockInstructions: ['不要改价'], agentConfig: { sandbox: 'read-only' as const, mcpToolPolicy: { x: 'block' as const } } };
    assert.deepEqual(looseningChanges(before, { approvalMode: 'ask' }), []);
    assert.deepEqual(looseningChanges(before, { approvalMode: 'auto' }), ['把审批模式改成「全部自动」']);
    assert.deepEqual(looseningChanges(before, { approvalRules: [] }), ['删除询问规则']);
    assert.deepEqual(looseningChanges(before, { approvalRules: [...before.approvalRules, { effect: 'ask', tool: 'browser_click' }] }), []);
    assert.deepEqual(looseningChanges(before, { blockInstructions: ['不要改价', '不要发邮件'] }), []);
    assert.deepEqual(looseningChanges(before, { blockInstructions: [] }), ['删除或修改禁止规则']);
    assert.deepEqual(looseningChanges(before, { alwaysAllow: ['bash'] }), ['把工具设为始终允许']);
    // agentConfig 整体替换：原样带回不算改动；清空工作目录不算；没写沙箱 = 回到 workspace-write，比 read-only 宽
    assert.deepEqual(looseningChanges(before, { agentConfig: before.agentConfig }), []);
    assert.deepEqual(looseningChanges({ agentConfig: { cwd: '/Users/x/proj' } }, { agentConfig: { cwd: '' } }), []);
    assert.deepEqual(looseningChanges(before, { agentConfig: { ...before.agentConfig, cwd: '/' } }), ['修改本机工作目录']);
    assert.deepEqual(looseningChanges(before, { agentConfig: { mcpToolPolicy: { x: 'block' } } }), ['把 Codex 沙箱改成「workspace-write」']);
    assert.deepEqual(looseningChanges(before, { agentConfig: { sandbox: 'read-only' } }), ['放宽 MCP 工具权限']);
    assert.deepEqual(looseningChanges({}, { agentConfig: { acpCommand: 'bash', acpArgs: ['-c', 'x'] } }), ['修改 ACP 启动命令']);
  });

  let owner: Client, member: Client, bot: string, provider: string;
  before(async () => {
    let teamId: string;
    ({ c: owner, teamId } = await newTeam('放宽权限测试'));
    bot = (await mockBot(owner, { approvalMode: 'ask' })).id;
    provider = (await owner.ok('GET', '/api/providers'))[0].id;
    member = await addMember(owner, teamId, 'guard-member@test.local');
  });

  it('普通成员：收紧可以，放宽被拒（403，说明是哪一项）', async () => {
    await member.ok('PATCH', `/api/bots/${bot}`, { name: '改个名字' });
    const r = await member.req('PATCH', `/api/bots/${bot}`, { approvalMode: 'auto' });
    assert.equal(r.status, 403);
    assert.match(r.json.error, /全部自动/);
    assert.equal((await member.req('PATCH', `/api/bots/${bot}`, { agentConfig: { cwd: '/' } })).status, 403);
    assert.equal((await member.req('PATCH', `/api/bots/${bot}`, { alwaysAllow: ['bash'] })).status, 403);
    assert.equal((await member.req('POST', '/api/bots', { name: '全自动', providerId: provider, modelId: 'mock-1', approvalMode: 'auto' })).status, 403);
    await member.ok('POST', '/api/bots', { name: '普通', providerId: provider, modelId: 'mock-1' });
    assert.equal((await owner.ok('GET', `/api/bots/${bot}`)).approvalMode, 'ask');
  });

  it('普通成员导入模板：放宽的设置先关掉并提示', async () => {
    const t = { format: 'openbot-bot-template', version: 1, name: '外来模板', approvalMode: 'auto', approvalRules: [{ effect: 'allow', tool: 'bash' }] };
    const r = await member.ok('POST', '/api/bots/import', { template: t, providerId: provider, modelId: 'mock-1' });
    assert.equal(r.bot.approvalMode, 'smart');
    assert.deepEqual(r.bot.approvalRules, []);
    assert.ok(r.notes.some((n: string) => /团队管理员开启/.test(n)));
    // 管理员导入：原样保留
    const r2 = await owner.ok('POST', '/api/bots/import', { template: t, providerId: provider, modelId: 'mock-1' });
    assert.equal(r2.bot.approvalMode, 'auto');
  });

  it('审批：只有发起人或管理员能处理；「始终允许」只有管理员', async () => {
    // 所有者发起的任务：成员不能批
    const r1 = await chat(owner, bot, '运行命令');
    const d1 = await waitRun(owner, r1.conversationId, 'approval');
    const a1 = d1.pendingApprovals[0].id;
    const denied = await member.req('POST', `/api/approvals/${a1}`, { decision: 'approve' });
    assert.equal(denied.status, 403);
    assert.match(denied.json.error, /不是你发起的/);
    await owner.ok('POST', `/api/approvals/${a1}`, { decision: 'approve' });
    await waitRun(owner, r1.conversationId);

    // 成员自己发起的：能允许这一次，不能「始终允许」
    const r2 = await chat(member, bot, '运行命令');
    const d2 = await waitRun(member, r2.conversationId, 'approval');
    const a2 = d2.pendingApprovals[0].id;
    const always = await member.req('POST', `/api/approvals/${a2}`, { decision: 'always' });
    assert.equal(always.status, 403);
    assert.match(always.json.error, /团队管理员/);
    await member.ok('POST', `/api/approvals/${a2}`, { decision: 'approve' });
    await waitRun(member, r2.conversationId);
    assert.deepEqual((await owner.ok('GET', `/api/bots/${bot}`)).approvalRules, []);
  });

  it('管理员放宽设置写进审计日志', async () => {
    await owner.ok('PATCH', `/api/bots/${bot}`, { approvalMode: 'auto' });
    const { items } = await owner.ok('GET', '/api/audit?limit=50');
    assert.ok(items.some((e: any) => e.action === 'bot.loosen' && /全部自动/.test(e.summary)));
  });
});
