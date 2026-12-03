import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { encryptEvent, messageText, signature, splitMarkdown } from '../src/lib/feishu/api.js';
import { API, T } from './env.js';
import { addMember, chat, Client, mockBot, newTeam, sleep, waitRun } from './helpers.js';

const FS = `http://127.0.0.1:${T.feishuPort}`;
const VT = 'verify-token-123';
const ALICE = 'ou_alice';
const P2P = 'oc_p2p_alice';
const GROUP = 'oc_group_1';
let nextMsg = 1;

const sent = async () => (await (await fetch(`${FS}/_test/sent`)).json()) as any[];
/** 卡片或文字消息里的内容 */
const textOf = (m: any) =>
  m.msgType === 'interactive' || m.kind === 'update'
    ? [m.content?.header?.title?.content ?? '', ...(m.content?.elements ?? []).map((e: any) => e.content ?? e.elements?.map((x: any) => x.content).join('') ?? '')].join('\n')
    : JSON.stringify(m.content);
const buttons = (m: any) => (m.content?.elements ?? []).filter((e: any) => e.tag === 'action').flatMap((e: any) => e.actions);

async function waitSent(pred: (m: any) => boolean, ms = 60_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const m = (await sent()).find(pred);
    if (m) return m;
    await sleep(300);
  }
  throw new Error(`等待飞书消息超时；已发送：${JSON.stringify((await sent()).map((x) => `${x.kind} ${textOf(x).slice(0, 60)}`))}`);
}

describe('飞书接入：工具函数', () => {
  it('取消息文字：去掉 @机器人，保留 @其他人；富文本拼接', () => {
    assert.equal(messageText('text', JSON.stringify({ text: '@_user_1 帮我查一下 @_user_2' }), [{ key: '@_user_1', name: 'Niuma Bot' }, { key: '@_user_2', name: '张三' }], ['@_user_1']), '帮我查一下 @张三');
    const post = { zh_cn: { title: '周报', content: [[{ tag: 'text', text: '本周' }, { tag: 'a', text: '链接', href: 'https://x.com' }], [{ tag: 'text', text: '第二行' }]] } };
    assert.equal(messageText('post', JSON.stringify(post)), '周报\n本周链接(https://x.com)\n第二行');
  });
  it('长文切成多张卡片', () => {
    const parts = splitMarkdown(Array.from({ length: 100 }, (_, i) => `第 ${i} 段 ${'字'.repeat(80)}`).join('\n\n'), 2000);
    assert.ok(parts.length > 1 && parts.every((p) => p.length <= 2000));
  });
});

