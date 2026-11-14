/**
 * 飞书长连接：在 worker 里和飞书保持 WebSocket 连接接收事件，不需要公网地址（和 Telegram 长轮询一样）。
 * 每个用长连接方式的团队一条连接；Redis 锁保证多个 worker 时只有一个在连。
 * 配置变化（换了应用、改成事件回调方式、删除）后自动断开或重连。
 */
import { randomBytes } from 'node:crypto';
import * as lark from '@larksuiteoapi/node-sdk';
import { redis } from '../redis.js';
import { setSetting } from '../settings.js';
import { apiBase } from './api.js';
import { FS_STATE, getFsConfig, handleFeishuCardAction, handleFeishuMessage, listFeishuTeams } from './service.js';

const me = randomBytes(6).toString('hex');
const LOCK = (teamId: string) => `fslock:${teamId}`;
const conns = new Map<string, { client: lark.WSClient; fingerprint: string }>();

async function holdLock(teamId: string) {
  const ok = await redis.set(LOCK(teamId), me, 'PX', 60_000, 'NX');
  if (ok) return true;
  if ((await redis.get(LOCK(teamId))) === me) {
    await redis.pexpire(LOCK(teamId), 60_000);
    return true;
  }
  return false;
}

const state = (teamId: string, connected: boolean, error?: string | null) =>
  setSetting(FS_STATE(teamId), { connected, at: new Date().toISOString(), error: error ?? null }).catch(() => {});

function stop(teamId: string) {
  const c = conns.get(teamId);
  if (!c) return;
  try {
    c.client.close({ force: true });
  } catch {}
  conns.delete(teamId);
}

async function connect(teamId: string, fingerprint: string) {
  const cfg = await getFsConfig(teamId);
  if (!cfg) return;
  // 事件里拿到的是最新配置：处理时重新读取，改了默认 Bot 等设置不用重连
  const current = async () => (await getFsConfig(teamId)) ?? cfg;
  const dispatcher = new lark.EventDispatcher({}).register({
    'im.message.receive_v1': async (data: any) => {
      // 不等处理完：长连接也要求尽快确认收到
      void current()
        .then((c) => handleFeishuMessage(teamId, c, data))
        .catch((e) => console.error('[feishu] handle message failed', e?.message ?? e));
    },
    'card.action.trigger': async (data: any) => handleFeishuCardAction(teamId, await current(), data),
  } as any);
  let ready = false;
  let failed = false;
  // SDK 有些错误只写日志、不触发 onError（比如 App ID 不对）：把错误日志记成连接状态，网页上能看到
  const fmt = (args: any[]) => args.flat().map((a) => (typeof a === 'string' ? a : (a?.message ?? JSON.stringify(a)))).filter((a) => a !== '[ws]').join(' ').slice(0, 300);
  const logger = {
    error: (...a: any[]) => {
      console.error('[feishu ws]', teamId, fmt(a));
      if (!ready) {
        failed = true;
        void state(teamId, false, fmt(a));
      }
    },
    warn: (...a: any[]) => console.warn('[feishu ws]', teamId, fmt(a)),
    info: () => {},
    debug: () => {},
    trace: () => {},
  };
  const client = new lark.WSClient({
    logger,
    appId: cfg.creds.appId,
    appSecret: cfg.creds.appSecret,
    domain: apiBase(cfg.domain),
    loggerLevel: lark.LoggerLevel.warn,
    autoReconnect: true,
    source: 'openbot',
    onReady: () => {
      ready = true;
      void state(teamId, true);
    },
    onReconnected: () => {
      ready = true;
      void state(teamId, true);
    },
    onReconnecting: () => void state(teamId, false, '连接断开，正在重连'),
    onError: (e: Error) => void state(teamId, false, e.message),
  });
  conns.set(teamId, { client, fingerprint });
  await client.start({ eventDispatcher: dispatcher }).catch((e: any) => state(teamId, false, e?.message ?? String(e)));
  setTimeout(() => {
    if (!ready && !failed && conns.get(teamId)?.client === client) void state(teamId, false, '30 秒内没有连上飞书：请确认开发者后台「事件与回调」里选择了“使用长连接接收事件”，并且应用已发布');
  }, 30_000).unref();
}

/** 每 10 秒同步：需要长连接的团队连上，不需要的断开 */
export function startFeishuManager() {
  const sync = async () => {
    const teams = await listFeishuTeams().catch(() => [] as string[]);
    const want = new Map<string, string>();
    for (const t of teams) {
      const cfg = await getFsConfig(t).catch(() => null);
      if (cfg?.mode === 'ws') want.set(t, `${cfg.domain}:${cfg.creds.appId}:${cfg.creds.appSecret.length}:${cfg.creds.appSecret.slice(-4)}`);
    }
    for (const [t, fp] of want) {
      if (!(await holdLock(t).catch(() => false))) {
        stop(t);
        continue;
      }
      const c = conns.get(t);
      if (c && c.fingerprint === fp) continue;
      stop(t);
      void connect(t, fp);
    }
    for (const t of [...conns.keys()]) {
      if (!want.has(t)) {
        stop(t);
        await redis.del(LOCK(t)).catch(() => {});
      }
    }
  };
  void sync();
  const timer = setInterval(() => void sync(), 10_000);
  return () => {
    clearInterval(timer);
    for (const t of [...conns.keys()]) stop(t);
  };
}
