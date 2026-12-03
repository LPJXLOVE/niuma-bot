import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createResilientFetch,
  isFallbackWorthyError,
  isTransientNetworkError,
  ModelStreamIdleTimeoutError,
} from '../src/models/resilient-fetch.js';

describe('resilient-fetch', () => {
  it('recognizes transient network errors and fallback-worthy errors', () => {
    assert.equal(isTransientNetworkError(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })), true);
    assert.equal(isTransientNetworkError(new ModelStreamIdleTimeoutError(120_000)), true);
    assert.equal(isTransientNetworkError(Object.assign(new Error('Aborted'), { name: 'AbortError' })), false);

    assert.equal(isFallbackWorthyError({ statusCode: 429, message: 'rate limit' }), true);
    assert.equal(isFallbackWorthyError({ statusCode: 503, message: 'service unavailable' }), true);
    assert.equal(isFallbackWorthyError({ statusCode: 400, message: 'invalid_request_error' }), false);
    assert.equal(isFallbackWorthyError({ statusCode: 400, message: 'model_not_found' }), true);
    assert.equal(isFallbackWorthyError(Object.assign(new Error('Aborted'), { name: 'AbortError' })), false);
  });

  it('retries transient network errors and fires onRetry notices', async () => {
    const origFetch = globalThis.fetch;
    let calls = 0;
    const notices: any[] = [];
    globalThis.fetch = (async () => {
      calls++;
      if (calls < 3) {
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
      }
      return new Response('ok', { status: 200 });
    }) as any;

    try {
      const f = createResilientFetch({
        maxNetworkRetries: 2,
        headersTimeoutMs: 5000,
        streamIdleTimeoutMs: 5000,
        onRetry: (info) => notices.push(info),
      });
      const res = await f('https://example.test/v1/chat');
      assert.equal(res.status, 200);
      assert.equal(await res.text(), 'ok');
      assert.equal(calls, 3);
      assert.equal(notices.length, 2);
      assert.equal(notices[0].attempt, 1);
      assert.equal(notices[1].attempt, 2);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('aborts stalled streaming responses with ModelStreamIdleTimeoutError', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      const stalled = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('first-chunk'));
          // never close or enqueue more chunks
        },
      });
      return new Response(stalled, { status: 200 });
    }) as any;

    try {
      const f = createResilientFetch({
        maxNetworkRetries: 0,
        headersTimeoutMs: 5000,
        streamIdleTimeoutMs: 80,
      });
      const res = await f('https://example.test/v1/stream');
      const reader = res.body!.getReader();
      const first = await reader.read();
      assert.equal(new TextDecoder().decode(first.value), 'first-chunk');
      await assert.rejects(() => reader.read(), (err: any) => err instanceof ModelStreamIdleTimeoutError);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
