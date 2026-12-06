import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FIT_AT, calibrateCharsPerToken, charsOf, compactForWindow, dropOldHistory, predictInput, silentlyTruncated, truncateNewestToolResult } from '../src/agent/context-window.ts';
import { clearPsCache, isLocalHost, isOllamaServer, liveOllamaWindow, ollamaRoot, windowFromPs } from '../src/agent/context-window-store.ts';

// 2026-12-05 实测 Ollama 0.40.21 的 /api/ps（qwen4:35b-a3b 加载后）
const PS = { models: [{ name: 'qwen4:35b-a3b', model: 'qwen4:35b-a3b', size: 22288091052, context_length: 32768, runner: 'llamacpp' }] };

test('窗口：Ollama 根地址去掉 /v1；/api/ps 里找运行时窗口', () => {
  assert.equal(ollamaRoot('http://192.168.0.104:11434/v1'), 'http://192.168.0.104:11434');
  assert.equal(ollamaRoot('http://localhost:11434/v1/'), 'http://localhost:11434');
  assert.equal(ollamaRoot('not a url'), null);
  assert.equal(windowFromPs(PS, 'qwen4:35b-a3b'), 32768);
  assert.equal(windowFromPs({ models: [{ name: 'llama3:latest', context_length: 8192 }] }, 'llama3'), 8192);
  assert.equal(windowFromPs(PS, 'other-model'), null, '没加载的模型不猜');
  assert.equal(windowFromPs({ error: 'not found' }, 'qwen4:35b-a3b'), null);
});

test('窗口：云端服务商一次都不探测；局域网里不是 Ollama 的记住结果；连不上也缓存', async () => {
  clearPsCache();
  let calls = 0;
  const spy = (async () => { calls++; return new Response(JSON.stringify(PS), { status: 200 }); }) as typeof fetch;
  for (const url of ['https://api.deepseek.com/v1', 'https://api.moonshot.cn/v1', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'https://api.openai.com/v1', 'http://8.8.8.8:11434/v1']) {
    assert.equal(await liveOllamaWindow(url, 'qwen4:35b-a3b', spy), null, url);
    assert.equal(await isOllamaServer(url, spy), false, url);
  }
  assert.equal(calls, 0, '云端地址不发任何请求');

  let calls2 = 0;
  const notOllama = (async () => { calls2++; return new Response('not found', { status: 404 }); }) as typeof fetch;
  assert.equal(await liveOllamaWindow('http://10.0.0.5:8000/v1', 'm', notOllama), null);
  assert.equal(await isOllamaServer('http://10.0.0.5:8000/v1', notOllama), false);
  assert.equal(calls2, 1, '局域网里不是 Ollama 的服务只问一次');

  let calls3 = 0;
  const down = (async () => { calls3++; throw new Error('timeout'); }) as typeof fetch;
  assert.equal(await liveOllamaWindow('http://10.0.0.9:11434/v1', 'm', down), null);
  assert.equal(await liveOllamaWindow('http://10.0.0.9:11434/v1', 'm', down), null);
  assert.equal(calls3, 1, '连不上也缓存，不每次等超时');

  const ok = (async () => new Response(JSON.stringify(PS), { status: 200 })) as typeof fetch;
  assert.equal(await liveOllamaWindow('http://192.168.0.104:11434/v1', 'qwen4:35b-a3b', ok), 32768);
  assert.equal(await isOllamaServer('http://192.168.0.104:11434/v1', ok), true);
  clearPsCache();
  const empty = (async () => new Response(JSON.stringify({ models: [] }), { status: 200 })) as typeof fetch;
  assert.equal(await isOllamaServer('http://localhost:11434/v1', empty), true, '模型没加载也认得出是 Ollama');
  assert.equal(await liveOllamaWindow('http://localhost:11434/v1', 'qwen4:35b-a3b', empty), null);
});

