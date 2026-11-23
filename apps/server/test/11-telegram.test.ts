import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { T } from './env.js';
import { chat, Client, mockBot, newTeam, sleep, waitRun } from './helpers.js';

const TG = `http://127.0.0.1:${T.telegramPort}`;
const TOKEN = '123456:test-token';
const CHAT = 4242;
let nextMsg = 1;

const push = (update: any) => fetch(`${TG}/_test/updates`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: TOKEN, update }) });
const say = (text: string, chat = CHAT, extra: any = {}) => push({ message: { message_id: nextMsg++, chat: { id: chat, type: 'private' }, from: { id: chat, username: 'alice' }, text, ...extra } });
const click = (data: string, chat = CHAT) => push({ callback_query: { id: `cb${nextMsg++}`, from: { id: chat }, data, message: { message_id: 1, chat: { id: chat } } } });
const sent = async (chat = CHAT) => (await (await fetch(`${TG}/_test/sent?token=${encodeURIComponent(TOKEN)}&chat_id=${chat}`)).json()) as any[];

/** 等机器人发出满足条件的消息 */
async function waitSent(pred: (m: any) => boolean, chat = CHAT, ms = 60_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const m = (await sent(chat)).find(pred);
    if (m) return m;
    await sleep(300);
  }
  throw new Error(`等待 Telegram 消息超时；已发送：${JSON.stringify((await sent(chat)).map((x) => x.text ?? x.method))}`);
}

describe('Telegram 双向对话', () => {
  let c: Client, bot: string, bot2: string;
  before(async () => {
    await fetch(`${TG}/_test/reset`, { method: 'POST' });
    ({ c } = await newTeam('Telegram 测试'));
    bot = (await mockBot(c, { name: '小助理', isPrimary: true })).id;
    bot2 = (await mockBot(c, { name: '研究员', approvalMode: 'auto' })).id;
  });

  it('token 无效时拒绝保存；有效时记录机器人用户名', async () => {
    const bad = await c.req('PUT', '/api/telegram', { token: 'bad:token' });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /token 无效/);
    const ok = await c.ok('PUT', '/api/telegram', { token: TOKEN, defaultBotId: bot });
    assert.equal(ok.botUsername, 'openbot_test_bot');
    const st = await c.ok('GET', '/api/telegram');
    assert.equal(st.configured, true);
    assert.doesNotMatch(JSON.stringify(st), /test-token/);
  });

  it('未连接的聊天收到连接指引；无效连接码被拒绝', async () => {
    await say('你好', 999);
    await waitSent((m) => /还没有连接 Niuma Bot/.test(m.text), 999);
    await say('/start not-a-code', 999);
    await waitSent((m) => /连接码无效/.test(m.text), 999);
  });

  it('用连接码绑定聊天', async () => {
    const link = await c.ok('POST', '/api/telegram/link-code');
    assert.match(link.url, /^https:\/\/t\.me\/openbot_test_bot\?start=/);
    await say(`/start ${link.code}`);
    await waitSent((m) => /已连接 Niuma Bot 团队「Telegram 测试」/.test(m.text));
    // 同一个码不能再用
    await say(`/start ${link.code}`, 1001);
    await waitSent((m) => /连接码无效/.test(m.text), 1001);
    const st = await c.ok('GET', '/api/telegram');
    assert.equal(st.links.length, 1);
    assert.equal(st.links[0].username, 'alice');
  });

  it('发文字：交给 Bot，结果发回 Telegram，网页上能看到这个对话', async () => {
    await say('今天有什么安排');
    await waitSent((m) => m.text === '收到：今天有什么安排');
    const convs = await c.ok('GET', `/api/conversations?botId=${bot}`);
    assert.ok(convs.some((x: any) => x.title === '✈️ 今天有什么安排'));
  });

  it('需要审批时发来按钮，在 Telegram 里点允许后继续，按钮变成结果', async () => {
    await say('运行命令');
    const ap = await waitSent((m) => m.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data?.startsWith('ap:'));
    assert.match(ap.text, /等待你批准：执行命令/);
    await click(ap.reply_markup.inline_keyboard[0][0].callback_data);
    await waitSent((m) => /^工具执行完毕/.test(m.text ?? '') && /hello from sandbox\\nLinux/.test(m.text));
    await waitSent((m) => m.method === 'editMessageText' && /✅ 已允许/.test(m.text));
  });

  it('网页上处理的审批，Telegram 里的按钮也会更新', async () => {
    const seen = new Set((await sent()).filter((m) => m.reply_markup?.inline_keyboard).map((m) => m.message_id));
    await say('运行命令');
    const ap = await waitSent((m) => m.method === 'sendMessage' && !seen.has(m.message_id) && m.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data?.startsWith('ap:'));
    const approvalId = ap.reply_markup.inline_keyboard[0][0].callback_data.split(':')[1];
    await c.ok('POST', `/api/approvals/${approvalId}`, { decision: 'deny' });
    await waitSent((m) => m.method === 'editMessageText' && m.message_id === ap.message_id && /❌ 已拒绝/.test(m.text));
  });

  it('/bots 切换 Bot，之后的消息发给新的 Bot', async () => {
    await say('/bots');
    const menu = await waitSent((m) => m.text === '选择要对话的 Bot：');
    const target = menu.reply_markup.inline_keyboard.flat().find((b: any) => b.callback_data === `sw:${bot2}`);
    assert.ok(target);
    await click(target.callback_data);
    await waitSent((m) => /现在和你对话的是「研究员」/.test(m.text));
    await say('写文件');
    await waitSent((m) => /工具执行完毕/.test(m.text ?? '') && /hello\.md/.test(m.text));
    assert.ok((await c.ok('GET', `/api/conversations?botId=${bot2}`)).some((x: any) => x.title === '✈️ 写文件'));
  });

  it('发图片：作为附件交给 Bot（多模态）', async () => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    await fetch(`${TG}/_test/files`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ file_id: 'ph1', path: 'photos/ph1.jpg', base64: png }) });
    await say('/new');
    await waitSent((m) => /已开始新对话/.test(m.text));
    await push({ message: { message_id: nextMsg++, chat: { id: CHAT }, from: { id: CHAT }, caption: '看图', photo: [{ file_id: 'ph1', width: 1, height: 1 }] } });
    await waitSent((m) => m.text === '我收到了 1 张图片。');
  });

  it('网页上发起的任务完成后，通知推送到 Telegram', async () => {
    const r = await chat(c, bot, '网页上发的任务');
    await waitRun(c, r.conversationId);
    await waitSent((m) => /✅ 小助理：任务完成/.test(m.text ?? '') && /网页上发的任务/.test(m.text));
  });

  it('解除绑定后，聊天不能再派活', async () => {
    const st = await c.ok('GET', '/api/telegram');
    await c.ok('DELETE', `/api/telegram/links/${st.links[0].id}`);
    await say('还在吗');
    await waitSent((m) => /还没有连接 Niuma Bot/.test(m.text) && m.message_id > 0);
  });

  it('普通成员不能修改 Telegram 配置', async () => {
    const { addMember } = await import('./helpers.js');
    const teamId = (await c.ok('GET', '/api/auth/state')).team.id;
    const m = await addMember(c, teamId, 'tg-member@test.local');
    assert.equal((await m.req('PUT', '/api/telegram', { token: TOKEN })).status, 403);
    assert.equal((await m.post('/api/telegram/link-code')).status, 200, '成员可以连接自己的 Telegram');
  });
});
