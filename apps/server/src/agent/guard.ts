import type { ToolSet } from 'ai';
import { and, eq } from 'drizzle-orm';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import { registerFile } from '../lib/artifacts.js';
import { audit } from '../lib/audit.js';
import { redis } from '../lib/redis.js';
import { scrub } from '../lib/vault.js';
import { dotenvSecrets, readsDotenv, stringsIn } from '../lib/dotenv-secrets.js';
import { cancelKey } from '../queue/index.js';
import type { SandboxOpts } from '../lib/policy.js';
import { learnLabels, type LabelStore } from './labels.js';
import { getSandbox, loadSandboxCaps, sandboxCall, sandboxCaps, sandboxEgressEnforced } from '../sandbox/index.js';
import { newId } from '../lib/id.js';
import { UNDO_TTL_SECONDS, undoKey } from '../lib/undo.js';
import { decide, requestApprovalWithNote, type RunContext } from './approval.js';
import { toolTitle } from './tool-names.js';
import { autoReview, bringsExternalContent, bringsPrivateData, markPrivateData, markTainted, needsReview, privateDataBy, taintedBy } from '../lib/auto-review.js';
import { classifyAction, cleanInstructions } from '../lib/rule-classifier.js';
import type { McpToolAccess } from '../lib/mcp-approval.js';

/** 记忆工具的调用记录不放记忆原文（用户删除记忆后，原文不能还留在审计日志里）：只记类型、标题长度和内容长度 */
function memoryToolInput(tool: string, input: unknown) {
  if (tool !== 'remember' || !input || typeof input !== 'object') return input;
  const i = input as { content?: unknown; type?: unknown; title?: unknown };
  return { type: i.type, titleChars: typeof i.title === 'string' ? i.title.length : 0, contentChars: typeof i.content === 'string' ? i.content.length : 0 };
}

const desktopTakeoverKey = (teamId: string) => `takeover:desktop:${teamId}`;

/**
 * 同一台云电脑只有一个 VNC 画面：多个 Bot 同时请求桌面人工接管时按顺序排队，
 * 避免后请求的 Bot 把前台窗口抢走、或同时弹出多张接管卡片让用户困惑。
 */
