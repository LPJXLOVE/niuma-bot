import assert from 'node:assert/strict';
import { it } from 'node:test';
import { chat, lastText, lastToolOutput, mockProvider, newTeam, sleep, waitRun } from './helpers.js';

it('群聊产线空间：项目设定持久化与继承、按期次开独立话题、成员变更同步、侧栏去重与 Bot 概览群聊回退', async () => {
  const { c } = await newTeam('群聊产线空间测试');
  const p = await mockProvider(c);
  const coord = await c.ok<{ id: string }>('POST', '/api/bots', { name: '主编', providerId: p.id, modelId: 'mock-1', approvalMode: 'auto' });
  const writer = await c.ok<{ id: string }>('POST', '/api/bots', { name: '文案', providerId: p.id, modelId: 'mock-1', approvalMode: 'auto' });
  const designer = await c.ok<{ id: string }>('POST', '/api/bots', { name: '视觉', providerId: p.id, modelId: 'mock-1', approvalMode: 'auto' });

  // 1. 创建群聊（带产线项目设定）
  const group = await c.ok<{ id: string }>('POST', '/api/groups', {
    title: '科技公众号产线',
    botIds: [coord.id, writer.id],
    project: {
      workdir: '/workspace/projects/tech-mp',
      capabilities: '已配置微信 API 上传脚本，不走浏览器扫码',
      sop: '先定选题，再由文案写初稿，最后验收发布',
    },
  });

  // Bot 概览：没有私聊记录的 Bot 应回退展示所在群聊，不再空白
  const overview = await c.ok<any[]>('GET', '/api/bots/overview');
  const writerCard = overview.find((b) => b.id === writer.id);
  // 群名单独给（groupTitle），由网页按语言拼成「在群聊「…」协作」；没有私聊时 preview 为空
  assert.equal(writerCard?.groupTitle, '科技公众号产线');
  assert.equal(writerCard?.preview, '');

  // 修改当前看板不应抹掉群级 project 设定
  await c.ok('PATCH', `/api/groups/${group.id}/board`, { goal: '第 1 期目标', notes: '第 1 期备注' });
  const conv1 = await c.ok<any>('GET', `/api/conversations/${group.id}`);
  assert.equal(conv1.groupProject?.workdir, '/workspace/projects/tech-mp');
  assert.equal(conv1.isTopic, false);

  // 2. 新开独立期次话题（带初始目标与开场消息）
  const created = await c.ok<{ topic: { id: string; title: string }; started: boolean }>('POST', `/api/groups/${group.id}/topics`, {
    title: '第 2 期 · MCP 教程',
    goal: '完成 MCP 实操教程并发布草稿',
    openingMessage: '开始第 2 期制作',
  });
  assert.equal(created.started, true);
  const topicId = created.topic.id;
  await waitRun(c, topicId);

  // 子话题拥有独立看板与消息流，同时继承根群聊的 project 设定
  const topicConv = await c.ok<any>('GET', `/api/conversations/${topicId}`);
  assert.equal(topicConv.rootGroupId, group.id);
  assert.equal(topicConv.rootGroupTitle, '科技公众号产线');
  assert.equal(topicConv.isTopic, true);
  assert.equal(topicConv.groupProject?.workdir, '/workspace/projects/tech-mp');
  assert.equal(topicConv.groupProject?.capabilities, '已配置微信 API 上传脚本，不走浏览器扫码');
  const topicBoard = await c.ok<any>('GET', `/api/groups/${topicId}/board`);
  assert.equal(topicBoard.board.goal, '完成 MCP 实操教程并发布草稿');
  const rootBoard = await c.ok<any>('GET', `/api/groups/${group.id}/board`);
  assert.equal(rootBoard.board.goal, '第 1 期目标');

  // 侧边栏 /api/groups 仍然只显示 1 个根群聊（不污染侧栏），且 topicCount = 2
  const groups = await c.ok<any[]>('GET', '/api/groups');
  assert.equal(groups.length, 1);
  assert.equal(groups[0].id, group.id);
  assert.equal(groups[0].topicCount, 2);

  // /api/groups/:id/topics 列出根话题和子话题
  const topicsRes = await c.ok<any>('GET', `/api/groups/${topicId}/topics`);
  assert.equal(topicsRes.rootGroupId, group.id);
  assert.equal(topicsRes.topics.length, 2);

  // 3. 修改根群聊成员和项目设定 → 子话题同步生效
  await c.ok('PATCH', `/api/groups/${group.id}`, {
    botIds: [writer.id, coord.id, designer.id],
    project: { workdir: '/workspace/projects/tech-mp-v2', capabilities: 'API v2', sop: '新 SOP' },
  });
  const topicAfterPatch = await c.ok<any>('GET', `/api/conversations/${topicId}`);
  assert.deepEqual(topicAfterPatch.members, [writer.id, coord.id, designer.id]);
  assert.equal(topicAfterPatch.groupProject?.workdir, '/workspace/projects/tech-mp-v2');

  // 4. 删除子话题不影响根群聊；删除根群聊级联清理子话题
  const topic3 = await c.ok<{ topic: { id: string } }>('POST', `/api/groups/${group.id}/topics`, { title: '第 3 期' });
  await c.ok('DELETE', `/api/conversations/${topicId}`);
  assert.equal((await c.ok<any>('GET', `/api/groups/${group.id}/topics`)).topics.length, 2);
  await c.ok('DELETE', `/api/conversations/${group.id}`);
  assert.equal((await c.get(`/api/conversations/${topic3.topic.id}`)).status, 404);
});

