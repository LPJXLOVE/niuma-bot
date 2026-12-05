import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fuseRanks, parseExpandedQueries, retrievalMode, shortlistMemories } from '../src/lib/memory-retrieval.js';
import { selectRelevantContext } from '../src/lib/memory-selector.js';
import type { MemoryRow } from '../src/lib/memory.js';

describe('bounded memory candidate retrieval', () => {
  const finance: MemoryRow = { id: 'mem_finance', title: '费用报销', content: '单据收件人为刘芳', embedding: [1, 0] };
  const unrelated: MemoryRow = { id: 'mem_other', title: '天气预报', content: '今天晴朗', embedding: [0, 1] };
  it('keeps semantic candidates without lexical overlap, and filters inactive and incompatible vectors', () => {
    const rows = [unrelated, finance, { ...finance, id: 'pending', trust: 'pending' }, { ...finance, id: 'expired', expiresAt: '2000-01-01' }, { ...unrelated, id: 'wrong_dimensions', embedding: [1] }];
    assert.deepEqual(shortlistMemories(rows, ['发票'], 'lexical'), []);
    assert.deepEqual(shortlistMemories(rows, ['发票'], 'hybrid', [1, 0]).map(m => m.id), ['mem_finance']);
    assert.deepEqual(shortlistMemories(rows, ['发票'], 'hybrid', null), []);
  });
  it('fuses query ranks without duplicate IDs or arbitrary recency filler', () => {
    assert.deepEqual(fuseRanks([[finance, finance, unrelated], [unrelated]], 2).map(m => m.id), ['mem_other', 'mem_finance']);
    assert.deepEqual(shortlistMemories([finance, unrelated], ['报销', '收件人'], 'expanded').map(m => m.id), ['mem_finance']);
  });
  it('bounds and validates rewritten queries, defaulting unknown configuration to the verified full mode', () => {
    assert.deepEqual(parseExpandedQueries('bad JSON'), []);
    assert.deepEqual(parseExpandedQueries('{"queries":["报销","报销",null,"费用","发票","其他"]}'), ['报销', '费用', '发票']);
    assert.equal(parseExpandedQueries(JSON.stringify({ queries: ['长'.repeat(500)] }))[0].length, 120);
    assert.equal(retrievalMode('unrecognized'), 'full');
    assert.equal(retrievalMode('expanded'), 'expanded');
  });
  it('rewrites only the query, then reranks whitelisted authorized candidates with body previews', async () => {
    let expansionCalls = 0, selectorCalls = 0;
    const rows = [...Array.from({ length: 100 }, (_, i) => ({ ...unrelated, id: `mem_${i}` })), finance];
    const result = await selectRelevantContext({ retrievalMode: 'expanded', query: '手头一摞发票怎么办', overflowMemories: rows, episodes: [],
      executeExpansion: async request => { expansionCalls++; assert.equal(request.maxOutputTokens, 256); return { text: '{"queries":["费用报销"]}' }; },
      executeSelector: async request => { selectorCalls++; const catalog = JSON.parse(request.prompt).catalog; assert.match(catalog, /刘芳/); assert.equal(catalog.split('\n').filter((s: string) => s.startsWith('- mem_')).length, 1); return { text: '{"memoryIds":["outside","mem_finance"],"episodeIds":[]}' }; },
    });
    assert.equal(expansionCalls, 1); assert.equal(selectorCalls, 1);
    assert.deepEqual(result.memories.map(m => m.id), ['mem_finance']);
  });
  it('uses query rewriting by default without enabling embeddings', async () => {
    const saved = process.env.MEMORY_RETRIEVAL_MODE;
    delete process.env.MEMORY_RETRIEVAL_MODE;
    try {
      let expanded = false;
      assert.equal(retrievalMode(), 'expanded');
      const result = await selectRelevantContext({ query: '出差的发票怎么办', overflowMemories: [finance], episodes: [],
        executeExpansion: async () => { expanded = true; return { text: '{"queries":["费用报销"]}' }; },
        executeSelector: async () => ({ text: '{"memoryIds":["mem_finance"],"episodeIds":[]}' }),
      });
      assert.equal(expanded, true); assert.deepEqual(result.memories, [finance]);
    } finally { if (saved === undefined) delete process.env.MEMORY_RETRIEVAL_MODE; else process.env.MEMORY_RETRIEVAL_MODE = saved; }
  });
  it('does not call Flash when keyword retrieval has no candidates', async () => {
    const result = await selectRelevantContext({ retrievalMode: 'lexical', query: '发票应该怎么办', overflowMemories: [unrelated], episodes: [], executeSelector: async () => { throw new Error('must not call'); } });
    assert.deepEqual(result.memories, []); assert.equal(result.usedFallback, false);
  });
  it('fails back to lexical evidence if rewriting fails; model errors do not inject semantic neighbors', async () => {
    const rows = [finance, unrelated];
    const rewriteFailure = await selectRelevantContext({ retrievalMode: 'expanded', query: '费用报销找谁', overflowMemories: rows, episodes: [], executeExpansion: async () => { throw new Error('offline'); }, executeSelector: async () => ({ text: '{"memoryIds":["mem_finance"],"episodeIds":[]}' }) });
    assert.deepEqual(rewriteFailure.memories, [finance]);
    const selectorFailure = await selectRelevantContext({ retrievalMode: 'hybrid', query: '出行票据怎么办', overflowMemories: rows, episodes: [], queryEmbedding: [1, 0], executeSelector: async () => { throw new Error('offline'); } });
    assert.deepEqual(selectorFailure.memories, []); assert.equal(selectorFailure.usedFallback, true);
  });
});
