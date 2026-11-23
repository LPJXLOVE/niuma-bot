import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { chat, Client, lastToolOutput, mockBot, newTeam, waitRun } from './helpers.js';

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>浏览器测试页</title>
<style>#menu .item{display:none}#menu:hover .item{display:block}#drop{width:120px;height:60px;border:1px dashed #999}canvas{border:1px solid #000}</style></head><body>
<h1>浏览器测试</h1>
<label>水果 <select id="fruit"><option>苹果</option><option>香蕉</option><option>橙子</option></select></label>
<div id="menu" role="button" aria-label="悬停菜单">悬停这里<div class="item">隐藏菜单项</div></div>
<button onclick="confirm('确定删除吗？') && (document.getElementById('st').textContent='已确认删除')">删除</button>
<input type="file" id="f" onchange="document.getElementById('st').textContent='已选择 '+this.files[0].name">
<label>横封面<input type="file" id="cover" accept="image/*" hidden onchange="document.getElementById('st').textContent='封面已选择 '+this.files[0].name"></label>
<button onclick="document.getElementById('cover').click()">上传封面</button>
<div id="drag" draggable="true" role="button" aria-label="拖我" ondragstart="event.dataTransfer.setData('text','x')">拖我</div>
<div id="drop" role="button" aria-label="放这里" ondragover="event.preventDefault()" ondrop="event.preventDefault();document.getElementById('st').textContent='已放下'">放这里</div>
<canvas id="cv" width="200" height="100" onclick="document.getElementById('st').textContent='画布点击 '+event.offsetX+','+event.offsetY"></canvas>
<a href="data:text/plain;charset=utf-8,hello%20download" download="hello.txt">下载文件</a>
<a href="file:///workspace/t/second.html" target="_blank">新标签页打开</a>
<button onclick="setTimeout(()=>document.getElementById('st').textContent='加载完成',1200)">异步加载</button>
<table><tr><th>项目</th><th>进度</th></tr><tr><td>Niuma Bot</td><td>90%</td></tr><tr><td>文档</td><td>60%</td></tr></table>
<iframe srcdoc="<button onclick=&quot;document.body.insertAdjacentHTML('beforeend','<p>iframe 已点击</p>')&quot;>框内按钮</button>" width="300" height="80"></iframe>
<p id="st">初始状态</p>
</body></html>`;

describe('浏览器操作能力', () => {
  let c: Client, bot: string, conv: string | undefined;
  /** 让 Bot 调一次工具，返回工具输出 */
  const call = async (tool: string, args: unknown = {}) => {
    const r = await chat(c, bot, `调用工具 ${tool} ${JSON.stringify(args)}`, conv);
    conv = r.conversationId;
    const d = await waitRun(c, conv);
    const out = lastToolOutput(d);
    if (out && typeof out === 'object' && 'error' in out) throw new Error(`${tool} 失败：${JSON.stringify(out)}`);
    return out;
  };
  const refOf = (snap: any, pattern: RegExp) => {
    const line = String(snap.interactiveElements).split('\n').find((l) => pattern.test(l));
    assert.ok(line, `找不到元素 ${pattern}：\n${snap.interactiveElements}`);
    return line!.match(/^\[([\d.]+)\]/)![1];
  };

  before(async () => {
    ({ c } = await newTeam('浏览器测试'));
    bot = (await mockBot(c, { approvalMode: 'auto' })).id;
    await call('write_file', { path: '/workspace/t/test.html', content: PAGE });
    await call('write_file', { path: '/workspace/t/second.html', content: '<!doctype html><meta charset="utf-8"><title>第二页</title><p>这里是第二页</p>' });
    await call('write_file', { path: '/workspace/t/upload.txt', content: 'upload me' });
  });

  it('打开页面：列出元素、下拉选项和 iframe 里的元素', async () => {
    const s = await call('browser_navigate', { url: 'file:///workspace/t/test.html' });
    assert.equal(s.title, '浏览器测试页');
    assert.match(s.interactiveElements, /select .*选项: \*苹果 \| 香蕉 \| 橙子/);
    assert.match(s.interactiveElements, /\[1\.1\] button "框内按钮"/);
    assert.match(s.interactiveElements, /input\[file\].*\[文件上传\]/);
  });

  it('视觉快照：模型看不到图片时（OpenAI 兼容接口）只给文字，不把截图转成一大串文字', async () => {
    const out = await call('browser_snapshot', { visual: true });
    assert.equal(typeof out, 'object');
    assert.ok(!Array.isArray(out), '不应该是带图片的多段内容');
    assert.match(out.note, /看不到图片/);
    assert.equal(out.base64, undefined);
    assert.match(out.interactiveElements, /select/);
  });

  it('下拉选择', async () => {
    const s0 = await call('browser_snapshot');
    const s = await call('browser_select', { ref: refOf(s0, /select/), values: ['香蕉'] });
    assert.match(s.interactiveElements, /选项: 苹果 \| \*香蕉/);
  });

  it('悬停展开菜单', async () => {
    const s0 = await call('browser_snapshot');
    assert.doesNotMatch(s0.text, /隐藏菜单项/);
    const s = await call('browser_hover', { ref: refOf(s0, /悬停菜单/) });
    assert.match(s.text, /隐藏菜单项/);
  });

  it('点击 iframe 里的按钮', async () => {
    const s = await call('browser_click', { ref: '1.1' });
    assert.match(s.text, /iframe 已点击/);
  });

  it('确认弹窗自动接受，并告诉模型弹窗内容', async () => {
    const s0 = await call('browser_snapshot');
    const s = await call('browser_click', { ref: refOf(s0, /button "删除"/) });
    assert.match(s.dialog, /confirm：确定删除吗？/);
    assert.match(s.text, /已确认删除/);
  });

  it('上传云电脑里的文件', async () => {
    const s0 = await call('browser_snapshot');
    const s = await call('browser_upload', { ref: refOf(s0, /\[文件上传\]/), paths: ['/workspace/t/upload.txt'] });
    assert.match(s.text, /已选择 upload\.txt/);
  });

  it('隐藏封面输入框可被快照发现并上传', async () => {
    const s0 = await call('browser_snapshot');
    const s = await call('browser_upload', { ref: refOf(s0, /input\[file\].*横封面.*\[隐藏上传框\]/), paths: ['/workspace/t/upload.txt'] });
    assert.match(s.text, /封面已选择 upload\.txt/);
  });

  it('可通过上传按钮的文件选择器上传封面', async () => {
    const s0 = await call('browser_snapshot');
    const s = await call('browser_upload', { ref: refOf(s0, /button "上传封面"/), paths: ['/workspace/t/upload.txt'] });
    assert.match(s.text, /封面已选择 upload\.txt/);
  });

  it('拖拽', async () => {
    const s0 = await call('browser_snapshot');
    const s = await call('browser_drag', { from: refOf(s0, /"拖我"/), to: refOf(s0, /"放这里"/) });
    assert.match(s.text, /已放下/);
  });

  it('按坐标点击画布', async () => {
    const box = await call('browser_snapshot', { visual: true });
    void box;
    // 画布在页面上的位置：通过提取数据拿不到坐标，这里点击后检查是否命中画布
    const tryPoints = [[60, 330], [80, 300], [60, 360], [100, 280]];
    let hit = '';
    for (const [x, y] of tryPoints) {
      const s = await call('browser_click_xy', { x, y });
      const m = s.text.match(/画布点击 (\d+),(\d+)/);
      if (m) { hit = m[0]; break; }
    }
    assert.ok(hit, '应该点中画布');
  });

  it('下载文件到 /workspace/downloads，并登记为成果', async () => {
    const s0 = await call('browser_snapshot');
    const d = await call('browser_download', { ref: refOf(s0, /下载文件/) });
    assert.equal(d.path, '/workspace/downloads/hello.txt');
    assert.equal(d.size, 14);
    const files = await c.ok('GET', '/api/artifacts?kind=file');
    assert.ok(files.some((f: any) => f.path === '/workspace/downloads/hello.txt'));
  });

  it('把表格提取成 Markdown', async () => {
    const out = await call('browser_extract');
    assert.equal(out.tables[0], '| 项目 | 进度 |\n| --- | --- |\n| Niuma Bot | 90% |\n| 文档 | 60% |');
  });

  it('等待异步出现的文字', async () => {
    const s0 = await call('browser_snapshot');
    await call('browser_click', { ref: refOf(s0, /异步加载/) });
    const s = await call('browser_wait', { text: '加载完成', ms: 10000 });
    assert.match(s.text, /加载完成/);
  });

  it('点链接打开新标签页时自动切过去；可以切换和关闭标签页', async () => {
    const s0 = await call('browser_snapshot');
    const s = await call('browser_click', { ref: refOf(s0, /新标签页打开/) });
    assert.equal(s.title, '第二页');
    assert.equal(s.tabs.length, 2);
    assert.match(s.tabs[1], /^▶ \[1\]/);
    const back = await call('browser_tabs', { op: 'switch', index: 0 });
    assert.equal(back.title, '浏览器测试页');
    const closed = await call('browser_tabs', { op: 'close', index: 1 });
    assert.equal(closed.tabs, undefined, '只剩一个标签页');
  });

  it('这些操作在“先征求同意”模式下需要审批，只读操作不需要', async () => {
    await c.ok('PATCH', `/api/bots/${bot}`, { approvalMode: 'ask', alwaysAllow: [] });
    const r = await chat(c, bot, '调用工具 browser_extract {}', conv);
    const d = await waitRun(c, r.conversationId);
    assert.equal(d.pendingApprovals.length, 0);
    const r2 = await chat(c, bot, '调用工具 browser_click_xy {"x":1,"y":1}', conv);
    const d2 = await waitRun(c, r2.conversationId, 'approval');
    assert.equal(d2.pendingApprovals[0].toolName, 'browser_click_xy');
    await c.ok('POST', `/api/runs/${r2.runId}/cancel`);
    await waitRun(c, r2.conversationId);
  });
});

describe('每个 Bot 有自己的标签页', () => {
  it('两个 Bot 同时上网互不干扰', async () => {
    const { c } = await newTeam('多 Bot 浏览器');
    const a = (await mockBot(c, { approvalMode: 'auto', name: '甲' })).id;
    const b = (await mockBot(c, { approvalMode: 'auto', name: '乙' })).id;
    const convs: Record<string, string | undefined> = {};
    const call = async (bot: string, tool: string, args: unknown = {}) => {
      const r = await chat(c, bot, `调用工具 ${tool} ${JSON.stringify(args)}`, convs[bot]);
      convs[bot] = r.conversationId;
      return lastToolOutput(await waitRun(c, r.conversationId));
    };
    await call(a, 'write_file', { path: '/workspace/t/a.html', content: '<!doctype html><meta charset="utf-8"><title>甲的页面</title><p>甲</p>' });
    await call(a, 'write_file', { path: '/workspace/t/b.html', content: '<!doctype html><meta charset="utf-8"><title>乙的页面</title><p>乙</p>' });
    // 两个 Bot 同时打开不同页面
    const [sa, sb] = await Promise.all([call(a, 'browser_navigate', { url: 'file:///workspace/t/a.html' }), call(b, 'browser_navigate', { url: 'file:///workspace/t/b.html' })]);
    assert.equal(sa.title, '甲的页面');
    assert.equal(sb.title, '乙的页面');
    // 乙打开页面之后，甲看到的还是自己的页面
    assert.equal((await call(a, 'browser_snapshot')).title, '甲的页面');
    assert.equal((await call(b, 'browser_snapshot')).title, '乙的页面');
    // 标签页列表只有自己的
    assert.equal((await call(a, 'browser_snapshot')).tabs, undefined);
  });
});
