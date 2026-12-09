// 在真实 Chromium 里测弹窗的连接流程：免配对码（凭登录状态）和配对码备用路径。
// 假服务端模拟真实的行为：HttpOnly + SameSite=Lax 的登录 cookie；扩展令牌接口要求登录且 Origin 是 chrome-extension://。
import { createRequire } from 'node:module';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
const require = createRequire(new URL('../../server/package.json', import.meta.url));
const { chromium } = require('playwright');
const { WebSocketServer } = require('ws');
const check = (c, m) => { console.log(c ? '✔' : '✘', m); if (!c) process.exitCode = 1; };

const log = { tokenReqs: [], hellos: [] };
const server = http.createServer((req, res) => {
  const json = (code, body) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/login') { res.setHeader('set-cookie', `ob_session=${url.searchParams.get('as') ?? 'admin'}; Path=/; HttpOnly; SameSite=Lax`); res.setHeader('content-type', 'text/html'); return res.end('<title>Niuma Bot</title>登录了'); }
  if (url.pathname === '/api/nodes/extension-token' && req.method === 'POST') {
    const cookie = req.headers.cookie ?? '';
    log.tokenReqs.push({ cookie, origin: req.headers.origin });
    if (!cookie.includes('ob_session=')) return json(401, { error: '请先登录' });
    if (!String(req.headers.origin).startsWith('chrome-extension://')) return json(403, { error: '这个接口只给 Chrome 扩展用' });
    if (cookie.includes('ob_session=member')) return json(403, { error: '只有团队管理员可以这样做' });
    if (cookie.includes('ob_session=old')) { res.statusCode = 404; return res.end('Not Found'); }
    return json(200, { token: 'tok-from-login', teamId: 't1' });
  }
  if (url.pathname === '/api/nodes/pair/exchange' && req.method === 'POST') {
    let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => (JSON.parse(b).code === 'ABCDE12345' ? json(200, { token: 'tok-from-code', teamId: 't1' }) : json(400, { error: '配对码无效或已过期，请回到网页重新生成' })));
    return;
  }
  json(404, { error: 'nope' });
});
const wss = new WebSocketServer({ server, path: '/api/nodes/ws' });
wss.on('connection', (ws, req) => {
  const tok = new URL(req.url, 'http://x').searchParams.get('ext');
  ws.on('message', (raw) => { const m = JSON.parse(String(raw)); if (m.type === 'hello') { log.hellos.push(tok); ws.send(JSON.stringify({ type: 'welcome', nodeId: 'n', teamId: 't1' })); } });
});
await new Promise((r) => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;

const ext = fs.mkdtempSync(path.join(os.tmpdir(), 'pext-'));
fs.cpSync(new URL('..', import.meta.url).pathname, ext, { recursive: true });
const m = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
m.host_permissions = ['http://127.0.0.1/*']; // 预先授予服务器权限：测试里没法点 Chrome 的确认框，申请时会直接通过
fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify(m));

