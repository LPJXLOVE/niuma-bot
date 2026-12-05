/** Real API/worker/Postgres/Redis and captured provider requests; model is LOCAL MOCK, not an accuracy benchmark. */
import './unit-env.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { db, pool, schema } from '../src/db/index.js';
import { redis } from '../src/lib/redis.js';
import { chat, Client, newTeam, waitRun } from './helpers.js';
import { MOCK_LLM } from './env.js';

describe('稳定记忆上下文：真实服务与请求回放（本地假模型）', () => {
  const requests: any[] = [];
  let c: Client, botId: string, server: http.Server;
  before(async () => {
    server = http.createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        requests.push(JSON.parse(body.toString()));
        const upstream = await fetch(`${MOCK_LLM.replace(/\/v1$/, '')}${req.url}`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body,
        });
        res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
        if (upstream.body) for await (const chunk of upstream.body as any) res.write(chunk);
        res.end();
      } catch (e) { res.writeHead(500).end(String(e)); }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as any).port;
    ({ c } = await newTeam('稳定记忆上下文'));
    const provider = await c.ok<any>('POST', '/api/providers', { name: 'Local request recorder', kind: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'local-mock-only', models: ['mock-1'] });
    const bot = await c.ok<any>('POST', '/api/bots', { name: '记忆助理', providerId: provider.id, modelId: 'mock-1', approvalMode: 'auto' });
    botId = bot.id;
  });
  after(async () => {
    server?.closeAllConnections();
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    redis.disconnect();
    await pool.end();
  });
  const mainRequests = () => requests.filter(r => r.messages?.some((m: any) => m.role === 'system' && String(m.content).includes('# 本次任务的背景')));
  const taskContext = (request: any) => request.messages.find((m: any) => m.role === 'system' && String(m.content).includes('# 本次任务的背景')).content;

  it('长正文不截断；跨轮请求前缀不变；更新清除旧向量；删除清除内部副本', async () => {
    const content = `OLD_REF_MARKER 月报金额说明。${'请按批准后的流程进行核对。'.repeat(260)}最终审批人为王琳。`;
    const memory = await c.ok<any>('POST', `/api/bots/${botId}/memories`, { title: '月报金额说明', kind: 'reference', content });
    assert.equal(memory.content, content);
    const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, botId));
    const { recallMemories } = await import('../src/lib/memory-service.js');
    const full = await recallMemories(botId, bot.teamId, { ids: [memory.id] });
    assert.equal(full.memories[0]?.content, content, 'explicit recall must return the complete body, including its final condition');
    const first = await chat(c, botId, '月报金额说明是什么');
    const d1 = await waitRun(c, first.conversationId);
    const [firstRun] = await db.select().from(schema.runs).where(eq(schema.runs.id, first.runId));
    assert.equal(firstRun.status, 'succeeded');
    const r1 = mainRequests().at(-1);
    assert.ok(r1, 'must capture an actual worker request');
    assert.match(JSON.stringify(r1.messages), /OLD_REF_MARKER/);
    assert.doesNotMatch(taskContext(r1), /当前时间：\d/);
    const storedUser = d1.messages.find((m: any) => m.role === 'user');
    assert.equal(storedUser.content.content, '月报金额说明是什么');
    assert.ok(storedUser.content.memoryContexts?.[botId]?.snapshot);

    await db.update(schema.memories).set({ hitCount: 500, lastRecalledAt: new Date(), embedding: [1, 0, 0] }).where(eq(schema.memories.id, memory.id));
    const second = await chat(c, botId, '月报金额说明是什么', first.conversationId);
    await waitRun(c, second.conversationId);
    const r2 = mainRequests().at(-1);
    assert.equal(taskContext(r2), taskContext(r1), 'telemetry must not rewrite the memory snapshot');
    assert.deepEqual(r2.messages.slice(0, r1.messages.length), r1.messages, 'the previous request must remain an identical prefix');

    await c.ok('POST', `/api/memories/${memory.id}/approve`, { content: 'NEW_REF_MARKER 月报金额说明已更新，最终审批人为李梅。' });
    const [updated] = await db.select().from(schema.memories).where(eq(schema.memories.id, memory.id));
    assert.equal(updated.version, 2);
    assert.equal(updated.embedding, null);
    const third = await chat(c, botId, '月报金额说明是什么', first.conversationId);
    await waitRun(c, third.conversationId);
    const r3 = mainRequests().at(-1);
    assert.doesNotMatch(JSON.stringify(r3.messages), /OLD_REF_MARKER/);
    assert.match(JSON.stringify(r3.messages), /NEW_REF_MARKER/);

    await c.ok('DELETE', `/api/memories/${memory.id}`);
    const copies = await db.select().from(schema.messages).where(eq(schema.messages.conversationId, first.conversationId));
    assert.doesNotMatch(JSON.stringify(copies.map(m => (m.content as any).memoryContexts)), /OLD_REF_MARKER|NEW_REF_MARKER/);
    const fourth = await chat(c, botId, '月报金额说明是什么', first.conversationId);
    await waitRun(c, fourth.conversationId);
    assert.doesNotMatch(JSON.stringify(mainRequests().at(-1).messages), /OLD_REF_MARKER|NEW_REF_MARKER/);
    assert.equal(requests.some(r => String(r.model).includes('embedding')), false);
    mkdirSync('evals/results', { recursive: true });
    writeFileSync('evals/results/memory-context-e2e.json', JSON.stringify({
      at: new Date().toISOString(), model: 'local mock-1', realApiWorkerPostgresRedis: true,
      preservedStoredCharacters: content.length, fullPreviousMessagePrefixPreserved: true,
      snapshotStableAcrossHitCountChanges: true, updateClearedOldEmbedding: true,
      deletedDerivedContextCopies: true, subsequentRequestsExcludeDeletedMemory: true,
      mainRequestCount: mainRequests().length, actualProviderCacheHitRate: null, modelAccuracy: null, realModelSpendUsd: 0,
    }, null, 2) + '\n');
  });

  it('超限正文整条拒绝，敏感信息位于第 500 字之后也不能写入', async () => {
    const before = await c.ok<any[]>('GET', `/api/bots/${botId}/memories`);
    const tooLong = await c.post(`/api/bots/${botId}/memories`, { content: '长'.repeat(16_001) });
    assert.equal(tooLong.status, 400);
    const sensitive = await c.post(`/api/bots/${botId}/memories`, { content: `${'背景。'.repeat(200)}密码是 hunter2222` });
    assert.equal(sensitive.status, 400);
    assert.equal((await c.ok<any[]>('GET', `/api/bots/${botId}/memories`)).length, before.length);
  });
});
