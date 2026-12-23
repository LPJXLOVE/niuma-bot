import './unit-env.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';

// @ts-expect-error sandbox/browser-spaces.mjs is plain ESM
const { countLiveOwners, createIsolatedWindowPage, shouldStealFocus, shouldUseIsolatedWindow } = await import('../../../sandbox/browser-spaces.mjs');

const fakePage = (closed = false) => ({ isClosed: () => closed });

describe('ego-lite 同款 Isolated Spaces（多独立窗口与无焦点抢占）', () => {
  it('策略判断：子任务或多 owner 并发时启用独立窗口，并发与人工接管期间禁止抢焦点', () => {
    const emptySlot = { owned: new Map() };
    assert.equal(shouldUseIsolatedWindow(emptySlot, 'bot_1'), false, '首个主 Bot 复用主窗口');
    assert.equal(shouldUseIsolatedWindow(emptySlot, 'bot_1:sub:s1'), true, '子任务始终启用独立 Space 窗口');

    const singleSlot = { owned: new Map([['bot_1', fakePage(false)]]) };
    assert.equal(countLiveOwners(singleSlot), 1);
    assert.equal(shouldUseIsolatedWindow(singleSlot, 'bot_1'), false);
    assert.equal(shouldUseIsolatedWindow(singleSlot, 'bot_2'), true, '第二个并发 Bot 启用独立 Space 窗口');
    assert.equal(shouldStealFocus({ action: 'click', headed: true, slot: singleSlot, owner: 'bot_1', humanTakingOver: false }), true, '单 Bot 常规运行可展示实时画面');
    assert.equal(shouldStealFocus({ action: 'click', headed: true, slot: singleSlot, owner: 'bot_1', humanTakingOver: true }), false, '人工接管期间禁止抢焦点');
    assert.equal(shouldStealFocus({ action: 'wake', headed: true, slot: singleSlot, owner: 'bot_1:sub:s1', humanTakingOver: true }), true, 'wake 人工接管永远允许置顶');

    const multiSlot = {
      owned: new Map([
        ['bot_1', fakePage(false)],
        ['bot_1:sub:s1', fakePage(false)],
      ]),
    };
    assert.equal(countLiveOwners(multiSlot), 2);
    assert.equal(shouldStealFocus({ action: 'click', headed: true, slot: multiSlot, owner: 'bot_1', humanTakingOver: false }), false, '多 owner 并发时主 Bot 也不抢焦点');
    assert.equal(shouldStealFocus({ action: 'snapshot', headed: true, slot: multiSlot, owner: 'bot_1:sub:s1', humanTakingOver: false }), false, '子任务不抢焦点');
  });

  it('真实 Chromium：同 BrowserContext 多独立窗口共享登录态 Cookie，且拥有不同 windowId 与独立可见状态', async (t) => {
    let playwright: any;
    try {
      playwright = await import('playwright');
    } catch {
      t.skip('playwright 未在本机安装');
      return;
    }

    const server = http.createServer((req, res) => {
      if (req.url === '/login') {
        res.writeHead(200, { 'Set-Cookie': 'session_id=ego_space_ok; Path=/', 'Content-Type': 'text/html' });
        res.end('<html><body><input id="box" /><div id="status">logged-in</div></body></html>');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body><input id="box" /><div id="cookie"></div><script>document.getElementById("cookie").textContent=document.cookie;</script></body></html>');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => server.close());
    const port = (server.address() as AddressInfo).port;

    const browser = await playwright.chromium.launch({ headless: true });
    t.after(() => browser.close());
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const mainPage = await ctx.newPage();
    await mainPage.goto(`http://127.0.0.1:${port}/login`);

    const spacePage = await createIsolatedWindowPage(ctx, mainPage, { width: 1280, height: 800, background: true });
    assert.equal(spacePage.__obSpaceWindow, true, '应标记为独立 Space 窗口');

    await spacePage.goto(`http://127.0.0.1:${port}/check`);

    // 1. 100% 共享同一份登录态 Cookie
    const inheritedCookie = await spacePage.locator('#cookie').textContent();
    assert.match(String(inheritedCookie), /session_id=ego_space_ok/, '独立 Space 窗口必须继承主窗口登录态');

    // 2. 验证两者属于不同的 Chromium windowId
    const cdp1 = await ctx.newCDPSession(mainPage);
    const cdp2 = await ctx.newCDPSession(spacePage);
    const { windowId: win1 } = await cdp1.send('Browser.getWindowForTarget');
    const { windowId: win2 } = await cdp2.send('Browser.getWindowForTarget');
    await cdp1.detach();
    await cdp2.detach();
    assert.notEqual(win1, win2, '主页面与 Space 页面必须位于不同的独立 Chromium 窗口');

    // 3. 两者同时并发输入与后台截图，互不触发 visibilityState=hidden
    await Promise.all([
      mainPage.locator('#box').fill('主任务正在输入抖音标题'),
      spacePage.locator('#box').fill('子任务正在输入B站标题'),
    ]);
    const [v1, v2, vis1, vis2, shot1, shot2] = await Promise.all([
      mainPage.locator('#box').inputValue(),
      spacePage.locator('#box').inputValue(),
      mainPage.evaluate(() => document.visibilityState),
      spacePage.evaluate(() => document.visibilityState),
      mainPage.screenshot({ type: 'jpeg', quality: 60 }),
      spacePage.screenshot({ type: 'jpeg', quality: 60 }),
    ]);
    assert.equal(v1, '主任务正在输入抖音标题');
    assert.equal(v2, '子任务正在输入B站标题');
    assert.equal(vis1, 'visible');
    assert.equal(vis2, 'visible');
    assert.ok(shot1.length > 500 && shot2.length > 500, '两个独立窗口均应正常后台截屏');

    await spacePage.close();
  });
});
