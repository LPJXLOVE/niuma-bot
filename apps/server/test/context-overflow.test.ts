/**
 * 撑爆后自动修复：认出超窗报错、读出窗口、不重试不切换（src/models/resilient-fetch.ts、src/agent/context-window.ts）。
 * 素材是 2026-12-05 实测的三家真实报错（超窗 15%，填充 120 万 token）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { APICallError, RetryError } from 'ai';
import { createResilientFetch, isContextOverflowError, isFallbackWorthyError, windowFromOverflowError } from '../src/models/resilient-fetch.ts';
import { windowAfterOverflow } from '../src/agent/context-window.ts';

const DEEPSEEK = '{"error":{"message":"This model\'s maximum context length is 1048576 tokens. However, you requested 1200035 tokens (1200034 in the messages, 1 in the completion). Please reduce the length of the messages or completion. (request_id: 85727bd7)","type":"invalid_request_error","param":null,"code":"invalid_request_error"}}';
const RELAY_GPT = '{"error":{"message":"Your input exceeds the context window of this model. Please adjust your input and try again.","type":"upstream_error"}}';
const RELAY_CLAUDE = '{"error":{"type":"<nil>","message":"Input exceeds the model\'s context window. Please shorten your input and try again. (request id: 2026120519)"},"type":"error"}';
const ANTHROPIC_OFFICIAL = '{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 1200035 tokens > 1000000 maximum"}}';

const apiErr = (statusCode: number, body: string) => new APICallError({ message: JSON.parse(body).error?.message ?? body, url: 'x', requestBodyValues: {}, statusCode, responseBody: body, isRetryable: statusCode >= 500 });

test('认出三家实测的超窗报错，不管状态码是 400 还是 502', () => {
  assert.equal(isContextOverflowError(apiErr(400, DEEPSEEK)), true);
  assert.equal(isContextOverflowError(apiErr(502, RELAY_GPT)), true);
  assert.equal(isContextOverflowError(apiErr(400, RELAY_CLAUDE)), true);
  assert.equal(isContextOverflowError(apiErr(400, ANTHROPIC_OFFICIAL)), true);
  // AI SDK 重试用完后包成 RetryError，原始报错在 lastError / errors 里
  const retry = new RetryError({ message: 'Failed after 4 attempts', reason: 'maxRetriesExceeded', errors: [apiErr(502, RELAY_GPT)] });
  assert.equal(isContextOverflowError(retry), true);
});

test('不把普通故障和限流当成超窗', () => {
  assert.equal(isContextOverflowError(apiErr(502, '{"error":{"message":"Bad gateway"}}')), false);
  assert.equal(isContextOverflowError(apiErr(429, '{"error":{"message":"Rate limit reached: too many tokens per minute"}}')), false);
  assert.equal(isContextOverflowError(new Error('fetch failed')), false);
});

test('套餐限额（5 小时、每周、余额、配额）不当成超窗，按原来的方式处理', () => {
  const quota: [number, string][] = [
    [429, '{"error":{"type":"usage_limit_reached","message":"The usage limit has been reached","resets_in_seconds":15000}}'],
    [429, '{"error":{"message":"You have hit your weekly usage limit. Your limit resets on Monday."}}'],
    [429, '{"error":{"message":"5-hour usage limit reached, try again at 16:00"}}'],
    [500, '{"error":{"message":"You have exceeded the 5-hour usage window for your plan"}}'],
    [400, '{"error":{"message":"Claude Max weekly limit exceeded for this account"}}'],
    [429, '{"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your organization\'s rate limit of 400,000 input tokens per minute."}}'],
    [429, '{"error":{"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota"}}'],
    [402, '{"error":{"message":"Insufficient Balance"}}'],
    [403, '{"error":{"message":"该令牌额度已用尽 (request id: x)","type":"new_api_error"}}'],
    [429, '{"error":{"message":"您已达到 5 小时限额"}}'],
  ];
  for (const [code, body] of quota) assert.equal(isContextOverflowError(apiErr(code, body)), false, body);
});

test('超窗不切换备用模型；普通 502 照旧切换', () => {
  assert.equal(isFallbackWorthyError(apiErr(502, RELAY_GPT)), false);
  assert.equal(isFallbackWorthyError(new RetryError({ message: 'x', reason: 'maxRetriesExceeded', errors: [apiErr(502, RELAY_GPT)] })), false);
  assert.equal(isFallbackWorthyError(apiErr(502, '{"error":{"message":"Bad gateway"}}')), true);
});

test('从报错里读出窗口：DeepSeek 减去输出预留；Anthropic 官方格式；中转站读不出', () => {
  assert.equal(windowFromOverflowError(apiErr(400, DEEPSEEK)), 1048575);
  assert.equal(windowFromOverflowError(apiErr(400, DEEPSEEK.replace('1 in the completion', '8192 in the completion'))), 1048576 - 8192);
  assert.equal(windowFromOverflowError(apiErr(400, ANTHROPIC_OFFICIAL)), 1000000);
  assert.equal(windowFromOverflowError(apiErr(502, RELAY_GPT)), null);
  assert.equal(windowFromOverflowError(apiErr(400, RELAY_CLAUDE)), null);
});

test('中转站把超窗报成 502：改成 400 交出去，不发「上游波动」提示；普通 502 照旧', async () => {
  const orig = globalThis.fetch;
  const notices: unknown[] = [];
  try {
    globalThis.fetch = (async () => new Response(RELAY_GPT, { status: 502, headers: { 'content-type': 'application/json' } })) as typeof fetch;
    const f = createResilientFetch({ onRetry: (n) => notices.push(n) });
    const r = await f('http://x/v1/responses', { method: 'POST' });
    assert.equal(r.status, 400);
    assert.equal(await r.text(), RELAY_GPT, '报错原文保留');
    assert.equal(notices.length, 0);
    globalThis.fetch = (async () => new Response('{"error":{"message":"Bad gateway"}}', { status: 502 })) as typeof fetch;
    const r2 = await f('http://x/v1/responses', { method: 'POST' });
    assert.equal(r2.status, 502);
    assert.equal(notices.length, 1);
  } finally {
    globalThis.fetch = orig;
  }
});

test('撑爆后学到的窗口', () => {
  // 报错里有数字：直接用
  assert.deepEqual(windowAfterOverflow({ parsed: 1048575, lastOkInput: 900000, failedPredicted: 1100000, current: null }), { window: 1048575, source: 'error' });
  // 中转站读不出：用上一步成功的输入（真实窗口一定比它大）
  assert.deepEqual(windowAfterOverflow({ parsed: null, lastOkInput: 131000, failedPredicted: 140000, current: null }), { window: 131000, source: 'last-ok' });
  // 第一步就撑爆
  assert.deepEqual(windowAfterOverflow({ parsed: null, lastOkInput: null, failedPredicted: 200000, current: null }), { window: 150000, source: 'predicted' });
  // 已知窗口还撑爆：缩小 10%，但不低于上一步成功的输入（压缩后那步可能只有窗口的 60%，不能把窗口记成那么小）
  assert.deepEqual(windowAfterOverflow({ parsed: null, lastOkInput: 78000, failedPredicted: 140000, current: 131000 }), { window: 117900, source: 'shrink' });
  assert.deepEqual(windowAfterOverflow({ parsed: null, lastOkInput: 125000, failedPredicted: 140000, current: 131000 }), { window: 125000, source: 'shrink' });
  assert.equal(windowAfterOverflow({ parsed: null, lastOkInput: null, failedPredicted: null, current: null }), null);
});

test('猜出来的窗口 24 小时后过期，报错里写明的不过期；旧格式（数字）照常读', async () => {
  const { readStoredWindow, GUESSED_WINDOW_TTL_MS } = await import('../src/agent/context-window-store.ts');
  const now = 1_800_000_000_000;
  assert.equal(readStoredWindow(32768, now), 32768);
  assert.equal(readStoredWindow({ window: 29792, guess: true, at: now - 1000 }, now), 29792);
  assert.equal(readStoredWindow({ window: 29792, guess: true, at: now - GUESSED_WINDOW_TTL_MS - 1 }, now), null);
  assert.equal(readStoredWindow({ window: 29792, guess: true }, now), null, '没有时间的猜测值不用');
  assert.equal(readStoredWindow({ window: 1048575 }, now), 1048575);
  for (const bad of [null, 0, -5, 'x', {}, { window: 0 }]) assert.equal(readStoredWindow(bad, now), null);
});

test('存下再读回：猜测值带标记和时间，准确值存成数字', async () => {
  const { rememberWindow, contextWindowOf } = await import('../src/agent/context-window-store.ts');
  const { getSetting } = await import('../src/lib/settings.ts');
  const { db, schema } = await import('../src/db/index.ts');
  const { like } = await import('drizzle-orm');
  const bot = { providerId: 'prov_test_window_roundtrip', modelId: 'm' };
  try {
    await rememberWindow(bot, 29792, { guess: true });
    const v = await getSetting<any>('ctxwin:prov_test_window_roundtrip:m');
    assert.equal(v.window, 29792);
    assert.equal(v.guess, true);
    assert.ok(Math.abs(v.at - Date.now()) < 60_000);
    assert.equal(await contextWindowOf(bot), 29792);
    await rememberWindow(bot, 1048575);
    assert.equal(await getSetting('ctxwin:prov_test_window_roundtrip:m'), 1048575);
    assert.equal(await contextWindowOf(bot), 1048575);
  } finally {
    await db.delete(schema.settings).where(like(schema.settings.key, 'ctxwin:prov_test_window_roundtrip:%'));
  }
});
