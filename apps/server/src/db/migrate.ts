import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { db } from './index.js';

const here = path.dirname(fileURLToPath(import.meta.url));

/** 生产环境启动时执行数据库迁移（迁移文件在 apps/server/drizzle，由 npm run db:generate 生成） */
export async function runMigrations() {
  await migrate(db, { migrationsFolder: path.resolve(here, '../../drizzle') });
  console.log('[db] migrations applied');
}
