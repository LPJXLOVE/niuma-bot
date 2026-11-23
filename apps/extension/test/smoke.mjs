// 在真实 Chromium 里加载扩展做冒烟测试（用假服务端，只说节点协议）。
//   node test/smoke.mjs strict   原始 manifest：验证没授权的网站被拦
//   node test/smoke.mjs          预授权 127.0.0.1 与调试权限：验证点击、输入、截图、多标签页等动作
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

const strict = process.argv[2] === 'strict'; // strict: 原始 manifest（没授权）；否则预授权版本
const EXT_SRC = new URL('..', import.meta.url).pathname;
const ext = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-'));
fs.cpSync(EXT_SRC, ext, { recursive: true });
if (!strict) {
  const m = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
  m.host_permissions = ['http://127.0.0.1/*', 'http://localhost/*']; m.permissions.push('debugger');
  fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify(m));
}

// 测试页
const page = http.createServer((req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(`<title>表单</title><h1>你好</h1><a href="/two" target="_blank">新页</a>
  <input id=q placeholder="搜索"><select id=s><option>甲</option><option>乙</option></select>
  <button id=b onclick="document.title='点了:'+document.getElementById('q').value+':'+document.getElementById('s').value">提交按钮</button>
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
if (strict) {
  const r = await call({ action: 'navigate', url });
  check(!r.ok && /需要用户授权访问 http:\/\/127\.0\.0\.1/.test(r.error), `没授权的网站被拦：${r.error}`);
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
  s = ok(await call({ action: 'type', ref: ref(/搜索/), text: '牛马' }), 'type');
  s = ok(await call({ action: 'select', ref: ref(/select/), values: ['乙'] }), 'select');
  s = ok(await call({ action: 'click', ref: ref(/提交按钮/) }), 'click');
  check(s.title === '点了:牛马:乙', `输入、下拉、点击都生效（标题=${s.title}）`);
  const ex = ok(await call({ action: 'extract' }), 'extract');
  check(/\| a \| 1 \|/.test(ex.tables[0]), '表格提取');
  s = ok(await call({ action: 'scroll', direction: 'down' }), 'scroll');
  const shot = ok(await call({ action: 'screenshot' }), 'screenshot');
  check(shot.base64.length > 1000, `截图 ${shot.base64.length} 字符`);
  s = ok(await call({ action: 'snapshot' }), 'snapshot');
  const before = ctx.pages().length;
  s = ok(await call({ action: 'click', ref: ref(/新页/) }), 'click link');
  check(ctx.pages().length === before + 1 && /\/two$/.test(s.url) && /\[1\]/.test((s.tabs ?? []).join('\n')), '新开的标签页归 Bot 并自动切过去：' + s.url);
  const t = ok(await call({ action: 'tabs', op: 'close', index: 1 }), 'tabs close');
  check(/\/$/.test(t.url), '关闭后回到第一个标签页');
  const grp = await sw.evaluate(async () => (await chrome.tabGroups.query({})).map((g) => g.title));
  check(grp.includes('Niuma Bot'), 'Bot 的标签页在「Niuma Bot」标签组里');
  const log = await sw.evaluate(() => chrome.storage.local.get('log'));
  check(!JSON.stringify(log).includes('牛马'), '操作记录里没有输入的文字');
}
await ctx.close(); wss.close(); page.close();
process.exit(process.exitCode ?? 0);
