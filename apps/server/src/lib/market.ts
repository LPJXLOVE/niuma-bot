/**
 * Bot-Market 对接桥：
 * - 接收来自 Niuma Bot Market 的 HMAC-SHA256 签名派单（POST /api/webhooks/market/orders）
 * - 为每笔订单自动创建隔离 Group Topic（或启动 Factory 流水线）并回传 order.accepted
 * - 整条团队接力或流水线结束后，自动向 Bot-Market 回传签名交付（order.awaiting_studio_review / order.delivered）
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { attachChain, createGroupTopic, groupOutputs, resolveSpeakers, rootGroupOf } from './groups.js';
import { newId } from './id.js';
import { fullReply, notify, publishTeam } from './notify.js';
import { redis } from './redis.js';
import { getSetting, setSetting } from './settings.js';

export const MARKET_HEADERS = {
  deliveryId: 'x-market-delivery-id',
  timestamp: 'x-market-timestamp',
  signature: 'x-market-signature',
} as const;

export interface MarketConfig {
  enabled: boolean;
  webhookSecret: string;
  humanReviewRequired: boolean;
  marketApiUrl?: string;
}

export interface MarketOrderBinding {
  orderId: string;
  teamId: string;
  listingId: string;
  targetType: 'group' | 'factory';
  targetId: string;
  conversationId?: string;
  factoryRunId?: string;
  callbackUrl: string;
  webhookSecret: string;
  humanReviewRequired: boolean;
  revision: number;
  title: string;
  companyName: string;
  startedAt: string;
  status: 'accepted' | 'awaiting_studio_review' | 'delivered' | 'failed';
}

export const DispatchOrderSchema = z.object({
  event: z.enum(['order.dispatched', 'order.revision_requested']),
  orderId: z.string().min(1),
  listingId: z.string().min(1),
  targetType: z.enum(['group', 'factory']),
  targetId: z.string().min(1),
  deliveryMode: z.enum(['remote_relay', 'tenant_deploy']),
  revision: z.number().int().min(0),
  revisionNote: z.string().max(4000).optional(),
  buyerBrief: z.object({
    buyerName: z.string(),
    companyName: z.string(),
    title: z.string(),
    inputs: z.record(z.string(), z.union([z.string(), z.number()])),
    acceptanceChecklist: z.array(z.string()),
  }),
  isolation: z.object({
    topicTitle: z.string(),
    workdir: z.string(),
    ephemeralMemory: z.boolean(),
  }),
  callbackUrl: z.string().url(),
  deadlineAt: z.string(),
});

export type DispatchOrderPayload = z.infer<typeof DispatchOrderSchema>;

const CONFIG_KEY = (teamId: string) => `market:config:${teamId}`;
const ORDER_KEY = (orderId: string) => `market:order:${orderId}`;
const CONV_KEY = (conversationId: string) => `market:conv:${conversationId}`;
const FRUN_KEY = (factoryRunId: string) => `market:frun:${factoryRunId}`;
const ORDER_LIST_KEY = (teamId: string) => `market:orders:${teamId}`;
const DEDUP_KEY = (deliveryId: string) => `market:dlv:${deliveryId}`;

export function signMarketPayload(secret: string, rawBody: string, timestampSec: number): string {
  const digest = createHmac('sha256', secret)
    .update(`${timestampSec}.${rawBody}`)
    .digest('hex');
  return `sha256=${digest}`;
}

export function verifyMarketSignature(params: {
  secret: string;
  rawBody: string;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  nowSec?: number;
  maxSkewSec?: number;
}): { ok: boolean; reason?: string } {
  const { secret, rawBody, timestampHeader, signatureHeader } = params;
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const maxSkewSec = params.maxSkewSec ?? 300;
  if (!timestampHeader || !signatureHeader) return { ok: false, reason: 'missing_signature_headers' };
  const ts = Number(timestampHeader);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > maxSkewSec) {
    return { ok: false, reason: 'timestamp_out_of_range' };
  }
  const expected = signMarketPayload(secret, rawBody, ts);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signatureHeader, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: 'invalid_signature' };
  return { ok: true };
}

export async function getMarketConfig(teamId: string): Promise<MarketConfig | null> {
  const cfg = await getSetting<MarketConfig>(CONFIG_KEY(teamId));
  if (cfg) return cfg;
  if (teamId === 'default' && process.env.MARKET_WEBHOOK_SECRET) {
    return {
      enabled: true,
      webhookSecret: process.env.MARKET_WEBHOOK_SECRET,
      humanReviewRequired: process.env.MARKET_HUMAN_REVIEW !== '0',
      marketApiUrl: process.env.MARKET_API_URL,
    };
  }
  return null;
}

export async function saveMarketConfig(teamId: string, config: MarketConfig): Promise<void> {
  await setSetting(CONFIG_KEY(teamId), config);
}

export async function listMarketOrders(teamId: string): Promise<MarketOrderBinding[]> {
  const ids = (await getSetting<string[]>(ORDER_LIST_KEY(teamId))) ?? [];
  const items = await Promise.all(ids.slice(0, 30).map((id) => getSetting<MarketOrderBinding>(ORDER_KEY(id))));
  return items.filter((i): i is MarketOrderBinding => !!i);
}

async function recordOrderBinding(binding: MarketOrderBinding): Promise<void> {
  await setSetting(ORDER_KEY(binding.orderId), binding);
  if (binding.conversationId) await setSetting(CONV_KEY(binding.conversationId), binding.orderId);
  if (binding.factoryRunId) await setSetting(FRUN_KEY(binding.factoryRunId), binding.orderId);
  const list = (await getSetting<string[]>(ORDER_LIST_KEY(binding.teamId))) ?? [];
  const next = [binding.orderId, ...list.filter((id) => id !== binding.orderId)].slice(0, 50);
  await setSetting(ORDER_LIST_KEY(binding.teamId), next);
}

function headerStr(headers: Record<string, unknown>, key: string): string | undefined {
  const v = headers[key];
  return typeof v === 'string' ? v : undefined;
}

type ResolveTeamResult =
  | { ok: true; teamId: string; config: MarketConfig }
  | { ok: false; code: 'not_configured' | 'missing_headers' | 'timestamp_out_of_range' | 'secret_mismatch'; message: string };

async function resolveAuthedTeam(rawBody: string, headers: Record<string, unknown>): Promise<ResolveTeamResult> {
  const ts = headerStr(headers, MARKET_HEADERS.timestamp);
  const sig = headerStr(headers, MARKET_HEADERS.signature);

  const teams = await db.select({ id: schema.teams.id }).from(schema.teams);
  let enabledCount = 0;
  let sawTimestampOutOfRange = false;

  for (const t of teams) {
    const cfg = await getMarketConfig(t.id);
    if (!cfg || !cfg.enabled || !cfg.webhookSecret) continue;
    enabledCount += 1;
    const check = verifyMarketSignature({ secret: cfg.webhookSecret, rawBody, timestampHeader: ts, signatureHeader: sig });
    if (check.ok) {
      return { ok: true, teamId: t.id, config: cfg };
    }
    if (check.reason === 'timestamp_out_of_range') {
      sawTimestampOutOfRange = true;
    }
  }

  if (enabledCount === 0) {
    return {
      ok: false,
      code: 'not_configured',
      message: 'Niuma Bot 尚未开启对外接单配置：请先前往 Niuma Bot 的 /market 页面打开「开启接单」开关、粘贴同一把密钥并点击保存',
    };
  }
  if (!ts || !sig) {
    return {
      ok: false,
      code: 'missing_headers',
      message: '缺少 Bot-Market 签名请求头（x-market-timestamp / x-market-signature）',
    };
  }
  if (sawTimestampOutOfRange) {
    return {
      ok: false,
      code: 'timestamp_out_of_range',
      message: '签名时间戳超出允许误差（±5 分钟），请检查本机系统时间是否一致',
    };
  }
  return {
    ok: false,
    code: 'secret_mismatch',
    message: '两边签名密钥不一致：请确认 Niuma Bot（/market）与 Bot-Market 保存的是同一把密钥',
  };
}

function buildOrderPrompt(payload: DispatchOrderPayload): string {
  const inputsText = Object.entries(payload.buyerBrief.inputs)
    .map(([k, v]) => `- **${k}**：${String(v)}`)
    .join('\n');
  const checklistText = payload.buyerBrief.acceptanceChecklist.map((c, idx) => `${idx + 1}. ${c}`).join('\n');

  if (payload.event === 'order.revision_requested') {
    return [
      `【Bot-Market 订单返工要求 · 第 ${payload.revision} 次修订】`,
      `订单号：${payload.orderId}（甲方：${payload.buyerBrief.companyName}）`,
      `隔离工作目录：${payload.isolation.workdir}`,
      '',
      '## 甲方返工修改意见',
      payload.revisionNote?.trim() || '请根据验收标准补充并完善上一版交付内容。',
      '',
      '## 验收清单（请逐项确认满足）',
      checklistText,
      '',
      '请基于本话题已有上下文完成修改，并输出完整、可直接交付的 Markdown 报告。',
    ].join('\n');
  }

  return [
    `【Bot-Market 外部托管订单 · ${payload.orderId}】`,
    `甲方企业：${payload.buyerBrief.companyName}（对接人：${payload.buyerBrief.buyerName}）`,
    `任务标题：${payload.buyerBrief.title}`,
    `隔离工作目录：${payload.isolation.workdir}（请将中间产物与交付文件写入该目录，切勿混入公共记忆）`,
    `截止时间：${payload.deadlineAt}`,
    '',
    '## 甲方输入信息',
    inputsText || '- （无额外输入）',
    '',
    '## 交付验收标准（必须逐项覆盖）',
    checklistText,
    '',
    '请按团队 SOP 协作完成任务，最终输出清晰、结构化、带事实依据的完整 Markdown 交付报告。',
  ].join('\n');
}

export async function postMarketCallback(
  binding: Pick<MarketOrderBinding, 'callbackUrl' | 'webhookSecret' | 'orderId'>,
  payload: Record<string, unknown>,
): Promise<{ ok: boolean; status?: number; error?: string }> {
  const rawBody = JSON.stringify(payload);
  const ts = Math.floor(Date.now() / 1000);
  const deliveryId = newId('mcb');
  const signature = signMarketPayload(binding.webhookSecret, rawBody, ts);
  try {
    const res = await fetch(binding.callbackUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [MARKET_HEADERS.deliveryId]: deliveryId,
        [MARKET_HEADERS.timestamp]: String(ts),
        [MARKET_HEADERS.signature]: signature,
      },
      body: rawBody,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return { ok: false, status: res.status, error: text.slice(0, 300) };
    }
    return { ok: true, status: res.status };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

export async function pingMarketConnection(rawBody: string, headers: Record<string, unknown>) {
  const authed = await resolveAuthedTeam(rawBody, headers);
  if (!authed.ok) {
    throw Object.assign(new Error(authed.message), { statusCode: 401 });
  }
  const [teamRow] = await db.select({ id: schema.teams.id, name: schema.teams.name }).from(schema.teams).where(eq(schema.teams.id, authed.teamId));
  const groups = await db
    .select({
      id: schema.conversations.id,
      title: schema.conversations.title,
      members: schema.conversations.members,
      board: schema.conversations.board,
    })
    .from(schema.conversations)
    .innerJoin(schema.bots, eq(schema.bots.id, schema.conversations.botId))
    .where(and(eq(schema.bots.teamId, authed.teamId), eq(schema.conversations.kind, 'group'), isNull(schema.conversations.parentConversationId)));

  const allBotIds = [...new Set(groups.flatMap((g) => g.members ?? []))];
  const botRows = allBotIds.length
    ? await db.select({ id: schema.bots.id, name: schema.bots.name, engine: schema.bots.engine }).from(schema.bots).where(inArray(schema.bots.id, allBotIds))
    : [];
  const botById = new Map(botRows.map((b) => [b.id, b]));

  const { listFactories } = await import('./factories.js');
  const factories = await listFactories(authed.teamId);

  return {
    ok: true,
    teamId: authed.teamId,
    teamName: teamRow?.name ?? authed.teamId,
    humanReviewRequired: authed.config.humanReviewRequired,
    groups: groups.map((g) => ({
      id: g.id,
      title: g.title,
      mode: g.board?.project?.mode === 'relay' ? 'relay' : 'discuss',
      sop: g.board?.project?.sop ?? '',
      roles: (g.members ?? []).map((id) => {
        const b = botById.get(id);
        return { id, name: b?.name ?? id, engine: b?.engine ?? 'model' };
      }),
    })),
    factories: factories.map((f) => ({
      id: f.id,
      name: f.name,
      stepCount: f.steps.length,
    })),
  };
}

export async function dispatchMarketOrder(rawBody: string, parsedBody: unknown, headers: Record<string, unknown>) {
  const authed = await resolveAuthedTeam(rawBody, headers);
  if (!authed.ok) {
    throw Object.assign(new Error(authed.message), { statusCode: 401 });
  }

  const payload = DispatchOrderSchema.parse(parsedBody);
  const deliveryId = headerStr(headers, MARKET_HEADERS.deliveryId);
  if (deliveryId) {
    const claimed = await redis.set(DEDUP_KEY(deliveryId), payload.orderId, 'EX', 86_400, 'NX');
    if (!claimed) {
      const existing = await getSetting<MarketOrderBinding>(ORDER_KEY(payload.orderId));
      return { ok: true, duplicate: true, orderId: payload.orderId, topicId: existing?.conversationId };
    }
  }

  const prompt = buildOrderPrompt(payload);
  const existingOrder = await getSetting<MarketOrderBinding>(ORDER_KEY(payload.orderId));

  if (payload.targetType === 'group') {
    let targetConv: typeof schema.conversations.$inferSelect | undefined;
    if (payload.event === 'order.revision_requested' && existingOrder?.conversationId) {
      const [c] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, existingOrder.conversationId));
      targetConv = c;
    }

    if (!targetConv) {
      const [rootCandidate] = await db
        .select()
        .from(schema.conversations)
        .where(and(eq(schema.conversations.id, payload.targetId), eq(schema.conversations.kind, 'group')));
      if (!rootCandidate) {
        throw Object.assign(new Error(`找不到绑定的 Niuma 群聊团队: ${payload.targetId}`), { statusCode: 404 });
      }
      const root = await rootGroupOf(rootCandidate);
      const [ownerBot] = await db.select({ teamId: schema.bots.teamId }).from(schema.bots).where(eq(schema.bots.id, root.botId));
      if (!ownerBot || ownerBot.teamId !== authed.teamId) {
        throw Object.assign(new Error('目标群聊不属于当前已授权团队'), { statusCode: 403 });
      }
      targetConv = await createGroupTopic(root, {
        title: payload.isolation.topicTitle.slice(0, 60),
        goal: `Bot-Market 订单 ${payload.orderId} · 隔离目录 ${payload.isolation.workdir}`,
      });
      await publishTeam(authed.teamId, { type: 'groups-changed' }).catch(() => {});
    }

    const speakers = await resolveSpeakers(targetConv, prompt);
    const speakerId = speakers[0];
    const { startRun } = await import('../queue/index.js');
    const run = await startRun({
      botId: speakerId,
      conversationId: targetConv.id,
      text: prompt,
      trigger: 'user',
    });
    if (speakers.length > 1) await attachChain(run.runId, { queue: speakers.slice(1) });

    const binding: MarketOrderBinding = {
      orderId: payload.orderId,
      teamId: authed.teamId,
      listingId: payload.listingId,
      targetType: 'group',
      targetId: payload.targetId,
      conversationId: targetConv.id,
      callbackUrl: payload.callbackUrl,
      webhookSecret: authed.config.webhookSecret,
      humanReviewRequired: authed.config.humanReviewRequired,
      revision: payload.revision,
      title: payload.buyerBrief.title,
      companyName: payload.buyerBrief.companyName,
      startedAt: new Date().toISOString(),
      status: 'accepted',
    };
    await recordOrderBinding(binding);

    // 异步回传 order.accepted，不阻塞当前 Webhook 响应
    postMarketCallback(binding, {
      event: 'order.accepted',
      orderId: payload.orderId,
      niumaTopicId: targetConv.id,
      niumaRunId: run.runId,
    }).catch((e) => console.error('[market:accepted]', e));

    return {
      ok: true,
      orderId: payload.orderId,
      niumaTopicId: targetConv.id,
      niumaRunId: run.runId,
    };
  }

  // targetType === 'factory'
  const { runFactory } = await import('./factories.js');
  const frun = await runFactory(authed.teamId, payload.targetId, prompt, 'manual');
  const binding: MarketOrderBinding = {
    orderId: payload.orderId,
    teamId: authed.teamId,
    listingId: payload.listingId,
    targetType: 'factory',
    targetId: payload.targetId,
    factoryRunId: frun.id,
    callbackUrl: payload.callbackUrl,
    webhookSecret: authed.config.webhookSecret,
    humanReviewRequired: authed.config.humanReviewRequired,
    revision: payload.revision,
    title: payload.buyerBrief.title,
    companyName: payload.buyerBrief.companyName,
    startedAt: new Date().toISOString(),
    status: 'accepted',
  };
  await recordOrderBinding(binding);

  postMarketCallback(binding, {
    event: 'order.accepted',
    orderId: payload.orderId,
    niumaTopicId: frun.id,
    niumaRunId: frun.id,
  }).catch((e) => console.error('[market:accepted]', e));

  return {
    ok: true,
    orderId: payload.orderId,
    niumaTopicId: frun.id,
    niumaRunId: frun.id,
  };
}

/** 群聊订单全部 Bot 协作结束后调用：汇总交付内容并签名回传给 Bot-Market */
export async function onMarketGroupIdle(conversationId: string, status: string, lastRunId: string): Promise<void> {
  if (status !== 'succeeded') return;
  const orderId = await getSetting<string>(CONV_KEY(conversationId));
  if (!orderId) return;
  const binding = await getSetting<MarketOrderBinding>(ORDER_KEY(orderId));
  if (!binding) return;

  // 若仍有并行分派子任务在跑，等子任务全部回收后再回传
  const activeFanouts = await db
    .select({ id: schema.fanouts.id })
    .from(schema.fanouts)
    .where(and(eq(schema.fanouts.conversationId, conversationId), isNull(schema.fanouts.completedAt)))
    .limit(1);
  if (activeFanouts.length > 0) return;

  const [msgs, outputs] = await Promise.all([
    db
      .select({ role: schema.messages.role, content: schema.messages.content, botId: schema.messages.authorBotId })
      .from(schema.messages)
      .where(and(eq(schema.messages.conversationId, conversationId), eq(schema.messages.role, 'assistant')))
      .orderBy(asc(schema.messages.seq)),
    groupOutputs(conversationId, 10).catch(() => []),
  ]);

  const botIds = [...new Set(msgs.map((m) => m.botId).filter((id): id is string => !!id))];
  const botRows = botIds.length
    ? await db.select({ id: schema.bots.id, name: schema.bots.name }).from(schema.bots).where(inArray(schema.bots.id, botIds))
    : [];
  const reportMarkdown = fullReply(msgs.map((m) => m.content)).trim() || '团队已完成执行，请查收附件与结果。';
  const durationSeconds = Math.max(1, Math.round((Date.now() - Date.parse(binding.startedAt)) / 1000));
  const event = binding.humanReviewRequired ? 'order.awaiting_studio_review' : 'order.delivered';

  const artifacts = (outputs as any[])
    .filter((a) => a?.path || a?.title)
    .slice(0, 8)
    .map((a) => ({
      name: String(a.title || a.path || 'deliverable'),
      mimeType: a.kind === 'page' ? 'text/html' : 'application/octet-stream',
      sizeKb: 16,
      url: a.slug ? `/api/share/${a.slug}` : `/api/artifacts/${a.id}`,
    }));

  const cbRes = await postMarketCallback(binding, {
    event,
    orderId: binding.orderId,
    niumaTopicId: conversationId,
    niumaRunId: lastRunId,
    summary: binding.humanReviewRequired
      ? `Niuma 团队已完成「${binding.title}」初稿，等待团长审批放行。`
      : `Niuma 团队已完成「${binding.title}」交付，请甲方查收验收。`,
    reportMarkdown,
    artifacts,
    executionMetrics: {
      durationSeconds,
      botsInvolved: botRows.map((b) => b.name),
      estimatedCostCents: 0,
    },
  });

  if (cbRes.ok) {
    binding.status = binding.humanReviewRequired ? 'awaiting_studio_review' : 'delivered';
    await setSetting(ORDER_KEY(binding.orderId), binding);
    if (binding.humanReviewRequired && botIds[0]) {
      await notify({
        botId: botIds[0],
        conversationId,
        runId: lastRunId,
        kind: 'done',
        title: `Market 订单待团长审校：${binding.companyName}`,
        body: `订单 ${binding.orderId} 初稿已回传 Bot-Market，请前往团长工作台抽检并点击放行交付。`,
      }).catch(() => {});
    }
  } else {
    console.error('[market:callback-failed]', binding.orderId, cbRes);
  }
}