test('本机和局域网地址', () => {
  for (const u of ['http://localhost:11434', 'http://127.0.0.1:11434', 'http://10.1.2.3', 'http://172.16.0.1', 'http://172.31.9.9', 'http://192.168.0.104:11434/v1', 'http://ollama.local:11434', 'http://host.docker.internal:11434', 'http://[::1]:11434'])
    assert.equal(isLocalHost(u), true, u);
  for (const u of ['https://api.deepseek.com/v1', 'http://172.32.0.1', 'http://8.8.8.8', 'http://192.169.0.1', 'not a url', null])
    assert.equal(isLocalHost(u), false, String(u));
});

// 复现今天的超窗：一段很长的历史 + 本次任务。窗口 32768，固定部分（工具定义 + 系统提示）按抖音 Bot 实测 36129 字符
const WINDOW = 32768;
const FIXED = 36129;
const line = (i: number) => `第${i}条记录：今天的天气是晴，温度适中，适合外出散步，没有什么特别的事情发生。`;
function longHistory(turns: number) {
  const ms: any[] = [{ role: 'system', content: '你是助手。' }];
  for (let t = 0; t < turns; t++) {
    ms.push({ role: 'user', content: Array.from({ length: 40 }, (_, i) => line(t * 40 + i)).join('\n') });
    ms.push({ role: 'assistant', content: `收到第 ${t} 批。` });
  }
  ms.push({ role: 'user', content: '任务：记住任务码「蓝鲸四十二」，然后告诉我。' });
  return ms;
}

test('发送前：第一步历史太长时，丢掉最早的历史直到放得下，任务和系统消息保留', () => {
  const ms = longHistory(30); // 约 1200 行，和实测被丢掉的那次同量级
  const keepFrom = ms.length - 1;
  const p0 = predictInput({ chars: charsOf(ms), fixedChars: FIXED });
  assert.ok(p0 > WINDOW, `复现前提：预计 ${p0} 应超过窗口`);
  const predict = (m: any[]) => predictInput({ chars: charsOf(m), fixedChars: FIXED });
  const r = dropOldHistory(ms, keepFrom, (m) => predict(m) <= WINDOW * 0.7);
  assert.ok(r.dropped > 0);
  const p1 = predict(r.messages);
  assert.ok(p1 <= WINDOW * 0.7, `丢掉后预计 ${p1} 应在窗口的 70% 以内`);
  // 只丢到刚好放得下：再少丢一轮（2 条）就放不下。第一版单位不一致，把历史整段丢光了
  assert.ok(r.messages.length > 4, '最近的历史要保留');
  const lessDropped = [ms[0], r.messages[1], ...ms.slice(r.dropped - 1)];
  assert.ok(predict(lessDropped) > WINDOW * 0.7, '少丢一轮就放不下，说明没有多丢');
  assert.equal(r.messages[0].content, '你是助手。');
  assert.match(String(r.messages[1].content), /较早的对话已省略/);
  assert.equal(r.messages.at(-1).content, ms.at(-1).content, '本次任务原样保留');
  // 切点在用户消息处：省略说明后面紧接用户消息，不会留下孤立的助手回复
  assert.equal(r.messages[2].role, 'user');
});

test('发送前：不拆开工具调用和结果；没有可切的位置就原样返回', () => {
  const call = { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'a', toolName: 'bash', input: {} }] };
  const res = { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'a', toolName: 'bash', output: { type: 'text', value: 'x'.repeat(5000) } }] };
  const ms: any[] = [{ role: 'system', content: 's' }, { role: 'user', content: 'u1' }, call, res, { role: 'user', content: 'u2' }, call, res, { role: 'user', content: '任务' }];
  const r = dropOldHistory(ms, 7, (m) => charsOf(m) < charsOf(ms) - 3000);
  // 第一个可切点是 u2（index 4）：u1 + 第一对调用/结果一起丢
  assert.equal(r.dropped, 3);
  assert.deepEqual(r.messages.slice(2).map((m: any) => m.role), ['user', 'assistant', 'tool', 'user']);
  assert.equal(dropOldHistory([{ role: 'system', content: 's' }, { role: 'user', content: '任务' }] as any, 1, () => false).dropped, 0);
});

