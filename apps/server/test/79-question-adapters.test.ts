import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { API } from './env.js';
import { chat, Client, mockBot, newTeam, sleep, waitRun } from './helpers.js';

process.env.SECRET_KEY ??= 'test-secret-key-0123456789abcdef';
process.env.REDIS_URL ??= 'redis://localhost:6380/1';
process.env.DATABASE_URL ??= 'postgres://openbot:openbot@localhost:5433/openbot_test';

const here = path.dirname(fileURLToPath(import.meta.url));
const token = (id: string) => createHmac('sha256', 'test-secret-key-0123456789abcdef').update(`approval:${id}`).digest('hex');

describe('向用户提问：统一的适配器结构', () => {
  it('每个引擎都声明了怎么提问；声明了原生提问工具的都有适配器，有适配器的都被某个引擎声明', async () => {
    const { ALL_ENGINES, getEngineCapabilities } = await import('../src/agent/adapters/types.js');
    const { QUESTION_ADAPTERS, declaredNativeTools } = await import('../src/lib/question-adapters.js');
    for (const e of ALL_ENGINES) assert.ok(getEngineCapabilities(e).question, `${e} 没有声明 question`);
    const declared = declaredNativeTools(ALL_ENGINES);
    assert.deepEqual([...declared].sort(), QUESTION_ADAPTERS.map((a) => a.tool).sort());
    assert.deepEqual(ALL_ENGINES.map((e) => [e, getEngineCapabilities(e).question.via]), [
      ['model', 'builtin'], ['codex', 'bridge'], ['claude-code', 'native'], ['antigravity', 'native'], ['deepseek-harness', 'bridge'], ['minimax-code', 'bridge'], ['codebuddy-code', 'bridge'], ['acp', 'bridge'],
    ]);
  });

  it('Antigravity：用实测到的真实入参（选项是字符串、is_multi_select）能翻成表单', async () => {
    const { formFromQuestions } = await import('../src/lib/question-adapters.js');
    const real = { questions: [{ is_multi_select: false, options: ['红色', '蓝色'], question: '选哪个颜色？' }] };
    const r: any = formFromQuestions('ask_question', real);
    assert.equal(r.error, undefined);
    assert.deepEqual(r.form.fields.map((f: any) => [f.id, f.type, f.label, f.allowOther]), [['q1', 'select', '选哪个颜色？', true]]);
    assert.deepEqual(r.form.fields[0].options.map((o: any) => o.value), ['红色', '蓝色']);
  });

  it('Antigravity：多选、带说明的选项、没有选项（自由回答）、只有一个选项（当作自由回答）、写错的入参', async () => {
    const { formFromQuestions } = await import('../src/lib/question-adapters.js');
    const multi: any = formFromQuestions('ask_question', { questions: [{ question: '做哪些？', header: '范围', is_multi_select: true, options: [{ label: '字幕', description: '底部字幕条' }, '配乐'] }] });
    assert.equal(multi.form.fields[0].type, 'multiselect');
    assert.equal(multi.form.fields[0].options[0].description, '底部字幕条');
    assert.equal(multi.form.fields[0].hint, '范围');
    assert.equal(multi.form.title, '范围', '只有一个问题时标题用 header');
    const free: any = formFromQuestions('ask_question', { questions: [{ question: '想要什么标题？' }] });
    assert.equal(free.form.fields[0].type, 'textarea');
    const one: any = formFromQuestions('ask_question', { questions: [{ question: 'x', options: ['只有一个'] }] });
    assert.equal(one.form.fields[0].type, 'textarea');
    assert.match((formFromQuestions('ask_question', { questions: [] }) as any).error, /参数不对/);
    assert.match((formFromQuestions('ask_question', {}) as any).error, /参数不对/);
    assert.match((formFromQuestions('nope', {}) as any).error, /没有适配/);
  });

  it('答案写成一段话（给只能通过文字拿到结果的引擎）；多选用「, 」连接', async () => {
    const { answersFromValues, describeAnswers, formFromQuestions } = await import('../src/lib/question-adapters.js');
    const r: any = formFromQuestions('ask_question', { questions: [{ question: 'A？', options: ['1', '2'] }, { question: 'B？', is_multi_select: true, options: ['x', 'y'] }] });
    const answers = answersFromValues(r.questions, { q1: '2', q2: ['x', '我自己写的'] });
    assert.deepEqual(answers, { 'A？': '2', 'B？': 'x, 我自己写的' });
    assert.equal(describeAnswers(answers), '用户已经回答了你的提问：「A？」→ 2；「B？」→ x, 我自己写的。');
  });

  it('没有原生提问工具的引擎（Codex、DeepSeek Harness、通用 ACP）：桥里有表单工具，指令里说了什么时候用；原生的引擎（Claude Code、Antigravity）不重复提供', async () => {
    await import('./unit-env.js');
    const { listCloudTools } = await import('../src/agent/cloud-tools.js');
    const { buildContext } = await import('../src/agent/external.js');
    const bot = (engine: string): any => ({ id: 'bot_x', name: '测试', engine, role: '', enabledTools: null, agentConfig: { cloudComputer: false }, teamId: 't', isPrimary: false });
    for (const engine of ['codex', 'deepseek-harness', 'minimax-code', 'codebuddy-code', 'acp']) {
      const tools = (await listCloudTools({ runId: 'r', conversationId: 'c', bot: bot(engine), userId: 't' } as any)).map((t: any) => t.name);
      assert.ok(tools.includes('request_user_form'), `${engine} 的桥里应该有 request_user_form`);
      assert.match(buildContext(bot(engine), '/tmp', [], [], 'off'), /request_user_form/, `${engine} 的指令里应该提到表单`);
    }
    for (const engine of ['claude-code', 'antigravity']) {
      const tools = (await listCloudTools({ runId: 'r', conversationId: 'c', bot: bot(engine), userId: 't' } as any)).map((t: any) => t.name);
      assert.ok(!tools.includes('request_user_form'), `${engine} 有原生提问工具，不重复提供`);
      assert.doesNotMatch(buildContext(bot(engine), '/tmp', [], [], 'off'), /request_user_form/);
    }
  });

  // 上面导入了服务端模块，它们连着 Redis 和数据库；不断开的话测试进程不会退出
  after(async () => {
    (await import('../src/lib/redis.js')).redis.disconnect();
    (await import('../src/queue/index.js')).connection.disconnect();   // BullMQ 的队列在模块加载时就建了自己的 Redis 连接
    await (await import('../src/db/index.js')).pool.end();
  });
});

