/**
 * 通用 ACP（Agent Client Protocol）本机 Agent 适配器。
 *
 * 通过 stdio 上的换行分隔 JSON-RPC 2.0 与任意兼容 ACP 的本地 Coding Agent 通信
 * （如 opencode、cursor-agent、dsh、kiro-cli、claude-agent-acp、自定义 ACP 脚本等）：
 * 1. `initialize` 握手并探测能力；
 * 2. `session/new`、`session/resume` 或 `session/load` 建立/续接会话（可透传 MCP 服务）；
 * 3. 通过会话配置选项或旧版 `session/set_model` 指定模型；
 * 4. `session/prompt` 发送任务，消费 `session/update` 流式事件；
 * 5. 将 Agent 发来的 `session/request_permission` 请求实时转为 Niuma Bot 审批卡片；
 * 6. 用户停止时发送 `session/cancel` 并优雅退出子进程。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import { requestApproval, type RunContext } from '../approval.js';
import { publish } from '../../lib/events.js';
import { newId } from '../../lib/id.js';
import { sanitizeToolName } from '../context.js';
import { resolveCommand } from '../../lib/command.js';

export interface AcpRunOptions {
  command: string;
  args?: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  prompt: string;
  model?: string;
  reasoningEffort?: string | null;
  deepseekHarness?: boolean;
  readOnly?: boolean;
  onProcess?: (proc: ChildProcessWithoutNullStreams) => void;
  sessionId?: string | null;
  mcpServers?: Array<
    | { name: string; command: string; args?: string[]; env?: Array<{ name: string; value: string }> }
    | { type: 'http'; name: string; url: string; headers?: Array<{ name: string; value: string }> }
  >;
  onSessionId?: (sessionId: string) => Promise<void> | void;
}

interface AcpSelectChoice {
  value: string;
  name: string;
  options?: AcpSelectChoice[];
}

interface AcpConfigOption {
  id: string;
  category?: string;
  type: string;
  currentValue: string;
  options: AcpSelectChoice[];
}

interface AcpSessionResponse {
  sessionId?: string;
  configOptions?: AcpConfigOption[];
}

function matchesHarnessModel(value: string, modelId: string) {
  try {
    const route: unknown = JSON.parse(value);
    return Array.isArray(route) && route.length === 2 && route[1] === modelId;
  } catch {
    return false;
  }
}

export interface AcpTranscriptMessage {
  role: 'assistant' | 'tool';
  content: any[];
}

export interface AcpRunResult {
  messages: AcpTranscriptMessage[];
  usage: unknown;
  meta?: Record<string, unknown>;
  failure?: string;
  sessionId?: string;
  finalText: string;
}

export interface AcpProbeResult {
  ok: boolean;
  protocolVersion?: number;
  agentName?: string;
  agentVersion?: string;
  capabilities?: Record<string, unknown>;
  modelCheck?: 'passed' | 'failed';
  error?: string;
}

interface PendingRpc {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/** 简单的 JSON-RPC 2.0 over stdio 客户端 */
class AcpClient {
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private rl: readline.Interface;
  private closed = false;
  stderr = '';

