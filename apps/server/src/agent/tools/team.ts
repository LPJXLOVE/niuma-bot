import { tool, type ToolSet } from 'ai';
import { and, desc, eq, inArray, ne } from 'drizzle-orm';
import { z } from 'zod';
import { db, schema } from '../../db/index.js';
import { audit } from '../../lib/audit.js';
import { normalizeResources } from '../../lib/collab.js';
import { createBot, UnmatchedModelError } from '../../lib/create-bot.js';
import { redactSecrets } from '../../lib/memory.js';
import { publishTeam } from '../../lib/notify.js';
import { redis } from '../../lib/redis.js';
import { ALL_ENGINES } from '../adapters/types.js';
import type { RunContext } from '../approval.js';

export const MAX_DELEGATION_DEPTH = 3;

/** 指挥链方向硬守卫：专业 Bot 不能反向把一线执行甩给主协调者（isPrimary） */
export function checkDelegationAllowed(opts: {
  callerIsPrimary: boolean;
  targetIsPrimary: boolean;
  targetName: string;
  transfer: boolean;
}): { ok: true } | { ok: false; error: string } {
  if (!opts.callerIsPrimary && opts.targetIsPrimary) {
    return {
      ok: false,
      error: `「${opts.targetName}」是团队主协调者（Chief of Staff），只负责统筹分派与汇总，不承接一线执行任务（不能用 ${opts.transfer ? 'transfer_task' : 'delegate_task'} 反向派活给它）。团队成员共用同一台云电脑浏览器，遇到网页弹窗、登录或权限卡点请自己排查、调用 request_human_takeover 请用户接管，或直接如实汇报卡点；如需其他专业能力请委派给对应专业岗成员，仅需确认全局口径时用 ask_bot 轻量咨询。`,
    };
  }
  return { ok: true };
}

export function stripSecondPersonRole(role: string): string {
  return role
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:你是(?:一位|一名|个)?|你负责|作为|You are (?:a |an )?)\s*/i, '')
    .slice(0, 300);
}

export async function teamRoster(bot: RunContext['bot']) {
  const rows = await db.select({
    id: schema.bots.id, name: schema.bots.name, role: schema.bots.role, engine: schema.bots.engine,
    providerId: schema.bots.providerId, modelId: schema.bots.modelId, isPrimary: schema.bots.isPrimary,
  }).from(schema.bots).where(and(ne(schema.bots.id, bot.id), eq(schema.bots.teamId, bot.teamId)));
  const botIds = rows.map((r) => r.id);
  // 正在忙的队友 & 每位队友掌握的技能：让主 Bot 派活时选得准
  const [busy, skillRows] = botIds.length
    ? await Promise.all([
        db.selectDistinct({ botId: schema.runs.botId }).from(schema.runs)
          .where(and(inArray(schema.runs.botId, botIds), inArray(schema.runs.status, ['queued', 'running', 'waiting_approval'])))
          .then((rs) => new Set(rs.map((r) => r.botId))),
        db.select({ botId: schema.skills.botId, name: schema.skills.name }).from(schema.skills)
          .where(inArray(schema.skills.botId, botIds)),
      ])
    : [new Set<string>(), [] as { botId: string; name: string }[]];
  const skillsByBot = new Map<string, string[]>();
  for (const s of skillRows) {
    const list = skillsByBot.get(s.botId) ?? [];
    if (list.length < 12) list.push(s.name);
    skillsByBot.set(s.botId, list);
  }
  return rows.map(({ id, name, role, engine, providerId, modelId, isPrimary }) => ({
    id, name, isPrimary: !!isPrimary, role: stripSecondPersonRole(role), ready: engine !== 'model' || !!(providerId && modelId), busy: busy.has(id),
    skills: skillsByBot.get(id) ?? [],
  }));
}

