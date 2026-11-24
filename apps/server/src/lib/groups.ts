/**
 * 群聊：多个 Bot 和用户在同一个对话里协作。
 *
 * 谁下一个发言（每次有人发言结束后决定，优先级从高到低）：
 *   1. 用户插话（Bot 发言期间用户发的消息，先排进 inbox）
 *   2. 交接（handoff）
 *   3. @ 点名排队的成员
 *   4. 交回协调者：协调者把话交出去后，交接链结束时回到协调者做汇总
 *   5. 并行分派完成后唤醒派活的人
 * 每条用户消息之后，Bot 之间最多连续接力 MAX_GROUP_TURNS 次。
 */
import { and, asc, desc, eq, inArray, or } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { newId } from './id.js';
import { redis } from './redis.js';

export const MAX_GROUP_TURNS = 8;
export const MIN_GROUP_MEMBERS = 2;
export const MAX_GROUP_MEMBERS = 6;
type Conv = typeof schema.conversations.$inferSelect;
type Row = typeof schema.messages.$inferSelect;
type Bot = typeof schema.bots.$inferSelect;
type StartRun = (o: any) => Promise<{ conversationId: string; runId: string }>;

/**
 * 为团队创建群聊：支持传 Bot ID 或团队内唯一的完整名称；第一位成员作为协调者。
 * 可选传入 selfBot（主 Bot 调用时若只指定 1 位队友，自动将主 Bot 加入并排在第一位作为协调者）。
 */
export async function createGroup(
  teamId: string,
  input: { title: string; botIds: string[]; includeSelf?: boolean; goal?: string },
  opts?: { selfBot?: Pick<Bot, 'id' | 'name'> },
) {
  const title = input.title.trim();
  if (!title) throw Object.assign(new Error('群聊名称不能为空'), { statusCode: 400 });
  if (title.length > 60) throw Object.assign(new Error('群聊名称最多 60 字'), { statusCode: 400 });

  const allBots = await db
    .select({
      id: schema.bots.id,
      name: schema.bots.name,
      engine: schema.bots.engine,
      providerId: schema.bots.providerId,
      modelId: schema.bots.modelId,
    })
    .from(schema.bots)
    .where(eq(schema.bots.teamId, teamId));

  const byId = new Map(allBots.map((b) => [b.id, b]));
  const resolved: typeof allBots = [];
  const seen = new Set<string>();

  for (const raw of input.botIds) {
    const key = raw.trim();
    if (!key) continue;
    let hit = byId.get(key);
    if (!hit) {
      const named = allBots.filter((b) => b.name === key);
      if (named.length > 1) {
        throw Object.assign(new Error(`团队里有多个同名 Bot「${key}」，请改用 Bot ID（先用 list_bots 查看）`), { statusCode: 400 });
      }
      hit = named[0];
    }
    if (!hit) throw Object.assign(new Error(`找不到 Bot「${key}」，请先用 list_bots 查看当前团队成员`), { statusCode: 404 });
    if (!seen.has(hit.id)) {
      seen.add(hit.id);
      resolved.push(hit);
    }
  }

  const self = opts?.selfBot ? byId.get(opts.selfBot.id) : undefined;
  const shouldIncludeSelf =
    self &&
    !seen.has(self.id) &&
    (input.includeSelf === true || (input.includeSelf !== false && resolved.length === 1));
  if (shouldIncludeSelf) {
    seen.add(self.id);
    resolved.unshift(self);
  }

  if (resolved.length < MIN_GROUP_MEMBERS) {
    throw Object.assign(new Error(`群聊至少需要 ${MIN_GROUP_MEMBERS} 个不同的 Bot`), { statusCode: 400 });
  }
  if (resolved.length > MAX_GROUP_MEMBERS) {
    throw Object.assign(new Error(`群聊最多包含 ${MAX_GROUP_MEMBERS} 个 Bot`), { statusCode: 400 });
  }

  const ids = resolved.map((b) => b.id);
  const goal = input.goal?.trim();
  const [conv] = await db
    .insert(schema.conversations)
    .values({
      id: newId('conv'),
      botId: ids[0],
      kind: 'group',
      members: ids,
      title,
      ...(goal ? { board: { goal, tasks: [], notes: '' } } : {}),
    })
    .returning();

  const members = resolved.map((b) => ({
    id: b.id,
    name: b.name,
    ready: b.engine !== 'model' || !!(b.providerId && b.modelId),
  }));
  return { conv, members };
}
/**
 * inbox：群聊空闲时才处理的事项。
 * - user：Bot 发言期间用户发的消息（已经显示，轮到时挪到当前发言之后）
 * - wake：唤醒某个成员，可附带一条说明（例如并行任务的汇总结果，轮到时才写入，保证顺序正确）
 */
