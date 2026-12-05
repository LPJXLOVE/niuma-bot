/**
 * NUL 清洗（src/lib/strip-nul.ts）。素材是真实失败的那条工具结果：
 * 命令输出里夹着 ISO 媒体文件头的原始字节（ftyp 前后都是 \u0000），Postgres jsonb 拒收。
 * 预测：清掉 NUL 后其余文字原样保留；没有 NUL 时返回同一个引用；Uint8Array 等不被改动。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { stripNul } from '../src/lib/strip-nul.js';

describe('stripNul', () => {
  const real = '-rw-rw-r-- 1 bots 6584728 Dec  5 15:47 video.mp4\n\u0000\u0000\u0000 ftypisom\u0000\u0000\u0002\u0000isomiso2avc1mp41\u0000';

  it('真实的失败样本：清掉 NUL，其余文字保留', () => {
    const msg = { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c1', output: { type: 'json', value: { stdout: real, exitCode: 0 } } }] };
    const out: any = stripNul(msg);
    assert.equal(out.content[0].output.value.stdout, '-rw-rw-r-- 1 bots 6584728 Dec  5 15:47 video.mp4\n ftypisom\u0002isomiso2avc1mp41');
    assert.equal(out.content[0].output.value.exitCode, 0); // \u0002 只是普通控制字符，Postgres 能存，保留
    assert.ok(!JSON.stringify(out).includes('\\u0000'));
    assert.ok(JSON.stringify(msg).includes('\\u0000'), '原对象不被修改');
  });

  it('文本里字面的「\\u0000」六个字符（不是 NUL 字节）不能被误伤', () => {
    const literal = '日志里写着 \\u0000 这六个字符';
    assert.equal(stripNul(literal), literal);
    assert.equal(stripNul({ a: literal }).a, literal);
  });

  it('没有 NUL：返回同一个引用，不多拷贝', () => {
    const msg = { role: 'assistant', content: [{ type: 'text', text: '你好' }, { type: 'tool-call', input: { n: 1, list: ['a', 'b'] } }] };
    assert.equal(stripNul(msg), msg);
  });

  it('数组、键名里的 NUL 也清；二进制、日期、null 原样返回', () => {
    const bin = new Uint8Array([0, 1, 2]);
    const d = new Date(0);
    const out: any = stripNul({ ['k\u0000ey']: ['a\u0000b', 3, null], bin, d });
    assert.deepEqual(out.key, ['ab', 3, null]);
    assert.equal(out.bin, bin);
    assert.equal(out.d, d);
    assert.equal(stripNul(null), null);
    assert.equal(stripNul(5), 5);
  });
});
