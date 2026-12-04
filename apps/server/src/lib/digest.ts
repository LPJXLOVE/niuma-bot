/**
 * 主 Bot 每日简报：汇总团队里所有 Bot 过去一天做了什么、哪里失败了、哪些在等你确认。
 * 简报直接由数据生成（不调用模型，没有配置模型也能用），发到主 Bot 的「每日简报」对话，
 * 同时进收件箱、推送到 Telegram。
 */
import { and, desc, eq, gte, inArray } from 'drizzle-orm';
import { Queue } from 'bullmq';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { publish } from './events.js';
import { newId } from './id.js';
import { notify, publishTeam } from './notify.js';
import { createRedis } from './redis.js';
import { getSetting, setSetting } from './settings.js';

export const DIGEST_KEY = (teamId: string) => `digest:${teamId}`;
export const digestConfig = z.object({
  enabled: z.boolean().default(false),
  /** 每天几点发，HH:mm */
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default('09:00'),
  timezone: z.string().default('Asia/Shanghai'),
  /** 只在工作日发 */
  weekdaysOnly: z.boolean().default(false),
});
export type DigestConfig = z.infer<typeof digestConfig> & { conversationId?: string; lastSentAt?: string };

export const digestQueue = new Queue<{ teamId: string }>('digests', { connection: createRedis() });

export async function getDigestConfig(teamId: string): Promise<DigestConfig> {
  return { ...digestConfig.parse({}), ...((await getSetting<DigestConfig>(DIGEST_KEY(teamId))) ?? {}) };
}

export function digestCron(c: DigestConfig) {
  const [h, m] = c.time.split(':').map(Number);
  return `${m} ${h} * * ${c.weekdaysOnly ? '1-5' : '*'}`;
}

export async function syncDigest(teamId: string) {
  const c = await getDigestConfig(teamId);
  const id = `digest:${teamId}`;
  if (c.enabled) await digestQueue.upsertJobScheduler(id, { pattern: digestCron(c), tz: c.timezone }, { name: 'digest', data: { teamId }, opts: { removeOnComplete: 50, removeOnFail: 50 } });
  else await digestQueue.removeJobScheduler(id);
}

export const removeDigest = (teamId: string) => digestQueue.removeJobScheduler(`digest:${teamId}`);

