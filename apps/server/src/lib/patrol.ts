/**
 * 巡视：定时任务打开「巡视」后，那次运行只看不改。
 *
 * - 只读由系统强制，不靠提示词：智能模式本来要问用户的操作（提交、发送、删除、付款、连接器写入……）直接拒绝，
 *   不弹审批、不打扰；用户的「始终允许」、允许规则、任务授权在巡视里都不算数（见 guard.ts、approval.ts）；
 *   本机 Agent（Claude Code / Codex）以只读模式启动（见 external.ts）。
 * - Bot 用 report_findings 把发现的问题写成建议：每条写清楚问题、依据、建议怎么做。
 * - 运行结束：有新发现就发一条汇总通知（IM 里每条带「去做」按钮）；没有发现什么都不发。
 * - 用户点「去做」：新开一个对话、按平常的流程执行（该问的照样问，批量修改走改动单）。
 */
import { createHash } from 'node:crypto';
import { tool } from 'ai';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import type { RunContext } from '../agent/approval.js';
import { inferMcpToolAccess, type McpToolAccess } from './mcp-approval.js';
import { newId } from './id.js';

export const PATROL_TOOL = 'report_findings';
export const MAX_FINDINGS = 20;
/** 汇总通知里带「去做」按钮的条数（IM 卡片放不下太多按钮） */
export const MAX_FINDING_BUTTONS = 5;
/** 忽略过的同一件事多久之内不再报 */
const DISMISS_QUIET_MS = 7 * 86_400_000;
/** 点过「去做」的同一件事多久之内不再报（给执行留出时间） */
const ACCEPT_QUIET_MS = 86_400_000;

type Suggestion = typeof schema.suggestions.$inferSelect;
interface Actor { type: string; id?: string | null; name?: string }

/** 这次运行是不是巡视（按运行所属的定时任务判断；运行开始后改开关不影响正在跑的这次） */
const cache = new Map<string, boolean>();
export async function isPatrolRun(runId: string): Promise<boolean> {
  const hit = cache.get(runId);
  if (hit !== undefined) return hit;
  const [row] = await db
    .select({ patrol: schema.routines.patrol })
    .from(schema.runs)
    .innerJoin(schema.routines, eq(schema.routines.id, schema.runs.routineId))
    .where(eq(schema.runs.id, runId));
  const v = !!row?.patrol;
  if (cache.size > 5000) cache.clear();
  cache.set(runId, v);
  return v;
}

/** 巡视时按「智能」模式判断，且不认用户放宽过的规则：只读的边界不能被「始终允许」打开 */
export function patrolBot<T extends { approvalMode: string; alwaysAllow: string[]; approvalRules?: unknown; allowInstructions?: unknown }>(bot: T): T {
  // 只去掉放宽的（允许规则、始终允许、放行说明）；用户的询问、禁止规则照样算——巡视只会更严
  const rules = Array.isArray(bot.approvalRules) ? bot.approvalRules.filter((r: any) => r?.effect !== 'allow') : [];
  return { ...bot, approvalMode: 'smart', alwaysAllow: [], approvalRules: rules, allowInstructions: '' };
}

/** 点击类操作在巡视里由 patrolCheck 说了算（它比智能模式的关键词更严也更准：链接按网址判断、英文按整词） */
export const PATROL_CLICK_TOOLS = new Set(['browser_click', 'browser_click_xy', 'mobile_tap']);

/**
 * 巡视的只读边界：白名单，不是黑名单。智能模式「认出危险才问」不够——「保存」「更新」「回复」、往输入框打字、
 * 委派给别的 Bot、发布页面，在智能模式里都不用问，但都会改东西。巡视时只放行下面这些「看」的操作，其余一律拒绝。
 */
