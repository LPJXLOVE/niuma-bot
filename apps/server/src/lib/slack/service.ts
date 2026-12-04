/**
 * Slack：在私聊里和 Bot 对话，频道里 @它（回复在消息串里，同一个消息串接着同一个对话）。
 * 和飞书一样先绑定 Niuma Bot 账号才能用；审批卡片带按钮；任务结果发回原处。
 * 用 Socket Mode 连接，不需要公网地址。数据存在设置表和 Redis 里。
 */
import { randomBytes } from 'node:crypto';
import { and, asc, desc, eq, like } from 'drizzle-orm';
import { db, schema } from '../../db/index.js';
import { decideApproval, type Decision } from '../approvals.js';
import { audit } from '../audit.js';
import { decrypt, encrypt } from '../crypto.js';
import { redis } from '../redis.js';
import { deleteSetting, getSetting, setSetting } from '../settings.js';
import { cancelKey, startRun } from '../../queue/index.js';
import { slack, splitText, stripMentions, toMrkdwn } from './api.js';

export interface SlackConfig { botTokenEnc: string; appTokenEnc: string; teamName: string; botUserId: string; defaultBotId: string | null; notify: boolean }
export interface SlackState { connected?: boolean; lastError?: string | null; at?: string }
export const SLACK_KEY = (teamId: string) => `slack:${teamId}`;
export const SLACK_STATE = (teamId: string) => `slack_state:${teamId}`;
const LINKS = (teamId: string) => `slack_links:${teamId}`;
const LINK_CODE = (code: string) => `slack:link:${code}`;
const CHAT = (teamId: string, channel: string) => `slack:chat:${teamId}:${channel}`;
const THREAD = (teamId: string, channel: string, ts: string) => `slack:thread:${teamId}:${channel}:${ts}`;
const ORIGIN = (conversationId: string) => `slack:conv:${conversationId}`;
const APPROVAL_MSGS = (approvalId: string) => `slack:approval:${approvalId}`;

type Link = { userId: string; dm: string | null; notify: boolean };
export type SlackLoaded = SlackConfig & { botToken: string; appToken: string };

export async function getSlackConfig(teamId: string): Promise<SlackLoaded | null> {
  const c = await getSetting<SlackConfig>(SLACK_KEY(teamId));
  return c ? { ...c, botToken: decrypt(c.botTokenEnc), appToken: decrypt(c.appTokenEnc) } : null;
}

/** 保存前用令牌验证：Bot 令牌查身份；应用令牌开一次连接 */
export async function saveSlackConfig(teamId: string, b: { botToken?: string; appToken?: string; defaultBotId?: string | null; notify?: boolean }) {
  const old = await getSlackConfig(teamId);
  const botToken = b.botToken || old?.botToken;
  const appToken = b.appToken || old?.appToken;
  if (!botToken?.startsWith('xoxb-')) throw Object.assign(new Error('Bot 令牌应以 xoxb- 开头'), { statusCode: 400 });
  if (!appToken?.startsWith('xapp-')) throw Object.assign(new Error('应用令牌应以 xapp- 开头（需要 connections:write 权限）'), { statusCode: 400 });
  const me = await slack<{ user_id: string; team: string }>(botToken, 'auth.test');
  await slack(appToken, 'apps.connections.open');
  const cfg: SlackConfig = { botTokenEnc: encrypt(botToken), appTokenEnc: encrypt(appToken), teamName: me.team, botUserId: me.user_id, defaultBotId: b.defaultBotId ?? old?.defaultBotId ?? null, notify: b.notify ?? old?.notify ?? true };
  await setSetting(SLACK_KEY(teamId), cfg);
  return cfg;
}

export async function removeSlack(teamId: string) {
  await deleteSetting(SLACK_KEY(teamId));
  await deleteSetting(LINKS(teamId));
  await deleteSetting(SLACK_STATE(teamId));
}

export const listSlackTeams = async () =>
  (await db.select({ key: schema.settings.key }).from(schema.settings).where(like(schema.settings.key, 'slack:%'))).map((r) => r.key.slice('slack:'.length));

