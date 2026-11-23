import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import { callNode, listOnlineNodes } from '../../lib/nodes.js';
import type { RunContext } from '../approval.js';

/**
 * 桌面端本机节点工具：当用户把 Niuma Bot 桌面端桥接到当前团队时，
 * 云端 Bot 可以通过这些工具安全访问用户授权的本机目录、执行命令或调用本机 Codex / Claude Code / Antigravity。
 * 所有写操作、命令与 Agent 调用都会经过 Niuma Bot 审批策略拦截确认。
 */
export async function localNodeTools(ctx: RunContext): Promise<ToolSet> {
  const desktopOnly = async () => (await listOnlineNodes(ctx.bot.teamId)).filter((n) => (n.kind ?? 'desktop') === 'desktop');
  const nodes = await desktopOnly();
  if (!nodes.length) return {};

  const summary = nodes
    .map((n) => `${n.name}(${n.id}, 授权目录: ${n.allowedRoots.join(', ') || '无'}, 本机Agent: ${n.agents.join('/') || '无'})`)
    .join('；');

  return {
    local_list_nodes: tool({
      description: `查看当前在线的用户本机桌面节点、授权目录和可用的本机 Agent CLI。当前在线：${summary}`,
      inputSchema: z.object({}),
      execute: async () => {
        return { nodes: await desktopOnly() };
      },
    }),

    local_list_files: tool({
      description: '列出用户本机电脑上已授权目录中的文件列表（只读）。',
      inputSchema: z.object({
        nodeId: z.string().optional().describe('节点 ID，只有一个在线节点时可省略'),
        path: z.string().describe('要查看的本机目录路径（必须在用户授权的目录内）'),
      }),
      execute: async ({ nodeId, path }) => {
        const res = await callNode(ctx.bot.teamId, nodeId, 'list_files', { path }, 20_000);
        return res.ok ? res.result : { error: res.error };
      },
    }),

    local_read_file: tool({
      description: '读取用户本机电脑上已授权目录中的文本文件（按行分页，只读）。',
      inputSchema: z.object({
        nodeId: z.string().optional().describe('节点 ID，可省略'),
        path: z.string().describe('本机文件绝对路径（必须在授权目录内）'),
        offset: z.number().int().min(1).optional().describe('起始行号，从 1 开始'),
        limit: z.number().int().min(1).max(1000).optional().describe('最多读取行数，默认 300'),
      }),
      execute: async ({ nodeId, path, offset, limit }) => {
        const res = await callNode(ctx.bot.teamId, nodeId, 'read_file', { path, offset, limit }, 20_000);
        return res.ok ? res.result : { error: res.error };
      },
    }),

    local_write_file: tool({
      description: '在用户本机电脑的授权目录内写入或覆盖文本文件（需桌面端开启写入权限且经用户审批）。',
      inputSchema: z.object({
        nodeId: z.string().optional().describe('节点 ID，可省略'),
        path: z.string().describe('本机文件绝对路径（必须在授权目录内）'),
        content: z.string().describe('完整文件内容'),
      }),
      execute: async ({ nodeId, path, content }) => {
        const res = await callNode(ctx.bot.teamId, nodeId, 'write_file', { path, content }, 20_000);
        return res.ok ? res.result : { error: res.error };
      },
    }),

    local_bash: tool({
      description: '在用户本机电脑的授权目录中执行 shell 命令（需桌面端开启命令权限且经用户审批）。',
      inputSchema: z.object({
        nodeId: z.string().optional().describe('节点 ID，可省略'),
        command: z.string().describe('要执行的 shell 命令'),
        cwd: z.string().describe('执行工作目录（必须在授权目录内）'),
        timeoutSec: z.number().int().min(1).max(300).optional().describe('超时秒数，默认 60'),
      }),
      execute: async ({ nodeId, command, cwd, timeoutSec = 60 }) => {
        const res = await callNode(ctx.bot.teamId, nodeId, 'bash', { command, cwd, timeoutSec }, (timeoutSec + 10) * 1000);
        return res.ok ? res.result : { error: res.error };
      },
    }),

    local_agent_task: tool({
      description: '把一段本机代码/文件任务交给用户电脑上已登录的本机 Agent CLI（Codex / Claude Code / Antigravity）在指定授权目录中执行并返回结果。',
      inputSchema: z.object({
        nodeId: z.string().optional().describe('节点 ID，可省略'),
        agent: z.enum(['codex', 'claude-code', 'antigravity']).describe('要调用的本机 Agent CLI'),
        cwd: z.string().describe('本机项目目录（必须在授权目录内）'),
        prompt: z.string().describe('交给本机 Agent 的完整任务说明'),
        timeoutSec: z.number().int().min(10).max(600).optional().describe('超时秒数，默认 300'),
      }),
      execute: async ({ nodeId, agent, cwd, prompt, timeoutSec = 300 }) => {
        const res = await callNode(ctx.bot.teamId, nodeId, 'agent_task', { agent, cwd, prompt, timeoutSec }, (timeoutSec + 15) * 1000);
        return res.ok ? res.result : { error: res.error };
      },
    }),
  };
}
