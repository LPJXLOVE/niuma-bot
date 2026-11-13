import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { addMember, chat, Client, mockBot, newTeam, waitRun } from './helpers.js';

describe('多团队隔离', () => {
  let a: Client, b: Client, teamA: string, teamB: string;
  const res: Record<string, string> = {};

  before(async () => {
    ({ c: a, teamId: teamA } = await newTeam('隔离测试 A'));
    ({ c: b, teamId: teamB } = await newTeam('隔离测试 B'));
    const bot = await mockBot(a, { approvalMode: 'auto' });
    res.bot = bot.id;
    res.provider = (await a.ok('GET', '/api/providers'))[0].id;
    const r = await chat(a, bot.id, '写文件');
    res.conv = r.conversationId;
    res.run = r.runId;
    await waitRun(a, r.conversationId);
    res.secret = (await a.ok('POST', '/api/secrets', { name: 'A_TOKEN', kind: 'token', value: 'team-a-secret' })).id;
    const fd = new FormData();
    fd.append('file', new Blob(['hello']), 'a.txt');
    res.upload = (await a.ok('POST', '/api/uploads', fd))[0].id;
    res.memory = (await a.ok('POST', `/api/bots/${bot.id}/memories`, { content: '偏好' })).id;
    res.skill = (await a.ok('POST', `/api/bots/${bot.id}/skills`, { name: 's1', content: 'x' })).id;
    res.routine = (await a.ok('POST', `/api/bots/${bot.id}/routines`, { name: 'r', cron: '0 9 * * *', prompt: 'x' })).id;
    // B 也有自己的 Bot
    res.botB = (await mockBot(b, { approvalMode: 'auto' })).id;
  });

  it('另一个团队用 ID 访问时一律 404', async () => {
    const cases: [string, string, unknown?][] = [
      ['GET', `/api/bots/${res.bot}`],
      ['PATCH', `/api/bots/${res.bot}`, { name: 'x' }],
      ['DELETE', `/api/bots/${res.bot}`],
      ['GET', `/api/bots/${res.bot}/memories`],
      ['DELETE', `/api/memories/${res.memory}`],
      ['PATCH', `/api/skills/${res.skill}`, { content: 'x' }],
      ['DELETE', `/api/skills/${res.skill}`],
      ['PATCH', `/api/routines/${res.routine}`, { name: 'x' }],
      ['POST', `/api/routines/${res.routine}/run`],
      ['GET', `/api/conversations/${res.conv}`],
      ['PATCH', `/api/conversations/${res.conv}`, { title: 'x' }],
      ['DELETE', `/api/conversations/${res.conv}`],
      ['GET', `/api/conversations/${res.conv}/events`],
      ['POST', `/api/runs/${res.run}/cancel`],
      ['PATCH', `/api/providers/${res.provider}`, { name: 'x' }],
      ['DELETE', `/api/providers/${res.provider}`],
      ['POST', `/api/providers/${res.provider}/fetch-models`],
      ['PATCH', `/api/secrets/${res.secret}`, { description: 'x' }],
      ['DELETE', `/api/secrets/${res.secret}`],
      ['GET', `/api/uploads/${res.upload}/a.txt`],
      ['GET', `/api/bots/${res.bot}/media?path=/workspace/notes/hello.md`],
      ['POST', '/api/chat', { botId: res.bot, text: 'hi' }],
      ['POST', '/api/chat', { botId: res.botB, conversationId: res.conv, text: 'hi' }],
      ['POST', '/api/bots', { name: 'x', providerId: res.provider }],
    ];
    const failures = [];
    for (const [m, p, body] of cases) {
      const r = await b.req(m, p, body);
      if (r.status !== 404) failures.push(`${m} ${p} → ${r.status}`);
    }
    assert.deepEqual(failures, []);
  });

  it('用别的团队的附件发消息被拒绝', async () => {
    const r = await b.post('/api/chat', { botId: res.botB, text: 'x', attachments: [{ id: res.upload, name: 'a.txt', mediaType: 'text/plain', size: 5 }] });
    assert.equal(r.status, 400);
  });

  it('列表只包含本团队的数据', async () => {
    for (const p of ['/api/bots', '/api/bots/overview']) {
      const ids = (await b.ok('GET', p)).map((x: any) => x.id);
      assert.ok(!ids.includes(res.bot), p);
    }
    assert.equal((await b.ok('GET', '/api/secrets')).length, 0);
    assert.ok(!(await b.ok('GET', '/api/conversations')).some((c: any) => c.id === res.conv));
    assert.ok(!(await b.ok('GET', '/api/notifications')).some((n: any) => n.botId === res.bot));
    // A 的数据没有被 B 的请求改动
    assert.equal((await a.ok('GET', `/api/bots/${res.bot}`)).name, '助理');
  });

  it('每个团队的云电脑是独立的', async () => {
    assert.equal((await a.req('GET', `/api/bots/${res.bot}/media?path=/workspace/notes/hello.md`, undefined, { raw: true })).status, 200);
    const files = await b.ok('GET', '/api/workspace/files?path=/workspace');
    assert.ok(!files.items.some((i: any) => i.name === 'notes'), JSON.stringify(files.items));
  });

  it('不能委派给其他团队的 Bot', async () => {
    const r = await chat(b, res.botB, `委派给 ${res.bot}：偷看一下`);
    const d = await waitRun(b, r.conversationId);
    const tool = d.messages.find((m: any) => m.role === 'tool');
    assert.match(JSON.stringify(tool.content), /Bot 不存在/);
  });

  it('成员权限与移除', async () => {
    const m = await addMember(a, teamA, 'member1@test.local');
    assert.ok((await m.ok('GET', '/api/bots')).some((x: any) => x.id === res.bot), '成员能看到团队的 Bot');
    assert.equal((await m.post('/api/teams/current/members', { email: 'y@test.local', password: 'pass-12345' })).status, 403);
    assert.equal((await m.patch('/api/teams/current', { name: 'x' })).status, 403);
    assert.equal((await m.del('/api/teams/current')).status, 403);
    // 团队至少一个所有者
    const me = (await a.ok('GET', '/api/auth/state')).user.id;
    assert.equal((await a.patch(`/api/teams/current/members/${me}`, { role: 'member' })).status, 400);
    // 移除后看不到（他没有其他团队了 → 会话失效）
    const memberId = (await a.ok('GET', '/api/teams/current/members')).find((x: any) => x.email === 'member1@test.local').userId;
    await a.ok('DELETE', `/api/teams/current/members/${memberId}`);
    assert.equal((await m.get('/api/bots')).status, 401);
  });

  it('删除团队会清理数据和云电脑', async () => {
    const { c, teamId } = await newTeam('将被删除');
    const bot = await mockBot(c, { approvalMode: 'auto' });
    await waitRun(c, (await chat(c, bot.id, '运行命令')).conversationId);
    await c.ok('DELETE', '/api/teams/current');
    const st = (await c.ok('GET', '/api/auth/state')).team;
    assert.notEqual(st.id, teamId, '删除后切回其他团队');
    const { execSync } = await import('node:child_process');
    const left = execSync(`docker ps -aq --filter name=openbot-test-sandbox-${teamId}`).toString().trim();
    assert.equal(left, '', '云电脑容器已删除');
  });
});
