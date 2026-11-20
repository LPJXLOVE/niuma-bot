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
  const status = decision === 'deny' ? 'denied' : 'approved';
  if (decision === 'always') {
    const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, a.botId));
    // 分类器起草了一条允许规则：存成 Bot 的自然语言允许规则（替换旧规则或追加）
    if (bot && a.proposedRule) {
      const next = applyProposal(bot.allowInstructions ?? [], a.proposedRule, a.proposedReplaces);
      if (next) await db.update(schema.bots).set({ allowInstructions: next }).where(eq(schema.bots.id, bot.id));
    } else if (bot && ruleFromExample(a.toolName, a.input)) {
      // 命令：只放行同一类（例如 git status *），不是所有命令；其他工具：整个工具放行
      const rule = ruleFromExample(a.toolName, a.input)!;
      const rules = bot.approvalRules ?? [];
      if (!rules.some((r) => r.effect === 'allow' && r.tool === rule.tool && r.pattern === rule.pattern) && rules.filter((r) => r.effect === 'allow').length < MAX_RULES_PER_EFFECT) {
        await db.update(schema.bots).set({ approvalRules: [...rules, rule] }).where(eq(schema.bots.id, bot.id));
      }
    } else if (bot) {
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
