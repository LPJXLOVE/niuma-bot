import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { chat, Client, lastText, mockBot, newTeam, waitRun } from './helpers.js';

// 1x1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

describe('多媒体与附件', () => {
  let c: Client, bot: string;
  before(async () => {
    ({ c } = await newTeam('多媒体测试'));
    bot = (await mockBot(c, { approvalMode: 'auto' })).id;
  });

  it('上传附件并下载', async () => {
    const fd = new FormData();
    fd.append('file', new Blob([PNG], { type: 'image/png' }), 'dot.png');
    const [u] = await c.ok('POST', '/api/uploads', fd);
    const r = await c.req('GET', `/api/uploads/${u.id}/dot.png`, undefined, { raw: true });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'image/png');
  });

  it('图片作为多模态输入交给模型，文件复制到云电脑', async () => {
    const fd = new FormData();
    fd.append('file', new Blob([PNG], { type: 'image/png' }), 'dot.png');
    fd.append('file', new Blob(['# notes'], { type: 'text/markdown' }), 'notes.md');
    const atts = await c.ok('POST', '/api/uploads', fd);
    const r = await chat(c, bot, '看图', undefined, atts);
    const d = await waitRun(c, r.conversationId);
    assert.equal(lastText(d), '我收到了 1 张图片。');
    const files = await c.ok('GET', `/api/workspace/files?path=/workspace/uploads/${atts[1].id}`);
    assert.deepEqual(files.items.map((i: any) => i.name), ['notes.md']);
  });

  it('截图可以通过媒体接口访问，支持 Range', async () => {
    const r = await chat(c, bot, '打开网页');
    await waitRun(c, r.conversationId);
    const d = await waitRun(c, (await chat(c, bot, '截图', r.conversationId)).conversationId);
    const path = lastText(d).match(/(\/workspace\/screenshots\/[^`]+\.(?:jpe?g|png))/)?.[1];
    assert.ok(path, lastText(d));
    const full = await c.req('GET', `/api/bots/${bot}/media?path=${encodeURIComponent(path!)}`, undefined, { raw: true });
    assert.equal(full.status, 200);
    assert.match(full.headers.get('content-type') ?? '', /^image\/(jpeg|png)$/);
    const part = await c.req('GET', `/api/bots/${bot}/media?path=${encodeURIComponent(path!)}`, undefined, { raw: true, headers: { range: 'bytes=0-99' } });
    assert.equal(part.status, 206);
  });

  it('只能读取云电脑 /workspace 里的文件', async () => {
    for (const p of ['/etc/passwd', '/workspace/../etc/passwd']) {
      assert.equal((await c.req('GET', `/api/bots/${bot}/media?path=${encodeURIComponent(p)}`, undefined, { raw: true })).status, 403, p);
    }
  });

  it('本机 Agent 的 Bot 只能读取自己的工作目录', async () => {
    const agent = await c.ok('POST', '/api/bots', { name: 'Codex', engine: 'codex' });
    const r = await c.req('GET', `/api/bots/${agent.id}/media?path=${encodeURIComponent('../../../../.env')}`, undefined, { raw: true });
    assert.equal(r.status, 403);
  });

  it('委派回来的文件：同一团队里另一个本机 Agent 目录下的文件，在任何 Bot 的对话里都能打开；别的团队不行', async () => {
    const { defaultAgentCwd } = await import('../src/lib/paths.js');
    const { mkdirSync, writeFileSync, rmSync } = await import('node:fs');
    const path = (await import('node:path')).default;
    const assistant = await c.ok('POST', '/api/bots', { name: '助理', engine: 'codex' });
    const writer = await c.ok('POST', '/api/bots', { name: '写手', engine: 'codex' });
    const modelBot = (await mockBot(c)).id;
    const dir = defaultAgentCwd(writer.id);
    mkdirSync(path.join(dir, 'out'), { recursive: true });
    const file = path.join(dir, 'out', 'cover.png');
    writeFileSync(file, PNG);
    try {
      for (const via of [writer.id, assistant.id, modelBot]) {
        const r = await c.req('GET', `/api/bots/${via}/media?path=${encodeURIComponent(file)}`, undefined, { raw: true });
        assert.equal(r.status, 200, via);
      }
      // 跳出目录、团队外：不行
      const escape = await c.req('GET', `/api/bots/${assistant.id}/media?path=${encodeURIComponent(path.join(dir, '..', '..', '..', '.env'))}`, undefined, { raw: true });
      assert.equal(escape.status, 403);
      const { c: other } = await newTeam('别的团队-文件');
      const outsider = await other.ok('POST', '/api/bots', { name: '外人', engine: 'codex' });
      const r = await other.req('GET', `/api/bots/${outsider.id}/media?path=${encodeURIComponent(file)}`, undefined, { raw: true });
      assert.equal(r.status, 403);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
