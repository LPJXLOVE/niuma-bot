// Claude Code 的 --permission-prompt-tool：需要权限时调用这里，转到 OpenBot 的审批卡片，等待用户决定。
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

await server.connect(new StdioServerTransport());
