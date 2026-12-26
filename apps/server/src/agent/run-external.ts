import { and, desc, eq, sql } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import type { ConversationOverride } from '../db/schema.js';
import { registerFile } from '../lib/artifacts.js';
import { audit } from '../lib/audit.js';
import { buildPortableHandoff, shouldRolloverGroupSession } from '../lib/context-handoff.js';
import { groupPromptForAgent } from '../lib/groups.js';
import { newId } from '../lib/id.js';
import { stripNul } from '../lib/strip-nul.js';
import { normalizeUsage } from '../lib/usage.js';
import { appendMessages } from '../queue/index.js';
import { engineLabel } from './adapters/types.js';
import type { RunContext } from './approval.js';
import { attachmentsOf } from './attachments.js';
import { ensureStructuralCheckpoint } from './context.js';
import { runExternalAgent } from './external.js';
import { toolTitle } from './tool-names.js';

/** 群聊里给 Bot 的说明：成员、怎么接力 */
export function groupContext(
  conv: typeof schema.conversations.$inferSelect,
  members: (typeof schema.bots.$inferSelect)[],
  selfId: string,
) {
  const others = members.filter((m) => m.id !== selfId);
  const coordinator = members[0];
  const isCoordinator = coordinator?.id === selfId;
  return [
    `## 群聊「${conv.title}」`,
    `你和以下成员在同一个群聊里协作（用户也在）：`,
    ...others.map((m) => `- ${m.name}${m.role ? `：${m.role.replace(/\s+/g, ' ').slice(0, 80)}` : ''}`),
    '规则：别人发言以「[名字]：」开头；用户用 @名字 点名谁回答。只回答自己负责的部分，不要重复别人说过的内容，保持简洁。',
    others.length
      ? '分工方式：可以拆开同时做的，用 ask_members 并行分派（结果会自动汇总回来）；只需要某一个人接着做的，用 handoff 交给他。都不需要时自己回答，不要为了交接而交接。'
      : '',
    '用 board_update 维护群聊看板：多人协作开始时写当期目标和分工，完成关键阶段或交付文件后及时把最新状态写回任务和备注（不要让看板停留在过时状态）；看板和共享产出所有成员都能看到。',
    isCoordinator
      ? '产线项目设定自动维护（你作为协调者主责）：成员技能、保险箱凭据名和共享目录文件已由系统自动实时感知，无需手抄；只需把人为约定的共享工作目录（workdir）、实测过的脚本/API 调用注意事项（capabilities）以及用户拍板的长期 SOP/规范（sop）用 board_update 的 project 字段增量沉淀下来（保留已有有效条目，不放单期进度）。'
      : '产线项目设定（跨期共享）：成员技能、保险箱凭据名和目录文件已由系统自动感知；project 一般由协调者维护，但当你亲手建好共享目录或验证了新的脚本/API 注意事项时，也可以用 board_update 的 project 字段补充对应字段（保留已有有效内容）。',
    '记忆优先级：本群的「产线项目设定」「实时环境与能力」与群看板优先于你的个人长期记忆；个人记忆仅用于了解用户跨群通用偏好。本群的工作目录、SOP 和期次进展请用 board_update 维护，不要用 remember 写进个人长期记忆（以免污染单聊和其他群）。',
    '重要：协作对象已经是本群成员时，必须用 handoff（顺序交接，对方直接在群里发言让用户可见）或 ask_members（并行派发并自动同步看板），不要对本群成员用私聊委派 delegate_task。',
  ]
    .filter(Boolean)
    .join('\n');
}

export interface ExternalEngineRunParams {
  ctx: RunContext;
  runId: string;
  conversationId: string;
  activeBot: typeof schema.bots.$inferSelect;
  conv: typeof schema.conversations.$inferSelect | undefined;
  group: boolean;
  override: ConversationOverride | null | undefined;
  members: (typeof schema.bots.$inferSelect)[];
  names: Map<string, string>;
  boardText: string;
  team: string;
  history: (typeof schema.messages.$inferSelect)[];
  memories: Parameters<typeof runExternalAgent>[1]['memories'];
  teamMemories: Parameters<typeof runExternalAgent>[1]['teamMemories'];
  userProfile: Parameters<typeof runExternalAgent>[1]['userProfile'];
  queryEmbedding: Parameters<typeof runExternalAgent>[1]['queryEmbedding'];
  skills: Parameters<typeof runExternalAgent>[1]['skills'];
}

