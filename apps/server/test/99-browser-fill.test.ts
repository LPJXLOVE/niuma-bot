import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
// @ts-ignore Shared implementation used by the sandbox daemon.
import { fillField } from '../../../sandbox/browser-dom.mjs';
// @ts-ignore Shared implementation injected into browser pages.
import { collect } from '../../../sandbox/browser-page.mjs';

/**
 * B站投稿页的标题只在 change 时记下（字数「20/80」不跟着变）：只 fill 的话输入框看着改了，提交的还是旧标题。
 * 填完补发 change，但焦点不离开：带下拉建议的输入框一失去焦点，建议列表就关了。
 */
const PAGE = `<!doctype html><body>
<input id="title" value="mug_classifier_final"><span id="count">20/80</span>
<input id="tag" placeholder="按回车键Enter创建标签"><ul id="suggest" hidden><li>人工智能</li></ul>
<textarea id="desc"></textarea><span id="desc-count">0/2000</span>
<div id="rich" contenteditable="true">旧文本</div><span id="rich-events"></span>
<div id="wx-desc" contenteditable data-placeholder="添加描述"></div>
<script>
  const title = document.getElementById('title');
  title.addEventListener('change', () => { document.getElementById('count').textContent = title.value.length + '/80'; });
  const tag = document.getElementById('tag'), suggest = document.getElementById('suggest');
  tag.addEventListener('input', () => { suggest.hidden = !tag.value; });
  tag.addEventListener('blur', () => { suggest.hidden = true; });
  const desc = document.getElementById('desc');
  desc.addEventListener('change', () => { document.getElementById('desc-count').textContent = desc.value.length + '/2000'; });
  const rich = document.getElementById('rich'), richEvents = document.getElementById('rich-events');
  rich.addEventListener('beforeinput', (e) => { if (e.data) richEvents.textContent += e.data; });
</script></body>`;

let browser: Browser, page: Page;
before(async () => {
  browser = await chromium.launch();
  page = await browser.newPage();
  await page.setContent(PAGE);
});
after(async () => { await browser?.close(); });

describe('浏览器输入：网站要真正记下输入的值', () => {
  it('只在 change 时记录的标题：填完网站也记下了新标题', async () => {
    await fillField(page.locator('#title'), '【测试】请勿发布');
    assert.equal(await page.inputValue('#title'), '【测试】请勿发布');
    assert.equal(await page.textContent('#count'), '8/80');
  });

  it('多行文本框同样生效', async () => {
    await fillField(page.locator('#desc'), '一段简介');
    assert.equal(await page.textContent('#desc-count'), '4/2000');
  });

  it('焦点留在输入框里：带下拉建议的输入框，建议列表不会被关掉', async () => {
    await fillField(page.locator('#tag'), '人工');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'tag');
    assert.equal(await page.isHidden('#suggest'), false);
  });

  it('contenteditable 富文本区：通过真实键盘插入触发 beforeinput 并替换旧文本', async () => {
    await fillField(page.locator('#rich'), '第一行简介 #脑洞实验室');
    assert.equal((await page.textContent('#rich'))?.trim(), '第一行简介 #脑洞实验室');
    assert.match(await page.textContent('#rich-events') ?? '', /第一行简介 #脑洞实验室/);
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'rich');
  });

  it('无值 contenteditable（如微信视频号描述框）：快照能采集到 ref 且可直接填充', async () => {
    const res = await page.evaluate(collect, { prefix: '', max: 100, stable: false, base: 0 });
    const ref = await page.locator('#wx-desc').getAttribute('data-ob-ref');
    assert.ok(ref, '裸 contenteditable 元素应被 collect 编号');
    assert.ok(res.elements.some((line: string) => line.startsWith(`[${ref}] `)));
    await fillField(page.locator(`[data-ob-ref="${ref}"]`), '霍去病 #历史故事 #山河旧事录');
    assert.equal((await page.textContent('#wx-desc'))?.trim(), '霍去病 #历史故事 #山河旧事录');
  });
});
