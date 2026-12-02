/**
 * 离线 Ed25519 商业许可证 + 配置化白标单元测试（含 license-cli.mjs 端到端签发/验签测试）。
 */
import './unit-env.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  generateLicenseKeyPair,
  normalizePublicKeyPem,
  signLicenseToken,
  verifyLicenseToken,
  type LicensePayload,
} from '../src/lib/license.ts';
import {
  brandingOverridesSchema,
  DEFAULT_BRANDING,
  isSafeAssetUrl,
  isSafeSupportUrl,
  readEnvBrandingOverrides,
  readFileBrandingOverrides,
  resolveEffectiveBranding,
} from '../src/lib/branding.ts';

function samplePayload(overrides: Partial<LicensePayload> = {}): LicensePayload {
  return {
    v: 1,
    id: 'lic_test_001',
    edition: 'enterprise',
    customer: '星辰科技有限公司',
    issuedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2027-01-01T00:00:00.000Z',
    features: ['commercial_waiver', 'white_label', 'priority_sla'],
    maxSeats: 50,
    ...overrides,
  };
}

describe('离线 Ed25519 商业许可证', () => {
  it('正常签发并离线验签通过，解锁白标权限', () => {
    const { publicKeyPem, privateKeyPem } = generateLicenseKeyPair();
    const token = signLicenseToken(samplePayload(), privateKeyPem);
    assert.ok(token.startsWith('NB1.'));

    const res = verifyLicenseToken(token, {
      publicKeyPem,
      now: new Date('2026-06-01T00:00:00.000Z'),
    });
    assert.equal(res.status, 'active');
    assert.equal(res.edition, 'enterprise');
    assert.equal(res.whiteLabelEnabled, true);
    assert.equal(res.license?.customer, '星辰科技有限公司');
    assert.equal(res.error, null);
  });

  it('永久授权（expiresAt=null）不限制到期时间', () => {
    const { publicKeyPem, privateKeyPem } = generateLicenseKeyPair();
    const token = signLicenseToken(samplePayload({ edition: 'oem', expiresAt: null }), privateKeyPem);
    const res = verifyLicenseToken(token, {
      publicKeyPem,
      now: new Date('2035-01-01T00:00:00.000Z'),
    });
    assert.equal(res.status, 'active');
    assert.equal(res.edition, 'oem');
    assert.equal(res.whiteLabelEnabled, true);
  });

  it('过期许可证返回 expired 并自动收回白标权限，但保留授权元数据', () => {
    const { publicKeyPem, privateKeyPem } = generateLicenseKeyPair();
    const token = signLicenseToken(samplePayload({ expiresAt: '2026-03-01T00:00:00.000Z' }), privateKeyPem);
    const res = verifyLicenseToken(token, {
      publicKeyPem,
      now: new Date('2026-04-01T00:00:00.000Z'),
    });
    assert.equal(res.status, 'expired');
    assert.equal(res.whiteLabelEnabled, false);
    assert.deepEqual(res.features, []);
    assert.equal(res.license?.customer, '星辰科技有限公司');
    assert.match(res.error ?? '', /2026-03-01/);
  });

  it('不含 white_label 权限的商业许可证保持 active，但不解锁白标', () => {
    const { publicKeyPem, privateKeyPem } = generateLicenseKeyPair();
    const token = signLicenseToken(samplePayload({ edition: 'managed_cloud', features: ['commercial_waiver'] }), privateKeyPem);
    const res = verifyLicenseToken(token, {
      publicKeyPem,
      now: new Date('2026-06-01T00:00:00.000Z'),
    });
    assert.equal(res.status, 'active');
    assert.equal(res.edition, 'managed_cloud');
    assert.equal(res.whiteLabelEnabled, false);
  });

  it('篡改载荷、篡改签名、换公钥、错误格式一律拒绝', () => {
    const kp1 = generateLicenseKeyPair();
    const kp2 = generateLicenseKeyPair();
    const token = signLicenseToken(samplePayload(), kp1.privateKeyPem);
    const [prefix, payloadB64, sigB64] = token.split('.');

    // 篡改载荷
    const forgedPayload = Buffer.from(JSON.stringify(samplePayload({ customer: '盗版公司' }))).toString('base64url');
    assert.equal(verifyLicenseToken(`${prefix}.${forgedPayload}.${sigB64}`, { publicKeyPem: kp1.publicKeyPem }).status, 'invalid');

    // 篡改签名
    const badSig = (sigB64[0] === 'A' ? 'B' : 'A') + sigB64.slice(1);
    assert.equal(verifyLicenseToken(`${prefix}.${payloadB64}.${badSig}`, { publicKeyPem: kp1.publicKeyPem }).status, 'invalid');

    // 使用另一把公钥验签
    assert.equal(verifyLicenseToken(token, { publicKeyPem: kp2.publicKeyPem }).status, 'invalid');

    // 格式错误
    assert.equal(verifyLicenseToken('NOT-A-TOKEN', { publicKeyPem: kp1.publicKeyPem }).status, 'invalid');
  });

  it('空令牌回退社区版；未配置公钥时返回 unconfigured_public_key', () => {
    const kp = generateLicenseKeyPair();
    assert.equal(verifyLicenseToken('', { publicKeyPem: kp.publicKeyPem }).status, 'community');
    const token = signLicenseToken(samplePayload(), kp.privateKeyPem);
    assert.equal(verifyLicenseToken(token, { publicKeyPem: '' }).status, 'unconfigured_public_key');
  });

  it('支持单行 \\n 转义 PEM 与纯 base64 SPKI 公钥格式', () => {
    const { publicKeyPem, privateKeyPem } = generateLicenseKeyPair();
    const token = signLicenseToken(samplePayload(), privateKeyPem);
    const singleLineEscaped = publicKeyPem.replace(/\n/g, '\\n');
    const rawBase64 = publicKeyPem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');

    assert.equal(verifyLicenseToken(token, { publicKeyPem: normalizePublicKeyPem(singleLineEscaped), now: new Date('2026-06-01T00:00:00Z') }).status, 'active');
    assert.equal(verifyLicenseToken(token, { publicKeyPem: normalizePublicKeyPem(rawBase64), now: new Date('2026-06-01T00:00:00Z') }).status, 'active');
  });
});

