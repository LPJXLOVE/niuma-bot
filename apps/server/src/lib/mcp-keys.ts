/** MCP 名字里只留字母、数字、下划线和短横线（各引擎的工具名都用这个规则） */
export const sanitizeMcpName = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);

/** 一个 MCP 工具在所有引擎里统一的名字：mcp__<服务>__<工具> */
export const mcpToolKey = (server: string, tool: string) => `mcp__${sanitizeMcpName(server)}__${sanitizeMcpName(tool)}`;

export type McpToolPolicy = Record<string, 'allow' | 'ask' | 'block'>;
