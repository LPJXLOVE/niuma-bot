// 打开应用时走不走本机启动页，以及本机网页地址 → API 地址的对应
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { needsWelcome, shouldBootLocal } = require('../dist/boot-mode.js');
const { BUNDLED_PORTS, DEV_PORTS, localApiFor } = require('../dist/ports.js');

const LOCAL = `http://localhost:${BUNDLED_PORTS.web}`;
const base = { bundleComplete: true, devRepo: false, serverUrl: '', localUrl: LOCAL, startMode: null };
const screen = (o) => (needsWelcome(o) ? 'welcome' : shouldBootLocal(o) ? 'boot' : o.serverUrl ? 'server' : 'connect');

test('带内置服务的安装包第一次打开：先让用户选，不自动启动本机服务', () => {
  assert.equal(screen(base), 'welcome');
});

test('选了「在这台电脑上使用」：走启动页；以后打开也是', () => {
  assert.equal(screen({ ...base, startMode: 'local' }), 'boot');
  assert.equal(screen({ ...base, startMode: 'local', serverUrl: LOCAL }), 'boot');
});

test('选了「连接团队服务器」但还没连上：停在连接页，不悄悄启动本机服务', () => {
  assert.equal(screen({ ...base, startMode: 'server' }), 'connect');
});

test('连上了团队服务器：直接进服务器，不显示选择页、不启动本机服务', () => {
  for (const startMode of [null, 'local', 'server']) {
    assert.equal(screen({ ...base, startMode, serverUrl: 'https://bot.example.com' }), 'server');
  }
});

test('之前用过本机服务（旧版没有选择页）：不再问，直接启动', () => {
  assert.equal(screen({ ...base, serverUrl: LOCAL }), 'boot');
});

test('纯客户端安装包（或当前平台缺 Postgres / Redis）：不显示选择页，也不走启动页', () => {
  assert.equal(screen({ ...base, bundleComplete: false }), 'connect');
  assert.equal(screen({ ...base, bundleComplete: false, startMode: 'local' }), 'connect');
});

test('源码仓库开发模式：交给 npm run dev', () => {
  assert.equal(screen({ ...base, devRepo: true }), 'connect');
  assert.equal(screen({ ...base, devRepo: true, startMode: 'local' }), 'connect');
});

test('内置服务的端口避开开发常用的 3000 / 4000', () => {
  assert.notEqual(BUNDLED_PORTS.web, DEV_PORTS.web);
  assert.notEqual(BUNDLED_PORTS.api, DEV_PORTS.api);
  for (const p of [BUNDLED_PORTS.web, BUNDLED_PORTS.api]) assert.ok(![3000, 4000, 5432, 6379].includes(p));
});

test('本机网页地址 → API 地址', () => {
  assert.equal(localApiFor(`http://localhost:${BUNDLED_PORTS.web}`), `http://localhost:${BUNDLED_PORTS.api}`);
  assert.equal(localApiFor('http://127.0.0.1:3000'), 'http://127.0.0.1:4000');
  assert.equal(localApiFor('https://bot.example.com'), null);
  assert.equal(localApiFor('http://localhost:8080'), null);
  assert.equal(localApiFor('not a url'), null);
});
