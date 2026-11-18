/**
 * 多 Bot 协作（端到端）：
 *  - 按资源串行：声明了同一资源的委派任务排队，不声明的并行
 *  - 转交：对方做完的结果直接作为回复放进原对话，不再唤醒原来的 Bot
 */
import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { chat, Client, lastToolOutput, mockBot, newTeam, sleep, waitRun } from './helpers.js';

describe('按资源串行', () => {
  let c: Client, p: string, w1: string, w2: string, w3: string;
  const delegate = async (to: string, task: string, resources?: string[]) => {
    const r = await chat(c, p, `调用工具 delegate_task ${JSON.stringify({ botId: to, task, ...(resources ? { resources } : {}) })}`);
    const d = await waitRun(c, r.conversationId);
    return lastToolOutput(d);
  };
  const active = async (conversationId: string) => (await c.ok<any>('GET', `/api/conversations/${conversationId}`)).activeRun as { status: string; reason?: string } | null;

  before(async () => {
    ({ c } = await newTeam('资源串行'));
    p = (await mockBot(c, { name: '主管', approvalMode: 'auto' })).id;
    w1 = (await mockBot(c, { name: '乙一', approvalMode: 'auto' })).id;
    w2 = (await mockBot(c, { name: '乙二', approvalMode: 'auto' })).id;
    w3 = (await mockBot(c, { name: '乙三', approvalMode: 'auto' })).id;
  });

  it('声明了同一个资源的任务排队，没声明的并行；排队的会说明在等什么，轮到后做完', async () => {
    const a = await delegate(w1, '耗时任务-A', ['browser']);
    const b = await delegate(w2, '耗时任务-B', ['browser']);
    const free = await delegate(w3, '耗时任务-C');
    assert.deepEqual(a.resources, ['browser']);
    assert.deepEqual(free.resources, []);

    // 一边做、一边排队、没声明的也在做
    let seen = { aRunning: false, bQueued: false, cRunning: false, reason: '' };
    for (const end = Date.now() + 20_000; Date.now() < end && !(seen.aRunning && seen.bQueued && seen.cRunning); ) {
      const [sa, sb, sc] = await Promise.all([active(a.conversationId), active(b.conversationId), active(free.conversationId)]);
      if (sa?.status === 'running' && sb?.status === 'queued') { seen.aRunning = true; seen.bQueued = true; seen.reason = sb.reason ?? ''; if (sc?.status === 'running') seen.cRunning = true; }
      await sleep(150);
    }
    assert.ok(seen.aRunning && seen.bQueued, '甲在做的时候，同资源的乙在排队');
    assert.ok(seen.cRunning, '没声明资源的任务不受影响，同时在做');
    assert.match(seen.reason, /乙一.*正在用浏览器/, `排队原因：${seen.reason}`);

    // 都做完：排队的在前一个做完之后才开始
    const [da, db, dc] = await Promise.all([waitRun(c, a.conversationId, 'idle', 60_000), waitRun(c, b.conversationId, 'idle', 60_000), waitRun(c, free.conversationId, 'idle', 60_000)]);
    for (const d of [da, db, dc]) assert.match(JSON.stringify(d.messages), /耗时任务完成/);
    const finishedAt = (d: any) => Math.max(...d.messages.filter((m: any) => m.role === 'assistant').map((m: any) => +new Date(m.createdAt)));
    assert.ok(finishedAt(db) - finishedAt(da) >= 3000, `乙在甲做完之后才做完（相差 ${finishedAt(db) - finishedAt(da)}ms）`);
    assert.ok(Math.abs(finishedAt(dc) - finishedAt(da)) < 3000, '没声明资源的和甲基本同时做完');
  });

  it('排队时可以停止；不冲突的目录并行', async () => {
    const a = await delegate(w1, '耗时任务-D', ['workspace:/workspace/proj']);
    const queued = await delegate(w2, '耗时任务-E', ['workspace:/workspace/proj/sub']);
    const sibling = await delegate(w3, '耗时任务-F', ['workspace:/workspace/other']);
    let state: any = null;
    for (const end = Date.now() + 15_000; Date.now() < end; ) {
      const [sa, sq, ss] = await Promise.all([active(a.conversationId), active(queued.conversationId), active(sibling.conversationId)]);
      if (sa?.status === 'running' && sq?.status === 'queued') { state = { sibling: ss?.status, reason: sq.reason }; break; }
      await sleep(150);
    }
    assert.ok(state, '子目录和上级目录冲突，排队');
    assert.equal(state.sibling, 'running', '兄弟目录不冲突，同时在做');
    assert.match(state.reason, /目录 \/workspace\/proj/);
    // 停掉排队的
    await c.ok('POST', `/api/runs/${queued.runId}/cancel`);
    const q = await waitRun(c, queued.conversationId, 'idle', 30_000);
    assert.ok(!JSON.stringify(q.messages).includes('耗时任务完成'), '排队时被停止，从没开始做');
    await waitRun(c, a.conversationId, 'idle', 60_000);
  });

  it('资源写法不对：工具直接报错，不会派出去', async () => {
    const out = await delegate(w1, '耗时任务-X', ['printer']);
    assert.match(out.error, /写法不对/);
    const out2 = await delegate(w1, '耗时任务-X', ['workspace:/etc']);
    assert.match(out2.error, /必须在 \/workspace 里/);
  });
});

