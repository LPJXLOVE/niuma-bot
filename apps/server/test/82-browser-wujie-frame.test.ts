import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
// @ts-ignore Shared implementation used by the sandbox daemon.
import { collect, locateRef, uploadToElement } from '../../../sandbox/browser-dom.mjs';

/**
 * 微前端（wujie，微信视频号后台就是）：界面渲染在主页面的 Shadow DOM 里，
 * 子应用的 JS 跑在一个隐藏 iframe 里，那个 iframe 的 document 被改写成读主页面的 Shadow DOM。
 * 这里原样做一个：快照在 iframe 里编号（和云电脑 daemon 的 snapshot 一样），再按编号操作。
 */
const PAGE = `<!doctype html><body><div id="host"></div>
<script>
  const root = document.getElementById('host').attachShadow({ mode: 'open' });
  root.innerHTML = '<span>视频管理/发表动态</span><input type="file" accept="video/*" style="display:none" id="up"><button id="pub" onclick="this.dataset.clicked=1">发表</button>';
  const f = document.createElement('iframe');
  f.style.display = 'none';
  f.srcdoc = '<!doctype html><body></body>';
  f.onload = () => {
    const d = f.contentDocument;
    Object.defineProperty(d, 'querySelectorAll', { value: (sel) => root.querySelectorAll(sel) });
    Object.defineProperty(d, 'body', { get: () => root });
  };
  document.body.append(f);
</script></body>`;

let browser: Browser, page: Page;
before(async () => {
  browser = await chromium.launch();
  page = await browser.newPage();
  await page.setContent(PAGE);
  await page.waitForFunction(() => document.querySelector('iframe')?.contentDocument?.readyState === 'complete');
  await page.waitForTimeout(200);
});
after(async () => { await browser?.close(); });

/** 和 daemon 的 snapshot 一样：每个 frame 各自编号 */
async function snapshot() {
  const frames = page.frames();
  const lists: string[] = [];
  for (let i = 0; i < frames.length; i++) {
    const d = await frames[i].evaluate(collect, { prefix: i === 0 ? '' : `${i}.`, max: 80 }).catch(() => null);
    if (d?.elements.length) lists.push(...d.elements);
  }
  return lists.join('\n');
}

describe('iframe 里编号、元素在主页面 Shadow DOM 里的页面（wujie）', () => {
  it('完整快照：主页面进入 Shadow DOM 编号，iframe 里读到的同一批元素不重复列出', async () => {
    const snap = await snapshot();
    assert.equal((snap.match(/input\[file\]/g) ?? []).length, 1);
    assert.equal((snap.match(/"发表"/g) ?? []).length, 1);
    assert.match(snap, /^\[\d+\] input\[file\].*\[文件上传\].*\[隐藏上传框\]/m);
    // 再来一次快照，编号不叠加、不丢
    assert.equal(await snapshot(), snap);
  });

  it('按编号点击、往隐藏上传框塞文件都能成功', async () => {
    const snap = await snapshot();
    const btn = snap.match(/\[(\d+)\] button/)![1];
    const input = snap.match(/\[(\d+)\] input\[file\]/)![1];
    await (await locateRef(page, btn)).click({ timeout: 3000 });
    assert.equal(await page.evaluate(() => document.getElementById('host')!.shadowRoot!.getElementById('pub')!.dataset.clicked), '1');
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ob-wujie-')), 'v.mp4');
    fs.writeFileSync(file, 'video');
    await uploadToElement(page, await locateRef(page, input), [file]);
    assert.equal(await page.evaluate(() => (document.getElementById('host')!.shadowRoot!.getElementById('up') as HTMLInputElement).files![0]?.name), 'v.mp4');
  });

  it('只有 iframe 编了号（主页面没编）：只在 iframe 自己的文档里找（旧做法）找不到，退回主页面就能找到', async () => {
    await page.evaluate(() => document.getElementById('host')!.shadowRoot!.querySelectorAll('[data-ob-ref]').forEach((e) => e.removeAttribute('data-ob-ref')));
    const d = await page.frames()[1].evaluate(collect, { prefix: '1.', max: 80 });
    const ref = d.elements.find((e: string) => e.includes('"发表"'))!.match(/\[(1\.\d+)\]/)![1];
    assert.equal(await page.frames()[1].locator(`[data-ob-ref="${ref}"]`).count(), 0);
    await (await locateRef(page, ref)).click({ timeout: 3000 });
    assert.equal(await page.evaluate(() => document.getElementById('host')!.shadowRoot!.getElementById('pub')!.dataset.clicked), '1');
  });

  it('普通页面里的 iframe 编号照旧只在那个 iframe 里找；编号格式不对、frame 不存在照旧报错', async () => {
    await assert.rejects(locateRef(page, 'abc'), /编号格式不对/);
    await assert.rejects(locateRef(page, '9.1'), /页面结构已经变化/);
    const plain = await browser.newPage();
    await plain.setContent('<button id=a>主页面</button><iframe srcdoc="<button>框内</button>"></iframe>');
    await plain.waitForTimeout(300);
    const frames = plain.frames();
    for (let i = 0; i < frames.length; i++) await frames[i].evaluate(collect, { prefix: i === 0 ? '' : `${i}.`, max: 20 });
    assert.equal(await (await locateRef(plain, '1.1')).innerText(), '框内');
    assert.equal(await (await locateRef(plain, '1')).innerText(), '主页面');
    await plain.close();
  });
});

