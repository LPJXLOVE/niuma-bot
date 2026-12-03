/**
 * 模型 API 的弹性 fetch 封装：
 * 1. 自动重试底层网络瞬断（ECONNRESET / ETIMEDOUT / UND_ERR_SOCKET / fetch failed 等），弥补 AI SDK 默认只重试 HTTP APICallError 的盲区；
 * 2. 增加首包超时（headersTimeoutMs）与流式输出空闲超时（streamIdleTimeoutMs），防止上游假死长期占用 Worker 并发槽位；
 * 3. 在发生重试时通过 onRetry 回调向调用方报告进度（可用于前端 SSE 状态提示）。
 */

export class ModelStreamIdleTimeoutError extends Error {
  readonly code = 'MODEL_STREAM_IDLE_TIMEOUT';
  readonly isRetryable = true;
  constructor(ms: number) {
    super(`模型流式响应超过 ${Math.round(ms / 1000)} 秒无新数据（上游可能已断开或假死）`);
    this.name = 'ModelStreamIdleTimeoutError';
  }
}

const TRANSIENT_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CLOSED',
  'UND_ERR_ABORTED',
  'MODEL_HEADERS_TIMEOUT',
]);

const RETRYABLE_HTTP_STATUS = new Set([408, 429, 500, 502, 503, 504, 520, 522, 524, 529]);
const FALLBACK_HTTP_STATUS = new Set([402, 408, 429, 500, 502, 503, 504, 520, 522, 524, 529]);

function errorCodeOf(err: any): string {
  return String(err?.code ?? err?.cause?.code ?? '').toUpperCase();
}

export function isTransientNetworkError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as any;
  if (e.name === 'AbortError' && !e._isInternalTimeout) return false;
  if (e instanceof ModelStreamIdleTimeoutError) return true;
  if (TRANSIENT_CODES.has(errorCodeOf(e))) return true;
  const msg = `${e.message ?? ''} ${e.cause?.message ?? ''}`;
  return /fetch failed|socket hang up|other side closed|terminated|econnreset|etimedout|connect timeout|headers timeout|network error/i.test(msg);
}

function statusCodeOf(err: any): number | null {
  const candidates = [
    err?.statusCode,
    err?.status,
    err?.lastError?.statusCode,
    err?.lastError?.status,
    err?.cause?.statusCode,
    err?.data?.status,
  ];
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c)) return c;
  }
  return null;
}

/**
 * 判断主模型失败后是否适合自动切换备用模型（Fallback）：
 * - 网络瞬断 / 超时 / 流假死
 * - 上游限流、欠费、5xx 不可用、或 AI SDK 重试耗尽的 RetryError
 * - 参数校验错（400）等通常不会因换模型而修复，但 model_not_found 例外
 */
export function isFallbackWorthyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as any;
  if (e.name === 'AbortError' && !e._isInternalTimeout) return false;
  if (isTransientNetworkError(e)) return true;
  if (e.name === 'AI_RetryError' || e.name === 'RetryError') return true;
  const status = statusCodeOf(e);
  if (status != null && FALLBACK_HTTP_STATUS.has(status)) return true;
  if (e.isRetryable === true || e.lastError?.isRetryable === true) return true;
  const msg = String(e.message ?? '');
  if (/model_not_found|overloaded|rate limit|too many requests|service unavailable|bad gateway|gateway timeout/i.test(msg)) return true;
  return false;
}

export interface RetryNotice {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  reason: string;
}

export interface ResilientFetchOptions {
  /** 底层网络瞬断/首包超时的最大重试次数（默认 2，总计 3 次尝试） */
  maxNetworkRetries?: number;
  /** 建连到收到响应头的超时毫秒数（默认 90s，支持环境变量 MODEL_HEADERS_TIMEOUT_MS） */
  headersTimeoutMs?: number;
  /** 流式读取期间连续无数据的空闲超时毫秒数（默认 120s，支持环境变量 MODEL_STREAM_IDLE_TIMEOUT_MS） */
  streamIdleTimeoutMs?: number;
  /** 无 API Key 的本地 OpenAI Responses 服务需要剥离 Authorization 头 */
  stripAuth?: boolean;
  /** 重试前通知（含网络重试和 HTTP 429/5xx 触发前的日志/状态提示） */
  onRetry?: (info: RetryNotice) => void;
}

const DEFAULT_HEADERS_TIMEOUT_MS = Number(process.env.MODEL_HEADERS_TIMEOUT_MS) || 90_000;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = Number(process.env.MODEL_STREAM_IDLE_TIMEOUT_MS) || 120_000;

