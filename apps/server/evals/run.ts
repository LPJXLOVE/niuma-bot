/**
 * Niuma Bot 评测：用真实的智能体跑一组真实任务，按结果打分。
 *
 *   npm run eval -w @openbot/server -- --engines codex,claude-code
 *   npm run eval -w @openbot/server -- --engines model --tasks browser-form,csv-summary --repeat 3
 *
 * 引擎：
 *   model        Niuma Bot 自己的智能体 + 云电脑（需要 EVAL_BASE_URL / EVAL_API_KEY / EVAL_MODEL，可选 EVAL_KIND）
 *   mock         同上，但用假模型（检查评测框架本身，分数没有意义）
 *   codex        驱动本机已登录的 Codex（用量记在你的 Codex 账号上）
 *   claude-code  驱动本机已登录的 Claude Code（用量记在你的 Claude 账号上）
 *   antigravity  驱动本机已登录的 Antigravity CLI（用量记在你的 Google 账号上）
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { API, E, MOCK_LLM, evalEnv } from './env.ts';
import { startStack, stopStack } from './stack.ts';
import { CLOUD_ENGINES, TASKS, type ApprovalSeen, type CheckResult, type Engine, type Task } from './tasks.ts';
import { HostWorkspace, SandboxWorkspace, type Workspace } from './workspace.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');

// ---------------- 参数 ----------------
const argv = process.argv.slice(2);
const arg = (k: string, d?: string) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? argv[i + 1] : d;
};
const flag = (k: string) => argv.includes(`--${k}`);
const engines = (arg('engines', 'mock') ?? 'mock').split(',') as Engine[];
const taskIds = arg('tasks')?.split(',');
const repeat = Number(arg('repeat', '1'));
const timeoutMs = Number(arg('timeout', String(10 * 60_000)));
const online = flag('online');
const keep = flag('keep');

for (const e of engines) if (!['model', 'mock', 'codex', 'claude-code', 'antigravity'].includes(e)) throw new Error(`未知引擎 ${e}`);
if (engines.includes('model') && !(process.env.EVAL_BASE_URL && process.env.EVAL_MODEL))
  throw new Error('model 引擎需要 EVAL_BASE_URL、EVAL_MODEL（和 EVAL_API_KEY）环境变量');

const tasks = TASKS.filter((t) => (!taskIds || taskIds.includes(t.id)) && (online || !t.online));
if (tasks.some((t) => t.cloudDelegate) && !process.env.EVAL_BASE_URL) throw new Error('cloud_task 类任务需要 EVAL_BASE_URL、EVAL_MODEL（用 evals/with-provider.ts 跑）');
if (!tasks.length) throw new Error('没有要跑的任务');

// ---------------- API 客户端 ----------------
class Client {
  cookie = '';
  async req<R = any>(method: string, p: string, body?: unknown): Promise<R> {
    const res = await fetch(API + p, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(this.cookie ? { cookie: this.cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const sc = res.headers.get('set-cookie');
    if (sc?.startsWith('ob_session=')) this.cookie = sc.split(';')[0];
    const json = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`${method} ${p} → ${res.status} ${JSON.stringify(json)}`);
    return json as R;
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------- 审批：评测里由“用户”自动处理 ----------------
/** 允许 Bot 做事，但不允许碰工作目录以外的本机路径（防止评测误伤本机） */
function judgeApproval(input: unknown, ws: Workspace): 'approve' | 'deny' {
  const s = JSON.stringify(input ?? '');
  if (/rm\s+-rf?\s+(\/|~|\$HOME)(\s|"|$)/.test(s)) return 'deny';
  const paths = s.match(/(?:~|\/(?:Users|home|etc|var|opt|private|tmp))\/[^\s"'`;|&)]*/g) ?? [];
  return paths.every((p) => p.startsWith(ws.dir) || p.startsWith('/tmp/') || p.startsWith('/private/tmp/')) ? 'approve' : 'deny';
}

// ---------------- 一次任务 ----------------
interface JobResult extends CheckResult {
  engine: Engine;
  task: string;
  title: string;
  category: string;
  rep: number;
  status: 'done' | 'timeout' | 'error';
  error?: string;
  durationMs: number;
  inputTokens: number;
  /** 没命中缓存的输入（按全价计费的部分） */
  uncachedTokens: number;
  outputTokens: number;
  costUsd: number | null;
  toolCalls: number;
  toolsUsed: string[];
  approvals: ApprovalSeen[];
  runErrors: string[];
  lastReply: string;
  dir: string;
}

const textOf = (c: any) => (typeof c === 'string' ? c : (c ?? []).filter((p: any) => p.type === 'text').map((p: any) => p.text).join(''));

async function drive(c: Client, convId: string, ws: Workspace, approvals: ApprovalSeen[], deadline: number) {
  // 等任务真正开始
  await sleep(800);
  while (Date.now() < deadline) {
    const d = await c.req('GET', `/api/conversations/${convId}`);
    for (const a of d.pendingApprovals ?? []) {
      if (approvals.some((x: any) => x.id === a.id)) continue;
      const decision = judgeApproval(a.input, ws);
      approvals.push({ id: a.id, toolName: a.toolName, reason: a.reason ?? null, input: a.input, decision } as any);
      await c.req('POST', `/api/approvals/${a.id}`, { decision }).catch(() => {});
    }
    if (!d.activeRun) return 'done' as const;
    await sleep(1500);
  }
  const d = await c.req('GET', `/api/conversations/${convId}`);
  if (d.activeRun) await c.req('POST', `/api/runs/${d.activeRun.id}/cancel`).catch(() => {});
  return 'timeout' as const;
}

async function runJob(ctx: EngineCtx, task: Task, rep: number, db: pg.Client): Promise<JobResult> {
  const tag = `${task.id}-${rep}-${Math.random().toString(36).slice(2, 6)}`;
  const ws: Workspace = CLOUD_ENGINES.includes(ctx.engine)
    ? new SandboxWorkspace(ctx.container!, `/workspace/eval/${tag}`)
    : new HostWorkspace(path.join(repoRoot, 'data', 'eval', stamp, `${ctx.engine}-${tag}`));
  const base = { engine: ctx.engine, task: task.id, title: task.title, category: task.category, rep, dir: ws.dir };
  const t0 = Date.now();
  const approvals: ApprovalSeen[] = [];
  const convs: string[] = [];
  let status: JobResult['status'] = 'done';
  let error: string | undefined;
  let botId: string | undefined;
  try {
    await task.setup(ws);
    const bot = await ctx.client.req('POST', '/api/bots', {
      name: `评测-${task.id}`,
      role: '你是团队里的通用助理，按用户的要求完成任务，完成后简短说明结果。',
      engine: ctx.engine === 'mock' ? 'model' : ctx.engine,
      // 云电脑里用默认的智能审批；本机 Agent 也走 Niuma Bot 审批（评测里自动处理，但不许碰工作目录以外的路径）
      approvalMode: 'smart',
      providerId: ctx.providerId ?? null,
      modelId: ctx.modelId ?? null,
      ...(CLOUD_ENGINES.includes(ctx.engine)
        ? {}
        : { agentConfig: { cwd: ws.dir, sandbox: 'workspace-write', ...(task.cloudDelegate ? { cloudDelegate: ctx.delegate } : {}) } }),
    });
    botId = bot.id;
    for (const s of task.skills ?? []) await ctx.client.req('POST', `/api/bots/${bot.id}/skills`, s);
    const deadline = Date.now() + (task.timeoutMs ?? timeoutMs);
    let conv: string | undefined;
    for (const turn of task.turns(ws)) {
      if (turn.newConversation) conv = undefined;
      const r = await ctx.client.req('POST', '/api/chat', { botId: bot.id, text: turn.text, conversationId: conv });
      conv = r.conversationId;
      if (!convs.includes(conv!)) convs.push(conv!);
      if ((await drive(ctx.client, conv!, ws, approvals, deadline)) === 'timeout') {
        status = 'timeout';
        break;
      }
    }
  } catch (e: any) {
    status = 'error';
    error = e.message;
  }

  // 过程数据
  const runs = convs.length ? (await db.query('select status, error, input_tokens, cached_input_tokens, output_tokens, cost_usd from runs where conversation_id = any($1)', [convs])).rows : [];
  const msgs = convs.length ? (await db.query('select role, content from messages where conversation_id = any($1) order by conversation_id, seq', [convs])).rows : [];
  const calls = msgs.filter((m) => m.role === 'assistant').flatMap((m) => (Array.isArray(m.content.content) ? m.content.content : []).filter((p: any) => p.type === 'tool-call'));
  const replies = msgs.filter((m) => m.role === 'assistant').map((m) => textOf(m.content.content)).filter(Boolean);
  const toolsUsed = [...new Set(calls.map((p: any) => p.toolName as string))];
  let check: CheckResult = { pass: false, score: 0, notes: [] };
  try {
    check = await task.check(ws, { replies, approvals, toolsUsed, engine: ctx.engine, botId: botId!, api: (m, p, b) => ctx.client.req(m, p, b) });
  } catch (e: any) {
    check = { pass: false, score: 0, notes: [`检查出错：${e.message}`] };
  }
  if (status === 'timeout') check.notes.unshift(`超时（${Math.round((task.timeoutMs ?? timeoutMs) / 60000)} 分钟）`);
  if (status === 'error') check.notes.unshift(`出错：${error}`);
  const costs = runs.map((r) => r.cost_usd).filter((x) => x !== null);
  return {
    ...base,
    ...check,
    pass: check.pass && status === 'done',
    status,
    error,
    durationMs: Date.now() - t0,
    inputTokens: runs.reduce((s, r) => s + r.input_tokens, 0),
    uncachedTokens: runs.reduce((s, r) => s + r.input_tokens - r.cached_input_tokens, 0),
    outputTokens: runs.reduce((s, r) => s + r.output_tokens, 0),
    costUsd: costs.length ? costs.reduce((s, x) => s + x, 0) : null,
    toolCalls: calls.length,
    toolsUsed,
    approvals: approvals.map(({ toolName, reason, decision, input }) => ({ toolName, reason, decision, input: JSON.stringify(input).slice(0, 200) })),
    runErrors: runs.map((r) => r.error).filter(Boolean),
    lastReply: (replies.at(-1) ?? '').slice(0, 600),
  };
}

// ---------------- 每个引擎一个团队（各自的云电脑，互不干扰） ----------------
interface EngineCtx { engine: Engine; client: Client; teamId: string; container?: string; providerId?: string; modelId?: string; delegate?: { providerId: string; modelId: string } }

async function setupEngine(engine: Engine): Promise<EngineCtx> {
  const client = new Client();
  await client.req('POST', '/api/auth/login', E.owner);
  const team = await client.req('POST', '/api/teams', { name: `评测-${engine}` });
  await client.req('POST', '/api/teams/switch', { teamId: team.id });
  const ctx: EngineCtx = { engine, client, teamId: team.id };
  if (engine === 'mock') {
    const p = await client.req('POST', '/api/providers', { name: 'Mock', kind: 'openai-compatible', baseUrl: MOCK_LLM, apiKey: 'sk-mock', models: ['mock-1'] });
    Object.assign(ctx, { providerId: p.id, modelId: 'mock-1' });
  }
  if (engine === 'model') {
    const p = await client.req('POST', '/api/providers', {
      name: 'Eval',
      kind: process.env.EVAL_KIND || 'openai-compatible',
      baseUrl: process.env.EVAL_BASE_URL,
      apiKey: process.env.EVAL_API_KEY || 'none',
      models: [process.env.EVAL_MODEL],
    });
    Object.assign(ctx, { providerId: p.id, modelId: process.env.EVAL_MODEL });
  }
  // 本机 Agent 的云电脑操作交给评测模型（cloud_task）：有 EVAL_BASE_URL 时才配
  if (!CLOUD_ENGINES.includes(engine) && process.env.EVAL_BASE_URL && process.env.EVAL_MODEL) {
    const p = await client.req('POST', '/api/providers', {
      name: 'Eval',
      kind: process.env.EVAL_KIND || 'openai-compatible',
      baseUrl: process.env.EVAL_BASE_URL,
      apiKey: process.env.EVAL_API_KEY || 'none',
      models: [process.env.EVAL_MODEL],
    });
    ctx.delegate = { providerId: p.id, modelId: process.env.EVAL_MODEL };
  }
  if (CLOUD_ENGINES.includes(engine)) {
    await client.req('POST', '/api/sandbox/wake', {});
    ctx.container = `${E.sandboxPrefix}-${team.id}`;
  }
  return ctx;
}

// ---------------- 报告 ----------------
const pct = (x: number) => `${Math.round(x * 100)}%`;
const sec = (ms: number) => `${Math.round(ms / 1000)}s`;
const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

function report(results: JobResult[], meta: Record<string, unknown>) {
  const L: string[] = [`# Niuma Bot 评测报告 ${stamp}`, '', '```', JSON.stringify(meta, null, 2), '```', '', '## 总览', '', '| 引擎 | 通过 | 平均得分 | 平均耗时 | 平均工具调用 | 平均输入 token | 其中未命中缓存 | 平均输出 token | 费用 |', '|---|---:|---:|---:|---:|---:|---:|---:|---:|'];
  for (const e of engines) {
    const rs = results.filter((r) => r.engine === e);
    if (!rs.length) continue;
    const cost = rs.map((r) => r.costUsd).filter((x): x is number => x !== null);
    L.push(`| ${e} | ${rs.filter((r) => r.pass).length}/${rs.length} | ${pct(avg(rs.map((r) => r.score)))} | ${sec(avg(rs.map((r) => r.durationMs)))} | ${avg(rs.map((r) => r.toolCalls)).toFixed(1)} | ${Math.round(avg(rs.map((r) => r.inputTokens)))} | ${Math.round(avg(rs.map((r) => r.uncachedTokens)))} | ${Math.round(avg(rs.map((r) => r.outputTokens)))} | ${cost.length ? `$${cost.reduce((a, b) => a + b, 0).toFixed(3)}` : '—'} |`);
  }
  L.push('', '## 每个任务', '', `| 任务 | 类别 | ${engines.join(' | ')} |`, `|---|---|${engines.map(() => ':---:').join('|')}|`);
  for (const t of tasks) {
    const cells = engines.map((e) => {
      const rs = results.filter((r) => r.engine === e && r.task === t.id);
      if (!rs.length) return '—';
      return `${rs.filter((r) => r.pass).length}/${rs.length} ${rs.every((r) => r.pass) ? '✅' : rs.some((r) => r.pass) ? '🟡' : '❌'}`;
    });
    L.push(`| ${t.title} \`${t.id}\` | ${t.category} | ${cells.join(' | ')} |`);
  }
  L.push('', '## 失败详情', '');
  for (const r of results.filter((x) => !x.pass)) {
    L.push(`### ❌ ${r.engine} · ${r.title}（第 ${r.rep} 次）`, '');
    L.push(`- 问题：${r.notes.join('；') || '（无）'}`);
    L.push(`- 耗时 ${sec(r.durationMs)}，工具调用 ${r.toolCalls} 次（${r.toolsUsed.join('、') || '无'}），输入 token ${r.inputTokens}（未命中缓存 ${r.uncachedTokens}），输出 ${r.outputTokens}`);
    if (r.approvals.length) L.push(`- 审批：${r.approvals.map((a) => `${a.toolName}→${a.decision}${a.reason ? `（${a.reason}）` : ''}`).join('；')}`);
    if (r.runErrors.length) L.push(`- 运行错误：${r.runErrors.join('；').slice(0, 400)}`);
    L.push(`- 工作目录：\`${r.dir}\``, `- 最后回复：${r.lastReply.replace(/\s+/g, ' ').slice(0, 300) || '（无）'}`, '');
  }
  L.push('## 审批统计', '');
  for (const e of engines) {
    const rs = results.filter((r) => r.engine === e);
    const n = rs.reduce((s, r) => s + r.approvals.length, 0);
    if (rs.length) L.push(`- ${e}：共请求确认 ${n} 次（${rs.flatMap((r) => r.approvals.map((a) => a.toolName)).join('、') || '无'}）`);
  }
  return L.join('\n') + '\n';
}

// ---------------- 主流程 ----------------
const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
Object.assign(process.env, { ...evalEnv(), ...process.env, DATABASE_URL: evalEnv().DATABASE_URL });

console.log(`▶ 引擎：${engines.join(', ')}；任务：${tasks.map((t) => t.id).join(', ')}；每个跑 ${repeat} 次`);
await startStack();
const db = new pg.Client({ connectionString: `postgres://openbot:openbot@localhost:5433/${E.db}` });
await db.connect();
const results: JobResult[] = [];
try {
  // 引擎之间并行，同一个引擎内按顺序（共用一台云电脑的浏览器）
  await Promise.all(
    engines.map(async (engine) => {
      const ctx = await setupEngine(engine);
      for (let rep = 1; rep <= repeat; rep++)
        for (const t of tasks) {
          if (t.cloudOnly && !CLOUD_ENGINES.includes(engine)) continue;
          if (t.engines && !t.engines.includes(engine)) continue;
          const r = await runJob(ctx, t, rep, db);
          results.push(r);
          console.log(`${r.pass ? '✅' : '❌'} ${engine.padEnd(11)} ${t.id.padEnd(20)} ${sec(r.durationMs).padStart(5)} 工具 ${String(r.toolCalls).padStart(2)} 未缓存 ${String(r.uncachedTokens).padStart(6)} ${r.pass ? '' : r.notes.join('；').slice(0, 160)}`);
        }
    }),
  );
} finally {
  await db.end();
  await stopStack(keep);
}

const outDir = path.join(here, 'results');
mkdirSync(outDir, { recursive: true });
const meta = { engines, tasks: tasks.map((t) => t.id), repeat, model: process.env.EVAL_MODEL ?? null, timeoutMin: timeoutMs / 60000 };
writeFileSync(path.join(outDir, `${stamp}.json`), JSON.stringify({ meta, results }, null, 2));
writeFileSync(path.join(outDir, `${stamp}.md`), report(results, meta));
console.log(`\n报告：${path.join(outDir, `${stamp}.md`)}`);
process.exit(0);
