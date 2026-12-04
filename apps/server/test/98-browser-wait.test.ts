import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
// @ts-ignore Shared implementation used by the sandbox daemon.
import { collect, waitUntil } from '../../../sandbox/browser-dom.mjs';

/**
 * browser_wait 的条件等待：等上传、转码、提交完成时不经过模型反复截图。
 * 重点是准确性：不能把别处的、上一次留下的文字当成这次成功，失败要比成功优先，页面跳走、弹窗要交还给模型。
 */
const UPLOAD = `<!doctype html><body>
<p id="help">提示：上传成功后才能发布</p>
<div id="box" role="button"><span id="st">等待上传</span></div>
<script>
  window.run = (result, ms) => {
    const st = document.getElementById('st');
    st.textContent = '上传中 0%';
    let pct = 0;
    const t = setInterval(() => {
      pct += 25;
      st.textContent = '上传中 ' + pct + '%';
      if (pct >= 100) { clearInterval(t); st.textContent = result; }
    }, ms / 4);
  };
</script></body>`;

let browser: Browser, page: Page;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });
beforeEach(async () => {
  await page?.close().catch(() => {});
  page = await browser.newPage();
  await page.setContent(UPLOAD);
});

/** 和 daemon 的 snapshot 一样编号，拿到某个元素的编号 */
async function refOf(pattern: RegExp) {
  const d = await page.evaluate(collect, { prefix: '', max: 300 });
  const line = d.elements.find((l: string) => pattern.test(l));
  assert.ok(line, `找不到元素 ${pattern}：\n${d.elements.join('\n')}`);
  return line.match(/^\[([\d.]+)\]/)![1];
}

