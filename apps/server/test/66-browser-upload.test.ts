import assert from 'node:assert/strict';
import { it } from 'node:test';
import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';
// @ts-ignore Shared implementation used by the sandbox daemon.
import { collect, uploadToElement } from '../../../sandbox/browser-dom.mjs';

it('快照暴露隐藏封面框及接受类型，普通隐藏控件仍被过滤', () => {
  const make = (type: string, hidden: boolean, label: string, accept = '') => ({
    tagName: 'INPUT', type, value: '', innerText: '', accept, multiple: false, disabled: false,
    labels: [{ innerText: label }], attributes: {} as Record<string, string>, hidden,
    getBoundingClientRect() { return { width: hidden ? 0 : 100, height: hidden ? 0 : 20 }; },
    getAttribute(name: string) { return name === 'type' ? type : this.attributes[name] ?? null; },
    setAttribute(name: string, value: string) { this.attributes[name] = value; },
    removeAttribute(name: string) { delete this.attributes[name]; },
  });
  const nodes = [make('file', true, '横封面', 'image/*'), make('file', false, '视频', 'video/*'), make('text', true, '不应显示')];
  const snapshot = runInNewContext(`(${collect.toString()})({prefix: '1.', max: 80})`, {
    document: { body: { innerText: '上传封面' }, querySelectorAll: () => nodes },
    getComputedStyle: (el: any) => ({ display: el.hidden ? 'none' : 'block', visibility: 'visible' }),
  });
  assert.match(snapshot.elements.join('\n'), /\[1\.1\] input\[file\].*横封面.*\[文件上传\].*\[隐藏上传框\].*image\/\*/);
  assert.match(snapshot.elements.join('\n'), /video\/\*/);
  assert.equal(snapshot.elements.length, 2);
  assert.equal(nodes[2].attributes['data-ob-ref'], undefined);
});

it('直接文件输入框及包装区域保留原有上传行为', async () => {
  const uploads: unknown[] = [];
  const page = new EventEmitter();
  await uploadToElement(page, { evaluate: async () => true, setInputFiles: async (files: unknown) => uploads.push(files) }, ['/workspace/cover.png']);
  await uploadToElement(page, { evaluate: async () => false, locator: () => ({ count: async () => 1, setInputFiles: async (files: unknown) => uploads.push(files) }) }, ['/workspace/other.png']);
  assert.deepEqual(uploads, [['/workspace/cover.png'], ['/workspace/other.png']]);
});

it('上传按钮点击前监听选择器，支持动态上传框，完成后清理监听', async () => {
  const page = new EventEmitter();
  let uploaded;
  const target = { evaluate: async () => false, locator: () => ({ count: async () => 0 }), click: async () => {
    assert.equal(page.listenerCount('filechooser'), 1);
    page.emit('filechooser', { setFiles: async (files: unknown) => { uploaded = files; } });
  } };
  await uploadToElement(page, target, ['/workspace/cover.png']);
  assert.deepEqual(uploaded, ['/workspace/cover.png']);
  assert.equal(page.listenerCount('filechooser'), 0);
});

it('多个上传框不误选，点击失败时不会遗留选择器监听', async () => {
  const page = new EventEmitter();
  await assert.rejects(uploadToElement(page, { evaluate: async () => false, locator: () => ({ count: async () => 2 }) }, ['cover.png']), /多个文件上传框/);
  await assert.rejects(uploadToElement(page, { evaluate: async () => false, locator: () => ({ count: async () => 0 }), click: async () => { throw new Error('元素不可用'); } }, ['cover.png']), /元素不可用/);
  assert.equal(page.listenerCount('filechooser'), 0);
});
