import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { chat, Client, lastToolOutput, mockBot, newTeam, sleep, waitRun } from './helpers.js';

process.env.SECRET_KEY ??= 'unit-test-key';
const { isAllClear, withinActiveHours, heartbeatPrompt, DEFAULTS } = await import('../src/lib/heartbeat-rules.js');

describe('心跳：规则', () => {
  it('「一切正常」的判断：只认 HEARTBEAT_OK，附带的废话很短才算', () => {
    assert.equal(isAllClear('HEARTBEAT_OK'), true);
    assert.equal(isAllClear('  **HEARTBEAT_OK**  '), true);
    assert.equal(isAllClear('都检查过了，没有异常。HEARTBEAT_OK'), true);
    assert.equal(isAllClear('heartbeat_ok'), true);
    assert.equal(isAllClear('发现 1 个问题：磁盘快满了'), false);
    assert.equal(isAllClear(`HEARTBEAT_OK ${'但是'.repeat(200)}`), false, '后面带了一大段话，说明其实有事');
    assert.equal(isAllClear('不是 HEARTBEAT_OKAY 这种'), false);
  });

  it('活跃时段：普通区间、跨午夜、起止相同表示全天', () => {
    const at = (iso: string) => new Date(iso); // 上海时间 = UTC+8
    const day = { activeStart: '09:00', activeEnd: '22:00', timezone: 'Asia/Shanghai' };
    assert.equal(withinActiveHours(day, at('2026-11-16T02:00:00Z')), true, '10:00');
    assert.equal(withinActiveHours(day, at('2026-11-16T14:00:00Z')), false, '22:00 整点不算');
    assert.equal(withinActiveHours(day, at('2026-11-16T00:30:00Z')), false, '08:30');
    const night = { activeStart: '22:00', activeEnd: '06:00', timezone: 'Asia/Shanghai' };
    assert.equal(withinActiveHours(night, at('2026-11-16T15:00:00Z')), true, '23:00');
    assert.equal(withinActiveHours(night, at('2026-11-16T02:00:00Z')), false, '10:00');
    assert.equal(withinActiveHours({ ...day, activeStart: '00:00', activeEnd: '00:00' }, at('2026-11-16T02:00:00Z')), true);
    assert.equal(withinActiveHours({ ...day, timezone: 'America/New_York' }, at('2026-11-16T14:00:00Z')), true, '同一时刻在纽约是 09:00');
  });

  it('心跳提示词带上清单和「没事就只回 HEARTBEAT_OK」的规则', () => {
    const p = heartbeatPrompt({ ...DEFAULTS, checklist: '检查网站是否能打开' });
    assert.match(p, /^【心跳】/);
    assert.match(p, /检查网站是否能打开/);
    assert.match(p, /HEARTBEAT_OK/);
    assert.match(heartbeatPrompt(DEFAULTS), /长期记忆/, '清单为空用默认的');
  });
});

