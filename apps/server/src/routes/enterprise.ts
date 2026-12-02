/**
 * 商业授权（离线 Ed25519）与配置化白标接口。
 * - GET /api/branding              公开接口（登录页与前端壳子启动前读取）
 * - GET /api/enterprise/license    查看当前授权与品牌配置状态
 * - PUT /api/enterprise/license    管理员离线激活 / 更新商业许可证
 * - DELETE /api/enterprise/license 管理员移除数据库中保存的许可证
 * - PUT /api/enterprise/branding   管理员保存白标品牌配置（需含 white_label 权限）
 * - DELETE /api/enterprise/branding 管理员恢复默认/环境变量品牌配置
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { auditReq } from '../lib/audit.js';
import {
  brandingOverridesSchema,
  getConfiguredBranding,
  getPublicBranding,
  resetBrandingOverrides,
  saveBrandingOverrides,
} from '../lib/branding.js';
import { clearStoredLicenseToken, getLicenseState, saveLicenseToken } from '../lib/license.js';
import { requireTeamAdmin } from '../lib/tenant.js';

export async function enterpriseRoutes(app: FastifyInstance) {
  /** 公开接口：返回脱敏后的有效品牌配置（供登录页和全局壳子读取） */
  app.get('/api/branding', async () => getPublicBranding());

  /** 已登录用户可查看当前授权与白标生效状态 */
  app.get('/api/enterprise/license', async () => {
    const [licenseState, branding, configuredBranding] = await Promise.all([
      getLicenseState(),
      getPublicBranding(),
      getConfiguredBranding(),
    ]);
    return {
      ...licenseState,
      branding,
      configuredBranding,
    };
  });

  /** 管理员离线激活或更新商业许可证 */
  app.put('/api/enterprise/license', async (req) => {
    requireTeamAdmin(req);
    const { licenseKey } = z.object({ licenseKey: z.string() }).parse(req.body);
    const state = await saveLicenseToken(licenseKey);
    const branding = await getPublicBranding();
    const configuredBranding = await getConfiguredBranding();
    await auditReq(req, {
      action: 'enterprise.license',
      summary: state.license
        ? `激活商业许可证（${state.license.customer} / ${state.license.edition} / ${state.license.id}）`
        : '清除已保存的商业许可证',
    });
    return { ...state, branding, configuredBranding };
  });

  /** 管理员清除数据库中保存的许可证（回退到环境变量或社区版） */
  app.delete('/api/enterprise/license', async (req) => {
    requireTeamAdmin(req);
    const state = await clearStoredLicenseToken();
    const branding = await getPublicBranding();
    const configuredBranding = await getConfiguredBranding();
    await auditReq(req, { action: 'enterprise.license', summary: '移除数据库中的商业许可证' });
    return { ...state, branding, configuredBranding };
  });

  /** 管理员保存白标品牌配置（需要有效许可证包含 white_label 权限） */
  app.put('/api/enterprise/branding', async (req) => {
    requireTeamAdmin(req);
    const body = brandingOverridesSchema.parse(req.body);
    const branding = await saveBrandingOverrides(body);
    const configuredBranding = await getConfiguredBranding();
    await auditReq(req, {
      action: 'enterprise.branding',
      summary: `更新白标品牌配置（${branding.appName}${branding.hidePoweredBy ? '，隐藏开源标识' : ''}）`,
    });
    return { branding, configuredBranding };
  });

  /** 管理员恢复默认/环境变量品牌配置 */
  app.delete('/api/enterprise/branding', async (req) => {
    requireTeamAdmin(req);
    const branding = await resetBrandingOverrides();
    const configuredBranding = await getConfiguredBranding();
    await auditReq(req, { action: 'enterprise.branding', summary: '重置白标品牌配置' });
    return { branding, configuredBranding };
  });
}
