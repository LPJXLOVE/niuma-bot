import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { asSchema } from 'ai';
import { chromium, type Browser, type Page } from 'playwright';
// @ts-ignore Shared implementation used by the sandbox daemon.
import { collect, locateRef, runSteps, selectOn } from '../../../sandbox/browser-dom.mjs';
// @ts-ignore Shared implementation used by the sandbox daemon and Chrome extension.
import { acceptsBrowserDialog, runSteps as runEngine } from '../../../sandbox/browser-run.mjs';

process.env.SECRET_KEY ??= 'unit-test-key';
const { decide } = await import('../src/lib/policy.js');
const { browserRunInputSchema } = await import('../src/agent/tools/sandbox.js');

/**
 * browser_run：一串「动作 + 期望」由工具执行并核对，遇到第一个不符合期望的步骤停下。
 * 重点是准确性：点空了、输入没被接收、旧文字、重名元素、弹窗，都要在出事的那一步停下，后面的步骤不能再执行。
 */
const PAGE = `<!doctype html><body>
<h1>发布表单</h1>
<p id="tip">提示：保存成功后才能提交</p>
<label>标题 <input id="title" value="旧标题"></label><span id="count">3/80</span>
<label>简称 <input id="short" maxlength="4"></label>
<button id="next" onclick="document.getElementById('step2').hidden=false">下一步</button>
<button id="noop">没反应的按钮</button>
<div id="step2" hidden><p>第二步：确认信息</p>
  <button onclick="document.getElementById('dlg').hidden=false">打开设置</button>
</div>
<div id="dlg" hidden role="dialog"><p>设置</p><button onclick="document.getElementById('dlg').hidden=true;document.getElementById('st').textContent='设置已应用'">应用设置</button></div>
<button onclick="setTimeout(()=>{const t=document.createElement('p');t.textContent='保存成功';document.body.append(t)},800)">保存</button>
<button onclick="setTimeout(()=>{document.getElementById('st').textContent='上传失败：网络错误'},600)">坏的上传</button>
<button onclick="if(confirm('确定删除吗？'))document.getElementById('st').textContent='草稿已删除'">删除草稿</button>
<button>更多</button><button>更多</button>
<p id="st">初始状态</p>
<label><input type="radio" name="size" value="s"> 小份</label><label><input type="radio" name="size" value="m"> 中份</label>
<label><input type="checkbox" id="bacon"> 培根</label><label><input type="checkbox" id="locked" onclick="return false"> 锁定的选项</label>
<div role="switch" aria-checked="false" tabindex="0" onclick="this.setAttribute('aria-checked', this.getAttribute('aria-checked') !== 'true')">自动播放</div>
<script>
  const title = document.getElementById('title');
  title.addEventListener('change', () => { document.getElementById('count').textContent = title.value.length + '/80'; });
  window.clicked = [];
  document.addEventListener('click', (e) => { if (e.target.tagName === 'BUTTON') clicked.push(e.target.textContent); });
</script></body>`;

let browser: Browser, page: Page;
let dialogs: string[] = [];

/** 和 daemon 一样：弹窗只报一次 */
const hooks = () => {
  let seen = 0;
  return { dialog: () => (dialogs.length > seen ? dialogs[(seen = dialogs.length) - 1] : null) };
};
const clicked = () => page.evaluate(() => (window as any).clicked as string[]);

