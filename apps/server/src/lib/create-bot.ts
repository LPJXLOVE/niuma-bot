import type { EngineKind } from '../agent/adapters/types.js';
import { and, asc, eq, sql } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { newId } from './id.js';

type BotInput = Omit<typeof schema.bots.$inferInsert, 'id' | 'teamId' | 'createdAt'>;
type Bot = typeof schema.bots.$inferSelect;

export const BUILTIN_BOT_AVATARS = [
  'img:bot-teal',
  'img:bot-blue',
  'img:bot-orange',
  'img:bot-purple',
  'img:bot-pink',
  'img:bot-yellow',
  'img:bot-red',
  'img:bot-gray',
] as const;

export function pickDistinctAvatar(existingAvatars: string[], name = ''): string {
  const counts = new Map<string, number>(BUILTIN_BOT_AVATARS.map((a) => [a, 0]));
  for (const a of existingAvatars) {
    if (counts.has(a)) counts.set(a, (counts.get(a) ?? 0) + 1);
  }
  const minCount = Math.min(...counts.values());
  const candidates = BUILTIN_BOT_AVATARS.filter((a) => counts.get(a) === minCount);
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) | 0;
  return candidates[(existingAvatars.length + Math.abs(h)) % candidates.length];
}

export interface ChatModelRequest {
  providerId: string | null;
  modelId: string | null;
  requestedEngine?: EngineKind;
  requestedProvider?: string;
  requestedModel?: string;
  updateExisting?: boolean;
}

export interface AvailableProviderInfo {
  id: string;
  name: string;
  kind: string;
  models: string[];
}

export class UnmatchedModelError extends Error {
  availableProviders: AvailableProviderInfo[];
  constructor(message: string, availableProviders: AvailableProviderInfo[]) {
    super(message);
    this.availableProviders = availableProviders;
  }
}

export function matchProviderAndModel(
  providers: (typeof schema.providers.$inferSelect)[],
  reqProvider?: string,
  reqModel?: string,
): { providerId: string; providerName: string; modelId: string } | null {
  const pQuery = reqProvider?.trim().toLowerCase();
  const mQuery = reqModel?.trim().toLowerCase();

  const candidateProviders = pQuery
    ? providers.filter(
        (p) =>
          p.id.toLowerCase() === pQuery ||
          p.name.toLowerCase() === pQuery ||
          p.name.toLowerCase().includes(pQuery) ||
          pQuery.includes(p.name.toLowerCase()) ||
          p.kind.toLowerCase().includes(pQuery),
      )
    : providers;

  if (pQuery && !candidateProviders.length) return null;

  if (!mQuery) {
    const picked = candidateProviders.find((p) => p.models.length > 0);
    return picked ? { providerId: picked.id, providerName: picked.name, modelId: picked.models[0] } : null;
  }

  // 1. 精确匹配 modelId（不区分大小写）
  for (const p of candidateProviders) {
    const exact = p.models.find((m) => m.toLowerCase() === mQuery);
    if (exact) return { providerId: p.id, providerName: p.name, modelId: exact };
  }
  // 2. 子串包含匹配
  for (const p of candidateProviders) {
    const sub = p.models.find((m) => m.toLowerCase().includes(mQuery) || mQuery.includes(m.toLowerCase()));
    if (sub) return { providerId: p.id, providerName: p.name, modelId: sub };
  }
  return null;
}

