import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { chat, Client, mockBot, newTeam, sleep, waitRun } from './helpers.js';

const text = (m: any) => {
  const c = m.content.content;
  if (typeof c === 'string') return c;
  return c.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('') || JSON.stringify(c);
};
const users = (d: any) => d.messages.filter((m: any) => m.role === 'user').map(text);
async function until(c: Client, id: string, ok: (d: any) => boolean, ms = 30_000) {
  const end = Date.now() + ms;
  let d: any;
  while (Date.now() < end) {
    d = await c.ok<any>('GET', `/api/conversations/${id}`);
    if (ok(d)) return d;
    await sleep(300);
  }
  return d;
}
const toolOut = (d: any, name: string) => {
  for (const m of d.messages) if (m.role === 'tool') for (const p of m.content.content) if (p.toolName === name) return p.output.value;
  return null;
};

describe('Bot 之间问答（ask_bot）', () => {
  it('子任务做到一半问上游：上游带着原对话背景回答，子任务接着做；问答单独记录', async () => {
    const { c } = await newTeam('问上游');
    const boss = (await mockBot(c, { approvalMode: 'auto', name: '主管' })).id;
    const worker = (await mockBot(c, { approvalMode: 'auto', name: '写手' })).id;
    const r = await chat(c, boss, `委派给 ${worker}：问 ${boss}：要几个标题？`);
    // 等写手的结果送回主管
    const d = await until(c, r.conversationId, (x) => users(x).some((t: string) => /委派结果/.test(t)) && !x.activeRun);
    const child = toolOut(d, 'delegate_task');
    const cd = await waitRun(c, child.conversationId);
    const ans = toolOut(cd, 'ask_bot');
    assert.ok(ans?.answer, JSON.stringify(cd.messages.map((m: any) => [m.role, text(m).slice(0, 120)])));
    assert.equal(ans.from, '主管');
    assert.match(ans.answer, /回答：要几个标题？/);
    assert.match(ans.answer, /看过原对话/, '问上游时带上了原对话的背景');
    // 问答单独记录：kind=exchange，能找到提问方的对话
    const ex = await c.ok<any>('GET', `/api/conversations/${ans.exchangeConversationId}`);
    assert.equal(ex.kind, 'exchange');
    assert.equal(ex.askedFrom.conversationId, child.conversationId);
    assert.match(text(ex.messages[0]), /^【来自 写手 的问题】/);
    // 主管自己的对话里不会多出问答的内容（只有原话和委派结果）
    assert.deepEqual(users(d).map((t: string) => t.slice(0, 6)), [`委派给 ${boss}`.slice(0, 6), '【委派结果：'.slice(0, 6)]);
    // 主管的对话列表里能看到这段问答
    const list = await c.ok<any[]>('GET', `/api/conversations?botId=${boss}`);
    assert.ok(list.some((x) => x.id === ans.exchangeConversationId && x.kind === 'exchange'));
    // 回答问题的那一轮不发「完成」通知
    const notes = await c.ok<any[]>('GET', '/api/notifications');
    assert.ok(!notes.some((n) => n.conversationId === ans.exchangeConversationId));
  });

  it('同一个对话里再问同一个 Bot：接着用原来的问答对话', async () => {
    const { c } = await newTeam('接着问');
    const a = (await mockBot(c, { approvalMode: 'auto' })).id;
    const b = (await mockBot(c, { approvalMode: 'auto', name: '顾问' })).id;
    const r1 = await chat(c, a, `问 ${b}：第一个问题`);
    const d1 = await waitRun(c, r1.conversationId);
    const r2 = await chat(c, a, `问 ${b}：第二个问题`, r1.conversationId);
    const d2 = await waitRun(c, r2.conversationId);
    const outs = d2.messages.filter((m: any) => m.role === 'tool').flatMap((m: any) => m.content.content).filter((p: any) => p.toolName === 'ask_bot').map((p: any) => p.output.value);
    assert.equal(outs.length, 2);
    assert.equal(outs[0].exchangeConversationId, outs[1].exchangeConversationId);
    assert.match(outs[1].answer, /第二个问题/);
    assert.ok(toolOut(d1, 'ask_bot'));
    const ex = await c.ok<any>('GET', `/api/conversations/${outs[0].exchangeConversationId}`);
    assert.equal(users(ex).length, 2);
  });

  it('对方太久没回答：不再等，返回原因；回答的那一轮被停掉', async () => {
    const { c } = await newTeam('问答超时');
    const a = (await mockBot(c, { approvalMode: 'auto' })).id;
    const b = (await mockBot(c, { approvalMode: 'auto' })).id;
    // 等 1「分钟」= 400ms；对方要 3 秒
    const r = await chat(c, a, `问 ${b}：慢慢想一下`);
    const d = await waitRun(c, r.conversationId);
    const out = toolOut(d, 'ask_bot');
    assert.match(out.error, /没有回答/);
    const ex = await until(c, out.exchangeConversationId, (x) => !x.activeRun);
    assert.ok(!ex.activeRun);
  });

  it('不能问自己；回答问题的那一轮拿不到 ask_bot / delegate_task', async () => {
    const { c } = await newTeam('问答限制');
    const a = (await mockBot(c, { approvalMode: 'auto' })).id;
    const r = await chat(c, a, `调用工具 ask_bot {"botId":"${a}","question":"x"}`);
    const d = await waitRun(c, r.conversationId);
    assert.match(JSON.stringify(toolOut(d, 'ask_bot')), /不能问自己/);
    // 回答问题时手上没有派活、再问别人的工具（就算加载团队工具组也没有）
    const b = (await mockBot(c, { approvalMode: 'auto' })).id;
    const r2 = await chat(c, a, `问 ${b}：你有哪些工具`, r.conversationId);
    const d2 = await waitRun(c, r2.conversationId);
    const outs = d2.messages.filter((m: any) => m.role === 'tool').flatMap((m: any) => m.content.content).filter((p: any) => p.toolName === 'ask_bot').map((p: any) => p.output.value);
    assert.match(outs.at(-1).answer, /委派=false，问答=false/);
  });
});