export async function createSlackLinkCode(teamId: string, userId: string) {
  const code = randomBytes(4).toString('hex').toUpperCase();
  await redis.set(LINK_CODE(code), JSON.stringify({ teamId, userId }), 'EX', 600);
  return code;
}

export const slackLinks = async (teamId: string) => (await getSetting<Record<string, Link>>(LINKS(teamId))) ?? {};
async function setLink(teamId: string, slackUser: string, l: Link | null) {
  const all = await slackLinks(teamId);
  if (l) all[slackUser] = l;
  else delete all[slackUser];
  await setSetting(LINKS(teamId), all);
}
export const unlinkSlack = (teamId: string, slackUser: string) => setLink(teamId, slackUser, null);

/** 绑定的账号还在团队里才算 */
async function linkOf(teamId: string, slackUser: string) {
  const l = (await slackLinks(teamId))[slackUser];
  if (!l) return null;
  const [m] = await db.select().from(schema.memberships).where(and(eq(schema.memberships.teamId, teamId), eq(schema.memberships.userId, l.userId)));
  if (!m) {
    await setLink(teamId, slackUser, null);
    return null;
  }
  const [u] = await db.select({ email: schema.users.email }).from(schema.users).where(eq(schema.users.id, l.userId));
  return { ...l, email: u?.email ?? '' };
}

// ---------------- 发消息 ----------------

async function post(cfg: SlackLoaded, channel: string, text: string, opts: { threadTs?: string | null; blocks?: unknown[] } = {}) {
  let last: { ts: string } | undefined;
  const parts = splitText(toMrkdwn(text));
  for (const [i, p] of parts.entries()) {
    last = await slack(cfg.botToken, 'chat.postMessage', { channel, text: p, mrkdwn: true, ...(opts.threadTs ? { thread_ts: opts.threadTs } : {}), ...(opts.blocks && i === parts.length - 1 ? { blocks: [{ type: 'section', text: { type: 'mrkdwn', text: p } }, ...opts.blocks] } : {}) });
  }
  return last!;
}

const HELP = ['直接给我发消息（频道里请 @我），我会交给当前的 Bot 处理，完成后把结果发回来。', '', '*bots* 切换 Bot　*new* 开始新对话　*stop* 停止当前任务　*help* 帮助'].join('\n');

const teamBots = (teamId: string) => db.select().from(schema.bots).where(eq(schema.bots.teamId, teamId)).orderBy(desc(schema.bots.isPrimary), asc(schema.bots.createdAt));
async function pickBot(teamId: string, preferred?: string | null) {
  const bots = await teamBots(teamId);
  return bots.find((b) => b.id === preferred) ?? bots[0] ?? null;
}

type ChatState = { activeBotId?: string | null; activeConversationId?: string | null };
const chatState = async (teamId: string, channel: string): Promise<ChatState> => JSON.parse((await redis.get(CHAT(teamId, channel))) ?? '{}');
const setChatState = (teamId: string, channel: string, s: ChatState) => redis.set(CHAT(teamId, channel), JSON.stringify(s));

const firstTime = async (key: string) => (await redis.set(`slackdedup:${key}`, '1', 'EX', 86_400, 'NX')) === 'OK';

// ---------------- 收消息 ----------------