it('产线项目设定自动维护：create_group 初始化 + 子话题内 board_update 增量合并到根群并跨期继承', async () => {
  const { c } = await newTeam('产线设定自动维护测试');
  const p = await mockProvider(c);
  const boss = await c.ok<{ id: string }>('POST', '/api/bots', { name: '主协调', providerId: p.id, modelId: 'mock-1', approvalMode: 'auto' });
  const helper = await c.ok<{ id: string }>('POST', '/api/bots', { name: '排版', providerId: p.id, modelId: 'mock-1', approvalMode: 'auto' });

  // 1. 主 Bot 建群时直接初始化 project
  const createdRun = await chat(
    c,
    boss.id,
    `调用工具 create_group ${JSON.stringify({
      title: '自动维护产线',
      botIds: ['主协调', '排版'],
      project: { workdir: '/workspace/projects/auto-line', capabilities: '微信草稿箱 API 已就绪' },
    })}`,
  );
  const createdOut = lastToolOutput(await waitRun(c, createdRun.conversationId));
  assert.equal(createdOut.ok, true);
  assert.equal(createdOut.project?.workdir, '/workspace/projects/auto-line');
  assert.equal(createdOut.project?.capabilities, '微信草稿箱 API 已就绪');
  const groupId = createdOut.groupId as string;

  // 2. 新开第 2 期话题，并在子话题内用 board_update 仅增量写入 sop 与当期目标
  const t2 = await c.ok<{ topic: { id: string } }>('POST', `/api/groups/${groupId}/topics`, { title: '第 2 期' });
  await c.ok('POST', '/api/chat', {
    conversationId: t2.topic.id,
    text: `调用工具 board_update ${JSON.stringify({
      goal: '第 2 期交付目标',
      project: { sop: '1. 先定大纲 2. 封面统一 16:9 3. 发布前审校' },
    })}`,
  });
  const t2Done = await waitRun(c, t2.topic.id);
  const updateOut = lastToolOutput(t2Done);
  assert.equal(updateOut.ok, true);
  assert.equal(updateOut.project?.workdir, '/workspace/projects/auto-line');
  assert.equal(updateOut.project?.capabilities, '微信草稿箱 API 已就绪');
  assert.equal(updateOut.project?.sop, '1. 先定大纲 2. 封面统一 16:9 3. 发布前审校');

  // 3. 子话题的 board 接口即时返回根群合并后的 project，且不影响未传入的旧字段
  const t2Board = await c.ok<any>('GET', `/api/groups/${t2.topic.id}/board`);
  assert.equal(t2Board.board.goal, '第 2 期交付目标');
  assert.equal(t2Board.project?.workdir, '/workspace/projects/auto-line');
  assert.equal(t2Board.project?.capabilities, '微信草稿箱 API 已就绪');
  assert.equal(t2Board.project?.sop, '1. 先定大纲 2. 封面统一 16:9 3. 发布前审校');

  // 4. 再开第 3 期话题，自动继承完整 3 项产线项目设定
  const t3 = await c.ok<{ topic: { id: string } }>('POST', `/api/groups/${groupId}/topics`, { title: '第 3 期' });
  const t3Conv = await c.ok<any>('GET', `/api/conversations/${t3.topic.id}`);
  assert.deepEqual(t3Conv.groupProject, {
    workdir: '/workspace/projects/auto-line',
    capabilities: '微信草稿箱 API 已就绪',
    sop: '1. 先定大纲 2. 封面统一 16:9 3. 发布前审校',
  });

  // 5. 期次产出严格隔离：第 2 期发布的页面只出现在第 2 期，不串进根群聊的共享产出与资料库
  await c.ok('POST', '/api/chat', { conversationId: t2.topic.id, text: '发布页面' });
  await waitRun(c, t2.topic.id);
  const t2BoardAfterPage = await c.ok<any>('GET', `/api/groups/${t2.topic.id}/board`);
  const rootBoardAfterPage = await c.ok<any>('GET', `/api/groups/${groupId}/board`);
  assert.equal(t2BoardAfterPage.outputs.length, 1);
  assert.equal(rootBoardAfterPage.outputs.length, 0, '根群聊共享产出不应混入子期次产物');
  const t2Artifacts = await c.ok<any[]>('GET', `/api/conversations/${t2.topic.id}/artifacts`);
  const rootArtifacts = await c.ok<any[]>('GET', `/api/conversations/${groupId}/artifacts`);
  assert.equal(t2Artifacts.length, 1);
  assert.equal(rootArtifacts.length, 0, '根群聊资料库不应混入子期次产物');

  // 6. 子话题内创建定时任务应自动锚定到根群聊，且删除该子话题不会误删群定时任务
  await c.ok('POST', '/api/chat', { conversationId: t2.topic.id, text: '每天提醒我们复盘' });
  const routineRes = lastToolOutput(await waitRun(c, t2.topic.id));
  assert.equal(routineRes.ok, true);
  assert.equal(routineRes.scope, 'group');
  assert.equal(routineRes.groupId, groupId, '子话题创建的定时任务必须归属根群聊');
  const groupRoutines = await c.ok<any[]>('GET', `/api/groups/${groupId}/routines`);
  assert.equal(groupRoutines.length, 1);
  await c.ok('DELETE', `/api/conversations/${t2.topic.id}`);
  assert.equal((await c.ok<any[]>('GET', `/api/groups/${groupId}/routines`)).length, 1, '删除子话题不应删除根群定时任务');

  // 7. 并行分派 ask_members 的子线程同样自动继承根群产线项目设定
  await c.ok('POST', '/api/chat', { conversationId: t3.topic.id, text: '并行 排版：回显系统提示' });
  let t3Fanout: any;
  for (let i = 0; i < 60; i++) {
    t3Fanout = await waitRun(c, t3.topic.id);
    if (t3Fanout.messages.some((m: any) => typeof m.content?.content === 'string' && m.content.content.includes('【成员回复：'))) break;
    await sleep(400);
  }
  const fanoutResultMsg = t3Fanout.messages.find((m: any) => typeof m.content?.content === 'string' && m.content.content.includes('【成员回复：'));
  assert.ok(fanoutResultMsg, '并行分派应汇总回到子话题');
  const threadReplyText = String(fanoutResultMsg.content.content);
  assert.match(threadReplyText, /\/workspace\/projects\/auto-line/);
  assert.match(threadReplyText, /微信草稿箱 API 已就绪/);
  assert.match(threadReplyText, /封面统一 16:9/);
});