export function teamTools(ctx: RunContext): ToolSet {
  const delegateInput = z.object({
    botId: z.string().trim().min(1).describe('团队名单中的 Bot ID；也接受团队内唯一的完整名称'),
    task: z.string().trim().min(1).describe('清楚完整的任务说明，包括背景、输入和期望产出。文件放在云电脑里，写清路径'),
    continueConversationId: z.string().optional().describe('继续之前委派给同一个 Bot 的对话'),
    waitMinutes: z.number().int().min(1).max(240).optional().describe('最多等多少分钟（默认 30）；到时间还没做完会先报告进展'),
    files: z.array(z.string().min(1)).max(20).optional().describe('要交给对方的文件路径（你的工作目录或云电脑上的，包括用户发来的附件）。系统会放到对方读得到的地方，并把新路径写进任务说明'),
    resources: z.array(z.string()).max(5).optional().describe('这个任务要独占的资源：browser（云电脑浏览器），或 workspace:/workspace/目录（会修改的目录）。声明了冲突资源的任务排队，一个做完再做下一个；不碰共享资源就不用写'),
  });
  const lastUserText = async (conversationId: string) => {
    const [m] = await db.select({ content: schema.messages.content }).from(schema.messages)
      .where(and(eq(schema.messages.conversationId, conversationId), eq(schema.messages.role, 'user'))).orderBy(desc(schema.messages.seq)).limit(1);
    const c = (m?.content as any)?.content;
    const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n') : '';
    return redactSecrets(text.slice(0, 3000)) || '（没有文字）';
  };
  const delegateCommon = async ({ botId, task, continueConversationId, waitMinutes = 30, files, resources }: z.infer<typeof delegateInput>, transfer: boolean) => {
        if (botId === ctx.bot.id || botId === ctx.bot.name) return { error: '不能委派给自己' };
        const roster = await teamRoster(ctx.bot);
        const named = roster.filter((bot) => bot.name === botId);
        const target = roster.find((bot) => bot.id === botId) ?? (named.length === 1 ? named[0] : undefined);
        if (!target) return { error: named.length > 1 ? '有多个同名 Bot，请使用团队名单中的 ID' : 'Bot 不存在，请先调用 list_bots' };
        if (!target.ready) return { error: `「${target.name}」尚未配置模型` };
        const dirCheck = checkDelegationAllowed({
          callerIsPrimary: !!ctx.bot.isPrimary,
          targetIsPrimary: !!target.isPrimary,
          targetName: target.name,
          transfer,
        });
        if (!dirCheck.ok) return { error: dirCheck.error };
        if (!continueConversationId) {
          const [curConv] = await db
            .select({ kind: schema.conversations.kind, members: schema.conversations.members })
            .from(schema.conversations)
            .where(eq(schema.conversations.id, ctx.conversationId));
          if (curConv?.kind === 'group' && (curConv.members ?? []).includes(target.id)) {
            return {
              error: `「${target.name}」已经是当前群聊成员，不要用私聊委派（${transfer ? 'transfer_task' : 'delegate_task'}）。请改用群聊工具 handoff（把话头交给 ta，在群里可见发言并自动交回给你汇总）或 ask_members（并行派发子任务并同步到群看板）。`,
            };
          }
        }
        const depth = ctx.delegationDepth ?? 0;
        // 不能派回给上游（把任务派给你的、更上一层的）：只会来回兜圈子
        const upstream = new Set<string>();
        let cursor: string | null = ctx.runId;
        for (let i = 0; cursor && i < 10; i++) {
          const [r] = await db.select({ parentRunId: schema.runs.parentRunId, parentBotId: schema.runs.parentBotId }).from(schema.runs).where(eq(schema.runs.id, cursor));
          if (r?.parentBotId) upstream.add(r.parentBotId);
          cursor = r?.parentRunId ?? null;
        }
        if (upstream.has(target.id)) return { error: `「${target.name}」是把这件事派给你的上游，不能再派回去。做不了的部分，在你的结果里说明，交回给它处理` };
        if (depth >= MAX_DELEGATION_DEPTH) return { error: `委派层级已达上限（${MAX_DELEGATION_DEPTH} 层），请自己完成或请用户处理` };
        if (continueConversationId) {
          // 只能接着「从这个对话委派给这个 Bot」的那条对话
          const [prev] = await db.select({ id: schema.runs.id }).from(schema.runs).where(and(
            eq(schema.runs.conversationId, continueConversationId), eq(schema.runs.botId, target.id),
            eq(schema.runs.parentConversationId, ctx.conversationId), eq(schema.runs.trigger, 'delegate'),
          )).limit(1);
          if (!prev) return { error: '找不到之前委派给这个 Bot 的对话，去掉 continueConversationId 重新委派' };
        }
        let res: string[];
        try {
          res = normalizeResources(resources);
        } catch (e: any) {
          return { error: String(e?.message ?? e) };
        }
        if (transfer) {
          // 转交只用于用户直接发起的任务：结果会直接放进这个对话，不经过中间层（群聊里用 handoff）
          if (ctx.trigger !== 'user' || (ctx.delegationDepth ?? 0) > 0) return { error: '只有用户直接发起的任务才能转交；别人派给你的任务请自己完成，或用 delegate_task 再分派' };
          const [other] = await db.select({ id: schema.runs.id }).from(schema.runs).where(eq(schema.runs.parentRunId, ctx.runId)).limit(1);
          if (other) return { error: '这一轮已经派出过别的任务，转交要单独做（转交后你就不再处理这件事）' };
        }
        if (await redis.get(`transfer:${ctx.runId}`)) return { error: '这一轮已经转交给别人了，不要再派任务；现在结束本轮' };
        // 带过去的文件：放到对方读得到的地方
        let attached = '';
        if (files?.length) {
          const [targetBot] = await db.select().from(schema.bots).where(eq(schema.bots.id, target.id));
          const { handoffFiles, handedList } = await import('../../lib/handoff.js');
          const handed = await handoffFiles(ctx.bot, targetBot, files, `from-${ctx.bot.name}`);
          attached = `\n\n附带的文件（已放到你读得到的地方）：\n${handedList(handed)}`;
        }
        const { startRun } = await import('../../queue/index.js');
        try {
          const result = await startRun({
            botId: target.id,
            conversationId: continueConversationId,
            text: transfer
              ? `【来自 ${ctx.bot.name} 的转交任务】\n${ctx.bot.name} 把用户的这件事整个交给你，从现在起由你负责。你的回复会直接显示给用户（${ctx.bot.name} 不会再整理或补充），所以直接给用户一个完整的答复。\n\n用户原话：\n${await lastUserText(ctx.conversationId)}\n\n${ctx.bot.name} 的交接说明：\n${task}${attached}`
              : `【来自 ${ctx.bot.name} 的委派任务】\n${task}${attached}\n\n（有不清楚、需要确认的地方，可以用 ask_bot 问 ${ctx.bot.name}，不要瞎猜）`,
            trigger: 'delegate',
            title: `${transfer ? '转交' : '委派'}：${task.slice(0, 24)}`,
            parent: { runId: ctx.runId, conversationId: ctx.conversationId, botId: ctx.bot.id, depth },
            resources: res,
            transfer,
          });
          if (transfer) {
            await redis.set(`transfer:${ctx.runId}`, '1', 'EX', 3600);
            return { ok: true, transferredTo: target.name, botId: target.id, ...result, resources: res, note: `已转交给「${target.name}」。ta 的结果会直接显示给用户，不会再回到你这里。现在结束本轮，不要再向用户说别的内容` };
          }
          // 到时间还没做完：先报告进展（测试里可以把「一分钟」调短）
          const minute = Number(process.env.DELEGATION_MINUTE_MS) || 60_000;
          const { deliveryQueue } = await import('../../queue/index.js');
          await deliveryQueue.add('deliver', {
            parentBotId: ctx.bot.id, parentConversationId: ctx.conversationId, fromBotId: target.id, fromBotName: target.name,
            childConversationId: result.conversationId, childRunId: result.runId, status: 'running', result: '', depth, deadline: true, waitMinutes,
          }, { jobId: `deadline-${result.runId}`, delay: waitMinutes * minute, attempts: 40, backoff: { type: 'fixed', delay: 15_000 }, removeOnComplete: true, removeOnFail: 100 });
          return { ok: true, delegatedTo: target.name, botId: target.id, ...result, resources: res, continued: !!continueConversationId, waitMinutes, note: '已委派，结果会自动发回这个对话；现在结束本轮，不要等待或轮询' };
        } catch (e: any) {
          if (e?.statusCode === 409) return { error: `「${target.name}」还在做上一个任务，等结果回来后再继续，或不传 continueConversationId 另开一个任务` };
          throw e;
        }
  };
  // 正在回答别的 Bot 的问题：只答不做，不能再问别人、派活
  if (ctx.trigger === 'exchange') return {
    get_current_time: tool({
      description: '获取当前日期时间',
      inputSchema: z.object({ timezone: z.string().optional() }),
      execute: async ({ timezone = 'Asia/Shanghai' }) => ({ iso: new Date().toISOString(), local: new Date().toLocaleString('zh-CN', { timeZone: timezone }), timezone }),
    }),
  };
  return {
    ask_bot: tool({
      description:
        '做事中途遇到要确认的问题（要求不清楚、需要对方的信息或判断），问团队里的另一个 Bot，等它回答后接着做。'
        + '通常问把任务派给你的上游：它知道用户的原始要求，回答时会参考它和用户的对话。'
        + '也可以问懂某方面的队友。派活用 delegate_task，不要用这个。',
      inputSchema: z.object({
        botId: z.string().trim().min(1).describe('团队名单中的 Bot ID，或团队内唯一的完整名称'),
        question: z.string().trim().min(1).describe('具体的问题，带上必要的背景；尽量能让对方直接回答'),
        waitMinutes: z.number().int().min(1).max(30).optional().describe('最多等多少分钟（默认 10）'),
      }),
      execute: async ({ botId, question, waitMinutes = 10 }) => {
        if (botId === ctx.bot.id || botId === ctx.bot.name) return { error: '不能问自己' };
        const roster = await teamRoster(ctx.bot);
        const named = roster.filter((b) => b.name === botId);
        const target = roster.find((b) => b.id === botId) ?? (named.length === 1 ? named[0] : undefined);
        if (!target) return { error: named.length > 1 ? '有多个同名 Bot，请使用团队名单中的 ID' : 'Bot 不存在，请先调用 list_bots' };
        if (!target.ready) return { error: `「${target.name}」尚未配置模型` };
        const { askBot } = await import('../../lib/exchange.js');
        return askBot(ctx, target, question, waitMinutes);
      },
    }),
    list_bots: tool({
      description:
        '查看当前团队其他 Bot 的名字、角色摘要、ID 和是否已配置。用角色判断谁适合接手任务。'
        + '传入 target（成员 ID 或名称）时，返回该成员的完整岗位职责（role），用于 update_bot 修改前核对全文。',
      inputSchema: z.object({
        target: z.string().trim().min(1).optional().describe('可选：目标成员 ID 或名称；传入时返回其完整 role 文本'),
      }),
      execute: async ({ target }) => {
        if (!target) return teamRoster(ctx.bot);
        const rows = await db
          .select({
            id: schema.bots.id,
            name: schema.bots.name,
            avatar: schema.bots.avatar,
            role: schema.bots.role,
            engine: schema.bots.engine,
            providerId: schema.bots.providerId,
            modelId: schema.bots.modelId,
            isPrimary: schema.bots.isPrimary,
          })
          .from(schema.bots)
          .where(eq(schema.bots.teamId, ctx.bot.teamId));
        let hit = rows.find((r) => r.id === target);
        if (!hit) {
          const named = rows.filter((r) => r.name === target);
          if (named.length > 1) return { error: `团队里有多个同名成员「${target}」，请改用 Bot ID` };
          hit = named[0];
        }
        if (!hit) return { error: `找不到团队成员「${target}」` };
        const skillRows = await db
          .select({ name: schema.skills.name })
          .from(schema.skills)
          .where(eq(schema.skills.botId, hit.id));
        return {
          id: hit.id,
          name: hit.name,
          avatar: hit.avatar,
          isPrimary: !!hit.isPrimary,
          role: hit.role ?? '',
          ready: hit.engine !== 'model' || !!(hit.providerId && hit.modelId),
          skills: skillRows.map((s) => s.name),
        };
      },
    }),
    ...(ctx.trigger === 'user' ? {
      create_bot: tool({
        description:
          '用户明确要求新建一位 AI 同事（或改配已有同名 Bot 的模型/职责）时，在当前团队创建或更新 Bot。根据用户的目标写好名称和角色职责；如果用户指定了本机引擎（antigravity / claude-code / codex / deepseek-harness / minimax-code / codebuddy-code）、API 服务商（如 DeepSeek、OpenAI、Claude）或具体模型（如 deepseek-flash、gpt-6.1-sol、gemini-3.8-flash-medium），通过 engine / provider / model 参数传入。不传时默认沿用你当前的模型。若指定的服务商或模型尚未在团队「模型」页配置，工具会返回当前团队所有可用的服务商与模型列表供你告知用户。只有用户也明确交代了任务，才在创建完成后用 delegate_task 继续派活。',
        inputSchema: z.object({
          name: z.string().trim().min(1).max(60).describe('新 Bot 的名称'),
          role: z.string().trim().min(1).max(20000).describe('角色指令，描述职责、工作方法和期望交付'),
          engine: z.enum(ALL_ENGINES).optional().describe('运行引擎：默认 model（云端 API 模型），或本机 Agent（antigravity / claude-code / codex / deepseek-harness / minimax-code / codebuddy-code / acp）'),
          provider: z.string().trim().max(120).optional().describe('可选：API 服务商名称或 ID（如 DeepSeek、OpenAI、Anthropic）'),
          model: z.string().trim().max(120).optional().describe('可选：模型 ID 或关键字（如 deepseek-flash、gpt-6.1-sol、gemini-3.8-flash-medium）'),
          updateExisting: z.boolean().optional().describe('可选：若同名 Bot 已存在，是否直接更新它的职责与模型配置'),
        }),
        execute: async ({ name, role, engine, provider, model, updateExisting }) => {
          try {
            const { bot, created, updated, providerName } = await createBot(
              ctx.bot.teamId,
              { name, role, approvalMode: 'ask' },
              {
                providerId: ctx.bot.engine === 'model' ? ctx.bot.providerId : null,
                modelId: ctx.bot.engine === 'model' ? ctx.bot.modelId : null,
                requestedEngine: engine,
                requestedProvider: provider,
                requestedModel: model,
                updateExisting,
              },
            );
            if (created || updated) {
              await audit({
                teamId: ctx.bot.teamId,
                actor: { type: 'bot', id: ctx.bot.id, name: ctx.bot.name },
                action: created ? 'bot.create' : 'bot.update',
                target: { type: 'bot', id: bot.id },
                summary: `在对话中${created ? '创建' : '更新'} Bot「${bot.name}」`,
                detail: { runId: ctx.runId, conversationId: ctx.conversationId, engine: bot.engine, providerId: bot.providerId, modelId: bot.modelId },
              });
              await publishTeam(ctx.bot.teamId, { type: 'bots-changed' }).catch(() => {});
            }
            return {
              botId: bot.id,
              name: bot.name,
              created,
              ...(updated ? { updated: true } : {}),
              engine: bot.engine,
              providerId: bot.providerId,
              ...(providerName ? { providerName } : {}),
              modelId: bot.modelId ?? bot.agentConfig?.model ?? null,
              ready: bot.engine !== 'model' || !!(bot.providerId && bot.modelId),
              chatUrl: `/b/${bot.id}`,
              settingsUrl: `/b/${bot.id}/settings`,
              ...(!created && !updated ? { role: bot.role.slice(0, 300), note: '已有同名 Bot，其职责未修改。如需更新它的模型或职责，可传入 updateExisting: true 或指定 provider/model。' } : {}),
            };
          } catch (e: any) {
            if (e instanceof UnmatchedModelError) {
              return {
                ok: false,
                error: e.message,
                availableProviders: e.availableProviders,
                availableEngines: ['model', 'antigravity', 'claude-code', 'codex'],
                note: '请把上述当前团队已配置的服务商与模型列表如实告诉用户，询问要改用哪一个已有模型，或请用户先到「模型」页（/models）添加该服务商与模型后再创建。',
              };
            }
            throw e;
          }
        },
      }),
    } : {}),
    ...(ctx.bot.isPrimary && ctx.trigger === 'user' ? {
      create_group: tool({
        description:
          '【主 Bot 专属】在当前团队创建一个群聊，让 2～6 个 Bot 和用户在同一个对话里协作。'
          + '传入群聊名称和成员列表（Bot ID 或团队内唯一的完整名称；第一位成员是协调者，没有 @ 点名时由它回答和分派）。'
          + '如果只传了 1 位队友，默认会自动把你自己加入并排在第一位作为协调者（也可显式传 includeSelf: true 把自己设为协调者）。'
          + '可附带 goal 写入群聊看板的初始目标；如果是长期协作产线，可附带 project 初始化跨期共享的工作目录、能力/凭据说明、群级 SOP 与协作模式（mode="relay" 表示按成员顺序自动逐棒接力，适合替代旧版流水线）。只有在用户明确要求建好后立刻开始讨论或启动任务时，才传 openingMessage 在群里发出首条消息并启动协作。'
          + '创建前如不确定团队成员，请先调用 list_bots。',
        inputSchema: z.object({
          title: z.string().trim().min(1).max(60).describe('群聊名称，例如「产品调研小组」「首页改版讨论」'),
          botIds: z.array(z.string().trim().min(1)).min(1).max(6).describe('群成员的 Bot ID 或团队内唯一的完整名称（2～6 个；第一位为协调者；若只传 1 个队友会自动把你自己加为协调者）'),
          includeSelf: z.boolean().optional().describe('可选：是否把自己加入群聊并排在第一位作为协调者（仅传 1 位队友时默认自动加入）'),
          goal: z.string().trim().max(500).optional().describe('可选：写入群聊看板的初始目标'),
          project: z.object({
            workdir: z.string().trim().max(500).optional().describe('群内共享工作目录，如 /workspace/projects/mp-articles'),
            capabilities: z.string().trim().max(3000).optional().describe('已就绪的 API、工具、凭据名称或限制说明'),
            sop: z.string().trim().max(6000).optional().describe('跨期复用的群级 SOP 与协作规范'),
            mode: z.enum(['discuss', 'relay']).optional().describe('协作模式：discuss（默认，协调者自由调度）| relay（按成员顺序自动逐棒接力）'),
          }).optional().describe('可选：初始化群聊的「产线项目设定」（所有成员与后续新开期次自动继承）'),
          openingMessage: z.string().trim().max(4000).optional().describe('可选：建群后立即在群里发出的首条消息并启动群聊协作（仅在用户明确要求建群后立刻开干时填写）'),
          routine: z.object({
            name: z.string().trim().min(1).max(80).optional().describe('定时任务名称，留空自动取任务内容开头'),
            trigger: z.enum(['cron', 'once']).default('cron').describe('重复 cron 或一次性 once'),
            cron: z.string().optional().describe('标准 5 位 cron，例如每天 9 点 "0 9 * * *"'),
            at: z.string().optional().describe('一次性执行时间，本地时间 "YYYY-MM-DD HH:mm"'),
            timezone: z.string().optional().describe('IANA 时区，默认 Asia/Shanghai'),
            prompt: z.string().trim().min(1).describe('到点时发到群里的任务说明（可 @ 指定成员）'),
            newTopic: z.boolean().optional().describe('是否每次触发自动新开一个独立期次/话题'),
          }).optional().describe('可选：建群时顺便为这个群配置一个定时任务（仅在用户要求定期或定时在群里运行任务时填写）'),
        }),
        execute: async ({ title, botIds, includeSelf, goal, project, openingMessage, routine }) => {
          try {
            const { attachChain, createGroup, resolveSpeakers } = await import('../../lib/groups.js');
            const { conv, members } = await createGroup(
              ctx.bot.teamId,
              { title, botIds, includeSelf, goal, project },
              { selfBot: ctx.bot },
            );
            await audit({
              teamId: ctx.bot.teamId,
              actor: { type: 'bot', id: ctx.bot.id, name: ctx.bot.name },
              action: 'group.create',
              target: { type: 'conversation', id: conv.id },
              summary: `在对话中创建群聊「${conv.title}」（${members.length} 个 Bot）`,
              detail: { runId: ctx.runId, conversationId: ctx.conversationId, members: members.map((m) => m.id), goal: goal || undefined, started: !!openingMessage, hasRoutine: !!routine },
            });
            await publishTeam(ctx.bot.teamId, { type: 'groups-changed' }).catch(() => {});

            let createdRoutine: Record<string, unknown> | undefined;
            let routineError: string | undefined;
            if (routine) {
              try {
                const { createRoutine, describeRoutine, routineBody } = await import('../../lib/routines.js');
                const r = await createRoutine(
                  members[0].id,
                  routineBody.parse({
                    name: routine.name || routine.prompt.replace(/\s+/g, ' ').slice(0, 20),
                    triggerType: routine.trigger,
                    cron: routine.trigger === 'cron' ? (routine.cron ?? '') : '',
                    runAt: routine.trigger === 'once' ? (routine.at ?? null) : null,
                    conversationId: conv.id,
                    timezone: routine.timezone || 'Asia/Shanghai',
                    prompt: routine.prompt,
                    ...(routine.newTopic !== undefined ? { newTopic: routine.newTopic } : {}),
                  }),
                );
                await audit({
                  teamId: ctx.bot.teamId,
                  actor: { type: 'bot', id: ctx.bot.id, name: ctx.bot.name },
                  action: 'group.routine.create',
                  target: { type: 'routine', id: r.id },
                  summary: `为群聊「${conv.title}」创建定时任务「${r.name}」`,
                  detail: { runId: ctx.runId, groupId: conv.id },
                });
                createdRoutine = describeRoutine(r);
              } catch (e: any) {
                routineError = String(e?.message ?? e);
              }
            }

            let started = false;
            let runId: string | undefined;
            let startError: string | undefined;
            if (openingMessage) {
              try {
                const speakers = await resolveSpeakers(conv, openingMessage);
                const speakerId = speakers[0];
                const speaker = members.find((m) => m.id === speakerId);
                if (speaker && !speaker.ready) {
                  startError = `首位发言者「${speaker.name}」尚未配置模型，群聊已建好但未自动启动`;
                } else {
                  const { startRun } = await import('../../queue/index.js');
                  const res = await startRun({ botId: speakerId, conversationId: conv.id, text: openingMessage, trigger: 'user' });
                  if (speakers.length > 1) await attachChain(res.runId, { queue: speakers.slice(1) });
                  started = true;
                  runId = res.runId;
                }
              } catch (e: any) {
                startError = String(e?.message ?? e);
              }
            }

            const unready = members.filter((m) => !m.ready).map((m) => m.name);
            return {
              ok: true,
              groupId: conv.id,
              title: conv.title,
              chatUrl: `/g/${conv.id}`,
              coordinator: { id: members[0].id, name: members[0].name },
              members,
              ...(goal ? { goal } : {}),
              ...(conv.board?.project ? { project: conv.board.project } : {}),
              ...(createdRoutine ? { routine: createdRoutine } : {}),
              ...(routineError ? { routineError } : {}),
              ...(openingMessage ? { started, ...(runId ? { runId } : {}), ...(startError ? { startError } : {}) } : {}),
              ...(unready.length ? { unreadyMembers: unready, note: `群聊已创建，但以下成员尚未配置模型：${unready.join('、')}` } : {}),
            };
          } catch (e: any) {
            if (e?.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
              return { error: String(e.message ?? e) };
            }
            throw e;
          }
        },
      }),
    } : {}),
    ...(ctx.bot.isPrimary && (ctx.trigger === 'user' || ctx.trigger === 'callback') ? {
      update_bot: tool({
        description:
          '（主 Bot 专属，仅限用户 1v1 单聊及其委派回流）修改团队中某位 Bot 的业务设定：名称、头像或岗位职责（role）。'
          + '不能修改审批模式、沙箱权限、工作目录、MCP 或删除 Bot（这些安全设置只能由用户在设置页调整）。'
          + '修改 role 前务必先调用 list_bots({ target }) 读取完整原岗位职责再精准改写，避免覆盖遗漏原有细则；修改后向用户汇报改了哪些字段。',
        inputSchema: z.object({
          target: z.string().trim().min(1).describe('目标成员的 Bot ID（如 bot_xxx）或团队内唯一的名称'),
          name: z.string().trim().min(1).max(60).optional().describe('可选：新名称'),
          avatar: z.string().trim().min(1).max(16).optional().describe('可选：新头像（emoji）'),
          role: z.string().max(16_000).optional().describe('可选：新的完整岗位职责说明（会替换原 role）'),
        }),
        execute: async ({ target, name, avatar, role }) => {
          const { updateBotByPrimary } = await import('../../lib/bot-update.js');
          return updateBotByPrimary(
            {
              botId: ctx.bot.id,
              botName: ctx.bot.name,
              teamId: ctx.bot.teamId,
              isPrimary: !!ctx.bot.isPrimary,
              trigger: ctx.trigger,
              conversationId: ctx.conversationId,
              runId: ctx.runId,
            },
            { target, name, avatar, role },
          );
        },
      }),
    } : {}),
    ...(ctx.bot.isPrimary && ctx.trigger === 'user' ? {
      list_browser_profiles: tool({
        description:
          '（主 Bot 专属）查看当前团队的所有云电脑浏览器身份（名称、备注、已分配给哪些 Bot；不含任何 Cookie 或密码）。'
          + '用于回答用户关于多账号分配的查询，或在创建/分配身份前先确认已有身份。',
        inputSchema: z.object({}),
        execute: async () => {
          const { listBrowserProfiles } = await import('../../lib/browser-profiles.js');
          const list = await listBrowserProfiles(ctx.bot.teamId);
          return {
            profiles: list.map((p) => ({
              id: p.id,
              name: p.name,
              ...(p.description ? { description: p.description } : {}),
              isDefault: p.isDefault,
              usedBy: p.usedBy.map((b) => b.name),
            })),
          };
        },
      }),
      create_browser_profile: tool({
        description:
          '（主 Bot 专属）在当前团队新建一个隔离的云电脑浏览器身份（用于在同一个网址同时登录不同账号、互不串号）。'
          + '仅在用户明确要求创建新账号/浏览器身份时调用；建好后可用 assign_browser_profile 分配给指定 Bot，并提示用户在云电脑里扫码或导入登录态。',
        inputSchema: z.object({
          name: z.string().trim().min(1).max(40).describe('身份名称，例如「小红书-主号」「客户A后台」'),
          description: z.string().trim().max(120).optional().describe('可选备注，说明用途或注意事项'),
        }),
        execute: async ({ name, description }) => {
          try {
            const { createBrowserProfile } = await import('../../lib/browser-profiles.js');
            const created = await createBrowserProfile(ctx.bot.teamId, { name, description });
            await audit({
              teamId: ctx.bot.teamId,
              actor: { type: 'bot', id: ctx.bot.id, name: ctx.bot.name },
              action: 'browser.profile.create',
              target: { type: 'browser_profile', id: created.id },
              summary: `主 Bot「${ctx.bot.name}」创建了浏览器身份「${created.name}」`,
              detail: { name: created.name, description: created.description ?? null, runId: ctx.runId },
            });
            return { ok: true, profile: { id: created.id, name: created.name, description: created.description } };
          } catch (e: any) {
            if (e?.statusCode && e.statusCode >= 400 && e.statusCode < 500) return { error: String(e.message ?? e) };
            throw e;
          }
        },
      }),
      assign_browser_profile: tool({
        description:
          '（主 Bot 专属）将团队里的某个云电脑浏览器身份分配给指定 Bot（传 "default" 可切回团队默认共享）。'
          + '仅在用户明确要求调整某个 Bot 的浏览器身份时调用；分配后从该 Bot 下一次对话/工具调用开始生效。',
        inputSchema: z.object({
          target: z.string().trim().min(1).describe('目标 Bot 的 ID（如 bot_xxx）或团队内唯一名称'),
          profile: z.string().trim().min(1).max(64).describe('浏览器身份 ID（如 bp_xxx）、名称或 "default"'),
        }),
        execute: async ({ target, profile }) => {
          try {
            const { assignBrowserProfileToBot } = await import('../../lib/browser-profiles.js');
            const r = await assignBrowserProfileToBot(ctx.bot.teamId, target, profile);
            await audit({
              teamId: ctx.bot.teamId,
              actor: { type: 'bot', id: ctx.bot.id, name: ctx.bot.name },
              action: 'browser.profile.assign',
              target: { type: 'bot', id: r.botId },
              summary: `主 Bot「${ctx.bot.name}」将「${r.botName}」的浏览器身份设为「${r.profileName}」`,
              detail: { botId: r.botId, profileId: r.profileId, profileName: r.profileName, runId: ctx.runId },
            });
            return { ok: true, ...r };
          } catch (e: any) {
            if (e?.statusCode && e.statusCode >= 400 && e.statusCode < 500) return { error: String(e.message ?? e) };
            throw e;
          }
        },
      }),
    } : {}),
    delegate_task: tool({
      description:
        '【分派】将一项具体任务交给同团队其他 Bot，你仍是这件事的负责人。对方会立即排队执行，完成后自动把结果送回当前对话，由你整合后向用户汇报。'
        + '可以连续调用来并行派出多个任务，它们全部完成后结果会合并成一条一起送回。'
        + '要让同一个队友在上次的基础上继续（补充要求、修改），传 continueConversationId（上次委派返回的 conversationId），对方会带着之前的上下文继续。'
        + '多个任务会碰同一个东西（用浏览器、改同一个目录）时，用 resources 声明：声明了冲突资源的任务排队，一个做完再做下一个。'
        + '返回成功后告诉用户谁已接手，然后结束本轮等待结果，不要轮询；收到结果后继续推进原任务。'
        + '到了 waitMinutes 还没做完，会先告诉你进展（在做什么、是否卡在等批准）：你可以告诉用户、继续等，或用 stop_delegation 停掉它。'
        + '想把整件事交出去、自己不再处理，用 transfer_task。',
      inputSchema: delegateInput,
      execute: (args) => delegateCommon(args, false),
    }),
    transfer_task: tool({
      description:
        '【转交】把用户的这件事整个交给另一个 Bot：你从此不再处理，对方做完的结果直接显示给用户（你不会再收到、也不再整理）。'
        + '适合「这件事本来就该由 ta 来做」的情况（比如用户问了更适合另一个 Bot 的问题）。只用于用户直接发起的任务；这一轮不能同时派出别的任务。'
        + '对方看不到你和用户的聊天，除了用户原话，交接说明里要写清背景、已经做了什么、期望的结果。'
        + '转交成功后立刻结束本轮，不要再向用户说别的内容。对方失败或被停止时，会回到你这里，由你告诉用户怎么办。'
        + '想自己保持负责人、让对方只做一部分，用 delegate_task。',
      inputSchema: delegateInput.omit({ continueConversationId: true, waitMinutes: true }),
      execute: (args) => delegateCommon(args, true),
    }),
    stop_delegation: tool({
      description: '停掉这个对话之前委派出去、还没做完的任务（比如超时了、或者用户不需要了）。它再往下派的任务也一起停。',
      inputSchema: z.object({ runId: z.string().describe('委派返回的 runId，或进展报告里的任务 ID') }),
      execute: async ({ runId }) => {
        const [child] = await db.select().from(schema.runs).where(and(eq(schema.runs.id, runId), eq(schema.runs.parentConversationId, ctx.conversationId), eq(schema.runs.trigger, 'delegate')));
        if (!child) return { error: '找不到这个对话委派出去的这个任务' };
        if (!['queued', 'running', 'waiting_approval'].includes(child.status)) return { ok: true, note: `它已经结束了（${child.status}）` };
        const { cancelRun } = await import('../../lib/run-control.js');
        const more = await cancelRun(child, { cascade: true, quiet: true });
        return { ok: true, stopped: 1 + more };
      },
    }),
    get_current_time: tool({
      description: '获取当前日期时间',
      inputSchema: z.object({ timezone: z.string().optional() }),
      execute: async ({ timezone = 'Asia/Shanghai' }) => ({
        iso: new Date().toISOString(),
        local: new Date().toLocaleString('zh-CN', { timeZone: timezone }),
        timezone,
      }),
    }),
  };
}
