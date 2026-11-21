import { and, eq, sql } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { toolTitle } from '../agent/tool-names.js';
import { audit, type Actor } from './audit.js';
import { MAX_RULES_PER_EFFECT, ruleFromExample } from './policy.js';
import { applyProposal } from './rule-classifier.js';
import { approvalChannel } from './events.js';
import { redis } from './redis.js';
import { USER_FORM_TOOL } from './user-form-fields.js';
import { publishTeam } from './notify.js';

type Approval = typeof schema.approvals.$inferSelect;
export type Decision = 'approve' | 'deny' | 'always';

/** 处理一个审批决定（网页和 Telegram 共用） */
export async function decideApproval(a: Approval, decision: Decision, actor: Actor, teamId: string) {
  if (a.toolName === USER_FORM_TOOL) throw Object.assign(new Error('请在对话中填写表单'), { statusCode: 400 });
  if (a.status !== 'pending') throw Object.assign(new Error(`该审批已经是 ${a.status} 状态`), { statusCode: 409 });
  // “接管”只能允许或取消，不能“始终允许”
  if (decision === 'always' && a.toolName === 'request_human_takeover') decision = 'approve';
  // 任务级授权本身就是一次性的范围（24 小时）：「始终允许」也只算这一次，绝不能把申请授权的工具设成始终允许
  if (decision === 'always' && a.toolName === 'request_task_permissions') decision = 'approve';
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
  await db.update(schema.approvals).set({ status, decidedAt: new Date() }).where(eq(schema.approvals.id, a.id));
  await publishTeam(teamId, { type: 'bots-changed' });
  await redis.rpush(approvalChannel(a.id), status);
  await redis.expire(approvalChannel(a.id), 3600);
  await audit({
    teamId,
    actor,
    action: 'approval.decide',
    target: { type: 'conversation', id: a.conversationId },
    summary: `${decision === 'deny' ? '拒绝' : decision === 'always' ? '始终允许' : '允许'}「${toolTitle(a.toolName)}」`,
    detail: { approvalId: a.id, tool: a.toolName, input: a.input, runId: a.runId },
    status: decision === 'deny' ? 'denied' : 'ok',
  });
  return status;
}