  constructor(
    readonly proc: ChildProcessWithoutNullStreams,
    private readonly onNotification: (method: string, params: any) => void,
    private readonly onRequest: (id: number | string, method: string, params: any) => Promise<void>,
  ) {
    proc.stderr.on('data', (chunk) => {
      this.stderr += chunk.toString('utf8');
      if (this.stderr.length > 8000) this.stderr = this.stderr.slice(-8000);
    });

    this.rl = readline.createInterface({ input: proc.stdout });
    // A child can exit while the client is sending an approval or cancellation.
    proc.stdin.on('error', () => {});
    this.rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('{')) return;
      let msg: any;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
        const entry = this.pending.get(Number(msg.id));
        if (!entry) return;
        this.pending.delete(Number(msg.id));
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          entry.resolve(msg.result);
        }
        return;
      }
      if (typeof msg.method === 'string' && msg.id !== undefined) {
        void this.onRequest(msg.id, msg.method, msg.params);
        return;
      }
      if (typeof msg.method === 'string') {
        this.onNotification(msg.method, msg.params);
      }
    });

    proc.on('close', (code) => {
      this.closed = true;
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`ACP 进程已退出（退出码 ${code ?? 'unknown'}）`));
        this.pending.delete(id);
      }
    });
  }

  sendRaw(payload: Record<string, unknown>) {
    if (this.closed || !this.proc.stdin.writable) return;
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  notify(method: string, params?: Record<string, unknown>) {
    this.sendRaw({ jsonrpc: '2.0', method, params: params ?? {} });
  }

  replyResult(id: number | string, result: unknown) {
    this.sendRaw({ jsonrpc: '2.0', id, result });
  }

  replyError(id: number | string, code: number, message: string) {
    this.sendRaw({ jsonrpc: '2.0', id, error: { code, message } });
  }

  request<T = any>(method: string, params?: Record<string, unknown>, timeoutMs = 120_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error('ACP 进程已关闭'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP 请求 ${method} 超时`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.sendRaw({ jsonrpc: '2.0', id, method, params: params ?? {} });
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.rl.close();
    try {
      this.proc.stdin.end();
    } catch {}
    if (!this.proc.killed) {
      this.proc.kill('SIGTERM');
      const timer = setTimeout(() => this.proc.kill('SIGKILL'), 5_000);
      timer.unref();
      this.proc.once('close', () => clearTimeout(timer));
    }
  }
}

async function setSessionOption(
  client: AcpClient,
  sessionId: string,
  option: AcpConfigOption,
  requested: string,
  harnessModel = false,
) {
  const choices = option.options.flatMap((choice) => choice.options ?? [choice]);
  const exact = choices.find((choice) => choice.value === requested);
  const named = choices.filter((choice) => choice.name === requested || (harnessModel && matchesHarnessModel(choice.value, requested)));
  const value = exact?.value ?? (named.length === 1 ? named[0].value : undefined);
  if (value === undefined) {
    throw new Error(`ACP 选项「${option.id}」无法选择「${requested}」。可用值：${choices.map((choice) => choice.name).join('、')}`);
  }
  if (value === option.currentValue) return;
  const response = await client.request<AcpSessionResponse>('session/set_config_option', {
    sessionId, configId: option.id, value,
  }, 10_000);
  if (response.configOptions?.find((item) => item.id === option.id)?.currentValue !== value) {
    throw new Error(`ACP 未确认「${option.id}」已切换到「${requested}」`);
  }
  return response.configOptions;
}

/** 探测本地 ACP 命令是否可用并返回协议/Agent 信息 */
export async function probeAcpCommand(
  command: string,
  args: string[] = [],
  env: Record<string, string | undefined> = process.env,
  cwd = process.cwd(),
  testModel = false,
): Promise<AcpProbeResult> {
  if (!command.trim()) return { ok: false, error: '请先填写 ACP 可执行命令' };
  let proc: ChildProcessWithoutNullStreams;
  try {
    const r = resolveCommand(command.trim(), args, { env: env as NodeJS.ProcessEnv });
    proc = spawn(r.command, r.args, { cwd, env: env as NodeJS.ProcessEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (err: any) {
    return { ok: false, error: String(err?.message ?? err) };
  }

  const spawnErr = new Promise<never>((_, reject) => {
    proc.once('error', (e) => reject(e));
  });

  let receivedText = false;
  const client = new AcpClient(
    proc,
    (method, params) => {
      if (method === 'session/update' && params?.update?.sessionUpdate === 'agent_message_chunk'
        && params.update.content?.type === 'text' && params.update.content.text?.trim()) receivedText = true;
    },
    async (id) => {
      client.replyError(id, -32601, 'Not supported during probe');
    },
  );

  try {
    const res = await Promise.race([
      client.request<any>(
        'initialize',
        {
          protocolVersion: 1,
          clientInfo: { name: 'Niuma Bot', version: '1.0.0' },
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        },
        12_000,
      ),
      spawnErr,
    ]);
    const result: AcpProbeResult = {
      ok: true,
      protocolVersion: typeof res?.protocolVersion === 'number' ? res.protocolVersion : 1,
      agentName: res?.agentInfo?.name ?? command,
      agentVersion: res?.agentInfo?.version ?? undefined,
      capabilities: res?.agentCapabilities ?? {},
    };
    if (!testModel) return result;

    let sessionId: string | undefined;
    try {
      const session = await client.request<AcpSessionResponse>('session/new', { cwd, mcpServers: [] }, 12_000);
      sessionId = session.sessionId;
      if (!sessionId) throw new Error('ACP Agent 未返回 sessionId');
      const response = await client.request<{ stopReason: string }>('session/prompt', {
        sessionId, prompt: [{ type: 'text', text: 'Reply with OK only. Do not use tools.' }],
      }, 30_000);
      if (response.stopReason !== 'end_turn' || !receivedText) throw new Error('模型未返回完整文本');
      return { ...result, modelCheck: 'passed' };
    } catch (err) {
      return { ...result, modelCheck: 'failed', error: err instanceof Error ? err.message : String(err) };
    } finally {
      if (sessionId && res?.agentCapabilities?.sessionCapabilities?.close) {
        await client.request('session/close', { sessionId }, 3_000).catch(() => {});
      }
    }
  } catch (err: any) {
    const detail = client.stderr.trim().split('\n').slice(-2).join(' ');
    return { ok: false, error: `${String(err?.message ?? err)}${detail ? `（${detail}）` : ''}` };
  } finally {
    client.close();
  }
}

/** 提取 ACP 工具更新中的文本输出 */
function extractAcpToolOutput(update: any): unknown {
  if (Array.isArray(update?.content)) {
    const parts = update.content.map((c: any) => {
      if (c?.type === 'content' && c.content?.type === 'text') return c.content.text;
      if (c?.type === 'text') return c.text;
      if (c?.type === 'diff') return `diff ${c.path ?? ''}`;
      return JSON.stringify(c);
    });
    return parts.join('\n').trim() || { status: update.status ?? 'completed' };
  }
  if (update?.rawOutput !== undefined) return update.rawOutput;
  return { status: update?.status ?? 'completed' };
}

/** 运行一次通用 ACP 会话轮次 */
export async function runAcpAgent(ctx: RunContext, opts: AcpRunOptions): Promise<AcpRunResult> {
  const { runId, conversationId, bot } = ctx;
  const messages: AcpTranscriptMessage[] = [];
  let parts: any[] = [];
  let fullText = '';
  const openTools = new Map<string, { name: string; input: unknown }>();

  const flushAssistant = () => {
    if (parts.length) {
      messages.push({ role: 'assistant', content: parts });
      parts = [];
    }
  };

  const appendText = (delta: string) => {
    if (!delta) return;
    fullText += delta;
    const last = parts[parts.length - 1];
    if (last?.type === 'text') last.text += delta;
    else parts.push({ type: 'text', text: delta });
    void publish(conversationId, { type: 'text-delta', runId, text: delta });
  };

  const emitToolCall = (callId: string, toolName: string, input: unknown) => {
    if (openTools.has(callId)) return;
    openTools.set(callId, { name: toolName, input });
    parts.push({ type: 'tool-call', toolCallId: callId, toolName, input: input ?? {} });
    void publish(conversationId, { type: 'tool-call', runId, toolCallId: callId, toolName, input: input ?? {} });
  };

  const emitToolResult = (callId: string, toolName: string, output: unknown, isError: boolean) => {
    flushAssistant();
    const value = typeof output === 'string' ? output : JSON.stringify(output ?? null);
    messages.push({
      role: 'tool',
      content: [{ type: 'tool-result', toolCallId: callId, toolName, output: isError ? { type: 'error-text', value } : { type: 'text', value } }],
    });
    openTools.delete(callId);
    void publish(conversationId, { type: 'tool-result', runId, toolCallId: callId, toolName, output, isError });
  };

  let proc: ChildProcessWithoutNullStreams;
  try {
    const r = resolveCommand(opts.command, opts.args ?? [], { env: opts.env as NodeJS.ProcessEnv });
    proc = spawn(r.command, r.args, {
      cwd: opts.cwd,
      env: opts.env as NodeJS.ProcessEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err: any) {
    return { messages: [], usage: null, failure: `无法启动 ACP 命令「${opts.command}」：${err?.message ?? err}`, finalText: '' };
  }

  let activeSessionId: string | null = opts.sessionId ?? null;
  let openedSession = false;
  opts.onProcess?.(proc);

  const client = new AcpClient(
    proc,
    (method, params) => {
      if (method !== 'session/update' || !params?.update) return;
      if (opts.deepseekHarness && (!openedSession || params.sessionId !== activeSessionId)) return;
      const u = params.update;
      const kind = u.sessionUpdate ?? u.type;
      switch (kind) {
        case 'agent_message_chunk': {
          const text = u.content?.type === 'text' ? String(u.content.text ?? '') : typeof u.text === 'string' ? u.text : '';
          appendText(text);
          break;
        }
        case 'agent_thought_chunk': {
          const delta = u.content?.type === 'text' ? String(u.content.text ?? '') : typeof u.text === 'string' ? u.text : '';
          if (delta) void publish(conversationId, { type: 'reasoning-delta', runId, text: delta });
          break;
        }
        case 'tool_call': {
          const callId = String(u.toolCallId ?? newId('tc'));
          const rawTitle = String(u.title ?? u.kind ?? 'tool');
          const toolName = sanitizeToolName(rawTitle);
          const rawInput = u.rawInput ?? { kind: u.kind, locations: u.locations };
          const input =
            toolName !== rawTitle && rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) && !('title' in rawInput)
              ? { title: rawTitle, ...rawInput }
              : rawInput;
          emitToolCall(callId, toolName, input);
          break;
        }
        case 'tool_call_update': {
          const callId = String(u.toolCallId ?? '');
          const tracked = openTools.get(callId);
          if (tracked && u.rawInput !== undefined) tracked.input = u.rawInput;
          const toolName = tracked?.name ?? sanitizeToolName(String(u.title ?? u.kind ?? 'tool'));
          if (!tracked && callId) emitToolCall(callId, toolName, u.rawInput ?? {});
          if (u.status === 'completed' || u.status === 'failed' || u.status === 'cancelled') {
            emitToolResult(callId || newId('tc'), toolName, extractAcpToolOutput(u), u.status !== 'completed');
          }
          break;
        }
        case 'plan': {
          if (Array.isArray(u.entries) && u.entries.length) {
            const callId = `plan_${newId('tc')}`;
            emitToolCall(callId, 'todo_list', { items: u.entries });
            emitToolResult(callId, 'todo_list', { status: 'updated', count: u.entries.length }, false);
          }
          break;
        }
      }
    },
    async (id, method, params) => {
      if (method === 'session/request_permission') {
        const options: Array<{ optionId: string; name?: string; kind?: string }> = Array.isArray(params?.options) ? params.options : [];
        const allowOption =
          options.find((o) => o.kind === 'allow_once') ??
          options.find((o) => o.kind === 'allow_always');
        const rejectOption = options.find((o) => o.kind === 'reject_once') ?? options.find((o) => o.kind === 'reject_always');

        if (ctx.abortSignal?.aborted || opts.readOnly) {
          client.replyResult(id, { outcome: { outcome: 'cancelled' } });
          return;
        }
        const tc = params?.toolCall ?? {};
        const tracked = openTools.get(String(tc.toolCallId ?? ''));
        const input = tc.rawInput ?? tracked?.input;
        const needsSandboxApproval = opts.deepseekHarness && (
          !input || (typeof input === 'object' && 'sandbox_permissions' in input)
        );
        if (bot.approvalMode === 'auto' && allowOption && !needsSandboxApproval) {
          client.replyResult(id, { outcome: { outcome: 'selected', optionId: allowOption.optionId } });
          return;
        }

        const toolName = String(tc.title ?? tracked?.name ?? tc.kind ?? 'acp_action');
        const reason = `ACP 引擎请求执行：${toolName}`;
        try {
          const decision = await requestApproval(ctx, toolName, input ?? tc, reason);
          if (decision === 'approved' && allowOption && !ctx.abortSignal?.aborted) {
            client.replyResult(id, { outcome: { outcome: 'selected', optionId: allowOption.optionId } });
          } else if (rejectOption) {
            client.replyResult(id, { outcome: { outcome: 'selected', optionId: rejectOption.optionId } });
          } else {
            client.replyResult(id, { outcome: { outcome: 'cancelled' } });
          }
        } catch {
          client.replyResult(id, { outcome: { outcome: 'cancelled' } });
        }
        return;
      }
      client.replyError(id, -32601, `Method not supported: ${method}`);
    },
  );

  let canClose = false;
  let abortTimer: NodeJS.Timeout | undefined;
  const onAbort = () => {
    if (openedSession) client.notify('session/cancel', { sessionId: activeSessionId });
    abortTimer = setTimeout(() => client.close(), 3_000);
    abortTimer.unref();
  };
  ctx.abortSignal?.addEventListener('abort', onAbort, { once: true });

  const spawnErr = new Promise<never>((_, reject) => {
    proc.once('error', (e) => reject(e));
  });

  let usage: unknown = null;
  let meta: Record<string, unknown> | undefined;
  let failure: string | undefined;

  try {
    ctx.abortSignal?.throwIfAborted();
    const initRes = await Promise.race([
      client.request<any>('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'Niuma Bot', version: '1.0.0' },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }, 20_000),
      spawnErr,
    ]);

    const capabilities = initRes?.agentCapabilities;
    const resumeMethod = capabilities?.sessionCapabilities?.resume ? 'session/resume'
      : capabilities?.loadSession ? 'session/load' : null;
    canClose = !!capabilities?.sessionCapabilities?.close;
    const workspace = { cwd: opts.cwd, mcpServers: opts.mcpServers ?? [] };
    let session: AcpSessionResponse | undefined;
    if (activeSessionId && resumeMethod) {
      try {
        session = await client.request<AcpSessionResponse>(resumeMethod, { sessionId: activeSessionId, ...workspace }, 20_000) ?? {};
        openedSession = true;
      } catch (err) {
        if (opts.deepseekHarness) throw new Error(`无法续接 DeepSeek Harness 会话：${err instanceof Error ? err.message : String(err)}`);
        activeSessionId = null;
      }
    } else if (activeSessionId && opts.deepseekHarness) {
      throw new Error('当前 DeepSeek Harness 版本未声明会话续接能力');
    }

    ctx.abortSignal?.throwIfAborted();
    if (!openedSession) {
      session = await client.request<AcpSessionResponse>('session/new', workspace, 20_000);
      activeSessionId = session?.sessionId ?? null;
      if (!activeSessionId) throw new Error('ACP Agent 未返回 sessionId');
      openedSession = true;
    }

    if (!activeSessionId) throw new Error('ACP Agent 未返回 sessionId');
    let configOptions = session?.configOptions;
    if (opts.model && opts.deepseekHarness) {
      const model = configOptions?.find((option) => option.type === 'select' && (option.id === 'model' || option.category === 'model'));
      if (!model) throw new Error('当前 DeepSeek Harness 会话未提供模型选择');
      configOptions = await setSessionOption(client, activeSessionId, model, opts.model, true) ?? configOptions;
    } else if (opts.model) {
      await client.request('session/set_model', { sessionId: activeSessionId, modelId: opts.model }, 10_000).catch(() => {});
    }

    if (opts.reasoningEffort) {
      const effort = configOptions?.find((option) => option.type === 'select' && (option.id === 'reasoning_effort' || option.category === 'thought_level'));
      if (!effort) throw new Error('当前模型未提供推理强度设置');
      const value = opts.reasoningEffort === 'medium' ? 'high' : opts.reasoningEffort;
      await setSessionOption(client, activeSessionId, effort, value);
    }

    ctx.abortSignal?.throwIfAborted();
    if (activeSessionId !== opts.sessionId) await opts.onSessionId?.(activeSessionId);
    ctx.abortSignal?.throwIfAborted();
    // Prompt 执行允许较长时间（含等待审批）
    const promptRes = await client.request<any>(
      'session/prompt',
      {
        sessionId: activeSessionId,
        prompt: [{ type: 'text', text: opts.prompt }],
      },
      60 * 60_000,
    );

    if (promptRes?.usage) usage = promptRes.usage;
    if (promptRes?._meta && typeof promptRes._meta === 'object') meta = promptRes._meta as Record<string, unknown>;
    ctx.abortSignal?.throwIfAborted();
    if (opts.deepseekHarness && promptRes?.stopReason === 'refusal') failure = 'DeepSeek Harness 拒绝了该请求';
    if (opts.deepseekHarness && promptRes?.stopReason === 'cancelled') failure = 'DeepSeek Harness 取消了该请求';
  } catch (err: any) {
    if (ctx.abortSignal?.aborted) {
      throw new Error('任务已被用户停止');
    }
    const stderrTail = client.stderr.trim().split('\n').slice(-3).join(' ');
    failure = err?.code === 'ENOENT' && opts.deepseekHarness
      ? 'Niuma Bot Worker 未找到 dsh，请在 Worker 所在机器安装 DeepSeek Harness'
      : `${String(err?.message ?? err)}${stderrTail ? `（${stderrTail}）` : ''}`;
    if (opts.deepseekHarness && opts.env.DEEPSEEK_API_KEY) {
      failure = failure.replaceAll(opts.env.DEEPSEEK_API_KEY, '[已隐藏]');
    }
  } finally {
    if (canClose && openedSession && activeSessionId) {
      await client.request('session/close', { sessionId: activeSessionId }, 3_000).catch(() => {});
    }
    clearTimeout(abortTimer);
    ctx.abortSignal?.removeEventListener('abort', onAbort);
    client.close();
  }

  flushAssistant();
  return { messages, usage, meta, failure, sessionId: activeSessionId ?? undefined, finalText: fullText };
}
