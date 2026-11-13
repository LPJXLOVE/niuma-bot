import { eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';

export async function getSetting<T>(key: string): Promise<T | null> {
  const [row] = await db.select().from(schema.settings).where(eq(schema.settings.key, key));
  return (row?.value as T) ?? null;
}

export async function setSetting(key: string, value: unknown) {
  await db
    .insert(schema.settings)
    .values({ key, value: value as any })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value: value as any, updatedAt: new Date() } });
}

export const deleteSetting = (key: string) => db.delete(schema.settings).where(eq(schema.settings.key, key));