export type InboxItem =
  | { kind: 'user'; text: string; messageId?: string }
  | { kind: 'wake'; botId: string; note?: string; routineId?: string; trigger?: 'group' | 'routine' };

const QUEUE = (convId: string) => `group:queue:${convId}`;
const INBOX = (convId: string) => `group:inbox:${convId}`;
const LOCK = (convId: string) => `group:lock:${convId}`;
const ORIGIN = (convId: string) => `group:origin:${convId}`;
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
  await redis.del(QUEUE(conv.id), ORIGIN(conv.id));
  if (speakers.length > 1) {
    await redis.rpush(QUEUE(conv.id), ...speakers.slice(1));
    await redis.expire(QUEUE(conv.id), 3600);
  }
  return speakers[0] as string;
}

export const requestHandoff = (runId: string, to: string, message: string) => redis.set(HANDOFF(runId), JSON.stringify({ to, message }), 'EX', 3600);
/** 协调者把话交出去：链条结束时回到协调者 */
export const markOrigin = (convId: string) => redis.set(ORIGIN(convId), '1', 'EX', 3600);

async function isBusy(convId: string) {
  const r = await db
    .select({ id: schema.runs.id })
    .from(schema.runs)
    .where(and(eq(schema.runs.conversationId, convId), inArray(schema.runs.status, ['queued', 'running', 'waiting_approval'])))
    .limit(1);
  return r.length > 0;
}

/** 投递到 inbox，并尝试立即处理（对话空闲时） */
export async function enqueueInbox(conv: Conv, item: InboxItem, startRun: StartRun) {
  await redis.rpush(INBOX(conv.id), JSON.stringify(item));
  await redis.expire(INBOX(conv.id), 24 * 3600);
  await drain(conv, startRun);
}

/**
 * 对话空闲时：处理 inbox（用户插话优先）。
 * 用 Redis 锁避免“任务刚结束、用户刚好发消息”时重复开始。
 */
export async function drain(conv: Conv, startRun: StartRun): Promise<boolean> {
  const lock = await redis.set(LOCK(conv.id), '1', 'PX', 15_000, 'NX');
  if (!lock) return false;
  try {
    if (await isBusy(conv.id)) return false;
    const raw = await redis.lrange(INBOX(conv.id), 0, -1);
    if (!raw.length) return false;
    const items = raw.map((r) => JSON.parse(r) as InboxItem);
    const users = items.filter((i) => i.kind === 'user') as Extract<InboxItem, { kind: 'user' }>[];
    if (users.length) {
      // 用户插话：作废之前排好的发言顺序和交接
      const rest = items.filter((i) => i.kind !== 'user');
      await redis.del(INBOX(conv.id));
      if (rest.length) await redis.rpush(INBOX(conv.id), ...rest.map((r) => JSON.stringify(r)));
      // 插话在 Bot 发言期间就显示了；现在轮到它，挪到刚才那段发言之后，保证上下文顺序
      const { nextSeq } = await import('../queue/index.js');
      for (const u of users) {
        if (u.messageId) await db.update(schema.messages).set({ seq: await nextSeq(conv.id) }).where(eq(schema.messages.id, u.messageId));
      }
      const speaker = await planSpeakers(conv, users.map((u) => u.text).join('\n'));
      await startRun({ botId: speaker, conversationId: conv.id, text: '', trigger: 'user', noMessage: true });
      return true;
    }
    const wake = items[0] as Extract<InboxItem, { kind: 'wake' }>;
    await redis.lpop(INBOX(conv.id));
    await startRun(
      wake.note
        ? {
            botId: wake.botId,
            conversationId: conv.id,
            text: wake.note,
            trigger: wake.trigger ?? 'group',
            ...(wake.routineId ? { routineId: wake.routineId } : {}),
          }
        : { botId: wake.botId, conversationId: conv.id, text: '', trigger: 'group', noMessage: true },
    );
    return true;
  } catch (e: any) {
    if (e?.statusCode !== 409) throw e;
    return false;
  } finally {
    await redis.del(LOCK(conv.id));
  }
}

