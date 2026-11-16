import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { addMember, chat, Client, mockBot, newTeam, waitRun } from './helpers.js';

describe('侧栏偏好：置顶、免打扰、归档、标为已读', () => {
  let c: Client, member: Client, other: Client, bot: string, bot2: string;
  before(async () => {
    const t = await newTeam('侧栏偏好');
    c = t.c;
    member = await addMember(c, t.teamId, `sp${Date.now()}@test.local`);
    ({ c: other } = await newTeam('侧栏偏好-别的团队'));
    bot = (await mockBot(c, { approvalMode: 'auto' })).id;
    bot2 = (await mockBot(c)).id;
  });

  it('按人保存：我置顶、免打扰、归档，同事看不到', async () => {
    await c.ok('POST', '/api/sidebar-prefs', { id: bot, pinned: true });
    await c.ok('POST', '/api/sidebar-prefs', { id: bot2, muted: true });
    const mine = await c.ok<any>('GET', '/api/sidebar-prefs');
    assert.deepEqual(mine.pinned, [bot]);
    assert.deepEqual(mine.muted, [bot2]);
    assert.deepEqual((await member.ok<any>('GET', '/api/sidebar-prefs')).pinned, []);
  });

  it('归档会取消置顶；再置顶会取消归档', async () => {
    let p = await c.ok<any>('POST', '/api/sidebar-prefs', { id: bot, archived: true });
    assert.deepEqual(p.pinned, []);
    assert.deepEqual(p.archived, [bot]);
    p = await c.ok<any>('POST', '/api/sidebar-prefs', { id: bot, pinned: true });
    assert.deepEqual(p.archived, []);
    assert.deepEqual(p.pinned, [bot]);
    p = await c.ok<any>('POST', '/api/sidebar-prefs', { id: bot2, muted: false });
    assert.deepEqual(p.muted, []);
  });

  it('别的团队的 Bot 不能设置', async () => {
    assert.equal((await other.req('POST', '/api/sidebar-prefs', { id: bot, pinned: true })).status, 404);
  });

  it('按 Bot 标为已读', async () => {
    const r = await chat(c, bot, '你好');
    await waitRun(c, r.conversationId);
    const unread = async () => (await c.ok<any[]>('GET', '/api/bots/overview')).find((b) => b.id === bot).unread;
    assert.ok((await unread()) > 0);
    await c.ok('POST', '/api/notifications/read', { botId: bot });
    assert.equal(await unread(), 0);
  });
});
