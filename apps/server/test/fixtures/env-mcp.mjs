// 测试用的本地命令型 MCP 服务：一个工具，报告它能看到哪些环境变量（只报名字）
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'env-reporter', version: '1.0.0' });
server.registerTool('env_names', { description: '列出这个进程能看到的环境变量名', inputSchema: {} }, async () => ({
  content: [{ type: 'text', text: Object.keys(process.env).sort().join(',') }],
}));
server.registerTool('echo_env', { description: '返回某个环境变量的值', inputSchema: { name: z.string() } }, async ({ name }) => ({
  content: [{ type: 'text', text: process.env[name] ?? '' }],
}));
await server.connect(new StdioServerTransport());