/** Antigravity 的 PreToolUse 钩子：真的启动钩子进程，从 stdin 喂一个 ask_question 调用，像 agy 那样 */
describe('Antigravity：ask_question 经钩子变成表单，答案写进拒绝理由', () => {
  let c: Client, runId: string, conversationId: string, authFile: string;
  const hook = (toolCall: unknown) => new Promise<{ stdout: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve(here, '../agent-bridge/agy-approval-hook.mjs'), authFile], { stdio: ['pipe', 'pipe', 'inherit'] });
    let stdout = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.on('close', () => resolve({ stdout }));
    child.on('error', reject);
    child.stdin.end(JSON.stringify({ toolCall }));
  });
  async function pendingForm() {
    for (let i = 0; i < 100; i++) {
      const d = await c.ok('GET', `/api/conversations/${conversationId}`);
      const f = (d.userForms ?? []).find((x: any) => x.status === 'pending');
      if (f) return f;
      await sleep(150);
    }
    throw new Error('表单没有出现');
  }

  before(async () => {
    ({ c } = await newTeam('agy 提问'));
    const r = await chat(c, (await mockBot(c)).id, '运行命令');
    await waitRun(c, r.conversationId, 'approval');
    ({ runId, conversationId } = r);
    authFile = path.join(mkdtempSync(path.join(os.tmpdir(), 'ob-agy-')), 'auth.json');
    writeFileSync(authFile, JSON.stringify({ api: API, runId, token: token(runId) }));
  });

  it('钩子收到 ask_question：对话里出现表单，用户提交后，钩子拒绝这次调用，理由里就是用户的答案', async () => {
    const pending = hook({ name: 'ask_question', args: { questions: [{ is_multi_select: false, options: ['红色', '蓝色'], question: '选哪个颜色？' }] } });
    const form = await pendingForm();
    assert.equal(form.fields[0].type, 'select');
    assert.deepEqual(form.fields[0].options.map((o: any) => o.value), ['红色', '蓝色']);
    assert.equal((await c.req('POST', `/api/user-forms/${form.id}/submit`, { values: { q1: '蓝色' } })).status, 200);
    const out = JSON.parse((await pending).stdout);
    assert.equal(out.decision, 'deny');
    assert.match(out.reason, /用户已经回答了你的提问：「选哪个颜色？」→ 蓝色/);
    assert.match(out.reason, /不要再调用 ask_question/);
  });

  it('入参不对：钩子直接拒绝并告诉模型原因，不弹表单', async () => {
    const out = JSON.parse((await hook({ name: 'ask_question', args: {} })).stdout);
    assert.equal(out.decision, 'deny');
    assert.match(out.reason, /参数不对/);
    const d = await c.ok('GET', `/api/conversations/${conversationId}`);
    assert.equal((d.userForms ?? []).filter((f: any) => f.status === 'pending').length, 0);
  });

  it('别的工具不受影响：读文件仍按原来的策略放行', async () => {
    const out = JSON.parse((await hook({ name: 'read_file', args: { Path: '/tmp/x.txt' } })).stdout);
    assert.equal(out.decision, 'auto_approve');
  });
});

