/**
 * 离线 Ed25519 商业许可证（Dual Licensing）校验与签发模块。
 *
 * 令牌格式：NB1.<base64url(payloadJson)>.<base64url(ed25519Signature)>
 * 签名原文：NB1.<base64url(payloadJson)>
 *
 * 设计要点：
 * 1. 纯离线校验，不联网上报，满足金融/政企纯内网隔离部署要求；
 * 2. 零外部依赖，直接使用 Node.js 内置 node:crypto Ed25519；
 * 3. 到期或无效时不会锁死业务数据，而是温和回退到开源社区版默认状态。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { z } from 'zod';
import { deleteSetting, getSetting, setSetting } from './settings.js';

export const LICENSE_PREFIX = 'NB1';
export const LICENSE_SETTING_KEY = 'enterprise:license';

/**
 * 官方发布公钥（SPKI PEM）。
 * 正式商业发布前，用 `npm run license -w @openbot/server -- keygen` 生成密钥对，
 * 将公钥填入此处（或通过环境变量 LICENSE_PUBLIC_KEY / LICENSE_PUBLIC_KEY_FILE 注入），
 * 私钥严禁提交到代码仓库，请妥善保存在离线 KMS / 1Password 中。
 */
export const DEFAULT_LICENSE_PUBLIC_KEY = '';

export const LICENSE_EDITIONS = ['managed_cloud', 'enterprise', 'oem'] as const;
export type LicenseEdition = (typeof LICENSE_EDITIONS)[number];

export const LICENSE_FEATURES = [
  'commercial_waiver',
  'white_label',
  'sso',
  'custom_workflows',
  'priority_sla',
] as const;
export type LicenseFeature = (typeof LICENSE_FEATURES)[number];

export const licensePayloadSchema = z.object({
  v: z.literal(1),
  id: z.string().trim().min(1).max(128),
  edition: z.enum(LICENSE_EDITIONS),
  customer: z.string().trim().min(1).max(200),
  issuedAt: z.string().datetime({ offset: true }),
  expiresAt: z.string().datetime({ offset: true }).nullable(),
  features: z.array(z.enum(LICENSE_FEATURES)).default([]),
  maxTeams: z.number().int().positive().nullable().optional(),
  maxSeats: z.number().int().positive().nullable().optional(),
  notes: z.string().trim().max(500).optional(),
});

export type LicensePayload = z.infer<typeof licensePayloadSchema>;

export type LicenseStatus =
  | 'community'
  | 'active'
  | 'expired'
  | 'invalid'
  | 'unconfigured_public_key';

export type LicenseSource = 'db' | 'env' | 'file' | 'none';

export interface VerifiedLicenseState {
  status: LicenseStatus;
  source: LicenseSource;
  edition: 'community' | LicenseEdition;
  publicKeyConfigured: boolean;
  license: LicensePayload | null;
  features: LicenseFeature[];
  whiteLabelEnabled: boolean;
  error: string | null;
}

function toBase64Url(buf: Buffer | string): string {
  return Buffer.from(buf).toString('base64url');
}

function fromBase64Url(s: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(s)) throw new Error('Invalid base64url encoding');
  return Buffer.from(s, 'base64url');
}

/** 规范化公钥输入：支持标准 PEM、单行 \n 转义 PEM 或纯 base64 SPKI DER */
export function normalizePublicKeyPem(raw: string): string {
  const trimmed = raw.trim().replace(/\\n/g, '\n');
  if (!trimmed) return '';
  if (trimmed.includes('BEGIN PUBLIC KEY')) return trimmed;
  const clean = trimmed.replace(/\s+/g, '');
  const lines = clean.match(/.{1,64}/g)?.join('\n') ?? clean;
  return `-----BEGIN PUBLIC KEY-----\n${lines}\n-----END PUBLIC KEY-----\n`;
}

/** 读取当前生效的 Ed25519 公钥（优先 env / file，回退内置公钥） */
export function resolvePublicKeyPem(explicitPublicKey?: string): string {
  if (explicitPublicKey !== undefined) return normalizePublicKeyPem(explicitPublicKey);
  if (process.env.LICENSE_PUBLIC_KEY?.trim()) {
    return normalizePublicKeyPem(process.env.LICENSE_PUBLIC_KEY);
  }
  const keyFile = process.env.LICENSE_PUBLIC_KEY_FILE?.trim();
  if (keyFile && fs.existsSync(keyFile)) {
    return normalizePublicKeyPem(fs.readFileSync(keyFile, 'utf8'));
  }
  return normalizePublicKeyPem(DEFAULT_LICENSE_PUBLIC_KEY);
}