export async function createBot(
  teamId: string,
  input: BotInput,
  fromChat?: ChatModelRequest,
): Promise<{ bot: Bot; created: boolean; updated?: boolean; providerName?: string | null }> {
  const result = await db.transaction(async (tx) => {
    // 同一个团队的聊天重试、并行调用和手动创建共用这把事务锁。
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'bot.create:' + teamId}, 0))`);
    const inTeam = eq(schema.bots.teamId, teamId);
    let patch: Partial<BotInput> = {};
    let providerName: string | null = null;

    if (fromChat) {
      const providers = await tx
        .select()
        .from(schema.providers)
        .where(eq(schema.providers.teamId, teamId))
        .orderBy(asc(schema.providers.createdAt), asc(schema.providers.id));

      const reqEngine = fromChat.requestedEngine;
      const hasExplicitModelReq = Boolean(reqEngine || fromChat.requestedProvider?.trim() || fromChat.requestedModel?.trim());

      if (reqEngine && reqEngine !== 'model') {
        patch = {
          engine: reqEngine,
          providerId: null,
          modelId: null,
          agentConfig: fromChat.requestedModel?.trim() ? { model: fromChat.requestedModel.trim() } : {},
        };
      } else if (hasExplicitModelReq) {
        const matched = matchProviderAndModel(providers, fromChat.requestedProvider, fromChat.requestedModel);
        if (!matched) {
          throw new UnmatchedModelError(
            `团队尚未配置匹配的服务商或模型（请求：${[fromChat.requestedProvider, fromChat.requestedModel].filter(Boolean).join(' / ')}）`,
            providers.map((p) => ({ id: p.id, name: p.name, kind: p.kind, models: p.models })),
          );
        }
        patch = { engine: 'model', providerId: matched.providerId, modelId: matched.modelId };
        providerName = matched.providerName;
      } else {
        const inherited = fromChat.modelId ? providers.find((provider) => provider.id === fromChat.providerId) : undefined;
        const fallback = providers.find((provider) => provider.models.length);
        patch = inherited
          ? { providerId: inherited.id, modelId: fromChat.modelId }
          : { providerId: fallback?.id ?? null, modelId: fallback?.models[0] ?? null };
        providerName = (inherited ?? fallback)?.name ?? null;
      }

      const [existing, another] = await tx
        .select()
        .from(schema.bots)
        .where(and(inTeam, sql`lower(btrim(${schema.bots.name})) = lower(${input.name})`))
        .orderBy(asc(schema.bots.createdAt), asc(schema.bots.id))
        .limit(2);
      if (another) throw new Error(`已有多个名为「${input.name}」的 Bot，请先用团队名单确认成员，或给新 Bot 换个名字。`);
      if (existing) {
        if (fromChat.updateExisting || hasExplicitModelReq) {
          const nextConfig =
            patch.engine && patch.engine !== 'model'
              ? { ...(existing.agentConfig ?? {}), ...(patch.agentConfig ?? {}) }
              : existing.agentConfig;
          const [updatedBot] = await tx
            .update(schema.bots)
            .set({
              ...(input.role ? { role: input.role } : {}),
              ...patch,
              ...(nextConfig ? { agentConfig: nextConfig } : {}),
            })
            .where(eq(schema.bots.id, existing.id))
            .returning();
          return { bot: updatedBot, created: false, updated: true, providerName };
        }
        return { bot: existing, created: false, updated: false, providerName };
      }
    }

    const isPrimary = input.isPrimary === true || (await tx.$count(schema.bots, inTeam)) === 0;
    if (isPrimary) await tx.update(schema.bots).set({ isPrimary: false }).where(and(inTeam, eq(schema.bots.isPrimary, true)));
    let avatar = input.avatar;
    if (!avatar || avatar === 'img:bot-gray') {
      const existingAvatars = (await tx.select({ avatar: schema.bots.avatar }).from(schema.bots).where(inTeam)).map((b) => b.avatar);
      if (!avatar || existingAvatars.includes('img:bot-gray')) {
        avatar = pickDistinctAvatar(existingAvatars, input.name);
      }
    }
    const [bot] = await tx.insert(schema.bots).values({ ...input, ...(avatar ? { avatar } : {}), ...patch, id: newId('bot'), teamId, isPrimary }).returning();
    return { bot, created: true, updated: false, providerName };
  });
  // 管理员设为必装的团队技能，新 Bot 一出生就有
  if (result.created) await import('./skill-install.js').then((m) => m.installRequiredSkills(result.bot.id, teamId)).catch(() => {});
  return result;
}