/** message.im / app_mention */
export async function handleSlackMessage(teamId: string, cfg: SlackLoaded, ev: any) {
  if (!ev?.user || !ev.channel || ev.bot_id || ev.subtype) return;
  if (!(await firstTime(`${ev.channel}:${ev.ts}`))) return;
  const isDm = ev.channel_type === 'im' || String(ev.channel).startsWith('D');
  // 频道里只处理 @机器人（私聊里的 message 事件和 app_mention 可能重复到达，靠去重）
  if (!isDm && ev.type !== 'app_mention') return;
  const threadTs: string | null = isDm ? null : ev.thread_ts || ev.ts;
  const text = stripMentions(String(ev.text ?? ''), cfg.botUserId);
  const say = (t: string) => post(cfg, ev.channel, t, { threadTs });

  const bind = text.match(/^(?:绑定|bind|link)\s+([A-Za-z0-9]{6,12})$/i);
  if (bind) {
    if (!isDm) return say('请在和我的*私聊*里发送绑定码，不要发在频道里。');
    const raw = await redis.getdel(LINK_CODE(bind[1].toUpperCase()));
    const info = raw ? (JSON.parse(raw) as { teamId: string; userId: string }) : null;
    if (!info || info.teamId !== teamId) return say('绑定码无效或已过期。请在 Niuma Bot 网页的「团队设置 → Slack」里重新获取。');
    await setLink(teamId, ev.user, { userId: info.userId, dm: ev.channel, notify: true });
    const [team] = await db.select().from(schema.teams).where(eq(schema.teams.id, teamId));
    const bot = await pickBot(teamId, (await chatState(teamId, ev.channel)).activeBotId ?? cfg.defaultBotId);
    await audit({ teamId, actor: { type: 'user', id: info.userId, name: 'Slack' }, action: 'slack.link', summary: '绑定 Slack 账号' });
    return say(`✅ 已绑定 Niuma Bot 团队「${team?.name}」。现在和你对话的是「${bot?.name ?? '（还没有 Bot）'}」。\n\n${HELP}`);
  }

  const link = await linkOf(teamId, ev.user);
  if (!link) return say('你还没有绑定 Niuma Bot 账号：在 Niuma Bot 网页「团队设置 → Slack」里获取绑定码，然后在和我的私聊里发「link 绑定码」。');
  if (isDm && link.dm !== ev.channel) await setLink(teamId, ev.user, { ...link, dm: ev.channel });

  const state = await chatState(teamId, ev.channel);
  const cmd = text.toLowerCase();
  if (['help', '帮助'].includes(cmd)) return say(HELP);
  if (['bots', '切换'].includes(cmd)) {
    const bots = await teamBots(teamId);
    const current = state.activeBotId ?? (await pickBot(teamId, cfg.defaultBotId))?.id;
    return post(cfg, ev.channel, '选择要对话的 Bot：', {
      threadTs,
      blocks: [{ type: 'actions', elements: bots.slice(0, 20).map((b) => ({ type: 'button', text: { type: 'plain_text', text: (b.id === current ? '✓ ' : '') + b.name }, action_id: `sw:${b.id}`, value: b.id })) }],
    });
  }
  if (['new', '新对话'].includes(cmd)) {
    await setChatState(teamId, ev.channel, { ...state, activeConversationId: null });
    return say('🆕 已开始新对话。');
  }
  if (['stop', '停止'].includes(cmd)) {
    const cid = threadTs ? await redis.get(THREAD(teamId, ev.channel, threadTs)) : state.activeConversationId;
    const runs = cid ? await db.select().from(schema.runs).where(eq(schema.runs.conversationId, cid)) : [];
    const active = runs.filter((r) => ['queued', 'running', 'waiting_approval'].includes(r.status));
    for (const r of active) await redis.set(cancelKey(r.id), '1', 'EX', 3600);
    return say(active.length ? '⏹ 正在停止…' : '当前没有进行中的任务。');
  }
  if (!text) return say('请直接写要做的事。');

  const bot = await pickBot(teamId, state.activeBotId ?? cfg.defaultBotId);
  if (!bot) return say('团队里还没有 Bot，请先在网页上创建一个。');
  // 频道：每个消息串一个对话；私聊：接着当前对话
  let conversationId = threadTs ? await redis.get(THREAD(teamId, ev.channel, threadTs)) : (state.activeConversationId ?? null);
  if (conversationId) {
    const [c] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, conversationId));
    if (!c || c.botId !== bot.id) conversationId = null;
  }
  try {
    const r = await startRun({ botId: bot.id, conversationId, text, trigger: 'user', authorUserId: link.userId, title: `💬 ${text.slice(0, 26)}` });
    if (threadTs) await redis.set(THREAD(teamId, ev.channel, threadTs), r.conversationId, 'EX', 30 * 86400);
    else await setChatState(teamId, ev.channel, { activeBotId: bot.id, activeConversationId: r.conversationId });
    await redis.set(ORIGIN(r.conversationId), JSON.stringify({ teamId, channel: ev.channel, threadTs }), 'EX', 30 * 86400);
    await slack(cfg.botToken, 'reactions.add', { channel: ev.channel, timestamp: ev.ts, name: 'eyes' }).catch(() => {});
  } catch (e: any) {
    if (e?.statusCode === 409) return say('⏳ 上一个任务还在进行中。可以等它完成，或者发 *stop* 停止、*new* 开始新对话。');
    return say(`⚠️ ${e?.message ?? e}`);
  }
}

