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
type StoredForm = { form: UserFormFields; toolCallId: string; values?: FormValues; expiresAt?: string; dismissReason?: string };
type FormRow = typeof approvals.$inferSelect;

export function viewUserForm(row: FormRow) {
  const { form, toolCallId, values, expiresAt, dismissReason } = row.input as StoredForm;
  const createdAt = row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt);
  const resolvedExpiresAt = expiresAt ?? new Date(new Date(createdAt).getTime() + config.formTimeoutMs).toISOString();
  return {
    id: row.id,
    runId: row.runId,
    toolCallId,
    ...form,
    values,
    status: row.status,
    createdAt,
    expiresAt: resolvedExpiresAt,
    ...(dismissReason ? { dismissReason } : {}),
  };
}

export async function listUserForms(conversationId: string, runIds: string[]) {
  if (!runIds.length) return [];
  const rows = await db
    .select({ form: approvals, runStatus: schema.runs.status })
    .from(approvals)
    .leftJoin(schema.runs, eq(schema.runs.id, approvals.runId))
    .where(and(eq(approvals.conversationId, conversationId), eq(approvals.toolName, USER_FORM_TOOL), inArray(approvals.runId, runIds)))
    .orderBy(asc(approvals.createdAt), asc(approvals.id));

  const now = Date.now();
  const staleIds: string[] = [];
  for (const r of rows) {
    if (r.form.status !== 'pending') continue;
    const activeRun = r.runStatus === 'running' || r.runStatus === 'waiting_approval';
    const exp = Date.parse((r.form.input as StoredForm).expiresAt ?? '') || r.form.createdAt.getTime() + config.formTimeoutMs;
    if (!activeRun || now >= exp) {
      staleIds.push(r.form.id);
      r.form.status = 'expired';
    }
  }
  if (staleIds.length) {
    await db
      .update(approvals)
      .set({ status: 'expired', decidedAt: new Date() })
      .where(and(inArray(approvals.id, staleIds), eq(approvals.status, 'pending')))
      .catch(() => {});
  }
  return rows.map((r) => viewUserForm(r.form));
}

export async function submitUserForm(row: FormRow, values: FormValues) {
  if (row.toolName !== USER_FORM_TOOL) return { missing: true } as const;
  if (row.status === 'approved') return { form: viewUserForm(row) };
  if (row.status !== 'pending') return { closed: true, status: row.status } as const;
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
    return current?.status === 'approved' ? { form: viewUserForm(current) } : { closed: true, status: current?.status ?? 'expired' } as const;
  }
  // 数据库记录是提交凭据，Redis 仅负责唤醒；即使响应或唤醒丢失，也以第一次成功提交内容为准。
  await redis.multi().rpush(approvalChannel(row.id), 'approved').expire(approvalChannel(row.id), 3600).exec().catch(() => {});
  return { form: viewUserForm(saved) };
}

/** 跳过 / 取消待填写表单：不强杀整个任务，让 Bot 按默认方案或上下文继续 */
export async function dismissUserForm(row: FormRow, reason?: string) {
  if (row.toolName !== USER_FORM_TOOL) return { missing: true } as const;
  if (row.status === 'denied') return { form: viewUserForm(row) };
  if (row.status !== 'pending') return { closed: true, status: row.status } as const;
  const input = row.input as StoredForm;
  const cleanReason = reason?.trim().slice(0, 300) || undefined;
  const [saved] = await db.update(approvals)
    .set({ status: 'denied', decidedAt: new Date(), input: { ...input, ...(cleanReason ? { dismissReason: cleanReason } : {}) } })
    .where(and(eq(approvals.id, row.id), eq(approvals.status, 'pending'),
      sql`exists (select 1 from runs where id = ${row.runId} and status in ('running', 'waiting_approval'))`))
    .returning();
  if (!saved) {
    const [current] = await db.select().from(approvals).where(eq(approvals.id, row.id));
    return current?.status === 'denied' ? { form: viewUserForm(current) } : { closed: true, status: current?.status ?? 'expired' } as const;
  }
  await redis.multi().rpush(approvalChannel(row.id), 'denied').expire(approvalChannel(row.id), 3600).exec().catch(() => {});
  return { form: viewUserForm(saved) };
}

/** 创建表单并等用户提交。notice：给用户发一条通知（正在看当前对话时前端会自动静默标已读，不打扰） */
export async function requestForm(ctx: RunContext, form: UserFormFields, toolCallId: string, notice?: { title: string; body: string }) {
  const id = newId('frm');
  const deadline = Date.now() + config.formTimeoutMs;
  const expiresAt = new Date(deadline).toISOString();
  const created = await db.transaction(async (tx) => {
    const [run] = await tx.select({ status: schema.runs.status }).from(schema.runs).where(eq(schema.runs.id, ctx.runId)).for('update');
    if (ctx.abortSignal?.aborted || !run || !['running', 'waiting_approval'].includes(run.status)) return false;
    const [pending] = await tx.select({ id: approvals.id }).from(approvals)
      .where(and(eq(approvals.runId, ctx.runId), eq(approvals.toolName, USER_FORM_TOOL), eq(approvals.status, 'pending'))).limit(1);
    if (pending) return false;
    await tx.insert(approvals).values({ id, runId: ctx.runId, conversationId: ctx.conversationId, botId: ctx.bot.id, toolName: USER_FORM_TOOL, input: { form, toolCallId, expiresAt } });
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
    const [expiredRow] = await db.update(approvals).set({ status: ctx.abortSignal?.aborted ? 'denied' : 'expired', decidedAt: new Date() })
      .where(and(eq(approvals.id, id), eq(approvals.status, 'pending')))
      .returning();
    if (ctx.abortSignal?.aborted) throw new Error('任务已停止');
    const [row] = await db.select().from(approvals).where(eq(approvals.id, id));
    if (row?.status === 'approved') return { values: (row.input as StoredForm).values };
    if (row?.status === 'denied') {
      const reason = (row.input as StoredForm).dismissReason;
      return {
        skipped: true,
        note: reason
          ? `用户跳过了这个表单（说明：${reason}）。请结合上下文按合理默认方案处理，或简短回复说明。`
          : '用户跳过了这个表单。请按合理默认方案继续处理，或简短说明你的默认选择。',
      };
    }
    if (expiredRow && notice) {
      await notify({
        botId: ctx.bot.id,
        conversationId: ctx.conversationId,
        runId: ctx.runId,
        kind: 'approval',
        title: `表单已超时：${form.title}`,
        body: '超过等待时间，可回到对话展开原表单补填并直接发给 Bot 继续。',
      }).catch(() => {});
    }
    return { error: '等待填写超时。不要替用户盲目拍板：请简短说明你还在等哪些信息，用户可以随时展开超时表单补填并继续。' };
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
        return error ? { error } : requestForm(ctx, form, toolCallId, opts.notify ? { title: `${ctx.bot.name} 想问你：${form.title}`, body: `${form.fields[0].label}\n可在对话或「待我处理」里填写。`.slice(0, 300) } : undefined);
      },
    }),
  };
}
