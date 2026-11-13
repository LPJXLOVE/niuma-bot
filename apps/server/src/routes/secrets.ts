import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { auditReq } from '../lib/audit.js';
import { newId } from '../lib/id.js';
import { openSecret, publicSecret, sealSecret, SECRET_NAME } from '../lib/vault.js';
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
  app.get('/api/secrets', async (req) =>
    (await db.select().from(schema.secrets).where(eq(schema.secrets.teamId, tenant(req).teamId)).orderBy(schema.secrets.name)).map(publicSecret),
  );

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

  app.delete<{ Params: { id: string } }>('/api/secrets/:id', async (req) => {
    const sec = await secretOf(req, req.params.id);
    await auditReq(req, { action: 'secret.delete', target: { type: 'secret', id: sec.id }, summary: `删除凭据 ${sec.name}` });
    await db.delete(schema.secrets).where(eq(schema.secrets.id, req.params.id));
    return { ok: true };
  });
}
