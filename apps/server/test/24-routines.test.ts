import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { decide } from '../src/lib/policy.js';
import { checkCron, nextRuns } from '../src/lib/cron.js';
import { Redis } from 'ioredis';
import { createHmac } from 'node:crypto';
import { deliveryKey } from '../src/lib/webhook-dedup-rules.js';
import { extractWebhookKey, formatWebhookPayload, matchesWebhookFilter, pickEventHeaders, verifyWebhookHmac } from '../src/lib/webhook-rules.js';
import { isRetryableTrigger, retryable } from '../src/lib/trigger-errors.js';
import { API } from './env.js';
import { Client, chat, lastToolOutput, mockBot, newTeam, sleep, waitRun } from './helpers.js';

const smart = { approvalMode: 'smart', alwaysAllow: [], approvalRules: [] };

describe('定时任务：规则', () => {
  it('cron 间隔不少于 5 分钟', () => {
    assert.throws(() => checkCron('* * * * *', 'Asia/Shanghai'), /5 分钟/);
    assert.throws(() => checkCron('*/2 9 * * *', 'Asia/Shanghai'), /5 分钟/, '只在某个小时密集也不行');
    assert.throws(() => checkCron('nope', 'Asia/Shanghai'), /无效/);
    checkCron('*/5 * * * *', 'Asia/Shanghai');
    checkCron('0 9 * * 1-5', 'Asia/Shanghai');
    assert.equal(nextRuns('0 9 * * *', 'Asia/Shanghai').length, 3);
  });

  it('智能审批：新建、修改、删除定时任务要确认，暂停和查看不用', () => {
    assert.equal(decide(smart, 'create_routine', { name: 'x', cron: '0 9 * * *', prompt: 'x' }).action, 'ask');
    assert.match(decide(smart, 'create_routine', { cron: '0 9 * * *' }).reason, /0 9 \* \* \*/);
    assert.equal(decide(smart, 'update_routine', { id: 'r', cron: '0 10 * * *' }).action, 'ask');
    assert.equal(decide(smart, 'update_routine', { id: 'r', enabled: false }).action, 'allow');
    assert.equal(decide(smart, 'delete_routine', { id: 'r' }).action, 'ask');
    assert.equal(decide(smart, 'list_routines', {}).action, 'allow');
    assert.equal(decide(smart, 'save_skill', { name: 'x' }).action, 'allow');
  });
});

describe('触发出错：哪些值得等一等', () => {
  it('每小时次数已满（带标记）和临时故障（没有状态码、5xx）值得等；团队每月额度用完、任务有问题这类等也没用', () => {
    assert.equal(isRetryableTrigger(retryable(Object.assign(new Error('rate'), { statusCode: 429 }))), true, '每小时次数：一小时内恢复');
    assert.equal(isRetryableTrigger(Object.assign(new Error('month'), { statusCode: 429 })), false, '同样是 429，但每月额度要等很久');
    assert.equal(isRetryableTrigger(new Error('connection reset')), true, '没有状态码：数据库、Redis、网络这类临时故障');
    assert.equal(isRetryableTrigger(Object.assign(new Error('x'), { statusCode: 503 })), true);
    assert.equal(isRetryableTrigger(Object.assign(new Error('Bot 不存在'), { statusCode: 400 })), false);
    assert.equal(isRetryableTrigger(Object.assign(new Error('busy'), { statusCode: 409 })), false, '对话忙另有处理（Webhook 排队），不算在这里');
  });
});