it('动态事实感知：实时注入成员技能/生图能力、保险箱凭据索引（零明文）与共享工作目录快照（含规范文件提示）', async () => {
  const { c } = await newTeam('群聊动态事实感知测试');
  const p = await mockProvider(c);
  const coord = await c.ok<{ id: string }>('POST', '/api/bots', { name: '总编', providerId: p.id, modelId: 'mock-1', approvalMode: 'auto' });
  const designer = await c.ok<{ id: string }>('POST', '/api/bots', {
    name: '视觉',
    providerId: p.id,
    modelId: 'mock-1',
    approvalMode: 'auto',
    agentConfig: { imageModel: { providerId: p.id, modelId: 'mock-1' } },
  });

  // 安装成员技能 + 配置团队保险箱凭据（验证绝不暴露明文）
  await c.ok('POST', `/api/bots/${coord.id}/skills`, {
    name: 'wechat-publish',
    description: '发布文章到微信公众号草稿箱',
    content: '# 步骤\n调用发布脚本',
  });
  await c.ok('POST', '/api/secrets', {
    name: 'WECHAT_MP_APPID',
    kind: 'token',
    domain: 'mp.weixin.qq.com',
    description: '公众号 AppID',
    value: 'SECRET_DO_NOT_LEAK_999',
  });

  const group = await c.ok<{ id: string }>('POST', '/api/groups', {
    title: '动态感知产线',
    botIds: [coord.id, designer.id],
    project: { workdir: '/workspace/projects/live-line' },
  });

  // 在云电脑里真实写入 SOP.md 和脚本文件，触发沙盒就绪并检验实时目录快照
  await c.ok('POST', '/api/chat', {
    conversationId: group.id,
    text: `调用工具 write_file ${JSON.stringify({ path: '/workspace/projects/live-line/SOP.md', content: '# 产线 SOP\n1. 先审选题\n' })}`,
  });
  await waitRun(c, group.id);
  await c.ok('POST', '/api/chat', {
    conversationId: group.id,
    text: `调用工具 write_file ${JSON.stringify({ path: '/workspace/projects/live-line/scripts/upload.py', content: 'print("ok")\n' })}`,
  });
  await waitRun(c, group.id);

  // 1. 看板接口实时返回 liveFacts（成员能力、凭据索引无明文、目录快照含 SOP.md 与 scripts/）
  const board = await c.ok<any>('GET', `/api/groups/${group.id}/board`);
  assert.ok(board.liveFacts, 'board 应返回 liveFacts');
  const coordFact = board.liveFacts.members.find((m: any) => m.id === coord.id);
  const designerFact = board.liveFacts.members.find((m: any) => m.id === designer.id);
  assert.deepEqual(coordFact?.skills, ['wechat-publish']);
  assert.equal(coordFact?.canGenerateImage, false);
  assert.equal(designerFact?.canGenerateImage, true);
  assert.equal(board.liveFacts.secrets.length, 1);
  assert.equal(board.liveFacts.secrets[0].name, 'WECHAT_MP_APPID');
  assert.equal(board.liveFacts.secrets[0].domain, 'mp.weixin.qq.com');
  assert.equal(JSON.stringify(board.liveFacts).includes('SECRET_DO_NOT_LEAK_999'), false, '绝不能暴露凭据明文');
  assert.equal(board.liveFacts.workdir?.status, 'ok');
  assert.ok(board.liveFacts.workdir.files.includes('SOP.md'));
  assert.ok(board.liveFacts.workdir.dirs.includes('scripts'));
  assert.ok(board.liveFacts.workdir.guideFiles.includes('SOP.md'));

  // 2. 实际群聊运行时系统提示实时注入这些事实（且不含明文密钥）
  await c.ok('POST', '/api/chat', { conversationId: group.id, text: '回显系统提示' });
  const echoed = lastText(await waitRun(c, group.id));
  assert.match(echoed, /实时环境与能力/);
  assert.match(echoed, /wechat-publish/);
  assert.match(echoed, /支持图片生成/);
  assert.match(echoed, /WECHAT_MP_APPID/);
  assert.match(echoed, /SOP\.md/);
  assert.match(echoed, /scripts\//);
  assert.equal(echoed.includes('SECRET_DO_NOT_LEAK_999'), false, '系统提示绝不能包含凭据明文');

  // 3. /api/artifacts 与 /api/workspace/files 双向溯源
  const arts = await c.ok<any[]>('GET', '/api/artifacts');
  const sopArt = arts.find((a) => a.path === '/workspace/projects/live-line/SOP.md');
  assert.ok(sopArt, '/api/artifacts 应包含群内产出的 SOP.md');
  assert.equal(sopArt.conversation?.kind, 'group');
  assert.equal(sopArt.conversation?.rootGroupId, group.id);
  assert.equal(sopArt.conversation?.groupTitle, '动态感知产线');

  const projectsDir = await c.ok<any>('GET', '/api/workspace/files?path=/workspace/projects');
  const lineDir = (projectsDir.items ?? []).find((it: any) => it.type === 'dir' && it.name === 'live-line');
  assert.equal(lineDir?.groupProject?.id, group.id, '云电脑目录应标注所属协作群产线');
  assert.equal(lineDir?.groupProject?.title, '动态感知产线');

  const liveDir = await c.ok<any>('GET', '/api/workspace/files?path=/workspace/projects/live-line');
  const sopFile = (liveDir.items ?? []).find((it: any) => it.type === 'file' && it.name === 'SOP.md');
  assert.equal(sopFile?.source?.conversationKind, 'group', '云电脑文件应标注产出所属群聊');
  assert.equal(sopFile?.source?.rootGroupId, group.id);
  assert.equal(sopFile?.source?.groupTitle, '动态感知产线');

  // 4. 全团队统一检索 /api/search 命中群聊标题、消息正文与成果文件
  const searchRes = await c.ok<any>('GET', `/api/search?q=${encodeURIComponent('SOP.md')}`);
  assert.ok((searchRes.artifacts ?? []).some((a: any) => a.path === '/workspace/projects/live-line/SOP.md' && a.rootGroupId === group.id), '全局检索应命中成果文件');
  assert.ok((searchRes.messages ?? []).some((m: any) => m.rootGroupId === group.id && /SOP\.md/.test(m.snippet)), '全局检索应命中消息正文');
});

it('话题路由与自动化：latestTopicId 指向最新活跃期次、子话题重命名、群定时任务 newTopic 自动新开一期与通知路由字段', async () => {
  const { c } = await newTeam('话题路由与自动开期测试');
  const p = await mockProvider(c);
  const coord = await c.ok<{ id: string }>('POST', '/api/bots', { name: '协调', providerId: p.id, modelId: 'mock-1', approvalMode: 'auto' });
  const helper = await c.ok<{ id: string }>('POST', '/api/bots', { name: '执行', providerId: p.id, modelId: 'mock-1', approvalMode: 'auto' });

  const group = await c.ok<{ id: string }>('POST', '/api/groups', {
    title: '周报产线',
    botIds: [coord.id, helper.id],
    project: { workdir: '/workspace/projects/weekly-report' },
  });

  // 1. 新开子话题并重命名；/api/groups 返回 latestTopicId 与按最近活跃排序的 topics
  const t2 = await c.ok<{ topic: { id: string } }>('POST', `/api/groups/${group.id}/topics`, { title: '草稿名' });
  await c.ok('PATCH', `/api/groups/${t2.topic.id}`, { title: '第 2 期 · 正式名' });
  await c.ok('POST', '/api/chat', { conversationId: t2.topic.id, text: '同步一下进展' });
  await waitRun(c, t2.topic.id);

  const groups = await c.ok<any[]>('GET', '/api/groups');
  assert.equal(groups.length, 1);
  assert.equal(groups[0].title, '周报产线', '重命名子话题不应修改根群名');
  assert.equal(groups[0].latestTopicId, t2.topic.id, 'latestTopicId 应指向最近活跃的子话题');
  assert.equal(groups[0].topics[0].id, t2.topic.id);
  assert.equal(groups[0].topics[0].title, '第 2 期 · 正式名');

  // 2. 创建带 newTopic: true 的群定时任务并立即运行 → 自动新开独立期次，不污染主话题
  const routine = await c.ok<any>('POST', `/api/groups/${group.id}/routines`, {
    name: '每周例会',
    triggerType: 'cron',
    cron: '0 9 * * 1',
    timezone: 'Asia/Shanghai',
    prompt: '请输出本周周报要点',
    newTopic: true,
  });
  assert.equal(routine.newTopic, true);
  const routineList = await c.ok<any[]>('GET', `/api/groups/${group.id}/routines`);
  assert.equal(routineList[0].newTopic, true);

  const fired = await c.ok<{ conversationId: string; runId: string }>('POST', `/api/routines/${routine.id}/run`);
  assert.notEqual(fired.conversationId, group.id, 'newTopic=true 应自动创建新子话题而不是发到根群');
  await waitRun(c, fired.conversationId);

  const autoTopic = await c.ok<any>('GET', `/api/conversations/${fired.conversationId}`);
  assert.equal(autoTopic.rootGroupId, group.id);
  assert.equal(autoTopic.isTopic, true);
  assert.match(autoTopic.title, /^每周例会 · \d{4}-\d{2}-\d{2}$/);
  assert.equal(autoTopic.groupProject?.workdir, '/workspace/projects/weekly-report');
  const rootConv = await c.ok<any>('GET', `/api/conversations/${group.id}`);
  assert.equal(rootConv.messages.length, 0, '自动新开一期不应污染主话题消息');

  // 3. 通知接口返回 conversationKind 与 rootGroupId，确保前端精准跳回 /g/<rootId>?t=<topicId>
  const notifs = await c.ok<any[]>('GET', '/api/notifications');
  const groupNotif = notifs.find((n) => n.conversationId === fired.conversationId || n.conversationId === t2.topic.id);
  if (groupNotif) {
    assert.equal(groupNotif.conversationKind, 'group');
    assert.equal(groupNotif.rootGroupId, group.id);
  }

  // 4. 全团队自动化总览 /api/routines 汇总群定时任务及最近状态
  const allRoutines = await c.ok<any[]>('GET', '/api/routines');
  const foundRoutine = allRoutines.find((r) => r.id === routine.id);
  assert.ok(foundRoutine, '全团队自动化总览应包含群定时任务');
  assert.equal(foundRoutine.targetKind, 'group');
  assert.equal(foundRoutine.targetId, group.id);
  assert.equal(foundRoutine.targetName, '周报产线');
  assert.equal(foundRoutine.newTopic, true);
  assert.equal(foundRoutine.lastStatus, 'succeeded');

  // 5. /api/usage 按协作群（汇总多期）与按自动化任务归因
  const usage = await c.ok<any>('GET', '/api/usage?days=7');
  const groupUsage = (usage.byGroup ?? []).find((g: any) => g.id === group.id);
  assert.ok(groupUsage, '用量统计应按根群聊汇总消耗');
  assert.equal(groupUsage.title, '周报产线');
  assert.equal(groupUsage.topicCount, 2, '应合并统计 2 个活跃子话题');
  assert.ok(groupUsage.runs >= 2);
  const routineUsage = (usage.byRoutine ?? []).find((r: any) => r.id === routine.id);
  assert.ok(routineUsage, '用量统计应包含自动化任务归因');
  assert.equal(routineUsage.targetKind, 'group');
  assert.equal(routineUsage.targetId, group.id);
  assert.ok(routineUsage.runs >= 1);

  // 6. 指挥台 /api/inbox 返回 todayStats 与 activeRuns，/api/group-templates 支持内置模板与从现有群一键存为模板
  const inbox = await c.ok<any>('GET', '/api/inbox');
  assert.ok(Array.isArray(inbox.activeRuns), 'inbox 应返回 activeRuns');
  assert.ok(inbox.todayStats && inbox.todayStats.runs >= 2, 'inbox 应返回今日任务统计');

  const builtinTpls = await c.ok<any[]>('GET', '/api/group-templates');
  assert.ok(builtinTpls.some((t) => t.builtin && t.mode === 'relay'), '应包含内置顺序接力产线模板');
  const savedTpl = await c.ok<any>('POST', '/api/group-templates', { fromGroupId: group.id });
  assert.equal(savedTpl.workdir, '/workspace/projects/weekly-report');
  assert.equal(savedTpl.roles.length, 2);
  assert.equal(savedTpl.routine?.name, '每周例会');
  assert.equal(savedTpl.routine?.newTopic, true);
  const afterSave = await c.ok<any[]>('GET', '/api/group-templates');
  assert.ok(afterSave.some((t) => t.id === savedTpl.id));
  await c.ok('DELETE', `/api/group-templates/${savedTpl.id}`);
  const afterDel = await c.ok<any[]>('GET', '/api/group-templates');
  assert.equal(afterDel.some((t) => t.id === savedTpl.id), false);
});

it('群聊记忆防污染与定向复盘：拦截群内 project 记忆写入、允许通用偏好、差评定向复盘被评价成员而非协调者', async () => {
  const { c } = await newTeam('群聊记忆隔离测试');
  const p = await mockProvider(c);
  const coord = await c.ok<{ id: string }>('POST', '/api/bots', { name: '协调员', providerId: p.id, modelId: 'mock-1', approvalMode: 'auto' });
  const designer = await c.ok<{ id: string }>('POST', '/api/bots', { name: '设计师', providerId: p.id, modelId: 'mock-1', approvalMode: 'auto' });

  const group = await c.ok<{ id: string }>('POST', '/api/groups', {
    title: '视觉协作群',
    botIds: [coord.id, designer.id],
  });

  // 1. 群内调用 remember(type='project') 被护栏拦截并引导改用 board_update
  await c.ok('POST', '/api/chat', {
    conversationId: group.id,
    text: `调用工具 remember ${JSON.stringify({ content: '本群工作目录是 /workspace/projects/visual', type: 'project', title: '群目录' })}`,
  });
  const blocked = lastToolOutput(await waitRun(c, group.id));
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /board_update/);
  assert.equal((await c.ok<any[]>('GET', `/api/bots/${coord.id}/memories`)).length, 0);

  // 2. 群内跨群通用偏好（type='user'）正常允许写入
  await c.ok('POST', '/api/chat', {
    conversationId: group.id,
    text: `调用工具 remember ${JSON.stringify({ content: '用户喜欢简短中文结论在前', type: 'user', title: '表达偏好' })}`,
  });
  const allowed = lastToolOutput(await waitRun(c, group.id));
  assert.equal(allowed.ok, true);
  assert.equal((await c.ok<any[]>('GET', `/api/bots/${coord.id}/memories`)).length, 1);

  // 3. @设计师 发言后，对设计师的回复点差评并附意见 → 只复盘设计师，不污染协调员
  await c.ok('POST', '/api/chat', { conversationId: group.id, text: '@设计师 给个封面方案' });
  const conv = await waitRun(c, group.id);
  const designerMsg = [...conv.messages].reverse().find((m: any) => m.role === 'assistant' && m.authorBotId === designer.id);
  assert.ok(designerMsg, '应找到设计师的回复消息');
  await c.ok('POST', `/api/messages/${designerMsg.id}/feedback`, { rating: 'down', note: '封面文字别超过 6 个字' });

  // 等待异步定向复盘完成
  let designerMems: any[] = [];
  for (let i = 0; i < 30; i++) {
    designerMems = await c.ok<any[]>('GET', `/api/bots/${designer.id}/memories`);
    if (designerMems.some((m) => /封面文字别超过 6 个字/.test(m.content))) break;
    await sleep(300);
  }
  assert.ok(designerMems.some((m) => /封面文字别超过 6 个字/.test(m.content)), '差评意见应精准学到设计师记忆里');
  const coordMems = await c.ok<any[]>('GET', `/api/bots/${coord.id}/memories`);
  assert.equal(coordMems.some((m) => /封面文字别超过 6 个字/.test(m.content)), false, '设计师的差评绝不能错学到协调员记忆里');

  // 4. 群聊 /learned 返回成员署名 botName，便于前端 LearnedStrip 展示谁记住了什么
  const learned = await c.ok<any[]>('GET', `/api/conversations/${group.id}/learned`);
  const designerLearned = learned.find((m) => /封面文字别超过 6 个字/.test(m.content));
  assert.ok(designerLearned, '群聊 /learned 应返回刚学到的规矩');
  assert.equal(designerLearned.botId, designer.id);
  assert.equal(designerLearned.botName, '设计师');

  // 5. Bot 工作台 /api/bots/:id/workstation 聚合跨群未完成看板待办（过滤 done）与最近记忆
  await c.ok('PATCH', `/api/groups/${group.id}/board`, {
    tasks: [
      { id: 't1', title: '输出新版 16:9 封面', owner: '设计师', status: 'doing' },
      { id: 't2', title: '旧版初稿归档', owner: '设计师', status: 'done' },
      { id: 't3', title: '终审发布文案', owner: '协调员', status: 'todo' },
    ],
  });
  const ws = await c.ok<any>('GET', `/api/bots/${designer.id}/workstation`);
  assert.equal(ws.tasks.length, 1, '工作台只返回指派给该 Bot 且未完成的看板任务');
  assert.equal(ws.tasks[0].title, '输出新版 16:9 封面');
  assert.equal(ws.tasks[0].status, 'doing');
  assert.equal(ws.tasks[0].rootGroupId, group.id);
  assert.equal(ws.tasks[0].groupTitle, '视觉协作群');
  assert.ok(ws.recentMemories.some((m: any) => /封面文字别超过 6 个字/.test(m.content)), '工作台应包含最近记住的规矩');
});

