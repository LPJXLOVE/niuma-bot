import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { Redis } from 'ioredis';
import { createChannelLeader, parseWorkerRole } from '../src/lib/channel-leader.js';

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6380/1';
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Worker 角色解析与通道选主（Redis 租约锁）', () => {
  const client = new Redis(redisUrl);
  after(async () => {
    await client.quit();
  });

  it('parseWorkerRole 默认回退为 all，合法值原样保留', () => {
    assert.equal(parseWorkerRole(undefined), 'all');
    assert.equal(parseWorkerRole(''), 'all');
    assert.equal(parseWorkerRole('unknown'), 'all');
    assert.equal(parseWorkerRole('all'), 'all');
    assert.equal(parseWorkerRole('jobs'), 'jobs');
    assert.equal(parseWorkerRole('channels'), 'channels');
  });

  it('多副本竞争时仅一个主节点启动通道；主节点优雅退出后备节点立即接管', async () => {
    const key = `openbot:test:leader:${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let startedA = 0;
    let stoppedA = 0;
    let startedB = 0;
    let stoppedB = 0;

    const a = createChannelLeader({
      redis: client,
      key,
      ownerId: 'worker-a',
      ttlMs: 2000,
      renewMs: 250,
      start: () => {
        startedA++;
        return () => { stoppedA++; };
      },
    });
    const b = createChannelLeader({
      redis: client,
      key,
      ownerId: 'worker-b',
      ttlMs: 2000,
      renewMs: 250,
      start: () => {
        startedB++;
        return () => { stoppedB++; };
      },
    });

    try {
      assert.equal(await a.start(), true);
      assert.equal(a.isLeader(), true);
      assert.equal(startedA, 1);

      assert.equal(await b.start(), false);
      assert.equal(b.isLeader(), false);
      assert.equal(startedB, 0);

      // 主节点优雅退出：立即释放租约并停止通道，备节点在下一个周期接管
      await a.close();
      assert.equal(a.isLeader(), false);
      assert.equal(stoppedA, 1);

      for (let i = 0; i < 20 && !b.isLeader(); i++) await wait(100);
      assert.equal(b.isLeader(), true);
      assert.equal(startedB, 1);
    } finally {
      await a.close();
      await b.close();
      assert.equal(stoppedB, 1);
      await client.del(key);
    }
  });

  it('租约意外丢失时旧主节点主动降级并停止通道', async () => {
    const key = `openbot:test:leader-lost:${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let stopped = 0;

    const a = createChannelLeader({
      redis: client,
      key,
      ownerId: 'worker-a',
      ttlMs: 2000,
      renewMs: 200,
      start: () => () => { stopped++; },
    });

    try {
      assert.equal(await a.start(), true);
      assert.equal(a.isLeader(), true);

      // 模拟网络分区导致租约被他人抢占
      await client.set(key, 'other-owner', 'PX', 5000);

      for (let i = 0; i < 20 && a.isLeader(); i++) await wait(100);
      assert.equal(a.isLeader(), false);
      assert.equal(stopped, 1);
      // 旧主降级不得误删他人持有的租约
      assert.equal(await client.get(key), 'other-owner');
    } finally {
      await a.close();
      await client.del(key);
    }
  });
});
