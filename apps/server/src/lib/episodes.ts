import { ownedBy, memoryOwner, soleTranscriptUser } from './memory-owner.js';
/**
 * 情景记忆层（Episodic Memory）：按对话沉淀滚动摘要与交付物索引，支持跨会话 recall_history。
 *
 * 解决工作记忆（单对话 context）与语义记忆（≤500字抽象卡片）之间的断层：
 * 当用户在新对话问「上周我们做的那份方案第三点改一下」时，Bot 可以检索历史对话摘要与产出文件路径。
 */
import { and, asc, desc, eq, gte, inArray, ne } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { newId } from './id.js';
import { redactSecrets, searchMemories, type MemoryRow } from './memory.js';
import { computeEmbedding } from './memory-embed.js';

const MAX_EPISODE_SUMMARY = 1200;
/** 每个命中的对话最多附几句原文、每句多长 */
const MAX_EXCERPTS = 3;
const MAX_EXCERPT_LEN = 300;

/** 轻量召回候选：只读近期摘要，不加载原始消息或计算向量。 */
export async function listRecentEpisodes(botId: string, limit = 20, ownerUserId?: string | null, excludeConversationId?: string) {
  return db
    .select({
      id: schema.conversationEpisodes.id,
      conversationId: schema.conversationEpisodes.conversationId,
      title: schema.conversationEpisodes.title,
      summary: schema.conversationEpisodes.summary,
      updatedAt: schema.conversationEpisodes.updatedAt,
    })
    .from(schema.conversationEpisodes)
    .where(and(
      eq(schema.conversationEpisodes.botId, botId),
      ownedBy(schema.conversationEpisodes.ownerUserId, ownerUserId),
      // 当前对话的完整历史本来就在上下文里，它自己的摘要只会更旧、更容易拼错
      ...(excludeConversationId ? [ne(schema.conversationEpisodes.conversationId, excludeConversationId)] : []),
    ))
    .orderBy(desc(schema.conversationEpisodes.updatedAt))
    .limit(limit);
}

function extractText(c: any): string {
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c
    .map((p: any) => (p?.type === 'text' ? String(p.text ?? '') : p?.type === 'file' ? `[文件 ${p.filename ?? ''}]` : ''))
    .filter(Boolean)
    .join('\n');
}

/** 零 LLM 成本的确定性情景摘要构造（在尚未触发 contextSummary 压缩时也能自动沉淀情景索引） */
export function buildQuickEpisodeSummary(
  messages: { role: string; content: any }[],
  deliverables: string[] = [],
): { summary: string; keywords: string } {
  const texts = messages
    .map((m) => ({ role: m.role, text: extractText(m.content?.content ?? m.content).replace(/\s+/g, ' ').trim() }))
    .filter((m) => m.text && (m.role === 'user' || m.role === 'assistant'));
  const userMsgs = texts.filter((m) => m.role === 'user').map((m) => m.text);
  // 回复要和它回答的那条用户消息配成对：复盘可能发生在一轮进行中（最新的问题还没有回复），不能把新问题和旧答案拼在一起
  const lastUser = texts.findLastIndex((m) => m.role === 'user');
  const replyTo = (userIdx: number) => texts.slice(userIdx + 1).findLast((m) => m.role === 'assistant')?.text;
  const lastAnswered = texts.findLastIndex((m, i) => m.role === 'user' && replyTo(i) !== undefined);

  const parts: string[] = [];
  if (userMsgs.length) {
    parts.push(`用户需求：${userMsgs[0].slice(0, 260)}`);
    if (userMsgs.length > 1) parts.push(`后续补充：${userMsgs[userMsgs.length - 1].slice(0, 200)}`);
  }
  if (lastUser >= 0 && lastAnswered === lastUser) {
    parts.push(`结论/进展：${replyTo(lastUser)!.slice(0, 420)}`);
  } else if (lastUser >= 0) {
    parts.push('结论/进展：（最新的要求正在处理，尚未回复）');
    if (lastAnswered >= 0) parts.push(`上一轮（针对「${texts[lastAnswered].text.slice(0, 60)}」）的结论：${replyTo(lastAnswered)!.slice(0, 300)}`);
  }
  if (deliverables.length) {
    parts.push(`产出物：${deliverables.slice(0, 8).join('、')}`);
  }
  const summary = redactSecrets(parts.join('\n')).slice(0, MAX_EPISODE_SUMMARY);
  const keywords = redactSecrets([...userMsgs.slice(0, 3), ...deliverables].join(' ')).slice(0, 400);
  return { summary, keywords };
}

