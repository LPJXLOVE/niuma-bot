import './unit-env.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, it } from 'node:test';
import { inspectDeliverable } from '../src/lib/deliverable-check.js';

let dir: string;

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'openbot-deliverable-check-'));
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

it('拦截 0 字节空文件', async () => {
  const f = path.join(dir, 'empty.txt');
  await writeFile(f, '');
  const res = await inspectDeliverable(f, 0, true);
  assert.equal(res.ok, false);
  assert.match(res.reason ?? '', /0 字节/);
});

it('拦截伪装成 PNG 的 HTML 报错页，放行合法 PNG 并提取分辨率', async () => {
  const fakePng = path.join(dir, 'fake.png');
  await writeFile(fakePng, '<html><body>404 Not Found</body></html>');
  const bad = await inspectDeliverable(fakePng, 41, true);
  assert.equal(bad.ok, false);
  assert.match(bad.reason ?? '', /PNG/);

  // 最小合法 PNG 头部（1080x1920）
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(13, 8);
  png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(1080, 16);
  png.writeUInt32BE(1920, 20);
  const realPng = path.join(dir, 'cover.png');
  await writeFile(realPng, png);
  const ok = await inspectDeliverable(realPng, png.length, true);
  assert.equal(ok.ok, true);
  assert.equal(ok.meta?.width, 1080);
  assert.equal(ok.meta?.height, 1920);
  assert.equal(ok.meta?.summary, '1080×1920');
});

it('拦截损坏的 PDF 与 ZIP，放行合法文件头', async () => {
  const fakePdf = path.join(dir, 'bad.pdf');
  await writeFile(fakePdf, 'not a pdf');
  assert.equal((await inspectDeliverable(fakePdf, 9, true)).ok, false);

  const realPdf = path.join(dir, 'report.pdf');
  await writeFile(realPdf, '%PDF-1.7\n%ok\n');
  assert.equal((await inspectDeliverable(realPdf, 13, true)).ok, true);

  const fakeZip = path.join(dir, 'bad.zip');
  await writeFile(fakeZip, 'corrupted');
  assert.equal((await inspectDeliverable(fakeZip, 9, true)).ok, false);

  const realZip = path.join(dir, 'bundle.zip');
  await writeFile(realZip, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]));
  assert.equal((await inspectDeliverable(realZip, 6, true)).ok, true);
});

it('云电脑成品同样执行文件头魔数校验与图片尺寸提取', async () => {
  const fakeCloudPng = await inspectDeliverable('/workspace/cover.png', 40, false, Buffer.from('<html>404</html>'));
  assert.equal(fakeCloudPng.ok, false);

  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(13, 8);
  png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(1200, 16);
  png.writeUInt32BE(630, 20);
  const okCloudPng = await inspectDeliverable('/workspace/cover.png', png.length, false, png);
  assert.equal(okCloudPng.ok, true);
  assert.equal(okCloudPng.meta?.summary, '1200×630');
});