it('顺序接力模式（收口流水线）：无 @ 时按成员顺序自动逐棒接力、显式 @ 仍可单点插话、可切回自由协作模式', async () => {
  const { c } = await newTeam('群聊顺序接力测试');
  const p = await mockProvider(c);
  const b1 = await c.ok<{ id: string }>('POST', '/api/bots', { name: '调研员', providerId: p.id, modelId: 'mock-1', approvalMode: 'auto' });
  const b2 = await c.ok<{ id: string }>('POST', '/api/bots', { name: '撰稿员', providerId: p.id, modelId: 'mock-1', approvalMode: 'auto' });
  const b3 = await c.ok<{ id: string }>('POST', '/api/bots', { name: '设计师', providerId: p.id, modelId: 'mock-1', approvalMode: 'auto' });

  const group = await c.ok<{ id: string }>('POST', '/api/groups', {
    title: '内容出稿产线',
    botIds: [b1.id, b2.id, b3.id],
    project: { mode: 'relay', sop: '1. 调研员找热点\n2. 撰稿员写初稿\n3. 设计师出封面' },
  });

  // 1. 无 @ 发消息 → 自动按 调研员 → 撰稿员 → 设计师 逐棒接力完成
  await c.ok('POST', '/api/chat', { conversationId: group.id, text: '开始今天的内容生产' });
  let conv = await waitRun(c, group.id);
  for (let i = 0; i < 40; i++) {
    const authors = conv.messages.filter((m: any) => m.role === 'assistant').map((m: any) => m.authorBotId);
    if (authors.length >= 3 && !conv.activeRun) break;
    await sleep(250);
    conv = await c.ok<any>('GET', `/api/conversations/${group.id}`);
  }
  const relayAuthors = conv.messages.filter((m: any) => m.role === 'assistant').map((m: any) => m.authorBotId);
  assert.deepEqual(relayAuthors, [b1.id, b2.id, b3.id], '顺序接力模式应按成员顺序自动完成 1 → 2 → 3 棒');
  assert.equal(conv.groupProject?.mode, 'relay');

  // 2. 显式 @撰稿员 → 只由撰稿员单点响应，不触发整条接力
  await c.ok('POST', '/api/chat', { conversationId: group.id, text: '@撰稿员 标题再短一点' });
  const conv2 = await waitRun(c, group.id);
  await sleep(300);
  const conv2Final = await c.ok<any>('GET', `/api/conversations/${group.id}`);
  const afterMention = conv2Final.messages.filter((m: any) => m.role === 'assistant').slice(3).map((m: any) => m.authorBotId);
  assert.deepEqual(afterMention, [b2.id], '显式 @ 某位成员时应仅由该成员响应');

  // 3. 切回自由协作模式（discuss）→ 无 @ 时仅协调者（第 1 位成员）响应
  await c.ok('PATCH', `/api/groups/${group.id}`, { project: { mode: 'discuss', sop: '自由讨论' } });
  await c.ok('POST', '/api/chat', { conversationId: group.id, text: '大家随便聊聊' });
  await waitRun(c, group.id);
  await sleep(300);
  const conv3 = await c.ok<any>('GET', `/api/conversations/${group.id}`);
  const afterSwitch = conv3.messages.filter((m: any) => m.role === 'assistant').slice(4).map((m: any) => m.authorBotId);
  assert.deepEqual(afterSwitch, [b1.id], '切回自由协作模式后，无 @ 仅由协调者响应');
  assert.equal(conv3.groupProject?.mode, undefined);
});

