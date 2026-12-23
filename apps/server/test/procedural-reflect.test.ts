import './unit-env.js';
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import {
  buildExecutionProfile,
  needsProceduralReflection,
  renderTelemetryReport,
  type TraceMessage,
} from '../src/lib/run-telemetry.js';
import {
  detectUsedSkillNames,
  extractAutoSection,
  parsePlaybookVersion,
  parseProceduralPlan,
  upsertAutoSectionInSkill,
} from '../src/lib/procedural-reflect.js';
import { buildTaskContext } from '../src/agent/prompt.js';
import { pool } from '../src/db/index.js';
import { redis } from '../src/lib/redis.js';

after(async () => {
  redis.disconnect();
  await pool.end();
});

function msg(seq: number, role: 'user' | 'assistant' | 'tool', secOffset: number, content: any, runId = 'run_1'): TraceMessage {
  return {
    seq,
    role,
    runId,
    createdAt: new Date(1_700_000_000_000 + secOffset * 1000),
    content,
  };
}

describe('Run Telemetry 与工艺复盘（Procedural Self-Reflection）', () => {
  it('顺畅的短任务不触发工艺复盘（零 LLM 成本）', () => {
    const trace: TraceMessage[] = [
      msg(1, 'user', 0, { role: 'user', content: '查一下状态' }),
      msg(2, 'assistant', 3, {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'http_request', input: { url: 'https://api.example.com/status' } }],
      }),
      msg(3, 'tool', 3, {
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: 'c1', toolName: 'http_request', output: { type: 'json', value: { ok: true, status: 200 } } }],
      }),
      msg(4, 'assistant', 5, { role: 'assistant', content: [{ type: 'text', text: '一切正常' }] }),
    ];
    const profile = buildExecutionProfile(trace);
    assert.equal(profile.totalToolCalls, 1);
    assert.equal(profile.totalToolErrors, 0);
    assert.equal(needsProceduralReflection(profile), false);
  });

  it('自动捕获失败→恢复对（含实际出现文本）、现场装包与手机微操循环', () => {
    const trace: TraceMessage[] = [
      msg(1, 'user', 0, { role: 'user', content: '发布视频' }),
      // 1. 现场 pip install 拖慢 70s
      msg(2, 'assistant', 70, {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'c_pip', toolName: 'bash', input: { command: 'python3 -m pip install rapidocr-onnxruntime' } }],
      }),
      msg(3, 'tool', 70, {
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: 'c_pip', toolName: 'bash', output: { type: 'json', value: { exitCode: 0 } } }],
      }),
      // 2. browser_run 盲猜「上传成功」超时 65s，返回实际出现的 newText
      msg(4, 'assistant', 135, {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'c_br1', toolName: 'browser_run', input: { steps: [{ action: 'upload', expect: { text: ['上传成功'] } }] } }],
      }),
      msg(5, 'tool', 135, {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'c_br1',
            toolName: 'browser_run',
            output: {
              type: 'json',
              value: {
                run: {
                  ok: false,
                  failed: { reason: '没有新出现「上传成功」', newText: ['封面预览', '个人主页卡片', '3:4'] },
                },
              },
            },
          },
        ],
      }),
      // 3. 随后用「封面预览」成功恢复
      msg(6, 'assistant', 145, {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'c_br2', toolName: 'browser_run', input: { steps: [{ action: 'click', target: { text: '封面预览' } }] } }],
      }),
      msg(7, 'tool', 145, {
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: 'c_br2', toolName: 'browser_run', output: { type: 'json', value: { run: { ok: true, completed: 1 } } } }],
      }),
    ];

    // 4. 补 12 次手机单步 tap/snapshot 触发 micro_loop
    let seq = 8;
    let t = 150;
    for (let i = 0; i < 6; i++) {
      trace.push(
        msg(seq++, 'assistant', t, {
          role: 'assistant',
          content: [{ type: 'tool-call', toolCallId: `mt_${i}`, toolName: 'mobile_tap', input: { ref: i + 1 } }],
        }),
      );
      trace.push(
        msg(seq++, 'tool', t, {
          role: 'tool',
          content: [{ type: 'tool-result', toolCallId: `mt_${i}`, toolName: 'mobile_tap', output: { type: 'json', value: { ok: true } } }],
        }),
      );
      t += 5;
      trace.push(
        msg(seq++, 'assistant', t, {
          role: 'assistant',
          content: [{ type: 'tool-call', toolCallId: `ms_${i}`, toolName: 'mobile_snapshot', input: {} }],
        }),
      );
      trace.push(
        msg(seq++, 'tool', t, {
          role: 'tool',
          content: [{ type: 'tool-result', toolCallId: `ms_${i}`, toolName: 'mobile_snapshot', output: { type: 'json', value: { textTree: '[1] 下一步' } } }],
        }),
      );
      t += 5;
    }

    const profile = buildExecutionProfile(trace);
    assert.equal(needsProceduralReflection(profile), true);
    const codes = new Set(profile.frictionSignals.map((f) => f.code));
    assert.ok(codes.has('slow_run'), '应识别 slow_run');
    assert.ok(codes.has('runtime_pkg_install'), '应识别现场 pip install');
    assert.ok(codes.has('micro_loop'), '应识别手机单步微操循环');

    assert.equal(profile.failureRecoveries.length, 1);
    assert.deepEqual(profile.failureRecoveries[0].observedHints, ['封面预览', '个人主页卡片', '3:4']);
    assert.equal(profile.failureRecoveries[0].recoverSeq, 6);

    const report = renderTelemetryReport(profile);
    assert.match(report, /封面预览/);
    assert.match(report, /mobile_run/);
  });

  it('upsertAutoSectionInSkill 保留人工 SOP 正文并原地更新自动沉淀区块，detectUsedSkillNames 识别已用技能', () => {
    const plan = parseProceduralPlan(`\`\`\`json
    {
      "shouldUpdate": true,
      "targetSkillName": "多平台短视频发布",
      "summary": "固化视频号与小红书发布提速经验",
      "rules": [
        "- 视频号上传完成后看「封面预览」，不要等「上传成功」",
        "小红书多步操作统一合并进 mobile_run",
        "小红书多步操作统一合并进 mobile_run"
      ],
      "domainRules": [],
      "scriptSuggestion": null
    }
    \`\`\``);
    assert.equal(plan.shouldUpdate, true);
    assert.equal(plan.targetSkillName, '多平台短视频发布');
    assert.equal(plan.rules.length, 3);

    const humanSop = '# 多平台短视频发布\n\n## 人工 SOP\n1. 先核账号再上传。';
    const v1 = upsertAutoSectionInSkill(humanSop, plan.rules, { totalDurationSec: 980, totalSteps: 147, totalToolCalls: 145, totalToolErrors: 19 }, 1);
    assert.equal(parsePlaybookVersion(v1), 1);
    assert.match(v1, /## 人工 SOP\n1\. 先核账号再上传。/, '必须完整保留人工编写的 SOP');
    assert.match(v1, /## 实测避坑与提速（自动沉淀）/);
    assert.equal((v1.match(/mobile_run/g) ?? []).length, 1, '重复规则应自动去重');

    // 二次更新原地替换自动区块，不产生重复区块，且人工正文不丢失
    const v2 = upsertAutoSectionInSkill(v1, ['新规则：抖音直达 /content/upload'], { totalDurationSec: 400, totalSteps: 60, totalToolCalls: 60, totalToolErrors: 2 }, 2);
    assert.equal(parsePlaybookVersion(v2), 2);
    assert.equal((v2.match(/## 实测避坑与提速（自动沉淀）/g) ?? []).length, 1);
    assert.match(v2, /## 人工 SOP/);
    assert.match(extractAutoSection(v2), /抖音直达/);

    const used = detectUsedSkillNames([
      msg(1, 'assistant', 2, {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'u1', toolName: 'use_skill', input: { name: '多平台短视频发布' } }],
      }),
    ]);
    assert.deepEqual(used, ['多平台短视频发布']);

    const ctx = buildTaskContext({
      bot: { id: 'b1', name: '科技发布专员', role: '负责发布' } as any,
      memories: [],
      skills: [
        { name: '多平台短视频发布', description: '五平台发布 SOP 与实测经验' },
      ],
      mcpErrors: [],
      trigger: 'user',
    });
    assert.match(ctx, /- 多平台短视频发布: 五平台发布 SOP 与实测经验/);
    assert.doesNotMatch(ctx, /你的执行经验手册/);
  });
});