const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'pprof-')), {
  executablePath: process.env.CHROME_EXE || undefined, channel: process.env.CHROME_EXE ? undefined : 'chromium', headless: false,
  args: ['--headless=new', `--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});
let [sw] = ctx.serviceWorkers(); sw ??= await ctx.waitForEvent('serviceworker');
const extId = new URL(sw.url()).host;
const stored = () => sw.evaluate(() => chrome.storage.local.get({ server: '', token: '' }));
const openPopup = async () => { const p = await ctx.newPage(); await p.goto(`chrome-extension://${extId}/popup.html`); return p; };
const login = async (as) => { const w = await ctx.newPage(); await w.goto(`${base}/login?as=${as}`); await w.close(); };
const errText = async (p) => ((await p.locator('#err').isVisible()) ? (await p.locator('#err').textContent()) : '');
const click = async (p) => { await p.click('#connect'); await p.waitForTimeout(900); };

let p = await openPopup();
check(await p.locator('#pair').isVisible(), '没连接时显示连接界面');
check(!(await p.locator('#code').isVisible()), '配对码输入框默认收起，主路径里没有配对码');

// 1. 地址为空 / 不通
await p.fill('#server', '');
await click(p);
check(/服务器地址/.test(await errText(p)), `没填地址：${await errText(p)}`);
await p.fill('#server', 'http://127.0.0.1:1');
await click(p);
check(/连不上/.test(await errText(p)), `地址不通：${await errText(p)}`);

// 2. 没登录
await p.fill('#server', base);
await click(p);
check(/还没有登录/.test(await errText(p)) && await p.locator('#openLogin').isVisible(), `没登录：${await errText(p)}，并给出「打开登录页」`);
check((await stored()).token === '', '没登录时没有存任何令牌');
const pagesBefore = ctx.pages().length;
await p.click('#openLogin'); await p.waitForTimeout(500);
check(ctx.pages().length === pagesBefore + 1 && ctx.pages().some((x) => x.url().startsWith(base)), '点「打开登录页」会打开服务器网页');

// 3. 非管理员 / 旧服务器
await login('member'); await click(p);
check(/只有团队管理员/.test(await errText(p)), `非管理员：${await errText(p)}`);
await login('old'); await click(p);
check(/还不支持免配对码/.test(await errText(p)), `旧服务器（404）：${await errText(p)}`);

// 4. 管理员登录后一键连接
await login('admin'); await click(p);
const st = await stored();
check(st.token === 'tok-from-login' && st.server === base, `登录后点「连接」就连上了，没有填任何配对码（token=${st.token}）`);
const last = log.tokenReqs.at(-1);
check(/ob_session=admin/.test(last.cookie) && last.origin.startsWith('chrome-extension://'), `请求带着 HttpOnly+SameSite=Lax 的登录 cookie，Origin 是扩展：${last.origin?.slice(0, 30)}…`);
await p.waitForTimeout(1500);
check(log.hellos.includes('tok-from-login'), '扩展用这个令牌连上了节点通道');
await p.reload();
check(/已连接/.test(await p.locator('#state').textContent()), '弹窗显示「已连接」');

// 5. 备用路径：配对码
await sw.evaluate(() => chrome.storage.local.set({ token: '', server: '' }));
await p.reload();
await p.fill('#server', base);
await p.click('summary'); await p.fill('#code', 'WRONGWRONG'); await p.click('#connectCode'); await p.waitForTimeout(700);
check(/配对码无效/.test(await errText(p)), `配对码错误：${await errText(p)}`);
await p.fill('#code', 'ABCDE12345'); await p.click('#connectCode'); await p.waitForTimeout(900);
check((await stored()).token === 'tok-from-code', '配对码备用路径仍然可用');

// 6. 带服务器地址的配对码：服务器地址栏留空或填错（如应用商店）也能直接连上
await sw.evaluate(() => chrome.storage.local.set({ token: '', server: '' }));
await p.reload();
await p.fill('#server', 'https://chromewebstore.google.com');
await p.click('summary');
await p.fill('#code', `ABCDE12345@${base}`);
await p.click('#connectCode');
await p.waitForTimeout(900);
const st2 = await stored();
check(st2.token === 'tok-from-code' && st2.server === base, '带地址的配对码可覆盖错误地址直接连接');

// 7. 后台开着 Niuma Bot 标签页时，弹窗自动识别服务器地址并展示极简「一键连接」
await sw.evaluate(() => chrome.storage.local.set({ token: '', server: '' }));
const appTab = await ctx.newPage();
await appTab.goto(`${base}/login?as=admin`);
await p.bringToFront();
await p.reload();
await p.waitForTimeout(300);
check((await p.inputValue('#server')) === base && await p.locator('#detectedBox').isVisible() && !(await p.locator('#server').isVisible()), '后台有 Niuma Bot 标签页时自动识别并隐藏地址输入框，仅展示一键连接');
await p.click('#editServer');
check(await p.locator('#server').isVisible(), '点击「更换」可展开地址输入框');

// 8. 网页通过 externally_connectable 一键连接扩展（无需打开扩展弹窗、无需配对码）
await sw.evaluate(() => chrome.storage.local.set({ token: '', server: '' }));
const pingRes = await appTab.evaluate((id) => new Promise((r) => chrome.runtime.sendMessage(id, { type: 'ping' }, r)), extId);
check(pingRes?.ok === true && pingRes?.connected === false, '网页可直接检测到扩展已安装（externally_connectable ping）');
const pairRes = await appTab.evaluate((id) => new Promise((r) => chrome.runtime.sendMessage(id, { type: 'pair', token: 'tok-from-web' }, r)), extId);
await appTab.waitForTimeout(900);
const st3 = await stored();
check(pairRes?.ok === true && st3.token === 'tok-from-web' && st3.server === base && log.hellos.includes('tok-from-web'), '网页一键连接扩展成功并建立节点通道');
await appTab.close();

await ctx.close(); wss.close(); server.close();
process.exit(process.exitCode ?? 0);