describe('飞书双向对话（事件回调方式）', () => {
  let c: Client, teamId: string, bot: string, bot2: string;
  const event = async (type: string, ev: any, opts: { token?: string; encryptKey?: string } = {}) => {
    const payload = { schema: '2.0', header: { event_id: `ev${nextMsg++}`, event_type: type, token: opts.token ?? VT, app_id: 'cli_test' }, event: ev };
    let body = JSON.stringify(payload);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (opts.encryptKey) {
      body = JSON.stringify({ encrypt: encryptEvent(opts.encryptKey, payload) });
      const ts = String(Math.floor(Date.now() / 1000));
      Object.assign(headers, { 'x-lark-request-timestamp': ts, 'x-lark-request-nonce': 'n1', 'x-lark-signature': signature(ts, 'n1', opts.encryptKey, body) });
    }
    return fetch(`${API}/api/webhooks/feishu/${teamId}`, { method: 'POST', headers, body });
  };
  const say = (text: string, o: { chat?: string; openId?: string; group?: boolean; mention?: boolean; type?: string; content?: any } = {}) => {
    const mentions = o.mention ? [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Niuma Bot 测试' }] : [];
    return event('im.message.receive_v1', {
      sender: { sender_id: { open_id: o.openId ?? ALICE }, sender_type: 'user' },
      message: {
        message_id: `om_in_${nextMsg++}`,
        chat_id: o.chat ?? (o.group ? GROUP : P2P),
        chat_type: o.group ? 'group' : 'p2p',
        message_type: o.type ?? 'text',
        content: JSON.stringify(o.content ?? { text: o.mention ? `@_user_1 ${text}` : text }),
        mentions,
      },
    });
  };
  const click = async (value: any, chatId = P2P, openId = ALICE) => {
    const r = await event('card.action.trigger', { operator: { open_id: openId }, action: { value }, context: { open_chat_id: chatId, open_message_id: 'om_card' } });
    return r.json();
  };

  before(async () => {
    await fetch(`${FS}/_test/reset`, { method: 'POST' });
    ({ c, teamId } = await newTeam('飞书测试'));
    bot = (await mockBot(c, { name: '小助理', isPrimary: true })).id;
    bot2 = (await mockBot(c, { name: '研究员', approvalMode: 'auto' })).id;
  });

  it('凭证不对时拒绝保存；事件回调方式必须填 Verification Token', async () => {
    const bad = await c.req('PUT', '/api/feishu', { appId: 'cli_test', appSecret: 'wrong', mode: 'webhook', verificationToken: VT });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /App ID 或 App Secret 不对/);
    const noToken = await c.req('PUT', '/api/feishu', { appId: 'cli_test', appSecret: 'secret-ok', mode: 'webhook' });
    assert.match(noToken.json.error, /Verification Token/);
    const ok = await c.ok('PUT', '/api/feishu', { appId: 'cli_test', appSecret: 'secret-ok', mode: 'webhook', verificationToken: VT, defaultBotId: bot });
    assert.equal(ok.botName, 'Niuma Bot 测试');
    const st = await c.ok('GET', '/api/feishu');
    assert.equal(st.configured, true);
    assert.equal(st.eventPath, `/api/webhooks/feishu/${teamId}`);
    assert.match(st.chatLink, /applink\.feishu\.cn\/client\/bot\/open\?appId=cli_test/);
    assert.doesNotMatch(JSON.stringify(st), /secret-ok|verify-token/);
  });

  it('回调地址校验：token 对才返回 challenge；加密事件校验签名后解密', async () => {
    const verify = (token: string) => fetch(`${API}/api/webhooks/feishu/${teamId}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'url_verification', challenge: 'abc', token }) });
    assert.deepEqual(await (await verify(VT)).json(), { challenge: 'abc' });
    // 兼容旧路径 /api/feishu/events/:teamId
    assert.deepEqual(await (await fetch(`${API}/api/feishu/events/${teamId}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'url_verification', challenge: 'legacy', token: VT }) })).json(), { challenge: 'legacy' });
    assert.equal((await verify('wrong')).status, 401);
    assert.equal((await event('im.message.receive_v1', {}, { token: 'wrong' })).status, 401);
    assert.equal((await fetch(`${API}/api/webhooks/feishu/team_nope`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 404);

    await c.ok('PUT', '/api/feishu', { encryptKey: 'enc-key-1' });
    assert.equal((await event('im.message.receive_v1', { sender: {}, message: {} }, { encryptKey: 'enc-key-1' })).status, 200);
    // 签名对不上
    const payload = JSON.stringify({ encrypt: encryptEvent('enc-key-1', { schema: '2.0', header: { token: VT, event_type: 'x' } }) });
    const forged = await fetch(`${API}/api/webhooks/feishu/${teamId}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-lark-request-timestamp': '1', 'x-lark-request-nonce': 'n', 'x-lark-signature': 'f'.repeat(64) }, body: payload });
    assert.equal(forged.status, 401);
    await c.ok('PUT', '/api/feishu', { encryptKey: '' });
  });

  it('没绑定时收到指引；用绑定码绑定；同一个码不能再用', async () => {
    await say('你好', { openId: 'ou_stranger', chat: 'oc_stranger' });
    await waitSent((m) => m.to === 'oc_stranger' && /还没有绑定 Niuma Bot 账号/.test(textOf(m)));
    const link = await c.ok('POST', '/api/feishu/link-code');
    assert.match(link.message, /^绑定 [0-9A-F]{8}$/);
    await say(link.message);
    await waitSent((m) => m.to === P2P && /已绑定 Niuma Bot 团队「飞书测试」/.test(textOf(m)) && /小助理/.test(textOf(m)));
    await say(link.message, { openId: 'ou_bob', chat: 'oc_bob' });
    await waitSent((m) => m.to === 'oc_bob' && /绑定码无效/.test(textOf(m)));
    assert.equal((await c.ok('GET', '/api/feishu')).links.length, 1);
  });

  it('单聊发文字：交给 Bot，表情回应“在处理”，结果以卡片发回', async () => {
    await say('今天有什么安排');
    await waitSent((m) => m.kind === 'react' && m.emoji === 'OnIt');
    const r = await waitSent((m) => m.to === P2P && m.msgType === 'interactive' && /收到：今天有什么安排/.test(textOf(m)));
    assert.match(textOf(r), /小助理/, '卡片底部写明是哪个 Bot');
    const convs = await c.ok('GET', `/api/conversations?botId=${bot}`);
    assert.ok(convs.some((x: any) => x.title === '🪶 今天有什么安排'));
  });

  it('飞书重复推送同一条消息时只处理一次', async () => {
    const ev = { sender: { sender_id: { open_id: ALICE }, sender_type: 'user' }, message: { message_id: 'om_dup', chat_id: P2P, chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '/help' }) } };
    const before = (await sent()).length;
    await event('im.message.receive_v1', ev);
    await event('im.message.receive_v1', ev);
    await sleep(800);
    assert.equal((await sent()).slice(before).filter((m) => /切换 Bot/.test(textOf(m)) && m.to === P2P).length, 1);
  });

  it('需要审批时发来带按钮的卡片，在飞书里点允许后继续，卡片变成结果', async () => {
    await say('运行命令');
    const ap = await waitSent((m) => m.to === P2P && buttons(m).some((b: any) => b.value?.k === 'ap'));
    assert.match(textOf(ap), /等待你批准：执行命令/);
    const allow = buttons(ap).find((b: any) => b.value.d === 'approve');
    const resp = await click(allow.value);
    assert.equal(resp.toast.content, '已允许');
    await waitSent((m) => m.kind === 'update' && m.messageId === ap.id && /✅ 已允许/.test(textOf(m)) && !buttons(m).length);
    await waitSent((m) => m.to === P2P && /工具执行完毕/.test(textOf(m)) && /hello from sandbox/.test(textOf(m)));
    // 再点一次
    assert.match((await click(allow.value)).toast.content, /已经处理过/);
    // 没绑定的人点不了
    assert.match((await click(allow.value, P2P, 'ou_stranger')).toast.content, /请先绑定/);
  });

  it('/bots 切换 Bot：点按钮后卡片更新，之后的消息发给新的 Bot', async () => {
    await say('/bots');
    const menu = await waitSent((m) => m.to === P2P && /选择要对话的 Bot/.test(textOf(m)));
    const target = buttons(menu).find((b: any) => b.value.id === bot2);
    const resp = await click(target.value);
    assert.match(resp.toast.content, /已切换到 研究员/);
    assert.match(JSON.stringify(resp.card.data), /✅ \*\*研究员\*\*/);
    await say('写文件');
    await waitSent((m) => m.to === P2P && /工具执行完毕/.test(textOf(m)) && /hello\.md/.test(textOf(m)));
    assert.ok((await c.ok('GET', `/api/conversations?botId=${bot2}`)).some((x: any) => x.title === '🪶 写文件'));
  });

  it('群聊：只处理 @机器人 的消息，回复那条消息，能分清是谁说的', async () => {
    const before = (await sent()).length;
    await say('大家好', { group: true });
    await sleep(800);
    assert.equal((await sent()).length, before, '没 @ 机器人的群消息不处理');
    await say('我是谁', { group: true, mention: true });
    const r = await waitSent((m) => m.kind === 'reply' && /你是 /.test(textOf(m)));
    assert.match(r.replyTo, /^om_in_/);
    // 没绑定的人在群里 @ 机器人
    await say('帮我做事', { group: true, mention: true, openId: 'ou_stranger' });
    await waitSent((m) => m.kind === 'reply' && /请先在和我的单聊里完成绑定/.test(textOf(m)));
  });

  it('发文件：下载后作为附件交给 Bot', async () => {
    await say('/new');
    await waitSent((m) => m.to === P2P && /已开始新对话/.test(textOf(m)));
    await say('', { type: 'file', content: { file_key: 'file_v2_abc', file_name: '报价单.txt' } });
    const convs = await c.ok('GET', `/api/conversations?botId=${bot2}`);
    await sleep(300);
    const conv = (await c.ok('GET', `/api/conversations?botId=${bot2}`)).find((x: any) => x.title === '🪶 飞书附件') ?? convs[0];
    const d = await waitRun(c, conv.id);
    const user = d.messages.find((m: any) => m.role === 'user');
    assert.ok(JSON.stringify(user.content).includes('报价单.txt'));
  });

  it('网页上发起的任务完成后，通知推送到飞书', async () => {
    const r = await chat(c, bot, '网页上发的任务');
    await waitRun(c, r.conversationId);
    await waitSent((m) => m.to === ALICE && m.idType === 'open_id' && /✅ 小助理：任务完成/.test(textOf(m)));
  });

  it('普通成员不能修改配置，但可以绑定自己的飞书；解除绑定后不能再派活', async () => {
    const m = await addMember(c, teamId, 'fs-member@test.local');
    assert.equal((await m.req('PUT', '/api/feishu', { appId: 'x', appSecret: 'y' })).status, 403);
    assert.equal((await m.post('/api/feishu/link-code')).status, 200);
    const st = await c.ok('GET', '/api/feishu');
    await c.ok('DELETE', `/api/feishu/links/${st.links[0].id}`);
    await say('还在吗');
    await waitSent((m) => m.to === P2P && /还没有绑定 Niuma Bot 账号/.test(textOf(m)));
  });
});
