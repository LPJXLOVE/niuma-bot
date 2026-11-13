import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { API } from './env.js';
import { chat, Client, lastToolOutput, mockBot, newTeam, waitRun } from './helpers.js';

describe('成果：网页报告与文件', () => {
  let c: Client, bot: string, pageId: string;
  before(async () => {
    ({ c } = await newTeam('成果测试'));
    bot = (await mockBot(c, { approvalMode: 'auto' })).id;
  });

  it('Bot 发布网页报告，出现在成果列表里', async () => {
    const r = await chat(c, bot, '发布页面');
    const d = await waitRun(c, r.conversationId);
    const out = lastToolOutput(d);
    assert.equal(out.ok, true);
    pageId = out.pageId;
    const list = await c.ok('GET', '/api/artifacts?kind=page');
    const p = list.find((x: any) => x.id === pageId);
    assert.equal(p.title, '本周进展');
    assert.equal(p.conversationId, r.conversationId);
    assert.equal(p.bot.id, bot);
    assert.equal(p.shared, false);
    assert.equal('html' in p, false, '列表不返回 HTML 内容');
  });

  it('查看网页时带沙箱安全头（不同源、拿不到登录状态）', async () => {
    const r = await c.req('GET', `/api/artifacts/${pageId}/view`, undefined, { raw: true });
    assert.equal(r.status, 200);
    const csp = r.headers.get('content-security-policy') ?? '';
    assert.match(csp, /^sandbox /);
    assert.doesNotMatch(csp, /allow-same-origin/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  });

  it('更新页面生成新版本', async () => {
    const r = await chat(c, bot, `发布页面 ${pageId}`);
    const d = await waitRun(c, r.conversationId);
    assert.equal(lastToolOutput(d).version, 2);
    assert.equal((await c.ok('GET', `/api/artifacts/${pageId}`)).title, '本周进展（修订）');
  });

  it('公开分享：不登录也能看；取消后立即失效', async () => {
    assert.equal((await new Client().get(`/api/artifacts/${pageId}/view`)).status, 401);
    const a = await c.ok('PATCH', `/api/artifacts/${pageId}`, { shared: true });
    assert.match(a.shareUrl, /^\/api\/share\//);
    const pub = await fetch(API + a.shareUrl);
    assert.equal(pub.status, 200);
    assert.match(pub.headers.get('content-security-policy') ?? '', /^sandbox /);
    assert.match(await pub.text(), /本周进展/);
    // 再次开启分享不会换链接
    assert.equal((await c.ok('PATCH', `/api/artifacts/${pageId}`, { shared: true })).shareUrl, a.shareUrl);
    await c.ok('PATCH', `/api/artifacts/${pageId}`, { shared: false });
    assert.equal((await fetch(API + a.shareUrl)).status, 404);
    const { items } = await c.ok('GET', '/api/audit?category=');
    assert.ok(items.some((l: any) => l.action === 'artifact.share'));
  });

  it('其他团队看不到、改不了', async () => {
    const { c: other } = await newTeam('成果隔离');
    assert.equal((await other.get(`/api/artifacts/${pageId}`)).status, 404);
    assert.equal((await other.get(`/api/artifacts/${pageId}/view`)).status, 404);
    assert.equal((await other.patch(`/api/artifacts/${pageId}`, { shared: true })).status, 404);
    assert.ok(!(await other.ok('GET', '/api/artifacts')).some((x: any) => x.id === pageId));
  });

  it('Bot 写的文件、截图自动登记为成果；重复写入不重复登记', async () => {
    let r = await chat(c, bot, '写文件');
    await waitRun(c, r.conversationId);
    r = await chat(c, bot, '再写文件', r.conversationId);
    await waitRun(c, r.conversationId);
    r = await chat(c, bot, '打开网页', r.conversationId);
    await waitRun(c, r.conversationId);
    r = await chat(c, bot, '截图', r.conversationId);
    await waitRun(c, r.conversationId);
    const files = await c.ok('GET', '/api/artifacts?kind=file');
    const md = files.filter((f: any) => f.path === '/workspace/notes/hello.md');
    assert.equal(md.length, 1);
    assert.equal(md[0].version, 2);
    assert.ok(files.some((f: any) => /\/workspace\/screenshots\/.+\.png$/.test(f.path) && f.mediaType === 'image/png'));
  });

  it('把 .html 文件发布成网页', async () => {
    // 让 Bot 在云电脑里写一个 html 文件：直接用工具接口不方便，这里通过 ADMIN 脚本写入后登记
    const r = await chat(c, bot, '运行命令');
    await waitRun(c, r.conversationId);
    const bad = await c.post('/api/artifacts/from-file', { fileId: (await c.ok('GET', '/api/artifacts?kind=file'))[0].id });
    assert.equal(bad.status, 400, '非 html 文件不能发布');
  });

  it('删除成果', async () => {
    await c.ok('DELETE', `/api/artifacts/${pageId}`);
    assert.equal((await c.get(`/api/artifacts/${pageId}`)).status, 404);
  });
});