it('主 Bot 团队记忆管理与护栏：单聊可增改删团队记忆、拦敏感词、群聊内禁止改团队记忆', async () => {
  const { c } = await newTeam('主 Bot 团队记忆测试');
  const p = await mockProvider(c);
  const primary = await c.ok<{ id: string }>('POST', '/api/bots', { name: '总管', providerId: p.id, modelId: 'mock-1', approvalMode: 'auto', isPrimary: true });
  const helper = await c.ok<{ id: string }>('POST', '/api/bots', { name: '助手', providerId: p.id, modelId: 'mock-1', approvalMode: 'auto' });

  // 1. 主 Bot 在 1v1 单聊中新增团队记忆 + 同标题更新 + 删除
  const r1 = await c.ok<{ conversationId: string }>('POST', '/api/chat', {
    botId: primary.id,
    text: `调用工具 save_team_memory ${JSON.stringify({ title: '对外署名', content: '所有对外文章统一署名为「杰森的AI工具集」', type: 'feedback' })}`,
  });
  const out1 = lastToolOutput(await waitRun(c, r1.conversationId));
  assert.equal(out1.ok, true);
  assert.ok(out1.id);
  const list1 = await c.ok<any[]>('GET', '/api/team-memories');
  assert.equal(list1.length, 1);
  assert.equal(list1[0].title, '对外署名');

  // 同标题自动覆盖更新
  await c.ok('POST', '/api/chat', {
    conversationId: r1.conversationId,
    text: `调用工具 save_team_memory ${JSON.stringify({ title: '对外署名', content: '统一署名为「杰森的AI工具集」，禁用旧名', type: 'feedback' })}`,
  });
  const out2 = lastToolOutput(await waitRun(c, r1.conversationId));
  assert.equal(out2.ok, true);
  assert.equal(out2.updated, true);
  const list2 = await c.ok<any[]>('GET', '/api/team-memories');
  assert.equal(list2.length, 1);
  assert.match(list2[0].content, /禁用旧名/);

  // 2. 拦截含密钥的敏感内容
  await c.ok('POST', '/api/chat', {
    conversationId: r1.conversationId,
    text: `调用工具 save_team_memory ${JSON.stringify({ title: '密钥', content: 'OpenAI key 是 sk-1234567890abcdefghijklmnop' })}`,
  });
  const outSensitive = lastToolOutput(await waitRun(c, r1.conversationId));
  assert.equal(outSensitive.ok, false);
  assert.match(outSensitive.error, /密码或密钥/);

  // 3. 群聊内禁止直接修改全团队记忆
  const group = await c.ok<{ id: string }>('POST', '/api/groups', { title: '测试群', botIds: [primary.id, helper.id] });
  await c.ok('POST', '/api/chat', {
    conversationId: group.id,
    text: `调用工具 save_team_memory ${JSON.stringify({ title: '群细节', content: '这个群用 /workspace/tmp' })}`,
  });
  const outGroup = lastToolOutput(await waitRun(c, group.id));
  assert.equal(outGroup.ok, false);
  assert.match(outGroup.error, /群聊中不能直接修改全团队记忆/);

  // 4. 删除团队记忆
  await c.ok('POST', '/api/chat', {
    conversationId: r1.conversationId,
    text: `调用工具 delete_team_memory ${JSON.stringify({ id: out1.id })}`,
  });
  const outDel = lastToolOutput(await waitRun(c, r1.conversationId));
  assert.equal(outDel.ok, true);
  const list3 = await c.ok<any[]>('GET', '/api/team-memories');
  assert.equal(list3.length, 0);

  // 5. 主 Bot 在 1v1 单聊中修改队友名称、头像与岗位职责（安全字段不可修改）
  await c.ok('POST', '/api/chat', {
    conversationId: r1.conversationId,
    text: `调用工具 update_bot ${JSON.stringify({ target: helper.id, name: '视频剪辑师', avatar: '🎬', role: '专职竖屏短视频剪辑与后期制作' })}`,
  });
  const outUpd = lastToolOutput(await waitRun(c, r1.conversationId));
  assert.equal(outUpd.ok, true);
  assert.deepEqual(outUpd.changed, ['名称', '头像', '岗位职责']);
  const botsAfter = await c.ok<any[]>('GET', '/api/bots');
  const updatedHelper = botsAfter.find((b) => b.id === helper.id);
  assert.equal(updatedHelper.name, '视频剪辑师');
  assert.equal(updatedHelper.avatar, '🎬');
  assert.equal(updatedHelper.role, '专职竖屏短视频剪辑与后期制作');
  assert.equal(updatedHelper.approvalMode, 'auto');

  // 6. 群聊中禁止主 Bot 直接修改成员设定
  await c.ok('POST', '/api/chat', {
    conversationId: group.id,
    text: `调用工具 update_bot ${JSON.stringify({ target: helper.id, name: '不应成功' })}`,
  });
  const outUpdGroup = lastToolOutput(await waitRun(c, group.id));
  assert.equal(outUpdGroup.ok, false);
  assert.match(outUpdGroup.error, /群聊中不能直接修改成员设定/);
});