async function insertNote(convId: string, text: string) {
  const { nextSeq } = await import('../queue/index.js');
  await db.insert(schema.messages).values({ id: newId('msg'), conversationId: convId, role: 'user', content: { role: 'user', content: text } as any, seq: await nextSeq(convId) });
}

/** 一个 Bot 发言结束后：决定下一个发言者 */
export async function afterGroupRun(conv: Conv, run: typeof schema.runs.$inferSelect, bot: { id: string; name: string }, status: string, startRun: StartRun) {
  const handoffRaw = await redis.getdel(HANDOFF(run.id));
  // 1. 用户插话优先
  if ((await redis.llen(INBOX(conv.id))) && (await redis.lrange(INBOX(conv.id), 0, -1)).some((r) => r.includes('"kind":"user"'))) {
    await drain(conv, startRun);
    return;
  }
  if (status !== 'succeeded') {
    await redis.del(QUEUE(conv.id), ORIGIN(conv.id));
    await drain(conv, startRun);
    return;
  }
  const runs = await db.select().from(schema.runs).where(eq(schema.runs.conversationId, conv.id)).orderBy(asc(schema.runs.createdAt));
  let lastOrigin = -1;
  for (let i = runs.length - 1; i >= 0; i--) {
    if (runs[i].trigger === 'user' || runs[i].trigger === 'routine') {
      lastOrigin = i;
      break;
    }
  }
  const turns = runs.slice(lastOrigin + 1).filter((r) => r.trigger === 'group').length;
  const members = await groupMembers(conv);
  const coordinator = members[0];

  let next: { botId: string; note?: string } | null = null;
  if (handoffRaw) {
    const h = JSON.parse(handoffRaw) as { to: string; message: string };
    next = { botId: h.to, note: `【交接：${bot.name} → ${members.find((m) => m.id === h.to)?.name ?? '?'}】${h.message}` };
  } else {
    const queued = await redis.lpop(QUEUE(conv.id));
    if (queued) next = { botId: queued };
    else if (coordinator && bot.id !== coordinator.id && (await redis.getdel(ORIGIN(conv.id)))) {
      next = { botId: coordinator.id, note: `【交回：${bot.name} → ${coordinator.name}】请结合大家的结果，给用户一个完整的结论。` };
    }
  }
  if (next && turns >= MAX_GROUP_TURNS) {
    await redis.del(QUEUE(conv.id), ORIGIN(conv.id));
    await insertNote(conv.id, `【群聊提示】Bot 之间已经连续接力 ${MAX_GROUP_TURNS} 次，先停下来等你的指示。`);
    return;
  }
  if (next && members.some((m) => m.id === next!.botId)) {
    await startRun(
      next.note
        ? { botId: next.botId, conversationId: conv.id, text: next.note, trigger: 'group' }
        : { botId: next.botId, conversationId: conv.id, text: '', trigger: 'group', noMessage: true },
    );
    return;
  }
  // 5. 并行分派的结果等着唤醒
  await drain(conv, startRun);
}

// ---------------- 看板 ----------------

export function emptyBoard(): schema.GroupBoard {
  return { goal: '', tasks: [], notes: '' };
}

export async function updateBoard(convId: string, fn: (b: schema.GroupBoard) => schema.GroupBoard) {
  return db.transaction(async (tx) => {
    const [c] = await tx.select().from(schema.conversations).where(eq(schema.conversations.id, convId)).for('update');
    const next = fn(structuredClone(c?.board ?? emptyBoard()));
    await tx.update(schema.conversations).set({ board: next }).where(eq(schema.conversations.id, convId));
    return next;
  });
}

/** 群里和子线程里的产出（文件、网页），自动合并 deliveries 重复副本 */
export async function groupOutputs(convId: string, limit = 20) {
  const threads = await db.select({ id: schema.conversations.id }).from(schema.conversations).where(eq(schema.conversations.parentConversationId, convId));
  const ids = [convId, ...threads.map((t) => t.id)];
  const rows = await db
    .select()
    .from(schema.artifacts)
    .where(inArray(schema.artifacts.conversationId, ids))
    .orderBy(desc(schema.artifacts.updatedAt))
    .limit(Math.max(limit * 2, 40));

  const seen = new Map<string, (typeof rows)[number]>();
  const out: typeof rows = [];
  const isDelivery = (p?: string | null) => !!p && p.startsWith('/workspace/deliveries/');
  for (const r of rows) {
    if (r.kind !== 'file') {
      out.push(r);
      continue;
    }
    const key = `${r.botId ?? ''}::${r.title.toLowerCase()}`;
    const prev = seen.get(key);
    if (!prev) {
      seen.set(key, r);
      out.push(r);
      continue;
    }
    if (isDelivery(r.path) !== isDelivery(prev.path)) {
      if (isDelivery(r.path)) {
        const idx = out.indexOf(prev);
        if (idx >= 0) out[idx] = r;
        seen.set(key, r);
      }
      continue;
    }
    out.push(r);
  }
  return out.slice(0, limit);
}

