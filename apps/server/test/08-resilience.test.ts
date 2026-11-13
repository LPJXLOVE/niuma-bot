import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { API, T } from './env.js';
import { Client, sleep } from './helpers.js';

describe('稳定性', () => {
  it('实时连接刚建立就断开，不会拖垮服务（30 次）', async () => {
    const c = await new Client().login(T.owner.email, T.owner.password);
    await Promise.all(
      Array.from({ length: 30 }, async () => {
        const ctl = new AbortController();
        setTimeout(() => ctl.abort(), 20);
        await fetch(`${API}/api/events`, { headers: { cookie: c.cookie }, signal: ctl.signal }).catch(() => {});
      }),
    );
    await sleep(1000);
    assert.equal((await fetch(`${API}/api/health`)).status, 200);
  });

  it('跨域实时连接带凭据时返回正确的 CORS 头', async () => {
    const c = await new Client().login(T.owner.email, T.owner.password);
    const ctl = new AbortController();
    const r = await fetch(`${API}/api/events`, { headers: { cookie: c.cookie, origin: 'http://localhost:3100' }, signal: ctl.signal });
    assert.equal(r.headers.get('access-control-allow-origin'), 'http://localhost:3100');
    assert.equal(r.headers.get('access-control-allow-credentials'), 'true');
    ctl.abort();
  });

  it('别的网站发起的实时连接不会得到 CORS 授权', async () => {
    const c = await new Client().login(T.owner.email, T.owner.password);
    const ctl = new AbortController();
    const r = await fetch(`${API}/api/events`, { headers: { cookie: c.cookie, origin: 'https://evil.example' }, signal: ctl.signal });
    assert.equal(r.headers.get('access-control-allow-origin'), null);
    ctl.abort();
  });
});
