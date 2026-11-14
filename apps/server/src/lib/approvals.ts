import { eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { toolTitle } from '../agent/tool-names.js';
import { audit, type Actor } from './audit.js';
import { MAX_RULES_PER_EFFECT, ruleFromExample } from './policy.js';
import { approvalChannel } from './events.js';
import { redis } from './redis.js';

type Approval = typeof schema.approvals.$inferSelect;
export type Decision = 'approve' | 'deny' | 'always';

/** 处理一个审批决定（网页和 Telegram 共用） */
export async function decideApproval(a: Approval, decision: Decision, actor: Actor, teamId: string) {
  if (a.status !== 'pending') throw Object.assign(new Error(`该审批已经是 ${a.status} 状态`), { statusCode: 409 });
  // “接管”只能允许或取消，不能“始终允许”
  if (decision === 'always' && a.toolName === 'request_human_takeover') decision = 'approve';
  const status = decision === 'deny' ? 'denied' : 'approved';
  if (decision === 'always') {
    const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, a.botId));
    // 命令：只放行同一类（例如 git status *），不是所有命令；其他工具：整个工具放行
    const rule = ruleFromExample(a.toolName, a.input);
    if (bot && rule) {
      const rules = bot.approvalRules ?? [];
      if (!rules.some((r) => r.effect === 'allow' && r.tool === rule.tool && r.pattern === rule.pattern) && rules.filter((r) => r.effect === 'allow').length < MAX_RULES_PER_EFFECT) {
        await db.update(schema.bots).set({ approvalRules: [...rules, rule] }).where(eq(schema.bots.id, bot.id));
      }
    } else if (bot && !bot.alwaysAllow.includes(a.toolName)) {
      await db.update(schema.bots).set({ alwaysAllow: [...bot.alwaysAllow, a.toolName] }).where(eq(schema.bots.id, bot.id));
    }
  }
  await db.update(schema.approvals).set({ status, decidedAt: new Date() }).where(eq(schema.approvals.id, a.id));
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