const STATUS = { todo: '待办', doing: '进行中', done: '完成', blocked: '受阻' } as const;

/** 给 Bot 看的看板文字版 */
export async function renderBoard(conv: Conv, names: Map<string, string>) {
  const b = conv.board ?? emptyBoard();
  const outputs = await groupOutputs(conv.id, 15);
  const lines = ['## 群聊看板（共享工作区，用 board_update 维护）'];
  lines.push(`目标：${b.goal || '（还没写）'}`);
  if (b.tasks.length) {
    lines.push('任务：');
    for (const t of b.tasks) lines.push(`- [${t.id}] ${STATUS[t.status]} · ${t.title}${t.owner ? `（${names.get(t.owner) ?? t.owner}）` : ''}${t.result ? ` → ${t.result.slice(0, 200)}` : ''}`);
  }
  if (b.notes) lines.push(`备注：${b.notes.slice(0, 1500)}`);
  if (outputs.length) {
    lines.push('共享产出（可以直接读取 / 引用）：');
    for (const o of outputs) lines.push(`- ${names.get(o.botId ?? '') ?? '成员'}：${o.kind === 'page' ? `网页「${o.title}」(pageId ${o.id})` : o.path}`);
  }
  return lines.join('\n');
}

// ---------------- 并行分派 ----------------

/** 最近的群聊内容，作为子任务的背景 */
/** 群聊里发过言的人：把账号 ID 加进名字表（显示邮箱 @ 前面的部分） */
export async function addUserNames(names: Map<string, string>, convId: string) {
  const rows = await db
    .selectDistinct({ id: schema.users.id, email: schema.users.email })
    .from(schema.messages)
    .innerJoin(schema.users, eq(schema.users.id, schema.messages.authorUserId))
    .where(eq(schema.messages.conversationId, convId));
  for (const u of rows) names.set(u.id, u.email.split('@')[0]);
  return names;
}

/** 用户消息的前缀：知道是谁时带上名字 */
const userTag = (r: { authorUserId?: string | null }, names: Map<string, string>) => {
  const n = r.authorUserId ? names.get(r.authorUserId) : undefined;
  return n ? `[用户·${n}]` : '[用户]';
};

async function recentTranscript(convId: string, names: Map<string, string>, limit = 16) {
  const rows = await db
    .select()
    .from(schema.messages)
    .where(and(eq(schema.messages.conversationId, convId), or(eq(schema.messages.role, 'user'), eq(schema.messages.role, 'assistant'))))
    .orderBy(desc(schema.messages.seq))
    .limit(limit);
  return rows
    .reverse()
    .map((r) => {
      const c: any = (r.content as any).content;
      const t = typeof c === 'string' ? c : (c ?? []).filter((p: any) => p.type === 'text').map((p: any) => p.text).join('');
      return t.trim() ? `${r.role === 'user' ? userTag(r, names) : `[${names.get(r.authorBotId ?? '') ?? '成员'}]`}：${t.slice(0, 600)}` : '';
    })
    .filter(Boolean)
    .join('\n');
}

