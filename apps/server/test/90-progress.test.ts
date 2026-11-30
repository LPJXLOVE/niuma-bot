/**
 * 进展检测（src/agent/progress.ts）：纯函数，不需要启动服务。
 * 界面素材来自一次真实的小红书发布：Bot 在「编辑页 → 声明面板 → 返回」之间来回了 20 多轮，一直没点发布。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { createProgressGuard, fingerprint, planGapsOf, PLAN_STALL_CALLS, stallStep, STALL_LEVELS, type ToolEvent } from '../src/agent/progress.ts';

const screens = JSON.parse(readFileSync(new URL('./fixtures/xhs-declaration-screens.json', import.meta.url), 'utf8')) as {
  editPage: { textTree: string };
  declarationPanel: { textTree: string };
};
const dev = { deviceId: 'mob_test' };

/** 把工具事件一个个喂给检测器，返回每一步的检查结果 */
function replay(events: ToolEvent[]) {
  const guard = createProgressGuard();
  const steps: { content: any[] }[] = [];
  return events.map((e) => {
    steps.push({ content: [{ type: 'tool-result', ...e }] });
    return guard.check(steps);
  });
}

/** 当时的一轮：点「笔记内容声明」→ 看到声明面板 → 按返回 → 看到编辑页 */
function declarationCycle(i: number): ToolEvent[] {
  return [
    { toolName: 'mobile_tap', input: { ref: 31, ...dev }, output: { x: 540, y: 1980 + (i % 2), ok: true, label: 'LinearLayout' } },
    { toolName: 'mobile_snapshot', input: dev, output: screens.declarationPanel },
    { toolName: 'mobile_press_key', input: { key: 'back', ...dev }, output: { ok: true, key: 'back' } },
    // 坐标会差一两个像素（实际记录里同一个按钮出现过 @(191,…) 和 @(192,…)）
    { toolName: 'mobile_snapshot', input: dev, output: { textTree: screens.editPage.textTree.replace('@(191,447)', '@(192,447)') } },
  ];
}

