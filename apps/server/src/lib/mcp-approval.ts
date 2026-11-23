import type { Tool } from '@modelcontextprotocol/sdk/types.js';

export type McpToolAccess = 'declared-read' | 'inferred-read' | 'may-write' | 'unknown';

const READ_ACTION = /^(get|list|read|search|find|query|fetch|describe|show|lookup|retrieve)$/;
const WRITE_ACTION = /^(add|archive|authorize|bulk|cancel|charge|clone|confirm|copy|create|delete|disable|edit|enable|execute|export|grant|import|insert|install|merge|modify|move|mutate|patch|pay|post|publish|purge|refund|remove|replace|reset|restore|revoke|run|send|set|share|submit|sync|transfer|trigger|unarchive|update|upload|upsert|write)$/;
const EXECUTABLE_INPUT = /^(code|command|expression|graphql|mutation|script|sql|statement)$/i;

function words(name: string): string[] {
  return name.replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * 兼容没有注解的工具。推断结果仍由智能模式的自动审核处理。
 * serverName：MCP 服务的名字。很多服务给工具名加上自己的名字当前缀（notion-fetch、linear_get_issue），
 * 前缀和服务名对得上就去掉再看动词；只影响「怎么读名字」，不像 catalogId 那样影响信不信只读声明。
 */
export function inferMcpToolAccess(name: string, catalogId?: string, serverName?: string): McpToolAccess {
  const tokens = words(name);
  if (tokens.some((token) => WRITE_ACTION.test(token))) return 'may-write';
  const operation = READ_ACTION.test(tokens[0] ?? '') ? tokens : words(name.split(/[.:/]/).at(-1) ?? name);
  const prefixes = new Set([catalogId, ...words(serverName ?? '')].filter(Boolean));
  if (operation.length > 1 && prefixes.has(operation[0])) operation.shift();
  const action = operation[0] ?? '';
  if (!READ_ACTION.test(action) || (action === 'query' && operation.length === 1)) return 'unknown';
  return 'inferred-read';
}

export function mcpToolAccess(tool: Pick<Tool, 'name' | 'annotations' | 'inputSchema'>, catalogId?: string, serverName?: string): McpToolAccess {
  if (tool.annotations?.readOnlyHint === false || tool.annotations?.destructiveHint === true) return 'may-write';
  const inferred = inferMcpToolAccess(tool.name, catalogId, serverName);
  if (inferred === 'may-write') return inferred;
  // 目录内的连接器由 Niuma Bot 选择服务地址。自定义服务的声明不能单独决定放行。
  if (catalogId && tool.annotations?.readOnlyHint === true) return 'declared-read';
  const properties = Object.keys(tool.inputSchema.properties ?? {});
  return properties.some((key) => words(key).some((word) => EXECUTABLE_INPUT.test(word))) ? 'unknown' : inferred;
}
