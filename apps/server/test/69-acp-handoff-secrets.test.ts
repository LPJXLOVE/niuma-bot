import './unit-env.js';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { redis } from '../src/lib/redis.js';
import { pool } from '../src/db/index.js';

after(async () => {
  redis.disconnect();
  await pool.end().catch(() => {});
});
import { ENGINE_CAPABILITIES, engineLabel, getEngineCapabilities } from '../src/agent/adapters/types.js';
import { probeAcpCommand, runAcpAgent } from '../src/agent/adapters/acp.js';
import { parseCodebuddySessionUsage } from '../src/agent/adapters/codebuddy-code.js';
import { normalizeUsage } from '../src/lib/usage.js';
import { buildPortableHandoff, compactHandoffText, GROUP_CLI_SESSION_ROLLOVER_INPUT_TOKENS, shouldRolloverGroupSession } from '../src/lib/context-handoff.js';
import { defaultAgentCwd, isolatedAgentGitCeiling, repoRoot } from '../src/lib/paths.js';
import { annotateStaleBotReferences, buildDelegationFailureSummary, extractReferencedSkillNames, isModelIncompatibleWithEngine, sanitizeAgentModelForEngine } from '../src/lib/bot-health.js';
import { clearOpCache, isOpRef, resolveOpRef, testOpRef } from '../src/lib/vault.js';
import { secretRequestSchema } from '../src/lib/secret-requests.js';