const PATROL_LOOK = new Set([
  // 搜索、读文件
  'web_search', 'web_fetch', 'list_files', 'read_file', 'Read', 'Glob', 'Grep', 'LS', 'WebSearch', 'WebFetch',
  'cloud_read_file', 'cloud_list_files', 'local_list_nodes', 'local_list_files', 'local_read_file',
  // 看网页（下载只落到云电脑上）
  'browser_snapshot', 'browser_screenshot', 'browser_navigate', 'browser_scroll', 'browser_back', 'browser_wait', 'browser_tabs', 'browser_extract', 'browser_network', 'browser_hover', 'browser_download',
  // 看手机
  'mobile_list_devices', 'mobile_snapshot', 'mobile_screenshot', 'mobile_list_apps', 'mobile_swipe', 'mobile_open_app',
  // Bot 自己的事：计划、回忆、读技能、查时间、查列表；记下发现
  'update_plan', 'recall', 'recall_history', 'remember', 'use_skill', 'enable_tools', 'get_current_time', 'list_bots', 'list_secrets', 'list_routines', 'list_factories', 'list_pollable_tools',
  PATROL_TOOL,
  // 云电脑、手机助手：它们的每一步也按巡视检查（子任务沿用这次运行）
  'cloud_task', 'mobile_task',
]);
/** 点一下可能改东西的按钮文字（比智能模式的 RISKY_LABEL 宽得多：巡视宁可少看一点，也不能改）。英文按整词匹配，「Orders」不算「order」 */
const PATROL_RISKY_ZH = /(支付|付款|购买|下单|结算|删除|移除|注销|转账|发送|发布|提交|确认|授权|同意|订阅|退订|保存|存储|更新|修改|编辑|更改|应用|生效|通过|批准|驳回|拒绝|回复|归档|标记|启用|停用|禁用|开启|关闭|上架|下架|改价|调价|添加|新增|新建|创建|加入|移入|移到|移动|取消|撤销|撤回|退款|发货|恢复|重置|清空|上传|导入|同步|邀请|关注|点赞|收藏|投票|分配|指派|完成|接受|领取|兑换|绑定|解绑|登出|退出)/;
const PATROL_RISKY_EN = /\b(pay|buy|purchase|checkout|order|delete|remove|send|publish|post|submit|confirm|authorize|transfer|subscribe|unsubscribe|save|update|edit|change|apply|approve|reject|decline|reply|archive|mark|enable|disable|activate|deactivate|turn on|turn off|toggle|add|create|new|join|move|cancel|revoke|undo|refund|ship|restore|reset|clear|upload|import|sync|invite|follow|like|vote|assign|complete|accept|claim|redeem|bind|unlink|sign out|log ?out)\b/i;
const riskyLabel = (label: string) => PATROL_RISKY_ZH.test(label) || PATROL_RISKY_EN.test(label);
/** 普通链接是打开新页面，只是看；但网址本身像是一个动作的（/delete、?action=cancel、退出登录）不点 */
const MUTATING_HREF = /(delete|remove|cancel|logout|log-out|signout|sign-out|unsubscribe|approve|reject|confirm|refund|action=|do=)/i;
/** 点一下就改状态的控件：勾选框、单选、开关、按下式按钮、文件上传 */
const TOGGLE_ELEMENT = /\[(checkbox|radio|file)\]|\[(已选中|未选中|部分选中|已按下|未按下|文件上传)\]/;