describe('browser_run：一次执行一串动作，逐步核对期望', () => {
  before(async () => { browser = await chromium.launch(); });
  after(async () => { await browser?.close(); });
  beforeEach(async () => {
    await page?.close().catch(() => {});
    page = await browser.newPage();
    dialogs = [];
    page.on('dialog', async (d) => {
      dialogs.push(`${d.type()}：${d.message()}`);
      await (acceptsBrowserDialog(d.type()) ? d.accept() : d.dismiss());
    });
    await page.setContent(PAGE);
    await page.evaluate(collect, { prefix: '', max: 300 });
  });
  it('顺利的流程一次走完：填标题（只在 change 时记录）、下一步、点后面才出现的按钮', async () => {
    const r = await runSteps(page, [
      { action: 'type', target: { label: '标题' }, text: '新的标题文字', expect: { text: '6/80' } },
      { action: 'click', target: { text: '下一步' }, expect: { text: '第二步' } },
      { action: 'click', target: { text: '打开设置' } },
      { action: 'click', target: { text: '应用设置' }, expect: { text: '设置已应用' } },
    ], hooks());
    assert.equal(r.ok, true, JSON.stringify(r.failed));
    assert.equal(r.completed, 4);
    assert.equal(await page.isHidden('#dlg'), true);
  });

  it('输入被页面接收：只在 change 时记录的字数跟着变', async () => {
    const r = await runSteps(page, [{ action: 'type', target: { label: '标题' }, text: '【测试】请勿发布', expect: { text: '8/80' } }], hooks());
    assert.equal(r.ok, true, JSON.stringify(r.failed));
  });

  it('点空了（页面没有任何变化）：停在这一步，后面的步骤不执行', async () => {
    const r = await runSteps(page, [
      { action: 'click', target: { text: '没反应的按钮' } },
      { action: 'click', target: { text: '下一步' } },
    ], hooks());
    assert.equal(r.ok, false);
    assert.equal(r.failed.step, 1);
    assert.match(r.failed.reason, /没有任何变化/);
    assert.deepEqual(await clicked(), ['没反应的按钮']);
  });

  it('明知不会变化的点击写 changed: false，可以继续', async () => {
    const r = await runSteps(page, [
      { action: 'click', target: { text: '没反应的按钮' }, expect: { changed: false } },
      { action: 'click', target: { text: '下一步' }, expect: { text: '第二步' } },
    ], hooks());
    assert.equal(r.ok, true, JSON.stringify(r.failed));
  });

  it('输入框没收下要填的内容（有字数上限）：停下并说明框里实际是什么', async () => {
    const r = await runSteps(page, [
      { action: 'type', target: { label: '简称' }, text: '超过四个字的简称' },
      { action: 'click', target: { text: '下一步' } },
    ], hooks());
    assert.equal(r.ok, false);
    assert.equal(r.failed.step, 1);
    assert.match(r.failed.reason, /输入框里是「超过四个」/);
    assert.ok(r.results[0].waitedSec < 3.5, `值不对时不要等满超时：等了 ${r.results[0].waitedSec} 秒`);
  });

  it('期望的文字页面上本来就有（提示语里的「保存成功」）：只认这次新出现的', async () => {
    const r = await runSteps(page, [{ action: 'click', target: { text: '保存' }, expect: { text: '保存成功' }, timeoutSec: 5 }], hooks());
    assert.equal(r.ok, true, JSON.stringify(r.failed));
    assert.ok((r.results[0].waitedSec ?? 0) >= 0.7, '要等到真正保存完成，不能被提示语提前满足');
  });

  it('状态在原处被替换（「处理成功」→「处理中」→「处理成功」）：也算这次新出现', async () => {
    await page.evaluate(() => {
      document.getElementById('st')!.textContent = '处理成功';
      const b = document.createElement('button');
      b.textContent = '再处理一次';
      b.onclick = () => { const st = document.getElementById('st')!; st.textContent = '处理中'; setTimeout(() => { st.textContent = '处理成功'; }, 1000); };
      document.body.append(b);
    });
    const r = await runSteps(page, [{ action: 'click', target: { text: '再处理一次' }, expect: { text: '处理成功' }, timeoutSec: 5 }], hooks());
    assert.equal(r.ok, true, JSON.stringify(r.failed));
    assert.ok(r.results[0].waitedSec >= 0.9, '要等到真正处理完，不能被旧的「处理成功」提前满足');
  });

  it('什么都没触发时，提示语里的旧文字不会被当成成功', async () => {
    const r = await runSteps(page, [{ action: 'wait', expect: { text: '保存成功' }, timeoutSec: 2 }], hooks());
    assert.equal(r.ok, false);
    assert.match(r.failed.reason, /没有新出现「保存成功」/);
  });

  it('出现失败文字：立刻停下，不等到超时', async () => {
    const t0 = Date.now();
    const r = await runSteps(page, [
      { action: 'click', target: { text: '坏的上传' }, expect: { text: '上传成功', failOn: ['上传失败', '网络错误'] }, timeoutSec: 30 },
      { action: 'click', target: { text: '下一步' } },
    ], hooks());
    assert.equal(r.ok, false);
    assert.match(r.failed.reason, /上传失败|网络错误/);
    assert.ok(Date.now() - t0 < 5000);
    assert.ok(r.failed.newText.some((l: string) => l.includes('上传失败')), '告诉模型页面上新出现了什么');
    assert.ok(!(await clicked()).includes('下一步'));
  });

  it('勾选框、单选框、开关：即使写了 changed: false，也自动核对点完是否选中', async () => {
    const r = await runSteps(page, [
      { action: 'click', target: { label: '中份' }, expect: { changed: false } },
      { action: 'click', target: { label: '培根' }, expect: { changed: false } },
      { action: 'click', target: { text: '自动播放' } },
    ], hooks());
    assert.equal(r.ok, true, JSON.stringify(r.failed));
    assert.equal(await page.isChecked('input[value=m]'), true);
    assert.equal(await page.isChecked('#bacon'), true);
    assert.equal(await page.getAttribute('[role=switch]', 'aria-checked'), 'true');
  });

  it('点了勾选框但没勾上（被页面拦住）：停下，后面的步骤不执行', async () => {
    const r = await runSteps(page, [
      { action: 'click', target: { label: '锁定的选项' }, expect: { changed: false } },
      { action: 'click', target: { text: '下一步' } },
    ], hooks());
    assert.equal(r.ok, false);
    assert.equal(r.failed.step, 1);
    assert.match(r.failed.reason, /勾选状态没有变化/);
    assert.ok(!(await clicked()).includes('下一步'));
  });

  it('已经选中的单选项再点一次：仍是选中，算成功', async () => {
    await page.check('input[value=s]');
    const r = await runSteps(page, [{ action: 'click', target: { label: '小份' } }], hooks());
    assert.equal(r.ok, true, JSON.stringify(r.failed));
  });

  it('按文字找到多个同名按钮：不猜，报错；加 nth 才执行', async () => {
    const r = await runSteps(page, [{ action: 'click', target: { text: '更多' } }], hooks());
    assert.equal(r.ok, false);
    assert.match(r.failed.reason, /有 2 个「更多」/);
    assert.deepEqual(await clicked(), []);
    const r2 = await runSteps(page, [{ action: 'click', target: { text: '更多', nth: 1 }, expect: { changed: false } }], hooks());
    assert.equal(r2.ok, true, JSON.stringify(r2.failed));
  });

  it('找不到元素：停下，不点别的', async () => {
    const r = await runSteps(page, [{ action: 'click', target: { text: '不存在的按钮' } }], hooks());
    assert.equal(r.ok, false);
    assert.match(r.failed.reason, /找不到「不存在的按钮」/);
  });

  it('点到的必须就是审批看过的那段文字：不按包含找、不换一种描述、不点只含这段字的大按钮', async () => {
    await page.setContent(`<body>
      <button aria-label="发布作品" onclick="window.hit.push('aria')">✓</button>
      <button onclick="window.hit.push('span')">发布<span>正片</span></button>
      <label>标题（必填） <input id="t"></label>
      <script>window.hit = []</script></body>`);
    const hit = () => page.evaluate(() => (window as any).hit as string[]);
    // label 按包含会找到「发布作品」，审批只看到了「作品」
    let r = await runSteps(page, [{ action: 'click', target: { label: '作品' }, expect: { changed: false } }], hooks());
    assert.equal(r.ok, false);
    assert.match(r.failed.reason, /找不到「作品」/);
    // text 找不到，不能悄悄换成 label 去找（审批看的是 text）
    r = await runSteps(page, [{ action: 'click', target: { text: '取消', label: '发布作品' }, expect: { changed: false } }], hooks());
    assert.equal(r.ok, false);
    assert.match(r.failed.reason, /找不到「取消」/);
    // 「正片」只是「发布正片」按钮里的一段字
    r = await runSteps(page, [{ action: 'click', target: { text: '正片' }, expect: { changed: false } }], hooks());
    assert.equal(r.ok, false);
    assert.match(r.failed.reason, /是「发布正片」的一部分/);
    assert.deepEqual(await hit(), []);
    // 只填字（不提交）仍然可以按包含找输入框
    r = await runSteps(page, [{ action: 'type', target: { label: '标题' }, text: 'abc' }], hooks());
    assert.equal(r.ok, true, JSON.stringify(r.failed));
    // 写完整的敏感控件名称：批准实际控件后才点击
    r = await runSteps(page, [{ action: 'click', target: { text: '发布作品' }, expect: { changed: false } }], hooks());
    assert.equal(r.ok, false);
    assert.deepEqual(await hit(), []);
    r = await runSteps(page, [{ action: 'click', target: { text: '发布作品' }, expect: { changed: false } }], { ...hooks(), confirmedAction: r.confirmation });
    assert.equal(r.ok, true, JSON.stringify(r.failed));
    assert.deepEqual(await hit(), ['aria']);
  });

  it('标签里嵌着下拉框（<label>分区 <select>）：按「分区」能选中，不被下拉框的选项文字干扰', async () => {
    await page.setContent(`<label>分区 <select id="sel"><option>甲</option><option>乙</option></select></label>`);
    const r = await runSteps(page, [{ action: 'select', target: { label: '分区' }, value: '乙' }], hooks());
    assert.equal(r.ok, true, JSON.stringify(r.failed));
    assert.equal(await page.inputValue('#sel'), '乙');
    // 留下的临时标记不影响下一次查找
    const r2 = await runSteps(page, [{ action: 'select', target: { label: '分区' }, value: '甲' }], hooks());
    assert.equal(r2.ok, true, JSON.stringify(r2.failed));
    assert.equal(await page.locator('[data-ob-find]').count(), 1);
  });

  it('弹出确认框：停下交给模型，后面按「没有弹窗」写的步骤不再执行', async () => {
    const steps = [
      { action: 'click', target: { text: '删除草稿' }, expect: { changed: false } },
      { action: 'click', target: { text: '下一步' } },
    ];
    const pending = await runSteps(page, steps, hooks());
    assert.deepEqual(await clicked(), []);
    assert.ok(pending.confirmation);
    const r = await runSteps(page, steps, { ...hooks(), confirmedAction: pending.confirmation });
    assert.equal(r.ok, false);
    assert.match(r.failed.reason, /对话框.*确定删除吗/);
    assert.equal(await page.locator('#st').innerText(), '初始状态');
    assert.ok(!(await clicked()).includes('下一步'));
  });

  it('按回车提交 iframe 内的 POST 表单时核对实际目的地，批准后表单变化则停下', async () => {
    await page.setContent(`<iframe srcdoc="<form method='post' action='https://example.test/form'>
      <input name='draft' value='初始草稿'><input type='password' name='secret' value='never-export-this'>
      <button>继续</button></form>"></iframe>`);
    const draft = page.frameLocator('iframe').locator('input[name=draft]');
    await draft.focus();
    const steps = [{ action: 'press', key: 'Enter' }];
    const first = await runSteps(page, steps, hooks());
    assert.equal(first.confirmation.formAction, 'https://example.test/form');
    assert.equal(first.confirmation.method, 'post');
    assert.doesNotMatch(JSON.stringify(first.confirmation), /never-export-this|初始草稿/);
    await draft.fill('修改草稿');
    const resumed = await runSteps(page, steps, { ...hooks(), confirmedAction: first.confirmation });
    assert.equal(resumed.completed, 0);
    assert.match(resumed.failed.reason, /已变化/);
  });

  it('用快照编号指定元素也可以', async () => {
    const d = await page.evaluate(collect, { prefix: '', max: 300 });
    const ref = d.elements.find((l: string) => l.includes('"下一步"')).match(/^\[(\d+)\]/)[1];
    const r = await runSteps(page, [{ action: 'click', target: { ref }, expect: { text: '第二步' } }], hooks());
    assert.equal(r.ok, true, JSON.stringify(r.failed));
  });

  describe('select 用在单选框、勾选框、开关上：确保选中', () => {
    // 和 httpbin 的表单一样：一组选项放在 fieldset 里，标题是 legend
    const FORM = `<form>
      <p><label>Customer name: <input name="custname"></label></p>
      <fieldset><legend>Pizza Size</legend>
        <p><label><input type="radio" name="size" value="small"> Small</label></p>
        <p><label><input type="radio" name="size" value="medium"> Medium</label></p>
      </fieldset>
      <fieldset><legend>Pizza Toppings</legend>
        <p><label><input type="checkbox" name="topping" value="bacon"> Bacon</label></p>
        <p><label><input type="checkbox" name="topping" value="cheese"> Extra Cheese</label></p>
      </fieldset>
      <fieldset><legend>Need cutlery</legend>
        <label><input type="radio" name="cut" value="y"> Yes</label><label><input type="radio" name="cut" value="n"> No</label>
      </fieldset>
      <fieldset><legend>Gift wrap</legend>
        <label><input type="radio" name="gift" value="y"> Yes</label><label><input type="radio" name="gift" value="n"> No</label>
      </fieldset>
      <div role="radiogroup" aria-label="Crust"><div role="radio" aria-checked="false" tabindex="0">Thin</div><div role="radio" aria-checked="false" tabindex="0">Thick</div></div>
      <label class="pretty"><input type="radio" name="spice" value="hot" style="display:none"><span>Hot</span></label>
      <div role="combobox" aria-haspopup="listbox" aria-label="City" tabindex="0">请选择</div>
      <button type="submit">Submit order</button>
    </form>
    <script>
      for (const g of document.querySelectorAll('[role=radiogroup]')) g.addEventListener('click', (e) => {
        for (const r of g.querySelectorAll('[role=radio]')) r.setAttribute('aria-checked', String(r === e.target));
      });
      window.submitted = false;
      document.querySelector('form').addEventListener('submit', (e) => { e.preventDefault(); window.submitted = true; });
    </script>`;
    beforeEach(async () => {
      await page.setContent(FORM);
      await page.evaluate(collect, { prefix: '', max: 300 });
    });

    it('模型那次的写法：目标就是单选框 Medium，value 也写 Medium（原来报「不是 <select>」）', async () => {
      const r = await runSteps(page, [
        { action: 'type', target: { label: 'Customer name:' }, text: '测试员', expect: { changed: true } },
        { action: 'select', target: { label: 'Medium' }, value: ['Medium'], expect: { changed: true } },
        { action: 'click', target: { label: 'Bacon' }, expect: { changed: true } },
      ], hooks());
      assert.equal(r.ok, true, JSON.stringify(r.failed));
      assert.equal(await page.isChecked('input[value=medium]'), true);
      assert.equal(await page.isChecked('input[value=bacon]'), true);
      assert.equal(await page.evaluate(() => (window as any).submitted), false);
    });

    it('目标写这组的标题（legend 文字或标签），按值在组里找选项；勾选框可以一次选多个', async () => {
      const r = await runSteps(page, [
        { action: 'select', target: { text: 'Pizza Size' }, value: 'Small' },
        { action: 'select', target: { label: 'Pizza Toppings' }, value: ['Bacon', 'Extra Cheese'] },
      ], hooks());
      assert.equal(r.ok, true, JSON.stringify(r.failed));
      assert.equal(await page.isChecked('input[value=small]'), true);
      assert.equal(await page.isChecked('input[value=bacon]'), true);
      assert.equal(await page.isChecked('input[value=cheese]'), true);
    });

    it('值也可以写选项的 value（medium）', async () => {
      const r = await runSteps(page, [{ action: 'select', target: { label: 'Pizza Size' }, value: 'medium' }], hooks());
      assert.equal(r.ok, true, JSON.stringify(r.failed));
      assert.equal(await page.isChecked('input[value=medium]'), true);
    });

    it('已经勾上的勾选框再「选」一次：保持勾选，不会被点掉', async () => {
      await page.check('input[value=bacon]');
      const r = await runSteps(page, [{ action: 'select', target: { label: 'Bacon' }, value: 'Bacon' }], hooks());
      assert.equal(r.ok, true, JSON.stringify(r.failed));
      assert.equal(await page.isChecked('input[value=bacon]'), true);
    });

    it('同名的「Yes」在两组里：按组标题只选这一组的，不碰另一组', async () => {
      const r = await runSteps(page, [{ action: 'select', target: { label: 'Gift wrap' }, value: 'Yes' }], hooks());
      assert.equal(r.ok, true, JSON.stringify(r.failed));
      assert.equal(await page.isChecked('input[name=gift][value=y]'), true);
      assert.equal(await page.isChecked('input[name=cut][value=y]'), false);
    });

    it('ARIA 写的单选组（role=radiogroup / radio）', async () => {
      const r = await runSteps(page, [{ action: 'select', target: { label: 'Crust' }, value: 'Thick' }], hooks());
      assert.equal(r.ok, true, JSON.stringify(r.failed));
      assert.equal(await page.getAttribute('text=Thick', 'aria-checked'), 'true');
    });

    it('美化过、原生 input 被藏起来的单选框：点它的 label', async () => {
      const r = await runSteps(page, [{ action: 'select', target: { text: 'Hot' }, value: 'Hot' }], hooks());
      assert.equal(r.ok, true, JSON.stringify(r.failed));
      assert.equal(await page.isChecked('input[value=hot]'), true);
    });

    it('目标是选项 Small，值却是 Medium：不猜，报错', async () => {
      const r = await runSteps(page, [{ action: 'select', target: { label: 'Small' }, value: 'Medium' }], hooks());
      assert.equal(r.ok, false);
      assert.match(r.failed.reason, /目标本身是选项「Small」/);
      assert.equal(await page.isChecked('input[value=medium]'), false);
    });

    it('组里没有这个值：报错，什么都不点', async () => {
      const r = await runSteps(page, [{ action: 'select', target: { label: 'Pizza Size' }, value: 'Large' }], hooks());
      assert.equal(r.ok, false);
      assert.match(r.failed.reason, /找不到选项「Large」/);
      assert.equal(await page.locator('input[name=size]:checked').count(), 0);
    });

    it('网页自己做的下拉框：不猜，告诉模型先点开再点选项', async () => {
      const r = await runSteps(page, [{ action: 'select', target: { ref: await refOf('City') }, value: '上海' }], hooks());
      assert.equal(r.ok, false);
      assert.match(r.failed.reason, /先 click 打开/);
    });

    it('单独的 browser_select（按编号）走同一套判断', async () => {
      await selectOn(page, await locateRef(page, await refOf('Medium')), ['Medium']);
      assert.equal(await page.isChecked('input[value=medium]'), true);
      await page.check('input[value=bacon]');
      await selectOn(page, await locateRef(page, await refOf('Bacon')), ['Bacon']);
      assert.equal(await page.isChecked('input[value=bacon]'), true);
    });

    const refOf = async (name: string) => {
      const d = await page.evaluate(collect, { prefix: '', max: 300 });
      return d.elements.find((l: string) => l.includes(`"${name}"`)).match(/^\[(\d+)\]/)[1];
    };
  });

  it('不认识的动作、超过 20 步：报错', async () => {
    const r = await runSteps(page, [{ action: 'fly' }], hooks());
    assert.equal(r.ok, false);
    assert.match(r.failed.reason, /不支持的动作/);
    await assert.rejects(runSteps(page, Array(21).fill({ action: 'scroll' })), /最多 20 步/);
  });
});

