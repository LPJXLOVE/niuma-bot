/** Compare the real old injector with the new replay path. Structural evidence only: no token/cache/billing claims. */
import { mkdirSync, writeFileSync } from 'node:fs';
import type { ModelMessage } from 'ai';
import { attachMemoryContext, deduplicateMemoryContext, makeMemoryContext, memorySnapshot, replayMemoryContexts } from '../src/lib/memory-context.js';
import { injectRecalledContext, renderRecalledContext } from '../src/lib/memory-selector.js';
import type { MemoryRow } from '../src/lib/memory.js';

const row: MemoryRow = { id: 'mem_report', kind: 'feedback', content: '报表金额使用万元，保留一位小数', trust: 'trusted' };
const note = renderRecalledContext([row], []);
const rounds = 10;
const history: ModelMessage[] = [], saved: ModelMessage[] = [];
const oldRequests: ModelMessage[][] = [], newRequests: ModelMessage[][] = [];
for (let i = 0; i < rounds; i++) {
  const user: ModelMessage = { role: 'user', content: `第 ${i + 1} 次报表，按约定处理金额` };
  history.push(user);
  saved.push(user);
  oldRequests.push(injectRecalledContext(history.slice(), note));
  const event = deduplicateMemoryContext(makeMemoryContext(new Date(Date.UTC(2026, 11, 4, 12, i)), note, [row]), saved, 'bot_a', [row]);
  event.snapshot = memorySnapshot(saved, 'bot_a', [row], [], []);
  const attached = attachMemoryContext(saved, 'bot_a', event);
  saved.splice(0, saved.length, ...attached);
  newRequests.push(replayMemoryContexts(saved, 'bot_a', [row]));
  const answer: ModelMessage = { role: 'assistant', content: '按万元输出。' };
  history.push(answer);
  saved.push(answer);
}
function score(requests: ModelMessage[][]) {
  let preserved = 0;
  for (let i = 1; i < requests.length; i++) {
    if (JSON.stringify(requests[i].slice(0, requests[i - 1].length)) === JSON.stringify(requests[i - 1])) preserved++;
  }
  return { fullPreviousMessagePrefixesPreserved: preserved, transitions: requests.length - 1, finalSerializedBytes: Buffer.byteLength(JSON.stringify(requests.at(-1))) };
}
const report = { scope: 'Deterministic conversation-message replay; excludes tools, dynamic system extras, real model answers, actual provider cache and pricing', rounds, before: score(oldRequests), after: score(newRequests), tradeoff: 'Appending recall events increases retained context size; real total cost and latency remain unmeasured.' };
mkdirSync('evals/results', { recursive: true });
writeFileSync('evals/results/memory-cache-replay.json', JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