describe('进展检测', () => {
  it('复现小红书声明面板的打转：先提醒，再要求说清楚，最后停下来', () => {
    const events = Array.from({ length: 20 }, (_, i) => declarationCycle(i)).flat();
    const checks = replay(events);
    const first = (level: number) => checks.findIndex((c) => c.message && c.level === level);
    // 每轮 4 次调用：第 4 轮内必须第一次提醒，第 10 轮内必须停下来（当时实际转了 20 多轮）
    assert.ok(first(1) >= 0 && first(1) < 4 * 4, `第一级提醒太晚：${first(1)}`);
    assert.ok(first(2) > first(1));
    assert.ok(first(3) > first(2) && first(3) < 10 * 4, `停下来太晚：${first(3)}`);
    assert.equal(checks[first(3)].stop, true);
    assert.match(checks[first(1)].message!, /以截图为准/);
    assert.match(checks[first(3)].message!, /不能再调用工具/);
    // 每一级只提示一次
    assert.equal(checks.filter((c) => c.message).length, 3);
    // 说得出在重复什么（通知用户时用）：读界面最多，其次是点击、按键
    assert.deepEqual(checks[first(1)].repeating, ['mobile_snapshot', 'mobile_tap', 'mobile_press_key']);
  });

  it('正常发布流程不触发：每一步都是新界面或新动作', () => {
    const events: ToolEvent[] = [];
    for (let i = 0; i < 40; i++) {
      events.push({ toolName: 'mobile_tap', input: { ref: i, ...dev }, output: { x: i, y: i, ok: true } });
      events.push({ toolName: 'mobile_snapshot', input: dev, output: { textTree: `${screens.editPage.textTree}\n[99] 第 ${i} 屏` } });
    }
    assert.ok(replay(events).every((c) => c.level === 0));
  });

  it('同一个表单页上填不同内容算进展（浏览器动作会顺带返回页面）', () => {
    const page = (text: string) => ({ url: 'https://example.com/upload', interactiveElements: '[10] 标签输入框\n[11] 立即投稿', text });
    const events: ToolEvent[] = ['AI 工具', '图片压缩', '开源', '效率', '教程', '测评', '科普', '编程', '设计', '剪辑', '配音', '字幕', '封面', '发布']
      .map((tag) => ({ toolName: 'browser_type', input: { ref: '10', text: tag, submit: true }, output: page('标签：…') }));
    assert.ok(replay(events).every((c) => c.level === 0));
  });

  it('同一个按钮反复点、元素列表不变，但页面文字在变（表单越填越满）算进展', () => {
    const tags = ['AI', '开源', '效率', '教程', '测评', '科普', '编程', '设计', '剪辑', '配音', '字幕', '封面', '发布', '工具'];
    const events: ToolEvent[] = tags.map((_, i) => ({
      toolName: 'browser_click',
      input: { ref: '12' },
      output: { url: 'https://example.com/upload', interactiveElements: '[12] 添加推荐标签\n[13] 立即投稿', text: `已选标签：${tags.slice(0, i + 1).join('、')}` },
    }));
    assert.ok(replay(events).every((c) => c.level === 0));
  });

  it('轮询时结果里的数字在变（进度、时间）算进展；只有耗时、长时间戳这类噪声被忽略', () => {
    const poll = Array.from({ length: 40 }, (_, i): ToolEvent => ({ toolName: 'bash', input: { command: 'cat upload.status' }, output: { stdout: `上传中 ${i * 2}%`, tookMs: '12ms' } }));
    assert.ok(replay(poll).every((c) => c.level === 0));
    const fp = (n: number) => fingerprint({ toolName: 'bash', input: { command: 'ls shots' }, output: { stdout: `shot-17960453${n}.png 耗时 ${n}ms` } });
    assert.equal(fp(11502), fp(98765));
  });

  it('坐标、元素编号、时钟变化不算新界面；模型写的 label 不算新动作', () => {
    const a = fingerprint({ toolName: 'mobile_snapshot', input: dev, output: { textTree: '[1] 发笔记 <可点击> @(713,2145)\n13:16' } });
    const b = fingerprint({ toolName: 'mobile_snapshot', input: dev, output: { textTree: '[3] 发笔记 <可点击> @(714,2146)\n13:17' } });
    assert.equal(a, b);
    const tap = (label: string, x: number) => fingerprint({ toolName: 'mobile_tap', input: { x, y: 834, label, ...dev }, output: { ok: true, x, y: 834 } });
    assert.equal(tap('关闭声明面板', 536), tap('关闭内容声明面板', 535));
    assert.notEqual(
      fingerprint({ toolName: 'mobile_snapshot', input: dev, output: screens.editPage }),
      fingerprint({ toolName: 'mobile_snapshot', input: dev, output: screens.declarationPanel }),
    );
  });

  it('真正恢复（接连出现新结果）后计数归零，再卡住时重新从第一级提醒；只冒出一个新结果不算恢复', () => {
    const stuck = Array.from({ length: 5 }, (_, i) => declarationCycle(i)).flat();
    const fresh = (k: number): ToolEvent[] => Array.from({ length: k }, (_, i) => ({ toolName: 'mobile_snapshot', input: dev, output: { textTree: `[1] 新界面 ${k}-${i}` } }));
    // 恢复：连续 6 个新界面
    const recovered = replay([...stuck, ...fresh(6), ...stuck]);
    assert.equal(recovered[stuck.length + 5].level, 0);
    assert.deepEqual(recovered.filter((c) => c.message).map((c) => c.level), [1, 1]);
    // 不算恢复：打转中途只截了一次图 / 点了一下别处
    const blip = replay([...stuck, ...fresh(1), ...stuck]);
    assert.ok(blip[stuck.length].level >= 1, '一个新结果不足以清零');
    assert.deepEqual(blip.filter((c) => c.message).map((c) => c.level), [1, 2], '没有退回第一级重来');
  });

  it('真实的乱循环（审计日志重建：夹着截图、列文件、点别处）：比只看「有没有新结果」早 4 分钟叫停', () => {
    const raw = JSON.parse(readFileSync(new URL('./fixtures/xhs-stuck-reconstructed.json', import.meta.url), 'utf8'));
    const times: string[] = raw.times;
    const events: ToolEvent[] = raw.events.map((e: any) => (e.output?.screen ? { ...e, output: screens[e.output.screen as 'editPage' | 'declarationPanel'] } : e));
    const checks = replay(events);
    const stopAt = checks.findIndex((c) => c.stop);
    assert.ok(stopAt > 0, '必须叫停');
    // 用户在 13:11:30 手动停止；以前要到 13:11:00 才叫停
    assert.ok(times[stopAt] <= '13:07:30', `叫停太晚：${times[stopAt]}`);
  });

  it('同一条命令反复失败也算打转；update_plan 不打断计数', () => {
    const guard = createProgressGuard();
    const steps: { content: any[] }[] = [];
    let last;
    for (let i = 0; i < STALL_LEVELS.nudge; i++) {
      steps.push({ content: [{ type: 'tool-error', toolName: 'bash', input: { command: 'npm run build' }, error: new Error(`exit 1 after ${i}ms`) }] });
      steps.push({ content: [{ type: 'tool-result', toolName: 'update_plan', input: { items: [{ title: `第 ${i} 次`, status: 'in_progress' }] }, output: { ok: true } }] });
      last = guard.check(steps);
    }
    // 第一次失败是新结果，之后每次都是重复
    assert.equal(last!.sinceNew, STALL_LEVELS.nudge - 1);
    steps.push({ content: [{ type: 'tool-error', toolName: 'bash', input: { command: 'npm run build' }, error: new Error('exit 1 after 99ms') }] });
    assert.equal(guard.check(steps).level, 1);
  });

  it('计划进度：一项做了很久没推进时提醒拆细一次；换到下一项重新计数；计划做完不再提醒', () => {
    const planEv = (items: [string, string][]): ToolEvent => ({ toolName: 'update_plan', input: { items: items.map(([title, status]) => ({ title, status })) }, output: { ok: true } });
    // 每次都是新结果（不会触发进展检测），只看计划
    let n = 0;
    const work = (k: number): ToolEvent[] => Array.from({ length: k }, () => ({ toolName: 'bash', input: { command: `step ${n}` }, output: { stdout: `第 ${n++} 步 ok` } }));
    const guard = createProgressGuard();
    const steps: { content: any[] }[] = [];
    const msgs: string[] = [];
    const feed = (evs: ToolEvent[]) => {
      for (const e of evs) {
        steps.push({ content: [{ type: 'tool-result', ...e }] });
        const c = guard.check(steps);
        assert.equal(c.level, 0);
        if (c.planMessage) msgs.push(c.planMessage);
      }
    };
    feed([planEv([['三平台发布', 'in_progress'], ['交付', 'pending']])]);
    feed(work(PLAN_STALL_CALLS - 1));
    assert.equal(msgs.length, 0);
    feed(work(1));
    assert.equal(msgs.length, 1);
    assert.match(msgs[0], /「三平台发布」已经做了 80 次/);
    assert.match(msgs[0], /拆成几个更小的步骤/);
    feed(work(PLAN_STALL_CALLS));
    assert.equal(msgs.length, 1, '同一项只提醒一次');
    feed([planEv([['三平台发布', 'completed'], ['交付', 'in_progress']])]);
    feed(work(PLAN_STALL_CALLS));
    assert.equal(msgs.length, 2, '换到下一项重新计数');
    feed([planEv([['三平台发布', 'completed'], ['交付', 'completed']])]);
    feed(work(PLAN_STALL_CALLS * 2));
    assert.equal(msgs.length, 2, '计划做完不再提醒');
  });

  it('planGapsOf：两次推进之间的调用数，update_plan 本身不算', () => {
    const plan = (cur: string, done: number): ToolEvent => ({ toolName: 'update_plan', input: { items: [{ title: 'a', status: done > 0 ? 'completed' : cur === 'a' ? 'in_progress' : 'pending' }, { title: 'b', status: done > 1 ? 'completed' : cur === 'b' ? 'in_progress' : 'pending' }] }, output: {} });
    const call: ToolEvent = { toolName: 'bash', input: {}, output: {} };
    assert.deepEqual(planGapsOf([plan('a', 0), call, call, plan('a', 0), call, plan('b', 1), call, call, call]), [3, 3]);
  });

  it('stallStep：升级时追加提示，第三级禁止调用工具', async () => {
    const guard = createProgressGuard();
    const events = Array.from({ length: 20 }, (_, i) => declarationCycle(i)).flat();
    const base = [{ role: 'user', content: '继续发布小红书' }];
    const steps: { content: any[] }[] = [];
    const results = [];
    for (const e of events) {
      steps.push({ content: [{ type: 'tool-result', ...e }] });
      results.push(await stallStep(guard, steps, base, base));
    }
    const withMsg = results.filter((r) => r.messages);
    assert.equal(withMsg.length, 3);
    assert.equal(withMsg[0].messages!.length, 2);
    assert.equal(results.find((r) => r.toolChoice === 'none') !== undefined, true);
    assert.equal(results.findIndex((r) => r.toolChoice === 'none'), results.findIndex((r) => r.messages && /不能再调用工具/.test(String(r.messages.at(-1)!.content))));
  });
});
