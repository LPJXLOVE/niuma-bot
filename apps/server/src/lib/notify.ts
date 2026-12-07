import { eq } from 'drizzle-orm';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import { newId } from './id.js';
import { redis } from './redis.js';

/** 每个团队一个实时频道 */
export const teamChannel = (teamId: string) => `events:team:${teamId}`;

export type GlobalEvent =
  | {
      type: 'notification';
      notification: typeof schema.notifications.$inferSelect & {
        botName: string;
        botAvatar: string;
        conversationKind?: string | null;
        rootGroupId?: string | null;
      };
    }
  | { type: 'bots-changed'; botId?: string; conversationId?: string }
  | { type: 'groups-changed' }
  /** 有通知被标为已读：各个页面刷新红点 */
  | { type: 'notifications-read' };

export const publishTeam = (teamId: string, e: GlobalEvent) => redis.publish(teamChannel(teamId), JSON.stringify(e));

/** 生成一条通知：写入收件箱、实时推给页面、转发到外部渠道 */
export async function notify(n: { botId: string; conversationId?: string | null; runId?: string | null; kind: 'done' | 'failed' | 'approval' | 'takeover' | 'suggestion' | 'stalled'; title: string; body?: string; approvalId?: string; noAlways?: boolean; findings?: { id: string; title: string }[] }) {
  const [bot] = await db.select({ name: schema.bots.name, avatar: schema.bots.avatar, teamId: schema.bots.teamId, agentConfig: schema.bots.agentConfig }).from(schema.bots).where(eq(schema.bots.id, n.botId));
  if (!bot) return;
  // 静音的 Bot：完成、建议类不通知；要你处理的（审批、接管、失败）照常
  if (bot.agentConfig?.notifyOnUpdates === false && (n.kind === 'done' || n.kind === 'suggestion')) return;
  const [conv] = n.conversationId
    ? await db
        .select({ id: schema.conversations.id, kind: schema.conversations.kind, parentConversationId: schema.conversations.parentConversationId })
        .from(schema.conversations)
        .where(eq(schema.conversations.id, n.conversationId))
    : [undefined];
  const conversationKind = conv?.kind ?? null;
  const rootGroupId = conv?.kind === 'group' ? (conv.parentConversationId ?? conv.id) : null;
  const [row] = await db
    .insert(schema.notifications)
    .values({ id: newId('ntf'), teamId: bot.teamId, botId: n.botId, conversationId: n.conversationId ?? null, runId: n.runId ?? null, kind: n.kind, title: n.title, body: (n.body ?? '').slice(0, 500) })
    .returning();
  await publishTeam(bot.teamId, {
    type: 'notification',
    notification: { ...row, botName: bot.name, botAvatar: bot.avatar, conversationKind, rootGroupId },
  });
  const { telegramNotify } = await import('./telegram/service.js');
  await telegramNotify(bot.teamId, { kind: n.kind, title: n.title, body: n.body ?? '', botName: bot.name, conversationId: n.conversationId ?? null, approvalId: n.approvalId, noAlways: n.noAlways, findings: n.findings }).catch((e) =>
    console.error('[telegram]', e),
  );
  const { imessageNotify } = await import('./imessage.js');
  await imessageNotify({ kind: n.kind, title: n.title, body: n.body ?? '', botName: bot.name, conversationId: n.conversationId ?? null });
  const { slackNotify } = await import('./slack/service.js');
  await slackNotify(bot.teamId, { kind: n.kind, title: n.title, body: n.body ?? '', botName: bot.name, conversationId: n.conversationId ?? null, approvalId: n.approvalId, noAlways: n.noAlways, findings: n.findings }).catch((e) => console.error('[slack] notify', e?.message ?? e));
  const { feishuNotify } = await import('./feishu/service.js');
  await feishuNotify(bot.teamId, { kind: n.kind, title: n.title, body: n.body ?? '', botName: bot.name, conversationId: n.conversationId ?? null, approvalId: n.approvalId, noAlways: n.noAlways, findings: n.findings }).catch((e) =>
    console.error('[feishu]', e),
  );
  const { wecomNotify } = await import('./wecom/service.js');
  await wecomNotify(bot.teamId, { kind: n.kind, title: n.title, body: n.body ?? '', botName: bot.name, conversationId: n.conversationId ?? null, approvalId: n.approvalId, noAlways: n.noAlways, findings: n.findings }).catch((e) =>
    console.error('[wecom]', e),
  );

  const { pushToTeam } = await import('./push.js');
  const path =
    conversationKind === 'group' && n.conversationId
      ? rootGroupId && rootGroupId !== n.conversationId
        ? `/g/${rootGroupId}?t=${n.conversationId}`
        : `/g/${n.conversationId}`
      : `/b/${n.botId}${n.conversationId ? `?c=${n.conversationId}` : ''}`;
  await pushToTeam(bot.teamId, { title: `${bot.name}：${n.title}`, body: (n.body ?? '').slice(0, 180), url: path, tag: n.approvalId ?? n.runId ?? row.id }, { botId: n.botId, conversationId: n.conversationId }).catch((e) => console.error('[push]', e));

  const link = `${config.webUrl}${path}`;
  const icon = { done: '✅', failed: '⚠️', approval: '🛡️', takeover: '🖐️', suggestion: '💡', stalled: '🔁' }[n.kind];
  const text = `${icon} ${bot.name}：${n.title}${n.body ? `\n\n${n.body.slice(0, 500)}` : ''}\n\n${link}`;
  await Promise.allSettled([
    config.telegramBotToken && config.telegramChatId
      ? fetch(`https://api.telegram.org/bot${config.telegramBotToken}/sendMessage`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chat_id: config.telegramChatId, text, disable_web_page_preview: true }),
          signal: AbortSignal.timeout(10_000),
        })
      : null,
    config.notifyWebhookUrl
      ? fetch(config.notifyWebhookUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          // 同时带 text 字段，方便直接对接飞书/钉钉/Slack 等“文本消息”机器人
          body: JSON.stringify({ ...row, botName: bot.name, link, text, msg_type: 'text', content: { text } }),
          signal: AbortSignal.timeout(10_000),
        })
      : null,
  ]);
}

/** 从助手消息里取最后一段文字作为通知摘要 */
export function summarizeReply(contents: unknown[]): string {
  for (let i = contents.length - 1; i >= 0; i--) {
    const c: any = (contents[i] as any)?.content;
    const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n') : '';
    if (text.trim()) return text.replace(/<remember>[\s\S]*?<\/remember>/g, '').replace(/[#*`>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 200);
  }
  return '';
}

/** 子任务的完整回复（用于回传给委派方） */
export function fullReply(contents: unknown[]): string {
  return contents
    .map((m: any) => {
      const c = m?.content;
      return typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n') : '';
    })
    .filter((t) => t.trim())
    .join('\n\n')
    .replace(/<remember>[\s\S]*?<\/remember>/g, '')
    .trim()
    .slice(0, 6000);
}
