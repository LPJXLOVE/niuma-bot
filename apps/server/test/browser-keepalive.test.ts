import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { detectKeepaliveExpired } from '../src/lib/browser-keepalive-rules.js';
import { normalizeKeepaliveInput } from '../src/lib/browser-profiles.js';

describe('browser-keepalive', () => {
  it('detectKeepaliveExpired: flags login URL redirect and prefix mismatch', () => {
    const r1 = detectKeepaliveExpired({
      finalUrl: 'https://channels.weixin.qq.com/login.html',
      title: '视频号助手',
      expectedUrlPrefix: 'https://channels.weixin.qq.com/platform',
    });
    assert.equal(r1.expired, true);

    const r2 = detectKeepaliveExpired({
      finalUrl: 'https://passport.douyin.com/login?next=home',
      title: '登录',
    });
    assert.equal(r2.expired, true);

    // 微信视频号掉线跳转 /platform/login-for-iframe（同时满足 expectedUrlPrefix，必须由 LOGIN_URL_RE 捕获）
    const r3 = detectKeepaliveExpired({
      finalUrl: 'https://channels.weixin.qq.com/platform/login-for-iframe?from=post',
      title: '视频号助手',
      expectedUrlPrefix: 'https://channels.weixin.qq.com/platform',
    });
    assert.equal(r3.expired, true);
  });

  it('detectKeepaliveExpired: flags QR login prompt and QR load failure when authenticated hints are absent', () => {
    const r = detectKeepaliveExpired({
      finalUrl: 'https://channels.weixin.qq.com/platform',
      title: '微信视频号助手',
      snapshotText: '请使用微信扫描二维码登录视频号助手',
      expectedUrlPrefix: 'https://channels.weixin.qq.com/platform',
    });
    assert.equal(r.expired, true);

    const rFail = detectKeepaliveExpired({
      finalUrl: 'https://channels.weixin.qq.com/platform',
      title: '视频号助手',
      snapshotText: '加载失败，点击重试',
      expectedUrlPrefix: 'https://channels.weixin.qq.com/platform',
    });
    assert.equal(rFail.expired, true);
  });

  it('detectKeepaliveExpired: treats authenticated creator backend as healthy', () => {
    const r = detectKeepaliveExpired({
      finalUrl: 'https://channels.weixin.qq.com/platform/post/list',
      title: '视频号助手',
      snapshotText: '[1] button "发表视频"\n[2] link "内容管理"\n[3] link "数据中心"',
      expectedUrlPrefix: 'https://channels.weixin.qq.com/platform',
    });
    assert.equal(r.expired, false);
  });

  it('normalizeKeepaliveInput: validates URLs and cron', () => {
    const ok = normalizeKeepaliveInput({
      enabled: true,
      cron: '0 9,21 * * *',
      timezone: 'Asia/Shanghai',
      urls: [
        'https://channels.weixin.qq.com/platform',
        'https://channels.weixin.qq.com/platform/post/list',
        'https://channels.weixin.qq.com/platform', // duplicate should be deduped
      ],
      expectedUrlPrefix: 'https://channels.weixin.qq.com/platform',
    });
    assert.ok(ok);
    assert.equal(ok.urls.length, 2);
    assert.equal(ok.cron, '0 9,21 * * *');

    assert.throws(
      () => normalizeKeepaliveInput({ enabled: true, cron: '0 9 * * *', urls: [] }),
      /至少填写 1 个/,
    );
    assert.throws(
      () => normalizeKeepaliveInput({ enabled: true, cron: '0 9 * * *', urls: ['javascript:alert(1)'] }),
      /仅支持 http/,
    );
    assert.equal(normalizeKeepaliveInput(null), null);
  });
});