describe('1. Adapter 能力声明与通用 ACP 协议', () => {
  it('声明全部引擎的能力矩阵', () => {
    assert.equal(engineLabel('acp'), 'ACP 通用引擎');
    assert.equal(engineLabel('codebuddy-code'), 'CodeBuddy Code');
    assert.equal(getEngineCapabilities('acp').supportsCustomCommand, true);
    assert.equal(getEngineCapabilities('acp').supportsApprovalCard, true);
    assert.equal(getEngineCapabilities('codex').supportsSandboxMode, true);
    assert.equal(getEngineCapabilities('model').isLocal, false);
    assert.equal(getEngineCapabilities('deepseek-harness').supportsResume, true);
    assert.equal(getEngineCapabilities('codebuddy-code').supportsResume, true);
    assert.deepEqual(Object.keys(ENGINE_CAPABILITIES).sort(), ['acp', 'antigravity', 'claude-code', 'codebuddy-code', 'codex', 'deepseek-harness', 'minimax-code', 'model']);
  });

  it('续接 DeepSeek Harness 会话，并用 ACP 配置选项设置模型和推理强度', async () => {
    const script = `
const readline = require('node:readline');
const assert = require('node:assert/strict');
const model = { id: 'model', type: 'select', currentValue: 'old-model', options: [{
  group: 'deepseek-official', options: [{ name: 'DeepSeek Pro', value: '["deepseek-official","deepseek-v4-pro"]' }],
}] };
const effort = { id: 'reasoning_effort', type: 'select', currentValue: 'high', options: [
  { name: 'Low', value: 'low' }, { name: 'High', value: 'high' },
] };
const configOptions = [model, effort];
let resumed = false;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  function reply(result) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
  }
  if (method === 'initialize') return reply({ agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } });
  assert.equal(params.sessionId, 'previous-session');
  if (method === 'session/resume') {
    resumed = true;
    return reply({ configOptions });
  }
  assert.ok(resumed);
  if (method === 'session/set_config_option') {
    const option = configOptions.find((item) => item.id === params.configId);
    assert.ok(option);
    option.currentValue = params.value;
    return reply({ configOptions });
  }
  if (method === 'session/prompt') {
    assert.equal(model.currentValue, '["deepseek-official","deepseek-v4-pro"]');
    assert.equal(effort.currentValue, 'low');
    return reply({ stopReason: 'end_turn' });
  }
  assert.equal(method, 'session/close');
  reply({});
});
`;
    const result = await runAcpAgent({
      runId: 'run_dsh', conversationId: 'conv_dsh', bot: { approvalMode: 'ask' },
    } as Parameters<typeof runAcpAgent>[0], {
      command: process.execPath,
      args: ['-e', script],
      cwd: process.cwd(),
      env: process.env,
      prompt: 'Continue',
      deepseekHarness: true,
      sessionId: 'previous-session',
      model: 'deepseek-v4-pro',
      reasoningEffort: 'low',
      onSessionId: () => assert.fail('replaced the existing session'),
    });
    assert.equal(result.failure, undefined);
    assert.equal(result.sessionId, 'previous-session');
  });

  it('probeAcpCommand 与 runAcpAgent 可与真实 stdio JSON-RPC ACP 进程交互', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'openbot-acp-test-'));
    const scriptPath = path.join(dir, 'fake-acp.mjs');
    writeFileSync(
      scriptPath,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let pendingPermResolve = null;

rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
    if (pendingPermResolve) { pendingPermResolve(msg.result); pendingPermResolve = null; }
    return;
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'MockACP', version: '0.9.1' }, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp_sess_42' } });
  } else if (msg.method === 'session/set_model') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call', toolCallId: 'tc_1', title: 'bash', kind: 'execute', rawInput: { command: 'echo hi' } } } });
    send({
      jsonrpc: '2.0',
      id: 9001,
      method: 'session/request_permission',
      params: {
        toolCall: { toolCallId: 'tc_1', title: 'bash', rawInput: { command: 'echo hi' } },
        options: [{ optionId: 'opt_allow', name: 'Allow once', kind: 'allow_once' }, { optionId: 'opt_deny', name: 'Reject', kind: 'reject_once' }],
      },
    });
    pendingPermResolve = (permRes) => {
      const ok = permRes?.outcome?.optionId === 'opt_allow';
      send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_1', status: ok ? 'completed' : 'failed', content: [{ type: 'text', text: ok ? 'hi' : 'denied' }] } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP 执行完成：' + (ok ? '已批准' : '被拒绝') } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 8 } } });
    };
  }
});
`,
    );

    try {
      const probe = await probeAcpCommand(process.execPath, [scriptPath], process.env, dir);
      assert.equal(probe.ok, true);
      assert.equal(probe.agentName, 'MockACP');
      assert.equal(probe.agentVersion, '0.9.1');
      assert.equal(probe.protocolVersion, 1);

      let savedSid = '';
      const fakeCtx: any = {
        runId: 'run_acp_1',
        conversationId: 'conv_acp_1',
        userId: 'team_1',
        delegationDepth: 0,
        trigger: 'user',
        bot: { id: 'bot_1', teamId: 'team_1', name: 'ACP Bot', engine: 'acp', approvalMode: 'auto' },
      };
      const res = await runAcpAgent(fakeCtx, {
        command: process.execPath,
        args: [scriptPath],
        cwd: dir,
        env: process.env,
        prompt: '跑一个命令',
        model: 'mock-model',
        onSessionId: (sid) => {
          savedSid = sid;
        },
      });
      assert.equal(res.failure, undefined);
      assert.equal(savedSid, 'acp_sess_42');
      assert.equal(res.sessionId, 'acp_sess_42');
      assert.match(res.finalText, /ACP 执行完成：已批准/);
      assert.ok(res.messages.some((m) => m.role === 'tool'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('2. 便携式上下文交接（Portable Context Handoff）', () => {
  it('compactHandoffText 压缩空白并按预算截断', () => {
    assert.equal(compactHandoffText('  hello   \n\n  world  '), 'hello world');
    const long = 'a'.repeat(50);
    const out = compactHandoffText(long, 10);
    assert.equal(out.length, 10);
    assert.ok(out.endsWith('…'));
  });

  it('提取消息、命令、文件变更并支持增量切片', () => {
    const history = [
      { seq: 1, role: 'user' as const, content: { role: 'user', content: '帮我重构 vault.ts 并跑测试' } },
      {
        seq: 2,
        role: 'assistant' as const,
        content: {
          role: 'assistant',
          content: [
            { type: 'text', text: '好的，我先修改文件再跑测试。' },
            { type: 'tool-call', toolCallId: 'c1', toolName: 'Edit', input: { file_path: 'apps/server/src/lib/vault.ts' } },
            { type: 'tool-call', toolCallId: 'c2', toolName: 'bash', input: { command: 'npm test' } },
          ],
        },
      },
      {
        seq: 3,
        role: 'tool' as const,
        content: {
          role: 'tool',
          content: [
            { type: 'tool-result', toolCallId: 'c1', toolName: 'Edit', output: { type: 'text', value: 'ok' } },
            { type: 'tool-result', toolCallId: 'c2', toolName: 'bash', output: { type: 'error-text', value: 'fail' } },
          ],
        },
      },
      { seq: 4, role: 'assistant' as const, content: { role: 'assistant', content: '⚠️ 任务失败：超时' } },
      { seq: 5, role: 'user' as const, content: { role: 'user', content: '换成 Codex 继续修' } },
    ];

    const summary = buildPortableHandoff(history, { botName: '研发助手', fromLabel: 'Claude Code', beforeSeq: 5 });
    assert.match(summary, /来自 Claude Code/);
    assert.match(summary, /\[用户\] 帮我重构 vault\.ts 并跑测试/);
    assert.match(summary, /\[文件变更\/完成\] apps\/server\/src\/lib\/vault\.ts/);
    assert.match(summary, /\[命令\/失败\] `npm test`/);
    assert.match(summary, /涉及文件：`apps\/server\/src\/lib\/vault\.ts`/);
    assert.ok(!summary.includes('⚠️ 任务失败'));
    assert.ok(!summary.includes('换成 Codex 继续修'));
  });

  it('群聊滚动重置阈值判断与多成员发言人标注', () => {
    assert.equal(shouldRolloverGroupSession(null), false);
    assert.equal(shouldRolloverGroupSession(undefined), false);
    assert.equal(shouldRolloverGroupSession(GROUP_CLI_SESSION_ROLLOVER_INPUT_TOKENS - 1), false);
    assert.equal(shouldRolloverGroupSession(GROUP_CLI_SESSION_ROLLOVER_INPUT_TOKENS), true);
    assert.equal(shouldRolloverGroupSession(19_790_000), true);

    const names = new Map([
      ['bot_a', '公众号助手'],
      ['bot_b', '公众号文案'],
    ]);
    const summary = buildPortableHandoff(
      [
        { seq: 1, role: 'user', content: { role: 'user', content: '开始制作' } },
        { seq: 2, role: 'assistant', authorBotId: 'bot_a', content: { role: 'assistant', content: '已完成选题调研' } },
        { seq: 3, role: 'assistant', authorBotId: 'bot_b', content: { role: 'assistant', content: '已完成初稿写入 copy/' } },
        { seq: 4, role: 'user', content: { role: 'user', content: '上传' } },
      ],
      { botName: '公众号助手', authorNames: names, fromLabel: '群聊长会话自动压缩续接', beforeSeq: 4 },
    );
    assert.match(summary, /\[公众号助手\] 已完成选题调研/);
    assert.match(summary, /\[公众号文案\] 已完成初稿写入 copy\//);
    assert.ok(!summary.includes('上传'));
  });

  it('isolatedAgentGitCeiling 仅隔离仓库内部的默认暂存工作目录', () => {
    const scratch = defaultAgentCwd('bot_test_iso');
    const expected = scratch.startsWith(repoRoot + path.sep) ? path.dirname(scratch) : undefined;
    assert.equal(isolatedAgentGitCeiling(scratch, true), expected);
    // 用户显式配置的目录（包括指向仓库根本身）不被拦截
    assert.equal(isolatedAgentGitCeiling(scratch, false), undefined);
    assert.equal(isolatedAgentGitCeiling(repoRoot, true), undefined);
    assert.equal(isolatedAgentGitCeiling('/tmp/external-project', true), undefined);
  });

  it('委派失败回调自动附带遗留产物清单与最后实质汇报', () => {
    const out = buildDelegationFailureSummary('claude 退出码 143', {
      artifactPaths: ['/workspace/episodes/2026-11-26/final/video.mp4'],
      tailMessages: [
        {
          role: 'assistant',
          content: {
            role: 'assistant',
            content: [
              { type: 'tool-call', toolName: 'Write', input: { file_path: '/workspace/episodes/2026-11-26/qa/report.md' } },
              { type: 'text', text: '今天这期已经做完，配音使用 IndexTTS，QA 全部通过。' },
            ],
          },
        },
        { role: 'assistant', content: { role: 'assistant', content: '⚠️ 任务失败：claude 退出码 143' } },
      ],
    });
    assert.match(out, /claude 退出码 143/);
    assert.match(out, /\/workspace\/episodes\/2026-11-26\/final\/video\.mp4/);
    assert.match(out, /\/workspace\/episodes\/2026-11-26\/qa\/report\.md/);
    assert.match(out, /今天这期已经做完/);
    assert.match(out, /先核验这些文件是否齐备/);
    assert.equal(buildDelegationFailureSummary('网络超时', {}), '网络超时');
  });

  it('配置健康巡检工具：跨引擎模型清洗、斜杠技能提取与失效 Bot ID 附注', () => {
    assert.equal(isModelIncompatibleWithEngine('claude-code', 'gpt-6.1-sol'), true);
    assert.equal(isModelIncompatibleWithEngine('claude-code', 'opus'), false);
    assert.equal(isModelIncompatibleWithEngine('codex', 'claude-sonnet-4'), true);
    assert.equal(isModelIncompatibleWithEngine('codex', 'gpt-6.1-sol'), false);
    assert.equal(sanitizeAgentModelForEngine('claude-code', 'gpt-6.1-sol'), undefined);
    assert.equal(sanitizeAgentModelForEngine('claude-code', 'opus'), 'opus');

    assert.deepEqual(
      extractReferencedSkillNames('按科技博主流程与 /科技短视频出片 技能执行，目录在 /workspace/episodes/2026-11-26/final/'),
      ['科技短视频出片'],
    );

    const annotated = annotateStaleBotReferences(
      [
        { id: 'm1', content: '委派给 bot_1nq43ef16o0w37o4 剪辑', kind: 'feedback', updatedAt: new Date() },
        { id: 'm2', content: '委派给 bot_ezdh560sdbfvnf3j 剪辑', kind: 'feedback', updatedAt: new Date() },
      ],
      new Set(['bot_ezdh560sdbfvnf3j']),
    );
    assert.match(annotated[0].content, /已不在当前团队/);
    assert.doesNotMatch(annotated[1].content, /已不在当前团队/);
  });
});

describe('4. 凭据保险箱增强（1Password op:// 引用 + 凭据请求 Schema）', () => {
  it('正确识别合法与非法的 op:// 引用', () => {
    assert.equal(isOpRef('op://Private/GitHub/token'), true);
    assert.equal(isOpRef('op://Work/AWS/section/secret_key'), true);
    assert.equal(isOpRef('op://only-vault/item'), false);
    assert.equal(isOpRef('sk-1234567890'), false);
    assert.equal(isOpRef(null), false);
  });

  it('resolveOpRef 与 testOpRef 通过 op CLI 读取并脱敏', async () => {
    clearOpCache();
    const dir = mkdtempSync(path.join(os.tmpdir(), 'openbot-op-test-'));
    const fakeOp = path.join(dir, 'fake-op');
    writeFileSync(
      fakeOp,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'read' && args[1] === 'op://Private/Stripe/api_key') {
  process.stdout.write('sk_live_secret_9988');
  process.exit(0);
}
process.stderr.write('item not found\\n');
process.exit(1);
`,
    );
    chmodSync(fakeOp, 0o755);

    try {
      const val = await resolveOpRef('op://Private/Stripe/api_key', { command: fakeOp });
      assert.equal(val, 'sk_live_secret_9988');

      const tested = await testOpRef('op://Private/Stripe/api_key', { command: fakeOp });
      assert.equal(tested.ok, true);
      if (tested.ok) {
        assert.equal(tested.masked, 'sk***88');
        assert.ok(!tested.masked.includes('secret'));
      }

      const missing = await testOpRef('op://Private/Missing/field', { command: fakeOp });
      assert.equal(missing.ok, false);
    } finally {
      clearOpCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('secretRequestSchema 校验凭据名称与字段', () => {
    const parsed = secretRequestSchema.parse({
      name: 'stripe_api_key',
      kind: 'token',
      title: '需要 Stripe API Key',
      reason: '用于查询近期账单状态',
    });
    assert.equal(parsed.name, 'STRIPE_API_KEY');
    assert.throws(() =>
      secretRequestSchema.parse({
        name: '123-invalid',
        kind: 'token',
        title: 'x',
        reason: 'y',
      }),
    );
  });

  it('parseCodebuddySessionUsage 汇总 function_call 与 assistant 步骤用量、去重并支持 requestId 回退', () => {
    const jsonl = [
      JSON.stringify({ type: 'message', role: 'user', timestamp: 1000, providerData: { conversationRequestId: 'req_1' } }),
      // Step 1: 两个并行 function_call，最后一条带 usage（无 role 字段）
      JSON.stringify({ type: 'reasoning', timestamp: 1001, providerData: { conversationRequestId: 'req_1', stepSeq: 1, messageId: 'm1' } }),
      JSON.stringify({ type: 'function_call', timestamp: 1002, providerData: { conversationRequestId: 'req_1', stepSeq: 1, messageId: 'm1' } }),
      JSON.stringify({
        type: 'function_call',
        timestamp: 1003,
        providerData: {
          conversationRequestId: 'req_1',
          stepSeq: 1,
          messageId: 'm1',
          usage: { inputTokens: 1000, outputTokens: 200, inputTokensDetails: [{ cached_tokens: 400 }], outputTokensDetails: [{ reasoning_tokens: 80 }] },
          rawUsage: { prompt_tokens: 1000, completion_tokens: 200, prompt_cache_hit_tokens: 400, completion_thinking_tokens: 80 },
        },
        message: { usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 400 } },
      }),
      // 同一步重放不应重复计入
      JSON.stringify({
        type: 'function_call',
        timestamp: 1004,
        providerData: {
          conversationRequestId: 'req_1',
          stepSeq: 1,
          messageId: 'm1',
          usage: { inputTokens: 1000, outputTokens: 200 },
        },
      }),
      // Step 2: 最终文本回复（type: message, role: assistant）
      JSON.stringify({
        type: 'message',
        role: 'assistant',
        timestamp: 1010,
        providerData: {
          conversationRequestId: 'req_1',
          stepSeq: 2,
          messageId: 'm2',
          usage: { inputTokens: 1500, outputTokens: 100 },
          rawUsage: { prompt_tokens: 1500, completion_tokens: 100, prompt_cache_hit_tokens: 1000, completion_thinking_tokens: 20 },
        },
      }),
      // context-usage 不应被计入
      JSON.stringify({ type: 'context-usage', timestamp: 1011, contextTokens: 1500 }),
      // 另一轮的旧记录不应被计入
      JSON.stringify({
        type: 'function_call',
        timestamp: 500,
        providerData: { conversationRequestId: 'req_old', stepSeq: 1, messageId: 'm0', usage: { inputTokens: 9999, outputTokens: 999 } },
      }),
    ].join('\n');

    const byReq = parseCodebuddySessionUsage(jsonl, { requestId: 'req_1', sinceMs: 900 });
    assert.deepEqual(byReq, {
      inputTokens: 2500,
      cachedInputTokens: 1400,
      outputTokens: 300,
      reasoningTokens: 100,
      calls: 2,
    });
    assert.deepEqual(normalizeUsage(byReq), {
      inputTokens: 2500,
      cachedInputTokens: 1400,
      outputTokens: 300,
      costUsd: null,
    });

    // 若 ACP _meta 的 requestId 与 JSONL 不匹配，应回退按 sinceMs 汇总
    const fallback = parseCodebuddySessionUsage(jsonl, { requestId: 'req_mismatch', sinceMs: 900 });
    assert.deepEqual(fallback, byReq);
  });
});
