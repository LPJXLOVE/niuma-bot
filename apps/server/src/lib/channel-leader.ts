import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';

export type WorkerRole = 'all' | 'jobs' | 'channels';

export function parseWorkerRole(raw: string | undefined): WorkerRole {
  if (raw === 'jobs' || raw === 'channels' || raw === 'all') return raw;
  return 'all';
}

const RENEW_SCRIPT = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('pexpire', KEYS[1], ARGV[2])
else
  return 0
end
`;

const RELEASE_SCRIPT = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('del', KEYS[1])
else
  return 0
end
`;

export interface ChannelLeaderOptions {
  redis: Redis;
  /** Redis 租约键，默认 openbot:leader:channels */
  key?: string;
  /** 本实例标识，用于防止误删他人租约 */
  ownerId?: string;
  /** 租约过期时间（毫秒），默认 30s */
  ttlMs?: number;
  /** 续租 / 抢锁周期（毫秒），默认 ttlMs / 3 */
  renewMs?: number;
  /** 成为主节点时启动通道管理器，返回停止函数 */
  start: () => (() => void | Promise<void>) | Promise<() => void | Promise<void>>;
  onStateChange?: (isLeader: boolean, ownerId: string) => void;
}

export interface ChannelLeaderHandle {
  readonly ownerId: string;
  isLeader(): boolean;
  /** 立即尝试一次抢锁并启动定时续租/接管循环 */
  start(): Promise<boolean>;
  /** 优雅退出：停止通道并原子释放 Redis 租约，让备节点立刻接管 */
  close(): Promise<void>;
}

/**
 * 通道长连接 / 轮询单活选主器（Redis 租约锁）：
 * - 单机 / 桌面端：唯一 worker 启动瞬间拿到租约，行为与直启完全一致；
 * - 多副本 worker：同一时刻只有主节点运行 Telegram / 飞书 / Slack / iMessage，避免重复消费与 409 冲突；
 * - 主节点宕机或租约失效后，备节点自动接管。
 */
export function createChannelLeader(opts: ChannelLeaderOptions): ChannelLeaderHandle {
  const key = opts.key ?? 'openbot:leader:channels';
  const ownerId = opts.ownerId ?? `${process.pid}-${randomUUID().slice(0, 8)}`;
  const ttlMs = Math.max(1000, opts.ttlMs ?? 30_000);
  const renewMs = Math.max(200, opts.renewMs ?? Math.floor(ttlMs / 3));

  let leader = false;
  let closed = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopFn: (() => void | Promise<void>) | null = null;
  let inflight: Promise<void> | null = null;

  const stopChannels = async () => {
    const fn = stopFn;
    stopFn = null;
    if (!fn) return;
    try {
      await fn();
    } catch (e) {
      console.error('[channel-leader] stop channels failed:', e);
    }
  };

  const tryAcquire = async (): Promise<boolean> => {
    const ok = await opts.redis.set(key, ownerId, 'PX', ttlMs, 'NX');
    if (ok !== 'OK') return false;
    if (closed) {
      await opts.redis.eval(RELEASE_SCRIPT, 1, key, ownerId).catch(() => {});
      return false;
    }
    leader = true;
    try {
      stopFn = await opts.start();
      opts.onStateChange?.(true, ownerId);
      return true;
    } catch (e) {
      leader = false;
      stopFn = null;
      await opts.redis.eval(RELEASE_SCRIPT, 1, key, ownerId).catch(() => {});
      throw e;
    }
  };

  const tick = async () => {
    if (closed || inflight) return;
    const run = (async () => {
      try {
        if (leader) {
          const renewed = Number(await opts.redis.eval(RENEW_SCRIPT, 1, key, ownerId, String(ttlMs)));
          if (renewed !== 1) {
            leader = false;
            await stopChannels();
            opts.onStateChange?.(false, ownerId);
          }
        } else {
          await tryAcquire();
        }
      } catch (e) {
        console.error('[channel-leader] tick error:', e);
      }
    })();
    inflight = run;
    try {
      await run;
    } finally {
      inflight = null;
    }
  };

  return {
    ownerId,
    isLeader: () => leader,
    async start() {
      const acquired = await tryAcquire().catch((e) => {
        console.error('[channel-leader] initial acquire error:', e);
        return false;
      });
      if (!closed && !timer) {
        timer = setInterval(() => { void tick(); }, renewMs);
        timer.unref?.();
      }
      return acquired;
    },
    async close() {
      if (closed) return;
      closed = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (inflight) await inflight.catch(() => {});
      const wasLeader = leader;
      leader = false;
      await stopChannels();
      if (wasLeader) {
        await opts.redis.eval(RELEASE_SCRIPT, 1, key, ownerId).catch(() => {});
        opts.onStateChange?.(false, ownerId);
      }
    },
  };
}
