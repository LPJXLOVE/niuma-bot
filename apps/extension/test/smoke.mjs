// 在真实 Chromium 里加载扩展做冒烟测试（用假服务端，只说节点协议）。
//   node test/smoke.mjs strict   原始 manifest：验证没授权的网站被拦
//   node test/smoke.mjs          预授权 127.0.0.1 与调试权限：验证真实点击/输入/拖拽/截图、多标签页等动作
//   node test/smoke.mjs nodebug  只授权网站、不给调试权限：验证退回到页面内模拟事件
//   node test/smoke.mjs wildcard 授予 http/https 通配权限（即弹窗里的「自动允许所有网站」）：验证不用逐个允许，也不产生待允许项
// 需要装好 Playwright 的 Chromium；用别的 Chromium 就设置 CHROME_EXE。
import { createRequire } from 'node:module';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
// playwright 和 ws 都装在 apps/server 里
const require = createRequire(new URL('../../server/package.json', import.meta.url));
const { chromium } = require('playwright');
const { WebSocketServer } = require('ws');

const strict = process.argv[2] === 'strict';
const nodebug = process.argv[2] === 'nodebug';
const wildcard = process.argv[2] === 'wildcard'; // strict: 原始 manifest（没授权）；否则预授权版本
const EXT_SRC = new URL('..', import.meta.url).pathname;
const ext = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-'));
fs.cpSync(EXT_SRC, ext, { recursive: true });
if (!strict) {
  const m = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
  m.host_permissions = wildcard ? ['http://*/*', 'https://*/*'] : ['http://127.0.0.1/*', 'http://localhost/*'];
  if (nodebug) m.permissions = m.permissions.filter((p) => p !== 'debugger');
  else if (!m.permissions.includes('debugger')) m.permissions.push('debugger');
  fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify(m));
}

// 测试页
const RUN_PAGE = `<title>批量</title><h1>发布表单</h1>
  <label>标题（必填） <input id=title></label>
  <label>分区 <select id=sel><option>甲</option><option>乙</option></select></label>
  <label><input type=checkbox id=bacon> 培根</label>
  <button onclick="document.getElementById('step2').hidden=false">下一步</button>
  <div id=step2 hidden>第二步：确认信息</div>
  <button onclick="setTimeout(()=>{const t=document.createElement('p');t.textContent='保存成功';document.body.append(t)},800)">保存</button>
  <button onclick="setTimeout(()=>{document.getElementById('st').textContent='上传失败：网络错误'},600)">坏的上传</button>
  <button>没反应的按钮</button>
  <button onclick="document.title='误点了发布'">发布<span>正片</span></button>
  <button onclick="confirm('确定删除吗？')">删除草稿</button>
  <label>文件 <input type=file></label>
  <p id=st>初始状态</p>`;
const page = http.createServer((req, res) => {
  if (req.url === '/file.txt') {
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    res.setHeader('content-disposition', 'attachment; filename="hello.txt"');
    return res.end('hello download');
  }
  if (req.url === '/api/ping') {
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify({ ok: true, msg: 'pong' }));
  }
  res.setHeader('content-type', 'text/html; charset=utf-8');
  if (req.url === '/run') return res.end(RUN_PAGE);
  if (req.url === '/iframe-child') {
    return res.end(`<button id=fb onclick="document.getElementById('fm').textContent='框架已点'">框架按钮</button><div id=fm>框架初始</div>`);
  }
  if (req.url === '/iframe-host') {
    return res.end(`<title>框架页</title><h1>主页面</h1><iframe src="/iframe-child" width="300" height="120"></iframe>`);
  }
  if (req.url === '/net') {
    return res.end(`<title>网络页</title><button id=go onclick="setTimeout(()=>fetch('/api/ping'), 300)">发请求</button>`);
  }
  res.end(`<title>表单</title><h1>你好</h1><a href="/two" target="_blank">新页</a>
  <input id=q placeholder="搜索"><select id=s><option>甲</option><option>乙</option></select>
  <button id=b onclick="document.title='点了:'+document.getElementById('q').value+':'+document.getElementById('s').value">提交按钮</button>
  <button id=ins onclick="document.body.prepend(Object.assign(document.createElement('button'),{textContent:'新按钮'}))">插入元素</button>
  <button id=t onclick="document.getElementById('tr').textContent='click-trusted='+event.isTrusted">信任检测</button><div id=tr></div>
  <button id=src onmousedown="window.dn=1">拖我</button><button id=dst onmouseup="if(window.dn){document.getElementById('tr').textContent+=' dropped'}">放这里</button>
  <button id=c onclick="document.getElementById('tr').textContent+=' confirm='+confirm('删除全部？')">确认框</button>
  <button id=f onclick="document.getElementById('tr').textContent+=' focus='+document.hasFocus()">焦点检测</button>
  <input id=otp autocomplete="one-time-code" value="987654" placeholder="验证码">
  <input id=k placeholder="按键" onkeydown="document.getElementById('tr').textContent+=' key:'+event.key+'='+event.isTrusted">
  <table><tr><th>名</th><th>值</th></tr><tr><td>a</td><td>1</td></tr></table>
  <div style="height:3000px">长页面</div>`);
}).listen(0);
const pagePort = page.address().port;