describe('转交（transfer_task）', () => {
  let c: Client, p: string, w: string;
  const messagesOf = async (conversationId: string) => (await c.ok<any>('GET', `/api/conversations/${conversationId}`)).messages as any[];
  const textOf = (m: any) => (typeof m.content.content === 'string' ? m.content.content : (m.content.content ?? []).map((x: any) => x.text ?? '').join(''));

  before(async () => {
    ({ c } = await newTeam('转交'));
    p = (await mockBot(c, { name: '前台', approvalMode: 'auto' })).id;
    w = (await mockBot(c, { name: '专家', approvalMode: 'auto' })).id;
  });

  it('转交后对方的结果直接放进原对话，原来的 Bot 不再被唤醒', async () => {
    const r = await chat(c, p, `调用工具 transfer_task ${JSON.stringify({ botId: w, task: '耗时任务-T 用户问的是专业问题，请直接回答' })}`);
    const d = await waitRun(c, r.conversationId);
    const out = lastToolOutput(d);
    assert.equal(out.transferredTo, '专家');
    assert.match(out.note, /结果会直接显示给用户/);

    // 等对方做完，结果出现在原对话里（署名是接手的 Bot）
    let msgs: any[] = [];
    for (const end = Date.now() + 40_000; Date.now() < end; ) {
      msgs = await messagesOf(r.conversationId);
      if (msgs.some((m) => m.role === 'assistant' && /这件事已转交给「专家」/.test(textOf(m)))) break;
      await sleep(400);
    }
    const posted = msgs.find((m) => m.role === 'assistant' && /这件事已转交给「专家」/.test(textOf(m)));
    assert.ok(posted, JSON.stringify(msgs.map((m) => [m.role, textOf(m).slice(0, 60)])));
    assert.match(textOf(posted), /耗时任务完成/);
    assert.equal(posted.authorBotId, w);
    // 没有唤醒原来的 Bot：对话里没有「委派结果」的回流消息，也没有第二次运行
    await sleep(1500);
    const after = await messagesOf(r.conversationId);
    assert.ok(!after.some((m) => m.role === 'user' && /委派结果/.test(textOf(m))), '没有回流给前台');
    assert.equal(after.filter((m) => m.role === 'assistant' && /这件事已转交给/.test(textOf(m))).length, 1, '只放了一次');
    assert.equal((await c.ok<any>('GET', `/api/conversations/${r.conversationId}`)).activeRun, null);
  });

  it('不能转交给自己；资源写法也会检查', async () => {
    const self = lastToolOutput(await waitRun(c, (await chat(c, p, `调用工具 transfer_task ${JSON.stringify({ botId: p, task: 'x' })}`)).conversationId));
    assert.match(self.error, /不能委派给自己/);
    const bad = lastToolOutput(await waitRun(c, (await chat(c, p, `调用工具 transfer_task ${JSON.stringify({ botId: w, task: 'x', resources: ['nope'] })}`)).conversationId));
    assert.match(bad.error, /写法不对/);
  });

  it('分派（delegate_task）不受影响：结果照旧回到原来的 Bot 手里整合', async () => {
    const r = await chat(c, p, `调用工具 delegate_task ${JSON.stringify({ botId: w, task: '耗时任务-S 请做' })}`);
    await waitRun(c, r.conversationId);
    let msgs: any[] = [];
    for (const end = Date.now() + 40_000; Date.now() < end; ) {
      msgs = await messagesOf(r.conversationId);
      if (msgs.some((m) => m.role === 'user' && /委派结果/.test(textOf(m)))) break;
      await sleep(400);
    }
    assert.ok(msgs.some((m) => m.role === 'user' && /委派结果：专家/.test(textOf(m))), '结果以委派结果的形式送回，由前台整合');
    assert.ok(!msgs.some((m) => /这件事已转交给/.test(textOf(m))));
  });
});