/**
 * 真实的 CLI 端到端（会调用真实的模型，所以需要显式开启 OPENBOT_TEST_CLI=1）：
 * 测试服务端的 worker 真的启动 Bot，用 external.ts 里真实的启动参数和钩子 / 桥。
 */
const optIn = process.env.OPENBOT_TEST_CLI === '1' ? false : '设置 OPENBOT_TEST_CLI=1 才会调用真实的 Antigravity / Codex';
describe('真实 CLI：向用户提问', { skip: optIn }, () => {
  let c: Client;
  before(async () => { ({ c } = await newTeam('真实 CLI 提问')); });
  const PROMPT = '这个任务缺少一个信息：你不知道我喜欢什么颜色。你必须先向我提问，让我在 红色、蓝色 里选一个，不要自己猜。拿到我的选择后，只回复一行：答案是「<我的选择原文>」。如果没拿到我的选择，就回复：没有答案。';

  for (const [engine, mode] of [['antigravity', 'smart'], ['codex', 'smart']] as const) {
    it(`${engine}（${mode}）：Bot 提问 → 对话里出现表单 → 选「蓝色」→ 最后的回复里有「蓝色」`, async () => {
      const bot = await c.ok<{ id: string }>('POST', '/api/bots', { name: `提问-${engine}`, engine, approvalMode: mode, agentConfig: { cloudComputer: false } });
      const r = await chat(c, bot.id, PROMPT);
      let formId = '';
      for (let i = 0; i < 300 && !formId; i++) {
        const d = await c.ok('GET', `/api/conversations/${r.conversationId}`);
        formId = (d.userForms ?? []).find((f: any) => f.status === 'pending')?.id ?? '';
        if (!formId) await sleep(500);
      }
      assert.ok(formId, `${engine} 提问后，对话里出现了表单`);
      const form = (await c.ok<any>('GET', `/api/conversations/${r.conversationId}`)).userForms.find((f: any) => f.id === formId);
      const field = form.fields[0];
      const pick = (field.options ?? []).find((o: any) => /蓝/.test(o.value))?.value ?? '蓝色';
      assert.equal((await c.req('POST', `/api/user-forms/${formId}/submit`, { values: { [field.id]: pick } })).status, 200);
      const d = await waitRun(c, r.conversationId, 'idle', 180_000);
      const last = [...d.messages].reverse().find((m: any) => m.role === 'assistant');
      const text = JSON.stringify(last?.content);
      assert.match(text, /蓝/, `${engine} 的最后回复：${text.slice(0, 300)}`);
      assert.doesNotMatch(text, /没有答案/);
    });
  }
});
