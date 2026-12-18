import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { toolTitle } from '../agent/tool-names.js';
import { audit, type Actor } from './audit.js';
import { MAX_RULES_PER_EFFECT, ruleFromExample } from './policy.js';
import { applyProposal } from './rule-classifier.js';
import { approvalChannel } from './events.js';
import { redis } from './redis.js';
import { USER_FORM_TOOL } from './user-form-fields.js';
import { applyDecision, CHANGE_SET_TOOL } from './change-sets.js';
import { publishTeam } from './notify.js';

type Approval = typeof schema.approvals.$inferSelect;
/** routine：允许这一次，并且以后这个定时任务在这个网站上的同类操作都不再问（写进定时任务的常驻授权） */
export type Decision = 'approve' | 'deny' | 'always' | 'routine';

/**
 * 这次审批是谁要的：审批所在对话里说过话的成员，加上委派链往上各层对话、群聊子线程所属群聊里说过话的成员。
 * 定时任务、邮件、Webhook 触发的没有人说过话，返回空集合（只有管理员能批）。
 */
export async function approvalRequesters(a: Pick<Approval, 'runId' | 'conversationId'>): Promise<Set<string>> {
  const convs = new Set<string>([a.conversationId]);
  let runId: string | null = a.runId;
  for (let i = 0; runId && i < 10; i++) {
    const [r]: { conversationId: string; parentRunId: string | null; parentConversationId: string | null }[] = await db
      .select({ conversationId: schema.runs.conversationId, parentRunId: schema.runs.parentRunId, parentConversationId: schema.runs.parentConversationId })
      .from(schema.runs)
      .where(eq(schema.runs.id, runId));
    if (!r) break;
    convs.add(r.conversationId);
    if (r.parentConversationId) convs.add(r.parentConversationId);
    runId = r.parentRunId;
  }
  const parents = await db
    .select({ p: schema.conversations.parentConversationId })
    .from(schema.conversations)
    .where(inArray(schema.conversations.id, [...convs]));
  for (const { p } of parents) if (p) convs.add(p);
  const rows = await db
    .selectDistinct({ u: schema.messages.authorUserId })
    .from(schema.messages)
    .where(and(inArray(schema.messages.conversationId, [...convs]), eq(schema.messages.role, 'user'), isNotNull(schema.messages.authorUserId)));
  return new Set(rows.map((r) => r.u!).filter(Boolean));
}

/**
 * 谁能做这个审批决定（不能就抛 403）：
 * - 「始终允许」会永久放宽 Bot 的规则：只有团队管理员（和改 Bot 安全设置同一个门槛，见 lib/bot-guard.ts）
 * - 允许 / 拒绝：要这个任务的人（在对话里说过话的成员），或团队管理员
 * ADMIN_TOKEN（actor 是 system）按所有者算。
 */
export async function assertMayDecide(a: Approval, decision: Decision, actor: Actor, teamId: string) {
  const role = await actorRole(actor, teamId);
  if (role === 'admin') return;
  if (decision === 'always') throw Object.assign(new Error('「始终允许」会永久放宽这个 Bot 的规则，只有团队管理员可以选；你可以只允许这一次'), { statusCode: 403 });
  if (decision === 'routine') throw Object.assign(new Error('「以后这个定时任务都允许」会改定时任务的常驻授权，只有团队管理员可以选；你可以只允许这一次'), { statusCode: 403 });
  await assertRequester(a, actor);
}

/** 操作者是管理员（含 ADMIN_TOKEN）还是普通成员；不是团队成员抛 403 */
async function actorRole(actor: Actor, teamId: string): Promise<'admin' | 'member'> {
  if (actor.type === 'system') return 'admin';
  if (actor.type !== 'user' || !actor.id) throw Object.assign(new Error('只有团队成员可以处理审批'), { statusCode: 403 });
  const [m] = await db.select({ role: schema.memberships.role }).from(schema.memberships).where(and(eq(schema.memberships.teamId, teamId), eq(schema.memberships.userId, actor.id)));
  if (!m) throw Object.assign(new Error('只有团队成员可以处理审批'), { statusCode: 403 });
  return m.role === 'owner' || m.role === 'admin' ? 'admin' : 'member';
}

async function assertRequester(ref: Pick<Approval, 'runId' | 'conversationId'>, actor: Actor) {
  if (!actor.id || !(await approvalRequesters(ref)).has(actor.id)) throw Object.assign(new Error('这个任务不是你发起的：只有发起任务的人或团队管理员可以处理'), { statusCode: 403 });
}

/** 和审批同一个门槛：发起任务的人或团队管理员（比如生成并批准回滚单） */
export async function assertRequesterOrAdmin(ref: Pick<Approval, 'runId' | 'conversationId'>, actor: Actor, teamId: string) {
  if ((await actorRole(actor, teamId)) === 'admin') return;
  await assertRequester(ref, actor);
}

