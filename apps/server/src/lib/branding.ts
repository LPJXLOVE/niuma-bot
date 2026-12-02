/**
 * 配置化白标（White-Label）模块。
 *
 * 优先级（仅在商业许可证有效且包含 `white_label` 权限时生效）：
 *   1. 数据库设置（enterprise:branding，通过后台界面或 API 实时修改）
 *   2. 挂载配置文件（BRAND_CONFIG_FILE 指向的 JSON 文件）
 *   3. 环境变量（BRAND_NAME / BRAND_LOGO_URL / BRAND_FAVICON_URL / BRAND_LOGIN_SUBTITLE / BRAND_SUPPORT_URL / BRAND_HIDE_POWERED_BY）
 *   4. 内置默认（Niuma Bot 开源社区版品牌）
 */
import fs from 'node:fs';
import { z } from 'zod';
import { getLicenseState, type LicenseEdition } from './license.js';
import { deleteSetting, getSetting, setSetting } from './settings.js';

export const BRANDING_SETTING_KEY = 'enterprise:branding';

export interface BrandingConfig {
  appName: string;
  logoUrl: string;
  faviconUrl: string;
  loginSubtitle: string;
  supportUrl: string;
  hidePoweredBy: boolean;
}

export type BrandingOverrides = Partial<BrandingConfig>;

export interface PublicBrandingResponse extends BrandingConfig {
  whiteLabelEnabled: boolean;
  edition: 'community' | LicenseEdition;
}

export const DEFAULT_BRANDING: BrandingConfig = {
  appName: 'Niuma Bot',
  logoUrl: '/logo.png',
  faviconUrl: '/icon.png',
  loginSubtitle: '',
  supportUrl: '',
  hidePoweredBy: false,
};

/** 仅允许站内相对路径、http(s) 或安全的位图 data URI，拦截 javascript: 与 SVG XSS */
export function isSafeAssetUrl(value: string): boolean {
  const s = value.trim();
  if (!s) return true;
  if (s.startsWith('/') && !s.startsWith('//')) return true;
  if (/^https?:\/\//i.test(s)) return true;
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(s)) return true;
  return false;
}

/** 仅允许 http(s) 或 mailto 链接 */
export function isSafeSupportUrl(value: string): boolean {
  const s = value.trim();
  if (!s) return true;
  return /^(https?:\/\/|mailto:)/i.test(s);
}

export const brandingOverridesSchema = z.object({
  appName: z.string().trim().min(1, '品牌名称不能为空').max(60, '品牌名称最多 60 字').optional(),
  logoUrl: z
    .string()
    .trim()
    .max(500_000)
    .refine(isSafeAssetUrl, 'Logo 地址仅支持站内路径（/开头）、http(s) 或 PNG/JPG/WebP Data URI')
    .optional(),
  faviconUrl: z
    .string()
    .trim()
    .max(200_000)
    .refine(isSafeAssetUrl, '图标地址仅支持站内路径（/开头）、http(s) 或 PNG/JPG/WebP Data URI')
    .optional(),
  loginSubtitle: z.string().trim().max(160, '登录页副标题最多 160 字').optional(),
  supportUrl: z
    .string()
    .trim()
    .max(300)
    .refine(isSafeSupportUrl, '支持链接仅支持 http(s):// 或 mailto:')
    .optional(),
  hidePoweredBy: z.boolean().optional(),
});

function parseBoolEnv(v: string | undefined): boolean | undefined {
  if (v === undefined || v === '') return undefined;
  const lower = v.trim().toLowerCase();
  if (lower === '1' || lower === 'true' || lower === 'yes') return true;
  if (lower === '0' || lower === 'false' || lower === 'no') return false;
  return undefined;
}

export function readEnvBrandingOverrides(env: NodeJS.ProcessEnv = process.env): BrandingOverrides {
  const raw: BrandingOverrides = {};
  if (env.BRAND_NAME?.trim()) raw.appName = env.BRAND_NAME.trim();
  if (env.BRAND_LOGO_URL?.trim()) raw.logoUrl = env.BRAND_LOGO_URL.trim();
  if (env.BRAND_FAVICON_URL?.trim()) raw.faviconUrl = env.BRAND_FAVICON_URL.trim();
  if (env.BRAND_LOGIN_SUBTITLE !== undefined && env.BRAND_LOGIN_SUBTITLE.trim()) {
    raw.loginSubtitle = env.BRAND_LOGIN_SUBTITLE.trim();
  }
  if (env.BRAND_SUPPORT_URL?.trim()) raw.supportUrl = env.BRAND_SUPPORT_URL.trim();
  const hide = parseBoolEnv(env.BRAND_HIDE_POWERED_BY);
  if (hide !== undefined) raw.hidePoweredBy = hide;
  const parsed = brandingOverridesSchema.safeParse(raw);
  return parsed.success ? parsed.data : {};
}

