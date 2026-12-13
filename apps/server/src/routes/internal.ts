import { timingSafeEqual } from 'node:crypto';
import { cleanMemory, looksSensitive, searchMemories, titleOf, trustFor } from '../lib/memory.js';
import { trashMemory } from '../lib/memory-trash.js';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { newId } from '../lib/id.js';
import { decide, requestApprovalWithNote } from '../agent/approval.js';
import { autoReview, needsReview, privateDataBy, taintedBy } from '../lib/auto-review.js';
import { approvalToken } from '../agent/external.js';
import { resetLoginFailures } from '../lib/auth.js';
import { db, schema } from '../db/index.js';
import { callCloudTool, listCloudTools, runContextFor, toMcpContent } from '../agent/cloud-tools.js';
import { registerFile } from '../lib/artifacts.js';
import { MAX_CLOUD_TRANSFER as MAX_TRANSFER } from '../lib/cloud-delivery.js';
import { audit } from '../lib/audit.js';
import { answersFromValues, describeAnswers, formFromQuestions, questionAdapterFor } from '../lib/question-adapters.js';
import { requestForm } from '../lib/user-forms.js';
import { agentRoot } from '../lib/bot-files.js';
import { defaultAgentCwd } from '../lib/paths.js';
import path from 'node:path';
import type { SandboxOpts } from '../lib/policy.js';

/**
 * 本机 Agent 的工作目录边界：改文件的工具按它判断是否越界；工作目录是默认的暂存目录（data/agents/<botId>）时，
 * 本机命令只要效果不出这个目录就全部放行（2026-11-23 用户同意）。工作目录指向真实项目的 Bot 仍按原来的方式判断。
 */
function localBoundary(bot: typeof schema.bots.$inferSelect): SandboxOpts {
  if (bot.engine === 'model') return {};
  const root = path.resolve(agentRoot(bot));
  return { localRoot: root, localScratch: root === path.resolve(defaultAgentCwd(bot.id)) };
}
import { getSandbox, sandboxCall } from '../sandbox/index.js';

/** 本机 Agent 每次运行有独立的 token（runId 的 HMAC） */
function tokenOk(runId: string, token: string) {
  const expected = Buffer.from(approvalToken(runId));
  const got = Buffer.from(token);
  return expected.length === got.length && timingSafeEqual(expected, got);
}
const auth = z.object({ runId: z.string(), token: z.string() });

