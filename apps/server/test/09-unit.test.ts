import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

process.env.SECRET_KEY ??= 'unit-test-key';
const { encrypt, decrypt, maskKey } = await import('../src/lib/crypto.js');
const { scrub } = await import('../src/lib/vault.js');
const { estimateTokens } = await import('../src/agent/context.js');

describe('纯函数', () => {
  it('加解密往返，密文每次不同', () => {
    const a = encrypt('秘密 secret');
    assert.notEqual(a, encrypt('秘密 secret'));
    assert.equal(decrypt(a), '秘密 secret');
    assert.throws(() => decrypt(a.slice(0, -4) + 'AAAA'));
    assert.equal(maskKey('sk-1234567890'), 'sk-…7890');
  });

  it('脱敏：嵌套对象和数组里的敏感值都被替换，Buffer 不受影响', () => {
    const buf = new Uint8Array([1, 2, 3]);
    const out = scrub({ a: 'x sk-abcd y', b: ['sk-abcd'], c: { d: 'ok' }, e: buf, n: 3 }, ['sk-abcd']);
    assert.deepEqual(out, { a: 'x *** y', b: ['***'], c: { d: 'ok' }, e: buf, n: 3 });
  });

  it('token 估算：图片按固定值计算，不按 base64 长度', () => {
    const img = { role: 'user', content: [{ type: 'image', image: 'A'.repeat(100_000) }] };
    assert.ok(estimateTokens(img) < 2000);
    assert.ok(estimateTokens({ text: 'x'.repeat(2000) }) >= 1000);
  });
});
