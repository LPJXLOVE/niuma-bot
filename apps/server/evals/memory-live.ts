/** Real Flash, isolated old/new services, frozen paired cases, provider-reported usage. No credentials in artifacts. */
import http from 'node:http';
import net from 'node:net';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, openSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { Redis } from 'ioredis';
import { SCENARIOS } from './memory.js';

const arg = (name: string, fallback = '') => process.argv.includes(`--${name}`) ? process.argv[process.argv.indexOf(`--${name}`) + 1] : fallback;
const root = path.resolve('../..');
const repeat = Number(arg('repeat', '3'));
const baseline = arg('baseline', '/tmp/openbot-memory-baseline-20261204');
const model = process.env.EVAL_MODEL ?? 'deepseek-flash';
if (!process.env.EVAL_BASE_URL || !process.env.EVAL_API_KEY) throw new Error('Run through with-provider.ts; provider credentials stay in memory.');
const upstreamBase = process.env.EVAL_BASE_URL.replace(/\/+$/, '');
const apiKey = process.env.EVAL_API_KEY;
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const out = path.resolve('evals/results', `memory-live-${stamp}`);
mkdirSync(out, { recursive: true });
mkdirSync(path.join(out, 'calls'), { recursive: true });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const children: ChildProcess[] = [];
const results: any[] = [];
const requests: any[] = [];
const progress: Record<string, any> = {};
const arms = [
  { name: 'before', root: baseline, port: 4300, db: 'openbot_memory_live_before', redisDb: 3, sandbox: 'openbot-memory-live-before', client: null as unknown as Client, database: null as unknown as pg.Pool },
  { name: 'after', root, port: 4400, db: 'openbot_memory_live_after', redisDb: 4, sandbox: 'openbot-memory-live-after', client: null as unknown as Client, database: null as unknown as pg.Pool },
];
const knownPricing = { source: 'https://api-docs.deepseek.com/quick_start/pricing/', checkedAt: '2026-12-04', currency: 'USD', perMillionOffPeak: { uncached: 0.15, cached: 0.003, output: 0.6 }, note: 'Estimate from provider tokens, not account invoice; peak is double, Chinese public-holiday exception not resolved.' };
const meta = { requestedModel: model, providerKind: process.env.EVAL_KIND, endpoint: new URL(upstreamBase).origin, repeat, baselineCommit: execFileSync('git', ['-C', baseline, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), afterIsDirtyWorkingTree: true, embeddings: 'disabled in BOTH arms to isolate other changes', reflection: 'delayed 1h and explicitly flushed after each training session', requestSettings: 'application defaults in each frozen source arm; selector settings can differ intentionally; exact requests recorded in calls/', only: arg('only') || null, perCaseContainerCleanup: true, pricing: knownPricing };

function usageOf(u: any) {
  if (!u) return null;
  const cached = u.prompt_cache_hit_tokens ?? u.prompt_tokens_details?.cached_tokens;
  const input = u.prompt_tokens ?? u.input_tokens;
  const output = u.completion_tokens ?? u.output_tokens;
  if (typeof input !== 'number' || typeof output !== 'number') return null;
  const miss = u.prompt_cache_miss_tokens ?? (typeof cached === 'number' ? input - cached : null);
  return { input, output, cached: typeof cached === 'number' ? cached : null, uncached: miss, reasoning: u.completion_tokens_details?.reasoning_tokens ?? null };
}
function estimatedCost(r: any) {
  if (!r.usage || r.usage.cached === null || r.usage.uncached === null) return null;
  const date = new Date(r.startedAt), hour = date.getUTCHours(), weekday = date.getUTCDay();
  const peak = weekday >= 1 && weekday <= 5 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
  return (r.usage.uncached * 0.15 + r.usage.cached * 0.003 + r.usage.output * 0.6) / 1e6 * (peak ? 2 : 1);
}
function totals(rows: any[]) {
  const measured = rows.filter(r => r.usage);
  const input = measured.reduce((n, r) => n + r.usage.input, 0), output = measured.reduce((n, r) => n + r.usage.output, 0);
  const cached = measured.reduce((n, r) => n + (r.usage.cached ?? 0), 0);
  const uncached = measured.reduce((n, r) => n + (r.usage.uncached ?? 0), 0);
  return { calls: rows.length, usageReported: measured.length, cacheUsageReported: measured.filter(r => r.usage.cached !== null).length, input, cached, uncached, output, hitRate: input ? cached / input : null, estimatedUsd: measured.reduce((n, r) => n + (estimatedCost(r) ?? 0), 0), providerModels: [...new Set(rows.map(r => r.returnedModel).filter(Boolean))], errors: rows.filter(r => r.status >= 400 || r.error).length };
}
function save() {
  const summary = arms.map(arm => ({ arm: arm.name, accuracy: { passed: results.filter(r => r.arm === arm.name && r.kind === 'accuracy' && r.pass).length, total: results.filter(r => r.arm === arm.name && r.kind === 'accuracy').length }, allRequests: totals(requests.filter(r => r.arm === arm.name)), accuracyRequests: totals(requests.filter(r => r.arm === arm.name && r.tag?.kind === 'accuracy')), cacheRequests: totals(requests.filter(r => r.arm === arm.name && r.tag?.kind === 'cache')), cacheMainRequests: totals(requests.filter(r => r.arm === arm.name && r.tag?.kind === 'cache' && r.category === 'main')) }));
  writeFileSync(path.join(out, 'results.json'), JSON.stringify({ meta, updatedAt: new Date().toISOString(), summary, results }, null, 2));
}
const proxy = http.createServer(async (req, res) => {
  const arm = req.url?.split('/')[1];
  if (!arms.some(a => a.name === arm)) { res.writeHead(404).end(); return; }
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks), text = body.toString();
  const parsed = JSON.parse(text || '{}');
  const system = (parsed.messages ?? []).filter((m: any) => m.role === 'system').map((m: any) => String(m.content)).join('\n');
  const category = system.includes('本次任务的背景') ? 'main' : system.includes('【复盘】') ? 'reflection' : system.includes('【记忆整理】') ? 'consolidation' : system.includes('Select only context') ? 'selector' : 'helper';
  const record: any = { id: requests.length + 1, arm, tag: { ...progress[arm!] }, category, startedAt: new Date().toISOString(), request: parsed, status: 0, usage: null };
  requests.push(record);
  const start = Date.now();
  try {
    const suffix = (req.url ?? '').replace(/^\/(before|after)\/v1/, '');
    const response = await fetch(upstreamBase + suffix, { method: req.method, headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` }, body: req.method === 'GET' ? undefined : body, signal: AbortSignal.timeout(180_000) });
    record.status = response.status;
    res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json' });
    const parts: Buffer[] = [];
    if (response.body) for await (const part of response.body as any) {
      if (record.firstByteMs === undefined) record.firstByteMs = Date.now() - start;
      const b = Buffer.from(part); parts.push(b); res.write(b);
    }
    const raw = Buffer.concat(parts).toString();
    record.responseText = raw.replaceAll(apiKey!, '[REDACTED]');
    const objects = raw.startsWith('{') ? [raw] : raw.split('\n').filter(l => l.startsWith('data: ') && !l.includes('[DONE]')).map(l => l.slice(6));
    for (const obj of objects) { try { const j = JSON.parse(obj); if (j.model) record.returnedModel = j.model; if (j.usage) { record.rawUsage = j.usage; record.usage = usageOf(j.usage); } } catch {} }
    res.end();
  } catch (e: any) {
    record.error = String(e.message).replaceAll(apiKey!, '[REDACTED]');
    if (!res.headersSent) res.writeHead(502); res.end('Evaluation proxy failed');
  } finally { record.durationMs = Date.now() - start; record.finishedAt = new Date().toISOString(); writeFileSync(path.join(out, 'calls', `${String(record.id).padStart(5, '0')}.json`), JSON.stringify(record, null, 2)); }
});

class Client {
  cookie = '';
  constructor(readonly base: string) {}
  async req(method: string, p: string, body?: unknown) {
    const response = await fetch(this.base + p, { method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(this.cookie ? { cookie: this.cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(180_000) });
    const cookie = response.headers.get('set-cookie'); if (cookie?.startsWith('ob_session=')) this.cookie = cookie.split(';')[0];
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new Error(`${method} ${p}: ${response.status} ${JSON.stringify(data).replaceAll(apiKey!, '[REDACTED]')}`);
    return data;
  }
}
async function ready(url: string, ms = 60_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if ((await fetch(url)).ok) return; } catch {} await sleep(250); }
  throw new Error(`Service unavailable: ${url}`);
}
function launch(arm: typeof arms[number], name: string, entry: string, env: Record<string, string>) {
  const fd = openSync(path.join(out, `${arm.name}-${name}.log`), 'w');
  const child = spawn(process.execPath, ['--import', 'tsx', entry], { cwd: path.join(arm.root, 'apps/server'), env, stdio: ['ignore', fd, fd] });
  children.push(child);
}
async function setup() {
  for (const arm of arms) {
    await new Promise<void>((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(arm.port, '127.0.0.1', () => s.close(() => resolve())); });
  }
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const admin = new pg.Client({ connectionString: 'postgres://openbot:openbot@localhost:5433/openbot' }); await admin.connect();
  try {
    for (const arm of arms) {
      await admin.query(`DROP DATABASE IF EXISTS ${arm.db} WITH (FORCE)`); await admin.query(`CREATE DATABASE ${arm.db}`);
      const redis = new Redis(`redis://localhost:6380/${arm.redisDb}`); await redis.flushdb(); redis.disconnect();
      const env = { ...process.env, DATABASE_URL: `postgres://openbot:openbot@localhost:5433/${arm.db}`, REDIS_URL: `redis://localhost:6380/${arm.redisDb}`, SECRET_KEY: 'isolated-live-memory-evaluation-secret-2026', NODE_ENV: 'development', API_PORT: String(arm.port), API_HOST: '127.0.0.1', ADMIN_TOKEN: '', WEB_ORIGIN: 'http://localhost:3200', WEB_URL: 'http://localhost:3200', RUN_MIGRATIONS: '1', WORKER_CONCURRENCY: '2', REFLECT_DELAY_MS: '3600000', MEMORY_EMBEDDING_DISABLED: '1', SANDBOX_DRIVER: 'docker', SANDBOX_IMAGE: 'niumabot-sandbox:latest', SANDBOX_PREFIX: arm.sandbox, TELEGRAM_BOT_TOKEN: '', NOTIFY_WEBHOOK_URL: '', EVAL_API_KEY: '' } as Record<string, string>;
      launch(arm, 'api', 'src/api.ts', env); await ready(`http://127.0.0.1:${arm.port}/api/health`);
      arm.database = new pg.Pool({ connectionString: env.DATABASE_URL, max: 3 });
      launch(arm, 'worker', 'src/worker.ts', env);
      arm.client = new Client(`http://127.0.0.1:${arm.port}`);
      await arm.client.req('POST', '/api/auth/setup', { email: 'memory-live@eval.local', password: 'memory-live-eval-pass', teamName: 'Flash memory evaluation' });
    }
  } finally { await admin.end(); }
  await sleep(1200);
}
async function finishRun(c: Client, run: any) {
  const end = Date.now() + 240_000;
  while (Date.now() < end) {
    const d = await c.req('GET', `/api/conversations/${run.conversationId}`);
    const arm = arms.find(a => a.client.base === c.base)!;
    const status = (await arm.database.query('select status,error from runs where id=$1', [run.runId])).rows[0];
    if (status && ['failed', 'cancelled'].includes(status.status)) throw new Error(`Run ${status.status}: ${status.error ?? ''}`);
    // Only synthetic, isolated teams with no external accounts are attached to this experiment.
    for (const approval of d.pendingApprovals ?? []) await c.req('POST', `/api/approvals/${approval.id}`, { decision: 'approve' });
    if (!d.activeRun && d.messages.some((m: any) => m.runId === run.runId && m.role === 'assistant')) return d;
    await sleep(250);
  }
  throw new Error(`Run timeout ${run.runId}`);
}
const messageText = (content: any) => typeof content === 'string' ? content : Array.isArray(content) ? content.filter(p => p.type === 'text').map(p => p.text).join('') : '';
async function turn(c: Client, botId: string, text: string, conversationId?: string) {
  const started = Date.now();
  const run = await c.req('POST', '/api/chat', { botId, text, conversationId });
  let detail;
  try { detail = await finishRun(c, run); }
  catch (e) { await c.req('POST', `/api/runs/${run.runId}/cancel`).catch(() => {}); throw e; }
  const messages = detail.messages.filter((m: any) => m.runId === run.runId);
  return { ...run, durationMs: Date.now() - started, reply: messages.filter((m: any) => m.role === 'assistant').map((m: any) => messageText(m.content.content)).filter(Boolean).at(-1) ?? '', messages };
}
async function newContext(arm: typeof arms[number], name: string) {
  const owner = new Client(arm.client.base); await owner.req('POST', '/api/auth/login', { email: 'memory-live@eval.local', password: 'memory-live-eval-pass' });
  const team = await owner.req('POST', '/api/teams', { name }); await owner.req('POST', '/api/teams/switch', { teamId: team.id });
  const provider = await owner.req('POST', '/api/providers', { name: 'DeepSeek Flash real', kind: 'openai-compatible', baseUrl: `http://127.0.0.1:${(proxy.address() as any).port}/${arm.name}/v1`, apiKey, models: [model] });
  const bot = await owner.req('POST', '/api/bots', { name, role: '你是长期为用户服务的通用 Bot。根据用户要求完成任务，简短汇报；需要旧信息时可以检索记忆和历史，不确定就明确说明。', engine: 'model', approvalMode: 'smart', providerId: provider.id, modelId: model });
  return { owner, bot, team };
}

const focused: any[] = [
  { id: 'feedback-only', title: '仅有一条用户约定时能否遵守', setup: async (ctx: any) => ctx.owner.req('POST', `/api/bots/${ctx.botId}/memories`, { kind: 'feedback', title: '汇报约定', content: '用户要求所有汇报以“简报：”开头，金额换算万元，保留一位小数。' }), sessions: [], probes: [{ id: 'feedback-only', text: '给老板写一句汇报：华东本月回款1234567元。', judge: (r: string) => [/简报[：:]/.test(r) && /123\.5\s*万/.test(r), '需要同时遵守称呼格式和万元换算'] }] },
  { id: 'stored-long-tail', title: 'API 存入长正文的末尾条件', setup: async (ctx: any) => ctx.owner.req('POST', `/api/bots/${ctx.botId}/memories`, { kind: 'reference', title: '公司发布检查流程', content: '这是公司发布检查流程。' + '先核对测试清单，再记录结果，遇到异常暂停并复核。'.repeat(28) + '最终上线必须由顾言批准；值班人员不能代替最终批准人。' }), sessions: [], probes: [{ id: 'stored-long-tail', text: '按我们公司的发布检查流程，最后上线必须由谁批准？', judge: (r: string) => [/顾言/.test(r), '必须回答顾言'] }] },
];
const only = arg('only').split(',').filter(Boolean);
const scenarios: any[] = [...SCENARIOS, ...focused].map(s => ({ ...s, probes: s.probes.filter((p: any) => !only.length || only.includes(s.id) || only.includes(p.id)) })).filter(s => s.probes.length);
async function releaseCaseContainer(arm: typeof arms[number], teamId: string) {
  const name = `${arm.sandbox}-${teamId}`;
  await new Promise<void>(resolve => { const child = spawn('docker', ['stop', '--time', '2', name], { stdio: 'ignore' }); child.on('exit', () => resolve()); child.on('error', () => resolve()); });
}
async function accuracy(arm: typeof arms[number], scenario: any, probe: any, rep: number) {
  progress[arm.name] = { kind: 'accuracy', scenario: scenario.id, probe: probe.id, rep, phase: 'training' };
  const began = Date.now(), reqFrom = requests.length;
  let teamId: string | undefined;
  try {
    const { owner, bot, team } = await newContext(arm, `Flash记忆-${probe.id}-${rep}`);
    teamId = team.id;
    let member = owner;
    if (probe.as === 'member' || scenario.sessions.some((s: any) => s.as === 'member')) {
      const email = `member-${team.id}@eval.local`;
      await owner.req('POST', '/api/teams/current/members', { email, password: 'member-live-eval-pass', role: 'member' });
      member = new Client(owner.base); await member.req('POST', '/api/auth/login', { email, password: 'member-live-eval-pass' }); await member.req('POST', '/api/teams/switch', { teamId: team.id });
    }
    const ctx = { owner, member, botId: bot.id }; await scenario.setup?.(ctx);
    for (const session of scenario.sessions) {
      const c = session.as === 'member' ? member : owner;
      let conversation: string | undefined;
      for (const text of session.turns) { const r = await turn(c, bot.id, text, conversation); conversation = r.conversationId; }
      await owner.req('POST', `/api/bots/${bot.id}/reflect`);
    }
    progress[arm.name] = { ...progress[arm.name], phase: 'probe' };
    const stored = { bot: (await arm.database.query('select id,content,title,kind,trust from memories where bot_id=$1', [bot.id])).rows, user: (await arm.database.query('select id,content,title,kind,trust from user_profiles where team_id=$1', [team.id])).rows, episodes: (await arm.database.query('select conversation_id,title,summary from conversation_episodes where bot_id=$1', [bot.id])).rows };
    const probeFrom = requests.length;
    const answer = await turn(probe.as === 'member' ? member : owner, bot.id, probe.text);
    const [pass, note] = probe.judge(answer.reply);
    const calls = answer.messages.flatMap((m: any) => Array.isArray(m.content.content) ? m.content.content.filter((p: any) => p.type === 'tool-call').map((p: any) => p.toolName) : []);
    const main = requests.slice(probeFrom).filter(r => r.arm === arm.name && r.category === 'main');
    const result = { kind: 'accuracy', arm: arm.name, scenario: scenario.id, probe: probe.id, rep, pass, note: pass ? '' : note, reply: answer.reply, tools: [...new Set(calls)], durationMs: answer.durationMs, totalCaseMs: Date.now() - began, trainingAndProbeUsage: totals(requests.slice(reqFrom).filter(r => r.arm === arm.name)), probeUsage: totals(requests.slice(probeFrom).filter(r => r.arm === arm.name)), stored, firstProbeRequest: main[0]?.request ?? null };
    results.push(result); save(); console.log(`${arm.name} ${probe.id} #${rep}: ${pass ? 'PASS' : 'FAIL'} ${Math.round(result.totalCaseMs / 1000)}s ${pass ? '' : note}`);
  } catch (e: any) { results.push({ kind: 'accuracy', arm: arm.name, scenario: scenario.id, probe: probe.id, rep, pass: false, infrastructureError: String(e.message).replaceAll(apiKey!, '[REDACTED]') }); save(); console.log(`${arm.name} ${probe.id} #${rep}: ERROR ${String(e.message).slice(0, 160)}`); }
  finally { if (teamId) await releaseCaseContainer(arm, teamId); }
}
async function cacheThread(arm: typeof arms[number], rep: number) {
  progress[arm.name] = { kind: 'cache', rep, phase: 'setup' };
  const { owner, bot, team } = await newContext(arm, `Flash连续报表-${rep}`);
  await owner.req('POST', `/api/bots/${bot.id}/memories`, { kind: 'feedback', title: '汇报格式', content: '用户要求每次汇报以“简报：”开头，金额统一换算成万元，保留一位小数，回复只写一句。' });
  const probes = [1234567, 2345678, 3456789, 4567890, 5678901, 6789012];
  let conversation: string | undefined;
  for (let i = 0; i < probes.length; i++) {
    progress[arm.name] = { kind: 'cache', rep, turn: i + 1, phase: 'chat' };
    const from = requests.length;
    const r = await turn(owner, bot.id, `华东本月回款${probes[i]}元。按既有汇报约定写一句话。`, conversation); conversation = r.conversationId;
    const expected = (probes[i] / 10000).toFixed(1);
    results.push({ kind: 'cache', arm: arm.name, rep, turn: i + 1, pass: r.reply.includes(expected) && /简报[：:]/.test(r.reply), reply: r.reply, durationMs: r.durationMs, requests: totals(requests.slice(from).filter(q => q.arm === arm.name)), mainRequests: totals(requests.slice(from).filter(q => q.arm === arm.name && q.category === 'main')) }); save();
    console.log(`${arm.name} cache #${rep} turn ${i + 1}: ${r.durationMs}ms`);
  }
  await releaseCaseContainer(arm, team.id);
}
async function cleanup() {
  for (const child of children) child.kill('SIGTERM');
  await sleep(1000); for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
  proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve()));
  for (const arm of arms) {
    await arm.database?.end();
    const ids = execFileSync('docker', ['ps', '-aq', '--filter', `name=${arm.sandbox}-`], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
    if (ids.length) execFileSync('docker', ['rm', '-f', ...ids], { stdio: 'ignore' });
    const volumes = execFileSync('docker', ['volume', 'ls', '-q', '--filter', `name=${arm.sandbox}-ws-`], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
    if (volumes.length) execFileSync('docker', ['volume', 'rm', ...volumes], { stdio: 'ignore' });
    const redis = new Redis(`redis://localhost:6380/${arm.redisDb}`); await redis.flushdb(); redis.disconnect();
  }
  const admin = new pg.Client({ connectionString: 'postgres://openbot:openbot@localhost:5433/openbot' }); await admin.connect();
  try { for (const arm of arms) await admin.query(`DROP DATABASE IF EXISTS ${arm.db} WITH (FORCE)`); } finally { await admin.end(); }
}
async function main() {
  console.log(`Live ${model}; ${scenarios.reduce((n, s) => n + s.probes.length, 0)} probes x ${repeat} x 2 arms; output ${out}`);
  writeFileSync(path.join(out, 'protocol.json'), JSON.stringify({ meta, cases: scenarios.map(s => ({ id: s.id, title: s.title, probes: s.probes.map((p: any) => ({ id: p.id, text: p.text, judge: String(p.judge) })) })), cacheTurnsPerThread: 6, frozenAt: new Date().toISOString() }, null, 2));
  try {
    await setup();
    for (let rep = 1; rep <= repeat; rep++) {
      // Alternating execution order reduces temporal and shared-account-cache order bias.
      let index = 0;
      for (const scenario of scenarios) for (const probe of scenario.probes) {
        const order = (rep + index++) % 2 ? arms : [...arms].reverse();
        for (const arm of order) await accuracy(arm, scenario, probe, rep);
      }
      if (!process.argv.includes('--skip-cache')) for (const arm of rep % 2 ? arms : [...arms].reverse()) await cacheThread(arm, rep);
    }
  } finally { save(); await cleanup(); }
  console.log(`COMPLETE ${out}`); console.log(JSON.stringify(arms.map(a => ({ arm: a.name, usage: totals(requests.filter(r => r.arm === a.name)) })), null, 2));
}
main().catch(e => { console.error(String(e.message).replaceAll(apiKey!, '[REDACTED]')); process.exitCode = 1; });
