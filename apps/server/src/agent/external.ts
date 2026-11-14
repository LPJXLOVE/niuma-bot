/**
 * 直接驱动本机的 Agent CLI（Codex / Claude Code）完成任务。
 * 把它们的 JSON 事件流翻译成 OpenBot 的实时事件，并存成 ModelMessage 格式，前端无需区分来源。
 */
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import { publish } from '../lib/events.js';
import { newId } from '../lib/id.js';
import { defaultAgentCwd } from '../lib/paths.js';
import type { RunContext } from './approval.js';
import { copyToDir, type UploadRefPart } from './attachments.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export { defaultAgentCwd } from '../lib/paths.js';

/** 审批桥的鉴权 token：只有本次运行能用 */
export const approvalToken = (runId: string) => createHmac('sha256', config.secretKey).update(`approval:${runId}`).digest('hex');

type Msg = { role: 'assistant' | 'tool'; content: any[] };

/** 正在运行的 Agent 子进程；worker 退出时一并结束，避免留下孤儿进程 */
const children = new Set<import('node:child_process').ChildProcess>();
export function killAllAgents() {
  for (const c of children) c.kill('SIGTERM');
}
process.on('exit', killAllAgents);

/** 把事件累积成 ModelMessage 序列（assistant[text, tool-call…] → tool[tool-result] → …） */
class Transcript {
  messages: Msg[] = [];
  private parts: any[] = [];
  text(t: string) {
    if (!t.trim()) return;
    const last = this.parts[this.parts.length - 1];
    if (last?.type === 'text') last.text += '\n\n' + t;
    else this.parts.push({ type: 'text', text: t });
  }
  toolCall(toolCallId: string, toolName: string, input: unknown) {
    this.parts.push({ type: 'tool-call', toolCallId, toolName, input: input ?? {} });
  }
  toolResult(toolCallId: string, toolName: string, output: unknown, isError = false) {
    this.flush();
    const value = typeof output === 'string' ? output : JSON.stringify(output ?? null);
    this.messages.push({
      role: 'tool',
      content: [{ type: 'tool-result', toolCallId, toolName, output: isError ? { type: 'error-text', value } : { type: 'text', value } }],
    });
  }
  flush() {
    if (this.parts.length) this.messages.push({ role: 'assistant', content: this.parts });
    this.parts = [];
  }
  finalText() {
    const all = [...this.messages, ...(this.parts.length ? [{ role: 'assistant', content: this.parts }] : [])];
    return all.flatMap((m) => (m.role === 'assistant' ? m.content.filter((p) => p.type === 'text').map((p) => p.text) : [])).join('\n');
  }
}

