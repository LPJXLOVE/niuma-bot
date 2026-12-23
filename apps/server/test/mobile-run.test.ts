import './unit-env.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { executeMobileRun, findMobileElement } from '../src/mobile/run.js';
import { decide } from '../src/lib/policy.js';
import type { MobileDriver, MobileElement, MobileSnapshot } from '../src/mobile/types.js';

function el(ref: number, text: string, x: number, y: number, extra: Partial<MobileElement> = {}): MobileElement {
  return {
    ref,
    text,
    contentDesc: '',
    resourceId: extra.resourceId ?? '',
    className: extra.className ?? 'android.widget.TextView',
    bounds: { x1: x - 20, y1: y - 20, x2: x + 20, y2: y + 20 },
    center: { x, y },
    clickable: true,
    editable: extra.editable ?? false,
    scrollable: false,
    label: text,
    ...extra,
  };
}

function makeMockDriver(screens: MobileSnapshot[]) {
  const actions: string[] = [];
  let screenIdx = 0;
  const driver = {
    async snapshot() {
      const s = screens[Math.min(screenIdx, screens.length - 1)];
      return s;
    },
    async tap(x: number, y: number) {
      actions.push(`tap(${x},${y})`);
      if (screenIdx < screens.length - 1) screenIdx++;
    },
    async longPress(x: number, y: number) {
      actions.push(`longPress(${x},${y})`);
    },
    async typeText(text: string, opts?: { clear?: boolean; submit?: boolean }) {
      actions.push(`type(${text},clear=${!!opts?.clear},submit=${!!opts?.submit})`);
      return { method: 'portal' };
    },
    async swipe(x1: number, y1: number, x2: number, y2: number) {
      actions.push(`swipe(${Math.round(x1)},${Math.round(y1)}->${Math.round(x2)},${Math.round(y2)})`);
    },
    async pressKey(key: string) {
      actions.push(`key(${key})`);
    },
    async openApp(app: string) {
      actions.push(`openApp(${app})`);
      return { packageName: app };
    },
  } as unknown as MobileDriver;
  return { driver, actions };
}

describe('mobile_run 批量手机操作与安全策略', () => {
  it('findMobileElement：优先精确匹配，再降级子串匹配，支持 resourceId 与 index', () => {
    const items = [
      el(1, '下一步（草稿）', 100, 100, { resourceId: 'com.xhs:id/draft_next' }),
      el(2, '下一步', 200, 200, { resourceId: 'com.xhs:id/btn_next' }),
      el(3, '发布笔记', 300, 300, { resourceId: 'com.xhs:id/btn_publish' }),
    ];
    assert.equal(findMobileElement(items, { text: '下一步' })?.ref, 2);
    assert.equal(findMobileElement(items, { text: '草稿' })?.ref, 1);
    assert.equal(findMobileElement(items, { resourceId: 'btn_publish' })?.ref, 3);
    assert.equal(findMobileElement(items, { text: '不存在' }), null);
  });

  it('executeMobileRun：一次完成 tap(ref) -> expect -> tap(target.text) -> type 并返回最终快照', async () => {
    const screen0: MobileSnapshot = {
      width: 1080,
      height: 2400,
      currentPackage: 'com.xingin.xhs',
      elements: [el(1, '发布', 540, 2200)],
      textTree: '[1] 发布',
      stateReported: true,
      source: 'portal',
    };
    const screen1: MobileSnapshot = {
      width: 1080,
      height: 2400,
      currentPackage: 'com.xingin.xhs',
      elements: [el(1, '下一步', 900, 2200), el(2, '填写标题', 540, 600, { editable: true })],
      textTree: '[1] 下一步\n[2] 填写标题',
      stateReported: true,
      source: 'portal',
    };
    const screen2: MobileSnapshot = {
      width: 1080,
      height: 2400,
      currentPackage: 'com.xingin.xhs',
      elements: [el(1, '填写标题', 540, 600, { editable: true }), el(2, '添加正文', 540, 800, { editable: true })],
      textTree: '[1] 填写标题\n[2] 添加正文',
      stateReported: true,
      source: 'portal',
    };

    const { driver, actions } = makeMockDriver([screen0, screen1, screen2]);
    const res = await executeMobileRun({
      driver,
      screenSize: { width: 1080, height: 2400 },
      getCachedElement: (ref) => screen0.elements.find((e) => e.ref === ref),
      pollIntervalMs: 20,
      steps: [
        { action: 'tap', ref: 1, expect: { text: '下一步', timeoutSec: 2 } },
        { action: 'tap', target: { text: '下一步' }, expect: { text: '添加正文', timeoutSec: 2 } },
        { action: 'type', target: { text: '填写标题' }, text: '年终总结3句提示词', waitMs: 10 },
      ],
    });

    assert.equal(res.ok, true);
    assert.equal(res.completed, 3);
    assert.deepEqual(actions, [
      'tap(540,2200)',
      'tap(900,2200)',
      'tap(540,600)',
      'type(年终总结3句提示词,clear=false,submit=false)',
    ]);
    assert.equal(res.snapshot?.textTree, screen2.textTree);
  });

  it('executeMobileRun：expect 超时时准确停在失败步骤并附带最新快照', async () => {
    const stuck: MobileSnapshot = {
      width: 1080,
      height: 2400,
      elements: [el(1, '重试', 500, 500)],
      textTree: '[1] 重试',
      stateReported: true,
      source: 'portal',
    };
    const { driver } = makeMockDriver([stuck]);
    const res = await executeMobileRun({
      driver,
      screenSize: { width: 1080, height: 2400 },
      getCachedElement: () => stuck.elements[0],
      pollIntervalMs: 20,
      steps: [
        { action: 'tap', ref: 1, expect: { text: '永远不会出现', timeoutSec: 0.5 } },
        { action: 'press_key', key: 'back' },
      ],
    });
    assert.equal(res.ok, false);
    assert.equal(res.failed?.step, 1);
    assert.match(res.failed?.reason ?? '', /等待超时/);
    assert.equal(res.completed, 0);
  });

  it('policy decideMobileRun：批量步骤不能绕过高风险按钮（如发布/付款/删除）的审批', () => {
    const smartBot = { approvalMode: 'smart', alwaysAllow: [], approvalRules: [] };
    const safe = decide(smartBot, 'mobile_run', {
      steps: [
        { action: 'open_app', app: 'com.xingin.xhs' },
        { action: 'tap', target: { text: '下一步' } },
        { action: 'type', target: { text: '填写标题' }, text: '测试标题' },
      ],
    });
    assert.equal(safe.action, 'allow');

    const risky = decide(smartBot, 'mobile_run', {
      steps: [
        { action: 'tap', target: { text: '下一步' } },
        { action: 'tap', target: { text: '发布笔记' } },
      ],
    });
    assert.equal(risky.action, 'ask');
    assert.match(risky.reason, /第 2 步/);
  });
});