describe('browser_wait 条件等待', () => {
  it('上传 2 秒后成功：一次调用等到为止，不用猜秒数', async () => {
    const box = await refOf(/等待上传/);
    await page.evaluate(() => (window as any).run('上传成功', 2000));
    const r = await waitUntil(page, { until: ['上传成功'], failOn: ['上传失败'], ref: box, timeoutMs: 10_000 });
    assert.equal(r.result, 'met');
    assert.equal(r.matched, '上传成功');
    assert.ok(r.waitedSec >= 1.5 && r.waitedSec < 4, `等了 ${r.waitedSec} 秒`);
  });

  it('上传失败：提前返回失败，不会等到超时', async () => {
    const box = await refOf(/等待上传/);
    await page.evaluate(() => (window as any).run('上传失败：网络错误', 1000));
    const r = await waitUntil(page, { until: ['上传成功'], failOn: ['上传失败', '网络错误'], ref: box, timeoutMs: 30_000 });
    assert.equal(r.result, 'failed');
    assert.ok(r.waitedSec < 3);
  });

  it('成功和失败同时出现：按失败算', async () => {
    const box = await refOf(/等待上传/);
    setTimeout(() => { page.evaluate(() => { document.getElementById('st')!.textContent = '上传成功 1 个，上传失败 1 个'; }).catch(() => {}); }, 500);
    const r = await waitUntil(page, { until: ['上传成功'], failOn: ['上传失败'], ref: box, timeoutMs: 5000 });
    assert.equal(r.result, 'failed');
  });

  it('页面别处有同名提示语：不会被当成这次成功', async () => {
    await page.evaluate(() => (window as any).run('上传成功', 1500));
    // 整页找：提示语「上传成功后才能发布」开始前就在，返回 already，不是 met
    const loose = await waitUntil(page, { until: ['上传成功'], timeoutMs: 10_000 });
    assert.equal(loose.result, 'already');
    assert.equal(loose.which, 'until');
    assert.ok(loose.waitedSec < 1);
  });

  it('限定在上传框里：等到这次真正上传成功', async () => {
    const box = await refOf(/等待上传/);
    await page.evaluate(() => (window as any).run('上传成功', 1500));
    const r = await waitUntil(page, { until: ['上传成功'], failOn: ['上传失败'], ref: box, timeoutMs: 10_000 });
    assert.equal(r.result, 'met');
    assert.ok(r.waitedSec >= 1);
  });

  it('上一次留下的成功文字：不算这次，返回 already', async () => {
    await page.evaluate(() => { document.getElementById('st')!.textContent = '上传成功'; });
    const r = await waitUntil(page, { until: ['上传成功'], ref: await refOf(/上传成功/), timeoutMs: 3000 });
    assert.equal(r.result, 'already');
  });

  it('上一次留下的失败文字：也返回 already（which=failOn），不当成这次失败', async () => {
    await page.evaluate(() => { document.getElementById('st')!.textContent = '上传失败'; });
    const r = await waitUntil(page, { until: ['上传成功'], failOn: ['上传失败'], ref: await refOf(/上传失败/), timeoutMs: 3000 });
    assert.equal(r.result, 'already');
    assert.equal(r.which, 'failOn');
  });

  it('gone：「上传中」消失就返回', async () => {
    await page.evaluate(() => (window as any).run('处理完成', 1200));
    const r = await waitUntil(page, { gone: '上传中', timeoutMs: 10_000 });
    assert.equal(r.result, 'gone');
    assert.ok(r.waitedSec >= 0.8);
  });

  it('一闪而过的「100%」可能错过：和最终状态写在一起就不会漏', async () => {
    const box = await refOf(/等待上传/);
    await page.evaluate(() => (window as any).run('上传成功', 2000));
    const r = await waitUntil(page, { until: ['100%', '上传成功'], ref: box, timeoutMs: 10_000 });
    assert.equal(r.result, 'met');
    assert.ok(r.waitedSec >= 1.2);
  });

  it('一直没完成：到时间返回 timeout，不抛错', async () => {
    const r = await waitUntil(page, { until: ['上传成功'], ref: await refOf(/等待上传/), timeoutMs: 1500 });
    assert.equal(r.result, 'timeout');
    assert.ok(r.waitedSec >= 1.4 && r.waitedSec < 3);
  });

  it('等待中跳到别的页面（比如登录过期）：立即返回 navigated', async () => {
    await page.goto('data:text/html,<p>上传中</p>');
    setTimeout(() => { page.goto('data:text/html,<p>请重新登录</p>').catch(() => {}); }, 800);
    const r = await waitUntil(page, { until: ['上传成功'], timeoutMs: 15_000 });
    assert.equal(r.result, 'navigated');
    assert.ok(r.waitedSec < 5);
  });

  it('等待中弹出对话框：立即返回 dialog', async () => {
    let dialog: string | null = null;
    setTimeout(() => { dialog = 'alert：文件过大'; }, 700);
    const r = await waitUntil(page, { until: ['上传成功'], ref: await refOf(/等待上传/), timeoutMs: 15_000 }, { dialog: () => dialog });
    assert.equal(r.result, 'dialog');
    assert.equal(r.matched, 'alert：文件过大');
  });

  it('被新的操作打断：返回 cancelled', async () => {
    let cancelled = false;
    setTimeout(() => { cancelled = true; }, 600);
    const r = await waitUntil(page, { until: ['上传成功'], ref: await refOf(/等待上传/), timeoutMs: 15_000 }, { cancelled: () => cancelled });
    assert.equal(r.result, 'cancelled');
  });

  it('界面在 Shadow DOM 里（视频号这类微前端后台）也能读到文字', async () => {
    await page.setContent(`<!doctype html><body><div id="host"></div><script>
      const root = document.getElementById('host').attachShadow({ mode: 'open' });
      root.innerHTML = '<div><span id="s">上传中</span></div>';
      setTimeout(() => { root.getElementById('s').textContent = '上传成功'; }, 1000);
    </script></body>`);
    const r = await waitUntil(page, { until: ['上传成功'], timeoutMs: 10_000 });
    assert.equal(r.result, 'met');
    assert.equal(r.presentAtStart, undefined);
  });

  it('iframe 里的文字也能等到', async () => {
    await page.setContent(`<!doctype html><body><iframe srcdoc="<p id=s>上传中</p><script>setTimeout(()=>document.getElementById('s').textContent='发布成功',900)</script>"></iframe></body>`);
    const r = await waitUntil(page, { until: ['发布成功'], timeoutMs: 10_000 });
    assert.equal(r.result, 'met');
  });

  it('不给条件：报错，而不是静默干等', async () => {
    await assert.rejects(waitUntil(page, {}), /至少给出一个条件/);
  });
});
