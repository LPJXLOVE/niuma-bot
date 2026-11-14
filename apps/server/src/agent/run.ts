import { stepCountIs, streamText, type ModelMessage, type ToolSet } from 'ai';
import { asc, desc, eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { publish } from '../lib/events.js';
import { newId } from '../lib/id.js';
import { redis } from '../lib/redis.js';
import { getModelForBot } from '../models/registry.js';
import { cancelKey, deliveryQueue, nextSeq, startRun } from '../queue/index.js';
import { decide, requestApproval, type RunContext } from './approval.js';
import { STABLE_PROMPT, buildTaskContext } from './prompt.js';
import { supportsImagesInToolResults } from '../models/registry.js';
import { memoryTools, pageTools, reviewTools, routineTools, sandboxTools, skillSaveTools, skillTools, teamTools, vaultTools } from './tools/builtin.js';
import { registerFile } from '../lib/artifacts.js';
import { addUserNames, afterGroupRun, completeFanoutTask, dispatchFanout, groupHistoryFor, groupMembers, groupPromptForAgent, markOrigin, renderBoard, requestHandoff, updateBoard } from '../lib/groups.js';
import { tool } from 'ai';
import { z } from 'zod';
import { scrub, sensitiveStrings } from '../lib/vault.js';
import { audit } from '../lib/audit.js';
import { normalizeUsage } from '../lib/usage.js';
import { toolTitle } from './tool-names.js';
import { initialGroups, toolsUsedIn, withToolLoading } from './toolsets.js';
import { connectMcpServers } from './tools/mcp.js';
import { sandboxCall } from '../sandbox/index.js';
import { flushReflections, scheduleReflection } from '../lib/reflect.js';
import { runExternalAgent } from './external.js';
import { attachmentsOf, copyToSandbox, resolveForModel } from './attachments.js';
import { fitContext } from './context.js';
import { getSlots, waitingKey } from '../lib/slots.js';
import { fullReply, notify, publishTeam, summarizeReply } from '../lib/notify.js';

/** 给前端展示用：去掉截图 base64 等大字段 */
function slim(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value ?? null, (k, v) => (k === 'base64' ? '[image]' : typeof v === 'string' && v.length > 20_000 ? v.slice(0, 20_000) + '…' : v)),
  );
}

/** 给工具加上审批、取消检查，并把输出里的凭据明文抹掉 */
function guardTools(ctx: RunContext, tools: ToolSet, needles: string[]): ToolSet {
  const out: ToolSet = {};
  // 最近一次页面快照里元素编号 → 文字，用于判断点的是不是“付款 / 删除”这类按钮
  const labels = new Map<string, string>();
  const learn = (r: any) => {
    const list = r?.interactiveElements;
    if (typeof list !== 'string') return;
    labels.clear();
    for (const line of list.split('\n')) {
      const m = line.match(/^\[([\d.]+)\] \S+ "(.*?)"/);
      if (m) labels.set(m[1], m[2]);
    }
  };
  for (const [name, t] of Object.entries(tools)) {
    const orig = (t as any).execute;
    if (!orig) {
      out[name] = t;
      continue;
    }
    const record = (status: 'ok' | 'error' | 'denied', input: unknown, extra?: unknown, decision?: { action: string; reason: string }) =>
      audit({
        teamId: ctx.bot.teamId,
        actor: { type: 'bot', id: ctx.bot.id, name: ctx.bot.name },
        action: 'tool.call',
        target: { type: 'conversation', id: ctx.conversationId },
        summary: `${toolTitle(name)}${status === 'denied' ? '（未获批准）' : status === 'error' ? '（失败）' : ''}`,
        detail: { tool: name, runId: ctx.runId, input: scrub(input, needles), ...(extra ? { error: extra } : {}), ...(decision ? { approval: decision.action === 'allow' ? `自动放行：${decision.reason}` : `经用户批准（${decision.reason}）` } : {}) },
        status,
      });
    out[name] = {
      ...t,
      execute: async (input: unknown, opts: any) => {
        if (ctx.abortSignal?.aborted) throw new Error('任务已被用户停止');
        const decision = decide(ctx.bot, name, input, labels);
        if (decision.action === 'ask') {
          // 请用户接管：先把实时画面切到这个 Bot 的页面
          if (name === 'request_human_takeover') await sandboxCall(ctx.userId, '/browser', { action: 'wake', owner: ctx.bot.id }, 30_000).catch(() => {});
          const status = await requestApproval(ctx, name, input, decision.reason);
          // 用户点了“停止”时，审批会被自动拒绝；这里直接中止，不再让模型继续下一步
          if (await redis.get(cancelKey(ctx.runId))) {
            ctx.abort?.();
            throw new Error('任务已被用户停止');
          }
          if (status !== 'approved') {
            await record('denied', input);
            if (name === 'request_human_takeover') return { done: false, message: status === 'expired' ? '用户长时间没有接管，已超时。' : '用户取消了接管。请换个方案或告诉用户需要什么。' };
            return { denied: true, message: status === 'expired' ? '审批超时，操作未执行' : '用户拒绝了这个操作，未执行。请换个方案或询问用户。' };
          }
        }
        try {
          const result = scrub(await orig(input, opts), needles);
          learn(result);
          await record(result && typeof result === 'object' && 'error' in (result as any) ? 'error' : 'ok', input, undefined, decision);
          // 产出的文件登记到「成果」
          const r = result as any;
          if (r && !r.error && !r.denied) {
            if (name === 'write_file' && r.path) await registerFile(ctx.bot, ctx.conversationId, r.path, r.bytes).catch(() => {});
            if (name === 'browser_screenshot' && r.path) await registerFile(ctx.bot, ctx.conversationId, r.path).catch(() => {});
            if (name === 'browser_download' && r.path) await registerFile(ctx.bot, ctx.conversationId, r.path, r.size).catch(() => {});
          }
          return result;
        } catch (e: any) {
          await record('error', input, scrub(String(e?.message ?? e), needles));
          throw e;
        }
      },
    } as any;
  }
  return out;
}