test('发送前：有上一步真实输入时以它为基准，只估算变化的部分', () => {
  const last = { inputTokens: 20000, chars: 50000, fixedChars: FIXED };
  // 新增 3000 字符按 1.5 估：+2000
  assert.equal(predictInput({ chars: 53000, fixedChars: FIXED, last }), 22000);
  // 删掉 2700 字符按 2.7 估：只算腾出 1000（宁可少算）
  assert.equal(predictInput({ chars: 47300, fixedChars: FIXED, last }), 19000);
  // 中途加载了一组工具（+5400 字符）
  assert.equal(predictInput({ chars: 50000, fixedChars: FIXED + 5400, last }), 23600);
});

test('发送前：单条特别大的工具结果撑爆时，强制截短后放得下', () => {
  const big = { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'r', toolName: 'read_file', output: { type: 'text', value: '内容'.repeat(15000) } }] };
  const ms: any[] = [{ role: 'system', content: 's' }, { role: 'user', content: '任务' },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'r', toolName: 'read_file', input: {} }] }, big,
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'q', toolName: 'bash', input: {} }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'q', toolName: 'bash', output: { type: 'text', value: 'ok' } }] }];
  const last = { inputTokens: 16000, chars: charsOf(ms.slice(0, 2)), fixedChars: FIXED };
  const p = predictInput({ chars: charsOf(ms), fixedChars: FIXED, last });
  assert.ok(p > WINDOW * FIT_AT, `复现前提：预计 ${p}`);
  const forced = compactForWindow(ms, WINDOW, WINDOW);
  assert.ok(predictInput({ chars: charsOf(forced), fixedChars: FIXED, last }) < WINDOW * FIT_AT);
});

test('运行中被悄悄截断：输入明显变少、而我们没删内容 → 判定截断', () => {
  // 实测：超窗时 Ollama 只计入系统提示和最后一条消息
  assert.equal(silentlyTruncated(31063, 16500, false), true);
  assert.equal(silentlyTruncated(31063, 57, false), true);
  // 我们自己压缩过，变少是正常的
  assert.equal(silentlyTruncated(31063, 19000, true), false);
  // 正常增长、小幅波动、太小的不判
  assert.equal(silentlyTruncated(20000, 21500, false), false);
  assert.equal(silentlyTruncated(20000, 19500, false), false);
  assert.equal(silentlyTruncated(3000, 100, false), false);
  assert.equal(silentlyTruncated(undefined, 100, false), false);
});

test('校准：用本次运行的实测收紧新增内容的密度，只往小调、不低于 1.0', () => {
  // 2026-12-05 真实运行：第 0 步 → 第 1 步多了 24056 字符（seq 输出），实际多了 19048 token
  const prev = { inputTokens: 10395, chars: 600, fixedChars: FIXED };
  const cur = { inputTokens: 29443, chars: 24656, fixedChars: FIXED };
  const c = calibrateCharsPerToken(1.5, prev, cur, false);
  assert.ok(c > 1.2 && c < 1.3, `实测约 1.26，得到 ${c}`);
  assert.equal(calibrateCharsPerToken(1.5, prev, cur, true), 1.5, '我们删过内容的那步不能用来校准');
  assert.equal(calibrateCharsPerToken(1.5, prev, { ...cur, chars: 1500 }, false), 1.5, '新增太少不校准');
  assert.equal(calibrateCharsPerToken(1.2, prev, { inputTokens: 12000, chars: 10600, fixedChars: FIXED }, false), 1.2, '稀疏内容不会把密度往大调');
  assert.equal(calibrateCharsPerToken(1.5, prev, { inputTokens: 40000, chars: 20600, fixedChars: FIXED }, false), 1.0, '再密也按 1.0');
});

