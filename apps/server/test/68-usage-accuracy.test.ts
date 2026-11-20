import './unit-env.js';
import assert from 'node:assert/strict';
import { before, after, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { eq, sql } from 'drizzle-orm';
import { streamText, tool } from 'ai';
import { MockLanguageModelV4, convertArrayToReadableStream } from 'ai/test';
import { z } from 'zod';
import { db, pool, schema } from '../src/db/index.js';
import { insightRoutes } from '../src/routes/insights.js';
import { monthTokens, usageRecorder } from '../src/lib/usage.js';

describe('用量精度', () => {
  const suffix = randomUUID();
  const teamId = `usage-${suffix}`, botId = `bot-${suffix}`, conversationId = `conv-${suffix}`, runId = `run-${suffix}`;
  const app = Fastify();
  before(async () => {
    app.addHook('preHandler', async (req) => { (req as any).tenant = { teamId, teamRole: 'owner', userId: null }; });
    await app.register(insightRoutes);
    await db.insert(schema.teams).values({ id: teamId, name: 'Usage Accuracy' });
    await db.insert(schema.bots).values({ id: botId, teamId, name: 'Usage Bot' });
    await db.insert(schema.conversations).values({ id: conversationId, botId });
    await db.insert(schema.runs).values({ id: runId, botId, conversationId, trigger: 'user', status: 'running' });
  });
  after(async () => { await db.delete(schema.teams).where(eq(schema.teams.id, teamId)); await app.close(); await pool.end(); });

  it('逐次保存、并发写入有序、重放不重复，取消后保留已上报用量', async () => {
    const record = usageRecorder({ runId });
    await Promise.all([
      record({ callId: 'a', usage: { inputTokens: 100, outputTokens: 20, inputTokenDetails: { cacheReadTokens: 40 } } }),
      record({ callId: 'b', usage: { input_tokens: 5, cache_read_input_tokens: 10, cache_creation_input_tokens: 15, output_tokens: 3, costUsd: 1.5 } }),
      record({ callId: 'a', usage: { inputTokens: 90, outputTokens: 20, inputTokenDetails: { cacheReadTokens: 30 } } }),
    ]);
    await db.update(schema.runs).set({ status: 'cancelled' }).where(eq(schema.runs.id, runId));
    const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));
    assert.equal(run.inputTokens, 120);
    assert.equal(run.cachedInputTokens, 40);
    assert.equal(run.outputTokens, 23);
    assert.equal(run.costUsd, 1.5);
    assert.equal((run.usage as any).calls, 2);
  });

  it('真实 SDK 流式调用：等待工具期间取消，仍保存模型已上报的用量', async () => {
    const sdkRunId = `${runId}-sdk`;
    await db.insert(schema.runs).values({ id: sdkRunId, botId, conversationId, trigger: 'user', status: 'running' });
    let releaseTool!: (value: string) => void;
    const waitingTool = new Promise<string>((resolve) => { releaseTool = resolve; });
    let recorded!: () => void;
    const checkpoint = new Promise<void>((resolve) => { recorded = resolve; });
    const record = usageRecorder({ runId: sdkRunId });
    const abort = new AbortController();
    const result = streamText({
      model: new MockLanguageModelV4({ doStream: { stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'tool-call', toolCallId: 't', toolName: 'check', input: '{}' },
        { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage: {
          inputTokens: { total: 25, noCache: 15, cacheRead: 10, cacheWrite: 0 },
          outputTokens: { total: 4, text: 4, reasoning: 0 },
        } },
      ]) } }),
      prompt: 'Test',
      abortSignal: abort.signal,
      onLanguageModelCallEnd: async (event) => { await record(event); recorded(); },
      tools: { check: tool({ inputSchema: z.object({}), execute: () => waitingTool }) },
    });
    const drain = (async () => { for await (const _part of result.fullStream) { /* drain */ } })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([checkpoint, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('等待工具时未保存用量')), 3000); })]);
      const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, sdkRunId));
      assert.equal(run.inputTokens, 25);
      assert.equal(run.cachedInputTokens, 10);
      assert.equal(run.outputTokens, 4);
      abort.abort();
    } finally { clearTimeout(timer); releaseTool('ok'); await drain; }
    await db.update(schema.runs).set({ status: 'failed' }).where(eq(schema.runs.id, sdkRunId));
  });

  it('后台调用记账但不算任务，卡片/趋势/按 Bot 范围一致且费用覆盖率明确', async () => {
    const background = usageRecorder({ botId, conversationId, kind: 'auto-review', parentRunId: runId });
    await background({ callId: 'bg', usage: { inputTokens: 50, outputTokens: 5 } });
    await background({ callId: 'bg', usage: { inputTokens: 50, outputTokens: 5 } });
    const [{ start }] = (await db.execute(sql`select ((date_trunc('day',now() at time zone 'Asia/Shanghai') - interval '6 days') at time zone 'Asia/Shanghai') as start`)).rows as any[];
    await db.insert(schema.runs).values([
      { id: `${runId}-boundary`, botId, conversationId, trigger: 'user', status: 'failed', inputTokens: 60, outputTokens: 6, createdAt: new Date(start) },
      { id: `${runId}-old`, botId, conversationId, trigger: 'user', status: 'succeeded', inputTokens: 1000, createdAt: new Date(new Date(start).getTime() - 1) },
      { id: `${runId}-future`, botId, conversationId, trigger: 'user', status: 'succeeded', inputTokens: 1000, createdAt: new Date(Date.now() + 86400_000) },
      { id: `${runId}-cloud`, botId, conversationId, trigger: 'cloud', status: 'failed', inputTokens: 70, outputTokens: 7 },
    ]);
    const response = await app.inject({ method: 'GET', url: '/api/usage?days=7' });
    assert.equal(response.statusCode, 200, response.body);
    const usage = response.json();
    assert.equal(usage.totals.runs, 3);
    assert.equal(usage.totals.failed, 2);
    assert.equal(usage.totals.inputTokens, 325);
    assert.equal(usage.totals.outputTokens, 45);
    assert.equal(usage.totals.costUsd, 1.5);
    assert.equal(usage.totals.costUnreportedRuns, 4);
    assert.equal(usage.daily.length, 7);
    assert.equal(usage.daily.reduce((n: number, d: any) => n + d.inputTokens, 0), usage.totals.inputTokens);
    assert.equal(usage.daily.reduce((n: number, d: any) => n + d.runs, 0), usage.totals.runs);
    assert.equal(usage.byBot[0].inputTokens, usage.totals.inputTokens);
    assert.equal(usage.byBot[0].failed, usage.totals.failed);
  });

  it('月额度使用北京时间月初边界，并排除未来记录', async () => {
    const baseline = await monthTokens(teamId);
    const [{ start }] = (await db.execute(sql`select (date_trunc('month',now() at time zone 'Asia/Shanghai') at time zone 'Asia/Shanghai') as start`)).rows as any[];
    await db.insert(schema.runs).values([
      { id: `${runId}-month-start`, botId, conversationId, trigger: 'reflect', status: 'succeeded', inputTokens: 50, createdAt: new Date(start) },
      { id: `${runId}-before-month`, botId, conversationId, trigger: 'reflect', status: 'succeeded', inputTokens: 500, createdAt: new Date(new Date(start).getTime() - 1) },
    ]);
    assert.equal(await monthTokens(teamId), baseline + 50);
  });
});
