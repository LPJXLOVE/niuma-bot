/**
 * 运行时「凭据请求卡片」（Secret Request Card）。
 *
 * 当 Bot 在任务中缺少某个 API Key / Token / 网站账号时，调用 `request_secret` 工具在聊天中弹出私密卡片：
 * - 用户可直接输入凭据，或填入 1Password 引用（op://vault/item/field）；
 * - 明文立即加密存入团队保险箱（schema.secrets），绝不写入 approvals、messages 或模型上下文；
 * - 提交或拒绝后通过 Redis 通道唤醒 worker 继续执行。
 */
import { tool } from 'ai';
import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import type { RunContext } from '../agent/approval.js';
import { audit, type Actor } from './audit.js';
import { approvalChannel, publish } from './events.js';
import { newId } from './id.js';
import { notify, publishTeam } from './notify.js';
import { createRedis, redis } from './redis.js';
import { markWaiting } from './slots.js';
import { isOpRef, openSecret, sealSecret, SECRET_NAME } from './vault.js';

export const SECRET_REQUEST_TOOL = 'request_secret';

export const secretRequestSchema = z.object({
  name: z
    .string()
    .trim()
    .toUpperCase()
    .regex(SECRET_NAME, '凭据名称只能用大写字母、数字和下划线，以字母开头，例如 STRIPE_API_KEY')
    .describe('凭据名称（大写字母、数字、下划线，如 GITHUB_TOKEN、STRIPE_API_KEY）'),
  kind: z.enum(['token', 'login', 'note']).default('token').describe('token：API Key / 令牌；login：网站账号密码；note：其他敏感配置'),
  title: z.string().trim().min(1).max(80).describe('展示在卡片顶部的简短标题，例如「需要 Stripe API Key」'),
  reason: z.string().trim().min(1).max(400).describe('向用户说明为什么需要这个凭据以及将用于什么操作'),
  domain: z
    .string()
    .trim()
    .max(200)
    .optional()
    .describe('凭据允许使用的域名（强烈推荐填写，如 api.example.com、github.com；多个用逗号分隔）。token/API Key 用于 http_request 或 proxySecrets 时必须绑定域名'),
});

export type SecretRequestInput = z.infer<typeof secretRequestSchema>;

interface StoredSecretRequest {
  request: SecretRequestInput;
  toolCallId: string;
  bindDomainOnly?: boolean;
  savedAs?: string;
  isOpRef?: boolean;
  opRefPreview?: string | null;
}

type ApprovalRow = typeof schema.approvals.$inferSelect;

export interface SecretRequestView {
  id: string;
  runId: string;
  toolCallId: string;
  name: string;
  kind: 'token' | 'login' | 'note';
  title: string;
  reason: string;
  domain?: string;
  bindDomainOnly?: boolean;
  status: 'pending' | 'approved' | 'denied' | 'expired';
  savedAs?: string;
  isOpRef?: boolean;
  opRefPreview?: string | null;
}

export function mergeSecretDomains(existing: string | null | undefined, incoming: string | null | undefined): string | null {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [existing, incoming]) {
    for (const part of String(raw ?? '').split(/[\s,，;；]+/)) {
      const cleaned = part.trim();
      if (!cleaned) continue;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(cleaned);
    }
  }
  return out.length ? out.join(', ') : null;
}

function view(row: ApprovalRow): SecretRequestView {
  const data = row.input as StoredSecretRequest;
  return {
    id: row.id,
    runId: row.runId,
    toolCallId: data.toolCallId,
    name: data.request.name,
    kind: data.request.kind,
    title: data.request.title,
    reason: data.request.reason,
    domain: data.request.domain,
    bindDomainOnly: data.bindDomainOnly || undefined,
    status: row.status,
    savedAs: data.savedAs,
    isOpRef: data.isOpRef,
    opRefPreview: data.opRefPreview,
  };
}

