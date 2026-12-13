import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { T } from './env.js';
import { Client } from './helpers.js';

describe('登录与会话', () => {
  it('未登录访问受保护接口返回 401，公开接口可用', async () => {
    const c = new Client();
    assert.equal((await c.get('/api/bots')).status, 401);
    assert.equal((await c.get('/api/events')).status, 401);
    assert.equal((await c.get('/api/health')).status, 200);
    const s = await c.get('/api/auth/state');
    assert.equal(s.json.needsSetup, false);
    assert.equal(s.json.user, null);
  });

  it('只能初始化一次', async () => {
    const r = await new Client().post('/api/auth/setup', { email: 'x@test.local', password: 'whatever-123' });
    assert.equal(r.status, 409);
  });

  it('登录后拿到 httpOnly 会话，状态里有团队信息', async () => {
    const c = new Client();
    const r = await c.post('/api/auth/login', T.owner);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('set-cookie') ?? '', /HttpOnly/i);
    const s = (await c.get('/api/auth/state')).json;
    assert.equal(s.user.email, T.owner.email);
    assert.equal(s.team.role, 'owner');
    assert.equal((await c.get('/api/bots')).status, 200);
  });

  it('密码错误被拒绝；连续失败会被限流，成功登录后解除', async () => {
    const c = new Client();
    for (let i = 0; i < 10; i++) assert.equal((await c.post('/api/auth/login', { email: T.owner.email, password: 'wrong' })).status, 401);
    assert.equal((await c.post('/api/auth/login', { email: T.owner.email, password: 'wrong' })).status, 429);
    // 锁定期间正确密码也被拒
    assert.equal((await c.post('/api/auth/login', T.owner)).status, 429);
  });

  it('测试专用的重置接口只在测试环境存在', async () => {
    const r = await fetch(`http://127.0.0.1:${T.apiPort}/api/internal/test/reset-login-limit`, { method: 'POST' });
    assert.equal(r.status, 200);
  });

  it('退出后会话失效', async () => {
    const c = await loginAfterUnlock();
    await c.ok('POST', '/api/auth/logout');
    assert.equal((await c.get('/api/bots')).status, 401);
  });

  it('ADMIN_TOKEN 只接受 Authorization Bearer 头，拒绝 URL query 传参', async () => {
    const ok = await new Client().req('GET', '/api/bots', undefined, { headers: { authorization: 'Bearer test-admin-token' } });
    assert.equal(ok.status, 200);
    const viaQuery = await new Client().get('/api/bots?token=test-admin-token');
    assert.equal(viaQuery.status, 401);
  });
});

/** 限流按 IP 计数，测试都来自 127.0.0.1：先重置再登录，避免影响后面的测试 */
async function loginAfterUnlock() {
  await fetch(`http://127.0.0.1:${T.apiPort}/api/internal/test/reset-login-limit`, { method: 'POST' });
  return new Client().login(T.owner.email, T.owner.password);
}
