import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { after, before, describe, it } from 'node:test';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { API } from './env.js';
import { chat, Client, mockBot, newTeam, sleep, waitRun } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const token = (id: string) => createHmac('sha256', 'test-secret-key-0123456789abcdef').update(`approval:${id}`).digest('hex');

const QUESTIONS = {
  questions: [
    { question: '这期用谁的脸？', header: '用谁的脸', options: [{ label: '我的自拍（推荐）', description: '最真实，需要把照片放进工作目录' }, { label: 'AI 虚拟真人', description: '用 Codex 生成一个不存在的人' }] },
    { question: '要做哪些？', header: '范围', multiSelect: true, options: [{ label: '字幕', description: '' }, { label: '配乐' }, { label: '封面' }] },
  ],
};

/** 本机 Claude Code 向用户提问：权限请求走审批桥（approve），这里用真实的桥进程模拟它 */
describe('Claude Code 的 AskUserQuestion：显示成表单，答案交回给模型', () => {
  let c: Client, runId: string, conversationId: string, mcp: McpClient;
  const decisionOf = (r: any) => JSON.parse(r.content.map((x: any) => x.text).join(''));
  const ask = (input: unknown, id = 'toolu_test') => mcp.callTool({ name: 'approve', arguments: { tool_name: 'AskUserQuestion', input: input as any, tool_use_id: id } }, undefined, { timeout: 60_000 });
  /** 等表单出现在对话里 */
  async function pendingForm() {
    for (let i = 0; i < 100; i++) {
      const d = await c.ok('GET', `/api/conversations/${conversationId}`);
      const f = (d.userForms ?? []).find((x: any) => x.status === 'pending');
      if (f) return { form: f, detail: d };
      await sleep(150);
    }
    throw new Error('表单没有出现');
  }

  before(async () => {
    ({ c } = await newTeam('提问表单'));
    const bot = (await mockBot(c)).id;
    const r = await chat(c, bot, '运行命令');           // 停在审批上的运行 = 一个进行中的运行
    await waitRun(c, r.conversationId, 'approval');
    ({ runId, conversationId } = r);
    mcp = new McpClient({ name: 'test', version: '0' });
    await mcp.connect(new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve(here, '../agent-bridge/approval-mcp.mjs')],
      env: { ...(process.env as Record<string, string>), OPENBOT_API: API, OPENBOT_RUN_ID: runId, OPENBOT_TOKEN: token(runId), OPENBOT_CWD: mkdtempSync(path.join(os.tmpdir(), 'ob-ask-')), OPENBOT_ENGINE: 'claude-code' },
    }));
  });
  after(async () => { await mcp.close().catch(() => {}); });

  it('显示成表单（不是「允许 / 拒绝」卡片），保留选项说明，挂在 AskUserQuestion 的工具调用上；填完后答案放进 updatedInput.answers', async () => {
    const pending = ask(QUESTIONS, 'toolu_abc');
    const { form, detail } = await pendingForm();
    assert.equal(form.toolCallId, 'toolu_abc', '表单挂在这次 AskUserQuestion 调用上');
    assert.equal(form.fields.length, 2);
    assert.deepEqual(form.fields.map((f: any) => [f.id, f.type, f.hint, f.allowOther]), [['q1', 'select', '用谁的脸', true], ['q2', 'multiselect', '范围', true]]);
    assert.equal(form.fields[0].label, '这期用谁的脸？');
    assert.equal(form.fields[0].options[0].description, '最真实，需要把照片放进工作目录', '选项的说明文字没有丢');
    assert.equal(detail.pendingApprovals.some((a: any) => a.toolName === 'AskUserQuestion'), false, '不会再出现一张「允许 / 拒绝」的审批卡片');

    // 必填没填
    const bad = await c.req('POST', `/api/user-forms/${form.id}/submit`, { values: { q1: 'AI 虚拟真人' } });
    assert.equal(bad.status, 422);
    assert.ok(bad.json.fields.q2, '多选没选要提示');

    // 单选选了一项；多选选了两项加一个「其他」
    const ok = await c.req('POST', `/api/user-forms/${form.id}/submit`, { values: { q1: 'AI 虚拟真人', q2: ['字幕', '自己写的想法'] } });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));

    const decision = decisionOf(await pending);
    assert.equal(decision.behavior, 'allow');
    assert.deepEqual(decision.updatedInput.answers, { '这期用谁的脸？': 'AI 虚拟真人', '要做哪些？': '字幕, 自己写的想法' });
    assert.deepEqual(decision.updatedInput.questions, QUESTIONS.questions, '原来的问题原样保留');
  });

  it('单选可以选「其他」：写的文字就是答案', async () => {
    const pending = ask({ questions: [QUESTIONS.questions[0]] }, 'toolu_other');
    const { form } = await pendingForm();
    assert.equal(form.title, '用谁的脸', '只有一个问题时，表单标题用它的 header');
    const ok = await c.req('POST', `/api/user-forms/${form.id}/submit`, { values: { q1: '用我同事的脸' } });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.deepEqual(decisionOf(await pending).updatedInput.answers, { '这期用谁的脸？': '用我同事的脸' });
  });

  it('多选里「其他」只能填一项；不允许「其他」的普通下拉仍然只接受选项', async () => {
    const { validateFormValues } = await import('../src/lib/user-form-fields.js');
    const multi: any = { title: 't', fields: [{ id: 'q1', type: 'multiselect', label: 'x', required: true, allowOther: true, options: [{ value: 'a', label: 'a' }, { value: 'b', label: 'b' }] }] };
    assert.ok(validateFormValues(multi, { q1: ['a', '其他1', '其他2'] }).errors.q1);
    assert.deepEqual({ ...validateFormValues(multi, { q1: ['a', '其他1'] }).values }, { q1: ['a', '其他1'] });
    assert.deepEqual({ ...validateFormValues(multi, { q1: ['a', 'a'] }).values }, { q1: ['a'] }, '重复的选项合并');
    assert.ok(validateFormValues(multi, { q1: [] }).errors.q1);
    assert.ok(validateFormValues(multi, { q1: 'a' } as any).errors.q1, '多选必须是数组');
    const defaultSelect: any = { title: 't', fields: [{ id: 'q1', type: 'select', label: 'x', required: true, options: [{ value: 'a', label: 'a' }, { value: 'b', label: 'b' }] }] };
    assert.deepEqual({ ...validateFormValues(defaultSelect, { q1: '随便写' }).values }, { q1: '随便写' }, '默认下拉允许填「其他」');
    const strict: any = { title: 't', fields: [{ id: 'q1', type: 'select', label: 'x', required: true, allowOther: false, options: [{ value: 'a', label: 'a' }, { value: 'b', label: 'b' }] }] };
    assert.ok(validateFormValues(strict, { q1: '随便写' }).errors.q1, 'allowOther: false 的下拉不接受选项以外的值');
    const noOtherMulti: any = { ...multi, fields: [{ ...multi.fields[0], allowOther: false }] };
    assert.ok(validateFormValues(noOtherMulti, { q1: ['a', '其他1'] }).errors.q1);
  });

  it('入参不对、问题重复、问题里在要凭据：直接告诉模型，不给用户弹表单', async () => {
    const one = decisionOf(await ask({ questions: [{ question: 'x', options: [{ label: 'only' }] }] }));
    assert.equal(one.behavior, 'deny');
    assert.match(one.message, /参数不对/);
    const dup = decisionOf(await ask({ questions: [QUESTIONS.questions[0], QUESTIONS.questions[0]] }));
    assert.equal(dup.behavior, 'deny');
    assert.match(dup.message, /不能完全相同/);
    const cred = decisionOf(await ask({ questions: [{ question: '请输入你的银行卡密码', options: [{ label: '好' }, { label: '不' }] }] }));
    assert.equal(cred.behavior, 'deny');
    assert.match(cred.message, /保险箱/);
    const d = await c.ok('GET', `/api/conversations/${conversationId}`);
    assert.equal((d.userForms ?? []).filter((f: any) => f.status === 'pending').length, 0, '没有留下等待填写的表单');
  });

  it('提问时给用户发通知（人可能不在界面前），告诉他在对话或「待我处理」里填写，不带「允许」按钮', async () => {
    const pending = ask({ questions: [QUESTIONS.questions[0]] }, 'toolu_ntf');
    const { form } = await pendingForm();
    const list = await c.ok<any>('GET', '/api/notifications');
    const items = Array.isArray(list) ? list : list.items ?? list.notifications ?? [];
    const n = items.find((x: any) => /想问你/.test(x.title));
    assert.ok(n, JSON.stringify(items.slice(0, 2)));
    // c82f5a3 起「待我处理」里也能直接填表单，通知文案随之改成两个入口都提到
    assert.match(n.body, /可在对话或「待我处理」里填写/);
    assert.ok(!n.approvalId, '渠道里不会出现「允许 / 拒绝」按钮');
    await c.ok('POST', `/api/user-forms/${form.id}/submit`, { values: { q1: 'AI 虚拟真人' } });
    await pending;
  });

  it('普通工具的审批不受影响：还是原样放行，不带 answers', async () => {
    const r = await mcp.callTool({ name: 'approve', arguments: { tool_name: 'Read', input: { file_path: '/tmp/x' } } });
    const d = decisionOf(r);
    assert.equal(d.behavior, 'allow');
    assert.equal('answers' in d.updatedInput, false);
  });
});

