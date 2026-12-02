import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';

// 确保在导入 config.ts 前设置测试用环境变量
process.env.SECRET_KEY ||= 'test-secret-key-for-browser-proxy-unit-tests-0123456789';
process.env.DATABASE_URL ||= 'postgres://postgres:postgres@127.0.0.1:5432/openbot';

let DEFAULT_PROXY_BYPASS: string;
let normalizeProxyInput: typeof import('../src/lib/browser-profiles.js').normalizeProxyInput;
let resolveStoredProxy: typeof import('../src/lib/browser-profiles.js').resolveStoredProxy;

describe('浏览器身份代理：解析、校验与加密存储', () => {
  before(async () => {
    const mod = await import('../src/lib/browser-profiles.js');
    DEFAULT_PROXY_BYPASS = mod.DEFAULT_PROXY_BYPASS;
    normalizeProxyInput = mod.normalizeProxyInput;
    resolveStoredProxy = mod.resolveStoredProxy;
  });
  it('支持带内联账密的 HTTP / SOCKS5 URL，自动拆分并加密密码', () => {
    const stored = normalizeProxyInput({ server: 'socks5://alice:p%40ss%21@203.0.113.5:1080' });
    assert.ok(stored);
    assert.equal(stored.server, 'socks5://203.0.113.5:1080');
    assert.equal(stored.username, 'alice');
    assert.ok(stored.passwordEnc && !stored.passwordEnc.includes('p@ss!'));

    const resolved = resolveStoredProxy(stored);
    assert.deepEqual(resolved, {
      server: 'socks5://203.0.113.5:1080',
      username: 'alice',
      password: 'p@ss!',
      bypass: DEFAULT_PROXY_BYPASS,
    });
  });

  it('省略协议时自动补齐 http://，且保留已保存密码', () => {
    const first = normalizeProxyInput({ server: '10.0.0.2:8080', username: 'u1', password: 'secret-1', bypass: 'localhost,.corp' });
    assert.ok(first);
    assert.equal(first.server, 'http://10.0.0.2:8080');

    // 修改地址但密码留空，应保留原加密密码
    const updated = normalizeProxyInput({ server: 'http://10.0.0.3:8080', username: 'u1', password: '' }, first);
    assert.ok(updated);
    assert.equal(updated.server, 'http://10.0.0.3:8080');
    const resolved = resolveStoredProxy(updated);
    assert.equal(resolved?.password, 'secret-1');
    assert.equal(resolved?.bypass, 'localhost,.corp');
  });

  it('空 server 或 null 清空代理；clearPassword 清除密码', () => {
    const first = normalizeProxyInput({ server: 'http://1.2.3.4:8888', username: 'u1', password: 'pw' });
    const clearedPass = normalizeProxyInput({ server: 'http://1.2.3.4:8888', clearPassword: true }, first);
    assert.equal(resolveStoredProxy(clearedPass)?.password, undefined);

    assert.equal(normalizeProxyInput({ server: '   ' }, first), null);
    assert.equal(normalizeProxyInput(null, first), null);
  });

  it('拒绝非法协议与非法端口', () => {
    assert.throws(() => normalizeProxyInput({ server: 'ftp://1.2.3.4:21' }), /仅支持/);
    assert.throws(() => normalizeProxyInput({ server: 'http://1.2.3.4:99999' }), /格式不正确|端口/);
  });
});
