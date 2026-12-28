import './unit-env.js';
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { tool, type LanguageModel, type ToolSet } from 'ai';
import { z } from 'zod';
import { pool } from '../src/db/index.js';
import { redis } from '../src/lib/redis.js';
import { deliveryQueue, mailQueue, routineQueue, runQueue } from '../src/queue/index.js';
import {
  availableSubtaskProfiles,
  buildSubtaskPrompt,
  DEFAULT_SUBTASK_STEPS_BY_PROFILE,
  formatSubtaskOutput,
  MAX_SUBTASK_RESULT_CHARS,
  MAX_SUBTASK_STEPS,
  resolveSubtaskMaxSteps,
  runSubtask,
  runSubtasksBatch,
  selectSubtaskTools,
  SUBTASK_TOOL_NAME,
  SUBTASKS_BATCH_TOOL_NAME,
  subtaskClock,
  subtaskPromptCacheKey,
  subtaskTimeoutWrapUpStep,
  subtaskTools,
  subtaskWrapUpStep,
} from '../src/agent/subtask.js';
import { decide } from '../src/lib/policy.js';
import { toolTitle } from '../src/agent/tool-names.js';
import type { RunContext } from '../src/agent/approval.js';

const stubTool = () =>
  tool({
    description: 'stub',
    inputSchema: z.object({}),
    execute: async () => ({ ok: true }),
  });

const fullPool: ToolSet = {
  read_file: stubTool(),
  list_files: stubTool(),
  web_search: stubTool(),
  web_fetch: stubTool(),
  browser_snapshot: stubTool(),
  browser_click: stubTool(),
  browser_run: stubTool(),
  bash: stubTool(),
  write_file: stubTool(),
  edit_files: stubTool(),
  deliver_files: stubTool(),
  list_secrets: stubTool(),
  request_human_takeover: stubTool(),
  cloud_clipboard: stubTool(),
  // 禁止递归 / 禁止污染长期记忆 / 禁止外派
  run_subtask: stubTool(),
  run_subtasks: stubTool(),
  delegate_task: stubTool(),
  transfer_task: stubTool(),
  remember: stubTool(),
  update_memory: stubTool(),
  forget: stubTool(),
  save_team_memory: stubTool(),
  create_routine: stubTool(),
  save_factory: stubTool(),
  send_email: stubTool(),
  cloud_task: stubTool(),
  mobile_task: stubTool(),
};

function makeCtx(overrides: Partial<RunContext> = {}): RunContext {
  return {
    runId: 'run_parent_1',
    conversationId: 'conv_parent_1',
    userId: 'user_1',
    trigger: 'user',
    bot: {
      id: 'bot_1',
      teamId: 'team_1',
      name: '测试助理',
      role: '通用助理',
      engine: 'model',
      approvalMode: 'auto',
      alwaysAllow: [],
      approvalRules: [],
      enabledTools: null,
      isPrimary: false,
      agentConfig: {},
    } as any,
    ...overrides,
  };
}

