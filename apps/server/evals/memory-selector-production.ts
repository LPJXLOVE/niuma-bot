/** Replay frozen selector inputs through the production function AND the real SDK. */
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { selectRelevantContext } from '../src/lib/memory-selector.js';
const arg = (key: string) => process.argv[process.argv.indexOf(`--${key}`) + 1];
const input = path.resolve(arg('input'));
const key = process.env.EVAL_API_KEY!;
if (!key || !process.env.EVAL_BASE_URL) throw new Error('Run with with-provider.ts');
const out = path.resolve('evals/results', `memory-selector-production-${new Date().toISOString().replace(/[:.]/g, '-')}`);
mkdirSync(out, { recursive: true });
const source = readdirSync(path.join(input, 'calls')).sort().map(f => JSON.parse(readFileSync(path.join(input, 'calls', f), 'utf8'))).filter(r => r.category === 'selector').slice(0, 10);
const calls: any[] = [];
const model = createOpenAICompatible({ name: 'Flash selector SDK', baseURL: process.env.EVAL_BASE_URL, apiKey: key, includeUsage: true,
  fetch: async (url, init) => {
    const row: any = { request: JSON.parse(String(init?.body)), start: Date.now() }; calls.push(row);
    const res = await fetch(url, init); row.status = res.status;
    row.response = await res.clone().json(); row.elapsedMs = Date.now() - row.start;
    return res;
  },
})(process.env.EVAL_MODEL ?? 'deepseek-flash');
const results = [];
for (const sample of source) {
  const prompt = JSON.parse(sample.request.messages.findLast((m: any) => m.role === 'user').content);
  const memories = [...prompt.catalog.matchAll(/^- (mem_\w+) \[([^\]]+)\] (.*)$/gm)].map((m: any) => ({ id: m[1], kind: m[2], title: m[3], content: m[3] }));
  const episodes = [...prompt.catalog.matchAll(/^- (ep_\w+) \(([^)]+)\) (.*?)：(.*)$/gm)].map((m: any) => ({ id: m[1], conversationId: `conv-${m[1]}`, updatedAt: m[2], title: m[3], summary: m[4] }));
  const start = Date.now();
  const result = await selectRelevantContext({ model, query: prompt.query, recentContext: prompt.recentContext, overflowMemories: memories, episodes });
  results.push({ sampleId: sample.id, elapsedMs: Date.now() - start, usedFallback: result.usedFallback, memoryIds: result.memories.map(m => m.id), episodeIds: result.episodes.map(e => e.id) });
  writeFileSync(path.join(out, 'results.json'), JSON.stringify({ scope: 'SDK settings, schema/ID validity and timeout handling only; not semantic accuracy', results, calls }, null, 2).replaceAll(key, '[REDACTED]'));
  console.log(`sample ${sample.id}: fallback=${result.usedFallback} ${Date.now() - start}ms`);
}
console.log(JSON.stringify({ out, calls: calls.length, withoutFallback: results.filter(r => !r.usedFallback).length, thinkingDisabled: calls.filter(c => c.request.thinking?.type === 'disabled').length, returnedModels: [...new Set(calls.map(c => c.response?.model))] }));
