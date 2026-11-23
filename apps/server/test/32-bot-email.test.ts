import assert from 'node:assert/strict';
import net from 'node:net';
import { before, describe, it } from 'node:test';
import { T } from './env.js';
import { Client, mockBot, newTeam, sleep } from './helpers.js';

/** 发一封邮件到测试邮件服务器（投递给 bot 账号，信头里写 Bot 的专属地址） */
async function sendMail(opts: { to: string; subject: string; text: string; messageId: string; inReplyTo?: string }) {
  const b64 = (s: string) => Buffer.from(s).toString('base64');
  const msg = [
    'From: Client <client@test.local>',
    `To: ${opts.to}`,
    `Subject: =?UTF-8?B?${b64(opts.subject)}?=`,
    `Message-ID: ${opts.messageId}`,
    ...(opts.inReplyTo ? [`In-Reply-To: ${opts.inReplyTo}`, `References: ${opts.inReplyTo}`] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64(opts.text),
    '',
  ].join('\r\n');
  await new Promise<void>((resolve, reject) => {
    const s = net.connect(T.smtpPort, '127.0.0.1');
    const steps = ['HELO test', 'MAIL FROM:<client@test.local>', 'RCPT TO:<bot@test.local>', 'DATA', `${msg}\r\n.`, 'QUIT'];
    let i = 0;
    s.on('data', (d) => {
      if (/^[45]/.test(d.toString())) return reject(new Error(d.toString()));
      if (i < steps.length) s.write(steps[i++] + '\r\n');
      else s.end();
    });
    s.on('end', resolve);
    s.on('error', reject);
  });
}

describe('Bot 专属邮箱', () => {
  let c: Client, bot: string, other: string, address: string;
  const convs = async (botId: string) => (await c.ok<any[]>('GET', `/api/conversations?botId=${botId}`)).filter((x) => x.title.startsWith('📧'));
  async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, ms = 60_000): Promise<T> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = await fn();
      if (v) return v;
      await c.ok('POST', '/api/settings/mailbox/check');
      await sleep(800);
    }
    throw new Error('等待超时');
  }

  before(async () => {
    ({ c } = await newTeam('Bot 邮箱'));
    // 全部自动模式：发邮件也要先确认
    bot = (await mockBot(c, { approvalMode: 'auto' })).id;
    other = (await mockBot(c, { approvalMode: 'auto' })).id;
  });

  it('连接邮箱后，每个 Bot 有自己的加号地址', async () => {
    assert.equal((await c.ok<any>('GET', `/api/bots/${bot}/email`)).address, null);
    await c.ok('PUT', '/api/settings/mailbox', {
      host: '127.0.0.1', port: T.imapPort, secure: false, user: 'bot', password: 'botpass', folder: 'INBOX', address: 'bot@test.local',
      smtpHost: '127.0.0.1', smtpPort: T.smtpPort, smtpSecure: false,
    });
    address = (await c.ok<any>('GET', `/api/bots/${bot}/email`)).address;
    assert.match(address, /^bot\+ob-[a-z0-9]{6}@test\.local$/);
    assert.notEqual((await c.ok<any>('GET', `/api/bots/${other}/email`)).address, address);
    // 记下起点
    await c.ok('POST', '/api/settings/mailbox/check');
    await sleep(2000);
  });

  it('发到专属地址的邮件交给这个 Bot；回信先弹审批（全部自动模式也一样），同意后发出', async () => {
    await sendMail({ to: `Bot <${address}>`, subject: '报价单', text: '请把下周的报价单发我，谢谢', messageId: '<q1@client.test>' });
    const [conv] = await waitFor(async () => {
      const l = await convs(bot);
      return l.length ? l : null;
    });
    assert.equal(conv.title, '📧 报价单');
    assert.equal((await convs(other)).length, 0, '别的 Bot 收不到');
    const d = await waitFor(async () => {
      const x = await c.ok<any>('GET', `/api/conversations/${conv.id}`);
      return x.pendingApprovals.length ? x : null;
    });
    assert.match(JSON.stringify(d.messages[0].content), /【收到邮件】.*Client.*<client@test.local> 发给了你/);
    const a = d.pendingApprovals[0];
    assert.equal(a.toolName, 'send_email');
    assert.match(a.reason, /草稿/);
    await c.ok('POST', `/api/approvals/${a.id}`, { decision: 'approve' });
    const done = await waitFor(async () => {
      const x = await c.ok<any>('GET', `/api/conversations/${conv.id}`);
      return !x.activeRun && x.messages.some((m: any) => m.role === 'tool') ? x : null;
    });
    const result = JSON.stringify(done.messages.find((m: any) => m.role === 'tool').content);
    assert.match(result, /"sent":true/);
    assert.match(result, /Re: 报价单/);
    assert.match(result, /client@test.local/);
    const logs = await c.ok<any>('GET', '/api/audit?limit=50');
    assert.ok((logs.items ?? logs).some((l: any) => l.action === 'email.send'));
  });

  it('对方回信：回到同一个对话', async () => {
    const before = (await convs(bot)).length;
    const conv = (await convs(bot))[0];
    await sendMail({ to: address, subject: 'Re: 报价单', text: '好的，等你', messageId: '<q2@client.test>', inReplyTo: '<q1@client.test>' });
    await waitFor(async () => {
      const x = await c.ok<any>('GET', `/api/conversations/${conv.id}`);
      return x.messages.filter((m: any) => m.role === 'user').length >= 2;
    });
    assert.equal((await convs(bot)).length, before, '没有新开对话');
  });

  it('团队每月额度用完时，发到专属地址的邮件没能处理：提醒用户并说明原因，不堵后面的邮件；额度恢复后新邮件照常', async () => {
    await c.ok('PUT', '/api/settings/limits', { monthlyTokens: 1 });
    try {
      const before = (await convs(bot)).length;
      await sendMail({ to: `Bot <${address}>`, subject: '额度期间的邮件', text: '这封会没法处理', messageId: '<limit1@client.test>' });
      const alert = await waitFor(async () => (await c.ok<any[]>('GET', '/api/notifications')).find((n) => /专属邮箱/.test(n.title)));
      assert.equal(alert.kind, 'failed');
      assert.match(alert.body, /额度期间的邮件/);
      assert.match(alert.body, /本月 token 用量已达团队上限/);
      assert.doesNotMatch(alert.body, /自动重试/);
      assert.equal((await convs(bot)).length, before, '没有开新对话');
    } finally {
      await c.ok('PUT', '/api/settings/limits', { monthlyTokens: null });
    }
    await sendMail({ to: `Bot <${address}>`, subject: '额度恢复后的邮件', text: '这封能处理', messageId: '<limit2@client.test>' });
    const conv = await waitFor(async () => (await convs(bot)).find((x) => x.title === '📧 额度恢复后的邮件'));
    assert.ok(conv, '后面的邮件没有被堵住');
    assert.ok(!(await convs(bot)).some((x) => x.title === '📧 额度期间的邮件'), '额度期间的那封已跳过，不会补发');
  });
});
