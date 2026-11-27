import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { auditReq } from '../lib/audit.js';
import { resolveBrowserProfileId } from '../lib/browser-profiles.js';
import { listProfiles, listSites, readCookies } from '../lib/chrome-cookies.js';
import { requireTeamAdmin } from '../lib/tenant.js';
import { sandboxCall } from '../sandbox/index.js';

/** 从本机浏览器导入登录状态到云电脑（只有团队管理员能用：可选择导入到团队里的哪个浏览器身份） */
export async function chromeImportRoutes(app: FastifyInstance) {
  app.get('/api/chrome-import/profiles', async (req) => {
    requireTeamAdmin(req);
    return listProfiles();
  });

  app.post('/api/chrome-import/sites', async (req) => {
    requireTeamAdmin(req);
    const b = z.object({ browser: z.string(), profile: z.string() }).parse(req.body);
    return listSites(b.browser, b.profile);
  });

  app.post('/api/chrome-import', async (req) => {
    const { teamId } = requireTeamAdmin(req);
    const b = z
      .object({
        browser: z.string(),
        profile: z.string(),
        sites: z.array(z.string().min(1)).min(1).max(200),
        targetProfileId: z.string().trim().max(64).optional(),
      })
      .parse(req.body);
    req.raw.setTimeout?.(0); // 钥匙串弹窗可能要等用户点
    const targetProfile = await resolveBrowserProfileId(teamId, b.targetProfileId);
    const { cookies, skipped } = await readCookies(b.browser, b.profile, b.sites);
    const r = cookies.length ? await sandboxCall(teamId, '/cookies', { cookies, profile: targetProfile }, 60_000) : { added: 0, failed: 0 };
    await auditReq(req, {
      action: 'browser.cookies.import',
      target: { type: 'sandbox', id: teamId },
      summary: `从本机 ${b.browser} 导入 ${b.sites.length} 个网站的登录状态`,
      detail: { sites: b.sites, profile: targetProfile, cookies: r.added, failed: r.failed + skipped },
    });
    return { sites: b.sites.length, added: r.added, failed: r.failed + skipped };
  });
}
