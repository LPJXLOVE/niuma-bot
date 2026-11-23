import assert from 'node:assert/strict';
import net from 'node:net';
import { Redis } from 'ioredis';
import { before, describe, it } from 'node:test';
import { T } from './env.js';
import { chat, Client, mockBot, newTeam, sleep, waitRun } from './helpers.js';

/** 通过 SMTP 发一封带附件的邮件到测试邮件服务器 */
async function sendMail(subject: string, text: string) {
  const b64 = (s: string) => Buffer.from(s).toString('base64');
  const pdf = b64('%PDF-1.4\n%%EOF\n');
  const msg = [
    'From: Finance <finance@vendor.com>',
    'To: bot@test.local',
    `Subject: =?UTF-8?B?${b64(subject)}?=`,
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary=XYZ',
    '',
    '--XYZ',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64(text),
    '--XYZ',
    'Content-Type: application/pdf; name=invoice.pdf',
    'Content-Disposition: attachment; filename=invoice.pdf',
    'Content-Transfer-Encoding: base64',
    '',
    pdf,
    '--XYZ--',
    '',
  ].join('\r\n');
  await new Promise<void>((resolve, reject) => {
    const s = net.connect(T.smtpPort, '127.0.0.1');
    const steps = ['HELO test', 'MAIL FROM:<finance@vendor.com>', 'RCPT TO:<bot@test.local>', 'DATA', `${msg}\r\n.`, 'QUIT'];
    let i = 0;
    s.on('data', (d) => {
      const line = d.toString();
      if (/^[45]/.test(line)) return reject(new Error(line));
      if (i < steps.length) s.write(steps[i++] + '\r\n');
      else s.end();
    });
    s.on('end', resolve);
    s.on('error', reject);
  });
}

async function waitConvs(c: Client, botId: string, n: number) {
  for (let i = 0; i < 60; i++) {
    await c.ok('POST', '/api/settings/mailbox/check');
    await sleep(1000);
    const list = (await c.ok('GET', `/api/conversations?botId=${botId}`)).filter((x: any) => x.title.startsWith('📧'));
    if (list.length >= n) return list;
  }
  throw new Error('等待邮件触发超时');
}