/** 提供给 Agent 的团队上下文：角色、长期记忆、技能清单 */
function buildContext(bot: RunContext['bot'], memories: { content: string }[], skills: { name: string; description: string }[]) {
  return [
    `你是 OpenBot 团队里的「${bot.name}」，用户通过 OpenBot 给你派活。像同事一样把事情做完，最后用简洁的中文汇报：做了什么、结果、产出文件路径、还需要用户决定什么。`,
    bot.role ? `## 你的角色\n${bot.role}` : '',
    memories.length ? `## 关于用户的长期记忆\n${memories.map((m) => `- ${m.content}`).join('\n')}` : '',
    skills.length ? `## 用户为你准备的技能（用户输入 /技能名 时会附上完整说明）\n${skills.map((s) => `- ${s.name}: ${s.description}`).join('\n')}` : '',
    '## 记忆\n用户说“记住…”“以后都…”，或你发现了用户长期适用的偏好、约定时，调用 OpenBot 的 remember 工具（MCP 服务 openbot）存下来；工具不可用时，在回复末尾单独一行写 <remember>要记住的内容</remember>。',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** OpenBot 的 MCP 桥（审批、记忆），只对本次运行有效 */
function openbotBridge(runId: string) {
  return {
    command: process.execPath,
    args: [path.resolve(here, '../../agent-bridge/approval-mcp.mjs')],
    env: { OPENBOT_API: `http://127.0.0.1:${config.apiPort}`, OPENBOT_RUN_ID: runId, OPENBOT_TOKEN: approvalToken(runId) },
  };
}

interface AgentSpec {
  command: string;
  args: string[];
  /** 处理一行 JSON 事件 */
  onEvent: (e: any) => Promise<void>;
}

export async function runExternalAgent(ctx: RunContext, opts: { prompt: string; attachments: UploadRefPart[]; sessionId: string | null; sessionKey?: string; memories: { content: string }[]; skills: { name: string; description: string }[] }) {
  const { bot, runId, conversationId } = ctx;
  const cfg = bot.agentConfig ?? {};
  const cwd = cfg.cwd || defaultAgentCwd(bot.id);
  mkdirSync(cwd, { recursive: true });

  const t = new Transcript();
  let sessionId = opts.sessionId;
  let failure: string | null = null;
  let usage: unknown = null;
  let streamedText = false;
  const toolNames = new Map<string, string>();
  const emit = (e: Parameters<typeof publish>[1]) => publish(conversationId, e);
  const context = buildContext(bot, opts.memories, opts.skills);

  // 附件复制到工作目录，并在任务里写明路径
  const attPaths = opts.attachments.length ? await copyToDir(cwd, opts.attachments) : [];
  const imagePaths = attPaths.filter((_, i) => opts.attachments[i].isImage);
  const taskText =
    (opts.prompt || '请查看附件') + (attPaths.length ? `\n\n用户上传的附件（已放在工作目录里）：\n${attPaths.map((p) => `- ${p}`).join('\n')}` : '');

  let spec: AgentSpec;

  if (bot.engine === 'codex') {
    // Codex 没有“追加系统提示词”的参数：首轮把上下文放在任务前面，续接时会话里已经有了
    const prompt = sessionId ? taskText : `${context}\n\n---\n\n## 任务\n${taskText}`;
    const common = ['--json', '--skip-git-repo-check', ...(cfg.model ? ['-m', cfg.model] : []), ...imagePaths.flatMap((p) => ['-i', p])];
    const sandbox = cfg.sandbox ?? 'workspace-write';
    const sandboxArgs = sandbox === 'danger-full-access' ? ['--dangerously-bypass-approvals-and-sandbox'] : ['-c', `sandbox_mode="${sandbox}"`];
    // OpenBot 的工具（remember）通过 MCP 提供给 Codex
    const bridge = openbotBridge(runId);
    const mcpArgs = [
      '-c', `mcp_servers.openbot.command=${JSON.stringify(bridge.command)}`,
      '-c', `mcp_servers.openbot.args=${JSON.stringify(bridge.args)}`,
      ...Object.entries(bridge.env).flatMap(([k, v]) => ['-c', `mcp_servers.openbot.env.${k}=${JSON.stringify(v)}`]),
      // OpenBot 自己的工具不需要 Codex 再确认（exec 模式下没人能确认，会直接失败）
      '-c', 'mcp_servers.openbot.default_tools_approval_mode="approve"',
    ];
    spec = {
      command: 'codex',
      args: sessionId ? ['exec', 'resume', ...common, ...sandboxArgs, ...mcpArgs, sessionId, prompt] : ['exec', ...common, ...sandboxArgs, ...mcpArgs, prompt],
      onEvent: async (e) => {
        if (e.type === 'thread.started') sessionId = e.thread_id;
        else if (e.type === 'turn.completed') usage = e.usage ?? null;
        else if (e.type === 'turn.failed') failure = e.error?.message ?? 'Codex 执行失败';
        else if (e.type === 'error') failure = e.message ?? 'Codex 出错';
        else if (e.type === 'item.started' || e.type === 'item.completed') {
          const it = e.item ?? {};
          const done = e.type === 'item.completed';
          const call = codexToolCall(it);
          if (it.type === 'agent_message' && done && it.text) {
            t.text(it.text);
            await emit({ type: 'text-delta', runId, text: (streamedText ? '\n\n' : '') + it.text });
            streamedText = true;
          } else if (it.type === 'reasoning' && done && it.text) {
            await emit({ type: 'reasoning-delta', runId, text: it.text + '\n' });
          } else if (call) {
            if (!toolNames.has(it.id)) {
              toolNames.set(it.id, call.name);
              t.toolCall(it.id, call.name, call.input);
              await emit({ type: 'tool-call', runId, toolCallId: it.id, toolName: call.name, input: call.input });
              streamedText = false;
            }
            if (done) {
              const out = codexToolOutput(it);
              t.toolResult(it.id, call.name, out.value, out.isError);
              await emit({ type: 'tool-result', runId, toolCallId: it.id, toolName: call.name, output: out.value, isError: out.isError });
            }
          }
        }
      },
    };
  } else {
    // Claude Code
    const args = ['-p', taskText, '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--append-system-prompt', context];
    if (sessionId) args.push('--resume', sessionId);
    if (cfg.model) args.push('--model', cfg.model);
    const mcpServers: Record<string, unknown> = {};
    for (const s of bot.mcpServers ?? []) {
      mcpServers[s.name] = s.type === 'stdio' ? { command: s.command, args: s.args ?? [], env: s.env ?? {} } : { type: 'http', url: s.url, headers: s.headers ?? {} };
    }
    // OpenBot 的工具（remember，以及非全自动时的审批）
    mcpServers.openbot = openbotBridge(runId);
    if (bot.approvalMode === 'auto') {
      args.push('--permission-mode', 'bypassPermissions');
    } else {
      // 需要权限的操作交给 OpenBot 审批卡片
      args.push('--permission-mode', 'acceptEdits', '--permission-prompt-tool', 'mcp__openbot__approve');
    }
    if (Object.keys(mcpServers).length) args.push('--mcp-config', JSON.stringify({ mcpServers }));

    spec = {
      command: 'claude',
      args,
      onEvent: async (e) => {
        if (e.session_id) sessionId = e.session_id;
        if (e.type === 'stream_event') {
          const ev = e.event;
          if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && !e.parent_tool_use_id) {
            await emit({ type: 'text-delta', runId, text: ev.delta.text });
            streamedText = true;
          } else if (ev?.type === 'content_block_delta' && ev.delta?.type === 'thinking_delta') {
            await emit({ type: 'reasoning-delta', runId, text: ev.delta.thinking });
          }
        } else if (e.type === 'assistant' && !e.parent_tool_use_id) {
          for (const p of e.message?.content ?? []) {
            if (p.type === 'text') {
              t.text(p.text);
              if (!streamedText) await emit({ type: 'text-delta', runId, text: p.text });
              streamedText = false;
            } else if (p.type === 'tool_use' && p.name !== 'mcp__openbot__approve') {
              toolNames.set(p.id, p.name);
              t.toolCall(p.id, p.name, p.input);
              await emit({ type: 'tool-call', runId, toolCallId: p.id, toolName: p.name, input: p.input });
            }
          }
        } else if (e.type === 'user' && !e.parent_tool_use_id) {
          for (const p of e.message?.content ?? []) {
            if (p.type !== 'tool_result' || !toolNames.has(p.tool_use_id)) continue;
            const name = toolNames.get(p.tool_use_id)!;
            const value = Array.isArray(p.content) ? p.content.map((c: any) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n') : String(p.content ?? '');
            t.toolResult(p.tool_use_id, name, value, !!p.is_error);
            await emit({ type: 'tool-result', runId, toolCallId: p.tool_use_id, toolName: name, output: value, isError: !!p.is_error });
          }
        } else if (e.type === 'result') {
          usage = { ...(e.usage ?? {}), costUsd: e.total_cost_usd, durationMs: e.duration_ms, turns: e.num_turns };
          if (e.is_error || (e.subtype && e.subtype !== 'success')) failure = (typeof e.result === 'string' && e.result) || `Claude Code 执行失败（${e.subtype}）`;
        }
      },
    };
  }

  // ---------- 启动进程 ----------
  const env = { ...process.env };
  delete env.CLAUDECODE; // 避免被识别成嵌套在另一个 Claude Code 会话里
  const child = spawn(spec.command, spec.args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env });
  children.add(child);
  child.on('close', () => children.delete(child));
  let stderr = '';
  child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)));
  const onAbort = () => {
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), 5000).unref();
  };
  ctx.abortSignal?.addEventListener('abort', onAbort);

  const exit = new Promise<number | null>((resolve, reject) => {
    child.on('error', (err: any) => reject(err.code === 'ENOENT' ? new Error(`本机没有找到 ${spec.command} 命令，请先安装并登录`) : err));
    child.on('close', resolve);
  });

  // 串行处理事件，保证消息顺序
  const rl = readline.createInterface({ input: child.stdout });
  let chain = Promise.resolve();
  rl.on('line', (line) => {
    if (!line.trim().startsWith('{')) return;
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      return;
    }
    chain = chain.then(() => spec.onEvent(e)).catch((err) => console.error('[agent] event error', err));
  });

  let code: number | null;
  try {
    code = await exit;
  } finally {
    ctx.abortSignal?.removeEventListener('abort', onAbort);
  }
  await chain;
  t.flush();

  // ---------- 保存 ----------
  if (sessionId && sessionId !== opts.sessionId) {
    if (opts.sessionKey) {
      // 群聊：每个 Agent 成员一个会话
      await db
        .update(schema.conversations)
        .set({ agentSessions: sql`${schema.conversations.agentSessions} || ${JSON.stringify({ [opts.sessionKey]: sessionId })}::jsonb` })
        .where(eq(schema.conversations.id, conversationId));
    } else {
      await db.update(schema.conversations).set({ agentSessionId: sessionId }).where(eq(schema.conversations.id, conversationId));
    }
  }
  const remembered = [...t.finalText().matchAll(/<remember>([\s\S]*?)<\/remember>/g)].map((m) => m[1].trim()).filter(Boolean);
  if (remembered.length) {
    // 已经用 remember 工具存过的不再重复存
    const have = new Set((await db.select({ content: schema.memories.content }).from(schema.memories).where(eq(schema.memories.botId, bot.id))).map((m) => m.content));
    const fresh = [...new Set(remembered)].filter((c) => !have.has(c));
    if (fresh.length) await db.insert(schema.memories).values(fresh.map((content) => ({ id: newId('mem'), botId: bot.id, content })));
  }

  if (ctx.abortSignal?.aborted) throw new Error('任务已被用户停止');
  if (!failure && code !== 0) failure = `${spec.command} 退出码 ${code}${stderr.trim() ? `：${stderr.trim().split('\n').slice(-3).join(' ')}` : ''}`;
  return { messages: t.messages, usage, failure };
}