// 假服务端：只说节点协议
const wss = new WebSocketServer({ port: 0 });
const wsPort = wss.address().port;
let sock; const waiters = new Map(); let n = 0;
wss.on('connection', (ws, req) => {
  sock = ws;
  ws.on('message', (raw) => {
    const m = JSON.parse(String(raw));
    if (m.type === 'hello') ws.send(JSON.stringify({ type: 'welcome', nodeId: 'n1', teamId: 't' }));
    if (m.type === 'res') waiters.get(m.callId)?.(m);
  });
});
const call = (params) => new Promise((resolve) => {
  const callId = `c${++n}`;
  waiters.set(callId, resolve);
  sock.send(JSON.stringify({ type: 'req', payload: { callId, method: 'browser', params: { owner: 'botA', ...params } } }));
});
const ok = (r, what) => { if (!r.ok) throw new Error(`${what}: ${r.error}`); return r.result; };
const check = (cond, msg) => { console.log(cond ? '✔' : '✘', msg); if (!cond) process.exitCode = 1; };

const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'prof-')), {
  executablePath: process.env.CHROME_EXE || undefined, channel: process.env.CHROME_EXE ? undefined : 'chromium', headless: false,
  args: ['--headless=new', `--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});
let [sw] = ctx.serviceWorkers();
sw ??= await ctx.waitForEvent('serviceworker');
await sw.evaluate(([port]) => chrome.storage.local.set({ server: `http://127.0.0.1:${port}`, token: 'x', paused: false }), [wsPort]);
for (let i = 0; i < 40 && !sock; i++) await new Promise((r) => setTimeout(r, 250));
check(!!sock, '扩展连上了假服务端');

const url = `http://127.0.0.1:${pagePort}/`;
if (wildcard) {
  const r = await call({ action: 'navigate', url });
  check(r.ok && r.result.title === '表单', '自动允许所有网站：没点过任何「允许」，也能直接打开并读取页面');
  const pending = await sw.evaluate(() => chrome.storage.local.get('pending'));
  check(!(pending.pending ?? []).length, '自动允许所有网站：不产生待允许项');
  const other = await call({ action: 'navigate', url: `http://localhost:${pagePort}/` });
  check(other.ok, '自动允许所有网站：换一个主机名（localhost）同样直接放行');
} else if (strict) {
  const r = await call({ action: 'navigate', url });
  check(!r.ok && /还没有获得 http:\/\/127\.0\.0\.1.*的访问授权/.test(r.error), `没授权的网站被拦：${r.error}`);
  const pending = await sw.evaluate(() => chrome.storage.local.get('pending'));
  check(pending.pending?.length === 1, '待授权列表里有这个网站');
  const bad = await call({ action: 'navigate', url: 'file:///etc/passwd' });
  check(!bad.ok && /http/.test(bad.error), '不允许打开 file:// ：' + bad.error);
  const up = await call({ action: 'upload' });
  check(!up.ok && /暂不支持/.test(up.error), '不支持的操作明确报错');
} else {
  let s = ok(await call({ action: 'navigate', url }), 'navigate');
  check(s.title === '表单' && /提交按钮/.test(s.interactiveElements) && /你好/.test(s.text), '导航并拿到带编号的快照');
  const ref = (re) => s.interactiveElements.split('\n').find((l) => re.test(l)).match(/^\[(\d+)\]/)[1];
  // ---- 稳定的元素编号 ----
  {
    const A = ref(/提交按钮/);
    const epoch1 = s.refEpoch;
    check(typeof epoch1 === 'string' && epoch1.length > 3, `快照带 refEpoch：${epoch1}`);
    const tab = ctx.pages().find((p) => p.url() === url);
    check((await tab.evaluate(() => document.querySelectorAll('[data-ob-ref]').length)) === 0, '不往页面 DOM 里写任何编号属性');
    s = ok(await call({ action: 'click', ref: ref(/插入元素/) }), 'insert');
    check(/新按钮/.test(s.interactiveElements.split('\n')[0]), '页面在最前面插入了新元素');
    check(ref(/提交按钮/) === A && ref(/新按钮/) !== A, `插入元素后，原来的「提交按钮」编号不变（${A} → ${ref(/提交按钮/)}），新元素拿到新编号 ${ref(/新按钮/)}`);
    check(s.refEpoch === epoch1, '同一个页面文档，refEpoch 不变');
    s = ok(await call({ action: 'click', ref: A }), 'click old ref');
    check(/^点了:/.test(s.title), `用插入前拿到的旧编号点击，点到的还是原来的按钮（标题=${s.title}）`);
    // 页面跳转后，旧编号作废：明确报错，不会点到新页面上同编号的别的元素
    ok(await call({ action: 'navigate', url: `${url}?again=1` }), 'navigate again');
    const stale = await call({ action: 'click', ref: A });
    check(!stale.ok && /编号会失效/.test(stale.error), `页面跳转后旧编号作废并明确报错：${stale.error}`);
    s = ok(await call({ action: 'snapshot' }), 'snapshot');
    check(s.refEpoch && s.refEpoch !== epoch1, '新页面文档的 refEpoch 变了');
    s = ok(await call({ action: 'navigate', url }), 'navigate back');
  }
  s = ok(await call({ action: 'type', ref: ref(/搜索/), text: '牛马' }), 'type');
  s = ok(await call({ action: 'select', ref: ref(/select/), values: ['乙'] }), 'select');
  s = ok(await call({ action: 'click', ref: ref(/提交按钮/) }), 'click');
  check(s.title === '点了:牛马:乙', `输入、下拉、点击都生效（标题=${s.title}）`);
  s = ok(await call({ action: 'click', ref: ref(/信任检测/) }), 'trust click');
  check(new RegExp(`click-trusted=${!nodebug}`).test(s.text), `点击的 isTrusted 应为 ${!nodebug}：${s.text.match(/click-trusted=\w+/)?.[0]}`);
  if (!nodebug) {
    s = ok(await call({ action: 'drag', from: ref(/拖我/), to: ref(/放这里/) }), 'drag');
    check(/dropped/.test(s.text), '拖拽：在目标上松开');
    s = ok(await call({ action: 'click', ref: ref(/按键/) }), 'focus key input');
    s = ok(await call({ action: 'press', key: 'a' }), 'press');
    s = ok(await call({ action: 'press', key: 'Shift+Tab' }), 'press');
    check(/key:Tab=true/.test(s.text) && /key:a=true/.test(s.text), `按键是真实事件：${s.text.match(/key:[^ ]+/g)}`);
  } else {
    const d = await call({ action: 'drag', from: '1', to: '2' });
    check(!d.ok && /完整操作/.test(d.error), '没有打开「完整操作」时拖拽明确报错，并告诉模型怎么办');
  }
  check(!JSON.stringify(s).includes('987654'), '一次性验证码输入框的内容不会进快照');
  const ind = await sw.evaluate(async () => { const [t] = await chrome.tabs.query({ url: 'http://127.0.0.1/*' }); const [r] = await chrome.scripting.executeScript({ target: { tabId: t.id }, func: () => document.getElementById('__niuma_indicator')?.textContent ?? null }); return r.result; });
  check(/正在操作/.test(ind ?? ''), `页面里显示「正在操作」指示器：${ind}`);
  if (!nodebug) {
    s = ok(await call({ action: 'click', ref: ref(/确认框/) }), 'confirm click');
    check(/confirm=false/.test(s.text) && /已取消/.test(s.dialog ?? ''), `confirm 被取消（没替用户点确定），并告诉了模型：${s.dialog}`);
    s = ok(await call({ action: 'click', ref: ref(/焦点检测/) }), 'focus click');
    check(/focus=true/.test(s.text), '焦点模拟没有出错（无头模式下页面本来就认为有焦点，所以这项只能证明没出错，证明不了有效；要验证效果得用有头 Chrome）');
  }
  const ex = ok(await call({ action: 'extract' }), 'extract');
  check(/\| a \| 1 \|/.test(ex.tables[0]), '表格提取');
  s = ok(await call({ action: 'scroll', direction: 'down' }), 'scroll');
  const shotR = await call({ action: 'screenshot' });
  if (nodebug) check(!shotR.ok && /完整操作/.test(shotR.error), '没有打开「完整操作」时截图明确报错');
  else check(shotR.ok && shotR.result.base64.length > 1000, `截图 ${shotR.result?.base64.length} 字符`);
  s = ok(await call({ action: 'snapshot' }), 'snapshot');
  const before = ctx.pages().length;
  s = ok(await call({ action: 'click', ref: ref(/新页/) }), 'click link');
  check(ctx.pages().length === before + 1 && /\/two$/.test(s.url) && /\[1\]/.test((s.tabs ?? []).join('\n')), '新开的标签页归 Bot 并自动切过去：' + s.url);
  const t = ok(await call({ action: 'tabs', op: 'close', index: 1 }), 'tabs close');
  check(/\/$/.test(t.url), '关闭后回到第一个标签页');
  const grp = await sw.evaluate(async () => (await chrome.tabGroups.query({})).map((g) => g.title));
  check(grp.includes('Niuma Bot'), 'Bot 的标签页在「Niuma Bot」标签组里');
  // ---- browser_run：一串动作逐步执行并核对，引擎和云电脑共用（run.js） ----
  {
    const runUrl = `${url}run`;
    ok(await call({ action: 'navigate', url: runUrl }), 'navigate run page');
    let r = ok(await call({ action: 'run', steps: [
      { action: 'type', target: { label: '标题' }, text: '新标题' },
      { action: 'select', target: { label: '分区' }, value: '乙' },
      { action: 'click', target: { text: '培根' } },
      { action: 'click', target: { text: '下一步' }, expect: { text: '第二步' } },
      { action: 'click', target: { text: '保存' }, expect: { text: '保存成功' } },
    ] }), 'run');
    check(r.run.ok && r.run.completed === 5, `browser_run：5 步全部做成并核对通过 ${JSON.stringify(r.run.failed ?? '')}`);
    check(r.text === undefined && /下一步/.test(r.interactiveElements) && r.run.newText.includes('保存成功'), '全部通过时只回元素列表和新出现的文字');
    const tab = ctx.pages().find((p) => p.url() === runUrl);
    const st = await tab.evaluate(() => [document.getElementById('title').value, document.getElementById('sel').value, document.getElementById('bacon').checked]);
    check(JSON.stringify(st) === '["新标题","乙",true]', `输入、选择、勾选在页面上真的生效：${JSON.stringify(st)}`);
    r = ok(await call({ action: 'run', steps: [
      { action: 'click', target: { text: '坏的上传' }, expect: { text: '上传成功', failOn: ['上传失败'] } },
      { action: 'click', target: { text: '没反应的按钮' } },
    ] }), 'run fail');
    check(!r.run.ok && r.run.failed.step === 1 && /上传失败/.test(r.run.failed.reason) && typeof r.text === 'string', `出现失败文字：停在第 1 步并给完整快照（${r.run.failed?.reason}）`);
    r = ok(await call({ action: 'run', steps: [{ action: 'click', target: { text: '没反应的按钮' } }] }), 'run noop');
    check(!r.run.ok && /没有任何变化/.test(r.run.failed.reason), `点了没反应：当场发现（${r.run.failed?.reason}）`);
    r = ok(await call({ action: 'run', steps: [{ action: 'click', target: { text: '正片' } }] }), 'run part');
    check(!r.run.ok && /是「发布正片」的一部分/.test(r.run.failed.reason) && (await tab.title()) !== '误点了发布', `文字只是按钮的一部分：不点（${r.run.failed?.reason}）`);
    r = ok(await call({ action: 'run', steps: [{ action: 'click', target: { label: '标题' }, expect: { changed: false } }] }), 'run loose click');
    check(!r.run.ok && /找不到「标题」/.test(r.run.failed.reason), `点击时标签不按包含找（${r.run.failed?.reason}）`);
    r = ok(await call({ action: 'run', steps: [{ action: 'upload', target: { label: '文件' }, paths: ['/tmp/a.txt'] }] }), 'run upload');
    check(!r.run.ok && /不支持上传/.test(r.run.failed.reason), `上传：明确说扩展不支持（${r.run.failed?.reason}）`);
    if (!nodebug) {
      const steps = [{ action: 'click', target: { text: '删除草稿' }, expect: { changed: false } }, { action: 'click', target: { text: '下一步' } }];
      const pending = ok(await call({ action: 'run_checked', steps }), 'run confirmation');
      check(pending.run.completed === 0 && pending.run.confirmation?.names.includes('删除草稿'), '批准实际控件前暂停');
      r = ok(await call({ action: 'run_checked', steps, confirmedAction: pending.run.confirmation }), 'run dialog');
      check(!r.run.ok && r.run.failed.step === 1 && /对话框.*确定删除吗/.test(r.run.failed.reason), `弹出确认框：停下，后面的步骤不执行（${r.run.failed?.reason}）`);
    }
    // iframe 支持：快照带 frameId.localRef，点击后 iframe 内文字更新
    const iframeSnap = ok(await call({ action: 'navigate', url: `${url}iframe-host` }), 'navigate iframe');
    const iframeMatch = iframeSnap.interactiveElements.match(/\[(\d+\.\d+)\] button "框架按钮"/);
    check(!!iframeMatch && iframeSnap.text.includes('框架初始'), `iframe：快照包含子框架元素与文字（ref=${iframeMatch?.[1]}）`);
    if (iframeMatch) {
      const afterIframeClick = ok(await call({ action: 'click', ref: iframeMatch[1] }), 'click iframe btn');
      check(afterIframeClick.text.includes('框架已点'), 'iframe：点击子框架内按钮生效');
    }
    // 下载监控
    const dl = ok(await call({ action: 'download', url: `${url}file.txt` }), 'download');
    check(dl.state === 'complete' && !!dl.filename && dl.size === 14 && dl.url.includes('/file.txt'), `下载监控：完成并返回文件名与大小（${dl.filename}, ${dl.size}B）`);
    // 网络抓包 + wait xhr（需要调试权限）
    if (nodebug) {
      const netErr = await call({ action: 'network' });
      check(!netErr.ok && /完整操作/.test(netErr.error), '没有打开「完整操作」时网络抓包明确报错');
    } else {
      const netSnap = ok(await call({ action: 'navigate', url: `${url}net` }), 'navigate net');
      ok(await call({ action: 'network', clear: true }), 'network clear');
      const goRef = netSnap.interactiveElements.match(/\[(\d+)\] button "发请求"/)?.[1];
      check(!!goRef, '网络页：找到发请求按钮');
      const waitP = call({ action: 'wait', xhr: '/api/ping', xhrStatus: 200, timeoutSec: 10 });
      await new Promise((r) => setTimeout(r, 150));
      await call({ action: 'click', ref: goRef });
      const wr = ok(await waitP, 'wait xhr');
      check(wr.wait?.result === 'met' && wr.wait?.status === 200 && wr.wait?.bodyPreview?.includes('pong'), `wait xhr：捕获到 /api/ping（status=${wr.wait?.status}）`);
      const netList = ok(await call({ action: 'network', url: '/api/ping' }), 'network list');
      check(netList.total >= 1 && netList.entries.some((e) => e.url.includes('/api/ping') && e.status === 200), 'browser_network：列表包含捕获的 XHR');
      const reqId = netList.entries.at(-1)?.id;
      if (reqId) {
        const detail = ok(await call({ action: 'network', detail: reqId }), 'network detail');
        check(detail.body?.includes('"pong"'), 'browser_network：detail 返回完整响应体');
      }
    }
    ok(await call({ action: 'navigate', url }), 'navigate back');
  }
  const log = await sw.evaluate(() => chrome.storage.local.get('log'));
  check(!JSON.stringify(log).includes('牛马'), '操作记录里没有输入的文字');
}
await ctx.close(); wss.close(); page.close();
process.exit(process.exitCode ?? 0);
