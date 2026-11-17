import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { API } from './env.js';
import { chat, Client, lastToolOutput, mockBot, newTeam, waitRun } from './helpers.js';

const SRC = `import { Page, Stat } from '@openbot/canvas';\nexport default function App() { return <Page title="销售"><Stat label="总销量" value={300} /></Page>; }`;

describe('Canvas：React 页面', () => {
  let c: Client, bot: string, conversationId: string, pageId: string;
  const text = async (path: string) => (await fetch(`${API}${path}`, { headers: { cookie: c.cookie } })).text();
  const call = async (tool: string, args: unknown) => {
    const r = await chat(c, bot, `调用工具 ${tool} ${JSON.stringify(args)}`, conversationId);
    conversationId = r.conversationId;
    return lastToolOutput(await waitRun(c, conversationId));
  };
  before(async () => {
    ({ c } = await newTeam('Canvas 测试'));
    bot = (await mockBot(c, { approvalMode: 'auto' })).id;
  });

  it('发布：成果列表标记为 Canvas，查看页带运行时和源码，运行时不需要登录', async () => {
    const out = await call('canvas_write', { title: '销售看板', source: SRC });
    assert.equal(out.ok, true);
    assert.equal(out.canvas, true);
    pageId = out.pageId;
    const list = await c.ok('GET', '/api/artifacts?kind=page');
    const a = list.find((x: any) => x.id === pageId);
    assert.equal(a.canvas, true);
    assert.equal('source' in a, false, '列表不返回源码');
    const html = await text(`/api/artifacts/${pageId}/view`);
    const m = html.match(/src="(\/api\/share\/runtime\/canvas-[0-9a-f]+\.js)"/);
    assert.ok(m, '外壳引用运行时');
    assert.ok(html.includes('id="oc-source"') && html.includes('@openbot/canvas'));
    const rt = await fetch(`${API}${m![1]}`);
    assert.equal(rt.status, 200, '沙箱里没有登录状态，运行时必须公开');
    assert.match(rt.headers.get('content-type') ?? '', /javascript/);
    assert.equal((await fetch(`${API}/api/share/runtime/canvas-deadbeef.js`)).status, 404);
  });

  it('源码里的 </script> 不能逃出外壳', async () => {
    const out = await call('canvas_write', { title: '转义', source: `export default function App() { return <pre>{"</script><script>alert(1)</script>"}</pre>; }` });
    assert.equal(out.ok, true);
    const html = await text(`/api/artifacts/${out.pageId}/view`);
    assert.equal(html.split('</script>').length - 1, 2, '只有外壳自己的两个 script 结束标签');
  });

  it('发布前校验：语法错误、不支持的导入、缺少默认导出都会退回给 Bot，不产生页面', async () => {
    const before = (await c.ok('GET', '/api/artifacts?kind=page')).length;
    const bad = await call('canvas_write', { title: 'x', source: `export default function App() { return <div> }` });
    assert.match(bad.error, /语法错误/);
    const imp = await call('canvas_write', { title: 'x', source: `import _ from 'lodash';\nexport default function App() { return <div/>; }` });
    assert.match(imp.error, /不支持导入「lodash」/);
    const noDefault = await call('canvas_write', { title: 'x', source: `export function App() { return <div/>; }` });
    assert.match(noDefault.error, /export default/);
    assert.equal((await c.ok('GET', '/api/artifacts?kind=page')).length, before);
  });

  it('修改：canvas_edit 局部替换生成新版本；找不到或不唯一时报错且不保存', async () => {
    const ok = await call('canvas_edit', { pageId, edits: [{ old: 'value={300}', new: 'value={999}' }] });
    assert.equal(ok.ok, true);
    assert.equal(ok.version, 2);
    const missing = await call('canvas_edit', { pageId, edits: [{ old: '不存在的文本', new: 'x' }] });
    assert.match(missing.error, /找不到/);
    const ambiguous = await call('canvas_edit', { pageId, edits: [{ old: 'Page', new: 'Box' }] });
    assert.match(ambiguous.error, /出现了/);
    const broken = await call('canvas_edit', { pageId, edits: [{ old: '<Stat', new: '<Stat <' }] });
    assert.match(broken.error, /没有保存/);
    const read = await call('canvas_read', { pageId });
    assert.equal(read.version, 2);
    assert.ok(read.source.includes('value={999}'));
    assert.equal(read.versions.length, 2);
  });

  it('历史版本：列出、查看旧版本、恢复成新版本，别的团队看不到', async () => {
    const versions = await c.ok('GET', `/api/artifacts/${pageId}/versions`);
    assert.deepEqual(versions.map((v: any) => v.version), [2, 1]);
    const old = await text(`/api/artifacts/${pageId}/versions/1/view`);
    assert.ok(old.includes('value={300}'));
    const restored = await c.ok('POST', `/api/artifacts/${pageId}/restore`, { version: 1 });
    assert.equal(restored.version, 3);
    const after = await c.ok('GET', `/api/artifacts/${pageId}/versions`);
    assert.equal(after[0].author, 'user');
    assert.match(after[0].note, /恢复到第 1 版/);
    const read = await call('canvas_read', { pageId });
    assert.ok(read.source.includes('value={300}'));
    const { c: outsider } = await newTeam('Canvas 隔离');
    assert.equal((await outsider.get(`/api/artifacts/${pageId}/versions`)).status, 404);
    assert.equal((await outsider.post(`/api/artifacts/${pageId}/restore`, { version: 1 })).status, 404);
  });

  it('普通网页也有历史版本；老页面更新时补上原来的那一版', async () => {
    const r = await chat(c, bot, '发布页面');
    const first = lastToolOutput(await waitRun(c, r.conversationId));
    await chat(c, bot, `发布页面 ${first.pageId}`, r.conversationId);
    await waitRun(c, r.conversationId);
    const versions = await c.ok('GET', `/api/artifacts/${first.pageId}/versions`);
    assert.deepEqual(versions.map((v: any) => v.version), [2, 1]);
  });
});