/**
 * 真实的 Claude Code → 真实的审批桥 → 测试服务端：模型真的问了问题，用户在表单里回答，模型真的拿到了答案。
 * 会调用真实的模型（haiku，几分钱），所以需要显式开启：OPENBOT_TEST_CLAUDE=1
 */
describe('AskUserQuestion：真实的 Claude Code 端到端', { skip: process.env.OPENBOT_TEST_CLAUDE !== '1' && '设置 OPENBOT_TEST_CLAUDE=1 才会调用真实的 Claude Code' }, () => {
  let c: Client, runId: string, conversationId: string;
  before(async () => {
    ({ c } = await newTeam('真实 Claude 提问'));
    const r = await chat(c, (await mockBot(c)).id, '运行命令');
    await waitRun(c, r.conversationId, 'approval');
    ({ runId, conversationId } = r);
  });

  for (const mode of ['acceptEdits', 'bypassPermissions'] as const) {
    it(`${mode}：模型问「选哪个颜色？」，用户在表单里选「蓝色」，模型回复拿到了「蓝色」`, async () => {
      const mcpConfig = JSON.stringify({ mcpServers: { openbot: { command: process.execPath, args: [path.resolve(here, '../agent-bridge/approval-mcp.mjs')], env: { OPENBOT_API: API, OPENBOT_RUN_ID: runId, OPENBOT_TOKEN: token(runId), OPENBOT_CWD: os.tmpdir(), OPENBOT_ENGINE: 'claude-code' } } } });
      const prompt = '你必须调用 AskUserQuestion 工具向我提一个单选题：header 写“颜色”，question 写“选哪个颜色？”，options 给 红色 和 蓝色 两项（各带一句 description）。拿到答案后，只回复一行：答案是「<你拿到的答案原文>」。如果没有拿到答案，就回复：没有答案。';
      const child = spawn('claude', ['-p', prompt, '--model', 'haiku', '--output-format', 'json', '--max-turns', '6', '--mcp-config', mcpConfig, '--strict-mcp-config',
        '--permission-mode', mode, '--permission-prompt-tool', 'mcp__openbot__approve', '--allowedTools', 'mcp__openbot'], { stdio: ['ignore', 'pipe', 'pipe'], cwd: os.tmpdir() });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      const exited = new Promise<void>((resolve) => child.on('close', () => resolve()));

      // 表单出现 → 选「蓝色」提交
      let formId = '';
      for (let i = 0; i < 400 && !formId; i++) {
        const d = await c.ok('GET', `/api/conversations/${conversationId}`);
        formId = (d.userForms ?? []).find((f: any) => f.status === 'pending')?.id ?? '';
        if (!formId) await sleep(300);
      }
      assert.ok(formId, '真实的 Claude Code 提问后，对话里出现了表单');
      assert.equal((await c.req('POST', `/api/user-forms/${formId}/submit`, { values: { q1: '蓝色' } })).status, 200);
      await exited;
      const result = JSON.parse(out).result as string;
      assert.match(result, /蓝色/, `模型的回复：${result}`);
      assert.doesNotMatch(result, /没有答案/);
    });
  }
});

