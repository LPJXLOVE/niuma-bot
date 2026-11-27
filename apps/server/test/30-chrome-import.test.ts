import assert from 'node:assert/strict';
import { createCipheriv, createHash, pbkdf2Sync } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { before, describe, it } from 'node:test';
import { readCookies, siteOf } from '../src/lib/chrome-cookies.js';
import { addMember, Client, newTeam } from './helpers.js';

const DIR = path.join(os.tmpdir(), 'openbot-test-browsers', 'Google', 'Chrome');
const key = pbkdf2Sync('test-keychain-pass', 'saltysalt', 1003, 16, 'sha1');
/** 按 Chrome 的格式加密：v10 + AES-128-CBC（新版本明文前加 32 字节域名哈希） */
const enc = (host: string, value: string) => {
  const c = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '));
  return Buffer.concat([Buffer.from('v10'), c.update(Buffer.concat([createHash('sha256').update(host).digest(), Buffer.from(value)])), c.final()]);
};
// Chrome 的时间：1601 年起的微秒
const chromeTime = (d: Date) => BigInt(Math.round((d.getTime() / 1000 + 11644473600) * 1e6));

function makeChrome() {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(path.join(DIR, 'Default', 'Network'), { recursive: true });
  writeFileSync(path.join(DIR, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: '工作' } } } }));
  const db = new DatabaseSync(path.join(DIR, 'Default', 'Network', 'Cookies'));
  db.exec(`CREATE TABLE meta(key TEXT, value TEXT); INSERT INTO meta VALUES ('version', '24');
    CREATE TABLE cookies(host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER);`);
  const ins = db.prepare('INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const future = chromeTime(new Date(Date.now() + 30 * 86400_000));
  ins.run('.example.com', 'session', '', enc('.example.com', 'abc123'), '/', future, 1, 1, 1);
  ins.run('app.example.com', 'pref', '', enc('app.example.com', 'dark'), '/', 0, 0, 0, 0);
  ins.run('app.example.com', '__Host-auth', '', enc('app.example.com', 'tok999'), '/', future, 1, 1, 1);
  ins.run('.example.com', 'old', '', enc('.example.com', 'expired'), '/', chromeTime(new Date(Date.now() - 86400_000)), 0, 0, 1);
  ins.run('.other.org', 'x', '', enc('.other.org', 'y'), '/', future, 1, 0, 1);
  ins.run('www.bbc.co.uk', 'z', '', enc('www.bbc.co.uk', 'w'), '/', future, 1, 0, 1);
  db.close();
}

describe('从本机浏览器导入登录状态', () => {
  let owner: Client, member: Client;
  before(async () => {
    makeChrome();
    const t = await newTeam('导入登录');
    owner = t.c;
    member = await addMember(owner, t.teamId, `m${Date.now()}@test.local`);
  });

  it('站点：合并子域名，认识 co.uk 这类后缀', () => {
    assert.equal(siteOf('.example.com'), 'example.com');
    assert.equal(siteOf('app.example.com'), 'example.com');
    assert.equal(siteOf('www.bbc.co.uk'), 'bbc.co.uk');
    assert.equal(siteOf('localhost'), 'localhost');
  });

  it('列出浏览器、用户资料和网站（只看域名）', async () => {
    const ps = await owner.ok<any[]>('GET', '/api/chrome-import/profiles');
    const chrome = ps.find((p) => p.id === 'chrome');
    assert.deepEqual(chrome.profiles, [{ id: 'Default', name: '工作' }]);
    const sites = await owner.ok<any[]>('POST', '/api/chrome-import/sites', { browser: 'chrome', profile: 'Default' });
    assert.deepEqual(sites.map((s) => s.site), ['example.com', 'other.org', 'bbc.co.uk']);
    assert.equal(sites[0].cookies, 4);
  });

  it('区分 domain cookie 与 host-only / __Host- cookie', async () => {
    const { cookies, skipped } = await readCookies('chrome', 'Default', ['example.com']);
    assert.equal(skipped, 0);
    assert.equal(cookies.length, 3);
    const domainCookie = cookies.find((c) => c.name === 'session')!;
    assert.equal(domainCookie.domain, '.example.com');
    assert.equal(domainCookie.url, undefined);
    const hostCookie = cookies.find((c) => c.name === '__Host-auth')!;
    assert.equal(hostCookie.url, 'https://app.example.com/');
    assert.equal(hostCookie.domain, undefined);
    assert.equal(hostCookie.path, undefined);
    assert.equal(hostCookie.secure, true);
    const prefCookie = cookies.find((c) => c.name === 'pref')!;
    assert.equal(prefCookie.url, 'https://app.example.com/');
    assert.equal(prefCookie.domain, undefined);
  });

  it('只导入选中的网站，跳过已过期的；写进云电脑浏览器', async () => {
    const r = await owner.ok<any>('POST', '/api/chrome-import', { browser: 'chrome', profile: 'Default', sites: ['example.com'] });
    assert.equal(r.added, 3);
    assert.equal(r.failed, 0);
    const logs = await owner.ok<any>('GET', '/api/audit?limit=20');
    const log = (logs.items ?? logs).find((l: any) => l.action === 'browser.cookies.import');
    assert.deepEqual(log.detail.sites, ['example.com']);
    assert.ok(!JSON.stringify(log).includes('abc123'), '审计里不能有 cookie 的值');
  });

  it('非管理员不能用；路径不能乱传', async () => {
    assert.equal((await member.req('GET', '/api/chrome-import/profiles')).status, 403);
    assert.equal((await owner.req('POST', '/api/chrome-import/sites', { browser: 'chrome', profile: '../../etc' })).status, 400);
    assert.equal((await owner.req('POST', '/api/chrome-import/sites', { browser: 'safari', profile: 'Default' })).status, 400);
  });
});
