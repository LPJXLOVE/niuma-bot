/**
 * 复盘：对话告一段落后，从对话里提炼值得长期记住的东西（偏好、纠正、稳定的事实），
 * 新增 / 更新 / 删除记忆（解决新旧说法的冲突）；发现同类请求反复出现时，建议做成定时任务或技能。
 *
 * 为什么不只靠 remember 工具：模型在干活时很少主动记，尤其是用户只是顺口纠正（“金额用万元”）的时候。
 *
 * 什么时候复盘：
 * - 任务结束 3 分钟后（用户还在继续聊就往后推）
 * - 用户给了反馈（👍/👎）时马上复盘
 * - 同一个 Bot 开始另一个对话前，先把还没复盘的对话复盘完（最多等 25 秒），保证上次学到的这次就能用上
 */
import { Queue } from 'bullmq';
import { generateText, type LanguageModel } from 'ai';
import { and, asc, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { buildModel } from '../models/registry.js';
import { audit } from './audit.js';
import { newId } from './id.js';
import { createRedis, redis } from './redis.js';
import { usageRecorder } from './usage.js';
import { cleanMemory, defaultExpiresAt, isKind, looksSensitive, normMemory, redactSecrets, trustFor } from './memory.js';
import { recordEpisodeForConversation } from './episodes.js';
import { taintedBy } from './auto-review.js';
import { intentOf } from './auto-review-rules.js';
import { groundedInUser } from './reflect-ground.js';
import { fingerprint, trashMemory } from './memory-trash.js';
import { PREFERENCE_CUES, REFLECT_PROMPT } from './reflect-prompt.js';
import { backfillTeamEmbeddings, computeEmbedding } from './memory-embed.js';
import { listUserProfile, saveUserProfileItem } from './user-profile.js';
import { scrub, sensitiveStrings } from './vault.js';

type Bot = typeof schema.bots.$inferSelect;

/** 对照实验用：关掉复盘 */
const DISABLED = () => process.env.REFLECT_DISABLED === '1';
export const REFLECT_DELAY_MS = Number(process.env.REFLECT_DELAY_MS ?? 180_000);
export const reflectQueue = new Queue<{ conversationId: string; botId?: string }>('reflections', { connection: createRedis() });
const PENDING = (botId: string) => `reflect:pending:${botId}`;
const LOCK = (conversationId: string, botId?: string) => `reflect:lock:${conversationId}${botId ? `:${botId}` : ''}`;
const MAX_MEMORIES_SHOWN = 80;
const SUGGEST_CHECKED = (botId: string) => `reflect:suggest:${botId}`;
export { PREFERENCE_CUES };

/** 安排一次复盘（同一个对话 + Bot 只保留最新的一次） */
export async function scheduleReflection(botId: string, conversationId: string, delayMs = REFLECT_DELAY_MS) {
  if (DISABLED()) return;
  const jobId = `refl-${conversationId}-${botId}`;
  await reflectQueue.remove(jobId).catch(() => {});
  await redis.hset(PENDING(botId), conversationId, String(Date.now() + delayMs));
  await reflectQueue.add('reflect', { conversationId, botId }, { jobId, delay: delayMs, removeOnComplete: true, removeOnFail: 50 });
}

/** 开始新对话前：把这个 Bot 其他还没复盘的对话先复盘掉 */
export async function flushReflections(botId: string, exceptConversationId: string, timeoutMs = 25_000) {
  const pending = Object.keys(await redis.hgetall(PENDING(botId)).catch(() => ({}))).filter((c) => c !== exceptConversationId);
  if (!pending.length) return;
  const work = Promise.all(
    pending.map(async (c) => {
      await reflectQueue.remove(`refl-${c}-${botId}`).catch(() => {});
      await reflectConversation(c, botId).catch((e) => console.error('[reflect]', e?.message ?? e));
    }),
  );
  await Promise.race([work, new Promise((r) => setTimeout(r, timeoutMs))]);
}

// ---------------- 复盘本身 ----------------

/** 复盘用的模型：Bot 自己的模型；本机 Agent（Codex / Claude Code）用团队里第一个可用的服务商 */
export async function reflectionModel(bot: Bot): Promise<{ model: LanguageModel; modelId: string } | null> {
  if (bot.engine === 'model' && bot.providerId && bot.modelId) {
    const [p] = await db.select().from(schema.providers).where(eq(schema.providers.id, bot.providerId));
    if (p) return { model: buildModel(p, bot.modelId), modelId: bot.modelId };
  }
  const ps = await db.select().from(schema.providers).where(eq(schema.providers.teamId, bot.teamId)).orderBy(asc(schema.providers.createdAt));
  const p = ps.find((x) => x.models.length);
  return p ? { model: buildModel(p, p.models[0]), modelId: p.models[0] } : null;
}

const textOf = (c: any): string =>
  typeof c === 'string'
    ? c
    : Array.isArray(c)
      ? c
          .map((p: any) => (p.type === 'text' ? p.text : p.type === 'tool-call' ? `[调用工具 ${p.toolName}]` : p.type === 'image' ? '[图片]' : p.type === 'file' ? `[文件 ${p.filename ?? ''}]` : ''))
          .filter(Boolean)
          .join('\n')
      : '';

export interface ReflectionPlan {
  /** evidence：这条记忆依据的用户原话（逐字摘抄），用来核对出处，见 reflect-ground.ts */
  memories: (
    | { op: 'add'; scope?: 'bot' | 'user'; content: string; type?: string; title?: string; evidence?: string }
    | { op: 'update'; id: string; content: string; type?: string; title?: string; evidence?: string }
    | { op: 'delete'; id: string }
  )[];
  suggestion?: { kind: 'routine' | 'skill'; title: string; reason: string; routine?: { name: string; cron: string; prompt: string }; skill?: { name: string; description: string; content: string } } | null;
}

/** 从模型输出里取 JSON（有的模型会包一层 ```json） */
export function parsePlan(text: string): ReflectionPlan {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return { memories: [] };
  try {
    const j = JSON.parse(m[0]);
    const memories = Array.isArray(j.memories) ? j.memories.filter((x: any) => x && ['add', 'update', 'delete'].includes(x.op)) : [];
    return { memories, suggestion: j.suggestion && typeof j.suggestion === 'object' ? j.suggestion : null };
  } catch {
    return { memories: [] };
  }
}

export { REFLECT_PROMPT };

/** 复盘一个对话；群聊可指定 targetBotId 定向复盘被评价的成员（避免错学到协调者身上、不跑全员复盘省成本） */
export async function reflectConversation(conversationId: string, targetBotId?: string) {
  if (DISABLED()) return null;
  const lockKey = LOCK(conversationId, targetBotId);
  // 同一个对话 + Bot 同时只复盘一次
  if ((await redis.set(lockKey, '1', 'EX', 120, 'NX')) !== 'OK') return null;
  try {
    const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, conversationId));
    if (!conv || conv.kind === 'thread') return null;
    const isGroup = conv.kind === 'group';
    const resolvedBotId = targetBotId ?? conv.botId;
    const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, resolvedBotId));
    if (!bot) return null;
    await redis.hdel(PENDING(bot.id), conversationId);

    const all = await db.select().from(schema.messages).where(eq(schema.messages.conversationId, conversationId)).orderBy(asc(schema.messages.seq));
    const fresh = all.filter((m) => m.seq > conv.reflectedSeq);
    const lastSeq = all.at(-1)?.seq ?? conv.reflectedSeq;
    const allFb = await db.select().from(schema.feedback).where(eq(schema.feedback.conversationId, conversationId)).orderBy(asc(schema.feedback.createdAt));
    const fb = isGroup ? allFb.filter((f) => f.botId === bot.id) : allFb;
    // 上次复盘之后才给的反馈（可能针对较早的回复）
    const [lastReflect] = await db
      .select({ at: schema.runs.finishedAt })
      .from(schema.runs)
      .where(and(eq(schema.runs.conversationId, conversationId), eq(schema.runs.botId, bot.id), eq(schema.runs.trigger, 'reflect')))
      .orderBy(desc(schema.runs.createdAt))
      .limit(1);
    const freshFeedback = fb.filter((f) => !lastReflect?.at || f.createdAt > lastReflect.at);
    // 群聊只在收到针对该 Bot 的明确反馈时复盘，不花 token 猜普通群聊；单聊沿用信号门控
    const userText = fresh.filter((m) => m.role === 'user').map((m) => textOf((m.content as any).content)).join('').trim();
    if (isGroup && !freshFeedback.length) {
      return { added: [], updated: [], deleted: [], suggestion: null, skipped: true };
    }
    if (!isGroup && !userText && !freshFeedback.length) {
      await db.update(schema.conversations).set({ reflectedSeq: lastSeq }).where(eq(schema.conversations.id, conversationId));
      return null;
    }
    // 每次实质性对话告一段落都沉淀情景记忆摘要（零 LLM 成本），供跨会话 recall_history 检索
    if (all.length >= 2) {
      await recordEpisodeForConversation(conversationId, bot.id, conv.contextSummary).catch((e) => console.error('[episodes]', e?.message ?? e));
    }
    // 门控：有用户评价，或非群聊命中偏好/纠正线索（去掉 !rememberedHere 短路，避免长对话记 1 条漏 2 条）
    const needMemory = freshFeedback.length > 0 || (!isGroup && PREFERENCE_CUES.test(userText));
    const [{ n: convCount }] = isGroup
      ? [{ n: 0 }]
      : ((await db.execute(sql`select count(*)::int as n from conversations where bot_id = ${bot.id} and kind = 'direct' and created_at >= ${new Date(Date.now() - 30 * 86_400_000)}`)).rows as any[]);
    const needSuggestion = !isGroup && convCount >= 3 && !(await redis.exists(SUGGEST_CHECKED(bot.id)));
    if (!needMemory && !needSuggestion) {
      if (!isGroup) await db.update(schema.conversations).set({ reflectedSeq: lastSeq }).where(eq(schema.conversations.id, conversationId));
      return { added: [], updated: [], deleted: [], suggestion: null, skipped: true };
    }
    const picked = await reflectionModel(bot);
    if (!picked) return null;

    // 群聊转写带上真实发言成员名，区分「我」与其他队友，防止把队友的回复误归到自己头上
    const botNames = new Map<string, string>([[bot.id, bot.name]]);
    if (isGroup && conv.members?.length) {
      const mRows = await db.select({ id: schema.bots.id, name: schema.bots.name }).from(schema.bots).where(inArray(schema.bots.id, conv.members));
      for (const mr of mRows) botNames.set(mr.id, mr.name);
    }

    // 对话：新的部分全给，前面带一点上下文；太长时从后往前截
    const fbOf = new Map(fb.map((f) => [f.messageId, f]));
    const lines: string[] = [];
    /** 用户本人说的话（复盘模型看到的那部分），用来核对记忆的出处 */
    const userTexts: string[] = [];
    const anchorMsgs = isGroup
      ? freshFeedback.map((f) => all.find((m) => m.id === f.messageId)).filter(Boolean)
      : [fresh[0], ...freshFeedback.map((f) => all.find((m) => m.id === f.messageId))].filter(Boolean);
    const firstNew = Math.min(...anchorMsgs.map((m) => all.indexOf(m!)));
    for (const m of all.slice(Math.max(0, (Number.isFinite(firstNew) ? firstNew : all.length - 1) - 4))) {
      if (m.role === 'tool') continue;
      const t = textOf((m.content as any).content).trim();
      if (!t) continue;
      const speaker =
        m.role === 'user'
          ? '用户'
          : isGroup
            ? m.authorBotId === bot.id
              ? `我（${bot.name}）`
              : `队友（${botNames.get(m.authorBotId ?? '') ?? '其他成员'}）`
            : '助理';
      lines.push(`${speaker}：${t.slice(0, 1500)}`);
      if (m.role === 'user') {
        const own = intentOf(t.slice(0, 1500));
        if (own) userTexts.push(own);
      }
      const f = fbOf.get(m.id);
      if (f) lines.push(`【用户对上面这条回复的评价：${f.rating === 'up' ? '👍 好' : '👎 不好'}${f.note ? `，意见：${f.note}` : ''}】`);
    }
    let transcript = lines.join('\n\n');
    if (transcript.length > 12_000) transcript = `……\n${transcript.slice(-12_000)}`;

    const memories = await db.select().from(schema.memories).where(and(eq(schema.memories.botId, bot.id), eq(schema.memories.trust, 'trusted'))).orderBy(desc(schema.memories.updatedAt)).limit(MAX_MEMORIES_SHOWN);
    const userProfiles = await listUserProfile(bot.teamId).catch(() => []);
    // 最近 30 天这个 Bot 收到的请求（每个对话第一条用户消息），用来发现重复的事
    const since = new Date(Date.now() - 30 * 86_400_000);
    const recent = (await db.execute(sql`
      select distinct on (m.conversation_id) m.content, m.created_at
      from messages m join conversations c on c.id = m.conversation_id
      where c.bot_id = ${bot.id} and m.role = 'user' and m.created_at >= ${since} and c.kind = 'direct'
      order by m.conversation_id, m.seq asc`)) as any;
    const requests = ((recent.rows ?? recent) as any[])
      .sort((a, b) => +new Date(a.created_at) - +new Date(b.created_at))
      .map((r) => `- ${new Date(r.created_at).toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' })} ${textOf(r.content?.content).replace(/\s+/g, ' ').slice(0, 120)}`)
      .filter((l) => !/【定时任务|【委派/.test(l))
      .slice(-30);
    const routines = await db.select({ name: schema.routines.name, prompt: schema.routines.prompt }).from(schema.routines).where(eq(schema.routines.botId, bot.id));
    const skills = await db.select({ name: schema.skills.name, description: schema.skills.description }).from(schema.skills).where(eq(schema.skills.botId, bot.id));

    const prompt = [
      `# 助理\n${bot.name}${bot.role ? `：${bot.role.slice(0, 300)}` : ''}${isGroup ? '\n（本次复盘来自群聊反馈：只提炼适用于该助理的长期做法偏好，不要记录仅属于该群的项目目录/SOP/单期细节）' : ''}`,
      `# 已有用户画像（跨 Bot 共享）\n${userProfiles.length ? userProfiles.map((u) => `- (${u.id}) ${u.content}`).join('\n') : '（无）'}`,
      `# 已有记忆\n${memories.length ? memories.map((m) => `- (${m.id}) ${isKind(m.kind) ? `[${m.kind}] ` : ''}${m.content}`).join('\n') : '（无）'}`,
      `# 已有的定时任务和技能\n${[...routines.map((r) => `- 定时任务「${r.name}」：${r.prompt.slice(0, 80)}`), ...skills.map((s) => `- 技能「${s.name}」：${s.description}`)].join('\n') || '（无）'}`,
      `# 最近的请求（30 天内每个对话的第一句）\n${needSuggestion && requests.length >= 3 ? requests.join('\n') : '（这次不用考虑 suggestion）'}`,
      `# 这次的对话\n${transcript}`,
    ].join('\n\n');

    // 交给模型之前先抹掉保险箱里的密码、令牌，以及看起来像密钥的文字
    const safePrompt = redactSecrets(scrub(prompt, await sensitiveStrings(bot.teamId)));
    const r = await generateText({ onLanguageModelCallEnd: usageRecorder({ botId: bot.id, conversationId, kind: 'reflection' }), model: picked.model, system: REFLECT_PROMPT, prompt: safePrompt, temperature: 0, maxOutputTokens: 1500 });
    const plan = parsePlan(r.text);
    // 重复检查每个 Bot 每天最多一次
    if (needSuggestion && requests.length >= 3) await redis.set(SUGGEST_CHECKED(bot.id), '1', 'EX', 86_400);
    const freshRunIds = [...new Set(fresh.map((m) => m.runId).filter((id): id is string => !!id))];
    const taintResults = await Promise.all(freshRunIds.map((rid) => taintedBy(rid).catch(() => null)));
    const taintedSource = taintResults.find(Boolean) ?? null;
    const applied = await applyPlan(bot, conversationId, plan, memories.map((m) => m.id), taintedSource, userTexts);

    if (!isGroup) await db.update(schema.conversations).set({ reflectedSeq: lastSeq }).where(eq(schema.conversations.id, conversationId));
    return applied;
  } finally {
    await redis.del(lockKey);
  }
}