/** 写入或更新某次对话的情景记忆（每次上下文压缩或复盘时调用） */
export async function recordEpisodeForConversation(
  conversationId: string,
  botId: string,
  summaryOverride?: string | null,
): Promise<string | null> {
  const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, conversationId)).limit(1);
  if (!conv || conv.kind === 'thread') return null;

  const [[botRow], msgs, arts] = await Promise.all([
    db.select({ teamId: schema.bots.teamId }).from(schema.bots).where(eq(schema.bots.id, botId)).limit(1),
    db.select().from(schema.messages).where(eq(schema.messages.conversationId, conversationId)).orderBy(asc(schema.messages.seq)),
    db.select({ title: schema.artifacts.title, path: schema.artifacts.path, kind: schema.artifacts.kind }).from(schema.artifacts).where(eq(schema.artifacts.conversationId, conversationId)),
  ]);
  if (!botRow || !msgs.length) return null;

  const ownerUserId = soleTranscriptUser(msgs);
  const deliverables = arts.map((a) => (a.path ? `${a.title} (${a.path})` : `${a.title} [${a.kind}]`)).slice(0, 12);
  const quick = buildQuickEpisodeSummary(msgs, deliverables);
  const summary = redactSecrets((summaryOverride?.trim() || quick.summary).slice(0, MAX_EPISODE_SUMMARY));
  if (!summary) return null;

  const title = (conv.title?.trim() || quick.keywords.slice(0, 40) || '历史对话').slice(0, 80);
  const lastMessageAt = msgs[msgs.length - 1]?.createdAt ?? new Date();
  const keywords = quick.keywords;

  const [existing] = await db
    .select({ id: schema.conversationEpisodes.id })
    .from(schema.conversationEpisodes)
    .where(and(eq(schema.conversationEpisodes.conversationId, conversationId), eq(schema.conversationEpisodes.botId, botId)))
    .limit(1);

  let episodeId: string;
  if (existing) {
    episodeId = existing.id;
    await db
      .update(schema.conversationEpisodes)
      .set({
        ownerUserId,
        title,
        summary,
        deliverables,
        keywords,
        messageCount: msgs.length,
        lastMessageAt,
        updatedAt: new Date(),
      })
      .where(eq(schema.conversationEpisodes.id, existing.id));
  } else {
    episodeId = newId('ep');
    await db.insert(schema.conversationEpisodes).values({
      id: episodeId,
      teamId: botRow.teamId,
      ownerUserId,
      botId,
      conversationId,
      title,
      summary,
      deliverables,
      keywords,
      messageCount: msgs.length,
      lastMessageAt,
    });
  }

  void computeEmbedding(botRow.teamId, `${title}\n${summary}\n${deliverables.join(' ')}`)
    .then(async (vec) => {
      if (vec) await db.update(schema.conversationEpisodes).set({ embedding: vec }).where(eq(schema.conversationEpisodes.id, episodeId));
    })
    .catch(() => {});

  return episodeId;
}

export interface EpisodeSearchResult {
  conversationId: string;
  botId: string;
  title: string;
  summary: string;
  deliverables: string[];
  date: string;
  messageCount: number;
  /** 对话原文里和查询最相关的几句（摘要只截首尾，中间定下的细节靠这里带出来） */
  excerpts?: string[];
}

/**
 * 从一段对话的原文里挑出和查询最相关的几句。
 * 为什么需要：摘要只取首条、末条用户消息和末条回复，中间那轮定下的细节（「第三点每篇预算 800 元」）不在摘要里；
 * 检索又会用关键词命中这段对话，模型只看到摘要就会笃定地说「当时没定过」。
 * 已经在摘要里的句子不重复给。
 */
