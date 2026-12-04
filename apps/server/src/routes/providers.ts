import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { generateText } from 'ai';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { auditReq } from '../lib/audit.js';
import { decrypt, encrypt, maskKey } from '../lib/crypto.js';
import { newId } from '../lib/id.js';
import { antigravityModels, claudeModels, codexModels } from '../lib/agent-models.js';
import { cancelLoginSession, detectAgentAuth, getLoginSession, logoutAgent, startAgentLogin } from '../lib/local-agent-auth.js';
import { ENGINE_CAPABILITIES } from '../agent/adapters/types.js';
import { probeAcpCommand } from '../agent/adapters/acp.js';
import { DEEPSEEK_HARNESS_ARGS, DEEPSEEK_HARNESS_COMMAND, deepseekHarnessEnv } from '../agent/adapters/deepseek-harness.js';
import { MINIMAX_CODE_ARGS, MINIMAX_CODE_COMMAND, MINIMAX_CODE_MODELS, minimaxCodeEnv } from '../agent/adapters/minimax-code.js';
import { buildModel, fetchRemoteModels, listModels, providerPresets } from '../models/registry.js';
import { providerOf, requireTeamAdmin, tenant } from '../lib/tenant.js';
import { isImageModelId, assertImageQuota, generateImage, imageDimensions, recordImage } from '../lib/image-gen.js';
import { resolveCommand, WHICH } from '../lib/command.js';

const providerBody = z.object({
  name: z.string().min(1),
  kind: z.enum(schema.providerKinds),
  baseUrl: z.string().url().nullish(),
  apiKey: z.string().nullish(),
  models: z.array(z.string()).optional(),
  imageModels: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
  imagePriceUsd: z.number().min(0).max(1000).nullish(),
});

const responsesBaseUrl = z.string().trim().url().refine((value) => {
  const url = URL.parse(value);
  return url && ['http:', 'https:'].includes(url.protocol) && !url.search && !url.hash;
}, '请填写 HTTP(S) 接口地址，不带查询参数或片段').transform((value) => value.replace(/\/+$/, '').replace(/\/responses$/, ''));

function normalizeBaseUrl(kind: typeof schema.providers.$inferSelect.kind, baseUrl: string | null | undefined) {
  return kind === 'openai-responses' ? responsesBaseUrl.parse(baseUrl) : baseUrl;
}

const present = (p: typeof schema.providers.$inferSelect) => {
  const { apiKeyEnc, ...rest } = p;
  return { ...rest, apiKeyMasked: apiKeyEnc ? maskKey(decrypt(apiKeyEnc)) : null };
};



const run = promisify(execFile);

/** 检测本机安装的 Agent CLI */
async function detect(command: string) {
  try {
    const r = resolveCommand(command, ['--version']);
    const { stdout } = await run(r.command, r.args, { timeout: 10_000 });
    const { stdout: where } = await run(WHICH, [command], { timeout: 5_000 }).catch(() => ({ stdout: '' }));
    return { installed: true, version: stdout.trim().split('\n')[0], path: where.trim().split(/\r?\n/)[0] };
  } catch {
    return { installed: false, version: null, path: null };
  }
}

