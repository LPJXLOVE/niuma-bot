import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type { schema } from '../db/index.js';
import { normalizeResources } from '../lib/collab.js';
import { activePeersInGroup, dispatchFanout, mergeGroupProject, recentPeerUpdatesSince, requestHandoff, updateBoard } from '../lib/groups.js';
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
        '更新群聊看板（当前话题共享工作区）或群级「产线项目设定」（project，跨所有期次生效）：'
        + '写当期目标、加任务、改任务状态和结果、写备注；当确立了长期共享的工作目录、验证了新的 API/工具/凭据能力、或用户敲定了跨期复用的 SOP 规范时，通过 project 字段按字段增量维护产线设定（不传的字段保持不变，更新 capabilities/sop 时请保留已有有效条目）。',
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
        notes: z.string().max(3000).optional().describe('覆盖当前话题的备注'),
        project: z
          .object({
            workdir: z.string().trim().max(500).optional().describe('群内所有成员约定的共享工作目录，如 /workspace/projects/mp-articles（不改则不传）'),
            capabilities: z.string().trim().max(3000).optional().describe('已验证就绪或受限的工具、API、凭据名称与用法说明（请保留已有有效条目；不改则不传）'),
            sop: z.string().trim().max(6000).optional().describe('跨期复用的长期 SOP、协作规范与排版/交付标准（请保留已有有效条目；不改则不传）'),
          })
          .optional()
          .describe('增量更新根群的「产线项目设定」（跨所有期次自动继承，未传入的字段保持不变）。单次任务进展请写 goal/tasks/notes，不要放进 project'),
      }),
      execute: async ({ goal, add, update, notes, project }) => {
        const owner = (n?: string) => (n ? (members.find((m) => m.name === n || m.id === n)?.id ?? null) : null);
        const now = new Date().toISOString();
        const hasTopicPatch = goal !== undefined || notes !== undefined || (add?.length ?? 0) > 0 || (update?.length ?? 0) > 0;
        let b = await updateBoard(conv.id, (cur) => {
          if (!hasTopicPatch) return cur;
          if (goal !== undefined) cur.goal = goal;
          if (notes !== undefined) cur.notes = notes;
          for (const a of add ?? []) cur.tasks.push({ id: Math.random().toString(36).slice(2, 8), title: a.title, owner: owner(a.owner), status: 'todo', updatedAt: now });
          for (const u of update ?? []) {
            const t = cur.tasks.find((x) => x.id === u.id);
            if (!t) continue;
            if (u.status) t.status = u.status;
            if (u.result !== undefined) t.result = u.result;
            if (u.owner !== undefined) t.owner = owner(u.owner);
            t.updatedAt = now;
          }
          return cur;
        });
        let updatedProject = b.project;
        if (project && (project.workdir !== undefined || project.capabilities !== undefined || project.sop !== undefined)) {
          updatedProject = await mergeGroupProject(conv, project);
          if (!conv.parentConversationId) b = { ...b, project: updatedProject };
        }
        return { ok: true, board: b, ...(updatedProject ? { project: updatedProject } : {}) };
      },
    }),
  };
  if (!others.length) return tools;
  tools.handoff = tool({
    description: `把话头交给群聊里的另一个成员，他会在你发言结束后直接在群里发言（用户全程可见；一次只能交给一个人；需要多人同时做时用 ask_members）。群内成员协作优先用 handoff / ask_members，不要用私聊委派 delegate_task。可选：${others.map((m) => m.name).join('、')}`,
    inputSchema: z.object({
      to: z.string().describe('成员名字或 ID'),
      message: z.string().describe('需要他做什么、已经有了哪些信息'),
      force: z.boolean().optional().describe('仅当确认对方此刻正在做的任务与本次交接不重复、仍需排队接力时传 true'),
    }),
    execute: async ({ to, message, force }) => {
      if (to === ctx.bot.name || to === ctx.bot.id) return { error: '不能交接给自己。如果这部分该你做，直接做；否则交给其他成员。' };
      const target = find(to);
      if (!target) return { error: `群里没有「${to}」，可选：${others.map((m) => m.name).join('、')}` };
      if (!force) {
        const [peers, recent] = await Promise.all([
          activePeersInGroup(conv.id, ctx.runId),
          recentPeerUpdatesSince(conv.id, run.createdAt, ctx.bot.id),
        ]);
        const busy = peers.find((p) => p.botId === target.id);
        if (busy) {
          return {
            ok: false,
            alreadyBusy: true,
            member: target.name,
            currentTask: busy.task,
            error: `「${target.name}」此刻正在本群并行工作${busy.task ? `（当前任务：${busy.task}）` : ''}。若与你要交接的是同一件事，请勿重复交接；若确认是不同的后续任务需要排队接力，请带 force: true 再调用 handoff。`,
          };
        }
        const justDone = recent.find((u) => u.botId === target.id);
        if (justDone) {
          return {
            ok: false,
            recentlyCompleted: true,
            member: target.name,
            recentReply: justDone.reply,
            error: `「${target.name}」在你本次思考期间刚刚在本群完成了新回复：「${justDone.reply}」。请先核对是否已经解决了你要交接的事项；若仍需他继续处理，请带 force: true 再调用 handoff。`,
          };
        }
      }
      await requestHandoff(ctx.runId, target.id, message, ctx.bot.id === coordinator?.id);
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
      force: z.boolean().optional().describe('仅当确认忙碌中的成员正在做的任务与本次派发不重复时传 true'),
    }),
    execute: async ({ tasks, force }) => {
      const resolved: { botId: string; memberName: string; task: string; resources: string[] }[] = [];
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
        resolved.push({ botId: m.id, memberName: m.name, task: t.task, resources });
      }
      if (!force) {
        const [peers, recent] = await Promise.all([
          activePeersInGroup(conv.id, ctx.runId),
          recentPeerUpdatesSince(conv.id, run.createdAt, ctx.bot.id),
        ]);
        const busyByBot = new Map(peers.map((p) => [p.botId, p]));
        const recentByBot = new Map(recent.map((u) => [u.botId, u]));
        const conflicts = resolved
          .filter((item) => busyByBot.has(item.botId))
          .map((item) => ({ member: item.memberName, currentTask: busyByBot.get(item.botId)!.task }));
        if (conflicts.length) {
          const lines = conflicts.map((c) => `- ${c.member}${c.currentTask ? `：${c.currentTask}` : '（运行中）'}`).join('\n');
          return {
            ok: false,
            alreadyBusy: conflicts,
            error: `以下成员此刻正在本群并行工作，暂未派发（防止重复派活）：\n${lines}\n若与他们正在做的是同一件事，请去掉对应成员或跳过派发；若确认是完全不同的任务需要排队执行，请带 force: true 再调用 ask_members。`,
          };
        }
        const recentConflicts = resolved
          .filter((item) => recentByBot.has(item.botId))
          .map((item) => ({ member: item.memberName, recentReply: recentByBot.get(item.botId)!.reply }));
        if (recentConflicts.length) {
          const lines = recentConflicts.map((c) => `- ${c.member}：「${c.recentReply}」`).join('\n');
          return {
            ok: false,
            recentlyCompleted: recentConflicts,
            error: `以下成员在你本次思考期间刚刚在本群交付了新回复，暂未重复派发：\n${lines}\n请先核对是否已解决；若仍需派发新任务，请带 force: true 再调用 ask_members。`,
          };
        }
      }
      const r = await dispatchFanout(conv, ctx.bot, run, resolved.map(({ botId, task, resources }) => ({ botId, task, resources })), startRun);
      return { ok: true, dispatched: r.threads, note: '它们已经同时开始处理，全部完成后结果会自动发回群里，届时你再汇总。现在先简短告诉用户你的安排，不要等待。' };
    },
  });
  return tools;
}
