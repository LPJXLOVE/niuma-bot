import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { before, describe, it } from 'node:test';
import { textFromAttributed } from '../src/lib/imessage-text.js';
import { Client, mockBot, newTeam, sleep } from './helpers.js';

const DB = path.join(os.tmpdir(), 'openbot-test-chat.db');
const OUT = path.join(os.tmpdir(), 'openbot-test-imessage-out.jsonl');
const ME = '+8613800000000';

/** 新版系统里正文存在 attributedBody：NSString + 长度 + UTF-8 */
function attributed(text: string) {
  const t = Buffer.from(text);
  return Buffer.concat([Buffer.from('\x04\x0bstreamtyped\x81\xe8\x03\x84\x01@\x84\x84\x84\x12NSAttributedString\x00\x84\x84\x08NSObject\x00\x85\x92\x84\x84\x84\x08NSString\x01\x94\x84\x01+', 'latin1'), Buffer.from([t.length]), t, Buffer.from('\x86\x84\x02iI', 'latin1')]);
}
let db: DatabaseSync;
function incoming(handle: string, text: string, opts: { attributedOnly?: boolean; fromMe?: boolean } = {}) {
  let h = db.prepare('SELECT ROWID AS id FROM handle WHERE id = ?').get(handle) as any;
  if (!h) {
    db.prepare('INSERT INTO handle (id) VALUES (?)').run(handle);
    h = db.prepare('SELECT ROWID AS id FROM handle WHERE id = ?').get(handle);
  }
  db.prepare('INSERT INTO message (text, attributedBody, is_from_me, handle_id, cache_roomnames) VALUES (?, ?, ?, ?, NULL)').run(opts.attributedOnly ? null : text, opts.attributedOnly ? attributed(text) : null, opts.fromMe ? 1 : 0, h.id);
}
const sent = () => (existsSync(OUT) ? readFileSync(OUT, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { handle: string; text: string }) : []);
/** 等一条匹配的消息：只看第 since 条之后发出的（之前的消息里可能也有同样的字） */
async function waitSent(re: RegExp, since = 0, ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const m = sent().slice(since).find((x) => re.test(x.text));
    if (m) return m;
    await sleep(200);
  }
  throw new Error(`没有等到：${re}`);
}

describe('iMessage', () => {
  let c: Client;
  before(async () => {
    rmSync(DB, { force: true });
    writeFileSync(OUT, '');
    db = new DatabaseSync(DB);
    db.exec(`CREATE TABLE handle (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT);
      CREATE TABLE message (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT, attributedBody BLOB, is_from_me INTEGER, handle_id INTEGER, cache_roomnames TEXT);`);
    incoming('+1 555 0000', '很早以前的消息');
    ({ c } = await newTeam('iMessage'));
    await mockBot(c, { approvalMode: 'ask' });
    await sleep(1200); // worker 记下起点
  });

  it('取出新版系统的消息正文', () => {
    assert.equal(textFromAttributed(attributed('你好 hello')), '你好 hello');
    assert.equal(textFromAttributed(null), '');
  });

  it('开启后能读到数据库；绑定码要先开启', async () => {
    assert.equal((await c.req('POST', '/api/imessage/link-code')).status, 400);
    await c.ok('PUT', '/api/imessage', { enabled: true });
    const s = await c.ok<any>('GET', '/api/imessage');
    assert.equal(s.readable, true);
  });

  it('从手机发绑定码完成绑定；陌生号码不理会；以前的消息不处理', async () => {
    const { code } = await c.ok<any>('POST', '/api/imessage/link-code');
    const n = sent().length;
    incoming('+86 138-0000-0000', `link ${code}`);
    const m = await waitSent(/已绑定/, n);
    assert.equal(m.handle, ME);
    incoming('+1 999 9999', '你是谁');
    await sleep(1500);
    assert.ok(!sent().some((x) => x.handle !== ME), '不回复陌生人');
    const s = await c.ok<any>('GET', '/api/imessage');
    assert.deepEqual(s.links.map((l: any) => l.handle), [ME]);
  });

  it('发消息：交给 Bot，结果发回手机（新版格式的消息也能读）', async () => {
    const n = sent().length;
    incoming(ME, '早上好', { attributedOnly: true });
    await waitSent(/收到：早上好/, n);
  });

  it('审批：手机上收到请求，回复「允许」后继续', async () => {
    let n = sent().length;
    incoming(ME, '运行命令');
    await waitSent(/^🛡️[\s\S]*回复「允许」或「拒绝」/, n);
    n = sent().length;
    incoming(ME, '允许');
    await waitSent(/已允许/, n);
    // 最终结果（带 Bot 的署名；审批请求里也有命令原文，所以只认结果）
    await waitSent(/hello from sandbox[\s\S]*— 助理/, n, 60_000);
  });

  it('自己发出去的消息不处理', async () => {
    const before = sent().length;
    incoming(ME, '新对话', { fromMe: true });
    await sleep(1500);
    assert.equal(sent().length, before);
  });
});
