/** Slack Web API（只用到几个方法）和 Markdown → Slack mrkdwn 转换 */

export const slackApiBase = () => process.env.SLACK_API_BASE || 'https://slack.com/api';

export class SlackError extends Error {}

export async function slack<T = any>(token: string, method: string, body: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(`${slackApiBase()}/${method}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const j = (await res.json().catch(() => ({}))) as any;
  if (!j.ok) throw new SlackError(`Slack ${method}：${j.error ?? res.status}`);
  return j as T;
}

/** Markdown → Slack 的 mrkdwn：粗体、链接、标题、列表 */
export function toMrkdwn(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, (m) => m) // 代码块原样保留
    .replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/(?<![\w*])__(.+?)__(?![\w*])/g, '*$1*')
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, '<$2|$1>')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<$2|$1>')
    .replace(/^(\s*)[-*]\s+/gm, '$1• ');
}

/** 长回复切成几段（Slack 单条消息上限约 4000 字） */
export function splitText(s: string, max = 3500): string[] {
  const out: string[] = [];
  let rest = s;
  while (rest.length > max) {
    const cut = rest.lastIndexOf('\n', max) > max / 2 ? rest.lastIndexOf('\n', max) : max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  if (rest.trim() || !out.length) out.push(rest);
  return out;
}

/** 消息里 @机器人 的部分去掉，其他 @ 换成名字占位 */
export const stripMentions = (text: string, botUserId: string) =>
  text
    .replace(new RegExp(`<@${botUserId}>`, 'g'), '')
    .replace(/<@([A-Z0-9]+)>/g, '@$1')
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2 ($1)')
    .replace(/<(https?:[^>]+)>/g, '$1')
    .trim();

/** Socket Mode：拿到 WebSocket 地址，收事件、逐条回执；断开时返回（由调用方决定是否重连） */
export async function socketSession(appToken: string, onEnvelope: (env: any) => Promise<unknown>, signal: AbortSignal): Promise<void> {
  const { url } = await slack<{ url: string }>(appToken, 'apps.connections.open');
  await new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(url);
    const close = () => {
      try {
        ws.close();
      } catch {
        // 已关闭
      }
    };
    signal.addEventListener('abort', close, { once: true });
    ws.addEventListener('error', () => reject(new SlackError('Slack 连接出错')));
    ws.addEventListener('close', () => resolve());
    ws.addEventListener('message', async (m) => {
      let env: any;
      try {
        env = JSON.parse(String(m.data));
      } catch {
        return;
      }
      if (env.type === 'disconnect') return close();
      if (!env.envelope_id) return;
      // 3 秒内必须回执：先回，再慢慢处理（按钮的结果用 chat.update 更新原消息）
      ws.send(JSON.stringify({ envelope_id: env.envelope_id }));
      onEnvelope(env).catch((e) => console.error('[slack] event', e?.message ?? e));
    });
  });
}
