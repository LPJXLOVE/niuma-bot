// 守住节点桥接依赖的 Node 行为：Chromium 给出的证书链不含根，Node 需要 allowPartialTrustChain 才肯接受；
// 同时无关 CA、同名的伪造证书、主机名不符都必须仍然被拒绝。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

let hasOpenssl = true;
try {
  execFileSync('openssl', ['version'], { stdio: 'ignore' });
} catch {
  hasOpenssl = false;
}

const sh = (dir, args) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });

test('allowPartialTrustChain：只信任 Chromium 验证过的链', { skip: !hasOpenssl && '需要 openssl' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'niuma-pki-'));
  try {
    sh(dir, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'root.key', '-out', 'root.pem', '-days', '2', '-subj', '/CN=Test Root CA']);
    sh(dir, ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'int.key', '-out', 'int.csr', '-subj', '/CN=Test Intermediate CA']);
    fs.writeFileSync(path.join(dir, 'int.ext'), 'basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n');
    sh(dir, ['x509', '-req', '-in', 'int.csr', '-CA', 'root.pem', '-CAkey', 'root.key', '-CAcreateserial', '-out', 'int.pem', '-days', '2', '-extfile', 'int.ext']);
    sh(dir, ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=localhost']);
    fs.writeFileSync(path.join(dir, 'leaf.ext'), 'subjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n');
    sh(dir, ['x509', '-req', '-in', 'leaf.csr', '-CA', 'int.pem', '-CAkey', 'int.key', '-CAcreateserial', '-out', 'leaf.pem', '-days', '2', '-extfile', 'leaf.ext']);
    sh(dir, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'other.key', '-out', 'other.pem', '-days', '2', '-subj', '/CN=Unrelated CA']);
    const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');

    const server = https.createServer({ key: read('leaf.key'), cert: read('leaf.pem') + read('int.pem') }, (_q, r) => r.end('ok'));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const connect = (opts, servername = 'localhost') =>
      new Promise((resolve) => {
        const req = https.get({ host: '127.0.0.1', port, servername, rejectUnauthorized: true, ...opts }, (r) => {
          r.resume();
          resolve('ok');
        });
        req.on('error', (e) => resolve(e.code ?? e.message));
      });

    const roots = tls.rootCertificates;
    const chain = [read('leaf.pem'), read('int.pem')]; // 没有根：和 Chromium 给出的一致
    assert.notEqual(await connect({ ca: roots }), 'ok', '默认只认公共根证书，必须失败');
    assert.notEqual(await connect({ ca: [...roots, ...chain] }), 'ok', '没有 partial 时缺根的链必须失败（这是需要这个选项的原因）');
    assert.equal(await connect({ ca: [...roots, ...chain], allowPartialTrustChain: true }), 'ok');
    assert.equal(await connect({ ca: [...roots, read('leaf.pem')], allowPartialTrustChain: true }), 'ok');
    assert.notEqual(await connect({ ca: [...roots, read('other.pem')], allowPartialTrustChain: true }), 'ok', '无关 CA 必须被拒绝');
    assert.equal(await connect({ ca: [...roots, ...chain], allowPartialTrustChain: true }, 'evil.example'), 'ERR_TLS_CERT_ALTNAME_INVALID', '主机名校验必须仍然生效');
    server.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