async function withDesktopTakeoverLease<T>(
  teamId: string,
  runId: string,
  abortSignal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<{ acquired: true; result: T } | { acquired: false; reason: 'cancelled' | 'aborted' | 'expired' }> {
  const key = desktopTakeoverKey(teamId);
  const token = `${runId}:${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
  const ttlMs = 60_000;
  const waitUntil = Date.now() + config.approvalTimeoutMs;
  let locked = false;
  while (Date.now() < waitUntil) {
    if (abortSignal?.aborted) return { acquired: false, reason: 'aborted' };
    try {
      if (await redis.get(cancelKey(runId))) return { acquired: false, reason: 'cancelled' };
      if ((await redis.set(key, token, 'PX', ttlMs, 'NX')) === 'OK') {
        locked = true;
        break;
      }
    } catch {
      // Redis 不可用时不阻塞接管主流程
      return { acquired: true, result: await fn() };
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!locked) return { acquired: false, reason: 'expired' };
  const renew = setInterval(() => {
    redis
      .eval('if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end', 1, key, token, String(ttlMs))
      .catch(() => {});
  }, 20_000);
  renew.unref();
  try {
    return { acquired: true, result: await fn() };
  } finally {
    clearInterval(renew);
    await redis
      .eval('if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end', 1, key, token)
      .catch(() => {});
  }
}

/** 给工具加上审批、取消检查，并把输出里的凭据明文抹掉 */
export function guardTools(ctx: RunContext, tools: ToolSet, needles: string[], toolAccess?: ReadonlyMap<string, McpToolAccess>): ToolSet {
  const out: ToolSet = {};
  const browserOwner = ctx.browserOwner ?? ctx.bot.id;
  const browserCacheKey = ctx.browserOwner ? `${ctx.runId}:${ctx.browserOwner}` : ctx.runId;
  // 最近一次页面快照里元素编号 → 文字，用于判断点的是不是“付款 / 删除”这类按钮
  // 本机 Agent 通过 MCP 调云电脑时每次调用会新建 guardTools，因此同时缓存到 Redis 按 runId 共享
  const labels = new Map<string, string>();
  const labelsKey = `run:labels:${browserCacheKey}`;
  const store: LabelStore = { labels };
  const loadLabels = async () => {
    if (labels.size > 0) return;
    try {
      const raw = await redis.get(labelsKey);
      if (!raw) return;
      const saved = JSON.parse(raw);
      // 新格式 { epoch, entries }；旧格式是 [[ref, label], ...]
      const entries = Array.isArray(saved) ? saved : saved?.entries;
      store.epoch = Array.isArray(saved) ? undefined : saved?.epoch;
      if (Array.isArray(entries)) for (const [k, v] of entries) labels.set(String(k), String(v));
    } catch {}
  };
  // 浏览器当前在哪个页面（最近一次快照的网址）：任务授权按网站判断；同样按 runId 存到 Redis 共享
  let pageUrl: string | undefined;
  const pageKey = `run:page:${browserCacheKey}`;
  const currentPage = async () => pageUrl ?? ((await redis.get(pageKey).catch(() => null)) || undefined);
  /** 浏览器现在实际停在哪个网站（现取一次快照，不用缓存：填凭据前后要对得上） */
  const currentHost = async (): Promise<string | null> => {
    const { browserCall } = await import('./tools/browser-backend.js');
    const snap = await browserCall<{ url?: string }>(ctx.userId, { action: 'snapshot', owner: browserOwner, profile: ctx.bot.agentConfig?.browserProfileId || 'default' }, 30_000).catch(() => null);
    try {
      return snap?.url ? new URL(snap.url).hostname || null : null;
    } catch {
      return null;
    }
  };
  const learn = (r: any) => {
    if (typeof r?.url === 'string' && typeof r?.interactiveElements === 'string') {
      pageUrl = r.url;
      redis.set(pageKey, r.url, 'EX', 3600).catch(() => {});
    }
    // 同一个页面文档里编号稳定的（浏览器扩展）要合并，否则旧编号查不到文字，「删除」会被当成普通点击放行；见 labels.ts
    if (!learnLabels(store, r)) return;
    // 空快照也要写：页面刷新后没有可交互元素时，不能让别的进程读到上一个页面的旧标签
    redis.set(labelsKey, JSON.stringify({ epoch: store.epoch, entries: [...labels] }), 'EX', 3600).catch(() => {});
  };
  for (const [name, t] of Object.entries(tools)) {
    const orig = (t as any).execute;
    if (!orig) {
      out[name] = t;
      continue;
    }
    const record = (status: 'ok' | 'error' | 'denied', input: unknown, extra?: unknown, decision?: { action: string; reason: string }, undo?: { id: string }) =>
      audit({
        teamId: ctx.bot.teamId,
        actor: { type: 'bot', id: ctx.bot.id, name: ctx.bot.name },
        action: 'tool.call',
        target: { type: 'conversation', id: ctx.conversationId },
        summary: `${toolTitle(name)}${status === 'denied' ? '（未获批准）' : status === 'error' ? '（失败）' : ''}`,
        detail: { tool: name, runId: ctx.runId, input: memoryToolInput(name, scrub(input, needles)), ...(extra ? { error: extra } : {}), ...(decision ? { approval: decision.action === 'allow' ? `自动放行：${decision.reason}` : `经用户批准（${decision.reason}）` } : {}), ...(undo ? { undoId: undo.id } : {}) },
        status,
      });
    out[name] = {
      ...t,
      execute: async (input: unknown, opts: any) => {
        if (ctx.abortSignal?.aborted) throw new Error('任务已被用户停止');
        // 每次调用都读最新的审批配置：任务运行期间用户把模式从「每次询问」切到「智能」、改了规则、点了「始终允许」，
        // 当前这个任务也马上按新的来（不用等下一次运行）。只取审批相关的几列，一次主键查询。
        const [latest] = await db.select({
          approvalMode: schema.bots.approvalMode, approvalRules: schema.bots.approvalRules, alwaysAllow: schema.bots.alwaysAllow,
          allowInstructions: schema.bots.allowInstructions, blockInstructions: schema.bots.blockInstructions, agentConfig: schema.bots.agentConfig,
        }).from(schema.bots).where(eq(schema.bots.id, ctx.bot.id));
        const fresh = latest ? { ...ctx.bot, ...latest } : ctx.bot;
        // 巡视：按智能模式判断，用户放宽过的规则（始终允许、允许规则）不算数
        const patrol = ctx.patrol || (await (await import('../lib/patrol.js')).isPatrolRun(ctx.runId));
        const bot = patrol ? (await import('../lib/patrol.js')).patrolBot(fresh) : fresh;
        if ((input as any)?.ref !== undefined || name === 'browser_run') await loadLabels();
        // 云电脑的 bash：先拿到云电脑的能力——出口是否强制执行、Bot 之间是否隔离、能否删除前备份
        //（云电脑还没起来就先拉起来，命令本来也要在上面跑）
        let caps: SandboxOpts = { egressEnforced: false, isolated: false, undoable: false };
        if (name.startsWith('browser_') && (await (await import('./tools/browser-backend.js')).browserBackend(ctx.userId)) === 'local') caps = { ...caps, localBrowser: true };
        if (name === 'bash') {
          const ws = await import('../lib/workspace.js');
          if (ctx.bot.engine === 'model' && (await ws.teamIsLocal(ctx.bot.teamId))) {
            // 没有云电脑、命令在本机工作目录里跑（lib/local-exec.ts）：按效果落在哪里判断；网络只能走出口代理
            const { agentRoot } = await import('../lib/bot-files.js');
            const { usesScratchWorkdir } = await import('../lib/workdir-snapshots.js');
            caps = { egressEnforced: true, localRoot: agentRoot(ctx.bot), localScratch: usesScratchWorkdir(ctx.bot), localCommand: true };
          } else {
            if (!sandboxEgressEnforced(ctx.userId)) {
              const hydrated = await loadSandboxCaps(ctx.userId);
              if (hydrated.egress !== 'enforced') await getSandbox(ctx.userId).catch(() => {});
            }
            const c = sandboxCaps(ctx.userId);
            caps = { egressEnforced: c.egress === 'enforced', isolated: c.isolation, undoable: c.trash };
          }
        }
        const egressEnforced = caps.egressEnforced;
        const browserApprovalSteps: number[] = [];
        if (name === 'browser_run') caps.deferBrowserApproval = (step) => browserApprovalSteps.push(step);
        let decision = decide(bot, name, input, labels, toolAccess?.get(name), caps);
        // 要的域名都已经能访问了（默认包仓库、之前批准过、域名规则）：不用再弹卡片
        if (name === 'request_network_access' && decision.action === 'ask' && decision.basis !== 'rule') {
          const { domainsStillNeeded, normalizeDomains } = await import('../lib/egress.js');
          const { ok } = normalizeDomains((input as any)?.domains);
          if (ok.length && !(await domainsStillNeeded(bot, ctx.conversationId, ok)).length) decision = { action: 'allow', reason: '这些网站已经授权过', basis: 'rule' };
        }
        // 巡视：只放行「看」的操作（白名单，见 patrol.ts）；智能模式放行的「保存」、打字、委派……在这里拒绝
        if (patrol && decision.action !== 'deny') {
          const pt = await import('../lib/patrol.js');
          const why = pt.patrolCheck(name, input, decision, labels, toolAccess?.get(name));
          if (why) {
            await record('denied', input, '巡视只读');
            return pt.patrolRefusal(why);
          }
          // 智能模式按关键词猜的「要问」（例如「Orders」里有 order）：巡视的检查已经更严地看过这次点击，放行
          if (decision.action === 'ask' && decision.basis === 'smart' && pt.PATROL_CLICK_TOOLS.has(name)) decision = { action: 'allow', reason: '巡视：打开页面或普通点击', basis: 'smart' };
        }
        // 任务级授权：用户批准过这次任务的范围（request_task_permissions），按风险猜出来要问的这一步落在范围里就不再问。
        // 用户写的禁止规则优先：有禁止规则时，让分类器只对照禁止规则再看一眼。
        let changeSetReviewed = false;
        if (decision.action === 'ask' && decision.basis === 'smart' && !patrol) {
          const { grantFor, describeGrant } = await import('../lib/task-grants.js');
          const { effectiveGrants } = await import('../lib/routine-grants.js');
          // 命令里除了推送之外的子命令：按平常的规则单独看，每条都能直接放行（且不需要删除前备份）才算在范围里
          const otherOk = (segment: string) => {
            const d = decide(bot, name, { ...(input as object), command: segment }, labels, undefined, caps);
            return d.action === 'allow' && !d.undo;
          };
          // 来自改动单的授权：单子还在执行（approved）才算数
          const all = await effectiveGrants(ctx.runId, ctx.conversationId);
          const { getChangeSet } = await import('../lib/change-sets.js');
          const sets = new Map<string, Awaited<ReturnType<typeof getChangeSet>>>();
          for (const id of new Set(all.map((x) => x.changeSetId).filter((x): x is string => !!x))) sets.set(id, await getChangeSet(id, ctx.bot.teamId));
          const grants = all.filter((x) => !x.changeSetId || sets.get(x.changeSetId)?.status === 'approved');
          const page = await currentPage();
          const g = grantFor(grants, name, input, page, otherOk);
          const cs = g?.changeSetId ? sets.get(g.changeSetId) ?? null : null;
          if (g && cs) {
            // 改动单：范围对了还不够，对照批准的清单看这一步是不是在执行其中某一条
            const ref = (input as any)?.ref;
            const { reviewAgainstChangeSet } = await import('../lib/change-sets.js');
            const r = await reviewAgainstChangeSet({ bot: bot as any, runId: ctx.runId, conversationId: ctx.conversationId, cs, tool: name, input, label: ref ? labels.get(String(ref)) : undefined, page });
            decision = r.action === 'allow'
              ? { action: 'allow', reason: `按改动单「${cs.title}」执行${r.reason ? `（${r.reason}）` : ''}`, basis: 'grant' }
              : { action: 'ask', reason: `改动单复查：${r.reason}（改动单「${cs.title}」）`, basis: 'rule' };
            changeSetReviewed = true;
          } else if (g) {
            decision = { action: 'allow', reason: `在你批准的任务范围内（${describeGrant(g)}）`, basis: 'grant' };
          }
          // 用户写的禁止规则优先（普通授权和改动单都一样）
          if (g && decision.action === 'allow') {
            if (cleanInstructions(bot.blockInstructions).length) {
              const ref = (input as any)?.ref;
              const cls = await classifyAction({ bot: bot as any, runId: ctx.runId, conversationId: ctx.conversationId, tool: name, input, label: ref ? labels.get(String(ref)) : undefined, baseline: 'allow', baselineReason: decision.reason, blockOnly: true }).catch(() => null);
              if (cls?.decision === 'block') decision = { action: 'ask', reason: `命中你的禁止规则：${cls.reason}`, basis: 'rule' };
            }
          }
        }
        // 已经批准过同样范围的授权：不用再弹卡片
        if (name === 'request_task_permissions' && decision.action === 'ask' && decision.basis !== 'rule') {
          const { normalizeGrants } = await import('../lib/task-grants.js');
          const { effectiveGrants } = await import('../lib/routine-grants.js');
          const have = await effectiveGrants(ctx.runId, ctx.conversationId);
          const { ok } = normalizeGrants((input as any)?.permissions);
          if (ok.length && ok.every((g) => have.some((h) => h.kind === g.kind && h.where === g.where))) decision = { action: 'allow', reason: '这些范围已经批准过', basis: 'rule' };
        }
        // 用户用自然语言写的规则：分类器对照这一步判断；要问的时候顺便起草一条「允许规则」供一键保存
        let proposal: { rule: string; replaces?: string } | undefined;
        // 网络授权不走自然语言规则：「始终允许」存的是精确的域名规则（见 approvals.ts）
        if (bot.approvalMode === 'smart' && decision.basis === 'smart' && decision.action !== 'deny' && name !== 'request_network_access' && name !== 'request_task_permissions') {
          const hasRules = cleanInstructions(bot.allowInstructions).length + cleanInstructions(bot.blockInstructions).length > 0;
          if (hasRules || decision.action === 'ask') {
            const ref = (input as any)?.ref;
            const cls = await classifyAction({ bot: bot as any, runId: ctx.runId, conversationId: ctx.conversationId, tool: name, input, label: ref ? labels.get(String(ref)) : undefined, baseline: decision.action, baselineReason: decision.reason }).catch(() => null);
            if (cls) {
              if (decision.action === 'allow' && cls.decision === 'block') {
                decision = { action: 'ask', reason: `命中你的规则：${cls.reason}`, basis: 'rule' };
              } else if (decision.action === 'ask') {
                // 读过外部内容的这一轮，不让「允许规则」绕过审核
                if (cls.decision === 'allow' && !cls.highStakes && !cls.irreversible && !(await taintedBy(ctx.runId))) {
                  decision = { action: 'allow', reason: `符合你的允许规则「${(cls.appliedRule ?? '').slice(0, 60)}」`, basis: 'rule' };
                } else {
                  if (cls.decision === 'block') decision = { ...decision, reason: `${cls.reason}（${decision.reason}）` };
                  if (cls.proposedRule) proposal = { rule: cls.proposedRule, replaces: cls.replaces };
                }
              }
            }
          }
        }
        // 读过外部内容之后，按风险猜出来的放行要复查：这一步是不是用户本人要的
        const hasPrivateData = decision.basis === 'safe' && ['browser_navigate', 'web_fetch', 'WebFetch'].includes(name)
          ? !!(await privateDataBy(ctx.runId).catch(() => null))
          : undefined;
        // 已经对照改动单复查过的（审核模型看过批准的清单，比只看用户的话更具体）：不再做一遍自动审核
        if (!changeSetReviewed && needsReview(name, input, decision, { egressEnforced, hasPrivateData })) {
          const source = await taintedBy(ctx.runId);
          if (source) {
            const ref = (input as any)?.ref;
            const review = await autoReview({ bot: ctx.bot, runId: ctx.runId, conversationId: ctx.conversationId, tool: name, input, label: ref ? labels.get(String(ref)) : undefined, source });
            decision =
              review.action === 'ask'
                ? { action: 'ask', reason: `自动审核：${review.reason}（读过${source}的内容）`, basis: decision.basis }
                : { ...decision, reason: `${decision.reason}；自动审核通过` };
          }
        }
        // 删除改成「可撤销」：先把要删的路径备份进这个 Bot 的回收站，备份不了就照旧问用户
        let undo: { id: string; items: { path: string; type: string }[] } | undefined;
        if (decision.action === 'allow' && decision.undo) {
          try {
            const id = newId('undo');
            const r = await sandboxCall<{ id: string; items: { path: string; type: string }[] }>(ctx.userId, '/fs/trash', { as: ctx.bot.id, id, paths: decision.undo.paths, cwd: decision.undo.cwd }, 120_000);
            if (r.items.length) {
              undo = { id, items: r.items };
              await redis.set(undoKey(id), JSON.stringify({ teamId: ctx.bot.teamId, botId: ctx.bot.id, userId: ctx.userId, conversationId: ctx.conversationId, runId: ctx.runId, items: r.items }), 'EX', UNDO_TTL_SECONDS);
            }
          } catch (e: any) {
            decision = { action: 'ask', reason: `命令可能删除文件（删除前没能备份：${String(e?.message ?? e).slice(0, 120)}）`, basis: 'smart' };
          }
        }
        // 填凭据：没设适用网站的凭据，不管审批模式、始终允许、任务授权，每次都要人确认，卡片上写明要填进哪个网站；
        // 批准之后再看一眼页面，换了网站就不填（防止批准和填入之间被跳转到别的页面）
        let fillCheck: { host: string | null } | null = null;
        if (name === 'browser_fill_secret' && decision.action !== 'deny') {
          const secretName = String((input as any)?.name ?? '');
          const [row] = await db.select({ domain: schema.secrets.domain }).from(schema.secrets).where(and(eq(schema.secrets.teamId, ctx.bot.teamId), eq(schema.secrets.name, secretName)));
          if (row && !row.domain?.trim()) {
            const fillHost = await currentHost();
            fillCheck = { host: fillHost };
            decision = {
              action: 'ask',
              reason: `要把凭据 ${secretName} 填进 ${fillHost ?? '当前页面（没能读到网址）'}。这个凭据没有设置适用网站，每次填入都要你确认；在保险箱里给它填上适用网站后，就只能在那个网站自动使用`,
              basis: 'rule',
            };
          } else if (decision.action === 'ask') {
            const host = await currentHost();
            if (host) decision = { ...decision, reason: `${decision.reason}（当前页面：${host}）` };
          }
        }
        if (decision.action === 'deny') {
          await record('denied', input);
          return { denied: true, message: decision.reason };
        }
        if (decision.action === 'ask' && patrol) {
          await record('denied', input, '巡视只读');
          return (await import('../lib/patrol.js')).patrolRefusal(decision.reason);
        }
        if (decision.action === 'ask') {
          const desktopTakeover = name === 'request_human_takeover' && (input as any)?.target !== 'mobile';
          const browserOptions = { owner: browserOwner, profile: bot.agentConfig?.browserProfileId || 'default' };
          const askApproval = async () => {
            if (desktopTakeover) {
              await (await import('./tools/browser-backend.js')).browserCall(ctx.userId, { action: 'wake', manualDialogs: true, ...browserOptions }, 30_000).catch(() => {});
            }
            return requestApprovalWithNote(ctx, name, input, decision.reason, proposal).finally(async () => {
              if (desktopTakeover) {
                await (await import('./tools/browser-backend.js')).browserCall(ctx.userId, { action: 'takeover_end', ...browserOptions }, 5000).catch(() => {});
              }
            });
          };
          let status: 'approved' | 'denied' | 'expired';
          let note: string | undefined;
          if (desktopTakeover) {
            const leased = await withDesktopTakeoverLease(ctx.userId, ctx.runId, ctx.abortSignal, askApproval);
            if (!leased.acquired) {
              if (leased.reason === 'cancelled') {
                ctx.abort?.();
                throw new Error('任务已被用户停止');
              }
              if (leased.reason === 'aborted') {
                await record('denied', input, '等待接管排队期间任务已中止，未执行');
                throw new Error('等待审批期间任务已中止，操作未执行');
              }
              await record('denied', input, '等待其他 Bot 结束云电脑接管超时');
              return { done: false, message: '云电脑长时间被其他接管任务占用，排队超时。请稍后再试或告知用户。' };
            }
            status = leased.result.status;
            note = leased.result.note;
          } else {
            const res = await askApproval();
            status = res.status;
            note = res.note;
          }
          // 用户点了“停止”时，审批会被自动拒绝；这里直接中止，不再让模型继续下一步
          if (await redis.get(cancelKey(ctx.runId))) {
            ctx.abort?.();
            throw new Error('任务已被用户停止');
          }
          // 等审批期间任务已经中止（例如临时子任务超时，主 Bot 已经收到「没做成」）：批准也不执行，免得操作在背后悄悄生效、又被主 Bot 重做一遍
          if (ctx.abortSignal?.aborted) {
            await record('denied', input, '等待审批期间任务已中止，未执行');
            throw new Error('等待审批期间任务已中止，操作未执行');
          }
          if (status !== 'approved') {
            await record('denied', input);
            if (name === 'request_human_takeover') return { done: false, message: status === 'expired' ? '用户长时间没有接管，已超时。' : '用户取消了接管。请换个方案或告诉用户需要什么。' };
            const { denyMessage } = await import('../lib/approval-evidence.js');
            return { denied: true, message: status === 'expired' ? '审批超时，操作未执行' : denyMessage(note) };
          }
          if (fillCheck) {
            const now = await currentHost();
            if (now !== fillCheck.host) {
              const was = fillCheck.host ?? '未知页面';
              await record('denied', input, `批准时的页面是 ${was}，现在是 ${now ?? '未知页面'}`);
              return { denied: true, message: `页面已经从 ${was} 换成了 ${now ?? '未知页面'}，和你批准时不一样，凭据没有填入。` };
            }
          }
        }
        try {
          const raw = await orig(input, name === 'browser_run' ? { ...opts, browserApprovalSteps } : opts);
          // 读了 .env：里面像密钥的值加进这次运行的抹除列表（之后的工具输出也一起抹），模型看不到明文就不会贴进回复
          if (readsDotenv(name, input)) {
            const found = stringsIn(raw).flatMap(dotenvSecrets).filter((v) => !needles.includes(v));
            if (found.length) {
              needles.push(...found);
              needles.sort((a, b) => b.length - a.length);
            }
          }
          const result = scrub(raw, needles);
          learn(result);
          if (bringsExternalContent(name, input)) await markTainted(ctx.runId, toolTitle(name), ctx.bot.id).catch(() => {});
          if (bringsPrivateData(name, input) || readsDotenv(name, input)) await markPrivateData(ctx.runId, toolTitle(name)).catch(() => {});
          await record(result && typeof result === 'object' && 'error' in (result as any) ? 'error' : 'ok', input, undefined, decision, undo);
          // 放在结果最前面：界面上显示「撤销」按钮（工具结果过长被截断时也不丢）
          if (undo && result && typeof result === 'object') return { undo: { ...undo, message: '删除前已备份，用户可以在界面上撤销（保留 7 天）' }, ...(result as object) };
          // 产出的文件登记到「成果」
          const r = result as any;
          if (r && !r.error && !r.denied) {
            if (name === 'write_file' && r.path) await registerFile(ctx.bot, ctx.conversationId, r.path, r.bytes).catch(() => {});
            if (name === 'browser_screenshot' && r.path) await registerFile(ctx.bot, ctx.conversationId, r.path).catch(() => {});
            if (name === 'browser_download' && r.path) await registerFile(ctx.bot, ctx.conversationId, r.path, r.size).catch(() => {});
            if (name === 'cloud_screen_record' && r.wasRecording && r.path && r.size > 0) await registerFile(ctx.bot, ctx.conversationId, r.path, r.size, false, undefined, 'deliverable').catch(() => {});
          }
          return result;
        } catch (e: any) {
          await record('error', input, scrub(String(e?.message ?? e), needles));
          throw e;
        }
      },
    } as any;
  }
  return out;
}

