/** Real PostgreSQL + Redis + authenticated API; no model calls required. */
import './unit-env.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import { db, pool, schema } from '../src/db/index.js';
import { redis } from '../src/lib/redis.js';
import { newId } from '../src/lib/id.js';
import { memoryOwner, soleTranscriptUser } from '../src/lib/memory-owner.js';
import { rememberMemory, recallMemories, updateMemory, forgetMemory } from '../src/lib/memory-service.js';
import { listUserProfile } from '../src/lib/user-profile.js';
import { recordEpisodeForConversation, searchEpisodes, listRecentEpisodes } from '../src/lib/episodes.js';
import { attachMemoryContext, makeMemoryContext, replayMemoryContexts } from '../src/lib/memory-context.js';
import { Client, newTeam, addMember, mockBot } from './helpers.js';

describe('个人记忆归属与跨成员隔离', () => {
  let a: Client, b: Client, teamId: string, botId: string, userA: string, userB: string;
  let memoryId: string, profileId: string, convId: string;
  before(async () => {
    ({ c: a, teamId } = await newTeam('个人记忆隔离'));
    b = await addMember(a, teamId, `${newId('member')}@test.local`);
    const members = await db.select().from(schema.memberships).where(eq(schema.memberships.teamId, teamId));
    userA = members.find(m => m.role === 'owner')!.userId;
    userB = members.find(m => m.role === 'member')!.userId;
    ({ id: botId } = await mockBot(a));
  });
  after(async () => { redis.disconnect(); await pool.end(); });

  it('迁移只回填唯一可证实的成员；多人或缺失来源保持未知', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`
        CREATE TEMP TABLE messages (conversation_id text, role text, author_user_id text) ON COMMIT DROP;
        CREATE TEMP TABLE memberships (team_id text, user_id text) ON COMMIT DROP;
        CREATE TEMP TABLE bots (id text, team_id text) ON COMMIT DROP;
        CREATE TEMP TABLE memories (id text, bot_id text, conversation_id text) ON COMMIT DROP;
        CREATE TEMP TABLE conversation_episodes (id text, conversation_id text) ON COMMIT DROP;
        CREATE TEMP TABLE user_profiles (id text, team_id text) ON COMMIT DROP;
        INSERT INTO memberships VALUES ('solo','a'),('multi','a'),('multi','b');
        INSERT INTO bots VALUES ('bot-solo','solo'),('bot-multi','multi');
        INSERT INTO messages VALUES ('known','user','b'),('mixed','user','a'),('mixed','user','b'),('missing','user',NULL),('missing','user','b');
        INSERT INTO memories VALUES ('known','bot-multi','known'),('mixed','bot-multi','mixed'),('missing','bot-multi','missing'),('manual-solo','bot-solo',NULL),('manual-multi','bot-multi',NULL);
        INSERT INTO conversation_episodes VALUES ('known','known'),('mixed','mixed');
        INSERT INTO user_profiles VALUES ('solo','solo'),('multi','multi');
      `);
      await client.query(readFileSync(new URL('../drizzle/0038_memory_owner.sql', import.meta.url), 'utf8'));
      const memories = Object.fromEntries((await client.query('SELECT id, owner_user_id FROM memories')).rows.map(r => [r.id, r.owner_user_id]));
      assert.deepEqual(memories, { known: 'b', mixed: null, missing: null, 'manual-solo': 'a', 'manual-multi': null });
      const profiles = Object.fromEntries((await client.query('SELECT id, owner_user_id FROM user_profiles')).rows.map(r => [r.id, r.owner_user_id]));
      assert.deepEqual(profiles, { solo: 'a', multi: null });
    } finally { await client.query('ROLLBACK'); client.release(); }
  });

  it('同一 Bot 的两位成员各自存储、去重和读取；精确 ID 不能越界', async () => {
    const saved = await a.ok<any>('POST', `/api/bots/${botId}/memories`, { content: '周四去北辰医院复诊，联系人林医生', kind: 'user' });
    memoryId = saved.id;
    assert.equal(saved.ownerUserId, userA);
    const actorB = { botId, teamId, ownerUserId: userB };
    const other = await rememberMemory(actorB, { content: saved.content, type: 'user' });
    assert.equal(other.ok, true);
    assert.notEqual(other.ok && other.id, memoryId, '跨成员不得把别人已有记录当成本人去重命中');
    assert.deepEqual((await recallMemories(botId, teamId, { ids: [memoryId], ownerUserId: userB })).memories, []);
    assert.equal((await recallMemories(botId, teamId, { ids: [memoryId], ownerUserId: userA })).memories.length, 1);
    assert.equal((await b.ok<any[]>('GET', `/api/bots/${botId}/memories`)).some(m => m.id === memoryId), false);
    assert.equal((await b.del(`/api/memories/${memoryId}`)).status, 404);
    assert.equal((await updateMemory(actorB, { id: memoryId, content: '篡改' })).ok, false);
    await forgetMemory(actorB, memoryId);
    assert.equal((await recallMemories(botId, teamId, { ids: [memoryId], ownerUserId: userA })).memories.length, 1);
  });

  it('画像只在同一成员的 Bot 之间共享；显式团队记忆仍共享', async () => {
    const result = await rememberMemory({ botId, teamId, ownerUserId: userA }, { scope: 'user', content: '偏好中文简洁回答', type: 'user' });
    assert.equal(result.ok, true); if (!result.ok) return;
    profileId = result.id;
    const second = await mockBot(a);
    assert.ok((await recallMemories(second.id, teamId, { ids: [profileId], ownerUserId: userA })).memories.length);
    assert.deepEqual(await listUserProfile(teamId, userB), []);
    const shared = newId('tmem');
    await db.insert(schema.teamMemories).values({ id: shared, teamId, content: '公共报表每周五发布' });
    assert.equal((await recallMemories(botId, teamId, { ids: [shared], ownerUserId: userB })).memories.length, 1);
    assert.equal(await memoryOwner({ teamId }), null, '多人团队不能猜一个人作为默认身份');
    assert.equal((await rememberMemory({ botId, teamId }, { content: '未知归属' })).ok, false);
  });

  it('历史摘要与原文摘录按成员过滤；跨 Bot 查询也保持归属', async () => {
    convId = newId('conv');
    await db.insert(schema.conversations).values({ id: convId, botId, title: '私人复诊安排' });
    await db.insert(schema.messages).values([
      { id: newId('msg'), conversationId: convId, role: 'user', authorUserId: userA, content: { role: 'user', content: '周四去北辰医院找林医生复诊' }, seq: 1 },
      { id: newId('msg'), conversationId: convId, role: 'assistant', content: { role: 'assistant', content: '已记录复诊安排' }, seq: 2 },
    ]);
    await recordEpisodeForConversation(convId, botId);
    assert.equal((await listRecentEpisodes(botId, 20, userA)).length, 1);
    assert.deepEqual(await listRecentEpisodes(botId, 20, userA, convId), [], '当前对话自己的摘要不作为历史召回候选');
    assert.deepEqual(await listRecentEpisodes(botId, 20, userB), []);
    assert.ok((await searchEpisodes(botId, teamId, { ownerUserId: userA, query: '复诊', allBots: true }))[0]?.excerpts?.join('').includes('北辰医院') || (await searchEpisodes(botId, teamId, { ownerUserId: userA, query: '复诊' }))[0]?.summary.includes('北辰医院'));
    assert.deepEqual(await searchEpisodes(botId, teamId, { ownerUserId: userB, query: '复诊', allBots: true }), []);
    await db.insert(schema.messages).values({ id: newId('msg'), conversationId: convId, role: 'user', authorUserId: userB, content: { role: 'user', content: '共同讨论' }, seq: 3 });
    await recordEpisodeForConversation(convId, botId);
    assert.deepEqual(await listRecentEpisodes(botId, 20, userA), []);
    assert.equal(soleTranscriptUser([{ role: 'user', authorUserId: userA }, { role: 'user', authorUserId: userB }]), null);
  });

  it('上下文事件换成员后不重放旧召回；未归属旧记录不注入', async () => {
    const event = makeMemoryContext(new Date(), '私人复诊安排', [], userA);
    const messages = attachMemoryContext([{ role: 'user', content: '继续' }], botId, event);
    assert.ok(JSON.stringify(replayMemoryContexts(messages, botId, [], userA)).includes('私人复诊安排'));
    assert.ok(!JSON.stringify(replayMemoryContexts(messages, botId, [], userB)).includes('私人复诊安排'));
    const legacyId = newId('mem');
    await db.insert(schema.memories).values({ id: legacyId, botId, content: '旧记录无法确认用户' });
    assert.deepEqual((await recallMemories(botId, teamId, { ids: [legacyId], ownerUserId: userA })).memories, []);
  });
});
