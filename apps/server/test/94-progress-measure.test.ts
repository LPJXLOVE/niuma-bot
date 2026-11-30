/**
 * 先测量、再干预（src/agent/progress.ts）：提醒后有没有恢复要记下来；证据不足的「计划提醒」只记录不发给 Bot；
 * 读数说明只在回到见过的界面时出现；自动挖掘「用户抱怨在打转」的规则只认抱怨、不认指令。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { createProgressGuard, PLAN_STALL_CALLS, RECOVERY_NEW_RESULTS, screenKey, stallStep, type StallRecovery, type ToolEvent } from '../src/agent/progress.ts';
import { COMPLAINT } from '../evals/progress-events.ts';

const screens = JSON.parse(readFileSync(new URL('./fixtures/xhs-declaration-screens.json', import.meta.url), 'utf8'));
const dev = { deviceId: 'mob_test' };
const cycle: ToolEvent[] = [
  { toolName: 'mobile_tap', input: { ref: 31, ...dev }, output: { ok: true } },
  { toolName: 'mobile_snapshot', input: dev, output: { ...screens.declarationPanel, screenshotBase64: 'IMG', mediaType: 'image/jpeg' } },
  { toolName: 'mobile_press_key', input: { key: 'back', ...dev }, output: { ok: true } },
  { toolName: 'mobile_snapshot', input: dev, output: screens.editPage },
];
const fresh = (n: number): ToolEvent[] => Array.from({ length: n }, (_, i) => ({ toolName: 'mobile_snapshot', input: dev, output: { textTree: `[1] 发布成功 ${i}` } }));

async function feed(events: ToolEvent[], opts: Parameters<typeof stallStep>[4] = {}, hooks: Parameters<typeof createProgressGuard>[0] = {}) {
  const guard = createProgressGuard(hooks);
  const steps: { content: any[] }[] = [];
  const msgs: string[] = [];
  const base = [{ role: 'user', content: '发布' }];
  for (const e of events) {
    steps.push({ content: [{ type: 'tool-result', ...e }] });
    const r = await stallStep(guard, steps, base, base, opts);
    if (r.messages) msgs.push(String(r.messages.at(-1)!.content));
  }
  return msgs;
}

describe('先测量，再干预', () => {
  it('提醒后接连出现新结果 = 恢复：记一次，带上用了多少次调用、有没有附看图结果', async () => {
    const rec: StallRecovery[] = [];
    const stuck = Array.from({ length: 4 }, () => cycle).flat();
    await feed([...stuck, ...fresh(RECOVERY_NEW_RESULTS + 2)], { inspect: async () => '有黑色对勾' }, { onRecover: (r) => rec.push(r) });
    assert.equal(rec.length, 1);
    assert.equal(rec[0].level, 1);
    assert.equal(rec[0].inspected, true);
    assert.ok(rec[0].calls >= RECOVERY_NEW_RESULTS && rec[0].calls < 12);
  });

  it('一直没恢复就不记恢复；只冒出一两个新结果也不算', async () => {
    const rec: StallRecovery[] = [];
    const stuck = Array.from({ length: 6 }, () => cycle).flat();
    await feed([...stuck, ...fresh(RECOVERY_NEW_RESULTS - 1), ...stuck], {}, { onRecover: (r) => rec.push(r) });
    assert.equal(rec.length, 0);
  });

  it('计划太久没推进：默认只记录（影子模式），不发给 Bot；打开 planNudge 才发', async () => {
    const plan: ToolEvent = { toolName: 'update_plan', input: { items: [{ title: '三平台发布', status: 'in_progress' }] }, output: { ok: true } };
    let n = 0;
    const work = Array.from({ length: PLAN_STALL_CALLS + 1 }, (): ToolEvent => ({ toolName: 'bash', input: { command: `step ${n}` }, output: { stdout: `ok ${n++}` } }));
    const logged: string[] = [];
    const shadow = await feed([plan, ...work], {}, { onPlanStall: (p) => logged.push(p.title ?? '') });
    assert.deepEqual(shadow, []);
    assert.deepEqual(logged, ['三平台发布']);
    const on = await feed([plan, ...work], { planNudge: true });
    assert.equal(on.length, 1);
    assert.match(on[0], /三平台发布/);
  });

  it('界面指纹：坐标、元素编号、时钟变化算同一个界面（读数说明「回到见过的界面」时用）', () => {
    assert.equal(screenKey('[1] 发笔记 <可点击> @(713,2145)\n13:16'), screenKey('[2] 发笔记 <可点击> @(714,2146)\n13:17'));
    assert.notEqual(screenKey(screens.editPage.textTree), screenKey(screens.declarationPanel.textTree));
  });

  it('自动挖掘「用户抱怨在打转」：认抱怨，不认系统消息里的指令', () => {
    for (const t of ['为什么在一直循环', '为什么操作手机的页面一直在重复', '又在重复了', '卡住了吗', 'it keeps repeating the same step']) assert.ok(COMPLAINT.test(t), t);
    for (const t of ['上一轮任务中途中断，请从断点继续完成剩余工作，不要重复已完成的步骤', '用的 Pixel5', '继续发布小红书', '重复一下刚才的结论']) assert.ok(!COMPLAINT.test(t), t);
  });
});
