import { randomBytes } from 'node:crypto';
import { redis } from '../lib/redis.js';

const LOCK_TTL_MS = 60_000;
const WAIT_TIMEOUT_MS = 45_000;

/** 进程内 FIFO 队列，减少并发时对 Redis 的无效轮询 */
const localQueues = new Map<string, Promise<void>>();

const lockKey = (deviceId: string) => `mobile:lock:${deviceId}`;

/**
 * 设备级互斥锁（进程内 FIFO + Redis 跨进程租约）：
 * 物理/云手机同一时刻只有一个前台屏幕，多 Bot 或定时任务并发操作同一台手机时自动排队，避免点击互相踩踏。
 */
export async function withMobileLock<T>(deviceId: string, owner: string, fn: () => Promise<T>): Promise<T> {
  const prev = localQueues.get(deviceId) ?? Promise.resolve();
  let releaseLocal!: () => void;
  const current = new Promise<void>((r) => {
    releaseLocal = r;
  });
  const chained = prev.then(() => current);
  localQueues.set(deviceId, chained);

  await prev;

  const token = `${owner}:${randomBytes(6).toString('hex')}`;
  const key = lockKey(deviceId);
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  let acquired = false;

  try {
    while (Date.now() < deadline) {
      const ok = await redis.set(key, token, 'PX', LOCK_TTL_MS, 'NX').catch(() => 'OK');
      if (ok === 'OK') {
        acquired = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!acquired) {
      const holder = await redis.get(key).catch(() => null);
      const who = holder ? holder.split(':')[0] : '其他任务';
      throw new Error(`手机设备正被「${who}」占用，等待超时，请稍后重试。`);
    }

    // 长操作期间续租，避免 60s 内被误释放
    const renew = setInterval(() => {
      redis.pexpire(key, LOCK_TTL_MS).catch(() => {});
    }, 20_000);
    try {
      return await fn();
    } finally {
      clearInterval(renew);
      // 仅释放自己持有的锁
      const cur = await redis.get(key).catch(() => null);
      if (cur === token) await redis.del(key).catch(() => {});
    }
  } finally {
    releaseLocal();
    if (localQueues.get(deviceId) === chained) localQueues.delete(deviceId);
  }
}

export async function getMobileLockOwner(deviceId: string): Promise<string | null> {
  const val = await redis.get(lockKey(deviceId)).catch(() => null);
  return val ? val.split(':')[0] : null;
}