describe('主页面自己用了开放的 Shadow DOM（Web Components）', () => {
  it('嵌套的 Shadow DOM 里的按钮、输入框、下拉都被编号，能点能填', async () => {
    const p = await browser.newPage();
    await p.setContent(`<button id=top onclick="this.dataset.c=1">外面</button><div id=h1></div><script>
      const a = document.getElementById('h1').attachShadow({ mode: 'open' });
      a.innerHTML = '<input id=name placeholder="名字"><div id=h2></div>';
      const b = a.getElementById('h2').attachShadow({ mode: 'open' });
      b.innerHTML = '<button id=deep onclick="this.dataset.c=1">里面的里面</button>';
    </script>`);
    const d = await p.mainFrame().evaluate(collect, { prefix: '', max: 50 });
    const list = d.elements.join('\n');
    assert.match(list, /"外面"/);
    assert.match(list, /input.*"名字"/);
    assert.match(list, /"里面的里面"/);
    const ref = (label: string) => list.match(new RegExp(`\\[(\\d+)\\][^\\n]*${label}`))![1];
    await (await locateRef(p, ref('里面的里面'))).click({ timeout: 3000 });
    await (await locateRef(p, ref('名字'))).fill('小廖', { timeout: 3000 });
    assert.equal(await p.evaluate(() => (document.getElementById('h1')!.shadowRoot!.getElementById('name') as HTMLInputElement).value), '小廖');
    assert.equal(await p.evaluate(() => document.getElementById('h1')!.shadowRoot!.getElementById('h2')!.shadowRoot!.getElementById('deep')!.dataset.c), '1');
    await p.close();
  });

  it('大块画布会被统计出来，让快照提示改用截图和坐标', async () => {
    const p = await browser.newPage();
    await p.setContent('<canvas width=600 height=400 style="width:600px;height:400px"></canvas>');
    const d = await p.mainFrame().evaluate(collect, { prefix: '', max: 50 });
    assert.equal(d.canvases, 1);
    await p.close();
  });
});

describe('自定义控件的状态（ARIA）', () => {
  it('开关、自定义复选框、标签页、切换按钮的选中和不可用都写进读数；原生复选框照旧', async () => {
    const p = await browser.newPage();
    await p.setContent(`
      <button role="switch" aria-checked="true">夜间模式</button>
      <div role="checkbox" aria-checked="false" tabindex="0">同意协议</div>
      <div role="checkbox" aria-checked="mixed" tabindex="0">全选</div>
      <div role="tab" aria-selected="true">推荐</div><div role="tab" aria-selected="false">关注</div>
      <button aria-pressed="true">加粗</button>
      <button aria-disabled="true">发布</button>
      <input type="checkbox" checked>`);
    const d = await p.evaluate(collect, { prefix: '', max: 50 });
    const line = (label: string) => d.elements.find((l: string) => l.includes(`"${label}"`)) ?? '';
    assert.match(line('夜间模式'), /\[已选中\]/);
    assert.match(line('同意协议'), /\[未选中\]/);
    assert.match(line('全选'), /\[部分选中\]/);
    assert.match(line('推荐'), /\[已选中\]/);
    assert.doesNotMatch(line('关注'), /已选中/);
    assert.match(line('加粗'), /\[已按下\]/);
    assert.match(line('发布'), /\[不可用\]/);
    assert.ok(d.elements.some((l: string) => /input\[checkbox\].*\[已选中\]/.test(l)));
    await p.close();
  });
});