async function applyPlan(bot: Bot, conversationId: string, plan: ReflectionPlan, knownIds: string[], taintedSource: string | null = null, userTexts: string[] = []) {
  const applied = { added: [] as string[], updated: [] as string[], deleted: [] as string[], suggestion: null as string | null };
  const actor = { type: 'bot' as const, id: bot.id, name: bot.name };
  const existing = await db.select().from(schema.memories).where(eq(schema.memories.botId, bot.id));
  const norm = normMemory;
  // 读过外部内容的运行：能在用户原话里找到出处的记忆照常生效，找不到的才等用户确认
  const taintedFor = (content: string, evidence: unknown) => (taintedSource && !groundedInUser(content, evidence, userTexts) ? taintedSource : null);
  for (const op of plan.memories.slice(0, 10)) {
    if (op.op === 'add') {
      const c = cleanMemory({ content: op.content, title: op.title, kind: op.type });
      if (!c || looksSensitive(c.content)) continue;
      const content = c.content;
      const kind = c.kind ?? 'feedback';
      const isUserScope = op.scope === 'user' || (!op.scope && kind === 'user');
      if (isUserScope) {
        const res = await saveUserProfileItem(bot.teamId, {
          content,
          title: c.title,
          source: 'reflection',
          taintedBy: taintedFor(content, op.evidence),
        });
        if (res.ok && !res.note?.includes('已经记过了')) applied.added.push(content);
        continue;
      }
      if (existing.some((m) => norm(m.content) === norm(content))) continue;
      const id = newId('mem');
      await db.insert(schema.memories).values({
        id,
        botId: bot.id,
        content,
        title: c.title,
        kind,
        source: 'reflection',
        conversationId,
        expiresAt: defaultExpiresAt(kind),
        ...trustFor(taintedFor(content, op.evidence)),
      });
      void computeEmbedding(bot.teamId, `${c.title ?? ''}\n${content}`)
        .then((vec) => (vec ? db.update(schema.memories).set({ embedding: vec }).where(eq(schema.memories.id, id)) : undefined))
        .catch(() => {});
      existing.push({ id, botId: bot.id, content } as any);
      applied.added.push(content);
    } else if (op.op === 'update' && knownIds.includes(op.id)) {
      const c = cleanMemory({ content: op.content, title: op.title, kind: op.type });
      if (!c || looksSensitive(c.content)) continue;
      const content = c.content;
      const old = existing.find((m) => m.id === op.id);
      if (!old || old.source === 'user') continue;
      const tainted = taintedFor(content, op.evidence);
      if (tainted) {
        if (existing.some((m) => norm(m.content) === norm(content))) continue;
        const id = newId('mem');
        await db.insert(schema.memories).values({ id, botId: bot.id, content, title: c.title ?? old.title, kind: c.kind ?? old.kind, source: 'reflection', conversationId, ...trustFor(tainted) });
        existing.push({ id, botId: bot.id, content } as any);
        applied.added.push(content);
        continue;
      }
      await trashMemory(bot.id, { id: old.id, content: old.content, title: old.title ?? null, kind: old.kind ?? null, reason: 'reflect', how: 'rewrite' }).catch(() => {});
      await db.update(schema.memories).set({ content, ...(c.title ? { title: c.title } : {}), ...(c.kind ? { kind: c.kind } : {}), source: 'reflection', conversationId, updatedAt: new Date(), version: sql`${schema.memories.version} + 1` }).where(and(eq(schema.memories.id, op.id), eq(schema.memories.botId, bot.id)));
      applied.updated.push(content);
    } else if (op.op === 'delete' && knownIds.includes(op.id)) {
      if (taintedSource) continue;
      const old = existing.find((m) => m.id === op.id);
      if (!old || old.source === 'user') continue;
      const [m] = await db.delete(schema.memories).where(and(eq(schema.memories.id, op.id), eq(schema.memories.botId, bot.id))).returning();
      if (m) {
        applied.deleted.push(m.content);
        await trashMemory(bot.id, { id: m.id, content: m.content, title: m.title ?? null, kind: m.kind ?? null, reason: 'reflect', how: 'delete' }).catch(() => {});
      }
    }
  }
  if (applied.added.length || applied.updated.length || applied.deleted.length) {
    await audit({
      teamId: bot.teamId,
      actor,
      action: 'memory.reflect',
      target: { type: 'conversation', id: conversationId },
      summary: `复盘：新增 ${applied.added.length} 条、更新 ${applied.updated.length} 条、删除 ${applied.deleted.length} 条记忆`,
      // 审计日志不记记忆原文（用户删除记忆后原文不能还留在日志里）；改写前和删除的原文在回收站放 7 天
      detail: { added: applied.added.map(fingerprint), updated: applied.updated.map(fingerprint), deleted: applied.deleted.map(fingerprint) },
    }).catch(() => {});
  }
  if (plan.suggestion) applied.suggestion = await saveSuggestion(bot, plan.suggestion).catch((e) => (console.error('[reflect] suggestion', e?.message), null));
  void backfillTeamEmbeddings(bot.teamId, 10).catch(() => {});
  return applied;
}