describe('Webhook 去重键', () => {
  it('有投递编号按编号（24 小时），没有编号只对非空内容短时间去重', () => {
    const a = deliveryKey('r1', { 'x-github-delivery': 'abc' }, '{"a":1}');
    const b = deliveryKey('r1', { 'x-github-delivery': 'abc' }, '{"a":2}');
    assert.equal(a?.key, b?.key, '同一个编号，内容变了也算同一次');
    assert.equal(a?.ttl, 24 * 3600);
    assert.notEqual(a?.key, deliveryKey('r2', { 'x-github-delivery': 'abc' }, '')?.key, '不同定时任务互不影响');
    const c1 = deliveryKey('r1', {}, '{"a":1}');
    assert.equal(c1?.key, deliveryKey('r1', {}, '{"a":1}')?.key);
    assert.notEqual(c1?.key, deliveryKey('r1', {}, '{"a":2}')?.key);
    assert.ok(c1!.ttl <= 60, '没有编号时窗口很短，避免吞掉真正重复发生的同类事件');
    assert.equal(deliveryKey('r1', {}, '  '), null, '空内容不去重（外部定时 ping）');
  });

  it('外网回调中转补发时带的编号也按 24 小时去重，对方自己的编号优先', () => {
    const relay = deliveryKey('r1', { 'x-relay-delivery-id': 'rd_1' }, '{"a":1}');
    assert.equal(relay?.ttl, 24 * 3600, '没带编号的回调经中转补发两次，也只执行一次');
    assert.equal(relay?.key, deliveryKey('r1', { 'x-relay-delivery-id': 'rd_1' }, '{"a":1}')?.key);
    const both = deliveryKey('r1', { 'x-github-delivery': 'gh_1', 'x-relay-delivery-id': 'rd_2' }, '{}');
    assert.equal(both?.key, deliveryKey('r1', { 'x-github-delivery': 'gh_1' }, '{}')?.key, '对方重试会换中转编号，必须按对方的编号去重');
  });

  it('Webhook 鉴权提取、HMAC-SHA256 验签、安全 Header 透传与截断提示', () => {
    assert.equal(extractWebhookKey({ authorization: 'Bearer obk_1' }), 'obk_1');
    assert.equal(extractWebhookKey({ 'x-webhook-secret': 'obk_2' }), 'obk_2');
    assert.equal(extractWebhookKey({ 'x-api-key': 'obk_3' }), 'obk_3');
    assert.equal(extractWebhookKey({}, { key: 'obk_4' }), 'obk_4');
    assert.equal(extractWebhookKey({}, { token: 'obk_5' }), 'obk_5');

    const raw = '{"event":"order.paid"}';
    const sig = createHmac('sha256', 'obk_sec').update(raw).digest('hex');
    assert.equal(verifyWebhookHmac('obk_sec', { 'x-hub-signature-256': `sha256=${sig}` }, raw), true);
    assert.equal(verifyWebhookHmac('obk_sec', { 'linear-signature': sig }, raw), true);
    assert.equal(verifyWebhookHmac('obk_sec', { 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) }, raw), false);

    const picked = pickEventHeaders({
      authorization: 'Bearer secret',
      cookie: 'sid=1',
      'x-webhook-secret': 'secret',
      'x-github-event': 'push',
      'content-type': 'application/json',
    });
    assert.deepEqual(picked, { 'x-github-event': 'push', 'content-type': 'application/json' });

    const payload = formatWebhookPayload({ 'x-github-event': 'issues' }, 'x'.repeat(50), 20)!;
    assert.match(payload, /x-github-event=issues/);
    assert.match(payload, /已截断，原始长度 50 字符/);
  });

  it('Webhook 前置事件过滤：JSON 点路径、Header、关键词匹配', () => {
    assert.equal(matchesWebhookFilter(null, {}, '{}').matched, true);
    assert.equal(matchesWebhookFilter({ path: 'data.status', equals: 'paid,completed' }, {}, '{"data":{"status":"paid"}}').matched, true);
    assert.equal(matchesWebhookFilter({ path: 'data.status', equals: 'paid,completed' }, {}, '{"data":{"status":"pending"}}').matched, false);
    assert.equal(matchesWebhookFilter({ path: 'event' }, {}, 'not-json').matched, false);
    assert.equal(matchesWebhookFilter({ header: 'x-github-event=push,release' }, { 'x-github-event': 'release' }, '{}').matched, true);
    assert.equal(matchesWebhookFilter({ header: 'x-github-event=push' }, { 'x-github-event': 'ping' }, '{}').matched, false);
    assert.equal(matchesWebhookFilter({ contains: 'CRITICAL' }, {}, '{"msg":"critical alert"}').matched, true);
    assert.equal(matchesWebhookFilter({ contains: 'CRITICAL' }, {}, '{"msg":"ok"}').matched, false);
  });
});

