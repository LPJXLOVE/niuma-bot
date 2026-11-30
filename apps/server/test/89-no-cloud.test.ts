/**
 * 没有云电脑时模型 Bot 照样能用：附件、读写文件、预览下载、「Bot 的文件」页都落在本机工作目录。
 * 只在没有云电脑的环境里跑：TEST_SANDBOX_IMAGE=openbot-missing:none npm test -- test/89-no-cloud.test.ts
 */
import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { API } from './env.js';
import { chat, Client, lastText, mockBot, newTeam, waitRun } from './helpers.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const toolCalls = (d: any) =>
  d.messages.filter((m: any) => m.role === 'assistant' && Array.isArray(m.content.content)).flatMap((m: any) => m.content.content.filter((p: any) => p.type === 'tool-call').map((p: any) => p.toolName));

describe('没有云电脑', () => {
  let c: Client, bot: string, skip = false;
  before(async () => {
    ({ c } = await newTeam('没有云电脑'));
    skip = (await c.ok('GET', '/api/sandbox/status')).ready;
    bot = (await mockBot(c, { approvalMode: 'auto' })).id;
  });

  it('发附件不会让运行失败；图片照常交给模型，文件放进本机工作目录', async (t) => {
    if (skip) return t.skip('云电脑可用，这个测试只在没有云电脑时跑');
    const fd = new FormData();
    fd.append('file', new Blob([PNG], { type: 'image/png' }), 'dot.png');
    fd.append('file', new Blob(['# 会议纪要'], { type: 'text/markdown' }), 'notes.md');
    const atts = await c.ok('POST', '/api/uploads', fd);
    const r = await chat(c, bot, '看图', undefined, atts);
    const d = await waitRun(c, r.conversationId);
    assert.equal(lastText(d), '我收到了 1 张图片。');

    // 「Bot 的文件」页：根目录列 Bot，往下是它的本机工作目录
    const root = await c.ok('GET', '/api/workspace/files?path=/');
    assert.equal(root.local, true);
    const me = root.items.find((i: any) => i.name === bot);
    assert.ok(me, JSON.stringify(root.items));
    assert.equal(me.label, '助理');
    const dir = await c.ok('GET', `/api/workspace/files?path=${encodeURIComponent(`/${bot}/uploads/${atts[1].id}`)}`);
    assert.deepEqual(dir.items.map((i: any) => i.name), ['notes.md']);
    const file = await c.ok('GET', `/api/workspace/file?path=${encodeURIComponent(`/${bot}/uploads/${atts[1].id}/notes.md`)}`);
    assert.match(file.content, /会议纪要/);
  });

  it('提示词说明本机工作环境；macOS 上命令在本机工作目录里执行（系统沙箱），其他系统不提供', async (t) => {
    if (skip) return t.skip('云电脑可用');
    const echo = await waitRun(c, (await chat(c, bot, '回显系统提示')).conversationId);
    assert.match(lastText(echo), /现在没有云电脑/);
    const d = await waitRun(c, (await chat(c, bot, '运行命令')).conversationId);
    assert.doesNotMatch(lastText(d), /Docker/);
    if (process.platform !== 'darwin') {
      assert.ok(!toolCalls(d).includes('bash'), JSON.stringify(toolCalls(d)));
      return;
    }
    assert.match(lastText(echo), /可以用 bash 执行命令/);
    assert.deepEqual(toolCalls(d), ['bash']);
    const out = [...d.messages].reverse().find((m: any) => m.role === 'tool')?.content.content[0].output?.value;
    assert.equal(out?.exitCode, 0, JSON.stringify(out));
    assert.match(out.stdout, /hello from sandbox/);
    assert.match(out.stdout, /Darwin/);
    assert.match(out.stdout, new RegExp(`/agents/${bot}\\b`));
  });

  it('写文件落在本机工作目录，可以预览下载，并登记到成果', async (t) => {
    if (skip) return t.skip('云电脑可用');
    const r = await chat(c, bot, '写文件');
    const d = await waitRun(c, r.conversationId);
    assert.deepEqual(toolCalls(d), ['write_file']);
    const out = [...d.messages].reverse().find((m: any) => m.role === 'tool')?.content.content[0].output?.value;
    assert.ok(out?.path && !out.path.startsWith('/workspace/') && out.path.endsWith('/notes/hello.md'), JSON.stringify(out));

    for (const p of ['/workspace/notes/hello.md', out.path]) {
      const res = await fetch(`${API}/api/bots/${bot}/media?path=${encodeURIComponent(p)}`, { headers: { cookie: (c as any).cookie } });
      assert.equal(res.status, 200, p);
      assert.match(await res.text(), /由 Niuma Bot 写入/);
    }
    // 不能借映射读到工作目录外面
    const bad = await c.req('GET', `/api/bots/${bot}/media?path=${encodeURIComponent('/workspace/../../../etc/passwd')}`, undefined, { raw: true });
    assert.notEqual(bad.status, 200);

    const arts = await c.ok('GET', `/api/artifacts?botId=${bot}&kind=file`);
    assert.ok(arts.some((a: any) => a.path === out.path), JSON.stringify(arts.map((a: any) => a.path)));
  });
});