describe('browser_run 执行时审批', () => {
  const state = { url: 'https://example.test/edit', frameUrl: 'https://example.test/edit', document: 'doc', control: 3, names: ['发布'], revision: 4 };
  const steps = [{ action: 'click', target: { ref: '1' }, expect: { changed: false } }];
  const makeDriver = (live = state) => {
    let clicks = 0;
    const driver = {
      read: async () => ({ url: live.url, text: '', form: '', pages: 1 }),
      resolve: async () => '1',
      inspect: async () => live,
      toggle: async () => null,
      click: async () => { clicks++; },
      settle: async () => {},
    };
    return { driver, clicks: () => clicks };
  };

  it('按实际控件暂停，即使调用只提供了旧编号；批准后也只放行当前一步', async () => {
    const { driver, clicks } = makeDriver();
    const first = await runEngine(steps, driver);
    assert.equal(clicks(), 0);
    assert.equal(first.confirmation.names[0], '发布');
    const resumed = await runEngine([...steps, ...steps], driver, { confirmedAction: first.confirmation });
    assert.equal(clicks(), 1);
    assert.equal(resumed.completed, 1);
    assert.ok(resumed.confirmation);
  });

  it('审批期间更换页面、同名控件或表单内容时停止', async () => {
    const { confirmation } = await runEngine(steps, makeDriver().driver);
    for (const change of [{ url: 'https://example.test/other' }, { document: 'new' }, { control: 5 }, { revision: 6 }, { names: ['其他控件'] }]) {
      const { driver, clicks } = makeDriver({ ...state, ...change });
      const resumed = await runEngine(steps, driver, { confirmedAction: confirmation });
      assert.equal(clicks(), 0);
      assert.match(resumed.failed.reason, /已变化/);
    }
  });

  it('预审要求询问时，即使实际标签没有风险词也会按实际控件确认', async () => {
    const { driver, clicks } = makeDriver({ ...state, names: ['下一步'] });
    const paused = await runEngine(steps, driver, { approvalSteps: [0] });
    assert.equal(clicks(), 0);
    assert.deepEqual(paused.confirmation.names, ['下一步']);
  });

  it('保守处理原生弹窗：只有 alert 关闭时会接受', () => {
    assert.equal(acceptsBrowserDialog('alert'), true);
    for (const type of ['confirm', 'prompt', 'beforeunload']) assert.equal(acceptsBrowserDialog(type), false);
  });
});