export async function listSecretRequests(conversationId: string, runIds: string[]): Promise<SecretRequestView[]> {
  if (!runIds.length) return [];
  const rows = await db
    .select()
    .from(schema.approvals)
    .where(and(eq(schema.approvals.conversationId, conversationId), eq(schema.approvals.toolName, SECRET_REQUEST_TOOL), inArray(schema.approvals.runId, runIds)))
    .orderBy(asc(schema.approvals.createdAt), asc(schema.approvals.id));
  return rows.map(view);
}

export async function submitSecretRequest(
  row: ApprovalRow,
  teamId: string,
  payload: { username?: string; password?: string; value?: string },
  actor: Actor,
) {
  if (row.toolName !== SECRET_REQUEST_TOOL) return { missing: true } as const;
  if (row.status === 'approved') return { request: view(row) };
  if (row.status !== 'pending') return { closed: true } as const;

  const data = row.input as StoredSecretRequest;
  const req = data.request;

  // 先查团队保险箱是否已有同名凭据
  const [existing] = await db
    .select()
    .from(schema.secrets)
    .where(and(eq(schema.secrets.teamId, teamId), eq(schema.secrets.name, req.name)));

  let usesOpRef = false;
  let secretRefVal: string | undefined;

  if (data.bindDomainOnly && existing) {
    const incomingDomain = req.domain?.trim();
    if (!incomingDomain) {
      return { error: '缺少要绑定的目标域名' } as const;
    }
    const mergedDomain = mergeSecretDomains(existing.domain, incomingDomain);
    await db
      .update(schema.secrets)
      .set({
        domain: mergedDomain,
        updatedAt: new Date(),
      })
      .where(eq(schema.secrets.id, existing.id));
    await audit({
      teamId,
      actor,
      action: 'secret.update',
      target: { type: 'secret', id: existing.id },
      summary: `通过凭据请求卡片为凭据 ${req.name} 绑定域名 ${incomingDomain}`,
    });
  } else {
    if (req.kind === 'login' && !payload.password?.trim()) {
      return { error: '请填写密码或 1Password 引用（op://...）' } as const;
    }
    if (req.kind !== 'login' && !payload.value?.trim()) {
      return { error: '请填写凭据内容或 1Password 引用（op://...）' } as const;
    }

    secretRefVal = req.kind === 'login' ? payload.password?.trim() : payload.value?.trim();
    usesOpRef = isOpRef(secretRefVal);

    if (existing) {
      const prev = openSecret(existing);
      const next = {
        username: payload.username !== undefined ? payload.username.trim() || undefined : prev.username,
        password: payload.password?.trim() ? payload.password.trim() : prev.password,
        value: payload.value?.trim() ? payload.value.trim() : prev.value,
      };
      await db
        .update(schema.secrets)
        .set({
          description: existing.description || req.reason.slice(0, 200),
          domain: mergeSecretDomains(existing.domain, req.domain),
          valueEnc: sealSecret(next),
          updatedAt: new Date(),
        })
        .where(eq(schema.secrets.id, existing.id));
      await audit({
        teamId,
        actor,
        action: 'secret.update',
        target: { type: 'secret', id: existing.id },
        summary: `通过凭据请求卡片更新凭据 ${req.name}${usesOpRef ? '（1Password 引用）' : ''}`,
      });
    } else {
      const id = newId('sec');
      await db.insert(schema.secrets).values({
        id,
        teamId,
        name: req.name,
        kind: req.kind,
        description: req.reason.slice(0, 200),
        domain: mergeSecretDomains(null, req.domain),
        valueEnc: sealSecret({
          username: payload.username?.trim() || undefined,
          password: payload.password?.trim() || undefined,
          value: payload.value?.trim() || undefined,
        }),
      });
      await audit({
        teamId,
        actor,
        action: 'secret.create',
        target: { type: 'secret', id },
        summary: `通过凭据请求卡片保存凭据 ${req.name}${usesOpRef ? '（1Password 引用）' : ''}`,
      });
    }
  }

  // approvals.input 绝不存放明文，只存已保存的名称与是否为 op:// 引用
  const nextInput: StoredSecretRequest = {
    ...data,
    savedAs: req.name,
    isOpRef: usesOpRef,
    opRefPreview: usesOpRef ? secretRefVal : null,
  };

  const [saved] = await db
    .update(schema.approvals)
    .set({ status: 'approved', decidedAt: new Date(), input: nextInput })
    .where(
      and(
        eq(schema.approvals.id, row.id),
        eq(schema.approvals.status, 'pending'),
        sql`exists (select 1 from runs where id = ${row.runId} and status in ('running', 'waiting_approval'))`,
      ),
    )
    .returning();

  if (!saved) {
    const [current] = await db.select().from(schema.approvals).where(eq(schema.approvals.id, row.id));
    return current?.status === 'approved' ? { request: view(current) } : ({ closed: true } as const);
  }

  await redis.multi().rpush(approvalChannel(row.id), 'approved').expire(approvalChannel(row.id), 3600).exec().catch(() => {});
  return { request: view(saved) };
}

