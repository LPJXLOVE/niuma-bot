import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { generateText } from 'ai';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { auditReq } from '../lib/audit.js';
import { decrypt, encrypt, maskKey } from '../lib/crypto.js';
import { newId } from '../lib/id.js';
import { claudeModels, codexModels } from '../lib/agent-models.js';
import { buildModel, fetchRemoteModels, providerPresets } from '../models/registry.js';
import { providerOf, tenant } from '../lib/tenant.js';

const providerBody = z.object({
  name: z.string().min(1),
  kind: z.enum(['openai-compatible', 'anthropic', 'openai']),
  baseUrl: z.string().url().nullish(),
  apiKey: z.string().nullish(),
  models: z.array(z.string()).optional(),
});

const present = (p: typeof schema.providers.$inferSelect) => {
  const { apiKeyEnc, ...rest } = p;
  return { ...rest, apiKeyMasked: apiKeyEnc ? maskKey(decrypt(apiKeyEnc)) : null };
};



const run = promisify(execFile);

/** 检测本机安装的 Agent CLI */
async function detect(command: string) {
  try {
    const { stdout } = await run(command, ['--version'], { timeout: 10_000 });
    const { stdout: where } = await run('which', [command], { timeout: 5_000 }).catch(() => ({ stdout: '' }));
    return { installed: true, version: stdout.trim().split('\n')[0], path: where.trim() };
  } catch {
    return { installed: false, version: null, path: null };
  }
}

export async function providerRoutes(app: FastifyInstance) {
  app.get('/api/local-agents', async () => {
    const [codex, claude] = await Promise.all([detect('codex'), detect('claude')]);
    return [
      { id: 'codex', name: 'Codex', vendor: 'OpenAI', ...codex, ...codexModels() },
      { id: 'claude-code', name: 'Claude Code', vendor: 'Anthropic', ...claude, ...claudeModels() },
    ];
  });

  app.get('/api/provider-presets', async () => providerPresets);

  app.get('/api/providers', async (req) =>
    (await db.select().from(schema.providers).where(eq(schema.providers.teamId, tenant(req).teamId)).orderBy(schema.providers.createdAt)).map(present),
  );

  app.post('/api/providers', async (req) => {
    const b = providerBody.parse(req.body);
    const [p] = await db
      .insert(schema.providers)
      .values({ id: newId('prov'), teamId: tenant(req).teamId, name: b.name, kind: b.kind, baseUrl: b.baseUrl ?? null, apiKeyEnc: b.apiKey ? encrypt(b.apiKey) : null, models: b.models ?? [] })
      .returning();
    await auditReq(req, { action: 'provider.create', target: { type: 'provider', id: p.id }, summary: `添加模型服务商「${p.name}」` });
    return present(p);
  });

  app.patch<{ Params: { id: string } }>('/api/providers/:id', async (req) => {
    await providerOf(req, req.params.id);
    const b = providerBody.partial().parse(req.body);
    const patch: Partial<typeof schema.providers.$inferInsert> = {};
    if (b.name !== undefined) patch.name = b.name;
    if (b.kind !== undefined) patch.kind = b.kind;
    if (b.baseUrl !== undefined) patch.baseUrl = b.baseUrl;
    if (b.models !== undefined) patch.models = b.models;
    // apiKey: 不传=不改，空字符串=清除
    if (b.apiKey !== undefined) patch.apiKeyEnc = b.apiKey ? encrypt(b.apiKey) : null;
    const [p] = await db.update(schema.providers).set(patch).where(eq(schema.providers.id, req.params.id)).returning();
    return present(p);
  });

  app.delete<{ Params: { id: string } }>('/api/providers/:id', async (req) => {
    const gone = await providerOf(req, req.params.id);
    await auditReq(req, { action: 'provider.delete', target: { type: 'provider', id: gone.id }, summary: `删除模型服务商「${gone.name}」` });
    await db.delete(schema.providers).where(eq(schema.providers.id, req.params.id));
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/providers/:id/fetch-models', async (req) => {
    const p = await providerOf(req, req.params.id);
    const models = await fetchRemoteModels(p);
    const [u] = await db.update(schema.providers).set({ models }).where(eq(schema.providers.id, p.id)).returning();
    return present(u);
  });

  app.post<{ Params: { id: string } }>('/api/providers/:id/test', async (req) => {
    const { modelId } = z.object({ modelId: z.string() }).parse(req.body);
    const p = await providerOf(req, req.params.id);
    const started = Date.now();
    try {
      const r = await generateText({ model: buildModel(p, modelId), prompt: '请只回复：OK', maxOutputTokens: 20 });
      return { ok: true, reply: r.text, latencyMs: Date.now() - started };
    } catch (e: any) {
      return { ok: false, error: e?.message ?? String(e), latencyMs: Date.now() - started };
    }
  });
}