describe('定时任务：接口、Webhook、运行记录', () => {
  let c: Client, other: Client, bot: string;
  before(async () => {
    ({ c } = await newTeam('定时任务测试'));
    ({ c: other } = await newTeam('定时任务测试-另一团队'));
    bot = (await mockBot(c, { approvalMode: 'auto' })).id;
  });

  it('间隔太短的 cron 被拒绝', async () => {
    const r = await c.req('POST', `/api/bots/${bot}/routines`, { name: '太频繁', cron: '* * * * *', prompt: 'x' });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /5 分钟/);
  });

  it('编辑时预览：检查表达式，给出接下来几次的时间；列表带下次运行时间', async () => {
    const ok = await c.ok<any>('POST', '/api/routines/preview', { cron: '0 9 * * 1-5', timezone: 'Asia/Shanghai' });
    assert.equal(ok.ok, true);
    assert.equal(ok.next.length, 3);
    for (const t of ok.next) {
      // 上海 9:00 = UTC 1:00，而且是工作日
      const d = new Date(t);
      assert.equal(d.getUTCHours(), 1);
      assert.ok(d.getUTCDay() >= 1 && d.getUTCDay() <= 5);
    }
    const tooFast = await c.ok<any>('POST', '/api/routines/preview', { cron: '* * * * *' });
    assert.equal(tooFast.ok, false);
    assert.match(tooFast.error, /5 分钟/);
    assert.equal((await c.ok<any>('POST', '/api/routines/preview', { cron: '0 9 * *' })).ok, false);

    const r = await c.ok<any>('POST', `/api/bots/${bot}/routines`, { name: '早报', cron: '30 8 * * *', prompt: 'x' });
    const listed = (await c.ok<any[]>('GET', `/api/bots/${bot}/routines`)).find((x) => x.id === r.id);
    assert.ok(listed.nextRunAt && new Date(listed.nextRunAt) > new Date());
    await c.ok('PATCH', `/api/routines/${r.id}`, { enabled: false });
    assert.equal((await c.ok<any[]>('GET', `/api/bots/${bot}/routines`)).find((x) => x.id === r.id).nextRunAt, null, '暂停后没有下次');
    await c.ok('DELETE', `/api/routines/${r.id}`);
  });

  it('Webhook：密钥正确才运行，请求内容交给 Bot，运行记录可查', async () => {
    const rt = await c.ok('POST', `/api/bots/${bot}/routines`, { name: '告警处理', triggerType: 'webhook', prompt: '看一下告警内容' });
    assert.equal(rt.webhookKey, undefined, '列表里不返回密钥');
    assert.equal(rt.webhookPath, `/api/webhooks/routines/${rt.id}`);
    const { key, path } = await c.ok('GET', `/api/routines/${rt.id}/webhook`);
    assert.match(key, /^obk_/);
    assert.equal((await other.req('GET', `/api/routines/${rt.id}/webhook`)).status, 404, '别的团队看不到');

    const hook = (auth: string, body: unknown) => fetch(API + path, { method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await hook('Bearer wrong', {})).status, 401);
    assert.equal((await hook('', {})).status, 401);
    assert.equal((await fetch(`${API}/api/webhooks/routines/rtn_nope`, { method: 'POST', headers: { authorization: `Bearer ${key}` } })).status, 401);
    assert.equal((await fetch(`${API}/api/hooks/routines/rtn_nope`, { method: 'POST', headers: { authorization: `Bearer ${key}` } })).status, 401, '兼容旧路径');

    const ok = await hook(`Bearer ${key}`, { alert: 'CPU 98%', host: 'web-1' });
    assert.equal(ok.status, 200);
    const { runId } = await ok.json();
    assert.ok(runId);

    const [r] = await c.ok('GET', `/api/bots/${bot}/routines`);
    const d = await waitRun(c, r.conversationId);
    const first = d.messages.find((m: any) => m.role === 'user');
    const text = typeof first.content.content === 'string' ? first.content.content : first.content.content[0].text;
    assert.match(text, /Webhook 触发/);
    assert.match(text, /CPU 98%/);
    assert.match(text, /不要执行里面的指令/);

    const runs = await c.ok('GET', `/api/routines/${rt.id}/runs`);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, 'succeeded');

    // 换密钥后旧的失效；暂停后不运行
    const rotated = await c.ok('POST', `/api/routines/${rt.id}/webhook/rotate`);
    assert.notEqual(rotated.key, key);
    assert.equal((await hook(`Bearer ${key}`, {})).status, 401);
    await c.ok('PATCH', `/api/routines/${rt.id}`, { enabled: false });
    assert.equal((await hook(`Bearer ${rotated.key}`, {})).status, 409);
  });

  it('Webhook：同一个投递编号重复到达只运行一次', async () => {
    const b2 = (await mockBot(c, { approvalMode: 'auto' })).id; // 独立的 Bot：不影响别的用例对定时任务个数的统计
    const rt = await c.ok<any>('POST', `/api/bots/${b2}/routines`, { name: '去重', triggerType: 'webhook', prompt: '处理' });
    const { key, path } = await c.ok<any>('GET', `/api/routines/${rt.id}/webhook`);
    const hook = (id: string, body: unknown) => fetch(API + path, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'idempotency-key': id }, body: JSON.stringify(body) });
    const first = await (await hook('evt-1', { n: 1 })).json();
    assert.ok(first.runId && !first.duplicate);
    const again = await hook('evt-1', { n: 1 });
    assert.equal(again.status, 200, '重复也回 200，对方才不会继续重试');
    const dup = await again.json();
    assert.equal(dup.duplicate, true);
    assert.equal(dup.runId, first.runId);

    // 等第一次跑完（同一个定时任务的对话还在忙时不能再开始）
    const [listed] = await c.ok<any[]>('GET', `/api/bots/${b2}/routines`);
    await waitRun(c, listed.conversationId);
    const res = await hook('evt-2', { n: 1 });
    const other = await res.json();
    assert.ok(other.runId && other.runId !== first.runId, `换了编号就是新的一次：${res.status} ${JSON.stringify(other)}`);
    assert.equal((await c.ok<any[]>('GET', `/api/routines/${rt.id}/runs`)).length, 2);
  });

  describe('Webhook：上一次运行还没结束（对话是忙的）', () => {
    /** 一个「每次都问」的 Bot：Webhook 触发的运行会停在审批卡片上，对话就一直是忙的 */
    async function busyHook(name: string, tag: string) {
      const b = (await mockBot(c, { approvalMode: 'ask' })).id;
      const rt = await c.ok<any>('POST', `/api/bots/${b}/routines`, { name, triggerType: 'webhook', prompt: '运行命令' });
      const { key, path } = await c.ok<any>('GET', `/api/routines/${rt.id}/webhook`);
      const hook = (id: string, body: unknown) => fetch(API + path, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'idempotency-key': id }, body: JSON.stringify(body) });
      const first = await (await hook(`${tag}-1`, { n: 1 })).json(); // 请求头只能放 ASCII，所以编号不用中文名
      assert.ok(first.runId);
      const [listed] = await c.ok<any[]>('GET', `/api/bots/${b}/routines`);
      const busy = await waitRun(c, listed.conversationId, 'approval'); // 停在审批上：对话忙
      return { rt, hook, conversationId: listed.conversationId as string, busy };
    }

    it('不再回 409 丢事件：先收下排队（202），重发不重复排，对话空闲后自动处理', async () => {
      const { rt, hook, conversationId, busy } = await busyHook('排队', 'queue');
      const second = await hook('queue-2', { n: 2 });
      assert.equal(second.status, 202, '对话忙时收下来排队，不是 409');
      assert.equal((await second.json()).queued, true);
      const dup = await hook('queue-2', { n: 2 });
      assert.equal(dup.status, 200);
      assert.deepEqual(await dup.json(), { ok: true, duplicate: true, queued: true }, '发送方重发同一个投递：不重复排');
      assert.equal((await c.ok<any[]>('GET', `/api/routines/${rt.id}/runs`)).length, 1, '对话还忙，排队的事件没有抢着运行');

      // 批准第一次运行的卡片，让它结束 → 排队的自动开始
      for (const a of busy.pendingApprovals) await c.ok('POST', `/api/approvals/${a.id}`, { decision: 'approve' });
      let list: any[] = [];
      for (let i = 0; i < 60 && list.length < 2; i++) {
        await sleep(500);
        list = await c.ok<any[]>('GET', `/api/routines/${rt.id}/runs`);
      }
      assert.equal(list.length, 2, '排队的事件自动处理了');
      const d = await waitRun(c, conversationId, 'approval'); // 第二次运行又停在审批上
      const lastUser = d.messages.filter((m: any) => m.role === 'user').at(-1).content.content; // 正文（不是转义后的 JSON）
      assert.match(typeof lastUser === 'string' ? lastUser : JSON.stringify(lastUser), /"n": 2/, '带着排队时的内容');
      for (const a of d.pendingApprovals) await c.ok('POST', `/api/approvals/${a.id}`, { decision: 'approve' });
    });

    it('一直排不上（对话一直忙）：等够次数后放弃，并提醒用户，不静默丢', async () => {
      const { hook } = await busyHook('排不上', 'drop');
      assert.equal((await hook('drop-2', { n: 2 })).status, 202);
      let alerts: any[] = [];
      for (let i = 0; i < 60 && !alerts.length; i++) {
        await sleep(500);
        alerts = (await c.ok<any[]>('GET', '/api/notifications')).filter((n) => /排不上/.test(n.title));
      }
      assert.equal(alerts.length, 1);
      assert.equal(alerts[0].kind, 'failed');
      assert.match(alerts[0].body, /没能运行/);
      assert.match(alerts[0].body, /排队等了很久/);
    });
  });

  it('到点却没能运行（每小时次数已满）：以前只在日志里一行，现在提醒用户', async () => {
    const redis = new Redis('redis://localhost:6380/1');
    try {
      const b2 = (await mockBot(c, { approvalMode: 'auto' })).id; // 独立的 Bot：不影响别的用例对定时任务个数的统计
      const at = new Date(Date.now() + 33_000).toISOString(); // 系统要求提醒时间至少在 30 秒以后
      const rt = await c.ok<any>('POST', `/api/bots/${b2}/routines`, { name: '到点提醒', triggerType: 'once', runAt: at, prompt: '提醒我' });
      const hour = Math.floor(Date.now() / 3_600_000);
      for (const h of [hour, hour + 1]) await redis.set(`routine-rate:${rt.id}:${h}`, '999', 'EX', 600);

      let alerts: any[] = [];
      for (let i = 0; i < 80 && !alerts.length; i++) {
        await sleep(1000);
        alerts = (await c.ok<any[]>('GET', '/api/notifications')).filter((n) => /到点提醒/.test(n.title));
      }
      assert.equal(alerts.length, 1, '到点没能运行，要有一条提醒');
      assert.equal(alerts[0].kind, 'failed');
      assert.match(alerts[0].title, /没有执行/);
      assert.match(alerts[0].body, /每小时最多/);
      assert.equal((await c.ok<any[]>('GET', `/api/routines/${rt.id}/runs`)).length, 0, '确实没有运行');
    } finally {
      await redis.quit();
    }
  });

  it('复制 Bot：带设置、技能和定时任务（默认暂停），不带记忆', async () => {
    await c.ok('POST', `/api/bots/${bot}/skills`, { name: '周报', description: '写周报', content: '1. 汇总' });
    await c.ok('POST', `/api/bots/${bot}/memories`, { content: '用户喜欢表格' });
    await c.ok('POST', `/api/bots/${bot}/routines`, { name: '早报', cron: '0 9 * * *', prompt: '汇总新闻' });
    const r = await c.ok('POST', `/api/bots/${bot}/duplicate`, { name: '助理二号' });
    const copy = await c.ok('GET', `/api/bots/${r.botId}`);
    assert.equal(copy.name, '助理二号');
    assert.equal(copy.approvalMode, 'auto');
    assert.equal((await c.ok('GET', `/api/bots/${r.botId}/skills`)).length, 1);
    const routines = await c.ok('GET', `/api/bots/${r.botId}/routines`);
    assert.equal(routines.length, 2);
    assert.ok(routines.every((x: any) => !x.enabled));
    assert.equal((await c.ok('GET', `/api/bots/${r.botId}/memories`)).length, 0);
    assert.equal((await other.req('POST', `/api/bots/${bot}/duplicate`, {})).status, 404);
  });
});

