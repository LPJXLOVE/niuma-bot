/** Secondary diagnosis only: replay frozen real selector inputs with Flash output/mode settings. */
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
const arg = (name: string, fallback = '') => process.argv.includes(`--${name}`) ? process.argv[process.argv.indexOf(`--${name}`) + 1] : fallback;
const input = path.resolve(arg('input'));
const source = readdirSync(path.join(input, 'calls')).filter(f => f.endsWith('.json')).sort().map(f => JSON.parse(readFileSync(path.join(input, 'calls', f), 'utf8'))).filter(r => r.category === 'selector').slice(0, 10);
const apiKey = process.env.EVAL_API_KEY;
if (!apiKey || !process.env.EVAL_BASE_URL || source.length !== 10) throw new Error('Need provider environment and ten recorded selector calls');
const out = path.join(input, 'selector-diagnosis'); mkdirSync(out, { recursive: true });
const variants = [
  { id: 'thinking-120', max_tokens: 120 },
  { id: 'thinking-512', max_tokens: 512 },
  { id: 'nonthinking-120', max_tokens: 120, thinking: { type: 'disabled' } },
];
const rows: any[] = [];
writeFileSync(path.join(out, 'protocol.json'), JSON.stringify({ at: new Date().toISOString(), scope: 'JSON/schema validity, budget compliance and latency only; does not measure semantic selection accuracy', samples: source.map(r => r.id), variants, latencyBudgetMs: 2500, providerDocs: 'https://api-docs.deepseek.com/guides/thinking_mode/' }, null, 2));
for (let index = 0; index < source.length; index++) {
  const sample = source[index];
  const order = [...variants.slice(index % variants.length), ...variants.slice(0, index % variants.length)];
  for (const variant of order) {
    const { id, ...settings } = variant;
    const body = { ...sample.request, ...settings, stream: false };
    delete body.max_completion_tokens;
    const start = Date.now();
    const response = await fetch(process.env.EVAL_BASE_URL.replace(/\/+$/, '') + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    const raw = await response.json();
    const elapsedMs = Date.now() - start;
    const text = raw.choices?.[0]?.message?.content ?? '';
    let valid = false, idsValid = false;
    try {
      const parsed = JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] ?? 'null');
      valid = !!parsed && Array.isArray(parsed.memoryIds) && Array.isArray(parsed.episodeIds);
      const prompt = JSON.parse(sample.request.messages.findLast((m: any) => m.role === 'user').content);
      const memoryIds = new Set([...prompt.catalog.matchAll(/^- (mem_[\w]+) /gm)].map((m: any) => m[1]));
      const episodeIds = new Set([...prompt.catalog.matchAll(/^- (ep_[\w]+) /gm)].map((m: any) => m[1]));
      idsValid = valid && parsed.memoryIds.length <= 3 && parsed.episodeIds.length <= 2 && parsed.memoryIds.every((v: unknown) => memoryIds.has(v)) && parsed.episodeIds.every((v: unknown) => episodeIds.has(v));
    } catch {}
    rows.push({ sample: sample.id, variant: id, requestedModel: body.model, returnedModel: raw.model, status: response.status, elapsedMs, validJson: valid, validIds: idsValid, validWithinDeadline: idsValid && elapsedMs <= 2500, finishReason: raw.choices?.[0]?.finish_reason, rawUsage: raw.usage, response: raw });
    writeFileSync(path.join(out, 'results.json'), JSON.stringify(rows, null, 2).replaceAll(apiKey, '[REDACTED]'));
    console.log(`${id} sample ${sample.id}: valid=${idsValid} ${elapsedMs}ms`);
  }
}
const summary = variants.map(v => { const rs = rows.filter(r => r.variant === v.id); const times = rs.map(r => r.elapsedMs).sort((a, b) => a - b); return { variant: v.id, calls: rs.length, validJson: rs.filter(r => r.validJson).length, validIds: rs.filter(r => r.validIds).length, validWithin2500ms: rs.filter(r => r.validWithinDeadline).length, truncated: rs.filter(r => r.finishReason === 'length').length, medianMs: (times[4] + times[5]) / 2, inputTokens: rs.reduce((n, r) => n + (r.rawUsage?.prompt_tokens ?? 0), 0), cachedTokens: rs.reduce((n, r) => n + (r.rawUsage?.prompt_cache_hit_tokens ?? 0), 0), outputTokens: rs.reduce((n, r) => n + (r.rawUsage?.completion_tokens ?? 0), 0) }; });
writeFileSync(path.join(out, 'summary.json'), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
