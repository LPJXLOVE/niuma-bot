/**
 * 手机读数如实交代状态（src/mobile/state.ts）：读得到的标出来，读不到的明说。
 * 声明面板的界面结构是 2026-11-30 在 Pixel 5 上抓的真实结果：「含 AI 合成内容」明明选上了，
 * 结构里却是 checked=false、selected=false，未选中的空心圆连节点都没有——只能看图。
 */
import './unit-env.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { formatTextTree, parsePortalJson, parseUiAutomatorXml } from '../src/mobile/adb.ts';
import { formatIosTextTree, parseWdaSourceXml } from '../src/mobile/ios.ts';
import { reportsSelection, selectedFromDesc, selectionNote } from '../src/mobile/state.ts';

const meta = { width: 1080, height: 2340, pkg: 'com.example' };
const node = (attrs: Record<string, string>) =>
  `<node ${Object.entries({ text: '', 'content-desc': '', class: 'android.view.View', clickable: 'false', checkable: 'false', checked: 'false', selected: 'false', enabled: 'true', bounds: '[0,0][100,100]', ...attrs })
    .map(([k, v]) => `${k}="${v}"`)
    .join(' ')} />`;

describe('手机读数里的状态', () => {
  it('小红书声明面板（真实结构）：没有任何元素报告选中状态，读数末尾说明以截图为准', () => {
    const xml = readFileSync(new URL('./fixtures/xhs-declaration-panel.xml', import.meta.url), 'utf8');
    const els = parseUiAutomatorXml(xml);
    assert.ok(els.some((e) => e.label === '含 AI 合成内容'));
    assert.equal(reportsSelection(els), false);
    assert.doesNotMatch(formatTextTree(els, meta), /已勾选|已选中/);
    assert.match(selectionNote(false, true), /以附图为准/);
    assert.match(selectionNote(false, false), /mobile_screenshot/);
  });

  it('Android 原生控件：勾选、选中、不可用都标出来；没有文字的开关也保留', () => {
    const xml = [
      node({ text: '我', class: 'android.view.ViewGroup', clickable: 'true', selected: 'true' }),
      node({ text: '首页', class: 'android.view.ViewGroup', clickable: 'true' }),
      node({ class: 'android.widget.Switch', checkable: 'true', checked: 'true' }),
      node({ text: '同意协议', class: 'android.widget.CheckBox', clickable: 'true', checkable: 'true' }),
      node({ text: '发布', class: 'android.widget.Button', clickable: 'true', enabled: 'false' }),
      node({ 'content-desc': '已选定笔记', class: 'android.view.ViewGroup' }),
    ].join('');
    const tree = formatTextTree(parseUiAutomatorXml(xml), meta);
    assert.match(tree, /\] 我 <已选中,可点击>/);
    assert.match(tree, /\] 首页 <可点击>/);
    assert.match(tree, /\] Switch <已勾选>/);
    assert.match(tree, /\] 同意协议 <未勾选,可点击>/);
    assert.match(tree, /\] 发布 <不可用,可点击>/);
    assert.match(tree, /\] 已选定笔记 .*<已选中>/);
    assert.equal(reportsSelection(parseUiAutomatorXml(xml)), true);
  });

  it('DroidRun Portal 的 JSON 也读状态', () => {
    const els = parsePortalJson(JSON.stringify([{ text: '夜间模式', className: 'android.widget.Switch', isClickable: true, isCheckable: true, isChecked: false, bounds: '[0,0][100,100]', children: [] }]))!;
    assert.match(formatTextTree(els, meta), /夜间模式 <未勾选,可点击>/);
  });

  it('iOS：开关的 value 读成勾选状态而不是文字；置灰的按钮保留并标「不可用」', () => {
    const xml = [
      '<XCUIElementTypeSwitch type="XCUIElementTypeSwitch" name="通知" label="通知" value="1" enabled="true" visible="true" x="0" y="0" width="50" height="30"/>',
      '<XCUIElementTypeButton type="XCUIElementTypeButton" name="发布" label="发布" enabled="false" visible="true" x="0" y="40" width="80" height="30"/>',
      '<XCUIElementTypeButton type="XCUIElementTypeButton" name="推荐" label="推荐" selected="true" enabled="true" visible="true" x="0" y="80" width="80" height="30"/>',
      '<XCUIElementTypeButton type="XCUIElementTypeButton" name="隐藏" label="隐藏" enabled="true" visible="false" x="0" y="120" width="80" height="30"/>',
    ].join('');
    const els = parseWdaSourceXml(xml);
    const tree = formatIosTextTree(els, { width: 390, height: 844 });
    assert.match(tree, /\] 通知 <已勾选/);
    assert.doesNotMatch(tree, /\] 1\b/);
    assert.match(tree, /\] 发布 <不可用/);
    assert.match(tree, /\] 推荐 <已选中/);
    assert.doesNotMatch(tree, /隐藏/);
  });

  it('描述文字里的选中：认「已选定 / selected」，不把「未选中」当成选中', () => {
    assert.equal(selectedFromDesc('已选定笔记'), true);
    assert.equal(selectedFromDesc('Tab, selected'), true);
    assert.equal(selectedFromDesc('未选中'), false);
    assert.equal(selectedFromDesc('not selected'), false);
    assert.equal(selectedFromDesc('选择封面'), false);
  });
});