describe('心跳：接口与运行', () => {
  let c: Client, bot: string;
  const hb = (p = '') => `/api/bots/${bot}/heartbeat${p}`;
  before(async () => {
    ({ c } = await newTeam('心跳测试'));
    bot = (await mockBot(c, { approvalMode: 'auto' })).id;
  });
  /** 等一次心跳跑完：对话里没有进行中的任务，并且状态里多了一条记录 */
  const beat = async (n: number) => {
    for (let i = 0; i < 80; i++) {
      const v = await c.ok('GET', hb());
      if (v.state.history.length >= n) { if (v.state.conversationId) await waitRun(c, v.state.conversationId); return v; }
      await sleep(250);
    }
    throw new Error('心跳没有在时限内结束');
  };

  it('默认关闭；设置校验：间隔不少于 15 分钟、时间格式、时区', async () => {
    const v = await c.ok('GET', hb());
    assert.equal(v.config.enabled, false);
    assert.equal(v.config.everyMinutes, 30);
    assert.equal(v.nextAt, null);
    assert.equal((await c.req('PUT', hb(), { everyMinutes: 5 })).status, 400);
    assert.equal((await c.req('PUT', hb(), { activeStart: '9点' })).status, 400);
    assert.equal((await c.req('PUT', hb(), { timezone: 'Mars/Base' })).status, 400);
  });

  it('开启后保存设置并排上下一次心跳；关闭后移除', async () => {
    const on = await c.ok('PUT', hb(), { enabled: true, everyMinutes: 60, checklist: '看一下磁盘' });
    assert.equal(on.config.enabled, true);
    assert.equal(on.config.everyMinutes, 60);
    assert.equal(on.config.checklist, '看一下磁盘');
    assert.ok(on.nextAt, '已排上下一次');
    const off = await c.ok('PUT', hb(), { enabled: false });
    assert.equal(off.config.everyMinutes, 60, '只改开关，其他设置保留');
    assert.equal(off.nextAt, null);
  });

  it('一切正常：不通知、不留聊天记录，只在历史里记一笔', async () => {
    await c.ok('PUT', hb(), { checklist: '检查一遍，没事就行' });
    const unreadBefore = (await c.ok('GET', '/api/notifications?unread=1')).length;
    await c.ok('POST', hb('/run'));
    const v = await beat(1);
    assert.equal(v.state.lastResult, 'ok');
    assert.equal(v.state.history[0].result, 'ok');
    const conv = await c.ok('GET', `/api/conversations/${v.state.conversationId}`);
    assert.equal(conv.messages.length, 0, '正常的心跳不留消息');
    assert.equal((await c.ok('GET', '/api/notifications?unread=1')).length, unreadBefore, '没有通知');
  });

  it('发现问题：留在「💓 心跳」对话里并通知；下一次继续用同一个对话', async () => {
    await c.ok('PUT', hb(), { checklist: '检查磁盘 MOCK_ALERT' });
    const first = await c.ok('GET', hb());
    await c.ok('POST', hb('/run'));
    const v = await beat(2);
    assert.equal(v.state.lastResult, 'alert');
    assert.equal(v.state.conversationId, first.state.conversationId, '同一个心跳对话');
    const conv = await c.ok('GET', `/api/conversations/${v.state.conversationId}`);
    assert.equal(conv.title, '💓 心跳');
    assert.ok(conv.messages.some((m: any) => JSON.stringify(m.content).includes('磁盘使用率 92%')));
    const notes = await c.ok('GET', '/api/notifications?unread=1');
    assert.ok(notes.some((n: any) => n.conversationId === v.state.conversationId && /心跳/.test(n.title)));
    assert.match(v.state.history[0].note, /磁盘使用率/);
  });

  it('Bot 正在做别的事时，这次心跳不插队', async () => {
    const r = await chat(c, bot, '慢慢做完这件事');
    const res = await c.req('POST', hb('/run'));
    assert.equal(res.status, 409);
    assert.match(res.json.error, /忙/);
    await waitRun(c, r.conversationId);
  });

  it('Bot 可以用工具查看和修改自己的心跳', async () => {
    const r = await chat(c, bot, `调用工具 heartbeat_set ${JSON.stringify({ checklist: '每次看看 GitHub CI', everyMinutes: 45 })}`);
    const out = lastToolOutput(await waitRun(c, r.conversationId));
    assert.equal(out.ok, true);
    assert.equal(out.everyMinutes, 45);
    assert.equal((await c.ok('GET', hb())).config.checklist, '每次看看 GitHub CI');
    const bad = await chat(c, bot, `调用工具 heartbeat_set ${JSON.stringify({ everyMinutes: 3 })}`, r.conversationId);
    await waitRun(c, bad.conversationId);
    assert.equal((await c.ok('GET', hb())).config.everyMinutes, 45, '间隔太短被拒绝，设置不变');
    const got = await chat(c, bot, '调用工具 heartbeat_get {}', r.conversationId);
    assert.equal(lastToolOutput(await waitRun(c, got.conversationId)).everyMinutes, 45);
  });

  it('其他团队看不到、改不了', async () => {
    const { c: other } = await newTeam('心跳隔离');
    assert.equal((await other.get(hb())).status, 404);
    assert.equal((await other.req('PUT', hb(), { enabled: true })).status, 404);
    assert.equal((await other.post(hb('/run'))).status, 404);
  });
});