describe('browser_run 的审批：批量执行不能绕过审批', () => {
  const smart = { approvalMode: 'smart', alwaysAllow: [] as string[], approvalRules: [] as any[] };
  const ask = { ...smart, approvalMode: 'ask' };
  // 注意：「投稿」不在智能模式的风险词里（2026-12-03 决定不扩大风险词），这里用含「发布」的按钮
  const labels = new Map([['5', '立即发布'], ['3', '下一步']]);

  it('都是普通操作：放行', () => {
    const d = decide(smart, 'browser_run', { steps: [
      { action: 'type', target: { label: '标题' }, text: 'x' },
      { action: 'click', target: { ref: '3' } },
      { action: 'wait', expect: { text: '完成' } },
    ] }, labels);
    assert.equal(d.action, 'allow');
  });

  it('其中一步点「立即发布」（编号或文字指定）：整串要问，并指出第几步', () => {
    const byRef = decide(smart, 'browser_run', { steps: [{ action: 'type', target: { label: '标题' }, text: 'x' }, { action: 'click', target: { ref: '5' } }] }, labels);
    assert.equal(byRef.action, 'ask');
    assert.match(byRef.reason, /第 2 步/);
    const byText = decide(smart, 'browser_run', { steps: [{ action: 'click', target: { text: '发布' } }] }, labels);
    assert.equal(byText.action, 'ask');
  });

  it('上传文件：和单独上传一样要问', () => {
    assert.equal(decide(smart, 'browser_run', { steps: [{ action: 'upload', target: { ref: '3' }, paths: ['/workspace/a.mp4'] }] }, labels).action, 'ask');
  });

  it('支持执行时确认时，只延后智能风险判断，保留用户配置的询问规则', () => {
    const deferred: number[] = [];
    const caps = { deferBrowserApproval: (step: number) => deferred.push(step) };
    const input = { steps: [{ action: 'click', target: { ref: '3' } }, { action: 'click', target: { ref: '5' } }] };
    assert.equal(decide(smart, 'browser_run', input, labels, undefined, caps).action, 'allow');
    assert.deepEqual(deferred, [1]);
    const withRule = { ...smart, approvalRules: [{ effect: 'ask' as const, tool: 'browser_click', pattern: '立即发布' }] };
    deferred.length = 0;
    assert.equal(decide(withRule, 'browser_run', input, labels, undefined, caps).action, 'ask');
    assert.deepEqual(deferred, []);
  });

  it('「每次都确认」模式：要问', () => {
    assert.equal(decide(ask, 'browser_run', { steps: [{ action: 'click', target: { ref: '3' } }] }, labels).action, 'ask');
  });

  it('不认识的动作：要问', () => {
    assert.equal(decide(smart, 'browser_run', { steps: [{ action: 'fly' }] }, labels).action, 'ask');
  });
});