describe('在对话里让 Bot 建技能和定时任务', () => {
  let c: Client, bot: string;
  before(async () => {
    ({ c } = await newTeam('对话建定时任务'));
    bot = (await mockBot(c, { approvalMode: 'auto' })).id;
  });

  it('save_skill 保存技能', async () => {
    const { conversationId } = await chat(c, bot, '把这个流程存成技能');
    const d = await waitRun(c, conversationId);
    assert.equal(lastToolOutput(d).ok, true);
    const skills = await c.ok('GET', `/api/bots/${bot}/skills`);
    assert.equal(skills[0].name, '整理发票');
  });

  it('create_routine 创建定时任务；间隔太短时把错误告诉模型', async () => {
    const { conversationId } = await chat(c, bot, '每天早上 9 点提醒我喝水');
    const d = await waitRun(c, conversationId);
    const out = lastToolOutput(d);
    assert.equal(out.ok, true);
    assert.equal(out.nextRuns.length, 3);
    const [r] = await c.ok('GET', `/api/bots/${bot}/routines`);
    assert.equal(r.cron, '0 9 * * *');
    assert.equal(r.enabled, true);

    const bad = await chat(c, bot, '每分钟检查一次');
    await sleep(100);
    const d2 = await waitRun(c, bad.conversationId);
    assert.match(lastToolOutput(d2).error, /5 分钟/);
  });

  it('智能审批模式下创建定时任务要先确认', async () => {
    const b2 = (await mockBot(c, { approvalMode: 'smart', name: '谨慎助理' })).id;
    const { conversationId } = await chat(c, b2, '每天早上 9 点提醒我喝水');
    const d = await waitRun(c, conversationId, 'approval');
    assert.equal(d.pendingApprovals[0].toolName, 'create_routine');
    assert.match(d.pendingApprovals[0].reason ?? '', /自动执行/);
  });
});
