import test from 'node:test';
import assert from 'node:assert/strict';
import { buildInviteLink, findInviteArg, parseInviteLink } from '../dist/invite-link.js';

test('解析正常的邀请链接', () => {
  assert.deepEqual(parseInviteLink('niumabot://connect?url=https%3A%2F%2Fbot.example.com&name=%E7%A0%94%E5%8F%91%E7%BB%84'), { url: 'https://bot.example.com', name: '研发组' });
});

test('支持子路径部署和内网 http 地址', () => {
  assert.equal(parseInviteLink('niumabot://connect?url=https://corp.example.com/niuma/')?.url, 'https://corp.example.com/niuma');
  assert.equal(parseInviteLink('niumabot://connect?url=http://10.0.0.5:3000')?.url, 'http://10.0.0.5:3000');
});

test('拒绝不安全或格式不对的链接', () => {
  const bad = [
    'niumabot://connect',
    'niumabot://evil?url=https://a.com',
    'https://connect?url=https://a.com',
    'niumabot://connect?url=file:///etc/passwd',
    'niumabot://connect?url=javascript:alert(1)',
    'niumabot://connect?url=bot.example.com', // 邀请链接不允许省略协议
    'niumabot://connect?url=https://bot.example.com@evil.com', // 账号密码式钓鱼
    'not a url',
    '',
  ];
  for (const raw of bad) assert.equal(parseInviteLink(raw), null, raw);
});

test('备注名会去掉控制字符并限制长度', () => {
  const r = parseInviteLink('niumabot://connect?url=https://a.com&name=' + encodeURIComponent('x\n\u0007' + 'y'.repeat(80)));
  assert.ok(r);
  assert.equal(r.name.length, 40);
  assert.ok(!/[\u0000-\u001f]/.test(r.name));
});

test('生成的链接可以往返解析', () => {
  const link = buildInviteLink('https://bot.example.com', '研发组 & 测试');
  assert.deepEqual(parseInviteLink(link), { url: 'https://bot.example.com', name: '研发组 & 测试' });
});

test('从命令行参数里找邀请链接', () => {
  assert.equal(findInviteArg(['/x/app', '--flag', 'niumabot://connect?url=https://a.com']), 'niumabot://connect?url=https://a.com');
  assert.equal(findInviteArg(['/x/app', '--flag']), null);
});