/** 按钮：切换 Bot、审批 */
export async function handleSlackAction(teamId: string, cfg: SlackLoaded, p: any) {
  const a = p?.actions?.[0];
  const user = p?.user?.id;
  const channel = p?.channel?.id ?? p?.container?.channel_id;
  const ts = p?.message?.ts ?? p?.container?.message_ts;
  if (!a || !user) return;
  const link = await linkOf(teamId, user);
  const reply = (t: string) => (channel ? post(cfg, channel, t, { threadTs: p?.message?.thread_ts ?? null }).catch(() => {}) : undefined);
  if (!link) return reply('请先绑定 Niuma Bot 账号。');
  const [kind, arg] = String(a.action_id).split(':');
  if (kind === 'sw' && channel) {
    const [b] = await db.select().from(schema.bots).where(and(eq(schema.bots.id, String(a.value)), eq(schema.bots.teamId, teamId)));
    if (!b) return reply('Bot 不存在');
    await setChatState(teamId, channel, { activeBotId: b.id, activeConversationId: null });
    if (ts) await slack(cfg.botToken, 'chat.update', { channel, ts, text: `已切换到 *${b.name}*（新对话）`, blocks: [] }).catch(() => {});
    return;
  }
  if (kind === 'pf' && arg === 'go') {
    const { acceptFindingFromIm } = await import('../patrol.js');
    return reply(await acceptFindingFromIm(teamId, String(a.value), { type: 'user', id: link.userId, name: `${link.email}（Slack）` }));
  }
  if (kind === 'ap' && ['approve', 'deny', 'always'].includes(arg)) {
    const [row] = await db
      .select({ a: schema.approvals })
      .from(schema.approvals)
      .innerJoin(schema.bots, eq(schema.bots.id, schema.approvals.botId))
      .where(and(eq(schema.approvals.id, String(a.value)), eq(schema.bots.teamId, teamId)));
    if (!row) return reply('审批不存在');
    if (row.a.status !== 'pending') return reply('这个审批已经处理过了');
    try {
      await decideApproval(row.a, arg as Decision, { type: 'user', id: link.userId, name: `${link.email}（Slack）` }, teamId);
    } catch (e: any) {
      if (e?.statusCode === 403) return reply(e.message);
      throw e;
    }
  }
}

// ---------------- 通知和结果 ----------------

const goLabel = (i: number, title: string) => `去做 ${i + 1}：${title.length > 16 ? `${title.slice(0, 16)}…` : title}`;
const ICON = { done: '✅', failed: '⚠️', approval: '🛡️', takeover: '🖐️', suggestion: '💡', stalled: '🔁' } as const;

