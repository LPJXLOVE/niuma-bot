import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
// @ts-ignore Shared implementation used by the sandbox daemon.
import { collect, runSteps } from '../../../sandbox/browser-dom.mjs';
// @ts-ignore Shared implementation used by the sandbox daemon and Chrome extension.
import { acceptsBrowserDialog, runSteps as runEngine } from '../../../sandbox/browser-run.mjs';

process.env.SECRET_KEY ??= 'unit-test-key';
const { decide } = await import('../src/lib/policy.js');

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