export async function providerRoutes(app: FastifyInstance) {
  app.get('/api/local-agents', async () => {
    const [codex, claude, agy, deepseek, minimax] = await Promise.all([
      detect('codex'), detect('claude'), detect('agy'), detect(DEEPSEEK_HARNESS_COMMAND), detect(MINIMAX_CODE_COMMAND),
    ]);
    const [codexAuth, claudeAuth, agyAuth, agyModels] = await Promise.all([
      detectAgentAuth('codex', codex.installed),
      detectAgentAuth('claude-code', claude.installed),
      detectAgentAuth('antigravity', agy.installed),
      agy.installed ? antigravityModels() : Promise.resolve({ models: [], defaultModel: null }),
    ]);
    return [
      { id: 'codex', name: 'Codex', vendor: 'OpenAI', ...codex, ...codexModels(), auth: codexAuth, capabilities: ENGINE_CAPABILITIES.codex },
      { id: 'claude-code', name: 'Claude Code', vendor: 'Anthropic', ...claude, ...claudeModels(), auth: claudeAuth, capabilities: ENGINE_CAPABILITIES['claude-code'] },
      { id: 'antigravity', name: 'Antigravity', vendor: 'Google', ...agy, ...agyModels, auth: agyAuth, capabilities: ENGINE_CAPABILITIES.antigravity },
      {
        id: 'deepseek-harness',
        name: 'DeepSeek Harness',
        vendor: 'DeepSeek',
        ...deepseek,
        models: [],
        defaultModel: null,
        auth: { loggedIn: null, account: '已安装 · 凭据由 Harness 管理', supportsLogin: false },
        capabilities: ENGINE_CAPABILITIES['deepseek-harness'],
      },
      {
        id: 'minimax-code',
        name: 'MiniMax Code',
        vendor: 'MiniMax',
        ...minimax,
        models: [...MINIMAX_CODE_MODELS],
        defaultModel: MINIMAX_CODE_MODELS[0],
        auth: { loggedIn: null, account: '已安装 · 凭据由 mcode 管理（mcode login）', supportsLogin: false },
        capabilities: ENGINE_CAPABILITIES['minimax-code'],
      },
      {
        id: 'acp',
        name: 'ACP 通用引擎',
        vendor: 'ACP Protocol',
        installed: true,
        version: 'ACP v1',
        path: null,
        models: [],
        defaultModel: null,
        auth: { loggedIn: null, account: '由自定义 ACP 命令自行管理', supportsLogin: false },
        capabilities: ENGINE_CAPABILITIES.acp,
      },
    ];
  });

  app.post('/api/local-agents/deepseek-harness/probe', async (req) => {
    requireTeamAdmin(req);
    const { testModel } = z.object({ testModel: z.boolean().default(false) }).parse(req.body ?? {});
    const cwd = await mkdtemp(path.join(tmpdir(), 'openbot-dsh-probe-'));
    const env = deepseekHarnessEnv(true);
    try {
      const result = await probeAcpCommand(DEEPSEEK_HARNESS_COMMAND, DEEPSEEK_HARNESS_ARGS, env, cwd, testModel);
      const error = env.DEEPSEEK_API_KEY && result.error
        ? result.error.replaceAll(env.DEEPSEEK_API_KEY, '[已隐藏]')
        : result.error;
      return { ...result, error };
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  app.post('/api/local-agents/minimax-code/probe', async (req) => {
    requireTeamAdmin(req);
    const { testModel } = z.object({ testModel: z.boolean().default(false) }).parse(req.body ?? {});
    const cwd = await mkdtemp(path.join(tmpdir(), 'openbot-mcode-probe-'));
    const env = minimaxCodeEnv();
    try {
      const result = await probeAcpCommand(MINIMAX_CODE_COMMAND, MINIMAX_CODE_ARGS, env, cwd, testModel);
      const error = env.MINIMAX_API_KEY && result.error
        ? result.error.replaceAll(env.MINIMAX_API_KEY, '[已隐藏]')
        : result.error;
      return { ...result, error };
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  app.post('/api/local-agents/acp/probe', async (req, reply) => {
    requireTeamAdmin(req);
    const { command, args } = z
      .object({
        command: z.string().trim().min(1).max(300),
        args: z.array(z.string().max(300)).max(30).optional(),
      })
      .parse(req.body);
    const result = await probeAcpCommand(command, args ?? []);
    if (!result.ok) return reply.code(400).send(result);
    return result;
  });

  app.post<{ Params: { id: string } }>('/api/local-agents/:id/login', async (req, reply) => {
    requireTeamAdmin(req);
    const id = req.params.id;
    if (id !== 'codex' && id !== 'claude-code') {
      return reply.code(400).send({ error: '该引擎暂不支持网页拉起登录' });
    }
    const session = startAgentLogin(id);
    await auditReq(req, { action: 'local_agent.login', target: { type: 'local_agent', id }, summary: `发起本机引擎「${id}」官方登录` });
    return session;
  });

  app.get<{ Params: { sessionId: string } }>('/api/local-agents/login/:sessionId', async (req, reply) => {
    requireTeamAdmin(req);
    const session = getLoginSession(req.params.sessionId);
    if (!session) return reply.code(404).send({ error: '登录会话已结束或不存在' });
    return session;
  });

  app.post<{ Params: { sessionId: string } }>('/api/local-agents/login/:sessionId/cancel', async (req, reply) => {
    requireTeamAdmin(req);
    const session = cancelLoginSession(req.params.sessionId);
    if (!session) return reply.code(404).send({ error: '登录会话不存在' });
    return session;
  });

  app.post<{ Params: { id: string } }>('/api/local-agents/:id/logout', async (req, reply) => {
    requireTeamAdmin(req);
    const id = req.params.id;
    if (id !== 'codex' && id !== 'claude-code') {
      return reply.code(400).send({ error: '该引擎暂不支持退出登录' });
    }
    const auth = await logoutAgent(id);
    await auditReq(req, { action: 'local_agent.logout', target: { type: 'local_agent', id }, summary: `退出本机引擎「${id}」登录` });
    return { auth };
  });

  app.get('/api/provider-presets', async () => providerPresets);

  app.get('/api/providers', async (req) =>
    (await db.select().from(schema.providers).where(eq(schema.providers.teamId, tenant(req).teamId)).orderBy(schema.providers.createdAt)).map(present),
  );

  app.post('/api/providers', async (req) => {
    const b = providerBody.parse(req.body);
    const baseUrl = normalizeBaseUrl(b.kind, b.baseUrl);
    const [p] = await db
      .insert(schema.providers)
      .values({ id: newId('prov'), teamId: tenant(req).teamId, name: b.name, kind: b.kind, baseUrl: baseUrl ?? null, apiKeyEnc: b.apiKey ? encrypt(b.apiKey) : null, models: b.models ?? [], imageModels: b.imageModels ?? [], imagePriceUsd: b.imagePriceUsd ?? null })
      .returning();
    await auditReq(req, { action: 'provider.create', target: { type: 'provider', id: p.id }, summary: `添加模型服务商「${p.name}」` });
    return present(p);
  });

  app.patch<{ Params: { id: string } }>('/api/providers/:id', async (req) => {
    const saved = await providerOf(req, req.params.id);
    const b = providerBody.partial().parse(req.body);
    const patch: Partial<typeof schema.providers.$inferInsert> = {};
    if (b.name !== undefined) patch.name = b.name;
    if (b.kind !== undefined) patch.kind = b.kind;
    if (b.kind !== undefined || b.baseUrl !== undefined) {
      patch.baseUrl = normalizeBaseUrl(b.kind ?? saved.kind, b.baseUrl === undefined ? saved.baseUrl : b.baseUrl);
    }
    if (b.models !== undefined) patch.models = b.models;
    if (b.imageModels !== undefined) patch.imageModels = b.imageModels;
    if (b.imagePriceUsd !== undefined) patch.imagePriceUsd = b.imagePriceUsd;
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

  /** 表单里「检测并拉取模型」：还没保存也能试；编辑时 Key 留空就用已保存的 Key。不写库。 */
  app.post('/api/providers/probe', async (req, reply) => {
    const b = z.object({ id: z.string().optional(), kind: providerBody.shape.kind, baseUrl: z.string().url().nullish(), apiKey: z.string().nullish() }).parse(req.body);
    const baseUrl = normalizeBaseUrl(b.kind, b.baseUrl);
    let apiKey = b.apiKey ?? '';
    if (!apiKey && b.id) {
      const saved = await providerOf(req, b.id);
      apiKey = saved.apiKeyEnc ? decrypt(saved.apiKeyEnc) : '';
    }
    if (b.kind === 'openai-compatible' && !b.baseUrl) return reply.code(400).send({ error: 'OpenAI 兼容接口需要填写 Base URL' });
    const started = Date.now();
    try {
      const all = await listModels({ kind: b.kind, baseUrl: baseUrl ?? null, apiKey });
      return { ok: true, latencyMs: Date.now() - started, models: all.filter((m) => !isImageModelId(m)), imageModels: all.filter(isImageModelId) };
    } catch (e: any) {
      return { ok: false, latencyMs: Date.now() - started, error: e?.message ?? String(e) };
    }
  });

  app.post<{ Params: { id: string } }>('/api/providers/:id/fetch-models', async (req) => {
    const p = await providerOf(req, req.params.id);
    const all = await fetchRemoteModels(p);
    // 看起来是图片模型的分到「图片模型」里，免得出现在对话模型的下拉框里
    const models = all.filter((m) => !isImageModelId(m));
    const imageModels = [...new Set([...p.imageModels, ...all.filter(isImageModelId)])];
    const [u] = await db.update(schema.providers).set({ models, imageModels }).where(eq(schema.providers.id, p.id)).returning();
    return present(u);
  });

  app.post<{ Params: { id: string } }>('/api/providers/:id/test', async (req) => {
    const { modelId } = z.object({ modelId: z.string() }).parse(req.body);
    const p = await providerOf(req, req.params.id);
    const started = Date.now();
    try {
      const r = await generateText({ model: buildModel(p, modelId), prompt: '请只回复：OK', maxOutputTokens: p.kind === 'openai-responses' ? 256 : 20 });
      if (p.kind === 'openai-responses' && !r.text.trim()) throw new Error('服务商已响应，但模型没有返回文本');
      return { ok: true, reply: r.text, latencyMs: Date.now() - started };
    } catch (e: any) {
      return { ok: false, error: e?.message ?? String(e), latencyMs: Date.now() - started };
    }
  });

  /** 测试图片模型：生成一张（会计费；不保存，返回预览；计入图片张数） */
  app.post<{ Params: { id: string } }>('/api/providers/:id/test-image', async (req, reply) => {
    const { modelId, prompt } = z.object({ modelId: z.string().trim().min(1), prompt: z.string().trim().min(2).max(300).optional() }).parse(req.body);
    const p = await providerOf(req, req.params.id);
    if (p.kind === 'anthropic') return reply.code(400).send({ error: 'Anthropic 原生接口不提供图片生成' });
    const started = Date.now();
    try {
      await assertImageQuota(p.teamId);
      const img = await generateImage({ provider: p, modelId }, { prompt: prompt ?? '一只戴着小围巾的橙色猫咪，扁平插画风格，纯色背景', aspectRatio: '1:1' });
      await recordImage(p.teamId, { model: img.model, costUsd: img.costUsd });
      return { ok: true, model: img.model, mime: img.mime, bytes: img.bytes.length, latencyMs: Date.now() - started, ...(imageDimensions(img.bytes) ?? {}), dataUrl: `data:${img.mime};base64,${img.bytes.toString('base64')}` };
    } catch (e: any) {
      return { ok: false, latencyMs: Date.now() - started, error: String(e?.message ?? e).slice(0, 400) };
    }
  });
}