/** 通知发给已绑定、开了通知的成员私聊；审批带按钮；从频道发起的任务，审批也发回那个消息串 */
export async function slackNotify(teamId: string, n: { kind: keyof typeof ICON; title: string; body: string; botName: string; conversationId: string | null; approvalId?: string; /** 不给「始终允许」按钮（改动单、任务范围：每次单独审） */ noAlways?: boolean; /** 巡视发现：每条一个「去做」按钮 */ findings?: { id: string; title: string }[] }) {
  const cfg = await getSlackConfig(teamId).catch(() => null);
  if (!cfg) return;
  const origin = n.conversationId ? (JSON.parse((await redis.get(ORIGIN(n.conversationId))) ?? 'null') as { channel: string; threadTs: string | null } | null) : null;
  const isApproval = n.kind === 'approval' || n.kind === 'takeover' || n.kind === 'stalled';
  const targets: { channel: string; threadTs: string | null }[] = [];
  for (const l of Object.values(await slackLinks(teamId))) {
    if (!l.dm || !l.notify) continue;
    const own = origin?.channel === l.dm;
    if (!cfg.notify && !own) continue;
    if (!isApproval && own) continue; // 结果会单独发回去
    targets.push({ channel: l.dm, threadTs: null });
  }
  if (isApproval && origin && !targets.some((t) => t.channel === origin.channel)) targets.push(origin);
  if (!targets.length) return;
  const text = `${ICON[n.kind]} *${n.botName}：${n.title}*\n${(n.body || '').slice(0, 1500)}${n.kind === 'takeover' ? '\n请在 Niuma Bot 网页上打开云电脑画面完成操作。' : ''}`;
  const blocks =
    n.kind === 'approval' && n.approvalId
      ? [{ type: 'actions', elements: ([['approve', '允许', 'primary'], ['always', '始终允许', undefined], ['deny', '拒绝', 'danger']] as const).filter(([d]) => !(n.noAlways && d === 'always')).map(([d, label, style]) => ({ type: 'button', text: { type: 'plain_text', text: label }, action_id: `ap:${d}`, value: n.approvalId, ...(style ? { style } : {}) })) }]
      : n.findings?.length
      ? [{ type: 'actions', elements: n.findings.map((f, i) => ({ type: 'button', text: { type: 'plain_text', text: goLabel(i, f.title) }, action_id: `pf:go:${i}`, value: f.id })) }]
      : undefined;
  for (const t of targets) {
    try {
      const m = await post(cfg, t.channel, text, { threadTs: t.threadTs, blocks });
      if (n.approvalId) {
        await redis.rpush(APPROVAL_MSGS(n.approvalId), JSON.stringify({ channel: t.channel, ts: m.ts, text }));
        await redis.expire(APPROVAL_MSGS(n.approvalId), 3600);
      }
    } catch (e: any) {
      console.error('[slack] notify failed', e?.message ?? e);
    }
  }
}

/** 审批处理完：把按钮换成结果 */
export async function slackApprovalResolved(teamId: string, approvalId: string, status: string) {
  const items = await redis.lrange(APPROVAL_MSGS(approvalId), 0, -1);
  if (!items.length) return;
  const cfg = await getSlackConfig(teamId).catch(() => null);
  if (!cfg) return;
  const label = status === 'approved' ? '✅ 已允许' : status === 'denied' ? '❌ 已拒绝' : '⌛ 已超时';
  for (const raw of items) {
    const { channel, ts, text } = JSON.parse(raw);
    await slack(cfg.botToken, 'chat.update', { channel, ts, text: `${toMrkdwn(text)}\n*${label}*`, blocks: [] }).catch(() => {});
  }
  await redis.del(APPROVAL_MSGS(approvalId));
}

/** 从 Slack 发起的对话：任务结束后把结果发回去 */
export async function slackRunEnded(conversationId: string, bot: typeof schema.bots.$inferSelect, status: string, reply: string, error?: string) {
  const origin = JSON.parse((await redis.get(ORIGIN(conversationId))) ?? 'null') as { teamId: string; channel: string; threadTs: string | null } | null;
  if (!origin) return;
  const cfg = await getSlackConfig(origin.teamId).catch(() => null);
  if (!cfg) return;
  const text = status === 'cancelled' ? '⏹ 已停止。' : status !== 'succeeded' ? `⚠️ 任务失败：${error ?? '未知错误'}` : `${reply || '（完成，没有文字结果）'}\n\n_— ${bot.name}_`;
  await post(cfg, origin.channel, text, { threadTs: origin.threadTs }).catch((e) => console.error('[slack] send result failed', e?.message ?? e));
}
