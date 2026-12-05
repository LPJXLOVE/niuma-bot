/**
 * 上下文窗口（src/agent/context-window.ts）：纯函数，不需要启动服务。
 *
 * 素材来自真实的「提前停止」：抖音发布任务，本地 Ollama qwen4:35b-a3b，窗口 32768。
 * 最后一次响应 finish_reason=length，prompt_tokens 32678 + completion_tokens 89 = 32767；
 * 三次失败运行最后一步的输入分别是 32711、32742、32484，全部贴着窗口上限。
 *
 * 预测（写在改代码之前）：
 * 1. finish_reason=length 且输出只有几十 token，能推出窗口 32768；输出很长的 length（输出长度上限）不会被当成窗口；
 * 2. 输入逼近窗口时，较早的工具输出一次折到位、只留最近 1 条完整；没到阈值 / 不知道窗口 → 原样返回（不影响大窗口模型）；
 * 3. 缓存稳定：折叠之后到输入再涨回阈值之前，较早的消息不会再被改动（滚动式每步都改，这是 2026-12-05 实测拖慢模型一倍的原因）。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { COMPACT_AT, COMPACT_LIMIT, compactForWindow, isTruncated, learnedWindow, openPlanItems, truncationMessage } from '../src/agent/context-window.ts';

const tool = (id: string, text: string) => ({
  role: 'tool' as const,
  content: [{ type: 'tool-result', toolCallId: id, toolName: 'browser_run', output: { type: 'json', value: { text } } }],
});
const big = (n: number) => 'x'.repeat(n);
const history = () => [
  { role: 'user' as const, content: '发布视频' },
  tool('a', big(6000)),
  tool('b', big(6000)),
  tool('c', big(6000)),
  tool('d', big(6000)),
  tool('e', big(6000)),
  { role: 'assistant' as const, content: [{ type: 'text', text: '好' }] },
];
const textOf = (m: any) => JSON.stringify(m.content[0].output);

describe('被截断：回放真实响应', () => {
  const real = { inputTokens: 32678, outputTokens: 89 };

  it('finish_reason=length 是被截断，不是正常结束', () => {
    assert.equal(isTruncated('length'), true);
    for (const ok of ['stop', 'tool-calls', 'other', undefined]) assert.equal(isTruncated(ok as any), false);
  });

  it('输入很大、输出只有 89 token：推出窗口 32768', () => {
    assert.equal(learnedWindow(real), 32768);
  });

  it('输出很长的 length（输出长度上限）或输入不大：不当成窗口', () => {
    assert.equal(learnedWindow({ inputTokens: 5000, outputTokens: 4096 }), null);
    assert.equal(learnedWindow({ inputTokens: 800, outputTokens: 20 }), null);
    assert.equal(learnedWindow(undefined), null);
  });

  it('错误说明里带着用量和窗口', () => {
    const m = truncationMessage(real, 32768);
    assert.match(m, /finish_reason=length/);
    assert.match(m, /32678/);
    assert.match(m, /32768/);
  });
});

describe('接近窗口时一次折到位', () => {
  it('不知道窗口、或没到阈值：原样返回同一个数组', () => {
    const h = history();
    assert.equal(compactForWindow(h, 32000, null), h);
    assert.equal(compactForWindow(h, null, 32768), h);
    assert.equal(compactForWindow(h, Math.floor(32768 * COMPACT_AT) - 1, 32768), h);
  });

  it('到了阈值：只留最近 1 条完整，之前的全部截短，其余消息不动', () => {
    const h = history();
    const out = compactForWindow(h, Math.ceil(32768 * COMPACT_AT), 32768);
    assert.notEqual(out, h);
    for (const i of [1, 2, 3, 4]) assert.ok(textOf(out[i]).length < COMPACT_LIMIT + 200, `第 ${i} 条应被截短`);
    assert.equal(out[5], h[5]);
    assert.equal(out[0], h[0]);
    assert.equal(out[6], h[6]);
  });

  it('一次到位：对结果再执行一次不再变化；工具调用的配对没被破坏', () => {
    const once = compactForWindow(history(), 32711, 32768);
    assert.equal(compactForWindow(once, 32711, 32768), once);
    assert.deepEqual(once.filter((m) => m.role === 'tool').map((m: any) => m.content[0].toolCallId), ['a', 'b', 'c', 'd', 'e']);
  });

  it('缓存稳定：折叠后输入回落，之后每步只追加整页，较早的消息不再被改动，直到输入再涨回阈值', () => {
    // 模拟真实情形：固定部分约 1.55 万 token，每步追加一整页（约 8k 字符 ≈ 2.6k token）
    const window = 32768, fixed = 15471, perChar = 0.33;
    let msgs: any[] = [{ role: 'user', content: '发布视频' }];
    let lastIn: number | null = null;
    let rewrites = 0;
    for (let step = 0; step < 24; step++) {
      msgs = [...msgs, tool(`s${step}`, big(8000))];
      const sent = compactForWindow(msgs, lastIn, window);
      // 除了刚追加的这一条，较早的消息有没有被改
      const touched = sent.slice(0, -1).some((m, i) => m !== msgs[i]);
      if (touched) rewrites++;
      msgs = sent;
      lastIn = fixed + perChar * msgs.reduce((n, m) => n + JSON.stringify(m.content).length, 0);
    }
    // 滚动式折叠在这个场景里每步都会改（约 20 次）；一次折到位应当只在输入涨回阈值时才改
    assert.ok(rewrites <= 8, `24 步里改写了 ${rewrites} 次，缓存会频繁失效`);
    assert.ok(rewrites >= 1);
  });
});

describe('观察：计划没勾完只用来记录', () => {
  const plan = (items: { title: string; status: string }[]) => ({ role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'p', toolName: 'update_plan', input: { items } }] });
  it('以最近一次 update_plan 为准；没有计划是 null', () => {
    assert.deepEqual(openPlanItems([plan([{ title: 'A', status: 'completed' }, { title: 'B', status: 'pending' }])]), ['B']);
    assert.deepEqual(openPlanItems([plan([{ title: 'A', status: 'pending' }]), plan([{ title: 'A', status: 'completed' }])]), []);
    assert.equal(openPlanItems([{ role: 'assistant', content: [{ type: 'text', text: '好了' }] }]), null);
  });
});
