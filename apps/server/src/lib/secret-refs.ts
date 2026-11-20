import { getSecret, resolveOpRef } from './vault.js';

const REF = /\{\{secret:([A-Z][A-Z0-9_]{1,63})\}\}/g;
const OP_INLINE_REF = /\{\{(op:\/\/[^/\s{}]+\/[^/\s{}]+(?:\/[^/\s{}]+)+)\}\}/g;

/** 值里是否带有保险箱引用或 1Password 引用 */
export const hasSecretRef = (v: string) => new RegExp(REF.source).test(v) || new RegExp(OP_INLINE_REF.source).test(v);

/** 把 {{secret:NAME}} 和 {{op://vault/item/field}} 换成真实值；找不到就报错 */
export async function resolveSecretRefs(teamId: string, record?: Record<string, string> | null): Promise<Record<string, string> | undefined> {
  if (!record) return undefined;
  const out: Record<string, string> = {};
  const cache = new Map<string, string>();
  for (const [k, v] of Object.entries(record)) {
    let text = String(v);
    for (const name of new Set([...text.matchAll(REF)].map((m) => m[1]))) {
      if (!cache.has(`sec:${name}`)) {
        const s = await getSecret(teamId, name);
        if (!s) throw new Error(`保险箱里没有 ${name}`);
        cache.set(`sec:${name}`, s.value.value ?? s.value.password ?? '');
      }
    }
    text = text.replace(REF, (_, name) => cache.get(`sec:${name}`) ?? '');
    for (const opRef of new Set([...text.matchAll(OP_INLINE_REF)].map((m) => m[1]))) {
      if (!cache.has(`op:${opRef}`)) {
        cache.set(`op:${opRef}`, await resolveOpRef(opRef));
      }
    }
    text = text.replace(OP_INLINE_REF, (_, opRef) => cache.get(`op:${opRef}`) ?? '');
    out[k] = text;
  }
  return out;
}
