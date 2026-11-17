import type { ToolSet } from 'ai';
import { registerFile } from '../lib/artifacts.js';
import { audit } from '../lib/audit.js';
import { redis } from '../lib/redis.js';
import { scrub } from '../lib/vault.js';
import { cancelKey } from '../queue/index.js';
import { sandboxCall } from '../sandbox/index.js';
import { decide, requestApproval, type RunContext } from './approval.js';
import { toolTitle } from './tool-names.js';
import { autoReview, bringsExternalContent, markTainted, needsReview, taintedBy } from '../lib/auto-review.js';

/** 给工具加上审批、取消检查，并把输出里的凭据明文抹掉 */
export function guardTools(ctx: RunContext, tools: ToolSet, needles: string[]): ToolSet {
  const out: ToolSet = {};
  // 最近一次页面快照里元素编号 → 文字，用于判断点的是不是“付款 / 删除”这类按钮
  const labels = new Map<string, string>();
  const learn = (r: any) => {
    const list = r?.interactiveElements;
    if (typeof list !== 'string') return;
    labels.clear();
    for (const line of list.split('\n')) {
      const m = line.match(/^\[([\d.]+)\] \S+ "(.*?)"/);
      if (m) labels.set(m[1], m[2]);
    }
  };
  for (const [name, t] of Object.entries(tools)) {
    const orig = (t as any).execute;
    if (!orig) {
      out[name] = t;
      continue;
    }
    const record = (status: 'ok' | 'error' | 'denied', input: unknown, extra?: unknown, decision?: { action: string; reason: string }) =>
      audit({
        teamId: ctx.bot.teamId,
        actor: { type: 'bot', id: ctx.bot.id, name: ctx.bot.name },
        action: 'tool.call',
        target: { type: 'conversation', id: ctx.conversationId },
        summary: `${toolTitle(name)}${status === 'denied' ? '（未获批准）' : status === 'error' ? '（失败）' : ''}`,
        detail: { tool: name, runId: ctx.runId, input: scrub(input, needles), ...(extra ? { error: extra } : {}), ...(decision ? { approval: decision.action === 'allow' ? `自动放行：${decision.reason}` : `经用户批准（${decision.reason}）` } : {}) },
        status,
      });
    out[name] = {
      ...t,
      execute: async (input: unknown, opts: any) => {
        if (ctx.abortSignal?.aborted) throw new Error('任务已被用户停止');
        let decision = decide(ctx.bot, name, input, labels);
        // 读过外部内容之后，按风险猜出来的放行要复查：这一步是不是用户本人要的
        if (needsReview(name, input, decision)) {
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
        if (decision.action === 'deny') {
          await record('denied', input);
          return { denied: true, message: decision.reason };
        }
        if (decision.action === 'ask') {
          // 请用户接管：先把实时画面切到这个 Bot 的页面
          if (name === 'request_human_takeover') await sandboxCall(ctx.userId, '/browser', { action: 'wake', owner: ctx.bot.id }, 30_000).catch(() => {});
          const status = await requestApproval(ctx, name, input, decision.reason);
          // 用户点了“停止”时，审批会被自动拒绝；这里直接中止，不再让模型继续下一步
          if (await redis.get(cancelKey(ctx.runId))) {
            ctx.abort?.();
            throw new Error('任务已被用户停止');
          }
          if (status !== 'approved') {
            await record('denied', input);
            if (name === 'request_human_takeover') return { done: false, message: status === 'expired' ? '用户长时间没有接管，已超时。' : '用户取消了接管。请换个方案或告诉用户需要什么。' };
            return { denied: true, message: status === 'expired' ? '审批超时，操作未执行' : '用户拒绝了这个操作，未执行。请换个方案或询问用户。' };
          }
        }
        try {
          const result = scrub(await orig(input, opts), needles);
          learn(result);
          if (bringsExternalContent(name, input)) await markTainted(ctx.runId, toolTitle(name)).catch(() => {});
          await record(result && typeof result === 'object' && 'error' in (result as any) ? 'error' : 'ok', input, undefined, decision);
          // 产出的文件登记到「成果」
          const r = result as any;
          if (r && !r.error && !r.denied) {
            if (name === 'write_file' && r.path) await registerFile(ctx.bot, ctx.conversationId, r.path, r.bytes).catch(() => {});
            if (name === 'browser_screenshot' && r.path) await registerFile(ctx.bot, ctx.conversationId, r.path).catch(() => {});
            if (name === 'browser_download' && r.path) await registerFile(ctx.bot, ctx.conversationId, r.path, r.size).catch(() => {});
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

