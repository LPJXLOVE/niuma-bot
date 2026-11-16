/**
 * Slack 连接管理（在 worker 里运行）：每 10 秒看一下哪些团队配置了 Slack，
 * 每个团队保持一条 Socket Mode 连接（Redis 锁保证多个 worker 只连一次），断了自动重连，令牌变了就换。
 */
import { createHash } from 'node:crypto';
import { redis } from '../redis.js';
import { setSetting } from '../settings.js';
import { socketSession } from './api.js';
import { getSlackConfig, handleSlackAction, handleSlackMessage, listSlackTeams, SLACK_STATE } from './service.js';

const LOCK = (teamId: string) => `slacklock:${teamId}`;
const me = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

export function startSlackManager() {
  const conns = new Map<string, { fp: string; stop: AbortController }>();

  async function run(teamId: string, fp: string, stop: AbortController) {
    const state = (s: Record<string, unknown>) => setSetting(SLACK_STATE(teamId), { ...s, at: new Date().toISOString() }).catch(() => {});
    while (!stop.signal.aborted) {
      const cfg = await getSlackConfig(teamId).catch(() => null);
      if (!cfg) break;
      try {
        await state({ connected: true, lastError: null });
        await socketSession(
          cfg.appToken,
          async (env) => {
            const fresh = (await getSlackConfig(teamId)) ?? cfg;
            if (env.type === 'events_api') {
              const ev = env.payload?.event;
              if (ev?.type === 'message' || ev?.type === 'app_mention') await handleSlackMessage(teamId, fresh, ev);
            } else if (env.type === 'interactive' && env.payload?.type === 'block_actions') {
              await handleSlackAction(teamId, fresh, env.payload);
            }
          },
          stop.signal,
        );
      } catch (e: any) {
        await state({ connected: false, lastError: String(e?.message ?? e) });
        await new Promise((r) => setTimeout(r, 15_000));
        continue;
      }
      // 正常断开（Slack 定期要求重连）：马上再连
      await new Promise((r) => setTimeout(r, 1000));
    }
    await state({ connected: false });
  }

  async function sync() {
    const teams = new Set(await listSlackTeams().catch(() => [] as string[]));
    for (const [teamId, c] of conns) {
      const cfg = teams.has(teamId) ? await getSlackConfig(teamId).catch(() => null) : null;
      const fp = cfg ? createHash('sha256').update(cfg.appToken + cfg.botToken).digest('hex') : '';
      if (!cfg || fp !== c.fp) {
        c.stop.abort();
        conns.delete(teamId);
        await redis.del(LOCK(teamId)).catch(() => {});
      } else {
        await redis.set(LOCK(teamId), me, 'EX', 30).catch(() => {});
      }
    }
    for (const teamId of teams) {
      if (conns.has(teamId)) continue;
      const cfg = await getSlackConfig(teamId).catch(() => null);
      if (!cfg) continue;
      if ((await redis.set(LOCK(teamId), me, 'EX', 30, 'NX')) !== 'OK') continue;
      const stop = new AbortController();
      const fp = createHash('sha256').update(cfg.appToken + cfg.botToken).digest('hex');
      conns.set(teamId, { fp, stop });
      run(teamId, fp, stop).finally(() => conns.delete(teamId));
    }
  }

  const timer = setInterval(() => sync().catch((e) => console.error('[slack] sync', e?.message ?? e)), Number(process.env.SLACK_SYNC_MS || 10_000));
  sync().catch(() => {});
  return async () => {
    clearInterval(timer);
    for (const [teamId, c] of conns) {
      c.stop.abort();
      await redis.del(LOCK(teamId)).catch(() => {});
    }
  };
}
