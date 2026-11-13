/**
 * 在 worker 里用长轮询接收 Telegram 消息（不需要公网地址）。
 * 每个配置了 Telegram 的团队一个循环；Redis 锁保证多个 worker 时只有一个在拉取。
 */
import { randomBytes } from 'node:crypto';
import { redis } from '../redis.js';
import { getSetting, setSetting } from '../settings.js';
import { TelegramError, tg } from './api.js';
import { getTgConfig, handleUpdate, listTelegramTeams, TG_KEY, TG_STATE, type TgConfig } from './service.js';

const me = randomBytes(6).toString('hex');
const running = new Map<string, { stop: boolean }>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function holdLock(teamId: string) {
  const key = `tglock:${teamId}`;
  const ok = await redis.set(key, me, 'PX', 60_000, 'NX');
  if (ok) return true;
  if ((await redis.get(key)) === me) {
    await redis.pexpire(key, 60_000);
    return true;
  }
  return false;
}

async function loop(teamId: string, flag: { stop: boolean }) {
  while (!flag.stop) {
    try {
      if (!(await holdLock(teamId))) {
        await sleep(10_000);
        continue;
      }
      const cfg = await getTgConfig(teamId);
      if (!cfg) break;
      const state = (await getSetting<{ offset?: number }>(TG_STATE(teamId))) ?? {};
      const updates = await tg<any[]>(cfg.token, 'getUpdates', { offset: state.offset ?? 0, timeout: 25, allowed_updates: ['message', 'callback_query'] }, 35_000);
      let offset = state.offset ?? 0;
      for (const u of updates) {
        offset = u.update_id + 1;
        await handleUpdate(teamId, cfg.token, u).catch((e) => console.error('[telegram] handle update failed', e?.message ?? e));
        await setSetting(TG_STATE(teamId), { offset });
      }
      if (cfg.lastError) {
        const raw = await getSetting<TgConfig>(TG_KEY(teamId));
        if (raw) await setSetting(TG_KEY(teamId), { ...raw, lastError: null });
      }
    } catch (e: any) {
      if (flag.stop) break;
      const msg = e instanceof TelegramError ? `${e.code} ${e.message}` : (e?.message ?? String(e));
      const raw = await getSetting<TgConfig>(TG_KEY(teamId)).catch(() => null);
      if (raw) await setSetting(TG_KEY(teamId), { ...raw, lastError: msg }).catch(() => {});
      await sleep(e instanceof TelegramError && e.code === 401 ? 60_000 : 5_000);
    }
  }
  running.delete(teamId);
}

/** 每 10 秒同步一次：新配置的团队开始轮询，删除配置的团队停止 */
export function startTelegramManager() {
  const sync = async () => {
    const teams = new Set(await listTelegramTeams().catch(() => [] as string[]));
    for (const t of teams) {
      if (!running.has(t)) {
        const flag = { stop: false };
        running.set(t, flag);
        void loop(t, flag);
      }
    }
    for (const [t, flag] of running) if (!teams.has(t)) flag.stop = true;
  };
  void sync();
  const timer = setInterval(sync, 10_000);
  return () => {
    clearInterval(timer);
    for (const f of running.values()) f.stop = true;
  };
}
