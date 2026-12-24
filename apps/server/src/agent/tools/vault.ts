import { tool, type ToolSet } from 'ai';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db, schema } from '../../db/index.js';
import { audit } from '../../lib/audit.js';
import { domainMatches, getSecret } from '../../lib/vault.js';
import type { RunContext } from '../approval.js';
import { browserCall } from './browser-backend.js';
import { browserRefSchema } from './sandbox.js';

/** 保险箱：只暴露名称，填写时由服务端取值，模型看不到明文 */
export function vaultTools(ctx: RunContext): ToolSet {
  return {
    list_secrets: tool({
      description: '列出保险箱里可用的凭据（只有名称、类型、说明和适用网站，没有明文）。需要登录网站或调用需要密钥的接口时先看这里。',
      inputSchema: z.object({}),
      execute: async () => {
        const rows = await db.select().from(schema.secrets).where(eq(schema.secrets.teamId, ctx.bot.teamId)).orderBy(schema.secrets.name);
        return rows.map((r) => ({ name: r.name, kind: r.kind, description: r.description, domain: r.domain }));
      },
    }),
    browser_fill_secret: tool({
      description:
        '把保险箱里的凭据填进网页输入框（ref 来自页面快照）。field：username / password（登录类）或 value（令牌、备注类）。你不会看到填入的值。填完密码后通常需要点击登录按钮或 submit=true。',
      inputSchema: z.object({
        name: z.string(),
        field: z.enum(['username', 'password', 'value']),
        ref: browserRefSchema,
        submit: z.boolean().optional(),
      }),
      execute: async ({ name, field, ref, submit }) => {
        const s = await getSecret(ctx.bot.teamId, name);
        if (!s) return { error: `保险箱里没有名为 ${name} 的凭据` };
        const text = s.value[field];
        if (!text) return { error: `凭据 ${name} 没有 ${field} 字段` };
        // 安全边界：配置了适用网站（domain）时，服务端强制校验当前页面域名，防止钓鱼页或提示词注入跨站窃密
        if (s.row.domain?.trim()) {
          const snap = await browserCall<{ url?: string }>(ctx.userId, { action: 'snapshot', owner: ctx.browserOwner || ctx.bot.id, profile: ctx.bot.agentConfig?.browserProfileId || 'default' }, 30_000).catch(() => null);
          const currentUrl = typeof snap?.url === 'string' ? snap.url : '';
          if (!currentUrl || !domainMatches(s.row.domain, currentUrl)) {
            let currentHost = currentUrl || '未知页面';
            try { currentHost = new URL(currentUrl).hostname || currentHost; } catch {}
            await audit({
              teamId: ctx.bot.teamId,
              actor: { type: 'bot', id: ctx.bot.id, name: ctx.bot.name },
              action: 'secret.blocked',
              target: { type: 'secret', id: s.row.id },
              summary: `拦截跨站填入凭据 ${name}（仅允许 ${s.row.domain}，当前为 ${currentHost}）`,
              detail: { runId: ctx.runId, allowedDomain: s.row.domain, currentUrl: currentUrl.slice(0, 300) },
            });
            return { error: `安全拦截：凭据 ${name} 仅允许在 ${s.row.domain} 使用，当前页面为 ${currentHost}，已拒绝填入。` };
          }
        }
        await audit({ teamId: ctx.bot.teamId, actor: { type: 'bot', id: ctx.bot.id, name: ctx.bot.name }, action: 'secret.use', target: { type: 'secret', id: s.row.id }, summary: `把凭据 ${name} 的 ${field} 填入网页`, detail: { runId: ctx.runId } });
        return browserCall(ctx.userId, { action: 'type', ref, text, submit, owner: ctx.browserOwner || ctx.bot.id, profile: ctx.bot.agentConfig?.browserProfileId || 'default' });
      },
    }),
  };
}
