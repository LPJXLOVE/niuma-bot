import './unit-env.js';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import { db, pool, schema } from '../src/db/index.js';
import { runMigrations } from '../src/db/migrate.js';
import { newId } from '../src/lib/id.js';
import { redis } from '../src/lib/redis.js';
import {
  buildFollowUpSignature,
  captureRunOutcome,
  isInQuietHours,
  PROACTIVITY_KEY,
  proactivityConfig,
  proactivityQueue,
  processFollowUpTrigger,
  setProactivityConfig,
} from '../src/lib/proactivity.js';
import { deliveryQueue, mailQueue, routineQueue, runQueue } from '../src/queue/index.js';

describe('Proactivity（Phase 1：0 Token 断链跟进与单一主助理出口）', () => {
  const teamId = newId('team');
  const primaryBotId = newId('bot');
  const workerBotId = newId('bot');
  const convId = newId('conv');
  const runId = newId('run');

  before(async () => {
    await runMigrations();
  });

  it('isInQuietHours 正确处理跨午夜与同日勿扰时段', () => {
    const overnight = { enabled: true, start: '22:00', end: '08:30', timezone: 'UTC' };
    assert.equal(isInQuietHours(overnight, new Date('2026-12-23T23:15:00Z')), true);
    assert.equal(isInQuietHours(overnight, new Date('2026-12-24T07:00:00Z')), true);
    assert.equal(isInQuietHours(overnight, new Date('2026-12-24T12:00:00Z')), false);
    assert.equal(isInQuietHours({ ...overnight, enabled: false }, new Date('2026-12-23T23:15:00Z')), false);

    const sameDay = { enabled: true, start: '12:00', end: '14:00', timezone: 'UTC' };
    assert.equal(isInQuietHours(sameDay, new Date('2026-12-23T13:00:00Z')), true);
    assert.equal(isInQuietHours(sameDay, new Date('2026-12-23T15:00:00Z')), false);
  });

  it('任务失败写入 follow_ups → 触发后由主助理生成 proactive 建议 → 后续成功后自动消解', async () => {
    await db.insert(schema.teams).values({ id: teamId, name: 'Proactivity Test Team' });
    await db.insert(schema.bots).values([
      { id: primaryBotId, teamId, name: '幕僚长', avatar: '🧠', role: 'primary', isPrimary: true },
      { id: workerBotId, teamId, name: '视频号专员', avatar: '🎬', role: 'worker', isPrimary: false },
    ]);
    await db.insert(schema.conversations).values({ id: convId, botId: workerBotId, title: 'EP16 视频号发布' });
    await db.insert(schema.runs).values({
      id: runId,
      teamId,
      conversationId: convId,
      botId: workerBotId,
      trigger: 'routine',
      status: 'failed',
      error: '登录二维码过期',
    });

    await setProactivityConfig(
      teamId,
      proactivityConfig.parse({
        enabled: true,
        quietHours: { enabled: false, start: '22:00', end: '08:30', timezone: 'Asia/Shanghai' },
      }),
    );

    const [workerBot] = await db.select().from(schema.bots).where(eq(schema.bots.id, workerBotId));
    const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, convId));
    const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));

    // 1. 失败捕获
    await captureRunOutcome({ run, bot: workerBot, conv, status: 'failed', error: '登录二维码过期', patrol: false, recovering: false });
    const fups = await db.select().from(schema.followUps).where(eq(schema.followUps.teamId, teamId));
    assert.equal(fups.length, 1);
    assert.equal(fups[0].status, 'active');
    assert.equal(fups[0].signature, buildFollowUpSignature('unfinished_work', `${workerBotId}:${convId}`));

    // 2. 到期触发：归口到主助理 primaryBotId，并生成 proactive 建议卡
    const res = await processFollowUpTrigger(fups[0].id);
    assert.ok(res.suggestionId);
    const [sug] = await db.select().from(schema.suggestions).where(eq(schema.suggestions.id, res.suggestionId!));
    assert.equal(sug.kind, 'proactive');
    assert.equal(sug.botId, primaryBotId, '必须由主助理作为单一敲门人发出');
    assert.equal(sug.payload.targetBotId, workerBotId);
    assert.equal(sug.status, 'pending');

    // 3. 后续同一对话运行成功：自动消解 follow_up 与过时的 pending 建议
    await captureRunOutcome({ run, bot: workerBot, conv, status: 'succeeded', error: undefined, patrol: false, recovering: false });
    const [fupAfter] = await db.select().from(schema.followUps).where(eq(schema.followUps.id, fups[0].id));
    const [sugAfter] = await db.select().from(schema.suggestions).where(eq(schema.suggestions.id, sug.id));
    assert.equal(fupAfter.status, 'resolved');
    assert.equal(sugAfter.status, 'dismissed');
  });

  after(async () => {
    await db.delete(schema.settings).where(eq(schema.settings.key, PROACTIVITY_KEY(teamId))).catch(() => {});
    await db.delete(schema.teams).where(eq(schema.teams.id, teamId)).catch(() => {});
    await Promise.all([
      proactivityQueue.close(),
      runQueue.close(),
      routineQueue.close(),
      deliveryQueue.close(),
      mailQueue.close(),
    ]).catch(() => {});
    redis.disconnect();
    await pool.end();
  });
});
