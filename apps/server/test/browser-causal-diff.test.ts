import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildActionEffect, normalizeKey } from '../../../sandbox/browser-dom.mjs';

describe('sandbox 浏览器因果反馈与快捷键归一化', () => {
  it('normalizeKey 归一化常见修饰键与别名', () => {
    assert.equal(normalizeKey('CTRL+V'), 'Control+V');
    assert.equal(normalizeKey('ctrl+a'), 'Control+a');
    assert.equal(normalizeKey('CMD+Shift+Z'), 'Meta+Shift+Z');
    assert.equal(normalizeKey('esc'), 'Escape');
    assert.equal(normalizeKey('return'), 'Enter');
    assert.equal(normalizeKey('opt+del'), 'Alt+Delete');
    assert.equal(normalizeKey('Control+V'), 'Control+V');
  });

  it('buildActionEffect 在 click_xy 点偏无变化时返回明确告警与命中元素', () => {
    const state = { url: 'https://channels.weixin.qq.com/platform/post/create', text: '位置\n默认位置', form: 'f1', pages: 1 };
    const eff = buildActionEffect({
      action: 'click_xy',
      target: '(715, 327)',
      hit: { tag: 'div', text: '', interactive: false },
      before: state,
      after: state,
    });
    assert.ok(eff);
    assert.equal(eff.changed, false);
    assert.deepEqual(eff.hit, { tag: 'div', text: '', interactive: false });
    assert.match(eff.warning ?? '', /changed=false/);
    assert.match(eff.warning ?? '', /非交互背景/);
    assert.match(eff.warning ?? '', /browser_run/);
  });

  it('buildActionEffect 在点击打开下拉框时返回 changed=true 及新增/消失文字差量', () => {
    const before = { url: 'https://channels.weixin.qq.com/platform/post/create', text: '位置\n请选择位置', form: 'f1', pages: 1 };
    const after = { url: 'https://channels.weixin.qq.com/platform/post/create', text: '位置\n不显示位置\n上海市', form: 'f1', pages: 1 };
    const eff = buildActionEffect({
      action: 'click_xy',
      target: '(850, 658)',
      hit: { tag: 'div', role: 'combobox', text: '请选择位置', interactive: true },
      before,
      after,
    });
    assert.ok(eff);
    assert.equal(eff.changed, true);
    assert.equal(eff.warning, undefined);
    assert.deepEqual(eff.newText, ['不显示位置', '上海市']);
    assert.deepEqual(eff.goneText, ['请选择位置']);
  });

  it('buildActionEffect 在 click ref 无变化时给出提醒', () => {
    const state = { url: 'https://example.com', text: '提交', form: 'f1', pages: 1 };
    const eff = buildActionEffect({ action: 'click', target: '13', before: state, after: state });
    assert.ok(eff);
    assert.equal(eff.changed, false);
    assert.match(eff.warning ?? '', /\[13\]/);
    assert.match(eff.warning ?? '', /changed=false/);
  });
});
