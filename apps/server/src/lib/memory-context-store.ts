import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';

/** Forget removes derived recall/snapshot copies, not the user's original words or unrelated chat history. */
export async function purgeMemoryContextReferences(id: string) {
  await db.execute(sql`
    update messages set content = jsonb_set(content, '{memoryContexts}', (
      select coalesce(jsonb_object_agg(e.key,
        case when exists (select 1 from jsonb_array_elements(coalesce(e.value->'references', '[]'::jsonb)) r where r->>'id' = ${id})
          or coalesce(e.value->'snapshot'->'memoryIds', '[]'::jsonb) ? ${id}
        then jsonb_set(jsonb_set(e.value - 'snapshot', '{note}', '""'::jsonb), '{references}', '[]'::jsonb)
        else e.value end), '{}'::jsonb)
      from jsonb_each(content->'memoryContexts') e
    )) where jsonb_typeof(content->'memoryContexts') = 'object'
      and exists (
        select 1 from jsonb_each(content->'memoryContexts') e
        where exists (select 1 from jsonb_array_elements(coalesce(e.value->'references', '[]'::jsonb)) r where r->>'id' = ${id})
          or coalesce(e.value->'snapshot'->'memoryIds', '[]'::jsonb) ? ${id}
      )
  `);
}
