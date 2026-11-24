import assert from 'node:assert/strict';
import { it } from 'node:test';
import { chat, lastToolOutput, mockProvider, newTeam, waitRun } from './helpers.js';

it('主 Bot 审批后创建群聊（含看板目标与自动加入自己），并可启动首条群聊讨论；非主 Bot 不具备建群能力', async () => {
  const { c } = await newTeam('主 Bot 创建群聊');
  const p = await mockProvider(c);
  // 第一个 Bot 自动成为主 Bot
  const boss = await c.ok<{ id: string; isPrimary: boolean }>('POST', '/api/bots', {
    name: '主助理',
    providerId: p.id,
    modelId: 'mock-1',
    approvalMode: 'smart',
  });
  assert.equal(boss.isPrimary, true);
  const designer = await c.ok<{ id: string; isPrimary: boolean }>('POST', '/api/bots', {
    name: '设计师',
    providerId: p.id,
    modelId: 'mock-1',
    approvalMode: 'auto',
  });
  const frontend = await c.ok<{ id: string; isPrimary: boolean }>('POST', '/api/bots', {
    name: '前端',
    providerId: p.id,
    modelId: 'mock-1',
    approvalMode: 'auto',
  });
  assert.equal(designer.isPrimary, false);

  // 1. smart 模式下调用 create_group 触发审批；传入 Bot 名称 + 看板目标
  const run = await chat(
    c,
    boss.id,
    `调用工具 create_group ${JSON.stringify({ title: '首页改版小组', botIds: ['主助理', '设计师', frontend.id], goal: '本周完成新版首页稿与前端落地' })}`,
  );
  const pending = await waitRun(c, run.conversationId, 'approval');
  assert.equal(pending.pendingApprovals[0].toolName, 'create_group');
  assert.equal((await c.ok('GET', '/api/groups')).length, 0);
  await c.ok('POST', `/api/approvals/${pending.pendingApprovals[0].id}`, { decision: 'approve' });

  const result = lastToolOutput(await waitRun(c, run.conversationId));
  assert.equal(result.ok, true);
  assert.equal(result.title, '首页改版小组');
  assert.equal(result.chatUrl, `/g/${result.groupId}`);
  assert.equal(result.coordinator.id, boss.id);
  assert.deepEqual(result.members.map((m: any) => m.id), [boss.id, designer.id, frontend.id]);

  const groups = await c.ok<any[]>('GET', '/api/groups');
  assert.equal(groups.length, 1);
  assert.equal(groups[0].id, result.groupId);
  const board = await c.ok<any>('GET', `/api/groups/${result.groupId}/board`);
  assert.equal(board.board.goal, '本周完成新版首页稿与前端落地');

  // 2. auto 模式下只传 1 位队友 → 自动把自己加入并排第一位作为协调者，同时用 openingMessage 启动讨论
  await c.ok('PATCH', `/api/bots/${boss.id}`, { approvalMode: 'auto' });
  const quick = await chat(
    c,
    boss.id,
    `调用工具 create_group ${JSON.stringify({ title: '设计评审群', botIds: ['设计师'], openingMessage: '请开始讨论新版视觉方向' })}`,
  );
  const quickRes = lastToolOutput(await waitRun(c, quick.conversationId));
  assert.equal(quickRes.ok, true);
  assert.equal(quickRes.started, true);
  assert.equal(quickRes.coordinator.id, boss.id);
  assert.deepEqual(quickRes.members.map((m: any) => m.id), [boss.id, designer.id]);
  const groupConv = await waitRun(c, quickRes.groupId);
  assert.ok(groupConv.messages.some((m: any) => m.role === 'assistant'), '建群后应自动启动并产出回复');

  // 3. 非主 Bot 不能调用 create_group（工具集里不包含）
  const subRun = await chat(
    c,
    designer.id,
    `调用工具 create_group ${JSON.stringify({ title: '私自拉群', botIds: [designer.id, frontend.id] })}`,
  );
  const subDone = await waitRun(c, subRun.conversationId);
  assert.equal(lastToolOutput(subDone), undefined);
  assert.equal((await c.ok<any[]>('GET', '/api/groups')).length, 2);
});

