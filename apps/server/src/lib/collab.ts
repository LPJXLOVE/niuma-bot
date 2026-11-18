/**
 * 多 Bot 协作的两个规则：
 *  1. 按资源串行：委派任务时可以声明要独占的资源，声明了冲突资源的任务排队，一个做完再做下一个
 *  2. （转交见 delegation.ts）
 *
 * 资源写法：
 *   browser                  团队共用的云电脑浏览器（登录状态共享，同时操作同一个网站会互相干扰）
 *   workspace:/workspace/x   云电脑里的一个目录（或文件）；父子目录互相冲突
 * Bot 的私有目录不需要声明（别的 Bot 本来就碰不到）。
 */
import { and, asc, eq, gt, inArray, lt, ne, sql } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { isOthersPrivate } from './bot-dir.js';
import { redis } from './redis.js';

type Run = typeof schema.runs.$inferSelect;
export const MAX_RESOURCES = 5;
const ACTIVE = ['queued', 'running', 'waiting_approval'] as const;

/** 整理并校验资源声明；不合法就抛错（错误信息直接给模型看） */
export function normalizeResources(list: readonly string[] | null | undefined): string[] {
  const out = new Set<string>();
  for (const raw of list ?? []) {
    const r = String(raw ?? '').trim();
    if (!r || r.toLowerCase() === 'none') continue;
    if (r.toLowerCase() === 'browser') { out.add('browser'); continue; }
    const m = /^workspace:(.+)$/i.exec(r);
    if (!m) throw new Error(`资源「${r}」写法不对：只能是 browser，或 workspace:/workspace/目录`);
    const input = m[1].trim();
    const abs = input.startsWith('/') ? input : `/workspace/${input}`;
    const norm = abs.replace(/\/{2,}/g, '/').split('/').reduce<string[]>((acc, part) => {
      if (part === '..') acc.pop();
      else if (part && part !== '.') acc.push(part);
      return acc;
    }, []);
    const path = `/${norm.join('/')}`;
    if (path !== '/workspace' && !path.startsWith('/workspace/')) throw new Error(`资源路径必须在 /workspace 里：${input}`);
    if (isOthersPrivate('-', path) || path === '/workspace/.bots') throw new Error('不用为私有目录声明资源（每个 Bot 的私有目录只有它自己能用）');
    out.add(`workspace:${path}`);
  }
  if (out.size > MAX_RESOURCES) throw new Error(`一个任务最多声明 ${MAX_RESOURCES} 个资源`);
  return [...out].sort();
}

const pathOf = (r: string) => r.slice('workspace:'.length);
const overlaps = (a: string, b: string) => a === b || a === '/workspace' || b === '/workspace' || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/** 两组资源有没有冲突：同是 browser，或者目录相同 / 一个是另一个的上级 */
export function resourcesConflict(a: readonly string[], b: readonly string[]): string | null {
  for (const x of a) {
    for (const y of b) {
      if (x === 'browser' && y === 'browser') return 'browser';
      if (x.startsWith('workspace:') && y.startsWith('workspace:') && overlaps(pathOf(x), pathOf(y))) return x.length <= y.length ? x : y;
    }
  }
  return null;
}

export const describeResource = (r: string) => (r === 'browser' ? '浏览器' : `目录 ${pathOf(r)}`);

// ---------------- 排队：谁占着、谁先做 ----------------

const HOLDERS = (teamId: string) => `reslocks:${teamId}`;
const MUTEX = (teamId: string) => `reslock-mutex:${teamId}`;

export type ResourceLock = { ok: true } | { ok: false; reason: string };

/**
 * 试着占用这个任务声明的资源。
 * - 已有任务占着冲突资源 → 排队
 * - 更早排队、声明了冲突资源的任务还在等 → 让它先做（2 小时以前的不算，避免卡死）
 * 占用记录放在 Redis 里；占用者已经结束（进程挂了没来得及释放）会在下次检查时清掉。
 */
export async function tryLockResources(run: Run, teamId: string): Promise<ResourceLock> {
  if (!run.resources?.length) return { ok: true };
  const token = run.id;
  // 同一个团队里检查和占用要一起做：用一个很短的互斥锁
  let got = false;
  for (let i = 0; i < 20 && !got; i++) {
    got = (await redis.set(MUTEX(teamId), token, 'PX', 5000, 'NX')) === 'OK';
    if (!got) await new Promise((r) => setTimeout(r, 50));
  }
  if (!got) return { ok: false, reason: '前面还有任务在排队' };
  try {
    const held = await redis.hgetall(HOLDERS(teamId));
    for (const [holderId, json] of Object.entries(held)) {
      if (holderId === run.id) continue;
      const [h] = await db.select({ status: schema.runs.status, botId: schema.runs.botId }).from(schema.runs).where(eq(schema.runs.id, holderId));
      if (!h || !(ACTIVE as readonly string[]).includes(h.status)) { await redis.hdel(HOLDERS(teamId), holderId); continue; }
      const conflict = resourcesConflict(run.resources, JSON.parse(json) as string[]);
      if (conflict) {
        const [bot] = await db.select({ name: schema.bots.name }).from(schema.bots).where(eq(schema.bots.id, h.botId));
        return { ok: false, reason: `「${bot?.name ?? '另一个 Bot'}」正在用${describeResource(conflict)}，做完就轮到这个` };
      }
    }
    // 更早排队、声明了冲突资源的任务先做
    const older = await db.select({ id: schema.runs.id, resources: schema.runs.resources, botId: schema.runs.botId }).from(schema.runs)
      .innerJoin(schema.bots, eq(schema.bots.id, schema.runs.botId))
      .where(and(
        eq(schema.bots.teamId, teamId), eq(schema.runs.status, 'queued'), ne(schema.runs.id, run.id),
        lt(schema.runs.createdAt, run.createdAt), gt(schema.runs.createdAt, new Date(Date.now() - 2 * 3600_000)),
        sql`jsonb_array_length(${schema.runs.resources}) > 0`,
      )).orderBy(asc(schema.runs.createdAt)).limit(50);
    for (const o of older) {
      const conflict = resourcesConflict(run.resources, o.resources);
      if (conflict) return { ok: false, reason: `前面有任务在等${describeResource(conflict)}，按先后顺序做` };
    }
    await redis.hset(HOLDERS(teamId), run.id, JSON.stringify(run.resources));
    await redis.expire(HOLDERS(teamId), 3 * 3600);
    return { ok: true };
  } finally {
    if ((await redis.get(MUTEX(teamId))) === token) await redis.del(MUTEX(teamId));
  }
}

/** 释放，并让还在等资源的任务马上重试（不用干等几秒） */
export async function releaseResources(run: Pick<Run, 'id' | 'resources'>, teamId: string) {
  if (!run.resources?.length) return;
  await redis.hdel(HOLDERS(teamId), run.id);
  const waiting = await db.select({ id: schema.runs.id }).from(schema.runs)
    .innerJoin(schema.bots, eq(schema.bots.id, schema.runs.botId))
    .where(and(eq(schema.bots.teamId, teamId), eq(schema.runs.status, 'queued'), sql`jsonb_array_length(${schema.runs.resources}) > 0`))
    .orderBy(asc(schema.runs.createdAt)).limit(10);
  if (!waiting.length) return;
  const { runQueue } = await import('../queue/index.js');
  for (const w of waiting) await runQueue.add('run', { runId: w.id }, { jobId: `${w.id}-res-${Date.now()}`, removeOnComplete: true, removeOnFail: 100 }).catch(() => {});
}