/** 生成一对新的 Ed25519 密钥（SPKI 公钥 PEM + PKCS8 私钥 PEM） */
export function generateLicenseKeyPair(): { publicKeyPem: string; privateKeyPem: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

/** 使用 Ed25519 私钥离线签发 NB1 商业许可证 */
export function signLicenseToken(payload: LicensePayload, privateKeyPem: string): string {
  const validated = licensePayloadSchema.parse(payload);
  const encodedPayload = toBase64Url(JSON.stringify(validated));
  const signingInput = `${LICENSE_PREFIX}.${encodedPayload}`;
  const key = crypto.createPrivateKey(privateKeyPem.replace(/\\n/g, '\n'));
  const signature = crypto.sign(null, Buffer.from(signingInput, 'utf8'), key);
  return `${signingInput}.${toBase64Url(signature)}`;
}

/** 离线校验 NB1 商业许可证字符串 */
export function verifyLicenseToken(
  token: string,
  opts?: { publicKeyPem?: string; now?: Date },
): Omit<VerifiedLicenseState, 'source'> {
  const trimmed = token.trim();
  const publicKeyPem = resolvePublicKeyPem(opts?.publicKeyPem);
  const publicKeyConfigured = Boolean(publicKeyPem);

  if (!trimmed) {
    return {
      status: 'community',
      edition: 'community',
      publicKeyConfigured,
      license: null,
      features: [],
      whiteLabelEnabled: false,
      error: null,
    };
  }

  if (!publicKeyPem) {
    return {
      status: 'unconfigured_public_key',
      edition: 'community',
      publicKeyConfigured: false,
      license: null,
      features: [],
      whiteLabelEnabled: false,
      error: '未配置商业许可证验证公钥（LICENSE_PUBLIC_KEY）',
    };
  }

  const parts = trimmed.split('.');
  if (parts.length !== 3 || parts[0] !== LICENSE_PREFIX) {
    return {
      status: 'invalid',
      edition: 'community',
      publicKeyConfigured: true,
      license: null,
      features: [],
      whiteLabelEnabled: false,
      error: '许可证格式无效，应为 NB1.<payload>.<signature>',
    };
  }

  const [, encodedPayload, encodedSig] = parts;
  let signature: Buffer;
  let rawJson: string;
  try {
    signature = fromBase64Url(encodedSig);
    rawJson = fromBase64Url(encodedPayload).toString('utf8');
  } catch {
    return {
      status: 'invalid',
      edition: 'community',
      publicKeyConfigured: true,
      license: null,
      features: [],
      whiteLabelEnabled: false,
      error: '许可证编码损坏，无法解码',
    };
  }

  let validSignature = false;
  try {
    const publicKey = crypto.createPublicKey(publicKeyPem);
    const signingInput = `${LICENSE_PREFIX}.${encodedPayload}`;
    validSignature = crypto.verify(null, Buffer.from(signingInput, 'utf8'), publicKey, signature);
  } catch {
    return {
      status: 'invalid',
      edition: 'community',
      publicKeyConfigured: true,
      license: null,
      features: [],
      whiteLabelEnabled: false,
      error: '许可证公钥格式无效或签名验证失败',
    };
  }

  if (!validSignature) {
    return {
      status: 'invalid',
      edition: 'community',
      publicKeyConfigured: true,
      license: null,
      features: [],
      whiteLabelEnabled: false,
      error: '许可证数字签名校验不通过',
    };
  }

  let payload: LicensePayload;
  try {
    payload = licensePayloadSchema.parse(JSON.parse(rawJson));
  } catch {
    return {
      status: 'invalid',
      edition: 'community',
      publicKeyConfigured: true,
      license: null,
      features: [],
      whiteLabelEnabled: false,
      error: '许可证内容字段不符合规范',
    };
  }

  const now = opts?.now ?? new Date();
  if (payload.expiresAt && new Date(payload.expiresAt).getTime() < now.getTime()) {
    return {
      status: 'expired',
      edition: payload.edition,
      publicKeyConfigured: true,
      license: payload,
      features: [],
      whiteLabelEnabled: false,
      error: `许可证已于 ${payload.expiresAt.slice(0, 10)} 过期`,
    };
  }

  const features = Array.from(new Set(payload.features));
  return {
    status: 'active',
    edition: payload.edition,
    publicKeyConfigured: true,
    license: payload,
    features,
    whiteLabelEnabled: features.includes('white_label'),
    error: null,
  };
}

interface StoredLicenseRecord {
  token: string;
  updatedAt: string;
}

/** 按优先级读取原始许可证：DB > 环境变量 LICENSE_KEY > 文件 LICENSE_KEY_FILE */
export async function readRawLicenseToken(): Promise<{ token: string; source: LicenseSource }> {
  const fromDb = await getSetting<StoredLicenseRecord>(LICENSE_SETTING_KEY);
  if (fromDb?.token?.trim()) return { token: fromDb.token.trim(), source: 'db' };

  const fromEnv = process.env.LICENSE_KEY?.trim();
  if (fromEnv) return { token: fromEnv, source: 'env' };

  const keyFile = process.env.LICENSE_KEY_FILE?.trim();
  if (keyFile && fs.existsSync(keyFile)) {
    const content = fs.readFileSync(keyFile, 'utf8').trim();
    if (content) return { token: content, source: 'file' };
  }

  return { token: '', source: 'none' };
}

/** 获取当前实例完整授权状态 */
export async function getLicenseState(opts?: { publicKeyPem?: string; now?: Date }): Promise<VerifiedLicenseState> {
  const { token, source } = await readRawLicenseToken();
  const verified = verifyLicenseToken(token, opts);
  return { ...verified, source };
}

/** 校验并保存许可证到数据库（签名无效直接报错拒绝，避免覆盖有效授权） */
export async function saveLicenseToken(token: string, opts?: { publicKeyPem?: string; now?: Date }): Promise<VerifiedLicenseState> {
  const trimmed = token.trim();
  if (!trimmed) {
    await deleteSetting(LICENSE_SETTING_KEY);
    return getLicenseState(opts);
  }
  const verified = verifyLicenseToken(trimmed, opts);
  if (verified.status !== 'active') {
    throw Object.assign(new Error(verified.error || '许可证无效'), { statusCode: 400 });
  }
  await setSetting(LICENSE_SETTING_KEY, { token: trimmed, updatedAt: new Date().toISOString() } satisfies StoredLicenseRecord);
  return { ...verified, source: 'db' };
}

export async function clearStoredLicenseToken(opts?: { publicKeyPem?: string; now?: Date }): Promise<VerifiedLicenseState> {
  await deleteSetting(LICENSE_SETTING_KEY);
  return getLicenseState(opts);
}
