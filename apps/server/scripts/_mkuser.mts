import { db, schema, pool } from '../src/db/index.js';
import { hashPassword } from '../src/lib/auth.js';
import { eq } from 'drizzle-orm';
const [cmd, email, pw] = process.argv.slice(2);
if (cmd === 'add') await db.insert(schema.users).values({ id: 'usr_devtest', email, passwordHash: await hashPassword(pw), role: 'owner' }).onConflictDoNothing();
else await db.delete(schema.users).where(eq(schema.users.id, 'usr_devtest'));
await pool.end();
