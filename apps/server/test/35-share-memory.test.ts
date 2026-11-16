import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { API } from './env.js';
import { Client, mockBot, newTeam } from './helpers.js';

describe('模板分享链接', () => {
  let a: Client, b: Client, bot: string, path: string;
  before(async () => {
    ({ c: a } = await newTeam('分享方'));
    ({ c: b } = await newTeam('导入方'));
    bot = (await mockBot(a, { name: '周报助手', role: '每周五整理团队周报' })).id;
    await a.ok('POST', `/api/bots/${bot}/skills`, { name: '写周报', description: '整理周报', content: '1. 收集\n2. 汇总' });
    await a.ok('POST', `/api/bots/${bot}/memories`, { content: '老板喜欢表格' });
    await a.ok('POST', '/api/secrets', { name: 'SECRET_X', kind: 'token', value: 'super-secret-value' });
  });

  it('生成链接：不用登录就能读，里面没有密钥，默认没有记忆', async () => {
    const r = await a.ok<any>('POST', `/api/bots/${bot}/share-template`, {});
    path = r.path;
    const res = await fetch(`${API}${path}`);
    assert.equal(res.status, 200);
    const t = await res.json();
    assert.equal(t.name, '周报助手');
    assert.equal(t.skills.length, 1);
    assert.deepEqual(t.memories, []);
    assert.ok(!JSON.stringify(t).includes('super-secret-value'));
  });

  it('别的团队用链接或分享 ID 导入', async () => {
    const r1 = await b.ok<any>('POST', '/api/bots/import', { link: `${API}${path}` });
    assert.equal(r1.bot.name, '周报助手');
    assert.equal(r1.skills, 1);
    const id = path.split('/').pop()!;
    const r2 = await b.ok<any>('POST', '/api/bots/import', { link: id, name: '周报 2' });
    assert.equal(r2.bot.name, '周报 2');
  });

  it('停止分享后链接失效；乱填的链接报错', async () => {
    await a.ok('DELETE', `/api/bots/${bot}/share-template`);
    assert.equal((await fetch(`${API}${path}`)).status, 404);
    assert.equal((await b.req('POST', '/api/bots/import', { link: path.split('/').pop() })).status, 404);
    assert.equal((await b.req('POST', '/api/bots/import', { link: 'http://evil.example/x' })).status, 400);
    assert.equal((await b.req('POST', '/api/bots/import', { link: 'https://openbot.invalid/api/share/templates/abcdefgh123' })).status, 400);
    assert.equal((await b.req('POST', '/api/bots/import', { link: 'https://127.0.0.1/api/share/templates/abcdefgh123' })).status, 400);
  });

  it('别的团队不能替我生成或停止分享', async () => {
    assert.equal((await b.req('POST', `/api/bots/${bot}/share-template`, {})).status, 404);
  });
});

describe('从其他 AI 助手导入记忆', () => {
  let c: Client, bot: string;
  before(async () => {
    ({ c } = await newTeam('导入记忆'));
    bot = (await mockBot(c)).id;
  });
  it('逐条加入，重复的跳过，标为手动添加', async () => {
    await c.ok('POST', `/api/bots/${bot}/memories`, { content: '我叫小王' });
    const r = await c.ok<any>('POST', `/api/bots/${bot}/memories/import`, { items: ['我叫小王', '在上海做产品经理', '回复用中文，结论放前面', '在上海做产品经理'] });
    assert.equal(r.added, 2);
    const list = await c.ok<any[]>('GET', `/api/bots/${bot}/memories`);
    assert.equal(list.length, 3);
    assert.ok(list.filter((m) => m.content !== '我叫小王').every((m) => m.source === 'user'));
  });
});
