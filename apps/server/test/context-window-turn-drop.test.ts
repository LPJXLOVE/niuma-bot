import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  COMPACT_INPUT_LIMIT,
  charsOf,
  compactForWindow,
  compactLine,
  dropOldHistory,
  dropOldStepsInTurn,
  fitLine,
  predictInput,
  truncateNewestToolResult,
} from '../src/agent/context-window.ts';

const WINDOW = 32768;
const FIXED = 42892; // 实测工具定义 + 系统提示字符数（≈ 15886 token）

const asstStep = (id: string, toolName: string, input: Record<string, unknown>, reasoning?: string, protectedOpt?: Record<string, unknown>) => ({
  role: 'assistant',
  content: [
    ...(reasoning ? [{ type: 'reasoning', text: reasoning, ...(protectedOpt ? { providerOptions: protectedOpt } : {}) }] : []),
    { type: 'tool-call', toolCallId: id, toolName, input },
  ],
});

const toolStep = (id: string, toolName: string, value: unknown) => ({
  role: 'tool',
  content: [{ type: 'tool-result', toolCallId: id, toolName, output: { type: 'json', value } }],
});

describe('单轮超长运行上下文压缩（reasoning/入参折叠 + 去图 + 本轮步进裁剪）', () => {
  it('compactForWindow：剥离较早步骤的普通 reasoning，保留加密签名 reasoning，折叠超长 tool-call 入参且严格幂等', () => {
    const longDesc = '登上直插太空边界卡门线的100公里摩天大楼顶楼。'.repeat(30);
    const msgs: any[] = [
      { role: 'user', content: '发布抖音视频 EP-21' },
      asstStep('c1', 'browser_type', { ref: '15', text: longDesc }, '这是一段很长的思考过程'.repeat(40)),
      toolStep('c1', 'browser_type', { ok: true, detail: 'x'.repeat(1200) }),
      asstStep('c2', 'browser_run', { steps: [{ text: longDesc }] }, '带签名的加密推理', { openai: { reasoningEncryptedContent: 'enc_xxx' } }),
      toolStep('c2', 'browser_run', { ok: true, detail: 'y'.repeat(1200) }),
      asstStep('c3', 'browser_snapshot', {}, '最新一步思考应完整保留'),
      toolStep('c3', 'browser_snapshot', { text: '最新快照应完整保留' }),
    ];

    const out = compactForWindow(msgs, Math.ceil(compactLine(WINDOW)), WINDOW) as any[];
    assert.notEqual(out, msgs);

    // c1 的普通 reasoning 被剥离，超长入参被截短
    assert.equal(out[1].content.some((p: any) => p.type === 'reasoning'), false);
    const c1Input = out[1].content.find((p: any) => p.type === 'tool-call').input.text;
    assert.ok(c1Input.length < COMPACT_INPUT_LIMIT + 80);
    assert.match(c1Input, /较早的调用入参已截断/);

    // c2 带加密签名的 reasoning 保留，但大入参被折叠
    assert.equal(out[3].content.some((p: any) => p.type === 'reasoning'), true);
    assert.match(out[3].content.find((p: any) => p.type === 'tool-call').input.steps[0].text, /较早的调用入参已截断/);

    // 最新一步 c3 原样不动
    assert.equal(out[5], msgs[5]);
    assert.equal(out[6], msgs[6]);

    // 严格幂等：再次调用返回同一引用
    assert.equal(compactForWindow(out, Math.ceil(compactLine(WINDOW)), WINDOW), out);
  });

  it('truncateNewestToolResult：优先剥离最新结果里的图片块以保留有效文本', () => {
    const fakePng = 'A'.repeat(4000);
    const msgs: any[] = [
      { role: 'user', content: '发布视频' },
      asstStep('c1', 'browser_snapshot', { visual: true }),
      toolStep('c1', 'browser_snapshot', {
        url: 'https://creator.douyin.com/creator-micro/content/publish',
        text: '填写作品标题 0/30 作品描述 0/1000',
        image: fakePng,
      }),
    ];
    const before = charsOf(msgs);
    const cut = truncateNewestToolResult(msgs, (ms) => charsOf(ms) < before - 1000);
    assert.ok(cut);
    const outText = (cut![2].content[0] as any).output.value as string;
    assert.match(outText, /图片已省略/);
    assert.match(outText, /填写作品标题/);
    assert.ok(!outText.includes(fakePng));
  });

  it('dropOldStepsInTurn：保留原始任务与最近 2 步，不拆散 tool 配对，摘要包含未完成计划', () => {
    const msgs: any[] = [
      { role: 'system', content: '你是抖音发布助手' },
      { role: 'user', content: '【Webhook】EP-21 原始任务说明' },
      asstStep('p0', 'update_plan', {
        items: [
          { title: '下载素材', status: 'completed' },
          { title: '填写标题与话题', status: 'in_progress' },
          { title: '发布并回查', status: 'pending' },
        ],
      }),
      toolStep('p0', 'update_plan', { ok: true }),
    ];
    for (let i = 1; i <= 12; i++) {
      msgs.push(asstStep(`s${i}`, i % 2 === 0 ? 'browser_run' : 'browser_snapshot', { step: i }));
      msgs.push(toolStep(`s${i}`, i % 2 === 0 ? 'browser_run' : 'browser_snapshot', { text: '页面内容'.repeat(80) }));
    }

    const keepFrom = 1;
    const res = dropOldStepsInTurn(msgs, keepFrom, (ms) => charsOf(ms) < charsOf(msgs) * 0.5);
    assert.ok(res.droppedSteps >= 5);

    // 0..keepFrom（系统提示 + 原始任务）原样保留
    assert.equal(res.messages[0], msgs[0]);
    assert.equal(res.messages[1], msgs[1]);
    // 摘要包含未完成计划和工具统计
    const note = String(res.messages[2].content);
    assert.match(note, /填写标题与话题/);
    assert.match(note, /发布并回查/);
    assert.match(note, /browser_run/);
    // 最近 2 步（s11, s12）完整保留且 tool_call_id 严格成对
    const retainedCalls = res.messages
      .filter((m: any) => m.role === 'assistant')
      .flatMap((m: any) => m.content.filter((p: any) => p.type === 'tool-call').map((p: any) => p.toolCallId));
    const retainedResults = res.messages
      .filter((m: any) => m.role === 'tool')
      .flatMap((m: any) => m.content.filter((p: any) => p.type === 'tool-result').map((p: any) => p.toolCallId));
    assert.deepEqual(retainedCalls, retainedResults);
    assert.ok(retainedCalls.includes('s11') && retainedCalls.includes('s12'));
  });

  it('41 步超长单轮模拟（复现 EP-21 32K 窗口）：改动后全程不爆窗', () => {
    const longDesc = '登上直插太空边界卡门线的100公里摩天大楼顶楼，推开窗你绝不会像宇航员一样失重漂浮！'.repeat(6);
    const fit = fitLine(WINDOW);
    const target = compactLine(WINDOW);
    let msgs: any[] = [
      { role: 'system', content: '系统提示' },
      { role: 'user', content: '【Webhook】EP-21 发布抖音视频，完整载荷与标题简介' },
    ];
    const keepFrom = 1;
    let peak = 0;
    let droppedStepsTotal = 0;

    for (let step = 1; step <= 41; step++) {
      const visual = step % 5 === 0;
      msgs = [
        ...msgs,
        asstStep(`s${step}`, visual ? 'browser_snapshot' : 'browser_run', { text: longDesc }, '分析当前页面状态并尝试下一步操作。'.repeat(18)),
        toolStep(
          `s${step}`,
          visual ? 'browser_snapshot' : 'browser_run',
          visual ? { text: '页面元素列表'.repeat(120), image: 'B'.repeat(2000) } : { text: '操作结果'.repeat(180) },
        ),
      ];
      const predict = (ms: any[]) => predictInput({ chars: charsOf(ms), fixedChars: FIXED });
      let p = predict(msgs);
      msgs = compactForWindow(msgs, p, WINDOW);
      p = predict(msgs);
      if (p > fit) {
        msgs = compactForWindow(msgs, WINDOW, WINDOW);
        p = predict(msgs);
      }
      if (p > fit) {
        const cut = truncateNewestToolResult(msgs, (ms) => predict(ms) <= fit);
        if (cut) {
          msgs = cut;
          p = predict(msgs);
        }
      }
      if (p > fit) {
        const dropped = dropOldStepsInTurn(msgs, keepFrom, (ms) => predict(ms) <= target);
        if (dropped.droppedSteps) {
          msgs = dropped.messages;
          droppedStepsTotal += dropped.droppedSteps;
          p = predict(msgs);
        }
      }
      peak = Math.max(peak, p);
      assert.ok(p <= WINDOW, `第 ${step} 步预计 ${p} token 超过窗口 ${WINDOW}`);
    }
    assert.ok(peak <= WINDOW);
    assert.ok(droppedStepsTotal >= 0);
  });

  it('dropOldHistory：断点续跑时保留对话第一条原始任务消息（Webhook），只丢弃中间失败轮次', () => {
    const msgs: any[] = [
      { role: 'system', content: '系统提示' },
      { role: 'user', content: '【定时任务：发布抖音视频】{"episode":"EP-21","title":"如果人类造出100公里高的摩天大楼"}' },
      asstStep('f1', 'browser_run', { text: '长失败日志'.repeat(300) }),
      toolStep('f1', 'browser_run', { text: '页面输出'.repeat(600) }),
      asstStep('f2', 'browser_snapshot', {}),
      toolStep('f2', 'browser_snapshot', { text: '页面输出'.repeat(600) }),
      { role: 'user', content: '上一轮任务中途中断，请从断点继续完成剩余工作' },
    ];
    const keepFrom = msgs.length - 1;
    const r = dropOldHistory(msgs, keepFrom, (ms) => charsOf(ms) < 2000);
    assert.equal(r.dropped, 4);
    assert.equal(r.messages[1], msgs[1], '原始 Webhook 任务消息必须保留');
    assert.equal(r.messages.at(-1), msgs[keepFrom], '断点继续指令必须保留');
    assert.equal(keepFrom - r.dropped + 1, r.messages.length - 1, 'keepFrom 偏移保持精确对齐');
  });
});