describe('群聊并行分派（ask_members）也按资源串行', () => {
  let c: Client, boss: string, y: string, z: string, group: string;
  const active = async (conversationId: string) => (await c.ok<any>('GET', `/api/conversations/${conversationId}`)).activeRun as { status: string; reason?: string } | null;
  // 子任务全做完后组长会被唤醒汇总：等群聊连续几次都没有进行中的任务，再发下一条
  const settle = async () => {
    let quiet = 0;
    for (const end = Date.now() + 90_000; Date.now() < end && quiet < 6; ) {
      quiet = (await active(group)) ? 0 : quiet + 1;
      await sleep(500);
    }
    assert.ok(quiet >= 6, '群聊没有安静下来');
  };
  const askMembers = async (tasks: unknown[]) => {
    await settle();
    const r = await c.ok<any>('POST', '/api/chat', { conversationId: group, text: `调用工具 ask_members ${JSON.stringify({ tasks })}` });
    return lastToolOutput(await waitRun(c, r.conversationId ?? group));
  };

  before(async () => {
    ({ c } = await newTeam('群聊资源串行'));
    boss = (await mockBot(c, { name: '组长', approvalMode: 'auto' })).id;
    y = (await mockBot(c, { name: '成员甲', approvalMode: 'auto' })).id;
    z = (await mockBot(c, { name: '成员乙', approvalMode: 'auto' })).id;
    group = (await c.ok<any>('POST', '/api/groups', { title: '资源测试', botIds: [boss, y, z] })).id;
  });

  it('同一批里声明了同一个资源的子任务排队，说明在等什么，轮到后都能做完', async () => {
    const out = await askMembers([
      { member: '成员甲', task: '耗时任务-G1', resources: ['browser'] },
      { member: '成员乙', task: '耗时任务-G2', resources: ['browser'] },
    ]);
    assert.ok(out.dispatched?.length === 2, JSON.stringify(out));
    const [t1, t2] = out.dispatched.map((d: any) => d.threadId);
    let seen: { reason?: string } | null = null;
    for (const end = Date.now() + 15_000; Date.now() < end; ) {
      const [s1, s2] = await Promise.all([active(t1), active(t2)]);
      if (s1?.status === 'running' && s2?.status === 'queued') { seen = { reason: s2.reason }; break; }
      await sleep(150);
    }
    assert.ok(seen, '一个在做，另一个在排队');
    assert.match(seen!.reason ?? '', /成员甲.*正在用浏览器/);
    // 都会做完（排队的轮到之后做）
    for (const t of [t1, t2]) assert.match(JSON.stringify(await waitRun(c, t, 'idle', 60_000)), /耗时任务完成/);
  });

  it('有一个子任务的资源写法不对：整批都不派', async () => {
    const out = await askMembers([
      { member: '成员甲', task: '耗时任务-H1', resources: ['browser'] },
      { member: '成员乙', task: '耗时任务-H2', resources: ['printer'] },
    ]);
    assert.match(out.error, /成员乙.*写法不对/);
    assert.equal(out.dispatched, undefined);
  });
});
