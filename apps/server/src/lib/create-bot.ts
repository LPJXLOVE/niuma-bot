import { and, asc, eq, sql } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { newId } from './id.js';

type BotInput = Omit<typeof schema.bots.$inferInsert, 'id' | 'teamId' | 'createdAt'>;
type Bot = typeof schema.bots.$inferSelect;

export async function createBot(teamId: string, input: BotInput, fromChat?: {
  providerId: string | null;
  modelId: string | null;
}): Promise<{ bot: Bot; created: boolean }> {
  const result = await db.transaction(async (tx) => {
    // 同一个团队的聊天重试、并行调用和手动创建共用这把事务锁。
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'bot.create:' + teamId}, 0))`);
    const inTeam = eq(schema.bots.teamId, teamId);
    let model: Pick<BotInput, 'providerId' | 'modelId'> = {};
    if (fromChat) {
      const [existing, another] = await tx.select().from(schema.bots)
        .where(and(inTeam, sql`lower(btrim(${schema.bots.name})) = lower(${input.name})`))
        .orderBy(asc(schema.bots.createdAt), asc(schema.bots.id)).limit(2);
      if (another) throw new Error(`已有多个名为「${input.name}」的 Bot，请先用团队名单确认成员，或给新 Bot 换个名字。`);
      if (existing) return { bot: existing, created: false };

      const providers = await tx.select().from(schema.providers).where(eq(schema.providers.teamId, teamId))
        .orderBy(asc(schema.providers.createdAt), asc(schema.providers.id));
      const inherited = fromChat.modelId && providers.find((provider) => provider.id === fromChat.providerId);
      const fallback = providers.find((provider) => provider.models.length);
      model = inherited
        ? { providerId: inherited.id, modelId: fromChat.modelId }
        : { providerId: fallback?.id ?? null, modelId: fallback?.models[0] ?? null };
    }
    const isPrimary = input.isPrimary === true || await tx.$count(schema.bots, inTeam) === 0;
    if (isPrimary) await tx.update(schema.bots).set({ isPrimary: false }).where(and(inTeam, eq(schema.bots.isPrimary, true)));
    const [bot] = await tx.insert(schema.bots).values({ ...input, ...model, id: newId('bot'), teamId, isPrimary }).returning();
    return { bot, created: true };
  });
  // 管理员设为必装的团队技能，新 Bot 一出生就有
  if (result.created) await import('./skill-install.js').then((m) => m.installRequiredSkills(result.bot.id, teamId)).catch(() => {});
  return result;
}
