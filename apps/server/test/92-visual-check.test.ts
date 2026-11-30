/**
 * 卡住时换观察者（src/agent/visual-check.ts + progress.ts 的 stallStep）：
 * 第一次卡住、最近有截图时，请一个不带历史的独立观察者看图，结果拼进提醒；看图失败不影响任务。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MockLanguageModelV4 } from 'ai/test';
import { createProgressGuard, stallStep, STALL_LEVELS } from '../src/agent/progress.ts';
import { INSPECT_SYSTEM, inspectScreen, latestScreenImage } from '../src/agent/visual-check.ts';

const dev = { deviceId: 'mob_test' };
const snap = (img?: string) => ({ type: 'tool-result', toolName: 'mobile_snapshot', input: dev, output: { textTree: '[1] 含 AI 合成内容 <可点击>', ...(img ? { screenshotBase64: img, mediaType: 'image/jpeg' } : {}) } });
const tap = { type: 'tool-result', toolName: 'mobile_tap', input: { ref: 1, ...dev }, output: { ok: true } };

function mockModel(reply: string | Error) {
  const calls: any[] = [];
  const model = new MockLanguageModelV4({
    doGenerate: async (opts: any) => {
      calls.push(opts);
      if (reply instanceof Error) throw reply;
      return { content: [{ type: 'text', text: reply }], finishReason: { unified: 'stop', raw: 'stop' }, usage: { inputTokens: { total: 10 }, outputTokens: { total: 5 } }, warnings: [] } as any;
    },
  });
  return { model, calls };
}

/** 喂 n 次一模一样的「点一下 → 看界面」，直到第一级提醒 */
async function runUntilNudge(img: string | undefined, inspect?: (i: any) => Promise<string | null>) {
  const guard = createProgressGuard();
  const steps: { content: any[] }[] = [];
  const base = [{ role: 'user', content: '发布' }];
  for (let i = 0; i < STALL_LEVELS.nudge * 2; i++) {
    steps.push({ content: [i % 2 ? snap(img) : tap] });
    const r = await stallStep(guard, steps, base, base, { inspect });
    if (r.messages) return String(r.messages.at(-1)!.content);
  }
  throw new Error('没有触发提醒');
}

describe('卡住时换观察者', () => {
  it('挑最近的截图；太久以前的不算', () => {
    const steps = [{ content: [snap('OLD')] }, ...Array.from({ length: 3 }, () => ({ content: [tap] })), { content: [{ type: 'tool-result', toolName: 'mobile_screenshot', input: dev, output: { base64: 'NEW', mediaType: 'image/jpeg' } }] }];
    assert.equal(latestScreenImage(steps)?.data, 'NEW');
    assert.equal(latestScreenImage(steps.slice(0, 4))?.data, 'OLD');
    assert.equal(latestScreenImage([{ content: [snap('OLD')] }, ...Array.from({ length: 8 }, () => ({ content: [tap] }))]), null);
  });

  it('第一次卡住时请独立观察者看图，结果拼进提醒；只看一次', async () => {
    let n = 0;
    const msg = await runUntilNudge('IMG', async (img) => {
      n++;
      assert.equal(img.data, 'IMG');
      return '含 AI 合成内容：右侧有黑色对勾，看起来已选中。';
    });
    assert.equal(n, 1);
    assert.match(msg, /进展检测/);
    assert.match(msg, /【独立看图结果】[\s\S]*黑色对勾/);
  });

  it('没有截图、或者看图失败：照常给提醒，不带看图结果', async () => {
    let called = false;
    const noImg = await runUntilNudge(undefined, async () => ((called = true), 'x'));
    assert.equal(called, false);
    assert.doesNotMatch(noImg, /独立看图结果/);
    const failed = await runUntilNudge('IMG', async () => null);
    assert.match(failed, /进展检测/);
    assert.doesNotMatch(failed, /独立看图结果/);
  });

  it('inspectScreen：全新的调用——只有检查员系统提示和这一张图，不带任务历史；出错返回 null', async () => {
    const ok = mockModel('看到 7 个选项，「含 AI 合成内容」有黑色对勾。');
    const seen = await inspectScreen(ok.model, { data: 'aGVsbG8=', mediaType: 'image/jpeg', toolName: 'mobile_snapshot' });
    assert.match(seen!, /黑色对勾/);
    const prompt = ok.calls[0].prompt;
    assert.equal(prompt.length, 2, '只有系统提示和一条用户消息');
    assert.equal(prompt[0].content, INSPECT_SYSTEM);
    assert.ok(prompt[1].content.some((p: any) => p.type === 'file' && p.mediaType === 'image/jpeg'));
    const bad = mockModel(new Error('模型不支持图片'));
    assert.equal(await inspectScreen(bad.model, { data: 'aGVsbG8=', mediaType: 'image/jpeg', toolName: 'mobile_snapshot' }), null);
  });
});