export async function executeRun(runId: string) {
  const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));
  if (!run || run.status === 'cancelled') return;
  const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, run.botId));
  const conversationId = run.conversationId;

  const abort = new AbortController();
  // 云电脑按团队隔离：sandbox 的 key 就是团队 ID
  const userId = bot?.teamId ?? 'default';
  const ctx: RunContext = { runId, conversationId, bot, userId, abortSignal: abort.signal, abort: () => abort.abort() };
  // 运行名额：等待审批时让出，结束等待后拿回
  const slots = getSlots();
  let holding = false;
  if (slots) {
    await slots.acquire();
    holding = true;
  }
  const cancelPoll = setInterval(async () => {
    const [cancelled, waiting] = await redis.mget(cancelKey(runId), waitingKey(runId));
    if (cancelled) abort.abort();
    if (!slots) return;
    if (waiting && holding) {
      slots.release();
      holding = false;
    } else if (!waiting && !holding) {
      slots.forceAcquire();
      holding = true;
    }
  }, 1000);

  await db.update(schema.runs).set({ status: 'running' }).where(eq(schema.runs.id, runId));
  await publish(conversationId, { type: 'run-start', runId, botId: run.botId });
  const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, conversationId));
  const group = conv?.kind === 'group';
  const members = group ? await groupMembers(conv) : [];
  const names = new Map(members.map((m) => [m.id, m.name]));
  if (group) await addUserNames(names, conv!.id);
  const boardText = group ? await renderBoard(conv!, names).catch(() => '') : '';
  if (bot) await publishTeam(bot.teamId, { type: 'bots-changed' });

  // 本机 Agent 自己管理 MCP；只有模型引擎需要我们连接
  const mcp = await connectMcpServers(bot && bot.engine === 'model' ? bot.mcpServers : []);
  let status: 'succeeded' | 'failed' | 'cancelled' = 'succeeded';
  let error: string | undefined;

  try {
    if (!bot) throw new Error('Bot 已被删除');

    // 上次在别的对话里学到的东西，这次就要用上：先把还没复盘的对话复盘完
    if (run.trigger === 'user' || run.trigger === 'group') await flushReflections(bot.id, conversationId).catch((e) => console.error('[reflect]', e?.message ?? e));
    const [history, memories, skills] = await Promise.all([
      db.select().from(schema.messages).where(eq(schema.messages.conversationId, conversationId)).orderBy(asc(schema.messages.seq)),
      // 最近更新的在前，最多 60 条（太多会让每次请求都变贵，也更容易互相矛盾）
      db.select().from(schema.memories).where(eq(schema.memories.botId, bot.id)).orderBy(desc(schema.memories.updatedAt)).limit(60),
      db.select().from(schema.skills).where(eq(schema.skills.botId, bot.id)),
    ]);

    // ---------- 本机 Agent 引擎（Codex / Claude Code） ----------
    if (bot.engine !== 'model') {
      const lastUser = [...history].reverse().find((m) => m.role === 'user');
      const c = (lastUser?.content as any)?.content;
      // 群聊：把它上次发言之后群里的内容作为任务；每个成员有自己的会话
      const prompt = group
        ? `${groupContext(conv!, members, bot.id)}\n\n${boardText}\n\n## 群聊新消息\n${groupPromptForAgent(history, bot.id, names)}`
        : typeof c === 'string'
          ? c
          : (c ?? []).map((p: any) => p.text ?? '').join('');
      const r = await runExternalAgent(ctx, {
        prompt,
        attachments: attachmentsOf(c),
        sessionId: group ? (conv!.agentSessions?.[bot.id] ?? null) : (conv?.agentSessionId ?? null),
        sessionKey: group ? bot.id : undefined,
        memories,
        skills,
      });
      let seq = await nextSeq(conversationId);
      if (r.messages.length) {
        await db.insert(schema.messages).values(r.messages.map((m) => ({ id: newId('msg'), conversationId, runId, role: m.role, authorBotId: bot.id, content: m as any, seq: seq++ })));
      }
      await db.update(schema.runs).set({ usage: r.usage as any, ...normalizeUsage(r.usage) }).where(eq(schema.runs.id, runId));
      const results = new Map<string, boolean>();
      for (const m of r.messages) for (const p of m.content) if (p.type === 'tool-result') results.set(p.toolCallId, p.output?.type === 'error-text');
      for (const m of r.messages)
        for (const p of m.content) {
          if (p.type !== 'tool-call' || results.get(p.toolCallId)) continue;
          const inp = p.input as any;
          const paths: string[] = p.toolName === 'edit_files' ? (inp?.changes ?? []).filter((c: any) => c.kind !== 'delete').map((c: any) => c.path) : ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(p.toolName) && inp?.file_path ? [inp.file_path] : [];
          for (const fp of paths) await registerFile(bot, conversationId, fp).catch(() => {});
        }
      for (const m of r.messages)
        for (const p of m.content)
          if (p.type === 'tool-call')
            await audit({
              teamId: bot.teamId,
              actor: { type: 'bot', id: bot.id, name: bot.name },
              action: 'tool.call',
              target: { type: 'conversation', id: conversationId },
              summary: `${toolTitle(p.toolName)}（${bot.engine === 'codex' ? 'Codex' : 'Claude Code'}）`,
              detail: { tool: p.toolName, runId, input: p.input },
              status: results.get(p.toolCallId) ? 'error' : 'ok',
            });
      if (r.failure) throw new Error(r.failure);
      return;
    }

    const model = await getModelForBot(bot);
    ctx.imagesInToolResults = supportsImagesInToolResults(model);

    // 本次消息的附件放进云电脑，历史里的附件引用换成真实内容
    const lastUser = [...history].reverse().find((m) => m.role === 'user');
    const newAtts = attachmentsOf((lastUser?.content as any)?.content);
    if (newAtts.length) await copyToSandbox(userId, newAtts);
    const fitted = await fitContext(model, conv!, group ? groupHistoryFor(history, bot.id, names) : history);
    const modelMessages = await resolveForModel(fitted.messages);

    let tools: ToolSet = {
      ...sandboxTools(ctx),
      ...vaultTools(ctx),
      ...pageTools(ctx),
      ...reviewTools(ctx),
      ...memoryTools(ctx),
      ...skillTools(ctx, skills.map((s) => s.name)),
      ...skillSaveTools(ctx),
      // 定时任务自己触发的运行里不给：避免定时任务再去创建定时任务
      ...(run.trigger === 'routine' ? {} : routineTools(ctx)),
      ...teamTools(ctx, run.delegationDepth, (botId, task, fromBot) =>
        startRun({
          botId,
          text: `【来自 ${fromBot} 的委派任务】\n${task}`,
          trigger: 'delegate',
          title: `委派：${task.slice(0, 24)}`,
          parent: { runId, conversationId, botId: bot.id, depth: run.delegationDepth },
        }),
      ),
      ...mcp.tools,
      ...(group ? groupTools(ctx, conv!, members, run) : {}),
    };
    if (bot.enabledTools) {
      const allow = new Set(bot.enabledTools);
      tools = Object.fromEntries(Object.entries(tools).filter(([n]) => allow.has(n) || n.startsWith('mcp__')));
    }
    // 按任务加载工具：浏览器、保险箱、团队协作按需加载（工具定义是每次请求最大的固定开销）
    const lastText = (() => {
      const c = (lastUser?.content as any)?.content;
      return typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n') : '';
    })();
    const loading = withToolLoading(
      tools,
      initialGroups({ text: lastText, usedTools: toolsUsedIn(history as any), isPrimary: bot.isPrimary, trigger: run.trigger }),
    );
    tools = loading.tools;

    const result = streamText({
      model,
      // 固定的提示词在前、每次不同的背景作为第二条系统消息：让工具定义能命中服务商的提示词缓存（见 prompt.ts）
      system: STABLE_PROMPT,
      allowSystemInMessages: true,
      messages: [
        {
          role: 'system',
          content: buildTaskContext({
            bot,
            memories,
            skills,
            mcpErrors: mcp.errors,
            trigger: run.trigger,
            extra: [
              group ? `${groupContext(conv!, members, bot.id)}\n\n${boardText}` : '',
              fitted.summary ? `## 本对话较早部分的摘要（原始消息已省略）\n${fitted.summary}` : '',
            ],
          }),
        },
        ...modelMessages,
      ],
      tools: guardTools(ctx, tools, await sensitiveStrings(bot.teamId)),
      prepareStep: () => ({ activeTools: loading.activeTools() as any }),
      stopWhen: stepCountIs(bot.maxSteps),
      temperature: bot.temperature ?? undefined,
      abortSignal: abort.signal,
      maxRetries: 2,
    });

    for await (const part of result.fullStream) {
      switch (part.type) {
        case 'text-delta':
          await publish(conversationId, { type: 'text-delta', runId, text: part.text });
          break;
        case 'reasoning-delta':
          await publish(conversationId, { type: 'reasoning-delta', runId, text: (part as any).text });
          break;
        case 'tool-call':
          await publish(conversationId, { type: 'tool-call', runId, toolCallId: part.toolCallId, toolName: part.toolName, input: slim(part.input) });
          break;
        case 'tool-result':
          await publish(conversationId, { type: 'tool-result', runId, toolCallId: part.toolCallId, toolName: part.toolName, output: slim(part.output) });
          break;
        case 'tool-error':
          await publish(conversationId, {
            type: 'tool-result',
            runId,
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            output: { error: String((part as any).error?.message ?? (part as any).error) },
            isError: true,
          });
          break;
        case 'error':
          throw (part as any).error;
      }
    }

    const responseMessages = await result.responseMessages;
    let seq = await nextSeq(conversationId);
    if (responseMessages.length) {
      await db.insert(schema.messages).values(
        responseMessages.map((m) => ({ id: newId('msg'), conversationId, runId, role: m.role as 'assistant' | 'tool', authorBotId: bot.id, content: m as any, seq: seq++ })),
      );
    }
    const total = await result.totalUsage;
    // 每一步的用量（分析 token 花在哪一步、哪个工具结果上）
    const steps = (await result.steps).map((st: any) => ({
      in: st.usage?.inputTokens ?? 0,
      cached: st.usage?.inputTokenDetails?.cacheReadTokens ?? 0,
      out: st.usage?.outputTokens ?? 0,
      tools: (st.toolCalls ?? []).map((c: any) => c.toolName),
      resultChars: (st.toolResults ?? []).map((r: any) => JSON.stringify(r.output ?? '').length),
    }));
    await db.update(schema.runs).set({ usage: { ...total, steps } as any, ...normalizeUsage(total) }).where(eq(schema.runs.id, runId));
  } catch (e: any) {
    if (abort.signal.aborted) {
      status = 'cancelled';
      error = '已停止';
    } else {
      status = 'failed';
      error = e?.responseBody ? `${e.message}: ${String(e.responseBody).slice(0, 500)}` : (e?.message ?? String(e));
    }
    // 把失败信息作为助手消息记下来，保证对话可以继续
    await db.insert(schema.messages).values({
      id: newId('msg'),
      conversationId,
      runId,
      authorBotId: run.botId,
      role: 'assistant',
      content: { role: 'assistant', content: `⚠️ 任务${status === 'cancelled' ? '已停止' : `失败：${error}`}` } as any,
      seq: await nextSeq(conversationId),
    });
  } finally {
    clearInterval(cancelPoll);
    if (slots && holding) slots.release();
    await mcp.close();
    await db.update(schema.runs).set({ status, error, finishedAt: new Date() }).where(eq(schema.runs.id, runId));
    await publish(conversationId, { type: 'run-end', runId, status, error });
    if (bot) await publishTeam(bot.teamId, { type: 'bots-changed' });
    if (bot && status === 'cancelled' && run.fanoutId) {
      await completeFanoutTask(run.fanoutId, runId, false, '已被停止', startRun).catch((e) => console.error('[fanout]', e));
    }
    if (bot && status !== 'cancelled') {
      const tail = await db.select().from(schema.messages).where(eq(schema.messages.runId, runId)).orderBy(asc(schema.messages.seq));
      // 委派任务：把结果送回委派方
      if (run.fanoutId) {
        const result = fullReply(tail.filter((m) => m.role === 'assistant').map((m) => m.content));
        await completeFanoutTask(run.fanoutId, runId, status === 'succeeded', status === 'succeeded' ? result : (error ?? '未知错误'), startRun).catch((e) => console.error('[fanout]', e));
      } else if (run.parentConversationId && run.parentBotId) {
        const result = fullReply(tail.filter((m) => m.role === 'assistant').map((m) => m.content));
        await deliveryQueue
          .add(
            'deliver',
            {
              parentBotId: run.parentBotId,
              parentConversationId: run.parentConversationId,
              fromBotId: bot.id,
              fromBotName: bot.name,
              childConversationId: conversationId,
              status,
              result: status === 'succeeded' ? result : `任务失败：${error ?? '未知错误'}`,
              depth: run.delegationDepth,
            },
            { attempts: 40, backoff: { type: 'fixed', delay: 15_000 }, removeOnComplete: 500, removeOnFail: 500 },
          )
          .catch((e) => console.error('[deliver]', e));
      }
      const label = run.trigger === 'routine' ? '定时任务' : run.trigger === 'delegate' ? '委派任务' : '任务';
      // 并行分派的子任务不单独通知（结果会汇总回群里）
      if (!run.fanoutId) await notify({
        botId: bot.id,
        conversationId,
        runId,
        kind: status === 'succeeded' ? 'done' : 'failed',
        title: status === 'succeeded' ? `${label}完成` : `${label}失败`,
        body: status === 'succeeded' ? summarizeReply(tail.filter((m) => m.role === 'assistant').map((m) => m.content)) : (error ?? ''),
      }).catch((e) => console.error('[notify]', e));
    }
    // 对话告一段落后复盘（用户还在继续聊，下一次运行结束时会重新计时）
    if (bot && (run.trigger === 'user' || run.trigger === 'group') && status !== 'cancelled') {
      await scheduleReflection(bot.id, conversationId).catch((e) => console.error('[reflect]', e?.message ?? e));
    }
    if (bot && group) {
      await afterGroupRun(conv!, run, bot, status, startRun).catch((e) => console.error('[group]', e));
    }
    if (bot) {
      const tail = await db.select().from(schema.messages).where(eq(schema.messages.runId, runId)).orderBy(asc(schema.messages.seq));
      const { telegramRunEnded } = await import('../lib/telegram/service.js');
      await telegramRunEnded(conversationId, bot, status, fullReply(tail.filter((m) => m.role === 'assistant').map((m) => m.content)), error).catch((e) => console.error('[telegram]', e));
      const { feishuRunEnded } = await import('../lib/feishu/service.js');
      await feishuRunEnded(conversationId, bot, status, fullReply(tail.filter((m) => m.role === 'assistant').map((m) => m.content)), error).catch((e) => console.error('[feishu]', e));
    }
  }
}

