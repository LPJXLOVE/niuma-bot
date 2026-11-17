/** 心跳的纯规则（不连数据库和队列，方便单元测试） */
import { z } from 'zod';
import { localTime } from './cron.js';

export interface HeartbeatConfig {
  enabled: boolean;
  /** 间隔（分钟） */
  everyMinutes: number;
  /** 只在这个时间段内心跳（本地时间，HH:MM）；开始晚于结束表示跨午夜 */
  activeStart: string;
  activeEnd: string;
  timezone: string;
  /** 巡检清单：每次心跳让 Bot 检查什么；留空就用默认的 */
  checklist: string;
}
export type BeatResult = 'ok' | 'alert' | 'failed' | 'skipped';
export interface HeartbeatState {
  conversationId?: string;
  lastAt?: string;
  lastResult?: BeatResult;
  failStreak?: number;
  /** 最近 20 次 */
  history: { at: string; result: BeatResult; note?: string; conversationId?: string }[];
}

export const MIN_EVERY = 15;
export const MAX_EVERY = 1440;
export const OK_TOKEN = 'HEARTBEAT_OK';
export const DEFAULT_CHECKLIST = '回顾你的长期记忆和还在进行的事：有没有逾期的、需要跟进的、等着用户决定的；看看有没有未处理的通知或失败的任务。';
export const DEFAULTS: HeartbeatConfig = { enabled: false, everyMinutes: 30, activeStart: '09:00', activeEnd: '22:00', timezone: 'Asia/Shanghai', checklist: '' };

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, '时间写成 HH:MM，例如 09:00');
export const heartbeatPatch = z.object({
  enabled: z.boolean(),
  everyMinutes: z.number().int().min(MIN_EVERY, `间隔不少于 ${MIN_EVERY} 分钟`).max(MAX_EVERY),
  activeStart: hhmm,
  activeEnd: hhmm,
  timezone: z.string().min(1).refine((tz) => { try { new Intl.DateTimeFormat('zh-CN', { timeZone: tz }); return true; } catch { return false; } }, '时区不正确'),
  checklist: z.string().max(4000),
}).partial();


const toMin = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
export function withinActiveHours(c: Pick<HeartbeatConfig, 'activeStart' | 'activeEnd' | 'timezone'>, now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: c.timezone, hour: '2-digit', minute: '2-digit', hour12: false }).format(now);
  const cur = toMin(parts.replace('24:', '00:'));
  const a = toMin(c.activeStart), b = toMin(c.activeEnd);
  if (a === b) return true;
  return a < b ? cur >= a && cur < b : cur >= a || cur < b;
}

export function heartbeatPrompt(c: HeartbeatConfig, now = new Date()) {
  return [
    `【心跳】现在是 ${localTime(now, c.timezone)}（${c.timezone}）。这是你的定期巡检，不是用户发来的新消息。`,
    '按下面的巡检清单检查（用工具去看实际情况，不要凭印象）：',
    c.checklist.trim() || DEFAULT_CHECKLIST,
    '',
    '规则：',
    '- 能自己处理的先处理掉；只有发现需要用户知道、或需要用户决定的事才发言，写清楚：发现了什么、你做了什么、需要用户做什么。',
    `- 一切正常、没有要汇报的事：只回复「${OK_TOKEN}」，不要加别的话。`,
    '- 上次已经汇报过、没有新变化的事不要重复汇报（之前的巡检记录在这个对话的历史里）。',
    '- 不要为了有话可说而找事做。',
  ].join('\n');
}

/** 回复是不是「一切正常」：以 HEARTBEAT_OK 开头或结尾，且多余的话不超过 200 字 */
export function isAllClear(reply: string) {
  const t = reply.trim().replace(/^[*_`>\s]+|[*_`\s]+$/g, '');
  const m = t.match(new RegExp(`^${OK_TOKEN}\\b|\\b${OK_TOKEN}$`, 'i'));
  if (!m) return false;
  return t.replace(new RegExp(OK_TOKEN, 'ig'), '').trim().length <= 200;
}