/**
 * 最完整的一条：测试服务端的 worker 真的启动一个 claude-code 引擎的 Bot，用 external.ts 里真实的启动参数
 * （「智能」走 acceptEdits + 审批桥，「全自动」走 bypassPermissions + 审批桥）。覆盖到上面那些测试绕过了的 external.ts。
 */
describe('AskUserQuestion：claude-code 引擎的 Bot（真实启动参数）', { skip: process.env.OPENBOT_TEST_CLAUDE !== '1' && '设置 OPENBOT_TEST_CLAUDE=1 才会调用真实的 Claude Code' }, () => {
  let c: Client;
  before(async () => { ({ c } = await newTeam('claude-code 提问')); });
  for (const approvalMode of ['smart', 'auto'] as const) {
    it(`审批模式 ${approvalMode}：Bot 提问 → 对话里出现表单 → 选「蓝色」→ Bot 的回复里有「蓝色」，运行正常结束`, async () => {
      const bot = await c.ok<{ id: string }>('POST', '/api/bots', { name: `提问-${approvalMode}`, engine: 'claude-code', approvalMode, agentConfig: { model: 'haiku', cloudComputer: false } });
      const r = await chat(c, bot.id, '你必须调用 AskUserQuestion 工具向我提一个单选题：header 写“颜色”，question 写“选哪个颜色？”，options 给 红色 和 蓝色 两项（各带一句 description）。拿到答案后，只回复一行：答案是「<你拿到的答案原文>」。如果没有拿到答案，就回复：没有答案。');
      let formId = '';
      for (let i = 0; i < 300 && !formId; i++) {
        const d = await c.ok('GET', `/api/conversations/${r.conversationId}`);
        formId = (d.userForms ?? []).find((f: any) => f.status === 'pending')?.id ?? '';
        if (!formId) await sleep(400);
      }
      assert.ok(formId, 'Bot 提问后，对话里出现了表单');
      assert.equal((await c.req('POST', `/api/user-forms/${formId}/submit`, { values: { q1: '蓝色' } })).status, 200);
      const d = await waitRun(c, r.conversationId, 'idle', 120_000);
      const last = [...d.messages].reverse().find((m: any) => m.role === 'assistant');
      const text = JSON.stringify(last?.content);
      assert.match(text, /蓝色/, `Bot 的最后回复：${text.slice(0, 300)}`);
      assert.doesNotMatch(text, /没有答案/);
    });
  }
});
