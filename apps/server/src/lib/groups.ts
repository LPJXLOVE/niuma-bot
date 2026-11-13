/**
 * 群聊：多个 Bot 和用户在同一个对话里。
 * - 用户 @名字 指定谁回答（可以多个，依次发言）；不 @ 时由协调者（第一个成员）回答
 * - Bot 用 handoff 把话头交给另一个成员
 * - 每条用户消息之后，Bot 之间最多连续接力 MAX_TURNS 次
 */
import { and, asc, eq, inArray } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { newId } from './id.js';
import { redis } from './redis.js';

export const MAX_GROUP_TURNS = 8;
type Conv = typeof schema.conversations.$inferSelect;
type Row = typeof schema.messages.$inferSelect;

const QUEUE = (convId: string) => `group:queue:${convId}`;
const HANDOFF = (runId: string) => `group:handoff:${runId}`;

export async function groupMembers(conv: Conv) {
  const ids = conv.members ?? [];
  if (!ids.length) return [];
  const rows = await db.select().from(schema.bots).where(inArray(schema.bots.id, ids));
  return ids.map((id) => rows.find((r) => r.id === id)).filter((b): b is NonNullable<typeof b> => !!b);
}

/** 解析 @名字，按出现顺序返回成员 ID（去重） */
export function parseMentions(text: string, members: { id: string; name: string }[]) {
  const found: { id: string; at: number }[] = [];
  // 名字长的优先匹配，避免“小助理”被“小助”截断
  for (const m of [...members].sort((a, b) => b.name.length - a.name.length)) {
    const at = text.indexOf(`@${m.name}`);
    if (at >= 0 && !found.some((f) => f.id === m.id)) found.push({ id: m.id, at });
  }
  return found.sort((a, b) => a.at - b.at).map((f) => f.id);
}

/** 用户发来新消息：决定谁回答，返回第一个发言者，其余排队 */
export async function planSpeakers(conv: Conv, text: string) {
  const members = await groupMembers(conv);
  const mentioned = parseMentions(text, members);
  const speakers = mentioned.length ? mentioned : [members[0]?.id].filter(Boolean);
  await redis.del(QUEUE(conv.id));
  if (speakers.length > 1) {
    await redis.rpush(QUEUE(conv.id), ...speakers.slice(1));
    await redis.expire(QUEUE(conv.id), 3600);
  }
  return speakers[0] as string;
}

export const requestHandoff = (runId: string, to: string, message: string) => redis.set(HANDOFF(runId), JSON.stringify({ to, message }), 'EX', 3600);

/**
 * 一个 Bot 发言结束后：处理交接或排队的下一个发言者。
 * startRun 通过参数传入，避免循环依赖。
 */
export async function afterGroupRun(
  conv: Conv,
  run: typeof schema.runs.$inferSelect,
  bot: { id: string; name: string },
  status: string,
  startRun: (o: any) => Promise<unknown>,
) {
  const handoffRaw = await redis.getdel(HANDOFF(run.id));
  if (status !== 'succeeded') {
    await redis.del(QUEUE(conv.id));
    return;
  }
  // 本轮（最近一条用户消息之后）Bot 之间已经接力了几次
  const runs = await db.select().from(schema.runs).where(eq(schema.runs.conversationId, conv.id)).orderBy(asc(schema.runs.createdAt));
  const lastUser = runs.map((r) => r.trigger).lastIndexOf('user');
  const turns = runs.slice(lastUser + 1).filter((r) => r.trigger === 'group').length;
  const members = await groupMembers(conv);

  let next: { botId: string; note?: string } | null = null;
  if (handoffRaw) {
    const h = JSON.parse(handoffRaw) as { to: string; message: string };
    next = { botId: h.to, note: `【交接：${bot.name} → ${members.find((m) => m.id === h.to)?.name ?? '?'}】${h.message}` };
  } else {
    const queued = await redis.lpop(QUEUE(conv.id));
    if (queued) next = { botId: queued };
  }
  if (!next) return;
  if (turns >= MAX_GROUP_TURNS) {
    await redis.del(QUEUE(conv.id));
    const { nextSeq } = await import('../queue/index.js');
    await db.insert(schema.messages).values({
      id: newId('msg'),
      conversationId: conv.id,
      role: 'user',
      content: { role: 'user', content: `【群聊提示】Bot 之间已经连续接力 ${MAX_GROUP_TURNS} 次，先停下来等你的指示。` } as any,
      seq: await nextSeq(conv.id),
    });
    return;
  }
  if (!members.some((m) => m.id === next!.botId)) return;
  await startRun(
    next.note
      ? { botId: next.botId, conversationId: conv.id, text: next.note, trigger: 'group' }
      : { botId: next.botId, conversationId: conv.id, text: '', trigger: 'group', noMessage: true },
  );
}

/** 群聊里从某个 Bot 的视角看历史：自己的消息原样保留，其他人的变成带名字的文字 */
export function groupHistoryFor(rows: Row[], botId: string, names: Map<string, string>): Row[] {
  const out: Row[] = [];
  const pushUserText = (base: Row, text: string) => {
    const prev = out.at(-1);
    if (prev && prev.role === 'user' && typeof (prev.content as any).content === 'string' && prev.authorBotId !== botId) {
      (prev.content as any).content += `\n\n${text}`;
      return;
    }
    out.push({ ...base, role: 'user', authorBotId: null, content: { role: 'user', content: text } as any });
  };
  for (const r of rows) {
    const c: any = r.content;
    if (r.authorBotId === botId) {
      out.push(r);
      continue;
    }
    if (r.role === 'user') {
      // 用户消息（可能带附件）原样保留；纯文字的和前面合并
      if (typeof c.content === 'string') pushUserText(r, c.content.startsWith('【') ? c.content : `[用户]：${c.content}`);
      else out.push({ ...r, content: { role: 'user', content: [{ type: 'text', text: '[用户]：' }, ...c.content] } as any });
      continue;
    }
    if (r.role === 'tool') continue;
    const name = names.get(r.authorBotId ?? '') ?? '其他成员';
    const parts = typeof c.content === 'string' ? [{ type: 'text', text: c.content }] : (c.content ?? []);
    const text = parts.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n').trim();
    const tools = parts.filter((p: any) => p.type === 'tool-call').map((p: any) => p.toolName);
    const line = [text && `[${name}]：${text}`, tools.length ? `[${name}] 使用了工具：${tools.join('、')}` : ''].filter(Boolean).join('\n');
    if (line) pushUserText(r, line);
  }
  // 历史必须以用户消息结尾（轮到我发言）
  if (out.at(-1)?.role !== 'user') out.push({ ...rows.at(-1)!, id: 'turn', role: 'user', authorBotId: null, content: { role: 'user', content: '（轮到你发言）' } as any });
  return out;
}

/** 本机 Agent：取它上次发言之后群里的新内容，作为这次的任务 */
export function groupPromptForAgent(rows: Row[], botId: string, names: Map<string, string>) {
  const lastMine = rows.map((r) => r.authorBotId).lastIndexOf(botId);
  const recent = groupHistoryFor(rows.slice(lastMine + 1), botId, names);
  return recent
    .map((r) => {
      const c: any = r.content;
      return typeof c.content === 'string' ? c.content : (c.content ?? []).filter((p: any) => p.type === 'text').map((p: any) => p.text).join('');
    })
    .join('\n\n');
}

export async function isGroup(conversationId: string) {
  const [c] = await db.select({ kind: schema.conversations.kind }).from(schema.conversations).where(and(eq(schema.conversations.id, conversationId)));
  return c?.kind === 'group';
}
