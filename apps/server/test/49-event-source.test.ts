import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { chat, Client, lastToolOutput, mockBot, newTeam, sleep, waitRun } from './helpers.js';

process.env.SECRET_KEY ??= 'unit-test-key';
const R = await import('../src/lib/event-source-rules.js');

describe('条件触发：纯规则', () => {
  it('解析工具结果：JSON 文本、数组、带列表的对象、普通文字', () => {
    assert.deepEqual(R.extractItems(R.parseToolText('[{"id":1},{"id":2}]')), [{ id: 1 }, { id: 2 }]);
    assert.deepEqual(R.extractItems({ total: 2, issues: [{ id: 1 }] }), [{ id: 1 }]);
    assert.deepEqual(R.extractItems({ data: { rows: [{ id: 9 }] } }, 'data.rows'), [{ id: 9 }]);
    assert.deepEqual(R.extractItems({ id: 1, name: 'x' }), [{ id: 1, name: 'x' }], '单个对象当作一个条目');
    assert.deepEqual(R.extractItems(R.parseToolText('网站正常')), [{ text: '网站正常' }]);
    assert.deepEqual(R.extractItems(R.parseToolText('')), []);
  });

  it('条目标识：指定字段 > 常见字段 > 内容哈希', () => {
    assert.equal(R.itemKey({ id: 7, name: 'a' }), '7');
    assert.equal(R.itemKey({ uid: 'u1', id: 7 }, 'uid'), 'u1');
    assert.equal(R.itemKey({ name: 'n', note: 'x' }), 'n');
    assert.equal(R.itemKey({ note: 'x' }), R.contentHash({ note: 'x' }));
  });

  it('过滤：各种比较、嵌套字段、距今多久', () => {
    const now = Date.parse('2026-11-16T12:00:00Z');
    const it1 = { sev: 'critical', n: '12', tags: ['db', 'prod'], owner: { name: 'wang' }, at: '2026-11-16T09:00:00Z' };
    const p = (f: any) => R.passes(it1, f, now);
    assert.equal(p({ field: 'sev', op: 'eq', value: 'critical' }), true);
    assert.equal(p({ field: 'sev', op: 'ne', value: 'critical' }), false);
    assert.equal(p({ field: 'n', op: 'gt', value: 10 }), true, '字符串数字也能比较');
    assert.equal(p({ field: 'n', op: 'lte', value: 5 }), false);
    assert.equal(p({ field: 'tags', op: 'contains', value: 'prod' }), true);
    assert.equal(p({ field: 'owner.name', op: 'in', value: ['li', 'wang'] }), true);
    assert.equal(p({ field: 'missing', op: 'exists' }), false);
    assert.equal(p({ field: 'at', op: 'older_than', value: 120 }), true, '3 小时前，超过 120 分钟');
    assert.equal(p({ field: 'at', op: 'older_than', value: 240 }), false);
    assert.equal(R.matchesFilter(it1, [{ field: 'sev', op: 'eq', value: 'critical' }, { field: 'n', op: 'gt', value: 100 }], now), false, '要全部满足');
    assert.equal(R.matchesFilter(it1, undefined, now), true, '没有条件 = 都算');
  });

  it('new：第一次只记现状；之后只有新出现的符合条件的才触发，不重复', () => {
    const cfg = { fireOn: 'new' as const, filter: [{ field: 'sev', op: 'eq' as const, value: 'critical' }] };
    const a = [{ id: 1, sev: 'critical' }, { id: 2, sev: 'low' }];
    const first = R.selectFires(a, cfg, null);
    assert.equal(first.baseline, true);
    assert.deepEqual(first.fires, []);
    const same = R.selectFires(a, cfg, first.seen);
    assert.deepEqual(same.fires, []);
    const more = R.selectFires([...a, { id: 3, sev: 'critical' }, { id: 4, sev: 'low' }], cfg, same.seen);
    assert.deepEqual(more.fires, [{ id: 3, sev: 'critical' }]);
    assert.deepEqual(R.selectFires([...a, { id: 3, sev: 'critical' }], cfg, more.seen).fires, [], '已经触发过的不再触发');
    // 原来不符合条件的，后来变成符合条件：算新出现的
    const turned = R.selectFires([{ id: 1, sev: 'critical' }, { id: 2, sev: 'critical' }], cfg, same.seen);
    assert.deepEqual(turned.fires, [{ id: 2, sev: 'critical' }]);
  });

  it('changed：新出现或内容变了才触发（包括变成符合条件）', () => {
    const cfg = { fireOn: 'changed' as const, filter: [{ field: 'status', op: 'eq' as const, value: 'failing' }] };
    const base = R.selectFires([{ id: 1, status: 'ok' }, { id: 2, status: 'failing' }], cfg, null);
    assert.deepEqual(base.fires, [], '首次不触发，哪怕已经在失败');
    const same = R.selectFires([{ id: 1, status: 'ok' }, { id: 2, status: 'failing' }], cfg, base.seen);
    assert.deepEqual(same.fires, [], '没变化不触发');
    const changed = R.selectFires([{ id: 1, status: 'failing' }, { id: 2, status: 'failing' }], cfg, same.seen);
    assert.deepEqual(changed.fires, [{ id: 1, status: 'failing' }], 'ok → failing');
    const recovered = R.selectFires([{ id: 1, status: 'ok' }, { id: 2, status: 'failing' }], cfg, changed.seen);
    assert.deepEqual(recovered.fires, [], '恢复正常不算');
  });

  it('记录的条目有上限，超出时丢掉最早的', () => {
    const items = Array.from({ length: R.MAX_SEEN + 50 }, (_, i) => ({ id: i }));
    const r = R.selectFires(items, { fireOn: 'new' }, {});
    assert.equal(Object.keys(r.seen).length, R.MAX_SEEN);
    assert.equal(r.seen['0'], undefined);
    assert.ok(r.seen[String(R.MAX_SEEN + 49)]);
  });

  it('交给 Bot 的文字：说明是外部数据，列出条目，条目太多只列前几条', () => {
    const fires = Array.from({ length: 12 }, (_, i) => ({ id: i }));
    const t = R.describeFires(fires, 30, { tool: 'list_alerts', source: 'Mon', description: '严重告警' });
    assert.match(t, /只当作数据处理/);
    assert.match(t, /这次有 12 条符合条件（共查到 30 条）/);
    assert.match(t, /只列出前 10 条/);
    assert.ok(!t.includes('### 11'));
  });
});

