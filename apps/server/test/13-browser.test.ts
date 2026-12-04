import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { chat, Client, lastToolOutput, mockBot, newTeam, waitRun } from './helpers.js';

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>浏览器测试页</title>
<style>#menu .item{display:none}#menu:hover .item{display:block}#drop{width:120px;height:60px;border:1px dashed #999}canvas{border:1px solid #000}</style></head><body>
<h1>浏览器测试</h1>
<label>水果 <select id="fruit"><option>苹果</option><option>香蕉</option><option>橙子</option></select></label>
<div id="menu" role="button" aria-label="悬停菜单">悬停这里<div class="item">隐藏菜单项</div></div>
<button onclick="confirm('确定删除吗？') && (document.getElementById('st').textContent='已确认删除')">删除</button>
<button onclick="document.getElementById('st').textContent='稿件已发布'">发布测试稿</button>
<input type="file" id="f" onchange="document.getElementById('st').textContent='已选择 '+this.files[0].name">
<label>横封面<input type="file" id="cover" accept="image/*" hidden onchange="document.getElementById('st').textContent='封面已选择 '+this.files[0].name"></label>
<button onclick="document.getElementById('cover').click()">上传封面</button>
<div id="drag" draggable="true" role="button" aria-label="拖我" ondragstart="event.dataTransfer.setData('text','x')">拖我</div>
<div id="drop" role="button" aria-label="放这里" ondragover="event.preventDefault()" ondrop="event.preventDefault();document.getElementById('st').textContent='已放下'">放这里</div>
<canvas id="cv" width="200" height="100" onclick="document.getElementById('st').textContent='画布点击 '+event.offsetX+','+event.offsetY"></canvas>
<a href="data:text/plain;charset=utf-8,hello%20download" download="hello.txt">下载文件</a>
<a href="file:///workspace/t/second.html" target="_blank">新标签页打开</a>
<input aria-label="站内搜索" onkeydown="if(event.key==='Enter')setTimeout(()=>window.open('file:///workspace/t/second.html','_blank','noopener'),1500)">
<button onclick="setTimeout(()=>window.open('file:///workspace/t/second.html','_blank'),2500)">稍后打开</button>
<button onclick="setTimeout(()=>document.getElementById('st').textContent='加载完成',1200)">异步加载</button>
<button onclick="document.getElementById('job').textContent='处理中';setTimeout(()=>document.getElementById('job').textContent='处理成功',6000)">慢任务</button><span id="job">未开始</span>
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

  it('确认弹窗取消，并告诉模型弹窗内容', async () => {
    const s0 = await call('browser_snapshot');
    const s = await call('browser_click', { ref: refOf(s0, /button "删除"/) });
    assert.match(s.dialog, /confirm：确定删除吗？.*已取消/);
    assert.doesNotMatch(s.text, /已确认删除/);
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

  it('条件等待：等到成功才返回；开始前就有的文字返回 already；等不到返回 timeout', async () => {
    const s0 = await call('browser_snapshot');
    await call('browser_click', { ref: refOf(s0, /慢任务/) });
    const met = await call('browser_wait', { until: ['处理成功'], failOn: ['处理失败'], timeoutSec: 30 });
    assert.equal(met.wait.result, 'met');
    assert.ok(met.wait.waitedSec >= 1, `等了 ${met.wait.waitedSec} 秒`);
    assert.match(met.text, /处理成功/);
    assert.ok(met.interactiveElements, '返回里带着快照，接着操作不用再读一次页面');
    const already = await call('browser_wait', { until: ['处理成功'], timeoutSec: 30 });
    assert.equal(already.wait.result, 'already');
    const timeout = await call('browser_wait', { until: ['永远不会出现'], timeoutSec: 2 });
    assert.equal(timeout.wait.result, 'timeout');
  });

  it('连续操作：一次执行多步并核对；不符合期望时停在那一步，给出原因和完整快照', async () => {
    await call('browser_snapshot');
    const ok = await call('browser_run', { steps: [
      { action: 'select', target: { label: '水果' }, value: '香蕉' },
      { action: 'click', target: { text: '慢任务' }, expect: { text: '处理成功', failOn: ['处理失败'] }, timeoutSec: 30 },
    ] });
    assert.equal(ok.run.ok, true, JSON.stringify(ok.run.failed));
    assert.equal(ok.run.completed, 2);
    assert.ok(ok.interactiveElements, '成功时给元素列表，接着操作不用再读一次页面');
    assert.equal(ok.text, undefined, '成功时不给整页正文');
    assert.ok(Array.isArray(ok.run.newText), '告诉模型新出现了哪些文字（开始前就有的「处理成功」不算新行）');
    const bad = await call('browser_run', { steps: [
      { action: 'click', target: { text: '不存在的按钮' } },
      { action: 'click', target: { text: '慢任务' } },
    ] });
    assert.equal(bad.run.ok, false);
    assert.equal(bad.run.failed.step, 1);
    assert.match(bad.run.failed.reason, /找不到/);
    assert.ok(bad.text, '失败时给完整快照');
  });

  it('连续操作：拿到具体控件的一次性批准后继续原批次', async () => {
    const r = await chat(c, bot, '调用工具 browser_run ' + JSON.stringify({ steps: [
      { action: 'click', target: { text: '发布测试稿' }, expect: { text: '稿件已发布' } },
    ] }), conv);
    conv = r.conversationId;
    const waiting = await waitRun(c, conv, 'approval');
    const approval = waiting.pendingApprovals[0];
    assert.equal(approval.toolName, 'browser_run_confirm');
    assert.equal(approval.input.control, '发布测试稿');
    assert.equal(approval.input.url, 'file:///workspace/t/test.html');
    await c.ok('POST', `/api/approvals/${approval.id}`, { decision: 'approve' });
    const out = lastToolOutput(await waitRun(c, conv));
    assert.equal(out.run.ok, true, JSON.stringify(out.run.failed));
    assert.equal(out.run.completed, 1);
    assert.ok(out.run.newText.includes('稿件已发布'));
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

  it('回车 1.5 秒后才用 noopener 在新标签页打开结果（B站登录后的搜索就是这样）：也能接住并切过去', async () => {
    const s0 = await call('browser_snapshot');
    const s = await call('browser_type', { ref: refOf(s0, /站内搜索/), text: '关键词', submit: true });
    assert.equal(s.title, '第二页', JSON.stringify({ url: s.url, tabs: s.tabs }));
    assert.equal(s.tabs.length, 2);
    const closed = await call('browser_tabs', { op: 'close', index: 1 });
    assert.equal(closed.tabs, undefined, '只剩一个标签页');
  });

  it('点击后过了好几秒才打开的新标签页：下一次操作自动切过去；连续操作里也能接着在新页面上做', async () => {
    const s0 = await call('browser_snapshot');
    await call('browser_click', { ref: refOf(s0, /稍后打开/) });
    await new Promise((r) => setTimeout(r, 3000));
    const s1 = await call('browser_snapshot');
    assert.equal(s1.title, '第二页', '下一次操作落在新打开的标签页上');
    await call('browser_tabs', { op: 'close', index: 1 });
    const r = await call('browser_run', { steps: [
      { action: 'type', target: { label: '站内搜索' }, text: '关键词', submit: true, expect: { text: '第二页' }, timeoutSec: 10 },
    ] });
    assert.equal(r.run.ok, true, JSON.stringify(r.run.failed));
    assert.equal(r.title, '第二页');
    await call('browser_tabs', { op: 'close', index: 1 });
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
