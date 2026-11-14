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

