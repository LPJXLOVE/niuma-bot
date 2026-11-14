import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { draftFromRecording } from '../src/lib/recording.js';
import { chat, Client, lastToolOutput, mockBot, newTeam, waitRun } from './helpers.js';

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>录制测试</title></head><body>
<form onsubmit="event.preventDefault();document.getElementById('st').textContent='已登录'">
<label>用户名 <input name="user"></label>
<label>密码 <input type="password" name="pwd"></label>
<label>城市 <select name="city"><option>北京</option><option>上海</option></select></label>
<button type="button" onclick="document.getElementById('st').textContent='已查询'">查询</button>
<button type="submit">提交订单</button>
</form><p id="st">初始</p></body></html>`;

describe('录制生成技能', () => {
  let c: Client, bot: string, conv: string | undefined;
  const call = async (tool: string, args: unknown = {}) => {
    const r = await chat(c, bot, `调用工具 ${tool} ${JSON.stringify(args)}`, conv);
    conv = r.conversationId;
    const out = lastToolOutput(await waitRun(c, conv));
    if (out && typeof out === 'object' && 'error' in out) throw new Error(`${tool} 失败：${JSON.stringify(out)}`);
    return out;
  };
  const refOf = (snap: any, pattern: RegExp) => String(snap.interactiveElements).split('\n').find((l) => pattern.test(l))!.match(/^\[([\d.]+)\]/)![1];

  before(async () => {
    ({ c } = await newTeam('录制测试'));
    bot = (await mockBot(c, { approvalMode: 'auto' })).id;
    await call('write_file', { path: '/workspace/rec/login.html', content: PAGE });
  });

  it('录下打开、输入、选择、点击，密码不留内容', async () => {
    await c.ok('POST', '/api/sandbox/recording/start');
    assert.equal((await c.ok('GET', '/api/sandbox/recording')).recording, true);
    const s = await call('browser_navigate', { url: 'file:///workspace/rec/login.html' });
    await call('browser_type', { ref: refOf(s, /用户名|user/), text: 'alice' });
    await call('browser_type', { ref: refOf(s, /密码|pwd/), text: 'hunter2-secret' });
    await call('browser_select', { ref: refOf(s, /select/), values: ['上海'] });
    await call('browser_click', { ref: refOf(s, /"查询"/) });
    await call('browser_click', { ref: refOf(s, /提交订单/) });
    const d = await c.ok('POST', '/api/sandbox/recording/stop', { title: '登录并查询' });
    assert.equal(d.wasRecording, true);
    assert.equal(d.name, '登录并查询');
    assert.doesNotMatch(JSON.stringify(d), /hunter2/);
    assert.match(d.content, /打开 file:\/\/\/workspace\/rec\/login\.html/);
    assert.match(d.content, /在「用户名」输入「alice」/);
    assert.match(d.content, /在「密码」填写凭据/);
    assert.match(d.content, /在「城市」选择「上海」/);
    assert.match(d.content, /点击按钮「查询」/);
    assert.match(d.content, /## 需要注意[\s\S]*提交订单/);
    // 输入逐字记录，但草稿里同一个框只出现一次
    assert.equal(d.content.match(/在「用户名」输入/g).length, 1);
    // 停止后不再记录
    assert.equal((await c.ok('GET', '/api/sandbox/recording')).recording, false);
    // 存成技能
    const sk = await c.ok('POST', `/api/bots/${bot}/skills`, { name: d.name, description: d.description, content: d.content });
    assert.ok(sk.id);
  });

  it('草稿生成：点击后的跳转并入上一步', () => {
    const d = draftFromRecording([
      { kind: 'navigate', url: 'https://example.com/' },
      { kind: 'click', tag: 'a', label: '登录' },
      { kind: 'navigate', url: 'https://example.com/login' },
      { kind: 'type', label: '邮箱', value: 'a@b.c' },
      { kind: 'press', key: 'Enter', label: '邮箱' },
    ]);
    assert.equal(d.steps, 4);
    assert.match(d.content, /2\. 点击链接「登录」\n   （页面跳到 https:\/\/example\.com\/login）\n3\. 在「邮箱」输入/);
    assert.equal(d.name, '在 example.com 上的操作');
  });
});
