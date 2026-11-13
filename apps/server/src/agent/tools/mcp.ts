import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { dynamicTool, jsonSchema, type ToolSet } from 'ai';
import type { McpServerConfig } from '../../db/schema.js';

export interface McpHandle {
  tools: ToolSet;
  close: () => Promise<void>;
  errors: string[];
}

const sanitize = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);

/** 连接 Bot 配置的所有 MCP 服务，把它们的工具转换成 AI SDK 工具（名字为 mcp__<服务>__<工具>） */
export async function connectMcpServers(servers: McpServerConfig[]): Promise<McpHandle> {
  const clients: Client[] = [];
  const tools: ToolSet = {};
  const errors: string[] = [];

  await Promise.all(
    servers.map(async (cfg) => {
      try {
        const client = new Client({ name: 'openbot', version: '0.1.0' });
        const transport =
          cfg.type === 'stdio'
            ? new StdioClientTransport({ command: cfg.command, args: cfg.args ?? [], env: { ...(process.env as Record<string, string>), ...cfg.env }, stderr: 'ignore' })
            : new StreamableHTTPClientTransport(new URL(cfg.url), { requestInit: { headers: cfg.headers ?? {} } });
        await client.connect(transport, { timeout: 20_000 });
        clients.push(client);
        const { tools: list } = await client.listTools();
        for (const t of list) {
          const name = `mcp__${sanitize(cfg.name)}__${sanitize(t.name)}`;
          tools[name] = dynamicTool({
            description: `[MCP:${cfg.name}] ${t.description ?? t.name}`,
            inputSchema: jsonSchema(t.inputSchema as any),
            execute: async (args) => {
              const res = await client.callTool({ name: t.name, arguments: args as Record<string, unknown> }, undefined, { timeout: 120_000 });
              const content = (res.content as any[] | undefined) ?? [];
              const text = content.map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n');
              return res.isError ? { error: text } : { result: text || res.structuredContent };
            },
          });
        }
      } catch (e: any) {
        errors.push(`MCP 服务 ${cfg.name} 连接失败：${e?.message ?? e}`);
      }
    }),
  );

  return { tools, errors, close: async () => void (await Promise.allSettled(clients.map((c) => c.close()))) };
}