/** 同时给多个成员派子任务，各自在子线程里执行 */
export async function dispatchFanout(
  conv: Conv,
  asker: Bot,
  askerRun: { id: string; delegationDepth: number },
  tasks: { botId: string; task: string; resources?: string[] }[],
  startRun: StartRun,
) {
  const members = await groupMembers(conv);
  const names = await addUserNames(new Map(members.map((m) => [m.id, m.name])), conv.id);
  const context = await recentTranscript(conv.id, names);
  const fanoutId = newId('fan');
  const board = await updateBoard(conv.id, (b) => {
    for (const t of tasks) b.tasks.push({ id: newId('t').slice(-6), title: t.task.slice(0, 120), owner: t.botId, status: 'doing', updatedAt: new Date().toISOString() });
    return b;
  });
  const boardIds = board.tasks.slice(-tasks.length).map((t) => t.id);
  const records = [];
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    const threadId = newId('conv');
    await db.insert(schema.conversations).values({ id: threadId, botId: t.botId, kind: 'thread', parentConversationId: conv.id, title: `🧵 ${t.task.slice(0, 26)}` });
    records.push({ botId: t.botId, task: t.task, threadId, runId: '', boardTaskId: boardIds[i], status: 'running' as const });
  }
  await db.insert(schema.fanouts).values({ id: fanoutId, conversationId: conv.id, askerBotId: asker.id, tasks: records });
  for (const r of records) {
    const res = await startRun({
      botId: r.botId,
      conversationId: r.threadId,
      text: `【群聊「${conv.title}」里 ${asker.name} 请你处理】\n${r.task}\n\n完成后把结论写完整，会自动发回群里。\n\n## 群聊最近的讨论\n${context || '（无）'}`,
      trigger: 'delegate',
      parent: { runId: askerRun.id, conversationId: conv.id, botId: asker.id, depth: askerRun.delegationDepth },
      fanoutId,
      resources: tasks[records.indexOf(r)]?.resources ?? [],
    });
    r.runId = res.runId;
  }
  await db.update(schema.fanouts).set({ tasks: records }).where(eq(schema.fanouts.id, fanoutId));
  return { fanoutId, threads: records.map((r) => ({ member: names.get(r.botId), threadId: r.threadId })) };
}

/** 子任务结束：记录结果；全部完成时把结果发回群里并唤醒派活的人 */
export async function completeFanoutTask(fanoutId: string, runId: string, ok: boolean, result: string, startRun: StartRun) {
  const done = await db.transaction(async (tx) => {
    const [f] = await tx.select().from(schema.fanouts).where(eq(schema.fanouts.id, fanoutId)).for('update');
    if (!f || f.completedAt) return null;
    const tasks = f.tasks.map((t) => (t.runId === runId ? { ...t, status: ok ? ('done' as const) : ('failed' as const), result: result.slice(0, 6000) } : t));
    const all = tasks.every((t) => t.status !== 'running');
    await tx.update(schema.fanouts).set({ tasks, completedAt: all ? new Date() : null }).where(eq(schema.fanouts.id, f.id));
    return { f: { ...f, tasks }, all };
  });
  if (!done) return;
  const { f, all } = done;
  const t = f.tasks.find((x) => x.runId === runId)!;
  await updateBoard(f.conversationId, (b) => {
    const bt = b.tasks.find((x) => x.id === t.boardTaskId);
    if (bt) Object.assign(bt, { status: ok ? 'done' : 'blocked', result: (ok ? result : `失败：${result}`).replace(/\s+/g, ' ').slice(0, 300), updatedAt: new Date().toISOString() });
    return b;
  });
  if (!all) return;
  const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, f.conversationId));
  if (!conv) return;
  const names = new Map((await groupMembers(conv)).map((m) => [m.id, m.name]));
  const askerName = names.get(f.askerBotId) ?? '成员';
  const body = f.tasks
    .map((x) => `### ${names.get(x.botId) ?? '成员'}${x.status === 'failed' ? '（失败）' : ''}\n任务：${x.task}\n\n${x.result || '（没有文字结果）'}\n\n<!-- thread:${x.botId}:${x.threadId} -->`)
    .join('\n\n');
  // 不直接写入：派活的人可能还在发言，等群聊空闲时再写入并唤醒它
  await enqueueInbox(conv, { kind: 'wake', botId: f.askerBotId, note: `【成员回复：${askerName} 的并行任务】\n\n${body}` }, startRun);
}

// ---------------- 视角转换 ----------------

/** 群聊里从某个 Bot 的视角看历史：自己的消息原样保留，其他人的变成带名字的文字 */
export function groupHistoryFor(rows: Row[], botId: string, names: Map<string, string>): Row[] {
  const out: Row[] = [];
  const pushUserText = (base: Row, text: string) => {
    const prev = out.at(-1);
    if (prev && prev.role === 'user' && typeof (prev.content as any).content === 'string') {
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
      if (typeof c.content === 'string') pushUserText(r, c.content.startsWith('【') ? c.content.replace(/<!--[\s\S]*?-->/g, '') : `${userTag(r, names)}：${c.content}`);
      else out.push({ ...r, content: { role: 'user', content: [{ type: 'text', text: `${userTag(r, names)}：` }, ...c.content] } as any });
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