// ---------------- 主动建议 ----------------

const signatureOf = (kind: string, title: string) => `${kind}:${title.replace(/[\s，。,.!！？?：:；;“”"'、（）()]/g, '').toLowerCase().slice(0, 40)}`;

async function saveSuggestion(bot: Bot, s: NonNullable<ReflectionPlan['suggestion']>): Promise<string | null> {
  const kind = s.kind === 'routine' && s.routine?.cron && s.routine.prompt ? 'routine' : s.kind === 'skill' && s.skill?.content ? 'skill' : null;
  if (!kind || !s.title) return null;
  const sig = signatureOf(kind, s.title);
  // 同一件事不重复建议（包括被忽略过的）；每个 Bot 每天最多一条
  const [dup] = await db.select({ id: schema.suggestions.id }).from(schema.suggestions).where(and(eq(schema.suggestions.botId, bot.id), eq(schema.suggestions.signature, sig)));
  if (dup) return null;
  const [today] = await db
    .select({ id: schema.suggestions.id })
    .from(schema.suggestions)
    .where(and(eq(schema.suggestions.botId, bot.id), gte(schema.suggestions.createdAt, new Date(Date.now() - 86_400_000))));
  if (today) return null;
  if (kind === 'routine') {
    const { checkCron } = await import('./cron.js');
    try {
      checkCron(s.routine!.cron, 'Asia/Shanghai');
    } catch {
      return null;
    }
  }
  const payload: Record<string, string> =
    kind === 'routine'
      ? { name: String(s.routine!.name || s.title).slice(0, 80), cron: s.routine!.cron, timezone: 'Asia/Shanghai', prompt: String(s.routine!.prompt) }
      : { name: String(s.skill!.name || s.title).replace(/[^a-zA-Z0-9_\-一-龥]+/g, '-').slice(0, 40), description: String(s.skill!.description ?? '').slice(0, 200), content: String(s.skill!.content) };
  const id = newId('sug');
  await db.insert(schema.suggestions).values({ id, teamId: bot.teamId, botId: bot.id, kind, title: s.title.slice(0, 100), reason: String(s.reason ?? '').slice(0, 300), payload, signature: sig });
  const { notify } = await import('./notify.js');
  await notify({ botId: bot.id, kind: 'suggestion', title: `建议：${s.title.slice(0, 60)}`, body: String(s.reason ?? '') }).catch(() => {});
  return id;
}

/** 采纳建议：创建定时任务或技能 */
export async function acceptSuggestion(s: typeof schema.suggestions.$inferSelect) {
  if (s.kind === 'routine') {
    const { createRoutine, routineBody } = await import('./routines.js');
    const r = await createRoutine(s.botId, routineBody.parse({ ...s.payload, triggerType: 'cron' }));
    await db.update(schema.suggestions).set({ status: 'accepted', decidedAt: new Date() }).where(eq(schema.suggestions.id, s.id));
    return { routineId: r.id };
  }
  const [old] = await db.select().from(schema.skills).where(and(eq(schema.skills.botId, s.botId), eq(schema.skills.name, s.payload.name)));
  if (old) await db.update(schema.skills).set({ description: s.payload.description, content: s.payload.content }).where(eq(schema.skills.id, old.id));
  else await db.insert(schema.skills).values({ id: newId('skill'), botId: s.botId, name: s.payload.name, description: s.payload.description ?? '', content: s.payload.content });
  await db.update(schema.suggestions).set({ status: 'accepted', decidedAt: new Date() }).where(eq(schema.suggestions.id, s.id));
  return { skill: s.payload.name };
}
