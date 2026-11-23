import { tool } from 'ai';
import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import type { RunContext } from '../agent/approval.js';
import { approvalChannel, publish } from './events.js';
import { newId } from './id.js';
import { createRedis, redis } from './redis.js';
import { markWaiting } from './slots.js';
import { notify, publishTeam } from './notify.js';
import { USER_FORM_TOOL, formDefinitionError, userFormSchema, validateFormValues, type FormValues, type UserFormFields } from './user-form-fields.js';

const approvals = schema.approvals;
type StoredForm = { form: UserFormFields; toolCallId: string; values?: FormValues };
type FormRow = typeof approvals.$inferSelect;

function view(row: FormRow) {
  const { form, toolCallId, values } = row.input as StoredForm;
  return { id: row.id, runId: row.runId, toolCallId, ...form, values, status: row.status };
}

export async function listUserForms(conversationId: string, runIds: string[]) {
  if (!runIds.length) return [];
  const rows = await db.select().from(approvals).where(and(eq(approvals.conversationId, conversationId),
    eq(approvals.toolName, USER_FORM_TOOL), inArray(approvals.runId, runIds))).orderBy(asc(approvals.createdAt), asc(approvals.id));
  return rows.map(view);
}

export async function submitUserForm(row: FormRow, values: FormValues) {
  if (row.toolName !== USER_FORM_TOOL) return { missing: true } as const;
  if (row.status === 'approved') return { form: view(row) };
  if (row.status !== 'pending') return { closed: true } as const;
  const input = row.input as StoredForm;
  const { form } = input;
  const checked = validateFormValues(form, values);
  if (Object.keys(checked.errors).length) return { errors: checked.errors };

  const [saved] = await db.update(approvals)
    .set({ status: 'approved', decidedAt: new Date(), input: { ...input, values: checked.values } })
    .where(and(eq(approvals.id, row.id), eq(approvals.status, 'pending'),
      sql`exists (select 1 from runs where id = ${row.runId} and status in ('running', 'waiting_approval'))`))
    .returning();
  if (!saved) {
    const [current] = await db.select().from(approvals).where(eq(approvals.id, row.id));
    return current?.status === 'approved' ? { form: view(current) } : { closed: true } as const;
  }
  // 数据库记录是提交凭据，Redis 仅负责唤醒；即使响应或唤醒丢失，也以第一次成功提交内容为准。
  await redis.multi().rpush(approvalChannel(row.id), 'approved').expire(approvalChannel(row.id), 3600).exec().catch(() => {});
  return { form: view(saved) };
}

/** 创建表单并等用户提交。notice：要不要给用户发一条通知（本机 Agent 的提问；模型 Bot 的表单本来就在对话里） */
export async function requestForm(ctx: RunContext, form: UserFormFields, toolCallId: string, notice?: { title: string; body: string }) {
  const id = newId('frm');
  const created = await db.transaction(async (tx) => {
    const [run] = await tx.select({ status: schema.runs.status }).from(schema.runs).where(eq(schema.runs.id, ctx.runId)).for('update');
    if (ctx.abortSignal?.aborted || !run || !['running', 'waiting_approval'].includes(run.status)) return false;
    const [pending] = await tx.select({ id: approvals.id }).from(approvals)
      .where(and(eq(approvals.runId, ctx.runId), eq(approvals.toolName, USER_FORM_TOOL), eq(approvals.status, 'pending'))).limit(1);
    if (pending) return false;
    await tx.insert(approvals).values({ id, runId: ctx.runId, conversationId: ctx.conversationId, botId: ctx.bot.id, toolName: USER_FORM_TOOL, input: { form, toolCallId } });
    await tx.update(schema.runs).set({ status: 'waiting_approval' }).where(eq(schema.runs.id, ctx.runId));
    return true;
  });
  if (!created) return { error: '当前任务已结束或已有表单等待填写。' };

  const refresh = () => Promise.all([
    publish(ctx.conversationId, { type: 'conversation-updated', conversationId: ctx.conversationId }),
    publishTeam(ctx.bot.teamId, { type: 'bots-changed' }),
  ]);
  const connection = createRedis();
  const disconnect = () => connection.disconnect();
  ctx.abortSignal?.addEventListener('abort', disconnect, { once: true });
  const deadline = Date.now() + config.approvalTimeoutMs;
  try {
    await markWaiting(ctx.runId, true);
    await refresh();
    // 不带 approvalId：渠道（Telegram / 飞书 / Slack）里不会出现「允许 / 拒绝」按钮，只是提醒用户回到对话里回答
    if (notice) await notify({ botId: ctx.bot.id, conversationId: ctx.conversationId, runId: ctx.runId, kind: 'approval', title: notice.title, body: notice.body }).catch((e) => console.error('[notify]', e));
    while (!ctx.abortSignal?.aborted && Date.now() < deadline) {
      const [row] = await db.select().from(approvals).where(eq(approvals.id, id));
      if (!row || row.status !== 'pending') break;
      await connection.blpop(approvalChannel(id), 5).catch(async () => {
        if (!ctx.abortSignal?.aborted) await new Promise((resolve) => setTimeout(resolve, 1000));
      });
    }
    await db.update(approvals).set({ status: ctx.abortSignal?.aborted ? 'denied' : 'expired', decidedAt: new Date() })
      .where(and(eq(approvals.id, id), eq(approvals.status, 'pending')));
    if (ctx.abortSignal?.aborted) throw new Error('任务已停止');
    const [row] = await db.select().from(approvals).where(eq(approvals.id, id));
    if (row?.status === 'approved') return { values: (row.input as StoredForm).values };
    return { error: row?.status === 'denied' ? '表单已取消。' : '等待填写超时，请告诉用户还有哪些信息需要补充。' };
  } finally {
    ctx.abortSignal?.removeEventListener('abort', disconnect);
    disconnect();
    await db.update(approvals).set({ status: 'expired', decidedAt: new Date() })
      .where(and(eq(approvals.id, id), eq(approvals.status, 'pending')));
    const [other] = await db.select({ id: approvals.id }).from(approvals)
      .where(and(eq(approvals.runId, ctx.runId), eq(approvals.status, 'pending'), ne(approvals.id, id))).limit(1);
    if (!other) {
      await markWaiting(ctx.runId, false);
      await db.update(schema.runs).set({ status: 'running' })
        .where(and(eq(schema.runs.id, ctx.runId), eq(schema.runs.status, 'waiting_approval')));
    }
    await refresh();
  }
}

/** notify：本机 Agent 通过桥用这个工具时，人可能不在界面前，要发通知；模型 Bot 的表单本来就在对话里，不用 */
export function userFormTools(ctx: RunContext, opts: { notify?: boolean } = {}) {
  return {
    [USER_FORM_TOOL]: tool({
      description: '当任务缺少会明显影响结果的结构化信息时，在聊天中直接显示表单，等待用户提交并返回字段值。把需要补充的信息一次问齐；已知内容可以预填，能合理默认的内容直接继续，单个开放问题可用文字询问。仅填写普通任务参数；凭据、验证码和付款卡信息使用保险箱或云电脑接管。表单返回后依据答案继续原任务。',
      inputSchema: userFormSchema,
      execute: async (form, { toolCallId }) => {
        const error = formDefinitionError(form);
        return error ? { error } : requestForm(ctx, form, toolCallId, opts.notify ? { title: `${ctx.bot.name} 想问你：${form.title}`, body: `${form.fields[0].label}\n请回到对话里回答。`.slice(0, 300) } : undefined);
      },
    }),
  };
}