export function pickExcerpts(messages: { role: string; content: any }[], query: string, summary = ''): string[] {
  const inSummary = summary.replace(/\s+/g, '');
  const seen = new Set<string>();
  const rows: MemoryRow[] = [];
  for (const m of messages) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const who = m.role === 'user' ? '用户' : '助理';
    const text = extractText(m.content?.content ?? m.content);
    for (const raw of text.split(/\n+|(?<=[。！？；;!?])/)) {
      const line = raw.replace(/\s+/g, ' ').trim();
      const key = line.replace(/\s+/g, '');
      if (line.length < 6 || seen.has(key) || inSummary.includes(key)) continue;
      seen.add(key);
      rows.push({ id: String(rows.length), content: `${who}：${line.slice(0, MAX_EXCERPT_LEN)}` });
    }
  }
  if (!rows.length || !query.trim()) return [];
  // 按对话里的先后顺序给出，读起来连贯
  return searchMemories(rows, query, MAX_EXCERPTS)
    .sort((a, b) => Number(a.id) - Number(b.id))
    .map((r) => redactSecrets(r.content));
}

/** 跨会话情景检索：供 recall_history 工具使用，支持关键词/语义混合匹配与时间范围过滤 */
export async function searchEpisodes(
  botId: string,
  teamId: string,
  opts: { query?: string; days?: number; limit?: number; allBots?: boolean; excludeConversationId?: string; ownerUserId?: string | null; conversationId?: string; runId?: string },
): Promise<EpisodeSearchResult[]> {
  const ownerUserId = await memoryOwner({ teamId, ...opts });
  const days = Math.max(1, Math.min(365, opts.days ?? 90));
  const since = new Date(Date.now() - days * 86_400_000);
  const limit = Math.max(1, Math.min(10, opts.limit ?? 5));

  const conds = [ownedBy(schema.conversationEpisodes.ownerUserId, ownerUserId), eq(schema.conversationEpisodes.teamId, teamId), gte(schema.conversationEpisodes.lastMessageAt, since)];
  if (!opts.allBots) conds.push(eq(schema.conversationEpisodes.botId, botId));

  const [rows, queryEmbedding] = await Promise.all([
    db
      .select()
      .from(schema.conversationEpisodes)
      .where(and(...conds))
      .orderBy(desc(schema.conversationEpisodes.lastMessageAt))
      .limit(200),
    opts.query?.trim() ? computeEmbedding(teamId, opts.query) : Promise.resolve(null),
  ]);

  const filtered = opts.excludeConversationId ? rows.filter((r) => r.conversationId !== opts.excludeConversationId) : rows;
  if (!filtered.length) return [];

  let picked = filtered;
  if (opts.query?.trim()) {
    const asRows: (MemoryRow & { ep: (typeof filtered)[number] })[] = filtered.map((ep) => ({
      id: ep.id,
      title: ep.title,
      content: `${ep.summary}\n${ep.deliverables.join(' ')}\n${ep.keywords}`,
      updatedAt: ep.lastMessageAt,
      embedding: ep.embedding,
      ep,
    }));
    picked = searchMemories(asRows, opts.query, limit, queryEmbedding).map((x) => x.ep);
  } else {
    picked = filtered.slice(0, limit);
  }

  // 带查询时，附上命中对话里最相关的原文
  const excerpts = new Map<string, string[]>();
  if (opts.query?.trim() && picked.length) {
    const msgs = await db
      .select({ conversationId: schema.messages.conversationId, role: schema.messages.role, content: schema.messages.content })
      .from(schema.messages)
      .where(inArray(schema.messages.conversationId, picked.map((ep) => ep.conversationId)))
      .orderBy(asc(schema.messages.seq))
      .limit(3000)
      .catch(() => []);
    for (const ep of picked) {
      const found = pickExcerpts(msgs.filter((m) => m.conversationId === ep.conversationId), opts.query, ep.summary);
      if (found.length) excerpts.set(ep.conversationId, found);
    }
  }

  return picked.map((ep) => ({
    conversationId: ep.conversationId,
    botId: ep.botId,
    title: ep.title,
    summary: ep.summary,
    deliverables: ep.deliverables,
    date: ep.lastMessageAt.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }),
    messageCount: ep.messageCount,
    ...(excerpts.has(ep.conversationId) ? { excerpts: excerpts.get(ep.conversationId) } : {}),
  }));
}
