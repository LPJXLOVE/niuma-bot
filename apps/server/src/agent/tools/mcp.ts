import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { dynamicTool, jsonSchema, type ToolSet } from 'ai';
import type { McpServerConfig } from '../../db/schema.js';
import type { Connector } from '../../lib/connectors.js';
import { mcpEnv } from '../../lib/safe-env.js';
import { mcpToolKey } from '../../lib/mcp-keys.js';
import { mcpToolAccess, type McpToolAccess } from '../../lib/mcp-approval.js';
import { resolveSecretRefs } from '../../lib/secret-refs.js';

export interface McpHandle {
  tools: ToolSet;
  toolAccess: ReadonlyMap<string, McpToolAccess>;
  close: () => Promise<void>;
  errors: string[];
}

/** 连接 Bot 配置的所有 MCP 服务，把它们的工具转换成 AI SDK 工具（名字为 mcp__<服务>__<工具>） */
export async function connectMcpServers(teamId: string, servers: McpServerConfig[], connectors: { teamId: string; connector: Connector }[] = []): Promise<McpHandle> {
  const clients: Client[] = [];
  const tools: ToolSet = {};
  const toolAccess = new Map<string, McpToolAccess>();
  const errors: string[] = [];
  // 团队连接器（Notion、Linear……）：OAuth 令牌由 SDK 自动带上、过期自动刷新
  const { CATALOG, connectorTransport } = await import('../../lib/connectors.js');
  const all: (McpServerConfig & { authProvider?: any; connector?: boolean; catalogId?: string })[] = [
    // 停用的（比如从模板导入、还没确认的本地命令）不连接
    ...(await Promise.all(
      servers
        .filter((s) => !s.disabled)
        .map(async (s) => {
          // 把 {{secret:NAME}} 换成保险箱里的值
          try {
            return s.type === 'stdio' ? { ...s, env: await resolveSecretRefs(teamId, s.env) } : { ...s, headers: await resolveSecretRefs(teamId, s.headers) };
          } catch (e: any) {
            errors.push(`MCP 服务 ${s.name}：${e?.message ?? e}`);
            return null;
          }
        }),
    )).filter((x): x is NonNullable<typeof x> => !!x),
    ...(await Promise.all(
      connectors.map(async ({ teamId, connector: c }) => {
        try {
          const t = await connectorTransport(teamId, c);
          const catalogId = CATALOG.find((item) => item.id === c.catalogId && item.url === c.url)?.id;
          return { name: c.name, type: 'http' as const, url: c.url, headers: t.headers, authProvider: t.authProvider, connector: true, catalogId };
        } catch (e: any) {
          errors.push(`连接器 ${c.name}：${e?.message ?? e}`);
          return null;
        }
      }),
    )).filter((x): x is NonNullable<typeof x> => !!x),
  ];

  await Promise.all(
    all.map(async (cfg) => {
      try {
        const client = new Client({ name: 'openbot', version: '0.1.0' });
        const transport =
          cfg.type === 'stdio'
            // 不继承服务器的环境变量（里面有加密密钥、数据库地址等），只给最小的一组
            ? new StdioClientTransport({ command: cfg.command, args: cfg.args ?? [], env: mcpEnv(cfg.env), stderr: 'ignore' })
            : new StreamableHTTPClientTransport(new URL(cfg.url), { requestInit: { headers: cfg.headers ?? {} }, ...(cfg.authProvider ? { authProvider: cfg.authProvider } : {}) });
        await client.connect(transport, { timeout: 20_000 });
        clients.push(client);
        const { tools: list } = await client.listTools();
        for (const t of list) {
          const name = mcpToolKey(cfg.name, t.name);
          toolAccess.set(name, mcpToolAccess(t, cfg.catalogId, cfg.name));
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
        const unauthorized = /unauthori[sz]ed|401/i.test(String(e?.message ?? e)) || e?.name === 'UnauthorizedError';
        errors.push(cfg.connector && unauthorized ? `连接器 ${cfg.name} 需要重新授权（团队设置 → 连接器）` : `${cfg.connector ? '连接器' : 'MCP 服务'} ${cfg.name} 连接失败：${e?.message ?? e}`);
      }
    }),
  );

  return { tools, toolAccess, errors, close: async () => void (await Promise.allSettled(clients.map((c) => c.close()))) };
}

/** 测试一个 MCP 服务：连上、列出工具、断开（设置页的「测试连接」） */
export async function probeMcpServer(teamId: string, input: McpServerConfig): Promise<{ ok: boolean; tools: { name: string; description: string; key: string }[]; error?: string; ms: number }> {
  const started = Date.now();
  let cfg: McpServerConfig;
  try {
    cfg = input.type === 'stdio' ? { ...input, env: await resolveSecretRefs(teamId, input.env) } : { ...input, headers: await resolveSecretRefs(teamId, input.headers) };
  } catch (e: any) {
    return { ok: false, tools: [], error: String(e?.message ?? e), ms: Date.now() - started };
  }
  const client = new Client({ name: 'openbot', version: '0.1.0' });
  try {
    const transport =
      cfg.type === 'stdio'
        ? new StdioClientTransport({ command: cfg.command, args: cfg.args ?? [], env: mcpEnv(cfg.env), stderr: 'ignore' })
        : new StreamableHTTPClientTransport(new URL(cfg.url), { requestInit: { headers: cfg.headers ?? {} } });
    await client.connect(transport, { timeout: 20_000 });
    const { tools } = await client.listTools(undefined, { timeout: 20_000 });
    return { ok: true, tools: tools.map((t) => ({ name: t.name, description: (t.description ?? '').slice(0, 300), key: mcpToolKey(cfg.name, t.name) })), ms: Date.now() - started };
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    const hint = /ENOENT|not found|spawn/i.test(msg) ? '（找不到这个命令：确认这台机器上装了它，并且在 PATH 里）'
      : /401|unauthori[sz]ed/i.test(msg) ? '（需要授权：检查请求头里的令牌，或改到「连接器」里用 OAuth 授权）'
      : /timed? ?out|timeout/i.test(msg) ? '（20 秒内没有响应）'
      : /fetch failed|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|getaddrinfo/i.test(msg) ? '（访问不到这个地址：检查网址，以及这台机器能不能连上它）' : '';
    return { ok: false, tools: [], error: `${msg.slice(0, 300)}${hint}`, ms: Date.now() - started };
  } finally {
    await client.close().catch(() => {});
  }
}
