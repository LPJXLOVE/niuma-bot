import './unit-env.js';
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { buildTaskContext } from '../src/agent/prompt.js';
import { pool } from '../src/db/index.js';
import { cleanDomainRules, normalizePlaybookDomain, renderRelevantDomainPlaybooks } from '../src/lib/domain-playbook.js';
import {
  evaluatePlaybookFitness,
  hasMeaningfulRuleChange,
  recordPlaybookSnapshot,
  taskFingerprint,
  type PlaybookHistoryState,
} from '../src/lib/playbook-fitness.js';
import { redis } from '../src/lib/redis.js';
import { buildExecutionProfile, renderTelemetryReport, type TraceMessage } from '../src/lib/run-telemetry.js';
import {
  buildSelfHealingSkillDraft,
  extractSuccessfulRecipes,
  shouldSuggestScriptCompilation,
} from '../src/lib/script-compiler.js';

after(async () => {
  redis.disconnect();
  await pool.end();
});

function msg(seq: number, role: 'user' | 'assistant' | 'tool', sec: number, content: any): TraceMessage {
  return { seq, role, runId: 'run_evo', createdAt: new Date(1_700_000_000_000 + sec * 1000), content };
}

describe('Agent 自我进化闭环（#1 选择门回滚 + #2 脚本自愈 + #3 跨 Bot 域名工艺 + #4 语义摩擦）', () => {
  it('#4 语义摩擦指标：自动识别 shallow_batch（假批量）、subtask_waste（子任务撞上限）与 domainsTouched', () => {
    const trace: TraceMessage[] = [msg(1, 'user', 0, { role: 'user', content: '发布视频' })];
    let seq = 2;
    let t = 10;
    // 5 次 mobile_run 每次只传 1 步（假批量）
    for (let i = 0; i < 5; i++) {
      trace.push(
        msg(seq++, 'assistant', t, {
          role: 'assistant',
          content: [{ type: 'tool-call', toolCallId: `mr_${i}`, toolName: 'mobile_run', input: { steps: [{ action: 'tap', ref: i + 1 }] } }],
        }),
      );
      trace.push(
        msg(seq++, 'tool', t, {
          role: 'tool',
          content: [{ type: 'tool-result', toolCallId: `mr_${i}`, toolName: 'mobile_run', output: { type: 'json', value: { ok: true } } }],
        }),
      );
      t += 12;
    }
    // 2 次 run_subtask 撞步数上限失败
    for (let i = 0; i < 2; i++) {
      trace.push(
        msg(seq++, 'assistant', t, {
          role: 'assistant',
          content: [{ type: 'tool-call', toolCallId: `st_${i}`, toolName: 'run_subtask', input: { goal: '发布 B 站' } }],
        }),
      );
      trace.push(
        msg(seq++, 'tool', t, {
          role: 'tool',
          content: [{ type: 'tool-result', toolCallId: `st_${i}`, toolName: 'run_subtask', output: { type: 'json', value: { error: '子任务已达到 34 步上限，尚未完全完成' } } }],
        }),
      );
      t += 80;
    }
    // 1 次 browser_navigate
    trace.push(
      msg(seq++, 'assistant', t, {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'nav_1', toolName: 'browser_navigate', input: { url: 'https://creator.douyin.com/creator-micro/content/upload' } }],
      }),
    );
    trace.push(
      msg(seq++, 'tool', t, {
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: 'nav_1', toolName: 'browser_navigate', output: { type: 'json', value: { url: 'https://creator.douyin.com/creator-micro/content/upload' } } }],
      }),
    );

    const profile = buildExecutionProfile(trace);
    const codes = new Set(profile.frictionSignals.map((f) => f.code));
    assert.ok(codes.has('shallow_batch'), '应识别 mobile_run 假批量退化');
    assert.ok(codes.has('subtask_waste'), '应识别 run_subtask 撞步数上限浪费');
    assert.deepEqual(profile.domainsTouched, ['creator.douyin.com']);
    assert.equal(profile.subtaskWaste.stepLimitHits, 2);

    const report = renderTelemetryReport(profile);
    assert.match(report, /批量工具步长效率/);
    assert.match(report, /creator\.douyin\.com/);
  });

  it('#1 演化选择门与自动回滚：新版本连续 2 次劣化时自动回滚并记录被否决改动', () => {
    const fp = taskFingerprint({ routineId: 'rt_publish' });
    let state: PlaybookHistoryState = { snapshots: [], rejectedSummaries: [] };
    state = recordPlaybookSnapshot(state, {
      version: 1,
      description: 'v1 稳定基线',
      content: '<!-- auto-playbook v1 -->\n- 稳定规则',
      baselineFingerprint: fp,
      baselineProfile: {
        totalDurationSec: 200,
        totalSteps: 20,
        totalToolCalls: 20,
        totalToolErrors: 1,
        byTool: [],
        slowestSteps: [],
        failureRecoveries: [],
        microLoops: [],
        batchEfficiency: [],
        subtaskWaste: { calls: 0, failures: 0, stepLimitHits: 0, totalSec: 0 },
        domainsTouched: [],
        frictionSignals: [],
      },
    });
    state = recordPlaybookSnapshot(state, {
      version: 2,
      description: 'v2 激进并行规则',
      content: '<!-- auto-playbook v2 -->\n- 坏规则',
    });

    // 第 1 次劣化：暂不回滚，累计 consecutiveRegressions = 1
    const r1 = evaluatePlaybookFitness(state, 2, { totalDurationSec: 320, totalSteps: 30, totalToolCalls: 30, totalToolErrors: 8 }, fp);
    assert.equal(r1.decision.action, 'keep');

    // 第 2 次连续劣化：触发自动回滚到 v1，且记录 v2 摘要到 rejectedSummaries
    const r2 = evaluatePlaybookFitness(r1.nextState, 2, { totalDurationSec: 350, totalSteps: 32, totalToolCalls: 30, totalToolErrors: 9 }, fp);
    assert.equal(r2.decision.action, 'rollback');
    assert.equal(r2.decision.rollbackTarget?.version, 1);
    assert.ok(r2.nextState.rejectedSummaries.includes('v2 激进并行规则'));

    // 防 Reward Hacking：即使速度很快（50s/5步），只要用户给了👎或返工，依然判劣化并回滚
    let qState = recordPlaybookSnapshot(r2.nextState, { version: 3, description: 'v3 偷工减料规则', content: '<!-- auto-playbook v3 -->\n- 跳过查重' });
    const q1 = evaluatePlaybookFitness(qState, 3, { totalDurationSec: 50, totalSteps: 5, totalToolCalls: 5, totalToolErrors: 0 }, fp, { negativeFeedback: true });
    assert.equal(q1.decision.action, 'keep');
    const q2 = evaluatePlaybookFitness(q1.nextState, 3, { totalDurationSec: 45, totalSteps: 5, totalToolCalls: 5, totalToolErrors: 0 }, fp, { hadRework: true });
    assert.equal(q2.decision.action, 'rollback');
    assert.equal(q2.decision.rollbackTarget?.version, 1);

    // 最小变更门（Change Gate）：规则集几乎未变时不升版本
    const oldMd = '<!-- auto-playbook v1 -->\n- 规则一检查封面\n- 规则二合并步骤\n- 规则三直达上传页\n- 规则四不装重包\n- 规则五核对账号\n- 规则六不重复探测\n- 规则七看管理页回查\n- 规则八不猜上传成功\n- 规则九用ref区分同名\n- 规则十看封面预览';
    const sameRules = ['规则一检查封面', '规则二合并步骤', '规则三直达上传页', '规则四不装重包', '规则五核对账号', '规则六不重复探测', '规则七看管理页回查', '规则八不猜上传成功', '规则九用ref区分同名', '规则十看封面预览'];
    assert.equal(hasMeaningfulRuleChange(oldMd, sameRules), false);
    assert.equal(hasMeaningfulRuleChange(oldMd, [...sameRules.slice(0, 7), '全新规则A', '全新规则B', '全新规则C']), true);
  });

  it('#3 跨 Bot 域名工艺库：独立存储不污染团队共享记忆，按域名自动注入给同团队其他 Bot', () => {
    assert.equal(normalizePlaybookDomain('https://channels.weixin.qq.com/platform/post/create'), 'channels.weixin.qq.com');
    const cleaned = cleanDomainRules([
      '视频号上传完成看「封面预览」',
      '视频号上传完成看「封面预览」',
      '草稿箱直达 /platform/post/draftListManager',
    ]);
    assert.equal(cleaned.length, 2);

    const domainPlaybooks = [
      { domain: 'channels.weixin.qq.com', rules: cleaned, updatedAt: '2026-12-23' },
      { domain: 'unrelated.example.com', rules: ['无关站点规则'], updatedAt: '2026-12-23' },
    ];
    const section = renderRelevantDomainPlaybooks(domainPlaybooks, ['请帮我发布到视频号 channels.weixin.qq.com']);
    assert.match(section, /channels\.weixin\.qq\.com/);
    assert.match(section, /封面预览/);
    assert.doesNotMatch(section, /unrelated\.example\.com/);

    // buildTaskContext 自动把命中的域名工艺注入给另一个同团队 Bot（完全独立于 teamMemories）
    const ctx = buildTaskContext({
      bot: { id: 'bot_other', name: '山河旧事录视频号', role: '负责发布 channels.weixin.qq.com 视频号内容' } as any,
      memories: [],
      teamMemories: [],
      domainPlaybooks,
      skills: [],
      mcpErrors: [],
      trigger: 'user',
    });
    assert.match(ctx, /团队共享网站工艺/);
    assert.match(ctx, /封面预览/);
  });

  it('#2 确定性配方提取与 L3 自愈脚本编译建议', () => {
    const trace: TraceMessage[] = [msg(1, 'user', 0, { role: 'user', content: '发布视频' })];
    let seq = 2;
    let t = 20;
    for (let i = 0; i < 9; i++) {
      trace.push(
        msg(seq++, 'assistant', t, {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: `br_${i}`,
              toolName: 'browser_run',
              input: {
                steps: [
                  {
                    action: i === 0 ? 'navigate' : 'click',
                    ...(i === 0 ? { url: 'https://channels.weixin.qq.com/platform/post/create' } : { target: { text: `按钮${i}` } }),
                    expect: { text: ['封面预览'] },
                  },
                ],
              },
            },
          ],
        }),
      );
      trace.push(
        msg(seq++, 'tool', t, {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: `br_${i}`,
              toolName: 'browser_run',
              output: { type: 'json', value: { url: 'https://channels.weixin.qq.com/platform/post/create', run: { ok: true, completed: 1 } } },
            },
          ],
        }),
      );
      t += 20;
    }

    const profile = buildExecutionProfile(trace);
    const recipes = extractSuccessfulRecipes(trace);
    assert.equal(recipes.length, 1);
    assert.equal(recipes[0].domain, 'channels.weixin.qq.com');
    assert.equal(shouldSuggestScriptCompilation(profile, recipes), true);

    const draft = buildSelfHealingSkillDraft({ botName: '科技发布专员', profile, recipes });
    assert.match(draft.title, /确定性网页自愈脚本/);
    assert.match(draft.content, /单步异常自愈/);
    assert.match(draft.content, /channels\.weixin\.qq\.com/);
  });
});