/** 流水线订单全部步骤结束后调用 */
export async function onMarketFactoryFinished(run: {
  id: string;
  status: string;
  steps: { botName: string; result: string | null }[];
}): Promise<void> {
  if (run.status !== 'succeeded') return;
  const orderId = await getSetting<string>(FRUN_KEY(run.id));
  if (!orderId) return;
  const binding = await getSetting<MarketOrderBinding>(ORDER_KEY(orderId));
  if (!binding) return;

  const lastResult = [...run.steps].reverse().find((s) => s.result)?.result ?? '流水线执行完成。';
  const durationSeconds = Math.max(1, Math.round((Date.now() - Date.parse(binding.startedAt)) / 1000));
  const event = binding.humanReviewRequired ? 'order.awaiting_studio_review' : 'order.delivered';

  const cbRes = await postMarketCallback(binding, {
    event,
    orderId: binding.orderId,
    niumaTopicId: run.id,
    niumaRunId: run.id,
    summary: binding.humanReviewRequired
      ? `Niuma 流水线已完成「${binding.title}」初稿，等待团长审校放行。`
      : `Niuma 流水线已完成「${binding.title}」交付，请甲方查收验收。`,
    reportMarkdown: lastResult,
    executionMetrics: {
      durationSeconds,
      botsInvolved: run.steps.map((s) => s.botName),
      estimatedCostCents: 0,
    },
  });

  if (cbRes.ok) {
    binding.status = binding.humanReviewRequired ? 'awaiting_studio_review' : 'delivered';
    await setSetting(ORDER_KEY(binding.orderId), binding);
  }
}
