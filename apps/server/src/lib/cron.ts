/** cron 检查（不依赖数据库，单元测试可以直接用） */
import { CronExpressionParser } from 'cron-parser';

export const MIN_INTERVAL_MS = 5 * 60 * 1000;
const bad = (msg: string) => Object.assign(new Error(msg), { statusCode: 400 });

/** 检查 cron：能解析，且任意两次执行间隔不少于 5 分钟 */
export function checkCron(cron: string, timezone: string) {
  let it;
  try {
    it = CronExpressionParser.parse(cron.trim(), { tz: timezone });
  } catch (e: any) {
    throw bad(`cron 表达式无效：${e.message}`);
  }
  // 看接下来一段时间里最短的间隔（比如 "*/2 9 * * *" 只有 9 点那一小时密集）
  let prev = it.next().getTime();
  for (let i = 0; i < 300; i++) {
    const t = it.next().getTime();
    if (t - prev < MIN_INTERVAL_MS) throw bad('执行间隔不能少于 5 分钟');
    prev = t;
  }
}

/** 接下来几次执行时间，用来给用户确认 */
export function nextRuns(cron: string, timezone: string, n = 3): string[] {
  try {
    const it = CronExpressionParser.parse(cron.trim(), { tz: timezone });
    return Array.from({ length: n }, () => it.next().toDate().toLocaleString('zh-CN', { timeZone: timezone, hour12: false }));
  } catch {
    return [];
  }
}


/** 接下来几次执行时刻（ISO），给前端按用户自己的时区显示；表达式无效时返回空数组 */
export function nextRunTimes(cron: string, timezone: string, n = 3): string[] {
  try {
    const it = CronExpressionParser.parse(cron.trim(), { tz: timezone });
    return Array.from({ length: n }, () => it.next().toDate().toISOString());
  } catch {
    return [];
  }
}

/** 时区里的本地时间 "2026-11-15 10:00" → UTC 时刻 */
export function zonedToUtc(local: string, timezone: string): Date {
  const m = local.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) throw bad(`时间格式不对：${local}（要求 YYYY-MM-DD HH:mm）`);
  const [y, mo, d, h, mi, se] = m.slice(1).map((x) => Number(x ?? 0));
  const guess = Date.UTC(y, mo - 1, d, h, mi, se);
  // 用这个时区在 guess 时刻的偏移量换算（夏令时边界再修正一次）
  const offset = (t: number) => {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', { timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
        .formatToParts(new Date(t))
        .filter((x) => x.type !== 'literal')
        .map((x) => [x.type, Number(x.value)]),
    );
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - t;
  };
  let t = guess - offset(guess);
  t = guess - offset(t);
  return new Date(t);
}

/** UTC 时刻 → 时区里的本地时间（给用户看） */
export const localTime = (d: Date, timezone: string) => d.toLocaleString('zh-CN', { timeZone: timezone, hour12: false });

/** 一次性提醒：时间要在未来 1 分钟到 1 年之间 */
export function checkRunAt(at: Date) {
  const now = Date.now();
  if (Number.isNaN(at.getTime())) throw bad('时间无效');
  if (at.getTime() < now + 30_000) throw bad('提醒时间已经过去了（或太近），请换一个以后的时间');
  if (at.getTime() > now + 366 * 86_400_000) throw bad('提醒时间不能超过一年');
}