describe('配置化白标（White-Label）', () => {
  it('未解锁白标时强制回退 Niuma Bot 默认品牌，忽略所有覆盖项', () => {
    const res = resolveEffectiveBranding({
      whiteLabelEnabled: false,
      edition: 'community',
      envOverrides: { appName: 'Acme AI', hidePoweredBy: true },
      fileOverrides: { logoUrl: 'https://acme.test/logo.png' },
      dbOverrides: { appName: 'DB Brand', hidePoweredBy: true },
    });
    assert.deepEqual(res, { ...DEFAULT_BRANDING, whiteLabelEnabled: false, edition: 'community' });
  });

  it('解锁白标后严格遵循优先级：DB > 配置文件 > 环境变量 > 默认值', () => {
    const res = resolveEffectiveBranding({
      whiteLabelEnabled: true,
      edition: 'enterprise',
      envOverrides: { appName: 'Env Brand', logoUrl: '/env.png', supportUrl: 'https://env.example.com' },
      fileOverrides: { appName: 'File Brand', faviconUrl: '/file-icon.png' },
      dbOverrides: { appName: 'DB Brand', hidePoweredBy: true },
    });
    assert.equal(res.appName, 'DB Brand');
    assert.equal(res.faviconUrl, '/file-icon.png');
    assert.equal(res.logoUrl, '/env.png');
    assert.equal(res.supportUrl, 'https://env.example.com');
    assert.equal(res.hidePoweredBy, true);
    assert.equal(res.whiteLabelEnabled, true);
  });

  it('拦截不安全的资源链接和支持链接（防 XSS / 协议注入）', () => {
    assert.equal(isSafeAssetUrl('/logo.png'), true);
    assert.equal(isSafeAssetUrl('https://cdn.example.com/brand.png'), true);
    assert.equal(isSafeAssetUrl('data:image/png;base64,iVBORw0KGgo='), true);
    assert.equal(isSafeAssetUrl('javascript:alert(1)'), false);
    assert.equal(isSafeAssetUrl('//evil.example/logo.png'), false);
    assert.equal(isSafeAssetUrl('data:image/svg+xml;base64,PHN2Zz4='), false);

    assert.equal(isSafeSupportUrl('https://help.example.com'), true);
    assert.equal(isSafeSupportUrl('mailto:jasonai888888@gmail.com'), true);
    assert.equal(isSafeSupportUrl('javascript:void(0)'), false);

    assert.equal(brandingOverridesSchema.safeParse({ logoUrl: 'javascript:alert(1)' }).success, false);
    assert.equal(brandingOverridesSchema.safeParse({ supportUrl: 'javascript:alert(1)' }).success, false);
  });

  it('支持从环境变量和 JSON 配置文件读取白标覆盖', () => {
    const envOv = readEnvBrandingOverrides({
      BRAND_NAME: '星辰助手',
      BRAND_LOGO_URL: 'https://example.com/logo.png',
      BRAND_HIDE_POWERED_BY: 'true',
    });
    assert.equal(envOv.appName, '星辰助手');
    assert.equal(envOv.hidePoweredBy, true);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'niumabot-brand-'));
    try {
      const cfgPath = path.join(tmpDir, 'brand.json');
      fs.writeFileSync(cfgPath, JSON.stringify({ appName: '内网助手', loginSubtitle: '仅限内部员工登录', hidePoweredBy: true }));
      const fileOv = readFileBrandingOverrides(cfgPath);
      assert.equal(fileOv.appName, '内网助手');
      assert.equal(fileOv.loginSubtitle, '仅限内部员工登录');
      assert.equal(fileOv.hidePoweredBy, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('license-cli.mjs 端到端签发与验签', () => {
  it('keygen -> sign -> verify 全链路正常', () => {
    const cli = path.resolve(import.meta.dirname, '../scripts/license-cli.mjs');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'niumabot-lic-cli-'));
    try {
      execFileSync(process.execPath, [cli, 'keygen', '--out-dir', tmpDir], { encoding: 'utf8' });
      const privPath = path.join(tmpDir, 'license-private.pem');
      const pubPath = path.join(tmpDir, 'license-public.pem');
      assert.ok(fs.existsSync(privPath));
      assert.ok(fs.existsSync(pubPath));

      const token = execFileSync(
        process.execPath,
        [
          cli,
          'sign',
          '--private-key',
          privPath,
          '--customer',
          'CLI 测试企业',
          '--edition',
          'enterprise',
          '--features',
          'commercial_waiver,white_label',
          '--days',
          '180',
        ],
        { encoding: 'utf8' },
      ).trim();

      assert.ok(token.startsWith('NB1.'));

      const out = execFileSync(
        process.execPath,
        [cli, 'verify', '--public-key', pubPath, '--token', token],
        { encoding: 'utf8' },
      );
      const parsed = JSON.parse(out);
      assert.equal(parsed.valid, true);
      assert.equal(parsed.expired, false);
      assert.equal(parsed.payload.customer, 'CLI 测试企业');
      assert.deepEqual(parsed.payload.features, ['commercial_waiver', 'white_label']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
