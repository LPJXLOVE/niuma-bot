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
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { and, asc, desc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { listConnectors } from './connectors.js';
import { newId } from './id.js';
import { redis } from './redis.js';
import { quietKey } from './run-control.js';
import { deleteSetting, getSetting, setSetting } from './settings.js';
import { peekSandboxDir } from '../sandbox/index.js';

/** 每条用户消息之后，Bot 之间最多连续接力次数（默认 20，可通过 MAX_GROUP_TURNS 调整） */
export const MAX_GROUP_TURNS = Math.max(1, Math.floor(Number(process.env.MAX_GROUP_TURNS) || 20));
export const MIN_GROUP_MEMBERS = 2;
export const MAX_GROUP_MEMBERS = 6;
type Conv = typeof schema.conversations.$inferSelect;
type Row = typeof schema.messages.$inferSelect;
type Bot = typeof schema.bots.$inferSelect;
type StartRun = (o: any) => Promise<{ conversationId: string; runId: string }>;

export function sanitizeGroupProject(input?: Partial<schema.GroupProject> | null): schema.GroupProject | undefined {
  if (!input) return undefined;
  const workdir = input.workdir?.trim();
  const capabilities = input.capabilities?.trim();
  const sop = input.sop?.trim();
  const mode = input.mode === 'relay' ? ('relay' as const) : undefined;
  const cleaned: schema.GroupProject = {
    ...(workdir ? { workdir } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(sop ? { sop } : {}),
    ...(mode ? { mode } : {}),
  };
  return Object.keys(cleaned).length ? cleaned : undefined;
}

/**
 * 为团队创建群聊：支持传 Bot ID 或团队内唯一的完整名称；第一位成员作为协调者。
 * 可选传入 selfBot（主 Bot 调用时若只指定 1 位队友，自动将主 Bot 加入并排在第一位作为协调者）。
 */
export async function createGroup(
  teamId: string,
  input: { title: string; botIds: string[]; includeSelf?: boolean; goal?: string; project?: Partial<schema.GroupProject> },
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
  const project = sanitizeGroupProject(input.project);
  const [conv] = await db
    .insert(schema.conversations)
    .values({
      id: newId('conv'),
      botId: ids[0],
      kind: 'group',
      members: ids,
      title,
      ...(goal || project ? { board: { goal: goal ?? '', tasks: [], notes: '', ...(project ? { project } : {}) } } : {}),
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
export interface GroupChain {
  /** 排在这条链后面的成员 ID 列表（如 @BotC @BotD 或 relay 模式剩下的成员） */
  queue: string[];
  /** 协调者把话交出去了：这条链结束时自动交回协调者汇总 */
  returnToCoordinator?: boolean;
  /** 本条接力链已经连续交接的次数（按链隔离，避免并行链互相干扰或被其他用户消息误清零） */
  turns?: number;
}

export type InboxItem =
  | { id?: string; enqueuedAt?: number; kind: 'user'; text: string; messageId?: string; targetBotId?: string; queue?: string[] }
  | { id?: string; enqueuedAt?: number; kind: 'wake'; botId: string; note?: string; routineId?: string; trigger?: 'group' | 'routine'; chain?: GroupChain };

const CHAIN_KEY = (runId: string) => `group:chain:${runId}`;
const FAILED_CHAIN_KEY = (runId: string) => `group:failed-chain:${runId}`;
const INBOX_KEY = (convId: string) => `group:inbox:${convId}`;
const HANDOFF_KEY = (runId: string) => `group:handoff:${runId}`;
const LOCK = (convId: string) => `group:lock:${convId}`;
const INBOX_MAX_AGE_MS = 2 * 3600_000;

interface StoredHandoff { to: string; message: string; returnToCoordinator?: boolean }

async function readInbox(convId: string): Promise<InboxItem[]> {
  const list = await getSetting<InboxItem[]>(INBOX_KEY(convId));
  if (!Array.isArray(list) || !list.length) return [];
  const cutoff = Date.now() - INBOX_MAX_AGE_MS;
  const fresh = list.filter((it) => !it.enqueuedAt || it.enqueuedAt >= cutoff);
  if (fresh.length !== list.length) await writeInbox(convId, fresh);
  return fresh;
}

async function writeInbox(convId: string, items: InboxItem[]): Promise<void> {
  if (!items.length) await deleteSetting(INBOX_KEY(convId));
  else await setSetting(INBOX_KEY(convId), items);
}

/** 清理某次运行关联的持久化交接与链条状态；若为失败/中断且原链有后续交接，则保留快照供「重试」继承 */
export async function clearRunGroupState(runId: string, opts?: { preserveChainForRetry?: boolean }): Promise<void> {
  if (opts?.preserveChainForRetry) {
    const chain = await getSetting<GroupChain>(CHAIN_KEY(runId));
    if (chain && (chain.queue.length || chain.returnToCoordinator)) {
      await setSetting(FAILED_CHAIN_KEY(runId), chain);
    }
  }
  await Promise.all([deleteSetting(HANDOFF_KEY(runId)), deleteSetting(CHAIN_KEY(runId))]);
}

/** 群聊按失败 runId 重试：保留原目标 Bot，并继承该次运行原本挂载的 GroupChain（后续队列 / 交回协调者） */
export async function retryGroupRun(
  conv: Conv,
  failedRun: typeof schema.runs.$inferSelect,
  opts: { prompt?: string; authorUserId?: string | null },
  startRun: StartRun,
): Promise<{ conversationId: string; runId: string }> {
  if (conv.kind !== 'group') throw Object.assign(new Error('仅群聊支持按运行重试'), { statusCode: 400 });
  if (failedRun.status !== 'failed' && failedRun.status !== 'cancelled') {
    throw Object.assign(new Error('只能重试已失败或已停止的任务'), { statusCode: 400 });
  }
  const members = await groupMembers(conv);
  const member = members.find((m) => m.id === failedRun.botId);
  if (!member) throw Object.assign(new Error('该 Bot 已不在群聊中'), { statusCode: 404 });

  const savedChain = await getSetting<GroupChain>(FAILED_CHAIN_KEY(failedRun.id));
  let text = opts.prompt?.trim() ?? '';
  if (!text) {
    const [triggerMsg] = await db
      .select({ content: schema.messages.content })
      .from(schema.messages)
      .where(and(eq(schema.messages.conversationId, conv.id), eq(schema.messages.role, 'user'), eq(schema.messages.runId, failedRun.id)))
      .orderBy(asc(schema.messages.seq))
      .limit(1);
    const raw = (triggerMsg?.content as any)?.content;
    const rawText = typeof raw === 'string'
      ? raw
      : Array.isArray(raw)
        ? raw.filter((p: any) => p?.type === 'text').map((p: any) => p.text).join('\n')
        : '';
    const cleaned = rawText.trim();
    text = cleaned && !cleaned.startsWith('【')
      ? cleaned
      : '请重新尝试并完成上一轮因中断未完成的任务。';
  }
  const hasMention = text.includes(`@${member.name}`);
  const finalText = hasMention ? text : `@${member.name} ${text}`;

  const started = await startRun({
    botId: member.id,
    conversationId: conv.id,
    text: finalText,
    trigger: 'user',
    authorUserId: opts.authorUserId ?? null,
  });
  if (savedChain) {
    await attachChain(started.runId, savedChain);
    await deleteSetting(FAILED_CHAIN_KEY(failedRun.id));
  }
  await dropStaleUserInboxForBot(conv, member.id).catch(() => {});
  return started;
}

export async function groupMembers(conv: Conv) {
  const ids = conv.members ?? [];
  if (!ids.length) return [];
  const rows = await db.select().from(schema.bots).where(inArray(schema.bots.id, ids));
  return ids.map((id) => rows.find((r) => r.id === id)).filter((b): b is NonNullable<typeof b> => !!b);
}

/** 解析 @名字，按出现顺序返回成员 ID（去重，长名称优先且不重复命中已被长名称占用的区间） */
export function parseMentions(text: string, members: { id: string; name: string }[]) {
  const found: { id: string; at: number }[] = [];
  const used: [number, number][] = [];
  for (const m of [...members].sort((a, b) => b.name.length - a.name.length)) {
    const token = `@${m.name}`;
    let from = 0;
    while (from < text.length) {
      const at = text.indexOf(token, from);
      if (at < 0) break;
      const end = at + token.length;
      if (!used.some(([s, e]) => at < e && end > s)) {
        found.push({ id: m.id, at });
        used.push([at, end]);
        break;
      }
      from = at + 1;
    }
  }
  return found.sort((a, b) => a.at - b.at).map((f) => f.id);
}

/** 解析这条群聊消息应该由哪些 Bot 按顺序回答（不修改队列状态） */
export async function resolveSpeakers(conv: Conv, text: string): Promise<string[]> {
  const [members, root] = await Promise.all([groupMembers(conv), rootGroupOf(conv)]);
  const mentioned = parseMentions(text, members);
  const isRelay = root.board?.project?.mode === 'relay';
  return mentioned.length
    ? mentioned
    : isRelay
      ? members.map((m) => m.id)
      : [members[0]?.id].filter(Boolean);
}

/** 把接力链状态持久化绑定到具体的 runId（存在 Postgres，避免 Redis 重启丢链） */
export async function attachChain(runId: string, chain: GroupChain | undefined) {
  if (!chain || (!chain.queue.length && !chain.returnToCoordinator && !chain.turns)) return;
  await setSetting(CHAIN_KEY(runId), chain);
}

export const requestHandoff = (runId: string, to: string, message: string, returnToCoordinator = false) =>
  setSetting(HANDOFF_KEY(runId), { to, message, returnToCoordinator } satisfies StoredHandoff);

async function busyBotIdsOf(convId: string): Promise<Set<string>> {
  const rows = await db
    .select({ botId: schema.runs.botId })
    .from(schema.runs)
    .where(and(eq(schema.runs.conversationId, convId), inArray(schema.runs.status, ['queued', 'running', 'waiting_approval'])));
  return new Set(rows.map((r) => r.botId));
}

/** 投递到持久化 inbox，并尝试立即处理（目标 Bot 空闲时） */
export async function enqueueInbox(conv: Conv, item: InboxItem, startRun: StartRun) {
  const entry: InboxItem = { ...item, id: item.id ?? newId('inb'), enqueuedAt: item.enqueuedAt ?? Date.now() };
  const list = await readInbox(conv.id);
  list.push(entry);
  await writeInbox(conv.id, list);
  await drain(conv, startRun);
}

/** 用户对某个空闲 Bot 直接发了新消息并立即执行时，作废 inbox 里积压的发给该 Bot 的旧用户插话，防止过期消息后续复活重复执行 */
export async function dropStaleUserInboxForBot(conv: Conv, botId: string): Promise<void> {
  const list = await readInbox(conv.id);
  if (!list.length) return;
  const kept: InboxItem[] = [];
  let changed = false;
  for (const item of list) {
    if (item.kind === 'user') {
      const target = item.targetBotId ?? (await resolveSpeakers(conv, item.text))[0];
      if (target === botId) {
        changed = true;
        continue;
      }
    }
    kept.push(item);
  }
  if (changed) await writeInbox(conv.id, kept);
}

/**
 * 对话空闲时：处理持久化 inbox（用户插话优先）。
 * - 抢锁失败时短暂重试，避免「任务刚结束」与「用户刚发消息」同时调用 drain 导致唤醒丢失。
 * - 先成功启动下一轮运行，再精确移除本次消费的 inbox 条目，避免 409 冲突或异常把用户 @ 消息吞掉。
 */
export async function drain(conv: Conv, startRun: StartRun): Promise<boolean> {
  return (await drainDetailed(conv, startRun)).started;
}

async function drainDetailed(conv: Conv, startRun: StartRun): Promise<{ started: boolean; userWokenBots: Set<string> }> {
  const userWokenBots = new Set<string>();
  let locked = false;
  for (let attempt = 0; attempt < 10; attempt++) {
    if (await redis.set(LOCK(conv.id), '1', 'PX', 15_000, 'NX')) {
      locked = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  if (!locked) return { started: false, userWokenBots };
  try {
    const [freshConv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, conv.id));
    const currentConv = freshConv ?? conv;
    let startedAny = false;
    for (let step = 0; step < 10; step++) {
      const items = await readInbox(conv.id);
      if (!items.length) break;
      const busyBots = await busyBotIdsOf(conv.id);

      // 1. 用户插话优先：按目标 Bot 独立匹配，避免一个正在忙的 Bot 队头阻塞其他空闲 Bot 的 @ 消息
      const userEntries = items.filter((e): e is Extract<InboxItem, { kind: 'user' }> => e.kind === 'user');
      let targetBotId: string | null = null;
      const resolvedUsers: { item: Extract<InboxItem, { kind: 'user' }>; botId: string; queue: string[] }[] = [];
      for (const u of userEntries) {
        let botId = u.targetBotId;
        let queue = u.queue;
        if (!botId) {
          const speakers = await resolveSpeakers(currentConv, u.text);
          botId = speakers[0];
          queue = speakers.slice(1);
        }
        if (!botId) continue;
        resolvedUsers.push({ item: u, botId, queue: queue ?? [] });
        if (!targetBotId && !busyBots.has(botId)) targetBotId = botId;
      }

      if (targetBotId) {
        const batch = resolvedUsers.filter((u) => u.botId === targetBotId);
        const { moveMessagesToEnd } = await import('../queue/index.js');
        await moveMessagesToEnd(conv.id, batch.map((u) => u.item.messageId).filter((id): id is string => !!id));
        const started = await startRun({ botId: targetBotId, conversationId: conv.id, text: '', trigger: 'user', noMessage: true });
        const trailingQueue = batch.flatMap((u) => u.queue);
        if (trailingQueue.length) await attachChain(started.runId, { queue: trailingQueue });
        const consumedIds = new Set(batch.map((u) => u.item.id));
        const latest = await readInbox(conv.id);
        await writeInbox(conv.id, latest.filter((it) => !it.id || !consumedIds.has(it.id)));
        userWokenBots.add(targetBotId);
        startedAny = true;
        continue;
      }

      // 2. 唤醒事件：只唤醒当前空闲的目标 Bot
      const wake = items.find(
        (e): e is Extract<InboxItem, { kind: 'wake' }> =>
          e.kind === 'wake' && !busyBots.has(e.botId),
      );
      if (!wake) break;
      const started = await startRun(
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
      if (wake.chain) await attachChain(started.runId, wake.chain);
      const latest = await readInbox(conv.id);
      await writeInbox(conv.id, latest.filter((it) => it.id !== wake.id));
      startedAny = true;
    }
    return { started: startedAny, userWokenBots };
  } catch (e: any) {
    if (e?.statusCode !== 409) throw e;
    return { started: false, userWokenBots };
  } finally {
    await redis.del(LOCK(conv.id));
  }
}

async function insertNote(convId: string, text: string) {
  const { appendMessages } = await import('../queue/index.js');
  await appendMessages(convId, [{ id: newId('msg'), conversationId: convId, role: 'user', content: { role: 'user', content: text } as any }]);
}

/** 一个 Bot 发言结束后：决定这条接力链的下一个发言者，并唤醒 inbox 中等待该 Bot 的消息 */
export async function afterGroupRun(conv: Conv, run: typeof schema.runs.$inferSelect, bot: { id: string; name: string }, status: string, startRun: StartRun): Promise<boolean> {
  const [handoff, chainSaved] = await Promise.all([
    getSetting<StoredHandoff>(HANDOFF_KEY(run.id)),
    getSetting<GroupChain>(CHAIN_KEY(run.id)),
  ]);
  await clearRunGroupState(run.id, { preserveChainForRetry: status !== 'succeeded' });
  const chain: GroupChain = chainSaved ?? { queue: [] };

  // 1. 若有用户给刚空闲的 Bot（或其他空闲 Bot）发了插话，优先响应
  const drained = await drainDetailed(conv, startRun);
  if (status !== 'succeeded') return drained.started;
  // 若用户刚才明确给当前 Bot 发了新指令，说明要改方向，不再继续它上一轮残留的旧 handoff / 队列
  if (drained.userWokenBots.has(bot.id)) return true;

  const turns = chain.turns ?? 0;
  const members = await groupMembers(conv);
  const coordinator = members[0];

  let next: { botId: string; note?: string } | null = null;
  let nextChain: GroupChain = { queue: [] };
  if (handoff) {
    next = { botId: handoff.to, note: `【交接：${bot.name} → ${members.find((m) => m.id === handoff.to)?.name ?? '?'}】${handoff.message}` };
    nextChain = {
      queue: chain.queue,
      ...(chain.returnToCoordinator || handoff.returnToCoordinator ? { returnToCoordinator: true } : {}),
      turns: turns + 1,
    };
  } else if (chain.queue.length > 0) {
    const [queued, ...restQueue] = chain.queue;
    const root = await rootGroupOf(conv);
    const isRelay = root.board?.project?.mode === 'relay';
    if (isRelay) {
      const idx = members.findIndex((m) => m.id === queued);
      const nextMember = members[idx];
      next = {
        botId: queued,
        note: `【顺序接力 · 第 ${idx >= 0 ? idx + 1 : '?'}/${members.length} 棒：${bot.name} → ${nextMember?.name ?? '?'}】请承接上一步结果与产出，按群级 SOP 完成你负责的环节。`,
      };
    } else {
      next = { botId: queued };
    }
    nextChain = {
      queue: restQueue,
      ...(chain.returnToCoordinator ? { returnToCoordinator: true } : {}),
      turns: turns + 1,
    };
  } else if (coordinator && bot.id !== coordinator.id && chain.returnToCoordinator) {
    next = { botId: coordinator.id, note: `【交回：${bot.name} → ${coordinator.name}】请结合大家的结果，给用户一个完整的结论。` };
    nextChain = { queue: [], turns: turns + 1 };
  }

  if (next && turns >= MAX_GROUP_TURNS) {
    await insertNote(conv.id, `【群聊提示】Bot 之间已经连续接力 ${MAX_GROUP_TURNS} 次，先停下来等你的指示。`);
    return drained.started;
  }
  if (next && members.some((m) => m.id === next!.botId)) {
    try {
      const started = await startRun(
        next.note
          ? { botId: next.botId, conversationId: conv.id, text: next.note, trigger: 'group' }
          : { botId: next.botId, conversationId: conv.id, text: '', trigger: 'group', noMessage: true },
      );
      await attachChain(started.runId, nextChain);
      return true;
    } catch (e: any) {
      // 目标 Bot 刚好正在并行工作：放进 inbox 并保留后续链条，等它空闲时立刻接力
      if (e?.statusCode === 409) {
        await enqueueInbox(
          conv,
          { kind: 'wake', botId: next.botId, ...(next.note ? { note: next.note } : {}), ...(nextChain.queue.length || nextChain.returnToCoordinator || nextChain.turns ? { chain: nextChain } : {}) },
          startRun,
        );
        return true;
      }
      throw e;
    }
  }
  return drained.started;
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

/** 群里和并行子线程里的产出（文件、网页），自动合并 deliveries 重复副本；严格隔离其他子期次 */
export async function groupOutputs(convId: string, limit = 20) {
  const threads = await db
    .select({ id: schema.conversations.id })
    .from(schema.conversations)
    .where(and(eq(schema.conversations.parentConversationId, convId), eq(schema.conversations.kind, 'thread')));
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

/** 解析群聊的根空间（期次/话题的 parentConversationId 指向根群聊；根群聊返回自身） */
export async function rootGroupOf(conv: Conv): Promise<Conv> {
  if (conv.kind === 'group' && conv.parentConversationId) {
    const [parent] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, conv.parentConversationId));
    if (parent && parent.kind === 'group') return parent;
  }
  return conv;
}

/** 按字段增量合并根群聊的产线项目设定（未传入的字段保持不变，传入空串则清空该字段） */
export async function mergeGroupProject(conv: Conv, patch: Partial<schema.GroupProject>): Promise<schema.GroupProject | undefined> {
  const root = await rootGroupOf(conv);
  const updated = await updateBoard(root.id, (old) => {
    const cur = old.project ?? {};
    const merged: schema.GroupProject = {
      workdir: patch.workdir !== undefined ? patch.workdir : cur.workdir,
      capabilities: patch.capabilities !== undefined ? patch.capabilities : cur.capabilities,
      sop: patch.sop !== undefined ? patch.sop : cur.sop,
      mode: patch.mode !== undefined ? patch.mode : cur.mode,
    };
    return {
      ...old,
      project: sanitizeGroupProject(merged),
    };
  });
  return updated.project;
}

export interface GroupLiveFacts {
  members: {
    id: string;
    name: string;
    isCoordinator: boolean;
    engine: string;
    canGenerateImage: boolean;
    skills: string[];
    connectors: string[];
    mcpServers: string[];
  }[];
  secrets: { name: string; kind: string; domain: string | null; description: string }[];
  workdir: {
    path: string;
    status: 'ok' | 'missing' | 'offline';
    dirs: string[];
    files: string[];
    guideFiles: string[];
    total: number;
  } | null;
}

const NOISE_ENTRIES = new Set(['.git', 'node_modules', '.DS_Store', '__pycache__', '.browser-profile', '.bots', '.next', '.turbo']);
const GUIDE_FILE_RE = /^(?:sop|readme|guide|agents|claude|workflow|rules|spec|规范|说明|手册)(?:[-_.].*)?\.(?:md|markdown|txt)$/i;
const ENGINE_NAMES: Record<string, string> = {
  model: '云端模型',
  antigravity: 'Antigravity',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  'deepseek-harness': 'DeepSeek Harness',
  'minimax-code': 'MiniMax Code',
  'codebuddy-code': 'CodeBuddy Code',
  acp: 'ACP Agent',
};

async function peekHostWorkdir(dirPath: string, members: Bot[]): Promise<{ status: 'ok'; items: { name: string; type: 'dir' | 'file'; size: number }[] } | { status: 'missing' } | { status: 'offline' }> {
  const abs = path.resolve(dirPath);
  // 安全边界：宿主机路径必须位于本群某位本机 Agent 已授权的 cwd 目录之内
  const allowed = members.some((m) => {
    if (m.engine === 'model') return false;
    const cwd = m.agentConfig?.cwd?.trim();
    if (!cwd) return false;
    const root = path.resolve(cwd);
    return abs === root || abs.startsWith(root + path.sep);
  });
  if (!allowed) return { status: 'offline' };
  try {
    const entries = await readdir(abs, { withFileTypes: true });
    const items = await Promise.all(
      entries.slice(0, 200).map(async (e) => {
        const st = await stat(path.join(abs, e.name)).catch(() => null);
        return { name: e.name, type: (e.isDirectory() ? 'dir' : 'file') as 'dir' | 'file', size: st?.size ?? 0 };
      }),
    );
    return { status: 'ok', items };
  } catch (e: any) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return { status: 'missing' };
    return { status: 'offline' };
  }
}

/** 实时收集群聊成员真实能力、团队保险箱凭据索引与共享工作目录结构（只读、非阻塞、绝不暴露密文） */
export async function collectGroupLiveFacts(conv: Conv, members?: Bot[]): Promise<GroupLiveFacts> {
  const root = await rootGroupOf(conv);
  const mems = members ?? (await groupMembers(root));
  const teamId = mems[0]?.teamId;
  if (!teamId) return { members: [], secrets: [], workdir: null };

  const memIds = mems.map((m) => m.id);
  const workdirPath = root.board?.project?.workdir?.trim() || '';

  const [skillRows, secretRows, connectors, providerRows, dirPeek] = await Promise.all([
    memIds.length
      ? db.select({ botId: schema.skills.botId, name: schema.skills.name }).from(schema.skills).where(inArray(schema.skills.botId, memIds))
      : Promise.resolve([]),
    db
      .select({ name: schema.secrets.name, kind: schema.secrets.kind, domain: schema.secrets.domain, description: schema.secrets.description })
      .from(schema.secrets)
      .where(eq(schema.secrets.teamId, teamId))
      .orderBy(asc(schema.secrets.name))
      .limit(30),
    listConnectors(teamId).catch(() => []),
    db.select({ id: schema.providers.id, kind: schema.providers.kind }).from(schema.providers).where(eq(schema.providers.teamId, teamId)),
    workdirPath
      ? workdirPath === '/workspace' || workdirPath.startsWith('/workspace/')
        ? peekSandboxDir(teamId, workdirPath)
        : peekHostWorkdir(workdirPath, mems)
      : Promise.resolve(null),
  ]);

  const skillsByBot = new Map<string, string[]>();
  for (const s of skillRows) {
    const arr = skillsByBot.get(s.botId) ?? [];
    if (arr.length < 15) arr.push(s.name);
    skillsByBot.set(s.botId, arr);
  }
  const connected = connectors.filter((c) => c.status === 'connected');
  const validImageProviders = new Set(providerRows.filter((p) => p.kind !== 'anthropic').map((p) => p.id));

  const memberFacts = mems.map((m, idx) => {
    const pick = m.agentConfig?.connectors;
    const memberConnectors = (pick ? connected.filter((c) => pick.includes(c.id)) : connected).map((c) => c.name);
    const mcpServers = (m.mcpServers ?? []).filter((s) => !s.disabled).map((s) => s.name);
    const imgSel = m.agentConfig?.imageModel;
    const canGenerateImage = !!(imgSel?.providerId && imgSel.modelId && validImageProviders.has(imgSel.providerId));
    return {
      id: m.id,
      name: m.name,
      isCoordinator: idx === 0,
      engine: m.engine,
      canGenerateImage,
      skills: skillsByBot.get(m.id) ?? [],
      connectors: memberConnectors,
      mcpServers,
    };
  });

  let workdir: GroupLiveFacts['workdir'] = null;
  if (workdirPath && dirPeek) {
    if (dirPeek.status === 'ok') {
      const visible = dirPeek.items.filter((x) => !NOISE_ENTRIES.has(x.name));
      const dirs = visible.filter((x) => x.type === 'dir').map((x) => x.name).sort((a, b) => a.localeCompare(b));
      const files = visible.filter((x) => x.type === 'file').map((x) => x.name).sort((a, b) => a.localeCompare(b));
      const guideFiles = files.filter((f) => GUIDE_FILE_RE.test(f));
      workdir = {
        path: workdirPath,
        status: 'ok',
        dirs: dirs.slice(0, 20),
        files: files.slice(0, 20),
        guideFiles: guideFiles.slice(0, 8),
        total: visible.length,
      };
    } else {
      workdir = { path: workdirPath, status: dirPeek.status, dirs: [], files: [], guideFiles: [], total: 0 };
    }
  }

  return {
    members: memberFacts,
    secrets: secretRows.map((s) => ({ name: s.name, kind: s.kind, domain: s.domain ?? null, description: s.description ?? '' })),
    workdir,
  };
}

/** 渲染实时环境与能力块，供群聊成员与并行子线程读取 */
export function renderGroupLiveFacts(facts: GroupLiveFacts): string {
  const sections: string[] = [];

  if (facts.members.length) {
    const mLines = facts.members.map((m) => {
      const eng = ENGINE_NAMES[m.engine] ?? m.engine;
      const head = `${m.name}（${m.isCoordinator ? '协调者 · ' : ''}${eng}）`;
      const caps: string[] = [];
      if (m.canGenerateImage) caps.push('支持图片生成');
      if (m.skills.length) caps.push(`技能 [${m.skills.join(', ')}]`);
      if (m.connectors.length) caps.push(`连接器 [${m.connectors.join(', ')}]`);
      if (m.mcpServers.length) caps.push(`MCP [${m.mcpServers.join(', ')}]`);
      return `- ${head}${caps.length ? `：${caps.join('；')}` : ''}`;
    });
    sections.push(`### 群成员真实能力\n${mLines.join('\n')}`);
  }

  if (facts.secrets.length) {
    const sLines = facts.secrets.slice(0, 20).map((s) => {
      const meta = [s.kind, s.domain].filter(Boolean).join(', ');
      const desc = s.description?.trim() ? `：${s.description.trim().slice(0, 80)}` : '';
      return `- \`${s.name}\`${meta ? `（${meta}）` : ''}${desc}`;
    });
    sections.push(`### 团队保险箱可用凭据（仅名称与用途，不含明文；需要时通过系统安全机制使用）\n${sLines.join('\n')}`);
  }

  if (facts.workdir && facts.workdir.status !== 'offline') {
    const w = facts.workdir;
    if (w.status === 'missing') {
      sections.push(`### 共享工作目录实时快照（\`${w.path}\`）\n- 目录尚未创建（需要写入文件时可直接创建）。`);
    } else {
      const lines: string[] = [];
      if (w.dirs.length) lines.push(`- 文件夹：${w.dirs.map((d) => `\`${d}/\``).join('、')}`);
      if (w.files.length) lines.push(`- 文件：${w.files.map((f) => `\`${f}\``).join('、')}`);
      if (!w.dirs.length && !w.files.length) lines.push('- 当前为空目录');
      if (w.total > w.dirs.length + w.files.length) lines.push(`- 共 ${w.total} 项（仅展示前 ${w.dirs.length + w.files.length} 项）`);
      if (w.guideFiles.length) lines.push(`- 提示：目录内存在规范/说明文件（${w.guideFiles.map((f) => `\`${f}\``).join('、')}），动手前请优先读取。`);
      sections.push(`### 共享工作目录实时快照（\`${w.path}\`）\n${lines.join('\n')}`);
    }
  }

  if (!sections.length) return '';
  return `## 实时环境与能力（系统自动感知，以本节为实时事实源）\n${sections.join('\n\n')}`;
}

/** 渲染群级共享项目设定（工作目录、SOP、已就绪能力/API），供所有期次、子线程和所有引擎继承 */
export function renderProjectContext(project?: schema.GroupProject | null, opts?: { readOnly?: boolean }): string {
  if (!project) return '';
  const lines: string[] = [];
  if (project.mode === 'relay') {
    lines.push('- 协作模式：顺序接力（系统按成员顺序自动逐棒推进；完成你负责的环节即可结束，无需再手动 handoff 给下一棒）');
  }
  if (project.workdir?.trim()) lines.push(`- 共享工作目录：\`${project.workdir.trim()}\``);
  if (project.capabilities?.trim()) lines.push(`- 已就绪能力 / API / 凭据说明：\n${project.capabilities.trim().slice(0, 2000)}`);
  if (project.sop?.trim()) lines.push(`- 群级 SOP 与协作规范：\n${project.sop.trim().slice(0, 4000)}`);
  if (!lines.length) return '';
  const tail = opts?.readOnly ? '只读参考' : '可用 board_update 的 project 字段增量维护';
  return `## 群聊项目设定（产线级共享事实源，所有期次与引擎通用；${tail}）\n${lines.join('\n')}`;
}

export interface ActiveGroupPeer {
  runId: string;
  botId: string;
  status: string;
  isFanout: boolean;
  task: string | null;
}

/** 查出本群此刻正在并行工作的其他成员（含主线并行与 ask_members 子线程） */
export async function activePeersInGroup(convId: string, excludeRunId?: string): Promise<ActiveGroupPeer[]> {
  const active = await db
    .select({
      id: schema.runs.id,
      botId: schema.runs.botId,
      status: schema.runs.status,
      trigger: schema.runs.trigger,
      fanoutId: schema.runs.fanoutId,
    })
    .from(schema.runs)
    .where(and(
      or(
        eq(schema.runs.conversationId, convId),
        and(eq(schema.runs.parentConversationId, convId), sql`${schema.runs.fanoutId} is not null`),
      ),
      inArray(schema.runs.status, ['queued', 'running', 'waiting_approval']),
    ));
  const peers = active.filter((r) => r.id !== excludeRunId && r.trigger !== 'cloud' && r.trigger !== 'reflect');
  if (!peers.length) return [];
  const peerIds = peers.map((p) => p.id);
  const triggerMsgs = await db
    .select({ runId: schema.messages.runId, content: schema.messages.content })
    .from(schema.messages)
    .where(and(eq(schema.messages.role, 'user'), inArray(schema.messages.runId, peerIds)));
  const summaryByRun = new Map<string, string>();
  for (const m of triggerMsgs) {
    if (!m.runId || summaryByRun.has(m.runId)) continue;
    const c: any = m.content;
    const raw = typeof c?.content === 'string'
      ? c.content
      : Array.isArray(c?.content)
        ? c.content.filter((p: any) => p?.type === 'text').map((p: any) => p.text).join(' ')
        : '';
    const cleaned = raw.replace(/<!--[\s\S]*?-->/g, '').replace(/\s+/g, ' ').trim();
    if (cleaned) summaryByRun.set(m.runId, cleaned.slice(0, 120));
  }
  return peers.map((p) => ({
    runId: p.id,
    botId: p.botId,
    status: p.status,
    isFanout: Boolean(p.fanoutId),
    task: summaryByRun.get(p.id) ?? null,
  }));
}

export interface RecentPeerUpdate {
  botId: string;
  runId: string;
  reply: string;
}

/** 查出「本次 run 启动之后」本群其他成员刚刚完成并落库的新回复，堵住刚做完的时间窗盲区 */
export async function recentPeerUpdatesSince(convId: string, since: Date, excludeBotId: string): Promise<RecentPeerUpdate[]> {
  const recentRuns = await db
    .select({ id: schema.runs.id, botId: schema.runs.botId })
    .from(schema.runs)
    .where(and(
      eq(schema.runs.conversationId, convId),
      eq(schema.runs.status, 'succeeded'),
      gt(schema.runs.finishedAt, since),
    ))
    .orderBy(desc(schema.runs.finishedAt))
    .limit(10);
  const peers = recentRuns.filter((r) => r.botId !== excludeBotId);
  if (!peers.length) return [];
  const msgs = await db
    .select({ runId: schema.messages.runId, content: schema.messages.content, seq: schema.messages.seq })
    .from(schema.messages)
    .where(and(eq(schema.messages.conversationId, convId), eq(schema.messages.role, 'assistant'), inArray(schema.messages.runId, peers.map((p) => p.id))))
    .orderBy(desc(schema.messages.seq));
  const replyByRun = new Map<string, string>();
  for (const m of msgs) {
    if (!m.runId || replyByRun.has(m.runId)) continue;
    const c: any = m.content;
    const parts = typeof c?.content === 'string' ? [{ type: 'text', text: c.content }] : (c?.content ?? []);
    const text = parts.filter((p: any) => p?.type === 'text').map((p: any) => p.text).join(' ').replace(/\s+/g, ' ').trim();
    if (text) replyByRun.set(m.runId, text.slice(0, 160));
  }
  const seenBots = new Set<string>();
  const out: RecentPeerUpdate[] = [];
  for (const p of peers) {
    if (seenBots.has(p.botId)) continue;
    const reply = replyByRun.get(p.id);
    if (!reply) continue;
    seenBots.add(p.botId);
    out.push({ botId: p.botId, runId: p.id, reply });
  }
  return out;
}

/** 渲染本群此刻正在并行工作的其他成员摘要，避免协调者重复派活 */
async function renderActivePeers(convId: string, names: Map<string, string>, excludeRunId?: string): Promise<string> {
  const peers = await activePeersInGroup(convId, excludeRunId);
  if (!peers.length) return '';
  const statusLabel: Record<string, string> = { running: '运行中', queued: '排队中', waiting_approval: '等待审批' };
  const lines = ['## 当前正在并行工作的成员（请勿重复派发同一任务）'];
  for (const p of peers) {
    const who = names.get(p.botId) ?? p.botId;
    const st = statusLabel[p.status] ?? p.status;
    const tag = p.isFanout ? `${st} · 并行子任务` : st;
    lines.push(`- ${who}（${tag}）${p.task ? `：${p.task}` : ''}`);
  }
  return lines.join('\n');
}

/** 给 Bot 看的看板文字版（含群级共享项目设定与实时环境能力感知） */
export async function renderBoard(conv: Conv, names: Map<string, string>, opts?: { readOnly?: boolean; members?: Bot[]; excludeRunId?: string }) {
  const root = await rootGroupOf(conv);
  const projectBlock = renderProjectContext(root.board?.project, opts);
  const [liveBlock, peersBlock] = await Promise.all([
    collectGroupLiveFacts(conv, opts?.members).then(renderGroupLiveFacts).catch(() => ''),
    renderActivePeers(conv.id, names, opts?.excludeRunId).catch(() => ''),
  ]);
  const b = conv.board ?? emptyBoard();
  const outputs = await groupOutputs(conv.id, 15);
  const lines = [opts?.readOnly ? '## 所属群聊看板（只读参考）' : '## 群聊看板（当前话题共享工作区，用 board_update 维护）'];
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
  return [projectBlock, liveBlock, peersBlock, lines.join('\n')].filter(Boolean).join('\n\n');
}

/** 列出群聊空间下的所有期次/话题（包含根群聊本身与全部子话题，按最近活跃排序） */
export async function listGroupTopics(rootGroupId: string) {
  const rows = await db.execute(sql`
    select c.id, c.title, c.parent_conversation_id, c.board, c.created_at, c.updated_at,
      (select count(*)::int from messages m where m.conversation_id = c.id and m.role <> 'tool') as message_count,
      (select m.content from messages m where m.conversation_id = c.id and m.role <> 'tool' order by m.seq desc limit 1) as last_content,
      exists(select 1 from runs r where r.conversation_id = c.id and r.status in ('queued','running','waiting_approval')) as busy
    from conversations c
    where c.kind = 'group' and (c.id = ${rootGroupId} or c.parent_conversation_id = ${rootGroupId})
    order by c.updated_at desc, (c.id = ${rootGroupId}) desc, c.created_at desc
  `);
  const preview = (c: any) => {
    const x = c?.content;
    const t = typeof x === 'string' ? x : Array.isArray(x) ? x.filter((p: any) => p.type === 'text').map((p: any) => p.text).join(' ') : '';
    return t.replace(/<!--[\s\S]*?-->/g, '').replace(/[#*`>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
  };
  return (rows.rows as any[]).map((r) => {
    const board = (r.board ?? {}) as schema.GroupBoard;
    const tasks = Array.isArray(board.tasks) ? board.tasks : [];
    return {
      id: r.id as string,
      title: r.title as string,
      isRoot: !r.parent_conversation_id,
      goal: board.goal ?? '',
      taskDone: tasks.filter((t) => t.status === 'done').length,
      taskTotal: tasks.length,
      messageCount: Number(r.message_count ?? 0),
      busy: !!r.busy,
      preview: preview(r.last_content),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  });
}

/** 在群聊空间内新开一个独立期次/话题（继承成员和群级项目设定，拥有独立消息流与看板） */
export async function createGroupTopic(root: Conv, input: { title: string; goal?: string }) {
  const title = input.title.trim();
  if (!title) throw Object.assign(new Error('话题名称不能为空'), { statusCode: 400 });
  if (title.length > 60) throw Object.assign(new Error('话题名称最多 60 字'), { statusCode: 400 });
  const ids = root.members ?? [root.botId];
  const goal = input.goal?.trim();
  const [topic] = await db
    .insert(schema.conversations)
    .values({
      id: newId('conv'),
      botId: ids[0] ?? root.botId,
      kind: 'group',
      parentConversationId: root.id,
      members: ids,
      title,
      board: { goal: goal ?? '', tasks: [], notes: '' },
    })
    .returning();
  return topic;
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
export async function completeFanoutTask(fanoutId: string, runId: string, ok: boolean, result: string, startRun: StartRun, opts: { cancelled?: boolean } = {}) {
  // 被停掉的：连带停止（用户停了派活的人或整个群）和单个委派一样，不再交回；用户单独停的这一项不算结果
  const stopped = ok ? undefined : (await redis.get(quietKey(runId))) ? ('cascade' as const) : opts.cancelled ? ('user' as const) : undefined;
  const done = await db.transaction(async (tx) => {
    const [f] = await tx.select().from(schema.fanouts).where(eq(schema.fanouts.id, fanoutId)).for('update');
    if (!f || f.completedAt) return null;
    const tasks = f.tasks.map((t) => (t.runId === runId ? { ...t, status: ok ? ('done' as const) : ('failed' as const), result: result.slice(0, 6000), ...(stopped ? { stopped } : {}) } : t));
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
  // 连带停止 = 用户要整个停下；全部是用户手动停的 = 没有结果可汇总：都不叫醒派活的人
  if (!all || f.tasks.some((x) => x.stopped === 'cascade') || f.tasks.every((x) => x.stopped)) return;
  const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, f.conversationId));
  if (!conv) return;
  const names = new Map((await groupMembers(conv)).map((m) => [m.id, m.name]));
  const askerName = names.get(f.askerBotId) ?? '成员';
  const body = f.tasks
    .map((x) => `### ${names.get(x.botId) ?? '成员'}${x.stopped ? '（已被用户停止）' : x.status === 'failed' ? '（失败）' : ''}\n任务：${x.task}\n\n${x.result || '（没有文字结果）'}\n\n<!-- thread:${x.botId}:${x.threadId} -->`)
    .join('\n\n');
  // 不直接写入：派活的人可能还在发言，等群聊空闲时再写入并唤醒它
  await enqueueInbox(conv, { kind: 'wake', botId: f.askerBotId, note: `【成员回复：${askerName} 的并行任务】\n\n${body}` }, startRun);
}

/** 并行子任务的某一项改由另一次运行完成（失败后自动重试） */
export async function reassignFanoutTask(fanoutId: string, fromRunId: string, toRunId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [f] = await tx.select().from(schema.fanouts).where(eq(schema.fanouts.id, fanoutId)).for('update');
    if (!f) return;
    await tx.update(schema.fanouts).set({ tasks: f.tasks.map((t) => (t.runId === fromRunId ? { ...t, runId: toRunId } : t)) }).where(eq(schema.fanouts.id, fanoutId));
  });
}

/** 群聊运行挂着的接力链交给另一次运行（失败后自动重试：做完照常往下接力） */
export async function moveRunGroupState(fromRunId: string, toRunId: string): Promise<void> {
  const chain = await getSetting<GroupChain>(CHAIN_KEY(fromRunId));
  if (chain) await attachChain(toRunId, chain);
  await clearRunGroupState(fromRunId);
}

/** 停掉这些 Bot 在群里派出去、还没回来的并行子任务（连同子任务再往下派的）；不传 askerBotIds = 全部 */
export async function stopFanoutsOf(convId: string, askerBotIds?: string[]): Promise<number> {
  const open = await db.select().from(schema.fanouts).where(and(eq(schema.fanouts.conversationId, convId), isNull(schema.fanouts.completedAt)));
  const runIds = open
    .filter((f) => !askerBotIds || askerBotIds.includes(f.askerBotId))
    .flatMap((f) => f.tasks.filter((t) => t.status === 'running' && t.runId).map((t) => t.runId));
  if (!runIds.length) return 0;
  const { cancelRun } = await import('./run-control.js');
  const runs = await db.select().from(schema.runs).where(and(inArray(schema.runs.id, runIds), inArray(schema.runs.status, ['queued', 'running', 'waiting_approval'])));
  let n = 0;
  for (const r of runs) n += 1 + await cancelRun(r, { quiet: true, cascade: true });
  return n;
}

/** 群聊「全部停止」：丢掉 Bot 之间排队的交接 / 唤醒，停掉群里所有发言和派出去的任务。用户自己排队的消息保留 */
export async function stopGroup(conv: Conv): Promise<{ stoppedRuns: number; stoppedDelegations: number }> {
  // 先清排队，再停运行：被停的运行收尾时会处理排队，不能让它把交接接着跑起来
  let locked = false;
  for (let attempt = 0; attempt < 10 && !locked; attempt++) {
    locked = !!(await redis.set(LOCK(conv.id), '1', 'PX', 15_000, 'NX'));
    if (!locked) await new Promise((r) => setTimeout(r, 80));
  }
  try {
    const items = await readInbox(conv.id);
    if (items.some((it) => it.kind !== 'user')) await writeInbox(conv.id, items.filter((it) => it.kind === 'user'));
  } finally {
    if (locked) await redis.del(LOCK(conv.id));
  }
  const { cancelRun, cancelDelegations } = await import('./run-control.js');
  const active = await db.select().from(schema.runs).where(and(eq(schema.runs.conversationId, conv.id), inArray(schema.runs.status, ['queued', 'running', 'waiting_approval'])));
  for (const r of active) await cancelRun(r);
  const stoppedDelegations = await cancelDelegations(conv.id);
  return { stoppedRuns: active.length, stoppedDelegations };
}

// ---------------- 视角转换 ----------------

/** 群聊里从某个 Bot 的视角看历史：自己的消息原样保留，其他人的变成带名字的文字；并行乱序回复自动标注回应的主题 */
export function groupHistoryFor(rows: Row[], botId: string, names: Map<string, string>): Row[] {
  const triggerByRun = new Map<string, string>();
  for (const r of rows) {
    if (r.role === 'user' && r.runId && !triggerByRun.has(r.runId)) {
      const c: any = r.content;
      const raw = typeof c?.content === 'string' ? c.content : '';
      const clean = raw.replace(/<!--[\s\S]*?-->/g, '').replace(/\s+/g, ' ').trim();
      if (clean) triggerByRun.set(r.runId, clean.slice(0, 40));
    }
  }
  const out: Row[] = [];
  const pushUserText = (base: Row, text: string) => {
    const prev = out.at(-1);
    if (prev && prev.role === 'user' && typeof (prev.content as any).content === 'string') {
      (prev.content as any).content += `\n\n${text}`;
      return;
    }
    out.push({ ...base, role: 'user', authorBotId: null, content: { role: 'user', content: text } as any });
  };
  let lastUserRunId: string | null = null;
  for (const r of rows) {
    const c: any = r.content;
    if (r.authorBotId === botId) {
      out.push(r);
      continue;
    }
    if (r.role === 'user') {
      lastUserRunId = r.runId ?? null;
      if (typeof c.content === 'string') pushUserText(r, c.content.startsWith('【') ? c.content.replace(/<!--[\s\S]*?-->/g, '') : `${userTag(r, names)}：${c.content}`);
      else out.push({ ...r, content: { role: 'user', content: [{ type: 'text', text: `${userTag(r, names)}：` }, ...c.content] } as any });
      continue;
    }
    if (r.role === 'tool') continue;
    const name = names.get(r.authorBotId ?? '') ?? '其他成员';
    const topic = r.runId && r.runId !== lastUserRunId ? triggerByRun.get(r.runId) : undefined;
    const label = topic ? `${name}（回应：${topic}）` : name;
    const parts = typeof c.content === 'string' ? [{ type: 'text', text: c.content }] : (c.content ?? []);
    const text = parts.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n').trim();
    const tools = parts.filter((p: any) => p.type === 'tool-call').map((p: any) => p.toolName);
    const line = [text && `[${label}]：${text}`, tools.length ? `[${name}] 使用了工具：${tools.join('、')}` : ''].filter(Boolean).join('\n');
    if (line) pushUserText(r, line);
  }
  if (out.at(-1)?.role !== 'user') out.push({ ...rows.at(-1)!, id: 'turn', role: 'user', authorBotId: null, content: { role: 'user', content: '（轮到你发言）' } as any });
  return out;
}

/** 本机 Agent：取它上次发言之后群里的新内容；若夹杂了其他成员的并行动态，则拆成「背景参考」与「本次指派」两段 */
export function groupPromptForAgent(rows: Row[], botId: string, names: Map<string, string>) {
  const lastMine = rows.map((r) => r.authorBotId).lastIndexOf(botId);
  const since = rows.slice(lastMine + 1);
  const flatten = (list: Row[]) =>
    groupHistoryFor(list, botId, names)
      .map((r) => {
        const c: any = r.content;
        return typeof c.content === 'string' ? c.content : (c.content ?? []).filter((p: any) => p.type === 'text').map((p: any) => p.text).join('');
      })
      .filter(Boolean)
      .join('\n\n');

  let lastUserIdx = -1;
  for (let i = since.length - 1; i >= 0; i--) {
    if (since[i].role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx > 0) {
    const bgRows = since.slice(0, lastUserIdx);
    const directRows = since.slice(lastUserIdx);
    const bg = flatten(bgRows);
    const direct = flatten(directRows);
    if (bg && direct) {
      return `【你上次发言以来的群聊动态（背景参考，其中 @ 其他成员的指令由对方负责，不要抢做）】\n${bg}\n\n【本次指派给你的任务】\n${direct}`;
    }
  }
  return flatten(since);
}