const clip = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/** 生成简报 Markdown */
export async function buildDigest(teamId: string, since: Date) {
  const bots = await db.select().from(schema.bots).where(eq(schema.bots.teamId, teamId));
  const botIds = bots.map((b) => b.id);
  const name = new Map(bots.map((b) => [b.id, b.name]));
  if (!botIds.length) return { markdown: '团队里还没有 Bot。', stats: { done: 0, failed: 0, pending: 0 } };

  const runs = (await db.select().from(schema.runs).where(and(inArray(schema.runs.botId, botIds), gte(schema.runs.createdAt, since)))).filter((r) => r.trigger !== 'reflect' && r.trigger !== 'cloud');
  // 长期积累：这段时间学到的东西、等你决定的建议
  const learned = await db.select().from(schema.memories).where(and(inArray(schema.memories.botId, botIds), eq(schema.memories.source, 'reflection'), gte(schema.memories.updatedAt, since))).orderBy(desc(schema.memories.updatedAt)).limit(10);
  const suggestions = await db.select().from(schema.suggestions).where(and(eq(schema.suggestions.teamId, teamId), eq(schema.suggestions.status, 'pending'))).orderBy(desc(schema.suggestions.createdAt)).limit(5);
  const pending = await db.select().from(schema.approvals).where(and(inArray(schema.approvals.botId, botIds), eq(schema.approvals.status, 'pending'))).orderBy(schema.approvals.createdAt);
  const dones = await db
    .select()
    .from(schema.notifications)
    .where(and(eq(schema.notifications.teamId, teamId), eq(schema.notifications.kind, 'done'), gte(schema.notifications.createdAt, since)))
    .orderBy(desc(schema.notifications.createdAt))
    .limit(10);
  const pages = await db
    .select({ id: schema.artifacts.id, title: schema.artifacts.title, botId: schema.artifacts.botId, kind: schema.artifacts.kind })
    .from(schema.artifacts)
    .where(and(eq(schema.artifacts.teamId, teamId), gte(schema.artifacts.createdAt, since)))
    .orderBy(desc(schema.artifacts.createdAt))
    .limit(10);

  const per = new Map<string, { ok: number; failed: number; routine: number; tokens: number; cost: number }>();
  for (const r of runs) {
    const s = per.get(r.botId) ?? { ok: 0, failed: 0, routine: 0, tokens: 0, cost: 0 };
    if (r.status === 'succeeded') s.ok++;
    if (r.status === 'failed') s.failed++;
    if (r.trigger === 'routine') s.routine++;
    s.tokens += r.inputTokens + r.outputTokens;
    s.cost += r.costUsd ?? 0;
    per.set(r.botId, s);
  }
  const failed = runs.filter((r) => r.status === 'failed').sort((a, b) => +b.createdAt - +a.createdAt);
  const running = runs.filter((r) => r.status === 'running' || r.status === 'queued');
  const ok = runs.filter((r) => r.status === 'succeeded').length;

  const lines: string[] = [];
  lines.push(`**过去 ${Math.round((Date.now() - +since) / 3600_000)} 小时**：完成 ${ok} 个任务，失败 ${failed.length} 个，${pending.length} 件事在等你确认。`);
  if (pending.length) {
    lines.push('', '### 🛡️ 等你确认');
    for (const a of pending.slice(0, 8)) lines.push(`- **${name.get(a.botId)}** 想 ${a.toolName}${a.reason ? `（${a.reason}）` : ''} → [去处理](/b/${a.botId}?c=${a.conversationId})`);
  }
  if (failed.length) {
    lines.push('', '### ⚠️ 失败的任务');
    for (const r of failed.slice(0, 5)) lines.push(`- **${name.get(r.botId)}**：${clip(r.error ?? '未知错误', 80)} → [查看](/b/${r.botId}?c=${r.conversationId})`);
  }
  if (dones.length) {
    lines.push('', '### ✅ 完成的事');
    for (const n of dones) lines.push(`- **${name.get(n.botId)}** ${n.title}${n.body ? `：${clip(n.body, 80)}` : ''}${n.conversationId ? ` → [查看](/b/${n.botId}?c=${n.conversationId})` : ''}`);
  }
  if (pages.length) {
    lines.push('', '### 📄 新成果');
    for (const p of pages) lines.push(`- ${p.kind === 'page' ? '页面' : '文件'}「${p.title}」${p.botId ? `（${name.get(p.botId)}）` : ''} → [打开](${p.kind === 'page' ? `/pages/${p.id}` : '/results'})`);
  }
  if (suggestions.length) {
    lines.push('', '### 💡 建议');
    for (const x of suggestions) lines.push(`- **${name.get(x.botId)}** ${x.kind === 'patrol' ? '巡视发现' : x.kind === 'routine' ? '建议做成定时任务' : '建议存成技能'}：${x.title}${x.reason ? `（${clip(x.reason, 60)}）` : ''} → 在通知里采纳或忽略`);
  }
  if (learned.length) {
    lines.push('', '### 🧠 新学到的');
    for (const m of learned) lines.push(`- **${name.get(m.botId)}**：${clip(m.content, 80)}`);
  }
  if (running.length) lines.push('', `### ⏳ 进行中\n- ${[...new Set(running.map((r) => name.get(r.botId)))].join('、')}`);
  if (per.size) {
    lines.push('', '### 各 Bot 工作量', '', '| Bot | 完成 | 失败 | 定时任务 | Token |', '|---|---:|---:|---:|---:|');
    for (const [id, s] of [...per].sort((a, b) => b[1].ok + b[1].failed - (a[1].ok + a[1].failed))) lines.push(`| ${name.get(id)} | ${s.ok} | ${s.failed} | ${s.routine} | ${s.tokens.toLocaleString('en-US')} |`);
  } else {
    lines.push('', '这段时间 Bot 们都没有工作。');
  }
  return { markdown: lines.join('\n'), stats: { done: ok, failed: failed.length, pending: pending.length } };
}

/** 发送简报：写进主 Bot 的「每日简报」对话，并通知 */
export async function sendDigest(teamId: string) {
  const cfg = await getDigestConfig(teamId);
  const bots = await db.select().from(schema.bots).where(eq(schema.bots.teamId, teamId)).orderBy(desc(schema.bots.isPrimary), schema.bots.createdAt);
  const primary = bots[0];
  if (!primary) return null;
  const since = cfg.lastSentAt ? new Date(Math.max(+new Date(cfg.lastSentAt), Date.now() - 7 * 86400_000)) : new Date(Date.now() - 86400_000);
  const { markdown, stats } = await buildDigest(teamId, since);

  let convId = cfg.conversationId;
  if (convId) {
    const [c] = await db.select().from(schema.conversations).where(and(eq(schema.conversations.id, convId), eq(schema.conversations.botId, primary.id)));
    if (!c) convId = undefined;
  }
  if (!convId) {
    convId = newId('conv');
    await db.insert(schema.conversations).values({ id: convId, botId: primary.id, title: '📋 每日简报' });
  }
  const { nextSeq } = await import('../queue/index.js');
  const date = new Intl.DateTimeFormat('zh-CN', { timeZone: cfg.timezone, month: 'long', day: 'numeric', weekday: 'short' }).format(new Date());
  const content = `## 📋 每日简报 · ${date}\n\n${markdown}`;
  await db.insert(schema.messages).values({ id: newId('msg'), conversationId: convId, authorBotId: primary.id, role: 'assistant', content: { role: 'assistant', content } as any, seq: await nextSeq(convId) });
  await db.update(schema.conversations).set({ updatedAt: new Date() }).where(eq(schema.conversations.id, convId));
  await setSetting(DIGEST_KEY(teamId), { ...cfg, conversationId: convId, lastSentAt: new Date().toISOString() });
  await publish(convId, { type: 'conversation-updated', conversationId: convId });
  await publishTeam(teamId, { type: 'bots-changed' });
  await notify({ botId: primary.id, conversationId: convId, kind: 'done', title: '每日简报', body: `完成 ${stats.done} 个任务，失败 ${stats.failed} 个，${stats.pending} 件事等你确认` });
  return { conversationId: convId, botId: primary.id, content, stats };
}
