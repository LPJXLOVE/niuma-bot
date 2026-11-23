/**
 * 触发一个定时任务 / 把邮件交给 Bot 时出的错：哪些等一等还有希望，哪些等也没用。
 * 纯规则，不依赖数据库（单元测试可以直接用）。
 *
 * 429 要分开看：
 * - 每个定时任务每小时的次数限制：一小时内就恢复（抛错时带 retryable: true）
 * - 团队每月 token 额度用完：要等下个月或管理员调额度，等一小时没有用
 */

/** 值得等一等再试：每小时次数已满；或者不是业务上的拒绝（没有状态码，或是 5xx：数据库、Redis、网络这类临时故障） */
export function isRetryableTrigger(e: any): boolean {
  if (e?.retryable === true) return true;
  const code = e?.statusCode;
  return code === undefined || code === null || Number(code) >= 500;
}

/** 给每小时次数限制的错误打上「可以重试」的标记 */
export const retryable = <T extends Error>(e: T): T => Object.assign(e, { retryable: true });