/** 本机 Agent 引擎（Codex / Claude Code / Antigravity / ACP）的完整单轮执行与落库 */
export async function executeExternalEngineRun(p: ExternalEngineRunParams): Promise<void> {
  const { ctx, runId, conversationId, activeBot, conv, group, override, members, names, boardText, team, history, memories, teamMemories, userProfile, queryEmbedding, skills } = p;
  const lastUser = [...history].reverse().find((m) => m.role === 'user');
  const c = (lastUser?.content as any)?.content;
  // 群聊：把它上次发言之后群里的内容作为任务；每个成员按引擎隔离会话，避免切换引擎时把旧引擎的 sessionId 传给新 CLI
  const sessions = conv?.agentSessions ?? {};
  const engineKey = group ? `${activeBot.id}:${activeBot.engine}` : `engine:${activeBot.engine}`;
  // 旧的 agentSessionId / 无引擎后缀的键已由迁移 0026 归入对应引擎，这里不再回退，避免跨引擎误用
  let sessionId: string | null = sessions[engineKey] ?? null;

  // 先计算/加载共享结构化检查点，后续交接摘要与群聊增量只扫描 checkpoint 之后的消息，避免重复注入
  const checkpoint = conv
    ? await ensureStructuralCheckpoint(conv, history, names).catch(() => ({ summary: conv.contextSummary ?? null, seq: conv.contextSummarySeq ?? 0 }))
    : { summary: null, seq: 0 };
  const recentHistory = checkpoint.seq > 0 ? history.filter((r) => r.seq > checkpoint.seq) : history;
  const checkpointBlock = checkpoint.summary
    ? `\n\n## 会话阶段检查点（已压缩至 seq ${checkpoint.seq}）\n${checkpoint.summary}`
    : '';

  // 如果没有可续接的本机 CLI 会话（例如中途切换了引擎），或刚从其他引擎切回来，仅对检查点之后的增量生成便携式交接摘要
  let priorRecap = '';
  if (group && sessionId) {
    // 群聊长会话防膨胀：上轮输入 token 超过阈值时自动滚动重开 CLI 会话，靠看板 + 检查点 + 增量摘要无缝续接
    const [lastSucceeded] = await db
      .select({ inputTokens: schema.runs.inputTokens })
      .from(schema.runs)
      .where(
        and(
          eq(schema.runs.conversationId, conversationId),
          eq(schema.runs.botId, activeBot.id),
          eq(schema.runs.status, 'succeeded'),
        ),
      )
      .orderBy(desc(schema.runs.createdAt))
      .limit(1);
    if (shouldRolloverGroupSession(lastSucceeded?.inputTokens)) {
      console.log(
        `[agent] ${activeBot.name}：群聊 CLI 会话上轮输入 ${((lastSucceeded!.inputTokens ?? 0) / 1e6).toFixed(2)}M tokens，自动滚动开新会话并注入摘要`,
      );
      sessionId = null;
      await db
        .update(schema.conversations)
        .set({ agentSessions: sql`${schema.conversations.agentSessions} - ${engineKey}::text` })
        .where(eq(schema.conversations.id, conversationId));
      priorRecap = buildPortableHandoff(recentHistory, {
        botName: activeBot.name,
        authorNames: names,
        fromLabel: '群聊长会话自动压缩续接',
        beforeSeq: lastUser?.seq,
      });
    }
  } else if (!group && lastUser) {
    if (!sessionId) {
      priorRecap = buildPortableHandoff(recentHistory, {
        botName: activeBot.name,
        fromLabel: override?.handoffFromLabel,
        beforeSeq: lastUser.seq,
      });
    } else if (override?.handoffFromSeq && override.handoffFromSeq < lastUser.seq) {
      // 切回之前用过的本机引擎时，把中间其他引擎产生的增量对话交接给它
      priorRecap = buildPortableHandoff(recentHistory, {
        botName: activeBot.name,
        fromLabel: override.handoffFromLabel,
        afterSeq: override.handoffFromSeq,
        beforeSeq: lastUser.seq,
      });
    }
  }

  const rawPrompt = typeof c === 'string' ? c : (c ?? []).map((part: any) => part.text ?? '').join('');
  const lastSpokenSeq = group
    ? ([...history].reverse().find((m) => m.role === 'assistant' && m.authorBotId === activeBot.id)?.seq ?? 0)
    : 0;
  // 群里某成员若长时间未发言（lastSpokenSeq < checkpoint.seq），即使它已有旧 CLI session，
  // 也要补注一次 checkpointBlock，避免 recentHistory 截断后出现 lastSpokenSeq..checkpoint.seq 的上下文断层
  const needsCheckpointForResume = Boolean(group && checkpoint.seq > 0 && lastSpokenSeq < checkpoint.seq);
  const prompt = group
    ? `${groupContext(conv!, members, activeBot.id)}\n\n${boardText}\n\n## 群聊新消息\n${groupPromptForAgent(recentHistory, activeBot.id, names)}`
    : boardText
      ? `${boardText}\n\n## 当前子任务\n${rawPrompt}`
      : rawPrompt;
  let persistChain = Promise.resolve();
  const enqueuePersist = (batch: { role: 'assistant' | 'tool'; content: any[] }[]) => {
    if (!batch.length) return;
    persistChain = persistChain.then(() =>
      appendMessages(
        conversationId,
        batch.map((m) => ({ id: newId('msg'), conversationId, runId, role: m.role, authorBotId: activeBot.id, content: stripNul(m) as any })),
      ),
    ).catch((err: any) => {
      console.error('[run-external] 增量持久化步骤失败', err?.message ?? err);
    });
  };
  const callAgent = (sid: string | null, recap: string) =>
    runExternalAgent(ctx, {
      prompt: `${team}${!sid || needsCheckpointForResume ? checkpointBlock : ''}${recap}\n\n## 当前请求\n${prompt}`,
      attachments: attachmentsOf(c),
      sessionId: sid,
      sessionKey: engineKey,
      memories,
      teamMemories,
      userProfile,
      queryEmbedding,
      skills,
      onStepPersist: enqueuePersist,
    });
  let r = await callAgent(sessionId, priorRecap);
  if (r.staleSession) {
    // 续接的会话在 CLI 里已不存在（文件被删、ID 来自别的引擎……）：丢弃它，用上下文交接摘要重开一个新会话
    console.warn(`[agent] ${activeBot.name}：会话 ${sessionId} 无法续接，改开新会话`);
    await db
      .update(schema.conversations)
      .set({ agentSessions: sql`${schema.conversations.agentSessions} - ${engineKey}::text` })
      .where(eq(schema.conversations.id, conversationId));
    const recap = lastUser
      ? buildPortableHandoff(recentHistory, {
          botName: activeBot.name,
          ...(group ? { authorNames: names } : {}),
          fromLabel: override?.handoffFromLabel,
          beforeSeq: lastUser.seq,
        })
      : '';
    r = await callAgent(null, recap);
  }
  await persistChain;
  const remaining = r.messages.slice('persistedCount' in r && typeof r.persistedCount === 'number' ? r.persistedCount : 0);
  if (remaining.length) {
    await appendMessages(
      conversationId,
      remaining.map((m) => ({ id: newId('msg'), conversationId, runId, role: m.role, authorBotId: activeBot.id, content: stripNul(m) as any })),
    );
  }
  await db.update(schema.runs).set({ usage: r.usage as any, ...normalizeUsage(r.usage) }).where(eq(schema.runs.id, runId));
  const results = new Map<string, boolean>();
  for (const m of r.messages) for (const part of m.content) if (part.type === 'tool-result') results.set(part.toolCallId, part.output?.type === 'error-text');
  for (const m of r.messages)
    for (const part of m.content) {
      if (part.type !== 'tool-call' || results.get(part.toolCallId)) continue;
      const inp = part.input as any;
      const paths: string[] = part.toolName === 'edit_files' ? (inp?.changes ?? []).filter((ch: any) => ch.kind !== 'delete').map((ch: any) => ch.path) : ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(part.toolName) && inp?.file_path ? [inp.file_path] : [];
      for (const fp of paths) await registerFile(activeBot, conversationId, fp, undefined, false, undefined, 'deliverable').catch(() => {});
    }
  for (const m of r.messages)
    for (const part of m.content)
      if (part.type === 'tool-call')
        await audit({
          teamId: activeBot.teamId,
          actor: { type: 'bot', id: activeBot.id, name: activeBot.name },
          action: 'tool.call',
          target: { type: 'conversation', id: conversationId },
          summary: `${toolTitle(part.toolName)}（${engineLabel(activeBot.engine)}）`,
          detail: { tool: part.toolName, runId, input: part.input },
          status: results.get(part.toolCallId) ? 'error' : 'ok',
        });
  if (r.failure) throw new Error(r.failure);
}