function sleepWithSignal(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (!signal) return new Promise((r) => setTimeout(r, ms));
  if (signal.aborted) return Promise.reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function wrapBodyWithIdleTimeout(res: Response, idleTimeoutMs: number, externalSignal?: AbortSignal | null): Response {
  if (!res.body || idleTimeoutMs <= 0) return res;
  const reader = res.body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const clear = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (externalSignal?.aborted) {
        clear();
        await reader.cancel().catch(() => {});
        controller.error(externalSignal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        return;
      }
      clear();
      timer = setTimeout(() => {
        timedOut = true;
        const err = new ModelStreamIdleTimeoutError(idleTimeoutMs);
        void reader.cancel(err).catch(() => {});
        try {
          controller.error(err);
        } catch {
          // stream already closed/errored
        }
      }, idleTimeoutMs);

      try {
        const { done, value } = await reader.read();
        clear();
        if (timedOut) return;
        if (done) {
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (err) {
        clear();
        if (!timedOut) controller.error(err);
      }
    },
    async cancel(reason) {
      clear();
      await reader.cancel(reason).catch(() => {});
    },
  });

  return new Response(stream, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}

function summarizeReason(err: any): string {
  const code = errorCodeOf(err);
  if (code === 'MODEL_HEADERS_TIMEOUT') return '首包响应超时';
  if (code) return `网络波动 (${code})`;
  return '网络连接波动';
}

export function createResilientFetch(opts: ResilientFetchOptions = {}): typeof fetch {
  const maxNetworkRetries = opts.maxNetworkRetries ?? 2;
  const headersTimeoutMs = opts.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS;
  const streamIdleTimeoutMs = opts.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let reqInit = init;
    if (opts.stripAuth) {
      const headers = new Headers(init?.headers);
      headers.delete('Authorization');
      reqInit = { ...init, headers };
    }
    const externalSignal = reqInit?.signal;

    for (let attempt = 0; ; attempt++) {
      if (externalSignal?.aborted) {
        throw externalSignal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' });
      }

      const ac = new AbortController();
      let isHeaderTimeout = false;
      const onExternalAbort = () => ac.abort(externalSignal?.reason);
      externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

      const headerTimer = headersTimeoutMs > 0
        ? setTimeout(() => {
            isHeaderTimeout = true;
            const err = Object.assign(new Error(`模型首包响应超时（>${Math.round(headersTimeoutMs / 1000)}s）`), {
              code: 'MODEL_HEADERS_TIMEOUT',
              _isInternalTimeout: true,
            });
            ac.abort(err);
          }, headersTimeoutMs)
        : undefined;

      try {
        const res = await fetch(input, { ...reqInit, signal: ac.signal });
        if (headerTimer) clearTimeout(headerTimer);
        externalSignal?.removeEventListener('abort', onExternalAbort);

        // 对 429/5xx 响应：由 AI SDK 负责指数退避重试，但我们这里可以提前向前端发出一条轻量状态提示
        if (!res.ok && RETRYABLE_HTTP_STATUS.has(res.status)) {
          opts.onRetry?.({
            attempt: attempt + 1,
            maxAttempts: maxNetworkRetries + 1,
            delayMs: 2000,
            reason: res.status === 429 ? '触发上游限流 (429)' : `上游服务波动 (HTTP ${res.status})`,
          });
          return res;
        }

        // 2xx 流式响应包裹空闲超时，防止上游假死
        if (res.ok && res.body) {
          return wrapBodyWithIdleTimeout(res, streamIdleTimeoutMs, externalSignal);
        }
        return res;
      } catch (err: any) {
        if (headerTimer) clearTimeout(headerTimer);
        externalSignal?.removeEventListener('abort', onExternalAbort);

        const actualErr = isHeaderTimeout
          ? Object.assign(new Error(`模型首包响应超时（>${Math.round(headersTimeoutMs / 1000)}s）`), {
              code: 'MODEL_HEADERS_TIMEOUT',
              _isInternalTimeout: true,
            })
          : err;

        if (externalSignal?.aborted || !isTransientNetworkError(actualErr) || attempt >= maxNetworkRetries) {
          throw actualErr;
        }

        const baseDelay = 1500 * Math.pow(2, attempt);
        const jitter = Math.round(baseDelay * (0.8 + Math.random() * 0.4));
        opts.onRetry?.({
          attempt: attempt + 1,
          maxAttempts: maxNetworkRetries,
          delayMs: jitter,
          reason: summarizeReason(actualErr),
        });
        await sleepWithSignal(jitter, externalSignal);
      }
    }
  };
}