describe('邮件触发', () => {
  let c: Client, bot: string;
  before(async () => {
    ({ c } = await newTeam('邮件测试'));
    bot = (await mockBot(c)).id;
  });

  it('密码错误时拒绝保存', async () => {
    const r = await c.req('PUT', '/api/settings/mailbox', { host: '127.0.0.1', port: T.imapPort, secure: false, user: 'bot', password: 'wrong', folder: 'INBOX' });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /连接邮箱失败/);
  });

  it('连接成功后，只有匹配条件的新邮件触发任务，附件一起交给 Bot，不重复处理', async () => {
    await c.ok('PUT', '/api/settings/mailbox', { host: '127.0.0.1', port: T.imapPort, secure: false, user: 'bot', password: 'botpass', folder: 'INBOX' });
    await c.ok('POST', `/api/bots/${bot}/routines`, { name: '处理发票', triggerType: 'email', emailFilter: { subject: '发票' }, prompt: '整理发票信息' });
    // 先跑一次，记下起点
    await c.ok('POST', '/api/settings/mailbox/check');
    await sleep(2500);
    await sendMail('本月发票 INV-1', '金额 ¥12,800');
    await sendMail('限时广告', '五折');
    const list = await waitConvs(c, bot, 1);
    assert.equal(list.length, 1);
    assert.equal(list[0].title, '📧 本月发票 INV-1');
    const d = await c.ok('GET', `/api/conversations/${list[0].id}`);
    const parts = d.messages[0].content.content;
    assert.match(parts[0].text, /发件人：.*finance@vendor\.com[\s\S]*金额 ¥12,800/);
    assert.equal(parts[1].type, 'file');
    assert.match(parts[1].data, /invoice\.pdf$/);
    // 再检查几次也不会重复
    await c.ok('POST', '/api/settings/mailbox/check');
    await sleep(3000);
    assert.equal((await c.ok('GET', `/api/conversations?botId=${bot}`)).filter((x: any) => x.title.startsWith('📧')).length, 1);
    const st = await c.ok('GET', '/api/settings/mailbox');
    assert.equal(st.lastError, null);
  });

  it('普通成员不能修改邮箱设置', async () => {
    const { addMember } = await import('./helpers.js');
    const teamId = (await c.ok('GET', '/api/auth/state')).team.id;
    const m = await addMember(c, teamId, 'mail-member@test.local');
    assert.equal((await m.del('/api/settings/mailbox')).status, 403);
  });

  it('每小时次数已满时邮件不丢：先提醒用户，次数恢复后补上，不重复', async () => {
    const redis = new Redis('redis://localhost:6380/1');
    try {
      const { c: c2 } = await newTeam('邮件限额');
      const bot2 = (await mockBot(c2)).id;
      await c2.ok('PUT', '/api/settings/mailbox', { host: '127.0.0.1', port: T.imapPort, secure: false, user: 'bot', password: 'botpass', folder: 'INBOX' });
      const rt = await c2.ok<any>('POST', `/api/bots/${bot2}/routines`, { name: '限额邮件', triggerType: 'email', emailFilter: { subject: '限额测试' }, prompt: '处理' });
      await c2.ok('POST', '/api/settings/mailbox/check');
      await sleep(2500); // 记下起点

      const hour = Math.floor(Date.now() / 3_600_000);
      const keys = [hour, hour + 1].map((h) => `routine-rate:${rt.id}:${h}`);
      for (const k of keys) await redis.set(k, '999', 'EX', 600);
      await sendMail('限额测试 A', '第一封');
      const convs = async () => (await c2.ok<any[]>('GET', `/api/conversations?botId=${bot2}`)).filter((x: any) => x.title.startsWith('📧'));
      for (let i = 0; i < 4; i++) {
        await c2.ok('POST', '/api/settings/mailbox/check');
        await sleep(1000);
      }
      assert.equal((await convs()).length, 0, '次数已满，没有触发');
      const notes = await c2.ok<any[]>('GET', '/api/notifications');
      const alerts = notes.filter((n) => /限额邮件/.test(n.title) && /没有执行/.test(n.title));
      assert.equal(alerts.length, 1, '提醒了用户，而且一小时内不重复提醒：' + JSON.stringify(notes.map((n) => n.title)));
      assert.equal(alerts[0].kind, 'failed');
      assert.match(alerts[0].body, /每小时最多/);
      assert.match(alerts[0].body, /自动重试/);

      await redis.del(...keys); // 次数恢复
      const list = await waitConvs(c2, bot2, 1);
      assert.equal(list.length, 1, '之前被挡住的邮件补上了');
      assert.equal(list[0].title, '📧 限额测试 A');
      await c2.ok('POST', '/api/settings/mailbox/check');
      await sleep(2500);
      assert.equal((await convs()).length, 1, '补上之后不会重复');
      assert.equal((await c2.ok<any>('GET', '/api/settings/mailbox')).lastError, null);
    } finally {
      await redis.quit();
    }
  });

  it('团队每月额度用完（和每小时次数一样是 429，但等也没用）：不堵后面的邮件，马上提醒并说明原因；额度恢复后新邮件照常', async () => {
    const { c: c4 } = await newTeam('邮件每月额度');
    const bot4 = (await mockBot(c4)).id;
    const done = await chat(c4, bot4, '你好'); // 先产生一点用量，额度才有「用完」的说法
    await waitRun(c4, done.conversationId);
    await c4.ok('PUT', '/api/settings/mailbox', { host: '127.0.0.1', port: T.imapPort, secure: false, user: 'bot', password: 'botpass', folder: 'INBOX' });
    await c4.ok('POST', `/api/bots/${bot4}/routines`, { name: '额度邮件', triggerType: 'email', emailFilter: { subject: '额度测试' }, prompt: '处理' });
    await c4.ok('POST', '/api/settings/mailbox/check');
    await sleep(2500); // 记下起点
    const convs = async () => (await c4.ok<any[]>('GET', `/api/conversations?botId=${bot4}`)).filter((x: any) => x.title.startsWith('📧'));
    try {
      await c4.ok('PUT', '/api/settings/limits', { monthlyTokens: 1 });
      await sendMail('额度测试 A', '第一封');
      for (let i = 0; i < 4; i++) {
        await c4.ok('POST', '/api/settings/mailbox/check');
        await sleep(1000);
      }
      assert.equal((await convs()).length, 0, '额度用完，没有触发');
      const alerts = (await c4.ok<any[]>('GET', '/api/notifications')).filter((n) => /额度邮件/.test(n.title));
      assert.equal(alerts.length, 1);
      assert.match(alerts[0].body, /本月 token 用量已达团队上限/, '说清楚是每月额度，不是每小时次数');
      assert.doesNotMatch(alerts[0].body, /自动重试/, '每月额度等一小时不会恢复，不要说会自动重试');
      assert.equal((await c4.ok<any>('GET', '/api/settings/mailbox')).stuck, undefined, '没有堵住邮箱');
    } finally {
      await c4.ok('PUT', '/api/settings/limits', { monthlyTokens: null });
    }
    await sendMail('额度测试 B', '第二封');
    const list = await waitConvs(c4, bot4, 1);
    assert.equal(list.length, 1);
    assert.equal(list[0].title, '📧 额度测试 B', '后面的邮件没有被第一封堵住；第一封已跳过，不会补发');
  });
});