export function readFileBrandingOverrides(configFile = process.env.BRAND_CONFIG_FILE?.trim()): BrandingOverrides {
  if (!configFile || !fs.existsSync(configFile)) return {};
  try {
    const parsed = brandingOverridesSchema.safeParse(JSON.parse(fs.readFileSync(configFile, 'utf8')));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

export function resolveEffectiveBranding(params: {
  whiteLabelEnabled: boolean;
  edition: 'community' | LicenseEdition;
  envOverrides?: BrandingOverrides;
  fileOverrides?: BrandingOverrides;
  dbOverrides?: BrandingOverrides | null;
}): PublicBrandingResponse {
  if (!params.whiteLabelEnabled) {
    return {
      ...DEFAULT_BRANDING,
      whiteLabelEnabled: false,
      edition: params.edition,
    };
  }
  const merged: BrandingConfig = {
    ...DEFAULT_BRANDING,
    ...stripEmptyStrings(params.envOverrides),
    ...stripEmptyStrings(params.fileOverrides),
    ...stripEmptyStrings(params.dbOverrides ?? undefined),
  };
  return {
    ...merged,
    whiteLabelEnabled: true,
    edition: params.edition,
  };
}

function stripEmptyStrings(o?: BrandingOverrides): BrandingOverrides {
  if (!o) return {};
  const out: BrandingOverrides = {};
  if (o.appName?.trim()) out.appName = o.appName.trim();
  if (o.logoUrl?.trim()) out.logoUrl = o.logoUrl.trim();
  if (o.faviconUrl?.trim()) out.faviconUrl = o.faviconUrl.trim();
  if (o.loginSubtitle !== undefined) out.loginSubtitle = o.loginSubtitle.trim();
  if (o.supportUrl !== undefined) out.supportUrl = o.supportUrl.trim();
  if (typeof o.hidePoweredBy === 'boolean') out.hidePoweredBy = o.hidePoweredBy;
  return out;
}

export async function getConfiguredBranding(): Promise<BrandingOverrides> {
  const fromDb = await getSetting<BrandingOverrides>(BRANDING_SETTING_KEY);
  const envOv = readEnvBrandingOverrides();
  const fileOv = readFileBrandingOverrides();
  return {
    ...envOv,
    ...fileOv,
    ...(fromDb ?? {}),
  };
}

export async function getPublicBranding(): Promise<PublicBrandingResponse> {
  const lic = await getLicenseState();
  const fromDb = lic.whiteLabelEnabled ? await getSetting<BrandingOverrides>(BRANDING_SETTING_KEY) : null;
  return resolveEffectiveBranding({
    whiteLabelEnabled: lic.whiteLabelEnabled,
    edition: lic.edition,
    envOverrides: readEnvBrandingOverrides(),
    fileOverrides: readFileBrandingOverrides(),
    dbOverrides: fromDb,
  });
}

export async function saveBrandingOverrides(input: BrandingOverrides): Promise<PublicBrandingResponse> {
  const lic = await getLicenseState();
  if (!lic.whiteLabelEnabled) {
    throw Object.assign(new Error('当前未激活含白标权限（white_label）的商业许可证'), { statusCode: 403 });
  }
  const validated = brandingOverridesSchema.parse(input);
  const existing = (await getSetting<BrandingOverrides>(BRANDING_SETTING_KEY)) ?? {};
  const next: BrandingOverrides = { ...existing, ...validated };
  await setSetting(BRANDING_SETTING_KEY, next);
  return resolveEffectiveBranding({
    whiteLabelEnabled: true,
    edition: lic.edition,
    envOverrides: readEnvBrandingOverrides(),
    fileOverrides: readFileBrandingOverrides(),
    dbOverrides: next,
  });
}

export async function resetBrandingOverrides(): Promise<PublicBrandingResponse> {
  await deleteSetting(BRANDING_SETTING_KEY);
  return getPublicBranding();
}
