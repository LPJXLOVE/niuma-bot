import test from 'node:test';
import assert from 'node:assert/strict';
import { describeConnectError, notNiumaBotMessage } from '../dist/connect-errors.js';

const cases = [
  ['net::ERR_CERT_AUTHORITY_INVALID', /证书不受信任/],
  ['net::ERR_CERT_DATE_INVALID', /过期/],
  ['net::ERR_CERT_COMMON_NAME_INVALID', /不匹配/],
  ['net::ERR_SSL_PROTOCOL_ERROR', /http:\/\//],
  ['net::ERR_NAME_NOT_RESOLVED', /找不到服务器/],
  ['net::ERR_CONNECTION_REFUSED', /拒绝了连接/],
  ['net::ERR_CONNECTION_TIMED_OUT', /超时/],
  ['net::ERR_INTERNET_DISCONNECTED', /无法访问网络/],
  ['net::ERR_TUNNEL_CONNECTION_FAILED', /代理/],
  ['net::ERR_CONNECTION_RESET', /中断/],
];
for (const [raw, expected] of cases) {
  test(`翻译 ${raw}`, () => assert.match(describeConnectError(new Error(raw), 'https://bot.example.com'), expected));
}

test('Node 风格的错误码也认', () => {
  assert.match(describeConnectError(Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } }), 'https://bot.corp.example'), /bot\.corp\.example/);
  assert.match(describeConnectError(new Error('unable to get local issuer certificate')), /证书不受信任/);
});

test('超时和未知错误', () => {
  assert.match(describeConnectError(Object.assign(new Error('x'), { name: 'AbortError' })), /8 秒/);
  assert.match(describeConnectError(new Error('net::ERR_SOMETHING_NEW')), /ERR_SOMETHING_NEW/);
  assert.match(describeConnectError('boom'), /未知错误/);
});

test('「不是 Niuma Bot」的提示带上状态码', () => assert.match(notNiumaBotMessage(404), /HTTP 404/));