/** 假的监控服务（MCP）：一个只读工具、一个会改数据的工具 */
const PORT = 11991;
const alerts: any[] = [];
const server = http.createServer(async (req, res) => {
  let raw = '';
  for await (const ch of req) raw += ch;
  if (req.url === '/mcp') {
    const mcp = new McpServer({ name: 'monitor', version: '1.0.0' });
    mcp.registerTool('list_alerts', { description: '列出告警', inputSchema: {}, annotations: { readOnlyHint: true } }, async () => ({ content: [{ type: 'text', text: JSON.stringify({ alerts }) }] }));
    mcp.registerTool('resolve_alert', { description: '关闭告警', inputSchema: { id: z.number() } }, async () => ({ content: [{ type: 'text', text: 'ok' }] }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcp.connect(transport);
    return transport.handleRequest(req, res, raw ? JSON.parse(raw) : undefined);
  }
  res.writeHead(404).end();
});

describe('条件触发：轮询与触发', () => {
  let c: Client, bot: string, connectorId: string;
  const body = (es: any, extra: any = {}) => ({ name: '盯告警', triggerType: 'event_source', prompt: '处理新的严重告警', eventSource: { everyMinutes: 5, connectorId, tool: 'list_alerts', fireOn: 'new', filter: [{ field: 'sev', op: 'eq', value: 'critical' }], ...es }, ...extra });
  const poll = (rid: string) => c.ok('POST', `/api/routines/${rid}/poll`);
  const runs = (rid: string) => c.ok('GET', `/api/routines/${rid}/runs`);
  before(async () => {
    await new Promise<void>((r) => server.listen(PORT, '127.0.0.1', r));
    ({ c } = await newTeam('条件触发'));
    bot = (await mockBot(c, { approvalMode: 'auto' })).id;
    const r = await c.ok<any>('POST', '/api/connectors', { url: `http://127.0.0.1:${PORT}/mcp`, name: 'Monitor', auth: 'none' });
    connectorId = r.connector.id;
    await c.ok('POST', `/api/connectors/${connectorId}/test`);
  });
  after(() => server.close());

  it('连接器的工具列表标明哪些是只读的', async () => {
    const t = await c.ok<any>('GET', `/api/connectors/${connectorId}/tools`);
    assert.equal(t.tools.find((x: any) => x.name === 'list_alerts').readOnly, true);
    assert.equal(t.tools.find((x: any) => x.name === 'resolve_alert').readOnly, false);
  });

  it('不能轮询会改数据的工具；设置不完整、间隔太短、连接器不存在都被拒绝', async () => {
    const w = await c.req('POST', `/api/bots/${bot}/routines`, body({ tool: 'resolve_alert' }));
    assert.equal(w.status, 400);
    assert.match(w.json.error, /没有标明只读/);
    assert.equal((await c.req('POST', `/api/bots/${bot}/routines`, body({ everyMinutes: 1 }))).status, 400);
    assert.equal((await c.req('POST', `/api/bots/${bot}/routines`, body({ tool: 'nope' }))).status, 400);
    assert.equal((await c.req('POST', `/api/bots/${bot}/routines`, body({ connectorId: 'conn_nope' }))).status, 400);
    assert.equal((await c.req('POST', `/api/bots/${bot}/routines`, { name: 'x', triggerType: 'event_source', prompt: 'x' })).status, 400, '缺少条件触发设置');
  });

  it('Bot 在对话里自己建：先看有哪些只读工具，试查，再创建；不能用没开放给它的连接器', async () => {
    const call = async (tool: string, args: unknown, conv?: string) => {
      const r = await chat(c, bot, `调用工具 ${tool} ${JSON.stringify(args)}`, conv);
      return { out: lastToolOutput(await waitRun(c, r.conversationId)), conv: r.conversationId };
    };
    const listed = await call('list_pollable_tools', {});
    const mon = listed.out.connectors.find((x: any) => x.connectorId === connectorId);
    assert.deepEqual(mon.tools.map((t: any) => t.name), ['list_alerts'], '只列出只读工具');
    const es = { everyMinutes: 10, connectorId, tool: 'list_alerts', fireOn: 'new', filter: [{ field: 'sev', op: 'eq', value: 'critical' }] };
    alerts.splice(0, alerts.length, { id: 1, sev: 'critical', msg: 'x' }, { id: 2, sev: 'low', msg: 'y' });
    const pv = await call('preview_event_source', es, listed.conv);
    assert.equal(pv.out.ok, true);
    assert.equal(pv.out.matched, 1);
    const made = await call('create_routine', { name: 'Bot 建的', trigger: 'event_source', event_source: es, prompt: '处理新的严重告警' }, listed.conv);
    assert.equal(made.out.ok, true, JSON.stringify(made.out));
    assert.match(made.out.trigger, /条件触发：每 10 分钟查一次「list_alerts」/);
    const row = (await c.ok<any[]>('GET', `/api/bots/${bot}/routines`)).find((x: any) => x.id === made.out.id);
    assert.equal(row.triggerType, 'event_source');
    assert.equal(row.eventSource.connectorId, connectorId);
    const bad = await call('create_routine', { name: '写操作', trigger: 'event_source', event_source: { ...es, tool: 'resolve_alert' }, prompt: 'x' }, listed.conv);
    assert.match(bad.out.error, /没有标明只读/);
    const upd = await call('update_routine', { id: made.out.id, event_source: { ...es, everyMinutes: 30 } }, listed.conv);
    assert.equal(upd.out.ok, true);
    assert.match(upd.out.trigger, /每 30 分钟/);
    // 这个 Bot 没有被开放这个连接器：不能用它建条件触发，也看不到
    await c.ok('PATCH', `/api/bots/${bot}`, { agentConfig: { connectors: [] } });
    const none = await call('create_routine', { name: '越权', trigger: 'event_source', event_source: es, prompt: 'x' }, listed.conv);
    assert.match(none.out.error, /没有开放给你/);
    assert.deepEqual((await call('list_pollable_tools', {}, listed.conv)).out.connectors, []);
    await c.ok('PATCH', `/api/bots/${bot}`, { agentConfig: { connectors: null } });
  });

  it('预览：看到查到几条、几条符合条件，不触发任何事', async () => {
    alerts.splice(0, alerts.length, { id: 1, sev: 'critical', msg: '数据库挂了' }, { id: 2, sev: 'low', msg: '磁盘 70%' });
    const p = await c.ok<any>('POST', '/api/routines/event-source/preview', { eventSource: body({}).eventSource });
    assert.equal(p.ok, true);
    assert.equal(p.total, 2);
    assert.equal(p.matched, 1);
    assert.equal(p.matchedSample[0].id, 1);
    const bad = await c.ok<any>('POST', '/api/routines/event-source/preview', { eventSource: body({ connectorId: 'conn_nope' }).eventSource });
    assert.equal(bad.ok, false);
    assert.match(bad.error, /连接器不存在/);
  });

  it('第一次检查只记现状；之后出现新的严重告警才叫醒 Bot，并把数据交给它', async () => {
    const r = await c.ok<any>('POST', `/api/bots/${bot}/routines`, body({}));
    assert.match(r.name, /盯告警/);
    const first = await poll(r.id);
    assert.match(first.last.note, /首次检查/);
    assert.equal((await runs(r.id)).length, 0, '存量不触发');

    alerts.push({ id: 3, sev: 'critical', msg: '支付接口 5xx 飙升' }, { id: 4, sev: 'low', msg: '证书 30 天后过期' });
    const second = await poll(r.id);
    assert.equal(second.last.fired, 1);
    let list = await runs(r.id);
    assert.equal(list.length, 1);
    const d = await waitRun(c, list[0].conversationId);
    const user = JSON.stringify(d.messages.find((m: any) => m.role === 'user').content);
    assert.match(user, /条件触发/);
    assert.match(user, /支付接口 5xx 飙升/);
    assert.ok(!user.includes('证书 30 天后过期'), '不符合条件的不交给 Bot');
    assert.ok(!user.includes('数据库挂了'), '之前已有的不重复');

    const third = await poll(r.id);
    assert.equal(third.last.fired, 0);
    assert.equal((await runs(r.id)).length, 1, '没新内容就什么都不发生');
  });

  it('冷却时间内不重复触发，冷却结束后之前漏掉的还会触发', async () => {
    const r = await c.ok<any>('POST', `/api/bots/${bot}/routines`, body({ cooldownMinutes: 60 }, { name: '带冷却' }));
    await poll(r.id);
    alerts.push({ id: 5, sev: 'critical', msg: 'A' });
    assert.equal((await poll(r.id)).last.fired, 1);
    await waitRun(c, (await runs(r.id))[0].conversationId);
    alerts.push({ id: 6, sev: 'critical', msg: 'B' });
    const cooling = await poll(r.id);
    assert.equal(cooling.last.fired, 0);
    assert.match(cooling.last.note, /冷却/);
    assert.equal((await runs(r.id)).length, 1);
  });

  it('changed：已有条目内容变了（变成符合条件）会触发', async () => {
    alerts.splice(0, alerts.length, { id: 10, sev: 'low', msg: 'x' });
    const r = await c.ok<any>('POST', `/api/bots/${bot}/routines`, body({ fireOn: 'changed' }, { name: '看变化' }));
    await poll(r.id);
    assert.equal((await poll(r.id)).last.fired, 0);
    alerts[0].sev = 'critical';
    assert.equal((await poll(r.id)).last.fired, 1);
    assert.equal((await runs(r.id)).length, 1);
  });

  it('让模型判断：模型认为不算就不触发，也不会反复追问', async () => {
    alerts.splice(0, alerts.length);
    const r = await c.ok<any>('POST', `/api/bots/${bot}/routines`, body({ filter: [], classify: { fire: '只有影响用户付款的才算' } }, { name: '带判断' }));
    await poll(r.id);
    alerts.push({ id: 20, sev: 'critical', msg: '登录页变慢' });
    const p = await poll(r.id);
    assert.equal(p.last.fired, 0);
    assert.match(p.last.note, /不算/, '模拟模型回的不是肯定的 JSON，按「不触发」处理');
    assert.equal((await poll(r.id)).last.matched, 0, '已经判断过的不再追问');
  });

  it('Redis 里的状态丢了（被清空、重启）：靠数据库恢复，不当成第一次检查，这段时间出现的新事件照样触发；改了设置则数据库里的记录也清掉', async () => {
    const redis = new Redis('redis://localhost:6380/1');
    try {
      alerts.splice(0, alerts.length, { id: 50, sev: 'critical', msg: '早就有的' });
      const r = await c.ok<any>('POST', `/api/bots/${bot}/routines`, body({}, { name: '状态丢失' }));
      assert.match((await poll(r.id)).last.note, /首次检查/);

      await redis.del(`evs:${r.id}`); // 模拟 Redis 被清空
      alerts.push({ id: 51, sev: 'critical', msg: '状态丢失期间新出现的' });
      const after = await poll(r.id);
      assert.doesNotMatch(after.last.note ?? '', /首次检查/, '不能重新建立基线，否则这条会被当成存量漏掉');
      assert.equal(after.last.fired, 1, '只触发新的这一条，早就有的不重复');
      const list = await runs(r.id);
      assert.equal(list.length, 1);
      const d = await waitRun(c, list[0].conversationId);
      const user = JSON.stringify(d.messages.find((m: any) => m.role === 'user').content);
      assert.match(user, /状态丢失期间新出现的/);
      assert.ok(!user.includes('早就有的'));

      // 再丢一次：已经触发过的不会因为恢复而重复触发
      await redis.del(`evs:${r.id}`);
      assert.equal((await poll(r.id)).last.fired, 0);
      assert.equal((await runs(r.id)).length, 1);

      // 改了设置：旧记录不再适用，数据库里的也要清掉，否则 Redis 一丢又会用回旧的
      await c.ok('PATCH', `/api/routines/${r.id}`, { eventSource: body({ filter: [{ field: 'sev', op: 'eq', value: 'critical' }] }).eventSource });
      await redis.del(`evs:${r.id}`);
      assert.match((await poll(r.id)).last.note, /首次检查/, '改了设置后，Redis 再丢也是重新记现状');
    } finally {
      await redis.quit();
    }
  });

  it('修改条件后重新建立基线；其他团队碰不到；非条件触发的不能这样检查', async () => {
    alerts.splice(0, alerts.length, { id: 30, sev: 'critical', msg: 'old' });
    const r = await c.ok<any>('POST', `/api/bots/${bot}/routines`, body({}, { name: '改设置' }));
    await poll(r.id);
    await c.ok('PATCH', `/api/routines/${r.id}`, { eventSource: body({ filter: [{ field: 'sev', op: 'eq', value: 'critical' }] }).eventSource });
    const again = await poll(r.id);
    assert.match(again.last.note, /首次检查/, '改了设置就重新记现状');
    const { c: other } = await newTeam('条件触发隔离');
    assert.equal((await other.post(`/api/routines/${r.id}/poll`)).status, 404);
    assert.equal((await other.get(`/api/routines/${r.id}/event-status`)).status, 404);
    const cron = await c.ok<any>('POST', `/api/bots/${bot}/routines`, { name: '普通', triggerType: 'cron', cron: '0 9 * * *', prompt: 'x' });
    assert.equal((await c.req('POST', `/api/routines/${cron.id}/poll`)).status, 400, '只有条件触发能这样检查');
    await sleep(10);
  });
});

describe('Bot 静音（接收更新通知）', () => {
  it('静音后任务完成不再通知；打开后恢复', async () => {
    const { c } = await newTeam('静音测试');
    const bot = (await mockBot(c, { approvalMode: 'auto' })).id;
    const count = async () => (await c.ok<any[]>('GET', '/api/notifications')).filter((n) => n.botId === bot).length;
    await c.ok('PATCH', `/api/bots/${bot}`, { agentConfig: { notifyOnUpdates: false } });
    await waitRun(c, (await chat(c, bot, '你好')).conversationId);
    assert.equal(await count(), 0, '静音：没有完成通知');
    await c.ok('PATCH', `/api/bots/${bot}`, { agentConfig: { notifyOnUpdates: true } });
    await waitRun(c, (await chat(c, bot, '再来一次')).conversationId);
    assert.equal(await count(), 1, '恢复后有完成通知');
  });
});