/** 群聊里给 Bot 的说明：成员、怎么接力 */
function groupContext(conv: typeof schema.conversations.$inferSelect, members: (typeof schema.bots.$inferSelect)[], selfId: string) {
  const others = members.filter((m) => m.id !== selfId);
  return [
    `## 群聊「${conv.title}」`,
    `你和以下成员在同一个群聊里协作（用户也在）：`,
    ...others.map((m) => `- ${m.name}${m.role ? `：${m.role.replace(/\s+/g, ' ').slice(0, 80)}` : ''}`),
    '规则：别人发言以「[名字]：」开头；用户用 @名字 点名谁回答。只回答自己负责的部分，不要重复别人说过的内容，保持简洁。',
    others.length
      ? '分工方式：可以拆开同时做的，用 ask_members 并行分派（结果会自动汇总回来）；只需要某一个人接着做的，用 handoff 交给他。都不需要时自己回答，不要为了交接而交接。'
      : '',
    '用 board_update 维护群聊看板：多人协作开始时写目标和分工，完成后写回结果；看板和共享产出所有成员都能看到。',
  ]
    .filter(Boolean)
    .join('\n');
}

/** 群聊专用工具：交接、并行分派、看板 */
function groupTools(ctx: RunContext, conv: typeof schema.conversations.$inferSelect, members: (typeof schema.bots.$inferSelect)[], run: typeof schema.runs.$inferSelect): ToolSet {
  const others = members.filter((m) => m.id !== ctx.bot.id);
  const coordinator = members[0];
  const find = (to: string) => others.find((m) => m.name === to || m.id === to);
  const tools: ToolSet = {
    board_update: tool({
      description: '更新群聊看板（大家共享的工作区）：写目标、加任务、改任务状态和结果、写备注。开始一项多人协作时先写目标和分工，完成后把结果写回任务。',
      inputSchema: z.object({
        goal: z.string().max(500).optional(),
        add: z.array(z.object({ title: z.string().max(200), owner: z.string().optional().describe('负责的成员名字') })).max(10).optional(),
        update: z.array(z.object({ id: z.string(), status: z.enum(['todo', 'doing', 'done', 'blocked']).optional(), result: z.string().max(1000).optional(), owner: z.string().optional() })).max(20).optional(),
        notes: z.string().max(3000).optional().describe('覆盖备注'),
      }),
      execute: async ({ goal, add, update, notes }) => {
        const owner = (n?: string) => (n ? (members.find((m) => m.name === n || m.id === n)?.id ?? null) : null);
        const now = new Date().toISOString();
        const b = await updateBoard(conv.id, (b) => {
          if (goal !== undefined) b.goal = goal;
          if (notes !== undefined) b.notes = notes;
          for (const a of add ?? []) b.tasks.push({ id: Math.random().toString(36).slice(2, 8), title: a.title, owner: owner(a.owner), status: 'todo', updatedAt: now });
          for (const u of update ?? []) {
            const t = b.tasks.find((x) => x.id === u.id);
            if (!t) continue;
            if (u.status) t.status = u.status;
            if (u.result !== undefined) t.result = u.result;
            if (u.owner !== undefined) t.owner = owner(u.owner);
            t.updatedAt = now;
          }
          return b;
        });
        return { ok: true, board: b };
      },
    }),
  };
  if (!others.length) return tools;
  tools.handoff = tool({
    description: `把话头交给群聊里的另一个成员，他会在你发言结束后接着处理（一次只能交给一个人；需要多人同时做时用 ask_members）。可选：${others.map((m) => m.name).join('、')}`,
    inputSchema: z.object({ to: z.string().describe('成员名字'), message: z.string().describe('需要他做什么、已经有了哪些信息') }),
    execute: async ({ to, message }) => {
      if (to === ctx.bot.name || to === ctx.bot.id) return { error: '不能交接给自己。如果这部分该你做，直接做；否则交给其他成员。' };
      const target = find(to);
      if (!target) return { error: `群里没有「${to}」，可选：${others.map((m) => m.name).join('、')}` };
      await requestHandoff(ctx.runId, target.id, message);
      if (ctx.bot.id === coordinator?.id) await markOrigin(conv.id);
      return { ok: true, note: `你发言结束后，${target.name} 会接手${ctx.bot.id === coordinator?.id ? '，他做完后会交回给你汇总' : ''}。请简短收尾，不要再继续做他负责的部分。` };
    },
  });
  tools.ask_members = tool({
    description: `同时给多个成员派子任务（并行执行，各自在子线程里做），全部完成后结果会自动发回群里，你会被唤醒来汇总。适合可以拆开同时做的工作，比如分别调研几家竞品。可选成员：${others.map((m) => m.name).join('、')}`,
    inputSchema: z.object({ tasks: z.array(z.object({ member: z.string(), task: z.string().describe('清楚完整的子任务说明') })).min(1).max(5) }),
    execute: async ({ tasks }) => {
      const resolved = [];
      for (const t of tasks) {
        const m = find(t.member);
        if (!m) return { error: `群里没有「${t.member}」，可选：${others.map((x) => x.name).join('、')}` };
        resolved.push({ botId: m.id, task: t.task });
      }
      const r = await dispatchFanout(conv, ctx.bot, run, resolved, startRun);
      return { ok: true, dispatched: r.threads, note: '它们已经同时开始处理，全部完成后结果会自动发回群里，届时你再汇总。现在先简短告诉用户你的安排，不要等待。' };
    },
  });
  return tools;
}
