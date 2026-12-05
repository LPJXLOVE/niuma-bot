/** 复盘的时机：一轮进行中不复盘（会把半截内容沉淀成摘要）；只有新回复时摘要照常更新。Real PostgreSQL + Redis，不调用模型。 */
import './unit-env.js';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import { db, pool, schema } from '../src/db/index.js';
import { redis } from '../src/lib/redis.js';
import { newId } from '../src/lib/id.js';
import { reflectConversation, reflectQueue } from '../src/lib/reflect.js';
import { Client, newTeam, mockBot } from './helpers.js';

describe('复盘的时机', () => {
  let a: Client, botId: string, convId: string;
  const msg = (seq: number, role: 'user' | 'assistant', text: string) =>
    ({ id: newId('msg'), conversationId: convId, role, content: { role, content: text } as any, seq});
  before(async () => {
    ({ c: a } = await newTeam('复盘时机'));
    ({ id: botId } = await mockBot(a));
    convId = newId('conv');
    await db.insert(schema.conversations).values({ id: convId, botId, title: '抖音上传测试' });
    await db.insert(schema.messages).values([msg(1, 'user', '测试上传抖音'), msg(2, 'assistant', '标题已填，现在设置可见范围')]);
  });
  after(async () => {
    await reflectQueue.close();
    (reflectQueue.opts.connection as any).disconnect();
    redis.disconnect();
    await pool.end();
    setTimeout(() => process.exit(0), 500).unref();
  });

  it('对话里还有任务在跑：不复盘、不清除待办，也不写情景摘要', async () => {
    const runId = newId('run');
    await db.insert(schema.runs).values({ id: runId, botId, conversationId: convId, trigger: 'user', status: 'running' });
    await db.insert(schema.messages).values(msg(3, 'user', '冒烟测试 browser_run'));
    await redis.hset(`reflect:pending:${botId}`, convId, String(Date.now()));
    assert.equal(await reflectConversation(convId), null);
    assert.ok(await redis.hget(`reflect:pending:${botId}`, convId), '待办还在，这一轮结束时会重新安排');
    assert.deepEqual(await db.select().from(schema.conversationEpisodes).where(eq(schema.conversationEpisodes.conversationId, convId)), []);
    await db.update(schema.runs).set({ status: 'succeeded' }).where(eq(schema.runs.id, runId));
  });

  it('只有新回复、没有新的用户消息：情景摘要跟上，新问题和它的回复配成一对', async () => {
    // 上一次复盘已经处理到第 3 条（新的问题）；之后只多了回复
    await db.update(schema.conversations).set({ reflectedSeq: 3 }).where(eq(schema.conversations.id, convId));
    await db.insert(schema.messages).values(msg(4, 'assistant', '4 步全部通过'));
    await reflectConversation(convId);
    const [ep] = await db.select().from(schema.conversationEpisodes).where(eq(schema.conversationEpisodes.conversationId, convId));
    assert.match(ep.summary, /后续补充：冒烟测试 browser_run/);
    assert.match(ep.summary, /结论\/进展：4 步全部通过/);
    assert.doesNotMatch(ep.summary, /标题已填|尚未回复/);
  });
});