describe('browser_run 入参 Schema：宽容归一化与 JSON Schema 导出', () => {
  const schema = asSchema(browserRunInputSchema);

  it('导出的 JSON Schema 带有关键字段说明，且 step/expect 允许附带字段通过客户端 AJV', async () => {
    const js = (await schema.jsonSchema) as any;
    assert.match(js.properties.view.description, /elements.*full.*none/);
    assert.match(js.properties.steps.items.properties.timeoutSec.description, /step 顶层/);
    assert.match(js.properties.steps.items.properties.expect.description, /timeoutSec/);
    assert.notEqual(js.properties.steps.items.additionalProperties, false);
    assert.notEqual(js.properties.steps.items.properties.expect.additionalProperties, false);
  });

  it('view 传 "visual" 等非枚举值时自动回退为 "elements"，合法值保持不变', async () => {
    const v1 = await schema.validate!({ steps: [{ action: 'scroll', direction: 'up' }], view: 'visual' });
    assert.equal(v1.success, true);
    assert.equal((v1 as any).value.view, 'elements');

    const v2 = await schema.validate!({ steps: [{ action: 'scroll', direction: 'up' }], view: 'FULL' });
    assert.equal(v2.success, true);
    assert.equal((v2 as any).value.view, 'full');

    const v3 = await schema.validate!({ steps: [{ action: 'scroll', direction: 'up' }] });
    assert.equal(v3.success, true);
    assert.equal((v3 as any).value.view, undefined);
  });

  it('把错位的 expect.timeoutSec 提升到 step.timeoutSec，并把 step.failOn/changed/until 归位到 expect', async () => {
    const r1 = await schema.validate!({
      steps: [{
        action: 'click',
        target: { ref: '18' },
        expect: { text: ['已发表', '发表成功'], failOn: ['发表失败'], timeoutSec: 90 },
      }],
    });
    assert.equal(r1.success, true);
    assert.deepEqual((r1 as any).value.steps[0], {
      action: 'click',
      target: { ref: '18' },
      expect: { text: ['已发表', '发表成功'], failOn: ['发表失败'] },
      timeoutSec: 90,
    });

    const r2 = await schema.validate!({
      steps: [{
        action: 'click',
        target: { placeholder: '添加描述' },
        failOn: ['发表失败'],
        changed: false,
        until: ['完成'],
      }],
      view: 'none',
    });
    assert.equal(r2.success, true);
    assert.deepEqual((r2 as any).value, {
      steps: [{
        action: 'click',
        target: { placeholder: '添加描述' },
        expect: { text: ['完成'], failOn: ['发表失败'], changed: false },
      }],
      view: 'none',
    });
  });

  it('target.ref 传数字（如 16）时自动归一化为字符串 "16"', async () => {
    const res = await schema.validate!({
      steps: [{
        action: 'upload',
        target: { ref: 16 },
        paths: ['/workspace/.bots/bot_lxh49gda8jw3z7uc/douyin/EP-45/video.mp4'],
        timeoutSec: 300,
        expect: { text: ['填写作品标题', '上传成功'], failOn: ['上传失败', '视频审核未通过'] },
      }],
      view: 'none',
    });
    assert.equal(res.success, true);
    assert.equal((res as any).value.steps[0].target.ref, '16');
    assert.equal((res as any).value.view, 'none');
  });

  it('steps 为空或非法 action 仍然拒绝', async () => {
    const empty = await schema.validate!({ steps: [] });
    assert.equal(empty.success, false);
    const badAction = await schema.validate!({ steps: [{ action: 'fly' }] });
    assert.equal(badAction.success, false);
  });
});