it('群聊定时任务：支持接口/建群/群内对话创建、@指定发言人、协调者变更同步与删群清理', async () => {
  const { c } = await newTeam('群聊定时任务');
  const p = await mockProvider(c);
  const boss = await c.ok<{ id: string }>('POST', '/api/bots', { name: '协调官', providerId: p.id, modelId: 'mock-1', approvalMode: 'auto' });
  const designer = await c.ok<{ id: string }>('POST', '/api/bots', { name: '设计师', providerId: p.id, modelId: 'mock-1', approvalMode: 'auto' });
  const writer = await c.ok<{ id: string }>('POST', '/api/bots', { name: '文案', providerId: p.id, modelId: 'mock-1', approvalMode: 'auto' });

  // 1. 主 Bot 建群时顺便配置群聊定时任务
  const createRun = await chat(
    c,
    boss.id,
    `调用工具 create_group ${JSON.stringify({
      title: '每日内容小组',
      botIds: ['协调官', '设计师', '文案'],
      routine: { name: '晨会同步', trigger: 'cron', cron: '0 9 * * 1-5', prompt: '汇总今日内容排期' },
    })}`,
  );
  const created = lastToolOutput(await waitRun(c, createRun.conversationId));
  assert.equal(created.ok, true);
  assert.equal(created.routine?.name, '晨会同步');
  const groupId = created.groupId as string;

  // 群定时任务只出现在群列表，不污染单 Bot 私聊定时任务列表
  const groupRoutines1 = await c.ok<any[]>('GET', `/api/groups/${groupId}/routines`);
  assert.equal(groupRoutines1.length, 1);
  assert.equal(groupRoutines1[0].name, '晨会同步');
  assert.equal((await c.ok<any[]>('GET', `/api/bots/${boss.id}/routines`)).length, 0);

  // 2. 通过群聊 API 新建带 @设计师 的定时任务并立即运行 → 应在群聊里由设计师发言
  const atRoutine = await c.ok<any>('POST', `/api/groups/${groupId}/routines`, {
    name: '视觉巡检',
    triggerType: 'cron',
    cron: '0 10 * * *',
    prompt: '@设计师 检查今日视觉素材并同步结论',
  });
  const fired = await c.ok<any>('POST', `/api/routines/${atRoutine.id}/run`);
  assert.equal(fired.conversationId, groupId);
  const convAfterRun = await waitRun(c, groupId);
  const assistantAuthors = convAfterRun.messages.filter((m: any) => m.role === 'assistant').map((m: any) => m.authorBotId);
  assert.ok(assistantAuthors.includes(designer.id), '带 @设计师 的群聊定时任务应唤醒设计师发言');

  // 3. 在群聊里调用 create_routine → 自动绑定到当前群聊而非私聊
  const inGroupCreate = await c.ok<any>('POST', '/api/chat', {
    conversationId: groupId,
    text: `调用工具 create_routine ${JSON.stringify({ name: '周五复盘', trigger: 'cron', cron: '0 17 * * 5', prompt: '整理本周产出' })}`,
  });
  await waitRun(c, inGroupCreate.conversationId);
  const groupRoutines2 = await c.ok<any[]>('GET', `/api/groups/${groupId}/routines`);
  assert.equal(groupRoutines2.length, 3);
  assert.ok(groupRoutines2.some((r) => r.name === '周五复盘'));
  assert.equal((await c.ok<any[]>('GET', `/api/bots/${boss.id}/routines`)).length, 0);

  // 4. 变更群协调者 → 群定时任务归属 botId 同步切换
  await c.ok('PATCH', `/api/groups/${groupId}`, { botIds: [writer.id, boss.id, designer.id] });
  const groupRoutines3 = await c.ok<any[]>('GET', `/api/groups/${groupId}/routines`);
  assert.ok(groupRoutines3.every((r) => r.botId === writer.id));

  // 5. 删除群聊 → 绑定的定时任务一并清理
  await c.ok('DELETE', `/api/conversations/${groupId}`);
  const checkDeleted = await c.get(`/api/routines/${atRoutine.id}/runs`);
  assert.equal(checkDeleted.status, 404);
});

it('群聊内对本群成员调用 delegate_task 会被引导改用 handoff/ask_members，对群外成员仍可委派', async () => {
  const { c } = await newTeam('群内协作引导');
  const p = await mockProvider(c);
  const coord = await c.ok<{ id: string }>('POST', '/api/bots', { name: '群协调者', providerId: p.id, modelId: 'mock-1', approvalMode: 'auto' });
  const insider = await c.ok<{ id: string }>('POST', '/api/bots', { name: '群内文案', providerId: p.id, modelId: 'mock-1', approvalMode: 'auto' });
  const outsider = await c.ok<{ id: string }>('POST', '/api/bots', { name: '群外法务', providerId: p.id, modelId: 'mock-1', approvalMode: 'auto' });

  const g = await c.ok<{ id: string }>('POST', '/api/groups', { title: '内容制作群', botIds: [coord.id, insider.id] });

  // 对本群已有成员调 delegate_task → 明确拒绝并提示用 handoff / ask_members
  const bad = await c.ok<any>('POST', '/api/chat', {
    conversationId: g.id,
    text: `调用工具 delegate_task ${JSON.stringify({ botId: insider.id, task: '写一段初稿' })}`,
  });
  const badOut = lastToolOutput(await waitRun(c, bad.conversationId));
  assert.match(badOut.error ?? '', /handoff/);
  assert.match(badOut.error ?? '', /ask_members/);

  // 对群外成员调 delegate_task → 正常允许
  const ok = await c.ok<any>('POST', '/api/chat', {
    conversationId: g.id,
    text: `调用工具 delegate_task ${JSON.stringify({ botId: outsider.id, task: '帮忙看一段免责声明' })}`,
  });
  const okOut = lastToolOutput(await waitRun(c, ok.conversationId));
  assert.equal(okOut.ok, true);
  assert.equal(okOut.botId, outsider.id);
});