export async function denySecretRequest(row: ApprovalRow) {
  if (row.toolName !== SECRET_REQUEST_TOOL) return { missing: true } as const;
  if (row.status === 'denied') return { request: view(row) };
  if (row.status !== 'pending') return { closed: true } as const;

  const [saved] = await db
    .update(schema.approvals)
    .set({ status: 'denied', decidedAt: new Date() })
    .where(and(eq(schema.approvals.id, row.id), eq(schema.approvals.status, 'pending')))
    .returning();

  if (!saved) return { closed: true } as const;
  await redis.multi().rpush(approvalChannel(row.id), 'denied').expire(approvalChannel(row.id), 3600).exec().catch(() => {});
  return { request: view(saved) };
}

async function requestSecret(ctx: RunContext, request: SecretRequestInput, toolCallId: string) {
  const id = newId('sreq');
  const [existing] = await db
    .select({ id: schema.secrets.id })
    .from(schema.secrets)
    .where(and(eq(schema.secrets.teamId, ctx.bot.teamId), eq(schema.secrets.name, request.name)))
    .limit(1);
  const bindDomainOnly = Boolean(existing && request.domain?.trim());

  const created = await db.transaction(async (tx) => {
    const [run] = await tx.select({ status: schema.runs.status }).from(schema.runs).where(eq(schema.runs.id, ctx.runId)).for('update');
    if (ctx.abortSignal?.aborted || !run || !['running', 'waiting_approval'].includes(run.status)) return false;
    const [pending] = await tx
      .select({ id: schema.approvals.id })
      .from(schema.approvals)
      .where(and(eq(schema.approvals.runId, ctx.runId), eq(schema.approvals.toolName, SECRET_REQUEST_TOOL), eq(schema.approvals.status, 'pending')))
      .limit(1);
    if (pending) return false;
    await tx.insert(schema.approvals).values({
      id,
      runId: ctx.runId,
      conversationId: ctx.conversationId,
      botId: ctx.bot.id,
      toolName: SECRET_REQUEST_TOOL,
      reason: request.reason,
      input: { request, toolCallId, ...(bindDomainOnly ? { bindDomainOnly: true } : {}) } satisfies StoredSecretRequest,
    });
    await tx.update(schema.runs).set({ status: 'waiting_approval' }).where(eq(schema.runs.id, ctx.runId));
    return true;
  });

  if (!created) return { error: '当前任务已结束或已有凭据请求正在等待处理。' };

  const refresh = () =>
    Promise.all([
      publish(ctx.conversationId, { type: 'conversation-updated', conversationId: ctx.conversationId }),
      publishTeam(ctx.bot.teamId, { type: 'bots-changed' }),
    ]);

  await notify({
    botId: ctx.bot.id,
    conversationId: ctx.conversationId,
    runId: ctx.runId,
    kind: 'approval',
    title: bindDomainOnly
      ? `${ctx.bot.name} 请求为凭据 ${request.name} 绑定域名`
      : `${ctx.bot.name} 请求提供凭据：${request.name}`,
    body: request.reason,
    approvalId: id,
  }).catch(() => {});

  const connection = createRedis();
  const disconnect = () => connection.disconnect();
  ctx.abortSignal?.addEventListener('abort', disconnect, { once: true });
  const deadline = Date.now() + config.approvalTimeoutMs;
  try {
    await markWaiting(ctx.runId, true);
    await refresh();
    while (!ctx.abortSignal?.aborted && Date.now() < deadline) {
      const [row] = await db.select().from(schema.approvals).where(eq(schema.approvals.id, id));
      if (!row || row.status !== 'pending') break;
      await connection.blpop(approvalChannel(id), 5).catch(async () => {
        if (!ctx.abortSignal?.aborted) await new Promise((resolve) => setTimeout(resolve, 1000));
      });
    }
    await db
      .update(schema.approvals)
      .set({ status: ctx.abortSignal?.aborted ? 'denied' : 'expired', decidedAt: new Date() })
      .where(and(eq(schema.approvals.id, id), eq(schema.approvals.status, 'pending')));
    if (ctx.abortSignal?.aborted) throw new Error('任务已停止');
    const [row] = await db.select().from(schema.approvals).where(eq(schema.approvals.id, id));
    if (row?.status === 'approved') {
      return {
        ok: true,
        secretName: request.name,
        message: bindDomainOnly
          ? `用户已为凭据 ${request.name} 绑定允许域名 ${request.domain}。现在可以通过 http_request（{{secret:${request.name}}}）或 bash(secrets: ["${request.name}"], proxySecrets: true) 安全使用。`
          : `用户已将凭据 ${request.name} 安全保存到团队保险箱。明文不会出现在对话中；调外部 API 请优先使用 http_request（{{secret:${request.name}}}），下载受保护文件可用 bash(secrets: ["${request.name}"], proxySecrets: true)，填网页用 browser_fill_secret。`,
      };
    }
    return { error: row?.status === 'denied' ? '用户拒绝提供该凭据。' : '等待用户提供凭据超时。' };
  } finally {
    ctx.abortSignal?.removeEventListener('abort', disconnect);
    disconnect();
    await db
      .update(schema.approvals)
      .set({ status: 'expired', decidedAt: new Date() })
      .where(and(eq(schema.approvals.id, id), eq(schema.approvals.status, 'pending')));
    const [other] = await db
      .select({ id: schema.approvals.id })
      .from(schema.approvals)
      .where(and(eq(schema.approvals.runId, ctx.runId), eq(schema.approvals.status, 'pending'), ne(schema.approvals.id, id)))
      .limit(1);
    if (!other) {
      await markWaiting(ctx.runId, false);
      await db
        .update(schema.runs)
        .set({ status: 'running' })
        .where(and(eq(schema.runs.id, ctx.runId), eq(schema.runs.status, 'waiting_approval')));
    }
    await refresh();
  }
}

export function secretRequestTools(ctx: RunContext) {
  return {
    [SECRET_REQUEST_TOOL]: tool({
      description:
        '当任务缺少某个 API Key、令牌或网站登录凭据，或保险箱里已有凭据但未绑定目标域名时，在聊天中弹出私密的「凭据请求卡片」让用户安全录入（支持直接输入或 1Password op:// 引用）或一键确认绑定域名。明文绝不进入聊天记录或上下文，提交后自动写入保险箱；调用时请尽量填上 domain。严禁让用户在聊天框里直接粘贴密码或密钥。',
      inputSchema: secretRequestSchema,
      execute: async (input, { toolCallId }) => requestSecret(ctx, input, toolCallId),
    }),
  };
}