test('最新一条工具结果太大：截到刚好放得下，保留开头和结尾', () => {
  // 复现失败的那次：第二条 seq 输出约 2.8 万字符，第一条已经截短
  const stdout = Array.from({ length: 4000 }, (_, i) => String(10001 + i)).join('\n');
  const ms: any[] = [{ role: 'system', content: 's' }, { role: 'user', content: '任务' },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'b', toolName: 'bash', input: {} }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'b', toolName: 'bash', output: { type: 'json', value: { stdout, stderr: '' } } }] }];
  const last = { inputTokens: 12000, chars: charsOf(ms.slice(0, 3)), fixedChars: FIXED };
  const predict = (m: any[]) => predictInput({ chars: charsOf(m), fixedChars: FIXED, last, charsPerToken: 1.26 });
  assert.ok(predict(ms) > WINDOW * FIT_AT, `复现前提：预计 ${predict(ms)}`);
  const cut = truncateNewestToolResult(ms, (m) => predict(m) <= WINDOW * FIT_AT)!;
  assert.ok(cut);
  const v = cut[3].content[0].output.value as string;
  assert.ok(predict(cut) <= WINDOW * FIT_AT);
  assert.ok(predict(cut) > WINDOW * FIT_AT - 300, '截到刚好放得下，不多截');
  assert.match(v, /^\{"stdout":"10001\\n10002/, '开头保留');
  assert.match(v, /14000",?"?/, '结尾保留（最后一行）');
  assert.match(v, /已截短：原长 \d+ 字符/);
  assert.equal(cut[2], ms[2], '其他消息不动');
  // 连 600 字符都放不下 → null（调用方报错）
  assert.equal(truncateNewestToolResult(ms, () => false), null);
});

test('余量：21.3 万以下的窗口和原来一样按比例；大窗口留固定的量', async () => {
  const { compactLine, fitLine, COMPACT_AT, COMPACT_HEADROOM_MAX, FIT_HEADROOM_MAX } = await import('../src/agent/context-window.ts');
  for (const w of [8192, 32768, 131072, 200_000]) {
    assert.ok(Math.abs(compactLine(w) - w * COMPACT_AT) < 1e-6, `${w}`);
    assert.ok(Math.abs(fitLine(w) - w * FIT_AT) < 1e-6, `${w}`);
  }
  assert.equal(compactLine(272_000), 272_000 - COMPACT_HEADROOM_MAX);
  assert.equal(fitLine(272_000), 272_000 - FIT_HEADROOM_MAX);
  assert.equal(compactLine(1_048_576), 984_576);
  assert.equal(fitLine(1_048_576), 1_016_576);
  for (let w = 4096; w <= 2_000_000; w = Math.ceil(w * 1.37)) assert.ok(compactLine(w) < fitLine(w) && fitLine(w) < w, `${w}`);
});

test('100 万的窗口：到 70% 不再压缩，到压缩线才压缩', async () => {
  const { compactLine } = await import('../src/agent/context-window.ts');
  const W = 1_048_576;
  const big = 'x'.repeat(5000);
  const h: any[] = [
    { role: 'user', content: '任务' },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'a', toolName: 'bash', input: {} }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'a', toolName: 'bash', output: { type: 'text', value: big } }] },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'b', toolName: 'bash', input: {} }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'b', toolName: 'bash', output: { type: 'text', value: big } }] },
  ];
  assert.equal(compactForWindow(h, Math.ceil(W * 0.7), W), h, '73 万时不动');
  assert.equal(compactForWindow(h, Math.floor(compactLine(W)) - 1, W), h);
  assert.notEqual(compactForWindow(h, Math.ceil(compactLine(W)), W), h, '到压缩线就压缩');
});
