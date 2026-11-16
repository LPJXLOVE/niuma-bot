import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { API } from './env.js';
import { Client, mockBot, newTeam } from './helpers.js';

describe('快捷对话令牌', () => {
  let c: Client, token: string;
  const quick = (body: object, t = token) => fetch(`${API}/api/quick`, { method: 'POST', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });

  before(async () => {
    ({ c } = await newTeam('快捷对话'));
    await mockBot(c, { approvalMode: 'auto' });
  });

  it('生成令牌：只显示一次，之后只能看到有没有', async () => {
    token = (await c.ok<any>('POST', '/api/quick-token')).token;
    assert.match(token, /^obq_/);
    const s = await c.ok<any>('GET', '/api/quick-token');
    assert.equal(s.exists, true);
    assert.ok(!JSON.stringify(s).includes(token));
  });

  it('wait=true：等它做完，直接返回回复', async () => {
    const r = await quick({ text: '你好呀', wait: true });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.status, 'succeeded');
    assert.match(j.reply, /收到：你好呀/);
    assert.match(j.url, /\/b\/bot_[^?]+\?c=conv_/);
  });

  it('令牌只能用来发快捷消息，不能调别的接口', async () => {
    const r = await fetch(`${API}/api/bots`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(r.status, 401);
  });

  it('错的令牌、重新生成后的旧令牌、停用后都不能用', async () => {
    assert.equal((await quick({ text: 'x' }, 'obq_wrongwrongwrongwrongwrong')).status, 401);
    const old = token;
    token = (await c.ok<any>('POST', '/api/quick-token')).token;
    assert.equal((await quick({ text: 'x' }, old)).status, 401);
    await c.ok('DELETE', '/api/quick-token');
    assert.equal((await quick({ text: 'x' })).status, 401);
  });
});
