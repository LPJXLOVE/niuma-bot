import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type { schema } from '../db/index.js';
import { normalizeResources } from '../lib/collab.js';
import { dispatchFanout, markOrigin, requestHandoff, updateBoard } from '../lib/groups.js';
import type { RunContext } from './approval.js';

type Conv = typeof schema.conversations.$inferSelect;
type Bot = typeof schema.bots.$inferSelect;
type Run = typeof schema.runs.$inferSelect;
type StartRun = (o: any) => Promise<{ conversationId: string; runId: string }>;

/** 群聊专用工具：看板（board_update）、顺序交接（handoff）、并行分派（ask_members）。云端模型与本机 Agent MCP 桥共用。 */
export function groupTools(ctx: RunContext, conv: Conv, members: Bot[], run: Run, startRun: StartRun): ToolSet {
  const others = members.filter((m) => m.id !== ctx.bot.id);
  const coordinator = members[0];
  const find = (to: string) => others.find((m) => m.name === to || m.id === to);
  const tools: ToolSet = {
    board_update: tool({
      description:
        '更新群聊看板（大家共享的工作区）：写目标、加任务、改任务状态和结果、写备注。'
        + '开始一项多人协作时先写目标和分工，完成关键阶段或交付文件后及时把最新状态写回任务和备注，不要让看板停留在过时状态。',
      inputSchema: z.object({
        goal: z.string().max(500).optional(),
        add: z.array(z.object({ title: z.string().max(200), owner: z.string().optional().describe('负责的成员名字') })).max(10).optional(),
        update: z
          .array(
            z.object({
              id: z.string(),
              status: z.enum(['todo', 'doing', 'done', 'blocked']).optional(),
              result: z.string().max(1000).optional(),
              owner: z.string().optional(),
            }),
          )
          .max(20)
          .optional(),
        notes: z.string().max(3000).optional().describe('覆盖备注'),
      }),
      execute: async ({ goal, add, update, notes }) => {
        const owner = (n?: string) => (n ? (members.find((m) => m.name === n || m.id === n)?.id ?? null) : null);
        const now = new Date().toISOString();
        const b = await updateBoard(conv.id, (b) => {
          if (goal !== undefined) b.goal = goal;
          if (notes !== undefined) b.notes = notes;
          for (const a of add ?? []) b.tasks.push({ id: Math.random().toString(36).slice(2, 8), title: a.title, owner: owner(a.owner), status: 'todo', updatedAt: now });
          for (const u of update ?? []) {
            const t = b.tasks.find((x) => x.id === u.id);
            if (!t) continue;
            if (u.status) t.status = u.status;
            if (u.result !== undefined) t.result = u.result;
            if (u.owner !== undefined) t.owner = owner(u.owner);
            t.updatedAt = now;
          }
          return b;
        });
        return { ok: true, board: b };
      },
    }),
  };
  if (!others.length) return tools;
  tools.handoff = tool({
    description: `把话头交给群聊里的另一个成员，他会在你发言结束后直接在群里发言（用户全程可见；一次只能交给一个人；需要多人同时做时用 ask_members）。群内成员协作优先用 handoff / ask_members，不要用私聊委派 delegate_task。可选：${others.map((m) => m.name).join('、')}`,
    inputSchema: z.object({ to: z.string().describe('成员名字或 ID'), message: z.string().describe('需要他做什么、已经有了哪些信息') }),
    execute: async ({ to, message }) => {
      if (to === ctx.bot.name || to === ctx.bot.id) return { error: '不能交接给自己。如果这部分该你做，直接做；否则交给其他成员。' };
      const target = find(to);
      if (!target) return { error: `群里没有「${to}」，可选：${others.map((m) => m.name).join('、')}` };
      await requestHandoff(ctx.runId, target.id, message);
      if (ctx.bot.id === coordinator?.id) await markOrigin(conv.id);
      return {
        ok: true,
        handedOffTo: target.name,
        note: `你发言结束后，${target.name} 会接手并在群里发言${ctx.bot.id === coordinator?.id ? '，他做完后会交回给你汇总' : ''}。请简短收尾，不要再继续做他负责的部分。`,
      };
    },
  });
  tools.ask_members = tool({
    description: `同时给群内多个成员派子任务（并行执行，自动同步群看板），全部完成后结果会自动发回群里并唤醒你汇总。几个子任务会碰同一个东西（用云电脑浏览器、改同一个目录）时，给这些子任务写 resources 声明（browser，或 workspace:/workspace/目录）：声明了冲突资源的子任务会排队，没声明的照常并行。可选成员：${others.map((m) => m.name).join('、')}`,
    inputSchema: z.object({
      tasks: z
        .array(
          z.object({
            member: z.string(),
            task: z.string().describe('清楚完整的子任务说明'),
            resources: z.array(z.string()).max(5).optional().describe('这个子任务要独占的资源：browser，或 workspace:/workspace/目录；不碰共享资源就不用写'),
          }),
        )
        .min(1)
        .max(5),
    }),
    execute: async ({ tasks }) => {
      const resolved: { botId: string; task: string; resources: string[] }[] = [];
      for (const t of tasks) {
        const m = find(t.member);
        if (!m) return { error: `群里没有「${t.member}」，可选：${others.map((x) => x.name).join('、')}` };
        // 先全部校验再派：有一个资源写法不对就整批不派
        let resources: string[];
        try {
          resources = normalizeResources(t.resources);
        } catch (e: any) {
          return { error: `给「${t.member}」的任务：${String(e?.message ?? e)}` };
        }
        resolved.push({ botId: m.id, task: t.task, resources });
      }
      const r = await dispatchFanout(conv, ctx.bot, run, resolved, startRun);
      return { ok: true, dispatched: r.threads, note: '它们已经同时开始处理，全部完成后结果会自动发回群里，届时你再汇总。现在先简短告诉用户你的安排，不要等待。' };
    },
  });
  return tools;
}