/** 处理一个审批决定（网页和各个聊天渠道共用） */
export async function decideApproval(a: Approval, decision: Decision, actor: Actor, teamId: string, opts: { selected?: string[]; note?: string } = {}) {
  if (a.toolName === USER_FORM_TOOL) throw Object.assign(new Error('请在对话中填写表单'), { statusCode: 400 });
  if (a.status !== 'pending') throw Object.assign(new Error(`该审批已经是 ${a.status} 状态`), { statusCode: 409 });
  // “接管”只能允许或取消，不能“始终允许”
  if (decision === 'always' && a.toolName === 'request_human_takeover') decision = 'approve';
  // 任务级授权本身就是一次性的范围（24 小时）：「始终允许」也只算这一次，绝不能把申请授权的工具设成始终允许
  if (decision === 'always' && ['request_task_permissions', 'browser_run_confirm'].includes(a.toolName)) decision = 'approve';
  // 改动单：每张单子单独审，没有「始终允许」
  if (decision === 'always' && a.toolName === CHANGE_SET_TOOL) decision = 'approve';
  await assertMayDecide(a, decision, actor, teamId);
  // 改动单：先把勾选结果写回单子（Bot 收到批准后马上会去读），选错了在这里就报错，审批保持待处理
  if (a.toolName === CHANGE_SET_TOOL) {
    const changeSetId = String((a.input as any)?.changeSetId ?? '');
    await applyDecision(changeSetId, decision === 'deny' ? 'deny' : 'approve', actor.id ?? null, opts.selected);
    const { publish } = await import('./events.js');
    await publish(a.conversationId, { type: 'change-set-updated', changeSetId }).catch(() => {});
  }
  if (decision === 'routine') {
    // 只用于定时任务里的网页操作确认：按这一步所在的网站加进常驻授权
    if (a.toolName !== 'browser_run_confirm') throw Object.assign(new Error('只有定时任务里的网页操作确认可以这样放行'), { statusCode: 400 });
    const { addRoutineSiteGrant, routineOfRun } = await import('./routine-grants.js');
    const routine = await routineOfRun(a.runId);
    if (!routine) throw Object.assign(new Error('这一步不是定时任务发起的'), { statusCode: 400 });
    const grant = await addRoutineSiteGrant(routine, String((a.input as any)?.url ?? ''));
    await audit({ teamId, actor, action: 'routine.grants', target: { type: 'routine', id: routine.id }, summary: `在审批卡片上放行定时任务「${routine.name}」在 ${grant.where} 上的网站操作`, detail: { grant, approvalId: a.id } });
  }
  const status = decision === 'deny' ? 'denied' : 'approved';
  if (decision === 'always') {
    const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, a.botId));
    if (bot && a.toolName === 'request_network_access') {
      // 网络授权：「始终允许」只存这几个域名（不能把整个工具设成始终允许，那样 Bot 以后能自己给自己开任何网站）
      const { normalizeDomains, NETWORK_RULE_TOOL } = await import('./egress.js');
      const rules = bot.approvalRules ?? [];
      const add = normalizeDomains((a.input as any)?.domains).ok
        .filter((d) => !rules.some((r) => r.effect === 'allow' && r.tool === NETWORK_RULE_TOOL && r.pattern === d))
        .map((d) => ({ effect: 'allow' as const, tool: NETWORK_RULE_TOOL, pattern: d }));
      const room = MAX_RULES_PER_EFFECT - rules.filter((r) => r.effect === 'allow').length;
      if (add.length && room > 0) await db.update(schema.bots).set({ approvalRules: [...rules, ...add.slice(0, room)] }).where(eq(schema.bots.id, bot.id));
    } else if (bot && a.proposedRule) {
      // 分类器起草了一条允许规则：存成 Bot 的自然语言允许规则（替换旧规则或追加）
      const next = applyProposal(bot.allowInstructions ?? [], a.proposedRule, a.proposedReplaces);
      if (next) await db.update(schema.bots).set({ allowInstructions: next }).where(eq(schema.bots.id, bot.id));
    } else if (bot && ruleFromExample(a.toolName, a.input)) {
      // 命令：只放行同一类（例如 git status *），不是所有命令；其他工具：整个工具放行
      const rule = ruleFromExample(a.toolName, a.input)!;
      const rules = bot.approvalRules ?? [];
      if (!rules.some((r) => r.effect === 'allow' && r.tool === rule.tool && r.pattern === rule.pattern) && rules.filter((r) => r.effect === 'allow').length < MAX_RULES_PER_EFFECT) {
        await db.update(schema.bots).set({ approvalRules: [...rules, rule] }).where(eq(schema.bots.id, bot.id));
      }
    } else if (bot && a.toolName !== 'bash' && a.toolName !== 'Bash') {
      // 命令生成不了安全的规则（内联代码、eval、sudo…）时只算这一次允许，绝不能把整个 bash 设成始终允许
      const entry = JSON.stringify([a.toolName]);
      await db.update(schema.bots)
        .set({ alwaysAllow: sql`${schema.bots.alwaysAllow} || ${entry}::jsonb` })
        .where(and(eq(schema.bots.id, bot.id), sql`not (${schema.bots.alwaysAllow} @> ${entry}::jsonb)`));
    }
  }
  // 拒绝时写的「改成…」：Bot 收到拒绝后从这里读（requestApprovalWithNote），先写再通知
  const note = decision === 'deny' ? opts.note?.trim().slice(0, 500) || null : null;
  await db.update(schema.approvals).set({ status, decidedAt: new Date(), ...(note ? { note } : {}) }).where(eq(schema.approvals.id, a.id));
  await publishTeam(teamId, { type: 'bots-changed' });
  await redis.rpush(approvalChannel(a.id), status);
  await redis.expire(approvalChannel(a.id), 3600);
  await audit({
    teamId,
    actor,
    action: 'approval.decide',
    target: { type: 'conversation', id: a.conversationId },
    summary: `${decision === 'deny' ? '拒绝' : decision === 'always' ? '始终允许' : decision === 'routine' ? '允许并以后这个定时任务都允许' : '允许'}「${toolTitle(a.toolName)}」`,
    detail: { approvalId: a.id, tool: a.toolName, input: a.input, runId: a.runId, ...(note ? { note } : {}) },
    status: decision === 'deny' ? 'denied' : 'ok',
  });
  return status;
}
