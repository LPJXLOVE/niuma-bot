import assert from 'node:assert/strict';
import net from 'node:net';
import { before, describe, it } from 'node:test';
import { T } from './env.js';
import { Client, mockBot, newTeam, sleep } from './helpers.js';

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
});
