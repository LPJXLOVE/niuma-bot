import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { DISPLAY_LIMIT, forDisplay } from '../src/lib/display.js';
import { chat, Client, mockBot, newTeam, waitRun } from './helpers.js';

const shot = 'A'.repeat(200_000);
const toolMsg = {
  role: 'tool',
  content: {
    role: 'tool',
    content: [
      { type: 'tool-result', toolCallId: 'a', toolName: 'browser_snapshot', output: { type: 'content', value: [{ type: 'text', text: '{"title":"x"}' }, { type: 'file', mediaType: 'image/png', data: { type: 'data', data: shot } }] } },
      { type: 'tool-result', toolCallId: 'b', toolName: 'browser_screenshot', output: { type: 'json', value: { path: '/workspace/s.png', base64: shot } } },
      { type: 'tool-result', toolCallId: 'c', toolName: 'bash', output: { type: 'json', value: { stdout: 'x'.repeat(DISPLAY_LIMIT + 500), exitCode: 0 } } },
      { type: 'tool-result', toolCallId: 'd', toolName: 'bash', output: { type: 'json', value: { stdout: 'short', exitCode: 0 } } },
    ],
  },
};

describe('消息给网页显示', () => {
  it('去掉截图 base64，长输出截断并标记；短的不动', () => {
    const d = forDisplay(toolMsg);
    const json = JSON.stringify(d);
    assert.ok(json.length < 20_000, `还有 ${json.length} 字节`);
    assert.ok(!json.includes('AAAAAAAAAA'));
    const [a, b, c, e] = d.content.content;
    assert.deepEqual(a.output.value[1], { type: 'file', mediaType: 'image/png', omitted: true });
    assert.equal(a.truncated, undefined, '只去掉图片不算截断');
    assert.deepEqual(b.output.value, { path: '/workspace/s.png' });
    assert.equal(c.truncated, true);
    assert.match(c.output.value.stdout, /还有 500 字/);
    assert.equal(e.truncated, undefined);
    assert.equal(e.output.value.stdout, 'short');
    // 不改原消息
    assert.equal(toolMsg.content.content[1].output.value.base64, shot);
  });

  it('完整版本：不截断，但仍然不带 base64', () => {
    const d = forDisplay(toolMsg, null);
    assert.equal(d.content.content[2].output.value.stdout.length, DISPLAY_LIMIT + 500);
    assert.ok(!JSON.stringify(d).includes('AAAAAAAAAA'));
  });

  it('工具输入（比如写很长的文件）也截断；用户消息不动', () => {
    const big = 'y'.repeat(DISPLAY_LIMIT * 2);
    const call = forDisplay({ role: 'assistant', content: { role: 'assistant', content: [{ type: 'text', text: big }, { type: 'tool-call', toolCallId: 'w', toolName: 'write_file', input: { path: '/a.md', content: big } }] } });
    assert.equal(call.content.content[0].text.length, big.length, '回复文字不截断');
    assert.equal(call.content.content[1].truncated, true);
    const user = { role: 'user', content: { role: 'user', content: big } };
    assert.equal(forDisplay(user), user);
  });
});

describe('完整内容接口', () => {
  let c: Client, other: Client, conv: string;
  before(async () => {
    ({ c } = await newTeam('显示测试'));
    ({ c: other } = await newTeam('显示测试-别的团队'));
    const bot = (await mockBot(c, { approvalMode: 'auto' })).id;
    const r = await chat(c, bot, '运行命令');
    conv = r.conversationId;
    await waitRun(c, conv);
  });

  it('本团队能取，别的团队取不到', async () => {
    const d = await c.ok<any>('GET', `/api/conversations/${conv}`);
    const toolMsgId = d.messages.find((m: any) => m.role === 'tool').id;
    const full = await c.ok<any>('GET', `/api/messages/${toolMsgId}/full`);
    assert.equal(full.role, 'tool');
    assert.match(JSON.stringify(full.content), /hello from sandbox/);
    assert.equal((await other.req('GET', `/api/messages/${toolMsgId}/full`)).status, 404);
  });
});

describe('重新生成最后一轮回复', () => {
  let c: Client, bot: string;
  before(async () => {
    ({ c } = await newTeam('重新生成'));
    bot = (await mockBot(c, { approvalMode: 'auto' })).id;
  });

  it('删掉旧回复，用同一条消息再跑一次；用户消息不重复', async () => {
    const r = await chat(c, bot, '你好');
    const first = await waitRun(c, r.conversationId);
    const oldReply = first.messages.find((m: any) => m.role === 'assistant').id;
    await c.ok('POST', `/api/messages/${oldReply}/feedback`, { rating: 'down' }).catch(() => {});
    const again = await c.ok<any>('POST', `/api/conversations/${r.conversationId}/regenerate`);
    assert.equal(again.conversationId, r.conversationId);
    const d = await waitRun(c, r.conversationId);
    assert.equal(d.messages.filter((m: any) => m.role === 'user').length, 1);
    const replies = d.messages.filter((m: any) => m.role === 'assistant');
    assert.equal(replies.length, 1);
    assert.notEqual(replies[0].id, oldReply);
    assert.match(JSON.stringify(replies[0].content), /收到：你好/);
    const fb = await c.ok<any[]>('GET', `/api/conversations/${r.conversationId}/feedback`);
    assert.ok(!fb.some((f) => f.messageId === oldReply), '旧回复的反馈一起删掉');
  });

  it('本机 Agent 不支持；还在运行时不行', async () => {
    const other = (await mockBot(c, { approvalMode: 'auto' })).id;
    const r = await chat(c, other, '你好');
    await waitRun(c, r.conversationId);
    // 换成本机 Agent 引擎后：会话在本机，不能删界面上的回复
    await c.ok('PATCH', `/api/bots/${other}`, { engine: 'codex' });
    const res = await c.req('POST', `/api/conversations/${r.conversationId}/regenerate`);
    assert.equal(res.status, 400);
    assert.match(res.json.error, /本机/);
    // 停在审批上的运行：409
    const busy = await chat(c, (await mockBot(c)).id, '运行命令');
    await waitRun(c, busy.conversationId, 'approval');
    assert.equal((await c.req('POST', `/api/conversations/${busy.conversationId}/regenerate`)).status, 409);
  });
});
