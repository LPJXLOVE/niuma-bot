/**
 * 折叠时保留报错原因（src/agent/context-window.ts）。
 * 预测（写在前面）：
 *  1. 报错结果的原因落在保留的开头之外时，截断后能在文字里看到这句原因；原因本来就在开头里，不重复补。
 *  2. 不是报错的大结果，不会多出任何「报错原因」；折叠后再来一遍结果不变，说明文字不会越叠越长。
 * 素材：browser_run 入参校验错误的真实形态，原因出现在第 380 个字符之后（库里 120 条报错结果里有 12 条是这样）。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { COMPACT_LIMIT, compactForWindow, errorReasonBeyond } from '../src/agent/context-window.js';

const WINDOW = 32768;
const big = (n: number, ch = '页') => ch.repeat(n);
const result = (id: string, value: unknown) => ({ role: 'tool' as const, content: [{ type: 'tool-result', toolCallId: id, toolName: 'browser_run', output: { type: 'json', value } }] });
const asst = (id: string) => ({ role: 'assistant' as const, content: [{ type: 'tool-call', toolCallId: id, toolName: 'browser_run', input: {} }] });
const textOf = (m: any) => m.content[0].output.value as string;

describe('保留报错原因', () => {
  const REASON = 'Invalid input: expected string, received number';
  const err = { ok: false, completed: 0, total: 3, results: [{ step: 1, action: 'type', ok: false, detail: big(420, '详') }], error: REASON, hint: big(900, '提') };

  it('真实形态：原因在第 380 个字符之后，截断后仍能看到', () => {
    assert.ok(JSON.stringify(err).indexOf(REASON) > 380);
    const msgs = [{ role: 'user' as const, content: '任务' }, asst('a'), result('a', err), asst('b'), result('b', { text: big(6000) }), asst('c'), result('c', { text: '最近' })];
    const out = compactForWindow(msgs, 25000, WINDOW) as any[];
    assert.ok(textOf(out[2]).includes(REASON), textOf(out[2]));
    assert.ok(textOf(out[2]).length < COMPACT_LIMIT + 400);
    assert.equal(compactForWindow(out, 25000, WINDOW), out, '再来一遍不变，也不会把说明文字越叠越长');
  });

  it('原因本来就在开头里：不重复补；不是报错的大结果：不会多出「报错原因」', () => {
    assert.equal(errorReasonBeyond(JSON.stringify({ ok: false, error: REASON, pad: big(2000) }), COMPACT_LIMIT), null);
    assert.equal(errorReasonBeyond(JSON.stringify({ text: big(2000), note: '没有错误字段' }), COMPACT_LIMIT), null);
    const msgs = [{ role: 'user' as const, content: '任务' }, asst('a'), result('a', { text: big(6000) }), asst('b'), result('b', { text: '最近' })];
    const out = compactForWindow(msgs, 25000, WINDOW) as any[];
    assert.ok(!textOf(out[2]).includes('报错原因'));
  });

  it('补的原因有长度上限', () => {
    const longReason = '很长的原因'.repeat(200);
    const r = errorReasonBeyond(JSON.stringify({ pad: big(600), error: longReason }), COMPACT_LIMIT);
    assert.ok(r && r.length <= 160);
  });
});