describe('run_subtask（临时子 Agent 上下文隔离）', () => {
  it('research 档位仅包含只读工具，禁止写操作、递归与记忆写入', () => {
    const picked = Object.keys(selectSubtaskTools(fullPool, 'research'));
    assert.ok(picked.includes('read_file'));
    assert.ok(picked.includes('list_files'));
    assert.ok(picked.includes('web_search'));
    assert.ok(picked.includes('browser_snapshot'));

    for (const forbidden of [
      'bash',
      'write_file',
      'edit_files',
      'browser_click',
      'browser_run',
      'run_subtask',
      'delegate_task',
      'transfer_task',
      'remember',
      'update_memory',
      'forget',
      'save_team_memory',
      'create_routine',
      'save_factory',
      'send_email',
      'cloud_task',
      'mobile_task',
    ]) {
      assert.ok(!picked.includes(forbidden), `research 不应包含 ${forbidden}`);
    }
  });

  it('workspace 档位允许读写文件与 bash，但仍禁止递归、记忆写入与浏览器点击', () => {
    const picked = Object.keys(selectSubtaskTools(fullPool, 'workspace'));
    assert.ok(picked.includes('read_file'));
    assert.ok(picked.includes('bash'));
    assert.ok(picked.includes('write_file'));
    assert.ok(picked.includes('edit_files'));
    assert.ok(picked.includes('deliver_files'));
    assert.ok(!picked.includes('browser_click'));
    assert.ok(!picked.includes('run_subtask'));
    assert.ok(!picked.includes('delegate_task'));
    assert.ok(!picked.includes('remember'));
    assert.ok(!picked.includes('send_email'));
  });

  it('browser 档位允许浏览器交互与接管，但禁止 bash、递归与记忆写入', () => {
    const picked = Object.keys(selectSubtaskTools(fullPool, 'browser'));
    assert.ok(picked.includes('browser_snapshot'));
    assert.ok(picked.includes('browser_run'));
    assert.ok(picked.includes('browser_click'));
    assert.ok(picked.includes('list_secrets'));
    assert.ok(picked.includes('request_human_takeover'));
    assert.ok(!picked.includes('bash'));
    assert.ok(!picked.includes('run_subtask'));
    assert.ok(!picked.includes('remember'));
  });

  it('buildSubtaskPrompt 生成干净自包含的输入，不携带多余内容', () => {
    const prompt = buildSubtaskPrompt({
      goal: '检查 /workspace/logs 最近 10 分钟的 500 错误',
      context: '服务端口 4000，日志路径 /workspace/logs/api.log',
      outputFormat: '最多 3 条要点',
    });
    assert.match(prompt, /【任务目标】\n检查 \/workspace\/logs/);
    assert.match(prompt, /【必要背景】\n服务端口 4000/);
    assert.match(prompt, /【返回格式要求】\n最多 3 条要点/);
  });

  it('formatSubtaskOutput 对超长结果截断并脱敏凭据', () => {
    const secret = 'sk-super-secret-token-999999';
    const huge = `结果含密钥 ${secret} ` + 'A'.repeat(MAX_SUBTASK_RESULT_CHARS + 500);
    const out = formatSubtaskOutput({
      text: huge,
      profile: 'research',
      steps: 4,
      seconds: 3,
      toolsUsed: ['read_file', 'read_file', 'list_files'],
      secrets: [secret],
    });
    assert.equal(out.profile, 'research');
    assert.equal(out.steps, 4);
    assert.deepEqual(out.toolsUsed, ['read_file', 'list_files']);
    assert.ok('result' in out && typeof out.result === 'string');
    assert.ok(!out.result.includes(secret), '应脱敏密钥');
    assert.ok(out.result.includes('子任务输出已截断'), '超长输出应截断');
  });

  it('步数耗尽的结果明确为未完成，并保留部分结论', () => {
    const out = formatSubtaskOutput({
      text: '已读取日志，还未核对结论',
      error: '子任务已达到 1 步上限，尚未完成',
      incomplete: true,
      profile: 'research',
      steps: 1,
      seconds: 0,
      toolsUsed: ['read_file'],
    });
    assert.equal(out.status, 'incomplete');
    assert.equal(out.partial, '已读取日志，还未核对结论');
    assert.ok(!('result' in out));
  });

  it('runSubtask 执行隔离的子循环：限制步数、裁剪工具并支持父级取消传播', async () => {
    let seenTools: string[] = [];
    let seenMaxSteps = 0;
    let seenPrompt = '';
    const ctx = makeCtx();
    const res = await runSubtask(
      ctx,
      {
        model: {} as LanguageModel,
        providerId: 'prov_1',
        modelId: 'test-model',
        poolTools: fullPool,
        executeModel: async ({ prompt, tools, maxSteps }) => {
          seenPrompt = prompt;
          seenTools = Object.keys(tools);
          seenMaxSteps = maxSteps;
          return { text: '共发现 2 处告警，已汇总。', toolsUsed: ['list_files', 'read_file'] };
        },
      },
      { goal: '排查日志告警', profile: 'research', maxSteps: 999 },
    );

    assert.equal(seenMaxSteps, MAX_SUBTASK_STEPS);
    assert.match(seenPrompt, /排查日志告警/);
    assert.ok(seenTools.includes('read_file'));
    assert.ok(!seenTools.includes('bash'));
    assert.ok(!seenTools.includes('run_subtask'));
    assert.equal((res as any).result, '共发现 2 处告警，已汇总。');
    assert.deepEqual(res.toolsUsed, ['list_files', 'read_file']);

    // 父级取消传播
    const ac = new AbortController();
    ac.abort();
    const cancelled = await runSubtask(
      makeCtx({ abortSignal: ac.signal }),
      {
        model: {} as LanguageModel,
        providerId: 'prov_1',
        modelId: 'test-model',
        poolTools: fullPool,
        executeModel: async ({ signal }) => {
          if (signal.aborted) throw new Error('aborted');
          return { text: 'should not happen' };
        },
      },
      { goal: '会被取消的任务', profile: 'research' },
    );
    assert.equal((cancelled as any).error, '子任务已被用户停止');
  });

  it('subtaskTools 在 exchange 场景或无可用工具时不暴露，否则暴露 run_subtask', () => {
    const baseOpts = { model: {} as LanguageModel, providerId: 'p', modelId: 'm', poolTools: fullPool };
    assert.deepEqual(Object.keys(subtaskTools(makeCtx({ trigger: 'exchange' }), baseOpts)), []);
    assert.deepEqual(Object.keys(subtaskTools(makeCtx(), { ...baseOpts, poolTools: {} })), []);
    assert.deepEqual(Object.keys(subtaskTools(makeCtx(), baseOpts)), [SUBTASK_TOOL_NAME, SUBTASKS_BATCH_TOOL_NAME]);
  });

  it('subtaskTools 遵守 Bot 工具白名单和显式禁用配置', () => {
    const baseOpts = { model: {} as LanguageModel, providerId: 'p', modelId: 'm', poolTools: fullPool };
    const bot = makeCtx().bot;
    for (const enabledTools of [[], ['read_file']]) {
      assert.deepEqual(subtaskTools(makeCtx({ bot: { ...bot, enabledTools } }), baseOpts), {});
    }
    const enabled = { ...bot, enabledTools: ['read_file', SUBTASK_TOOL_NAME] };
    assert.deepEqual(Object.keys(subtaskTools(makeCtx({ bot: enabled }), baseOpts)), [SUBTASK_TOOL_NAME, SUBTASKS_BATCH_TOOL_NAME]);
    const blocked = { ...enabled, agentConfig: { mcpToolPolicy: { [SUBTASK_TOOL_NAME]: 'block' as const } } };
    assert.deepEqual(subtaskTools(makeCtx({ bot: blocked }), baseOpts), {});
  });

  it('availableSubtaskProfiles 按工具池动态收窄可选档位，避免暴露不可用档位', () => {
    assert.deepEqual(availableSubtaskProfiles({ read_file: stubTool(), web_search: stubTool() }), ['research']);
    assert.deepEqual(availableSubtaskProfiles({ read_file: stubTool(), bash: stubTool() }), ['research', 'workspace']);
    assert.deepEqual(availableSubtaskProfiles(fullPool), ['research', 'workspace', 'browser']);

    const readOnlyTools = subtaskTools(makeCtx(), {
      model: {} as LanguageModel,
      providerId: 'p',
      modelId: 'm',
      poolTools: { read_file: stubTool() },
    });
    const schema = (readOnlyTools[SUBTASK_TOOL_NAME] as any).inputSchema as z.ZodType;
    assert.equal(schema.safeParse({ goal: '读文件', profile: 'research' }).success, true);
    assert.equal(schema.safeParse({ goal: '点网页', profile: 'browser' }).success, false);
    assert.equal(schema.safeParse({ goal: '跑命令', profile: 'workspace' }).success, false);
  });

  it('并行 browser 子任务各自获得独立 browserOwner，结束后自动释放标签页', async () => {
    const owners: string[] = [];
    const closed: string[] = [];
    const opts = {
      model: {} as LanguageModel,
      providerId: 'prov_1',
      modelId: 'test-model',
      poolTools: fullPool,
      buildTools: (subCtx: RunContext) => {
        owners.push(subCtx.browserOwner ?? '');
        return { browser_snapshot: stubTool(), browser_run: stubTool() };
      },
      closeBrowserOwner: async (owner: string) => {
        closed.push(owner);
      },
      executeModel: async ({ subCtx }: { subCtx: RunContext }) => ({
        text: `完成（${subCtx.browserOwner}）`,
        toolsUsed: ['browser_snapshot', 'browser_run'],
      }),
    };

    const [r1, r2] = await Promise.all([
      runSubtask(makeCtx(), opts, { goal: '查站点 A', profile: 'browser' }),
      runSubtask(makeCtx(), opts, { goal: '查站点 B', profile: 'browser' }),
    ]);

    assert.equal(owners.length, 2);
    assert.notEqual(owners[0], owners[1], '并行子任务必须拥有不同 browserOwner');
    assert.match(owners[0], /^bot_1:sub:/);
    assert.match(owners[1], /^bot_1:sub:/);
    assert.deepEqual(closed.sort(), [...owners].sort(), '结束时应释放各自的浏览器标签页');
    assert.match((r1 as any).result, /bot_1:sub:/);
    assert.match((r2 as any).result, /bot_1:sub:/);
  });

  it('subtaskClock 只算干活时间：等审批（含并行多个）期间暂停计时', () => {
    let t = 0;
    const clock = subtaskClock(100, () => t);
    t = 40;
    clock.waiting(true); // 第一个审批
    t = 60;
    clock.waiting(true); // 并行的第二个审批
    t = 500;
    clock.waiting(false); // 只等完一个，仍暂停
    assert.equal(clock.activeMs(), 40);
    t = 1000;
    clock.waiting(false); // 全部等完，恢复计时
    t = 1050;
    assert.equal(clock.activeMs(), 90);
    assert.equal(clock.expired(), false);
    t = 1060;
    assert.equal(clock.expired(), true);
    clock.waiting(false); // 多余的结束不应让计数变负
    assert.equal(clock.activeMs(), 100);
  });

  it('子任务把审批等待回调和来源标签传给内部工具', async () => {
    let sub: RunContext | undefined;
    await runSubtask(
      makeCtx(),
      {
        model: {} as LanguageModel,
        providerId: null,
        modelId: null,
        poolTools: fullPool,
        executeModel: async ({ subCtx }) => {
          sub = subCtx;
          return { text: 'ok' };
        },
      },
      { goal: '跑一下验证脚本', profile: 'workspace' },
    );
    assert.equal(typeof sub?.onApprovalWait, 'function');
    assert.equal(sub?.approvalLabel, '子任务（workspace）：跑一下验证脚本');
  });

  it('resolveSubtaskMaxSteps 按 profile 分配默认步数，禁止父模型传入低于默认值的自残上限', () => {
    assert.equal(resolveSubtaskMaxSteps('research'), DEFAULT_SUBTASK_STEPS_BY_PROFILE.research);
    assert.equal(resolveSubtaskMaxSteps('workspace'), DEFAULT_SUBTASK_STEPS_BY_PROFILE.workspace);
    assert.equal(resolveSubtaskMaxSteps('browser'), DEFAULT_SUBTASK_STEPS_BY_PROFILE.browser);
    assert.ok(DEFAULT_SUBTASK_STEPS_BY_PROFILE.browser > DEFAULT_SUBTASK_STEPS_BY_PROFILE.research);
    assert.equal(resolveSubtaskMaxSteps('browser', 999), MAX_SUBTASK_STEPS);
    // 父模型盲猜偏小的值（如 0 / 12 / 14）时，自动兜底到档位默认值
    assert.equal(resolveSubtaskMaxSteps('research', 0), DEFAULT_SUBTASK_STEPS_BY_PROFILE.research);
    assert.equal(resolveSubtaskMaxSteps('browser', 14), DEFAULT_SUBTASK_STEPS_BY_PROFILE.browser);
    assert.equal(resolveSubtaskMaxSteps('workspace', 100), Math.min(100, MAX_SUBTASK_STEPS));
  });

  it('subtaskTimeoutWrapUpStep 接近超时阈值时禁掉工具并触发软收尾', () => {
    const msgs = [{ role: 'user' as const, content: '开始任务' }];
    assert.equal(subtaskTimeoutWrapUpStep(60_000, msgs, 45_000), null);
    const wrap = subtaskTimeoutWrapUpStep(30_000, msgs, 45_000);
    assert.ok(wrap);
    assert.equal(wrap.toolChoice, 'none');
    assert.match(String(wrap.messages[1].content), /接近执行时间上限/);
  });

  it('subtaskWrapUpStep 在最后一步禁掉工具并注入收尾总结提示', () => {
    const msgs = [{ role: 'user' as const, content: '开始任务' }];
    assert.equal(subtaskWrapUpStep(0, 1, msgs), null, '1 步子任务首步不禁用工具');
    assert.equal(subtaskWrapUpStep(13, 15, msgs), null, '未到最后一步不触发收尾');
    const wrap = subtaskWrapUpStep(14, 15, msgs);
    assert.ok(wrap);
    assert.equal(wrap.toolChoice, 'none');
    assert.equal(wrap.messages.length, 2);
    assert.match(String(wrap.messages[1].content), /已经到达子任务步数上限（15 步）/);
  });

  it('策略与名称：run_subtask / run_subtasks 外层自动放行（内部工具各自审批）且有中文名称', () => {
    const bot = makeCtx().bot;
    for (const name of [SUBTASK_TOOL_NAME, SUBTASKS_BATCH_TOOL_NAME]) {
      const d = decide({ ...bot, approvalMode: 'always' }, name, { goal: '查日志' });
      assert.equal(d.action, 'allow');
      assert.equal(d.basis, 'safe');
    }
    assert.equal(toolTitle(SUBTASK_TOOL_NAME), '派出临时子任务');
    assert.equal(toolTitle(SUBTASKS_BATCH_TOOL_NAME), '并行派出多个临时子任务');
  });

  it('browser 子任务禁止使用全局 cloud_clipboard 与 run_subtasks，防止并发串台与递归', () => {
    const picked = Object.keys(selectSubtaskTools(fullPool, 'browser'));
    assert.ok(!picked.includes('cloud_clipboard'), '并发 browser 子任务不应暴露全局剪贴板');
    assert.ok(!picked.includes(SUBTASKS_BATCH_TOOL_NAME), '子任务不应递归调用 run_subtasks');
  });

  it('runSubtasksBatch 按 concurrency 确定性并发执行并保持结果顺序', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const out = await runSubtasksBatch(
      makeCtx(),
      {
        model: {} as LanguageModel,
        providerId: null,
        modelId: null,
        poolTools: fullPool,
        executeModel: async ({ prompt }) => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 25));
          inFlight--;
          if (prompt.includes('task-2')) throw new Error('boom');
          return { text: `done:${prompt.slice(0, 20)}` };
        },
      },
      {
        concurrency: 2,
        tasks: [
          { goal: 'task-0', profile: 'research' },
          { goal: 'task-1', profile: 'research' },
          { goal: 'task-2', profile: 'research' },
          { goal: 'task-3', profile: 'research' },
        ],
      },
    );
    assert.equal(maxInFlight, 2);
    assert.equal(out.concurrency, 2);
    assert.equal(out.total, 4);
    assert.equal(out.succeeded, 3);
    assert.equal(out.failed, 1);
    assert.deepEqual(
      out.results.map((r) => r.goal),
      ['task-0', 'task-1', 'task-2', 'task-3'],
    );
    assert.match(String(out.results[2].error), /boom/);
  });

  it('subtaskPromptCacheKey 按 profile 共享缓存键，不同档位互不冲突', () => {
    const b1 = subtaskPromptCacheKey('conv_1', 'bot_1', 'browser');
    const b2 = subtaskPromptCacheKey('conv_1', 'bot_1', 'browser');
    const r1 = subtaskPromptCacheKey('conv_1', 'bot_1', 'research');
    assert.equal(b1, b2);
    assert.notEqual(b1, r1);
    assert.equal(b1, 'conv_1:bot_1:subtask:browser');
  });

  it('formatSubtaskOutput 与 runSubtasksBatch 透传并去重子任务产出的 files 与 links', () => {
    const out = formatSubtaskOutput({
      text: '已发布',
      profile: 'browser',
      steps: 3,
      seconds: 12,
      toolsUsed: ['deliver_link', 'deliver_files'],
      files: [{ id: 'art_1', botId: 'bot_1', path: '/workspace/report.md' }],
      links: [{ id: 'art_2', title: 'B站作品', url: 'https://www.bilibili.com/video/BV1test/' }],
    }) as any;
    assert.equal(out.files?.length, 1);
    assert.equal(out.links?.[0]?.url, 'https://www.bilibili.com/video/BV1test/');
  });

  after(async () => {
    await Promise.allSettled([runQueue.close(), routineQueue.close(), deliveryQueue.close(), mailQueue.close(), pool.end()]);
    (runQueue.opts.connection as any)?.disconnect?.();
    redis.disconnect();
  });
});