/** 给本机 Agent 用的内部接口（不走 ADMIN_TOKEN，用每次运行独立的 token 鉴权） */
export async function internalRoutes(app: FastifyInstance) {
  // 只在测试环境注册：重置登录限流（所有测试来自同一个 IP）
  if (process.env.NODE_ENV === 'test') {
    app.post('/api/internal/test/reset-login-limit', async () => {
      await resetLoginFailures();
      return { ok: true };
    });
    // 立即检查一次 GitHub 触发（不用等 worker 的一分钟）
    // 立即检查一次到点的流水线
    app.post('/api/internal/test/poll-factories', async (req) => {
      const { pollFactories } = await import('../lib/factories.js');
      // 可以假装现在是某个时间（测试定时，不用真的等到点）
      const at = (req.body as any)?.at;
      await pollFactories(at ? Date.parse(at) : Date.now());
      return { ok: true };
    });
    app.post('/api/internal/test/poll-github', async () => {
      const { pollGithubRoutines } = await import('../lib/github-watch.js');
      await pollGithubRoutines();
      return { ok: true };
    });
  }

  /** 本机 Agent 通过 MCP 工具 remember 写入记忆（统一走 memory-service） */
  app.post('/api/internal/memories', async (req, reply) => {
    const b = z.object({
      runId: z.string(),
      token: z.string(),
      content: z.string().trim().min(1).max(2000),
      type: z.enum(['user', 'feedback', 'project', 'reference']).optional(),
      title: z.string().max(100).optional(),
      scope: z.enum(['bot', 'user']).optional(),
      ttlDays: z.number().int().min(1).max(365).optional(),
    }).parse(req.body);
    if (!tokenOk(b.runId, b.token)) return reply.code(401).send({ error: 'bad token' });
    const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, b.runId));
    if (!run || !['running', 'waiting_approval'].includes(run.status)) return reply.code(409).send({ error: '任务已结束' });
    const [bot] = await db.select({ teamId: schema.bots.teamId }).from(schema.bots).where(eq(schema.bots.id, run.botId)).limit(1);
    if (!bot) return reply.code(404).send({ error: 'Bot 不存在' });
    const { rememberMemory } = await import('../lib/memory-service.js');
    return rememberMemory(
      { botId: run.botId, teamId: bot.teamId, conversationId: run.conversationId, runId: run.id, source: 'bot' },
      { content: b.content, type: b.type, title: b.title, scope: b.scope, ttlDays: b.ttlDays },
    );
  });

  /** 本机 Agent 通过 MCP 工具 update_memory 原地更新记忆 */
  app.post('/api/internal/memories/update', async (req, reply) => {
    const b = z.object({
      runId: z.string(),
      token: z.string(),
      id: z.string().min(1),
      content: z.string().trim().min(1).max(2000),
      type: z.enum(['user', 'feedback', 'project', 'reference']).optional(),
      title: z.string().max(100).optional(),
      ttlDays: z.number().int().min(0).max(365).optional(),
    }).parse(req.body);
    if (!tokenOk(b.runId, b.token)) return reply.code(401).send({ error: 'bad token' });
    const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, b.runId));
    if (!run || !['running', 'waiting_approval'].includes(run.status)) return reply.code(409).send({ error: '任务已结束' });
    const [bot] = await db.select({ teamId: schema.bots.teamId }).from(schema.bots).where(eq(schema.bots.id, run.botId)).limit(1);
    if (!bot) return reply.code(404).send({ error: 'Bot 不存在' });
    const { updateMemory } = await import('../lib/memory-service.js');
    return updateMemory(
      { botId: run.botId, teamId: bot.teamId, conversationId: run.conversationId, runId: run.id, source: 'bot' },
      { id: b.id, content: b.content, type: b.type, title: b.title, ttlDays: b.ttlDays },
    );
  });

  /** 本机 Agent 通过 MCP 工具 recall 读取或搜索长期记忆（含用户画像与团队共识） */
  app.post('/api/internal/memories/recall', async (req, reply) => {
    const b = z.object({ runId: z.string(), token: z.string(), ids: z.array(z.string()).max(20).optional(), query: z.string().max(200).optional() }).parse(req.body);
    if (!tokenOk(b.runId, b.token)) return reply.code(401).send({ error: 'bad token' });
    const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, b.runId));
    if (!run || !['running', 'waiting_approval'].includes(run.status)) return reply.code(409).send({ error: '任务已结束' });
    const [bot] = await db.select({ teamId: schema.bots.teamId }).from(schema.bots).where(eq(schema.bots.id, run.botId)).limit(1);
    if (!bot) return reply.code(404).send({ error: 'Bot 不存在' });
    const { recallMemories } = await import('../lib/memory-service.js');
    return recallMemories(run.botId, bot.teamId, { ids: b.ids, query: b.query, conversationId: run.conversationId, runId: run.id });
  });

  /** 本机 Agent 通过 MCP 工具 recall_history 检索跨会话情景摘要与交付物 */
  app.post('/api/internal/memories/history', async (req, reply) => {
    const b = z.object({
      runId: z.string(),
      token: z.string(),
      query: z.string().max(200).optional(),
      days: z.number().int().min(1).max(365).optional(),
      limit: z.number().int().min(1).max(10).optional(),
      allBots: z.boolean().optional(),
    }).parse(req.body);
    if (!tokenOk(b.runId, b.token)) return reply.code(401).send({ error: 'bad token' });
    const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, b.runId));
    if (!run || !['running', 'waiting_approval'].includes(run.status)) return reply.code(409).send({ error: '任务已结束' });
    const [bot] = await db.select({ teamId: schema.bots.teamId }).from(schema.bots).where(eq(schema.bots.id, run.botId)).limit(1);
    if (!bot) return reply.code(404).send({ error: 'Bot 不存在' });
    const { searchEpisodes } = await import('../lib/episodes.js');
    const episodes = await searchEpisodes(run.botId, bot.teamId, {
      query: b.query,
      days: b.days,
      limit: b.limit,
      allBots: b.allBots,
      excludeConversationId: run.conversationId,
      conversationId: run.conversationId,
      runId: run.id,
    });
    return { episodes, ...(episodes.length ? {} : { note: '没有找到匹配的历史对话记录' }) };
  });

  /** 本机 Agent 通过 MCP 工具 forget 删除过时记忆（保护用户手动记忆并入回收站） */
  app.post('/api/internal/memories/forget', async (req, reply) => {
    const b = z.object({ runId: z.string(), token: z.string(), id: z.string().min(1) }).parse(req.body);
    if (!tokenOk(b.runId, b.token)) return reply.code(401).send({ error: 'bad token' });
    const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, b.runId));
    if (!run || !['running', 'waiting_approval'].includes(run.status)) return reply.code(409).send({ error: '任务已结束' });
    const [bot] = await db.select({ teamId: schema.bots.teamId }).from(schema.bots).where(eq(schema.bots.id, run.botId)).limit(1);
    if (!bot) return reply.code(404).send({ error: 'Bot 不存在' });
    const { forgetMemory } = await import('../lib/memory-service.js');
    return forgetMemory({ botId: run.botId, teamId: bot.teamId, conversationId: run.conversationId, runId: run.id, source: 'bot' }, b.id);
  });

  /** 本机 Agent 主 Bot 通过 MCP 工具保存/更新全团队共享记忆 */
  app.post('/api/internal/team-memories/save', async (req, reply) => {
    const b = z.object({
      runId: z.string(),
      token: z.string(),
      id: z.string().optional(),
      content: z.string().trim().min(1).max(2000),
      title: z.string().max(100).optional(),
      type: z.enum(['user', 'feedback', 'project', 'reference']).optional(),
    }).parse(req.body);
    if (!tokenOk(b.runId, b.token)) return reply.code(401).send({ error: 'bad token' });
    const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, b.runId));
    if (!run || !['running', 'waiting_approval'].includes(run.status)) return reply.code(409).send({ error: '任务已结束' });
    const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, run.botId)).limit(1);
    if (!bot) return reply.code(404).send({ error: 'Bot 不存在' });
    const { saveTeamMemoryForBot } = await import('../lib/team-memory.js');
    return saveTeamMemoryForBot(
      { botId: bot.id, botName: bot.name, teamId: bot.teamId, isPrimary: !!bot.isPrimary, trigger: run.trigger, conversationId: run.conversationId, runId: run.id },
      { id: b.id, content: b.content, title: b.title, type: b.type },
    );
  });

  /** 本机 Agent 主 Bot 通过 MCP 工具删除全团队共享记忆 */
  app.post('/api/internal/team-memories/delete', async (req, reply) => {
    const b = z.object({ runId: z.string(), token: z.string(), id: z.string().min(1) }).parse(req.body);
    if (!tokenOk(b.runId, b.token)) return reply.code(401).send({ error: 'bad token' });
    const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, b.runId));
    if (!run || !['running', 'waiting_approval'].includes(run.status)) return reply.code(409).send({ error: '任务已结束' });
    const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, run.botId)).limit(1);
    if (!bot) return reply.code(404).send({ error: 'Bot 不存在' });
    const { deleteTeamMemoryForBot } = await import('../lib/team-memory.js');
    return deleteTeamMemoryForBot(
      { botId: bot.id, botName: bot.name, teamId: bot.teamId, isPrimary: !!bot.isPrimary, trigger: run.trigger, conversationId: run.conversationId, runId: run.id },
      b.id,
    );
  });

  /** 本机 Agent 通过 MCP 工具 save_skill 保存/更新可复用流程到 Niuma Bot 技能库 */
  app.post('/api/internal/skills/save', async (req, reply) => {
    const b = z.object({
      runId: z.string(),
      token: z.string(),
      name: z.string().min(1).max(40),
      description: z.string().min(1).max(200),
      content: z.string().min(20).max(50_000),
    }).parse(req.body);
    if (!tokenOk(b.runId, b.token)) return reply.code(401).send({ error: 'bad token' });
    const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, b.runId));
    if (!run || !['running', 'waiting_approval'].includes(run.status)) return reply.code(409).send({ error: '任务已结束' });
    const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, run.botId));
    if (!bot) return reply.code(404).send({ error: 'Bot 不存在' });
    if (looksSensitive(b.content)) return { ok: false, error: '技能内容看起来包含密码或密钥，请改用保险箱凭据后重试' };
    const name = b.name.trim().replace(/[^a-zA-Z0-9_\-一-龥]+/g, '-').replace(/^-+|-+$/g, '');
    if (!name) return { ok: false, error: '技能名只能包含字母、数字、下划线、短横线或中文' };
    const { recordHistory } = await import('../lib/skills.js');
    const [old] = await db.select().from(schema.skills).where(and(eq(schema.skills.botId, bot.id), eq(schema.skills.name, name)));
    if (old) {
      await recordHistory(old.id, old, { content: b.content, description: b.description }, bot.name);
      await db.update(schema.skills).set({ description: b.description, content: b.content }).where(eq(schema.skills.id, old.id));
    } else {
      await db.insert(schema.skills).values({ id: newId('skill'), botId: bot.id, name, description: b.description, content: b.content });
    }
    await audit({
      teamId: bot.teamId,
      actor: { type: 'bot', id: bot.id, name: bot.name },
      action: old ? 'skill.update' : 'skill.create',
      target: { type: 'skill', id: old?.id ?? name },
      summary: `${old ? '更新' : '保存'}技能「${name}」`,
      detail: { runId: run.id },
    });
    return { ok: true, name, updated: !!old };
  });

  app.post('/api/internal/approvals', async (req, reply) => {
    const b = z.object({ runId: z.string(), token: z.string(), toolName: z.string(), input: z.unknown(), toolUseId: z.string().max(200).optional() }).parse(req.body);
    const expected = Buffer.from(approvalToken(b.runId));
    const got = Buffer.from(b.token);
    if (expected.length !== got.length || !timingSafeEqual(expected, got)) return reply.code(401).send({ error: 'bad token' });

    const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, b.runId));
    if (!run || !['running', 'waiting_approval'].includes(run.status)) return { status: 'denied' };
    const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, run.botId));
    if (!bot) return { status: 'denied' };
    const pt = await import('../lib/patrol.js');
    const patrol = await pt.isPatrolRun(run.id);
    // 引擎向用户提问（Claude Code 的 AskUserQuestion、Antigravity 的 ask_question）：不是一个要审批的操作，而是要你回答。
    // 转成对话里的表单，等你提交，把答案交回去（适配器见 lib/question-adapters.ts；桥和钩子各自决定怎么把答案交给引擎）
    if (questionAdapterFor(b.toolName)) {
      if (patrol) return { status: 'denied', message: pt.patrolRefusal('巡视时不问用户').message };
      const built = formFromQuestions(b.toolName, b.input);
      if ('error' in built) return { status: 'denied', message: built.error };
      const ctx = await runContextFor(run.id);
      if (!ctx) return { status: 'denied' };
      req.raw.setTimeout?.(0);
      const first = built.form.fields[0];
      const r = await requestForm(ctx, built.form, b.toolUseId ?? run.id, { title: `${bot.name} 想问你：${built.form.title}`, body: `${first.label}\n可在对话或「待我处理」里填写。`.slice(0, 300) });
      if ('values' in r && r.values) {
        const answers = answersFromValues(built.questions, r.values);
        return { status: 'approved', answers, text: describeAnswers(answers) };
      }
      const msg = 'error' in r ? r.error : 'note' in r ? r.note : '已取消';
      return { status: 'denied', message: `用户没有回答这个问题（${msg}）。不要替用户做决定：先用文字说明你卡在哪里，或者停下来等用户。` };
    }
    const boundary = localBoundary(bot);
    let decision = decide(patrol ? pt.patrolBot(bot) : bot, b.toolName, b.input, undefined, undefined, boundary);
    // 巡视：只放行「看」的操作（白名单，见 patrol.ts）。Niuma Bot 自己的工具（niuma_bot MCP）在服务端执行时按巡视检查，这里不重复
    if (patrol && decision.action !== 'deny' && !/^mcp_{1,2}(niuma_bot|openbot)_{1,2}/.test(b.toolName)) {
      const why = pt.patrolCheck(b.toolName, b.input, decision, new Map());
      if (why) return { status: 'denied', message: pt.patrolRefusal(why).message };
    }
    // 任务级授权（连接器写入、git push）：用户批准过的范围里不再问；有禁止规则时只对照禁止规则再看一眼（巡视里不算）
    if (decision.action === 'ask' && decision.basis === 'smart' && !patrol) {
      const { grantFor, describeGrant } = await import('../lib/task-grants.js');
      const { effectiveGrants } = await import('../lib/routine-grants.js');
      const otherOk = (segment: string) => {
        const d = decide(bot, b.toolName, { ...(b.input as object), command: segment }, undefined, undefined, boundary);
        return d.action === 'allow' && !d.undo;
      };
      const g = grantFor(await effectiveGrants(run.id, run.conversationId), b.toolName, b.input, undefined, otherOk);
      if (g) {
        decision = { action: 'allow', reason: `在你批准的任务范围内（${describeGrant(g)}）`, basis: 'grant' };
        const { classifyAction, cleanInstructions } = await import('../lib/rule-classifier.js');
        if (cleanInstructions(bot.blockInstructions).length) {
          const cls = await classifyAction({ bot, runId: run.id, conversationId: run.conversationId, tool: b.toolName, input: b.input, baseline: 'allow', baselineReason: decision.reason, blockOnly: true }).catch(() => null);
          if (cls?.decision === 'block') decision = { action: 'ask', reason: `命中你的禁止规则：${cls.reason}`, basis: 'rule' };
        }
      }
    }
    // 读过外部内容之后，按风险猜出来的放行要复查
    const hasPrivateData = decision.basis === 'safe' && ['browser_navigate', 'web_fetch', 'WebFetch'].includes(b.toolName)
      ? !!(await privateDataBy(run.id).catch(() => null))
      : undefined;
    if (needsReview(b.toolName, b.input, decision, { hasPrivateData })) {
      const source = await taintedBy(run.id);
      if (source) {
        const review = await autoReview({ bot, runId: run.id, conversationId: run.conversationId, tool: b.toolName, input: b.input, source });
        if (review.action === 'ask') decision = { action: 'ask', reason: `自动审核：${review.reason}（读过${source}的内容）` };
      }
    }
    if (decision.action === 'deny') return { status: 'denied', message: decision.reason };
    if (decision.action === 'allow') return { status: 'approved' };
    if (patrol) return { status: 'denied', message: pt.patrolRefusal(decision.reason ?? '').message };

    req.raw.setTimeout?.(0);
    const { status, note } = await requestApprovalWithNote({ runId: run.id, conversationId: run.conversationId, bot, userId: bot.teamId }, b.toolName, b.input, decision.reason);
    if (status === 'denied' && note) return { status, message: (await import('../lib/approval-evidence.js')).denyMessage(note) };
    return { status };
  });

  // ---------- 云电脑工具（给本机 Codex / Claude Code） ----------
  app.post('/api/internal/tools', async (req, reply) => {
    const b = auth.parse(req.body);
    if (!tokenOk(b.runId, b.token)) return reply.code(401).send({ error: 'bad token' });
    const ctx = await runContextFor(b.runId);
    if (!ctx) return reply.code(409).send({ error: '任务已结束' });
    return { tools: await listCloudTools(ctx) };
  });

  app.post('/api/internal/tools/call', async (req, reply) => {
    const b = auth.extend({ name: z.string(), input: z.unknown() }).parse(req.body);
    if (!tokenOk(b.runId, b.token)) return reply.code(401).send({ error: 'bad token' });
    const ctx = await runContextFor(b.runId);
    if (!ctx) return reply.code(409).send({ error: '任务已结束' });
    // 可能要等用户审批、或者命令跑很久
    req.raw.setTimeout?.(0);
    try {
      return toMcpContent(await callCloudTool(ctx, b.name, b.input ?? {}));
    } catch (e: any) {
      if (e?.statusCode) return reply.code(e.statusCode).send({ error: e.message });
      return { content: [{ type: 'text', text: String(e?.message ?? e) }], isError: true };
    }
  });

  /** 本机 → 云电脑：MCP 桥读本机文件，传 base64 过来 */
  app.post('/api/internal/files/put', { bodyLimit: Math.ceil(MAX_TRANSFER * 1.4) }, async (req, reply) => {
    const b = auth.extend({ path: z.string().min(1), base64: z.string(), localPath: z.string().optional() }).parse(req.body);
    if (!tokenOk(b.runId, b.token)) return reply.code(401).send({ error: 'bad token' });
    const ctx = await runContextFor(b.runId);
    if (!ctx) return reply.code(409).send({ error: '任务已结束' });
    const r = await sandboxCall(ctx.userId, '/fs/write', { path: b.path, content: b.base64, encoding: 'base64', as: ctx.bot.id });
    await registerFile(ctx.bot, ctx.conversationId, r.path, r.bytes).catch(() => {});
    await audit({ teamId: ctx.bot.teamId, actor: { type: 'bot', id: ctx.bot.id, name: ctx.bot.name }, action: 'tool.call', target: { type: 'conversation', id: ctx.conversationId }, summary: '把本机文件传到云电脑', detail: { tool: 'copy_to_cloud', runId: ctx.runId, input: { from: b.localPath, to: r.path, bytes: r.bytes } }, status: 'ok' });
    return r;
  });

  /** 云电脑 → 本机：返回文件原始字节，由 MCP 桥写到本机工作目录 */
  app.post('/api/internal/files/get', async (req, reply) => {
    const b = auth.extend({ path: z.string().min(1) }).parse(req.body);
    if (!tokenOk(b.runId, b.token)) return reply.code(401).send({ error: 'bad token' });
    const ctx = await runContextFor(b.runId);
    if (!ctx) return reply.code(409).send({ error: '任务已结束' });
    const res = await (await getSandbox(ctx.userId)).raw(b.path, undefined, ctx.bot.id);
    if (!res.ok) return reply.code(404).send({ error: `云电脑上没有这个文件：${b.path}` });
    const size = Number(res.headers.get('content-length') ?? 0);
    if (size > MAX_TRANSFER) return reply.code(413).send({ error: `文件太大（${Math.round(size / 1048576)} MB），上限 50 MB` });
    const buf = Buffer.from(await res.arrayBuffer());
    await audit({ teamId: ctx.bot.teamId, actor: { type: 'bot', id: ctx.bot.id, name: ctx.bot.name }, action: 'tool.call', target: { type: 'conversation', id: ctx.conversationId }, summary: '把云电脑文件传回本机', detail: { tool: 'copy_from_cloud', runId: ctx.runId, input: { from: b.path, bytes: buf.length } }, status: 'ok' });
    return reply.header('content-type', 'application/octet-stream').send(buf);
  });
}
