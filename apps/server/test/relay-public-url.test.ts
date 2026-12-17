import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { readRelayPublicUrl, writeRelayPublicUrl } from '../src/lib/relay-public-url.js';

describe('外网回调地址：桌面端写在数据目录里', () => {
  const fresh = () => mkdtempSync(path.join(tmpdir(), 'relay-url-'));
  const write = (dir: string, v: unknown) => {
    mkdirSync(path.join(dir, 'relay'), { recursive: true });
    writeFileSync(path.join(dir, 'relay', 'public-url.json'), typeof v === 'string' ? v : JSON.stringify(v));
  };

  it('没有文件就是没开启', () => {
    const dir = fresh();
    try {
      assert.equal(readRelayPublicUrl(dir), null);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('读出 https 地址，去掉结尾的斜杠', () => {
    const dir = fresh();
    try {
      write(dir, { url: 'https://k3f9x2ab.niuma-user.app/' });
      assert.equal(readRelayPublicUrl(dir), 'https://k3f9x2ab.niuma-user.app');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('文件改了马上生效，删了就恢复成没开启', () => {
    const dir = fresh();
    try {
      write(dir, { url: 'https://aaaa2222.niuma-user.app' });
      assert.equal(readRelayPublicUrl(dir), 'https://aaaa2222.niuma-user.app');
      write(dir, { url: 'https://bbbb3333.niuma-user.app' });
      assert.equal(readRelayPublicUrl(dir), 'https://bbbb3333.niuma-user.app');
      rmSync(path.join(dir, 'relay', 'public-url.json'));
      assert.equal(readRelayPublicUrl(dir), null);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('内容不对就当没开启：不是 https、带路径或参数、不是 JSON', () => {
    const dir = fresh();
    try {
      for (const bad of [{ url: 'http://x.niuma-user.app' }, { url: 'https://x.niuma-user.app/evil' }, { url: 'https://x.niuma-user.app?a=1' }, { url: 'javascript:alert(1)' }, {}, 'not json']) {
        write(dir, bad);
        assert.equal(readRelayPublicUrl(dir), null, JSON.stringify(bad));
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('writeRelayPublicUrl 写入、校验并支持传 null 清除', () => {
    const dir = fresh();
    try {
      assert.equal(writeRelayPublicUrl(dir, 'https://sync1234.niuma-user.app/'), 'https://sync1234.niuma-user.app');
      assert.equal(readRelayPublicUrl(dir), 'https://sync1234.niuma-user.app');
      assert.throws(() => writeRelayPublicUrl(dir, 'http://not-https.example'), /https/);
      assert.throws(() => writeRelayPublicUrl(dir, 'https://has-path.example/a'), /https/);
      assert.equal(writeRelayPublicUrl(dir, null), null);
      assert.equal(readRelayPublicUrl(dir), null);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
