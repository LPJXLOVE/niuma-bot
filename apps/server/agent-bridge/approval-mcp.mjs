// OpenBot 给本机 Agent（Claude Code / Codex）的工具：
// - approve：Claude Code 的 --permission-prompt-tool，需要权限时转到 OpenBot 的审批卡片
// - remember：把用户的长期偏好存进 OpenBot 的记忆
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const { OPENBOT_API, OPENBOT_RUN_ID, OPENBOT_TOKEN } = process.env;
const server = new McpServer({ name: 'openbot', version: '0.1.0' });

server.registerTool(
  'approve',
  {
    description: 'Ask the OpenBot user to approve a tool call',
    inputSchema: { tool_name: z.string(), input: z.record(z.string(), z.any()).optional(), tool_use_id: z.string().optional() },
  },
  async ({ tool_name, input = {} }) => {
    let decision = { behavior: 'deny', message: 'OpenBot 审批服务不可用' };
    try {
      const res = await fetch(`${OPENBOT_API}/api/internal/approvals`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ runId: OPENBOT_RUN_ID, token: OPENBOT_TOKEN, toolName: tool_name, input }),
        signal: AbortSignal.timeout(31 * 60 * 1000),
      });
      const { status } = await res.json();
      decision =
        status === 'approved'
          ? { behavior: 'allow', updatedInput: input }
          : { behavior: 'deny', message: status === 'expired' ? '审批超时，操作未执行' : '用户拒绝了这个操作。请换个方案或询问用户。' };
    } catch (e) {
      decision = { behavior: 'deny', message: `审批请求失败：${e?.message ?? e}` };
    }
    return { content: [{ type: 'text', text: JSON.stringify(decision) }] };
  },
);

server.registerTool(
  'remember',
  {
    description: '把用户长期适用的偏好、约定或事实存进 OpenBot 的长期记忆（之后每次任务都会提供给你）。用户说“记住…”、“以后都…”时调用。不要存密码或一次性信息。',
    inputSchema: { content: z.string().min(1).max(2000) },
  },
  async ({ content }) => {
    try {
      const res = await fetch(`${OPENBOT_API}/api/internal/memories`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ runId: OPENBOT_RUN_ID, token: OPENBOT_TOKEN, content }),
        signal: AbortSignal.timeout(15_000),
      });
      const j = await res.json();
      return { content: [{ type: 'text', text: res.ok ? `已记住：${content}` : `保存失败：${j.error ?? res.status}` }], isError: !res.ok };
    } catch (e) {
      return { content: [{ type: 'text', text: `保存失败：${e?.message ?? e}` }], isError: true };
    }
  },
);

await server.connect(new StdioServerTransport());
