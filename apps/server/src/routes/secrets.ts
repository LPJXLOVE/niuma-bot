import { and, desc, eq, gte } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { auditReq } from '../lib/audit.js';
import { newId } from '../lib/id.js';
import { isOpRef, openSecret, publicSecret, sealSecret, SECRET_NAME, testOpRef } from '../lib/vault.js';
import { secretOf, tenant } from '../lib/tenant.js';

const body = z.object({
  name: z.string().trim().toUpperCase().regex(SECRET_NAME, '名称只能用大写字母、数字和下划线，以字母开头，例如 GITHUB_TOKEN'),
  kind: z.enum(['login', 'token', 'note']),
  description: z.string().max(500).default(''),
  domain: z.string().trim().max(200).nullish(),
  username: z.string().max(500).optional(),
  password: z.string().max(5000).optional(),
  value: z.string().max(20000).optional(),
});

export async function secretRoutes(app: FastifyInstance) {
  app.get('/api/secrets', async (req) => {
    const { teamId } = tenant(req);
    const since = new Date(Date.now() - 30 * 86_400_000);
    const [rows, useLogs, bots, routines] = await Promise.all([
      db.select().from(schema.secrets).where(eq(schema.secrets.teamId, teamId)).orderBy(schema.secrets.name),
      db
        .select({ targetId: schema.auditLogs.targetId, createdAt: schema.auditLogs.createdAt })
        .from(schema.auditLogs)
        .where(and(eq(schema.auditLogs.teamId, teamId), eq(schema.auditLogs.action, 'secret.use'), gte(schema.auditLogs.createdAt, since)))
        .orderBy(desc(schema.auditLogs.createdAt))
        .limit(1000),
      db.select({ id: schema.bots.id, name: schema.bots.name, mcpServers: schema.bots.mcpServers }).from(schema.bots).where(eq(schema.bots.teamId, teamId)),
      db
        .select({ name: schema.routines.name, githubFilter: schema.routines.githubFilter, botName: schema.bots.name })
        .from(schema.routines)
        .innerJoin(schema.bots, eq(schema.bots.id, schema.routines.botId))
        .where(eq(schema.bots.teamId, teamId)),
    ]);

    const usageById = new Map<string, { count: number; lastUsedAt: Date }>();
    for (const log of useLogs) {
      if (!log.targetId) continue;
      const cur = usageById.get(log.targetId);
      if (!cur) usageById.set(log.targetId, { count: 1, lastUsedAt: log.createdAt });
      else cur.count++;
    }

    const refsByName = new Map<string, Set<string>>();
    const addRef = (secretName: string, label: string) => {
      const set = refsByName.get(secretName) ?? new Set<string>();
      set.add(label);
      refsByName.set(secretName, set);
    };
    for (const bot of bots) {
      const serialized = JSON.stringify(bot.mcpServers ?? []);
      for (const m of serialized.matchAll(/\{\{secret:([A-Z][A-Z0-9_]{1,63})\}\}/g)) {
        addRef(m[1], `${bot.name}（MCP）`);
      }
    }
    for (const r of routines) {
      if (r.githubFilter?.secret) addRef(r.githubFilter.secret, `${r.botName}（定时：${r.name}）`);
    }

    return rows.map((row) => {
      const u = usageById.get(row.id);
      return {
        ...publicSecret(row),
        useCount30d: u?.count ?? 0,
        lastUsedAt: u?.lastUsedAt?.toISOString() ?? null,
        usedBy: [...(refsByName.get(row.name) ?? [])],
      };
    });
  });

  app.post('/api/secrets', async (req, reply) => {
    const b = body.parse(req.body);
    const { teamId } = tenant(req);
    const [dup] = await db.select().from(schema.secrets).where(and(eq(schema.secrets.teamId, teamId), eq(schema.secrets.name, b.name)));
    if (dup) return reply.code(409).send({ error: `已经有名为 ${b.name} 的凭据` });
    if (b.kind === 'login' && !b.password) return reply.code(400).send({ error: '登录凭据需要填写密码' });
    if (b.kind !== 'login' && !b.value) return reply.code(400).send({ error: '请填写内容' });
    const [row] = await db
      .insert(schema.secrets)
      .values({ id: newId('sec'), teamId, name: b.name, kind: b.kind, description: b.description, domain: b.domain ?? null, valueEnc: sealSecret({ username: b.username, password: b.password, value: b.value }) })
      .returning();
    await auditReq(req, { action: 'secret.create', target: { type: 'secret', id: row.id }, summary: `添加凭据 ${row.name}` });
    return publicSecret(row);
  });

  /** 修改：值只在填写时替换，不填表示保持不变 */
  app.patch<{ Params: { id: string } }>('/api/secrets/:id', async (req, reply) => {
    const b = body.partial().parse(req.body);
    const row = await secretOf(req, req.params.id);
    const v = openSecret(row);
    const next = {
      username: b.username !== undefined ? b.username : v.username,
      password: b.password ? b.password : v.password,
      value: b.value ? b.value : v.value,
    };
    const [u] = await db
      .update(schema.secrets)
      .set({ description: b.description ?? row.description, domain: b.domain !== undefined ? b.domain : row.domain, valueEnc: sealSecret(next), updatedAt: new Date() })
      .where(eq(schema.secrets.id, row.id))
      .returning();
    await auditReq(req, { action: 'secret.update', target: { type: 'secret', id: u.id }, summary: `修改凭据 ${u.name}${b.password || b.value ? '（更新了值）' : ''}` });
    return publicSecret(u);
  });

  app.post('/api/secrets/test-op', async (req, reply) => {
    const { ref } = z.object({ ref: z.string().trim().min(1).max(500) }).parse(req.body);
    if (!isOpRef(ref)) return reply.code(400).send({ ok: false, error: '引用格式应为 op://vault/item/field' });
    const result = await testOpRef(ref);
    if (!result.ok) return reply.code(400).send(result);
    return result;
  });

  app.delete<{ Params: { id: string } }>('/api/secrets/:id', async (req) => {
    const sec = await secretOf(req, req.params.id);
    await auditReq(req, { action: 'secret.delete', target: { type: 'secret', id: sec.id }, summary: `删除凭据 ${sec.name}` });
    await db.delete(schema.secrets).where(eq(schema.secrets.id, req.params.id));
    return { ok: true };
  });
}
