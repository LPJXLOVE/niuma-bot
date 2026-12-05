import { cosineSimilarity, isActive, searchMemories, type MemoryRow } from './memory.js';

export const RETRIEVAL_MODES = ['full', 'lexical', 'expanded', 'hybrid'] as const;
export type RetrievalMode = typeof RETRIEVAL_MODES[number];
export const SHORTLIST_SIZE = 40;
export function retrievalMode(value = process.env.MEMORY_RETRIEVAL_MODE ?? 'expanded'): RetrievalMode {
  return RETRIEVAL_MODES.includes(value as RetrievalMode) ? value as RetrievalMode : 'full';
}

/** Rank fusion keeps independently useful keyword and semantic hits. No scores need calibration. */
export function fuseRanks<T extends { id: string }>(lists: T[][], limit: number): T[] {
  const scores = new Map<string, { row: T; score: number }>();
  for (const list of lists) {
    const seen = new Set<string>();
    list.forEach((row, rank) => {
      if (seen.has(row.id)) return;
      seen.add(row.id);
      const old = scores.get(row.id) ?? { row, score: 0 };
      old.score += 1 / (60 + rank + 1);
      scores.set(row.id, old);
    });
  }
  return [...scores.values()].sort((a, b) => b.score - a.score).slice(0, limit).map(v => v.row);
}

/** Caller supplies only authorized rows. Inactive facts are filtered again before any ranking. */
export function shortlistMemories<T extends MemoryRow>(rows: T[], queries: string[], mode: Exclude<RetrievalMode, 'full'>, queryEmbedding?: number[] | null, limit = SHORTLIST_SIZE): T[] {
  const active = rows.filter(m => isActive(m));
  const lexical = queries.map(query => searchMemories(active, query, limit));
  if (mode !== 'hybrid' || !queryEmbedding?.length) return fuseRanks(lexical, limit);
  const semantic = active.map(row => ({ row, score: row.embedding?.length === queryEmbedding.length ? cosineSimilarity(queryEmbedding, row.embedding) : -1 }))
    .filter(v => Number.isFinite(v.score) && v.score >= 0.28)
    .sort((a, b) => b.score - a.score).slice(0, limit).map(v => v.row);
  return fuseRanks([...lexical, semantic], limit);
}

/** Treat model output as query data, never IDs, facts, or executable instructions. */
export function parseExpandedQueries(text: string): string[] {
  try {
    const data = JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] ?? 'null');
    return Array.isArray(data?.queries) ? [...new Set<string>(data.queries.filter((q: unknown): q is string => typeof q === 'string' && q.trim().length > 0).map((q: string) => q.trim().slice(0, 120)))].slice(0, 3) : [];
  } catch { return []; }
}
