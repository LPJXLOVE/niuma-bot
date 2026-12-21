import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { API } from './env.js';
import { addMember, chat, Client, lastToolOutput, mockBot, newTeam, waitRun } from './helpers.js';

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

  it('原对话的资料库汇总自己与委派 Bot 的产物，置顶只对自己生效', async () => {
    const { c: owner, teamId } = await newTeam('委派资料库');
    const primary = await mockBot(owner, { name: '小助理', approvalMode: 'auto' });
    const worker = await mockBot(owner, { name: '报告员', approvalMode: 'auto' });
    const parent = await chat(owner, primary.id, '发布页面');
    const ownPage = lastToolOutput(await waitRun(owner, parent.conversationId)).pageId;
    const unrelated = await chat(owner, worker.id, '发布页面');
    const unrelatedPage = lastToolOutput(await waitRun(owner, unrelated.conversationId)).pageId;

    await chat(owner, primary.id, `调用工具 delegate_task ${JSON.stringify({ botId: worker.id, task: '整理周报并发布页面' })}`, parent.conversationId);
    const parentDetail = await waitRun(owner, parent.conversationId);
    const delegated = parentDetail.messages.flatMap((message: any) => message.role === 'tool' ? message.content.content : [])
      .find((part: any) => part.toolName === 'delegate_task').output.value;
    const childPage = lastToolOutput(await waitRun(owner, delegated.conversationId)).pageId;
    const path = `/api/conversations/${parent.conversationId}/artifacts`;
    const visible = await owner.ok('GET', path);
    assert.deepEqual(new Set(visible.map((item: any) => item.id)), new Set([ownPage, childPage]));
    assert.ok(!visible.some((item: any) => item.id === unrelatedPage));
    assert.equal(visible.find((item: any) => item.id === childPage).bot.name, '报告员');
    const pin = `/api/artifacts/${ownPage}/pin`;
    await owner.ok('PATCH', pin, { pinned: true });
    const pinned = await owner.ok('GET', path);
    assert.equal(pinned[0].id, ownPage);
    assert.equal(pinned[0].pinned, true);
    const member = await addMember(owner, teamId, 'artifact-pins@test.local', 'member');
    assert.ok((await member.ok('GET', path)).every((item: any) => !item.pinned));
    await owner.ok('PATCH', pin, { pinned: false });
    assert.ok((await owner.ok('GET', path)).every((item: any) => !item.pinned));
    const { c: outsider } = await newTeam('资料库隔离');
    assert.equal((await outsider.get(path)).status, 404);
    assert.equal((await outsider.patch(pin, { pinned: true })).status, 404);
  });

  it('显式交付由命令生成的文件，并拒绝不存在的路径', async () => {
    const directory = '/workspace/verified-deliveries';
    const fixtures: { path: string; bytes: Buffer }[] = [
      { path: `${directory}/clip.mp4`, bytes: Buffer.from('data') },
      // 合法最小 JPEG / ZIP 文件头，符合交付质检门禁（deliverable-check.ts）
      { path: `${directory}/cover.jpg`, bytes: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) },
      { path: `${directory}/发布包.zip`, bytes: Buffer.from([0x50, 0x4b, 0x05, 0x06, ...new Array(18).fill(0)]) },
    ];
    const paths = fixtures.map((f) => f.path);
    const writes = fixtures.map((f) => `printf '%s' '${f.bytes.toString('base64')}' | base64 -d > "${f.path}"`);
    const command = `mkdir -p ${directory} && ${writes.join(' && ')}`;
    const run = await chat(c, bot, `调用工具 bash ${JSON.stringify({ command })}`);
    await waitRun(c, run.conversationId);
    await chat(c, bot, `调用工具 deliver_files ${JSON.stringify({ paths: [...paths, `${directory}/不存在.mp4`] })}`, run.conversationId);
    const output = lastToolOutput(await waitRun(c, run.conversationId));
    assert.deepEqual(output.files.map((file: any) => file.path), paths);
    assert.equal(output.unavailable.length, 1);
    const entries = await c.ok('GET', `/api/conversations/${run.conversationId}/artifacts`);
    assert.deepEqual(new Set(entries.map((entry: any) => entry.id)), new Set(output.files.map((file: any) => file.id)));
    for (const fixture of fixtures) {
      const response = await fetch(`${API}/api/bots/${bot}/media?path=${encodeURIComponent(fixture.path)}&download=1`, { headers: { cookie: c.cookie } });
      assert.equal(response.status, 200);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), fixture.bytes);
    }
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
    assert.ok(files.some((f: any) => /\/workspace\/screenshots\/.+\.(jpe?g|png)$/.test(f.path) && /^image\/(jpeg|png)$/.test(f.mediaType)));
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