/** 巡视时这一步能不能做：能做返回 null，不能做返回原因 */
export function patrolCheck(
  tool: string,
  input: any,
  decision: { action: string; reason: string },
  labels: Map<string, string>,
  mcpAccess?: McpToolAccess,
): string | null {
  if (PATROL_LOOK.has(tool)) return null;
  switch (tool) {
    case 'browser_click':
    case 'browser_click_xy':
    case 'mobile_tap': {
      const ref = input?.ref !== undefined ? String(input.ref) : undefined;
      const label = (tool === 'browser_click_xy' ? String(input?.label ?? '') : tool === 'mobile_tap' ? String((ref !== undefined && labels.get(`m:${ref}`)) || input?.label || '') : (ref !== undefined && labels.get(ref)) || '').trim();
      if (!label) return '看不出点的是什么，巡视时不点不明确的元素';
      const kind = tool === 'browser_click' && ref !== undefined ? labels.get(`t:${ref}`) ?? '' : '';
      if (TOGGLE_ELEMENT.test(kind)) return `「${label.slice(0, 30)}」是勾选框或开关，点一下就会改设置`;
      // 只有真正换页面的链接算「看」；href="#"、javascript: 的链接其实是按钮，按文字判断
      const href = kind.match(/^a\b.*?-> (\S+)/)?.[1];
      if (href && /^https?:\/\//i.test(href) && !/#[^/]*$/.test(href)) return MUTATING_HREF.test(href) ? `链接「${label.slice(0, 30)}」的网址看起来会执行操作` : null;
      if (riskyLabel(label)) return `点「${label.slice(0, 30)}」可能会改东西`;
      return null;
    }
    case 'browser_press':
    case 'mobile_press_key':
      return /^(Enter|Return)$/i.test(String(input?.key ?? '')) ? '按回车可能会提交表单' : null;
    case 'bash':
    case 'Bash':
    case 'cloud_bash':
      // 只有只读命令能跑：写文件、装软件、跑脚本都算改
      return decision.action === 'allow' && decision.reason === '只读命令' ? null : '巡视时只能运行查看类的命令（ls、cat、grep 这类）';
  }
  if (tool.startsWith('mcp__')) {
    const [, server, ...rest] = tool.split('__');
    const access = mcpAccess ?? inferMcpToolAccess(rest.join('__'), undefined, server);
    return access === 'declared-read' || access === 'inferred-read' ? null : '这个连接器操作可能会修改数据';
  }
  if (/^browser_(type|select|drag|upload|fill_secret)$|^mobile_(type|fill_secret|push_file)$/.test(tool)) return '巡视时不在页面上输入、选择或上传';
  return '巡视时只能查看，不能做这一步';
}

export const patrolRefusal = (reason: string) => ({
  denied: true,
  message: `巡视只读：这一步没有执行（${reason}）。巡视时不能改任何东西，也不会去问用户。如果这件事值得做，把它写进 ${PATROL_TOOL} 的建议里，由用户决定要不要做。`,
});

/** 交给巡视运行的说明（接在定时任务说明后面） */
export const PATROL_INSTRUCTION =
  '【这是一次巡视：只看不改】\n' +
  '- 只读：可以打开页面、点链接、翻页、搜索、看截图、读文件、运行查看类命令（ls、cat、grep）。不能在页面上输入文字、勾选、选下拉框、按回车，不能点保存、提交、回复、发送、删除这类按钮，不能运行会改文件的命令，不能交给别的 Bot 做——系统会直接拒绝，不要尝试，也不要去问用户。要筛选列表时优先改网址参数或点链接。\n' +
  `- 发现需要处理的问题，用 ${PATROL_TOOL} 写成建议：每条写清楚是什么问题、依据（看到的数据、链接、截图路径）、建议怎么做。用户点「去做」后，「建议怎么做」会原样交给你执行，所以要写得具体、能直接照着做。\n` +
  '- 同一类问题合并成一条（例如「3 条差评没回复」），不要一条一条报。\n' +
  '- 没发现需要处理的就不用调用，简短说一句「一切正常」即可。';

const signatureOf = (routineId: string, key: string) => createHash('sha1').update(`${routineId}\n${key.trim().toLowerCase().replace(/\s+/g, ' ')}`).digest('hex').slice(0, 32);

export function patrolTools(ctx: RunContext) {
  return {
    [PATROL_TOOL]: tool({
      description:
        '巡视时报告发现的问题，写成给用户的建议（只在巡视里可用）。用户会在收件箱和通知里看到，点「去做」后才会真正执行。' +
        '同一件事下次巡视还在的话，用同一个 key 报，不会重复打扰用户。',
      inputSchema: z.object({
        findings: z
          .array(z.object({
            title: z.string().min(1).max(80).describe('一句话说清问题，例如「3 条差评超过 24 小时没回复」'),
            detail: z.string().max(600).optional().describe('依据：看到的数据、链接、截图路径'),
            action: z.string().min(1).max(800).describe('建议怎么做：用户点「去做」后原样交给你执行，要具体'),
            key: z.string().max(120).optional().describe('这件事的稳定标识（例如订单号、评价编号），用来去重；不写就按标题去重'),
          }))
          .min(1)
          .max(MAX_FINDINGS),
      }),
      execute: async ({ findings }) => {
        const [run] = await db.select({ routineId: schema.runs.routineId }).from(schema.runs).where(eq(schema.runs.id, ctx.runId));
        if (!run?.routineId || !(await isPatrolRun(ctx.runId))) return { error: '只有巡视任务里能报告发现' };
        const [routine] = await db.select({ name: schema.routines.name }).from(schema.routines).where(eq(schema.routines.id, run.routineId));
        const recorded: string[] = [];
        const skipped: string[] = [];
        for (const f of findings) {
          const signature = signatureOf(run.routineId, f.key || f.title);
          const recent = await db
            .select({ status: schema.suggestions.status, decidedAt: schema.suggestions.decidedAt })
            .from(schema.suggestions)
            .where(and(eq(schema.suggestions.botId, ctx.bot.id), eq(schema.suggestions.signature, signature)))
            .orderBy(desc(schema.suggestions.createdAt))
            .limit(1);
          const last = recent[0];
          const quiet = last && (
            last.status === 'pending' ||
            (last.status === 'dismissed' && Date.now() - (last.decidedAt?.getTime() ?? 0) < DISMISS_QUIET_MS) ||
            (last.status === 'accepted' && Date.now() - (last.decidedAt?.getTime() ?? 0) < ACCEPT_QUIET_MS)
          );
          if (quiet) { skipped.push(f.title); continue; }
          await db.insert(schema.suggestions).values({
            id: newId('sug'),
            teamId: ctx.bot.teamId,
            botId: ctx.bot.id,
            kind: 'patrol',
            title: f.title.slice(0, 100),
            reason: (f.detail ?? '').slice(0, 600),
            payload: { action: f.action, routineId: run.routineId, routineName: routine?.name ?? '', runId: ctx.runId, conversationId: ctx.conversationId },
            signature,
          });
          recorded.push(f.title);
        }
        return {
          recorded: recorded.length,
          ...(skipped.length ? { alreadyReported: skipped, note: '这些之前已经报过（还在等用户处理，或者用户刚处理过），没有重复提醒' } : {}),
          message: recorded.length ? '已记下，巡视结束后会汇总通知用户。' : '都已经报过了，不会重复打扰用户。',
        };
      },
    }),
  };
}

/** 这次巡视新记下的发现 */
export async function findingsOfRun(runId: string) {
  return db
    .select()
    .from(schema.suggestions)
    .where(and(eq(schema.suggestions.kind, 'patrol'), sql`${schema.suggestions.payload}->>'runId' = ${runId}`))
    .orderBy(schema.suggestions.createdAt);
}

/** 巡视结束：有新发现就汇总通知一次，没有什么都不发 */
export async function notifyPatrolFindings(botId: string, runId: string, conversationId: string) {
  const rows = await findingsOfRun(runId);
  if (!rows.length) return 0;
  const name = rows[0].payload.routineName || '巡视';
  const body = rows.map((r, i) => `${i + 1}. ${r.title}${r.reason ? `\n   ${r.reason.replace(/\s+/g, ' ').slice(0, 120)}` : ''}`).join('\n');
  const { notify } = await import('./notify.js');
  await notify({
    botId,
    conversationId,
    runId,
    kind: 'suggestion',
    title: `巡视「${name}」发现 ${rows.length} 件事`,
    body: `${body}\n\n点「去做」才会开始处理；也可以在收件箱里逐条查看或忽略。`,
    findings: rows.slice(0, MAX_FINDING_BUTTONS).map((r) => ({ id: r.id, title: r.title })),
  });
  return rows.length;
}

/** 给模型的执行说明（用户点了「去做」） */
export const findingInstruction = (s: Pick<Suggestion, 'title' | 'reason' | 'payload'>) =>
  `【巡视建议：去做】${s.title}\n` +
  (s.reason ? `依据：${s.reason}\n` : '') +
  `要做的事：${s.payload.action}\n\n` +
  '这是巡视时发现的问题，用户点了「去做」。先确认情况还在（可能已经有人处理了），再按平常的流程做：该问用户的照样问，批量修改先用 propose_changes 提改动单。';

/**
 * 用户点「去做」：新开一个对话执行。网页、IM 按钮都走这里。
 * 并发点两次只会开一个任务（按状态原子地改成 accepted）
 */
export async function acceptFinding(s: Suggestion, actor: Actor) {
  if (s.kind !== 'patrol') throw Object.assign(new Error('不是巡视建议'), { statusCode: 400 });
  const [claimed] = await db
    .update(schema.suggestions)
    .set({ status: 'accepted', decidedAt: new Date() })
    .where(and(eq(schema.suggestions.id, s.id), eq(schema.suggestions.status, 'pending')))
    .returning({ id: schema.suggestions.id });
  if (!claimed) throw Object.assign(new Error('这条建议已经处理过了'), { statusCode: 409 });
  const { startRun } = await import('../queue/index.js');
  try {
    const r = await startRun({ botId: s.botId, conversationId: null, text: findingInstruction(s), trigger: 'user', authorUserId: actor.type === 'user' ? actor.id ?? null : null, title: `💡 ${s.title}`.slice(0, 40) });
    await db.update(schema.suggestions).set({ payload: { ...s.payload, acceptedRunId: r.runId, acceptedConversationId: r.conversationId } }).where(eq(schema.suggestions.id, s.id));
    return { runId: r.runId, conversationId: r.conversationId };
  } catch (e) {
    // 没开成：退回待处理，用户可以再点
    await db.update(schema.suggestions).set({ status: 'pending', decidedAt: null }).where(eq(schema.suggestions.id, s.id));
    throw e;
  }
}

/** IM 按钮：按团队找到建议再执行（返回给用户看的一句话） */
export async function acceptFindingFromIm(teamId: string, id: string, actor: Actor): Promise<string> {
  const [s] = await db.select().from(schema.suggestions).where(and(eq(schema.suggestions.id, id), eq(schema.suggestions.teamId, teamId)));
  if (!s || s.kind !== 'patrol') return '建议不存在';
  if (s.status !== 'pending') return '这条建议已经处理过了';
  try {
    await acceptFinding(s, actor);
    return `已开始处理：${s.title}`;
  } catch (e: any) {
    if (e?.statusCode) return e.message;
    throw e;
  }
}
