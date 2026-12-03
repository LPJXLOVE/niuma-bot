import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { chat, Client, lastToolOutput, mockBot, newTeam, waitRun } from './helpers.js';

describe('凭据保险箱', () => {
  let c: Client, bot: string;
  before(async () => {
    ({ c } = await newTeam('保险箱测试'));
    bot = (await mockBot(c, { approvalMode: 'auto' })).id;
    await c.ok('POST', '/api/secrets', { name: 'test_token', kind: 'token', value: 'sk-super-secret-9876' });
    // 不设适用网站：测试页是 data: 网址，设了网站会被域名校验拦下（见下面「设了适用网站」）；没设网站的每次填入都要批准
    await c.ok('POST', '/api/secrets', { name: 'DEMO_LOGIN', kind: 'login', username: 'alice@example.com', password: 'hunter2-secret' });
  });

  it('名称规范化为大写；列表不含明文', async () => {
    const list = await c.ok('GET', '/api/secrets');
    assert.deepEqual(list.map((s: any) => s.name).sort(), ['DEMO_LOGIN', 'TEST_TOKEN']);
    assert.doesNotMatch(JSON.stringify(list), /sk-super|hunter2|alice@example\.com/);
  });

  it('重名被拒绝；登录类必须有密码', async () => {
    assert.equal((await c.post('/api/secrets', { name: 'TEST_TOKEN', kind: 'token', value: 'x' })).status, 409);
    assert.equal((await c.post('/api/secrets', { name: 'NOPW', kind: 'login', username: 'u' })).status, 400);
  });

  it('命令通过环境变量拿到真实值，但输出里被替换成 ***', async () => {
    const r = await chat(c, bot, '用密钥测试一下');
    const d = await waitRun(c, r.conversationId);
    const out = lastToolOutput(d);
    assert.match(out.stdout, /token is \*\*\*/);
    assert.match(out.stdout, /length 20/);
    assert.doesNotMatch(JSON.stringify(d), /sk-super-secret-9876/);
  });

  it('把密码填进网页：快照里看不到密码，整段对话没有明文', async () => {
    const r = await chat(c, bot, '打开登录页');
    await waitRun(c, r.conversationId);
    for (const msg of ['填账号 1', '填密码 2']) {
      await chat(c, bot, msg, r.conversationId);
      const p = await waitRun(c, r.conversationId, 'approval');
      await c.ok('POST', `/api/approvals/${p.pendingApprovals[0].id}`, { decision: 'approve' });
      await waitRun(c, r.conversationId);
    }
    const d = await waitRun(c, r.conversationId);
    const snap = lastToolOutput(d).interactiveElements;
    assert.match(snap, /\[2\] input\[password\] "••••••"/);
    assert.doesNotMatch(JSON.stringify(d), /hunter2-secret/);
  });

  it('设了适用网站：在别的网站上填会被拦下，不用审批', async () => {
    const s = (await c.ok('GET', '/api/secrets')).find((x: any) => x.name === 'DEMO_LOGIN');
    await c.ok('PATCH', `/api/secrets/${s.id}`, { domain: 'example.com' });
    const r = await chat(c, bot, '打开登录页');
    await waitRun(c, r.conversationId);
    await chat(c, bot, '填密码 2', r.conversationId);
    const d = await waitRun(c, r.conversationId);
    assert.match(lastToolOutput(d).error, /安全拦截.*仅允许在 example\.com 使用/);
    await c.ok('PATCH', `/api/secrets/${s.id}`, { domain: null });
  });

  it('修改时不填值保持不变', async () => {
    const s = (await c.ok('GET', '/api/secrets')).find((x: any) => x.name === 'DEMO_LOGIN');
    const u = await c.ok('PATCH', `/api/secrets/${s.id}`, { description: '演示账号' });
    assert.equal(u.username, 'al***om');
    assert.equal(u.hasPassword, true);
  });
});

describe('读 .env 之后抹掉里面的密钥', () => {
  it('认出读 .env 的工具调用', async () => {
    const { readsDotenv } = await import('../src/lib/dotenv-secrets.js');
    assert.equal(readsDotenv('read_file', { path: '/workspace/app/.env' }), true);
    assert.equal(readsDotenv('read_file', { path: '/workspace/app/.env.production' }), true);
    assert.equal(readsDotenv('bash', { command: 'cat .env | grep SECRET' }), true);
    assert.equal(readsDotenv('cloud_bash', { command: 'source ./app/.env && env' }), true);
    assert.equal(readsDotenv('read_file', { path: '/workspace/app/.envrc.md' }), false);
    assert.equal(readsDotenv('bash', { command: 'cat src/dotenv.ts' }), false);
  });

  it('只取像密钥的值和带密码的网址', async () => {
    const { dotenvSecrets } = await import('../src/lib/dotenv-secrets.js');
    const found = dotenvSecrets([
      'WEBHOOK_SECRET=whsec_demo_7f3a9c2e1b8d4f60',
      'export API_KEY="sk-abc123456"',
      'DATABASE_URL=postgres://demo:pw-1234@db:5432/app',
      'PORT=4000',
      'NODE_ENV=production',
      'PUBLIC_URL=https://example.com',
      '# COMMENT_TOKEN=nope-not-a-line',
      'SHORT_KEY=abc',
    ].join('\n'));
    assert.deepEqual(found.sort(), ['postgres://demo:pw-1234@db:5432/app', 'sk-abc123456', 'whsec_demo_7f3a9c2e1b8d4f60'].sort());
  });
});

describe('没有设置适用网站的凭据：全自动下也要人确认才填', () => {
  let c: Client, bot: string;
  before(async () => {
    ({ c } = await newTeam('凭据无网站测试'));
    bot = (await mockBot(c, { approvalMode: 'auto' })).id;
    await c.ok('POST', '/api/secrets', { name: 'DEMO_LOGIN', kind: 'login', username: 'bob@example.com', password: 'no-domain-pw' });
  });

  it('弹审批卡片，说明没设网站；拒绝就不填，批准后填入', async () => {
    const r = await chat(c, bot, '打开登录页');
    await waitRun(c, r.conversationId);
    await chat(c, bot, '填密码 2', r.conversationId);
    const d = await waitRun(c, r.conversationId, 'approval');
    const a = d.pendingApprovals[0];
    assert.equal(a.toolName, 'browser_fill_secret');
    assert.match(a.reason, /没有设置适用网站/);
    await c.ok('POST', `/api/approvals/${a.id}`, { decision: 'deny' });
    assert.equal(lastToolOutput(await waitRun(c, r.conversationId)).denied, true);

    await chat(c, bot, '填密码 2', r.conversationId);
    const d2 = await waitRun(c, r.conversationId, 'approval');
    // 「始终允许」也只算这一次：下一次照样问
    await c.ok('POST', `/api/approvals/${d2.pendingApprovals[0].id}`, { decision: 'always' });
    const done = await waitRun(c, r.conversationId);
    assert.notEqual(lastToolOutput(done).denied, true);
    await chat(c, bot, '填密码 2', r.conversationId);
    assert.equal((await waitRun(c, r.conversationId, 'approval')).pendingApprovals[0].toolName, 'browser_fill_secret');
  });
});
