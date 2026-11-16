/**
 * 云电脑工具桥：Codex / Claude Code 仍然在本机运行，但可以通过 OpenBot 的 MCP 服务操作云电脑
 * （终端、文件、浏览器、保险箱、发布网页）。工具的执行、审批、审计、凭据脱敏都在 OpenBot 服务端完成，
 * 和模型引擎的 Bot 走同一套规则。
 */
import { asSchema, type ToolSet } from 'ai';
import { eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { sensitiveStrings } from '../lib/vault.js';
import type { RunContext } from './approval.js';
import { guardTools } from './guard.js';
import { pageTools, sandboxTools, vaultTools } from './tools/builtin.js';

/** 和本机 CLI 自带工具同名的，加 cloud_ 前缀，避免模型分不清是在 Mac 上还是在云电脑上执行 */
const RENAME: Record<string, string> = { bash: 'cloud_bash', read_file: 'cloud_read_file', write_file: 'cloud_write_file', list_files: 'cloud_list_files' };
const ORIGINAL = Object.fromEntries(Object.entries(RENAME).map(([a, b]) => [b, a]));
export const cloudToolName = (name: string) => RENAME[name] ?? name;
export const originalToolName = (name: string) => ORIGINAL[name] ?? name;

function rawTools(ctx: RunContext): ToolSet {
  let tools: ToolSet = { ...sandboxTools(ctx), ...vaultTools(ctx), ...pageTools(ctx) };
  if (ctx.bot.enabledTools) {
    const allow = new Set(ctx.bot.enabledTools);
    tools = Object.fromEntries(Object.entries(tools).filter(([n]) => allow.has(n)));
  }
  return tools;
}

/** 本次运行可用的云电脑工具（名字、说明、JSON Schema），给 MCP 桥注册用 */
export async function listCloudTools(ctx: RunContext) {
  return Promise.all(
    Object.entries(rawTools(ctx)).map(async ([name, t]) => ({
      name: cloudToolName(name),
      description: `【云电脑】${(t as any).description ?? ''}`,
      inputSchema: await asSchema((t as any).inputSchema).jsonSchema,
    })),
  );
}

/** 执行一个云电脑工具：审批、审计、脱敏和模型引擎完全一样 */
export async function callCloudTool(ctx: RunContext, name: string, input: unknown): Promise<unknown> {
  // 只认对外的名字：bash 这种和本机同名的原名不接受
  if (cloudToolName(name) !== name) throw Object.assign(new Error(`没有这个云电脑工具：${name}`), { statusCode: 404 });
  const original = originalToolName(name);
  const tools = guardTools(ctx, rawTools(ctx), await sensitiveStrings(ctx.bot.teamId));
  const t = tools[original] as any;
  if (!t?.execute) throw Object.assign(new Error(`没有这个云电脑工具：${name}`), { statusCode: 404 });
  const parsed = await asSchema(t.inputSchema).validate?.(input);
  if (parsed && !parsed.success) throw Object.assign(new Error(`参数不对：${parsed.error.message}`), { statusCode: 400 });
  return t.execute(parsed ? parsed.value : input, { toolCallId: `mcp-${Date.now()}`, messages: [] });
}

/** 根据运行 ID 还原运行上下文（在 API 进程里执行工具用） */
export async function runContextFor(runId: string): Promise<RunContext | null> {
  const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));
  if (!run || !['running', 'waiting_approval'].includes(run.status)) return null;
  const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, run.botId));
  if (!bot) return null;
  // 本机 CLI 都能看图（MCP 支持图片结果）
  return { runId, conversationId: run.conversationId, bot, userId: bot.teamId, imagesInToolResults: true };
}

/** 工具结果 → MCP content：截图单独作为图片，其余转成 JSON 文字 */
export function toMcpContent(result: any) {
  const content: any[] = [];
  if (result && typeof result === 'object' && typeof result.base64 === 'string') {
    const { base64, ...rest } = result;
    content.push({ type: 'text', text: JSON.stringify(rest) }, { type: 'image', data: base64, mimeType: 'image/png' });
  } else {
    content.push({ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result ?? null) });
  }
  const isError = !!(result && typeof result === 'object' && ('error' in result || 'denied' in result));
  return { content, isError };
}