// ---------- Codex 事件 → 工具调用 ----------
function codexToolCall(it: any): { name: string; input: unknown } | null {
  switch (it.type) {
    case 'command_execution':
      return { name: 'bash', input: { command: String(it.command ?? '').replace(/^\/bin\/(?:ba|z)?sh -lc (['"])([\s\S]*)\1$/, '$2') } };
    case 'file_change':
      return { name: 'edit_files', input: { changes: it.changes } };
    case 'mcp_tool_call':
      return { name: `mcp__${it.server}__${it.tool}`, input: it.arguments ?? {} };
    case 'web_search':
      return { name: 'web_search', input: { query: it.query } };
    case 'todo_list':
      return { name: 'todo_list', input: { items: it.items } };
    default:
      return null;
  }
}

function codexToolOutput(it: any): { value: unknown; isError: boolean } {
  switch (it.type) {
    case 'command_execution':
      return { value: { exitCode: it.exit_code, output: it.aggregated_output }, isError: it.status === 'failed' || (it.exit_code ?? 0) !== 0 };
    case 'file_change':
      return { value: { status: it.status, changes: it.changes }, isError: it.status === 'failed' };
    case 'mcp_tool_call':
      return { value: it.result ?? it.error ?? null, isError: !!it.error || it.status === 'failed' };
    default:
      return { value: { status: it.status ?? 'completed' }, isError: it.status === 'failed' };
  }
}
