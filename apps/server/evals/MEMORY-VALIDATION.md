# Bot memory: implementation and validation

This summary is versioned. Raw requests, model responses, source snapshots and detailed reports are generated under `evals/results/`, which remains gitignored. They are local evaluation artifacts, not prerequisites for running the application.

## Behavior

- Store up to 16,000 characters per memory; reject oversized writes without truncating. Read long bodies by ID.
- Keep stable memory snapshots and replay per-turn recall events without rewriting the original user message. Changed, deleted, expired or untrusted references invalidate derived context.
- Scope personal memories, profiles and episodes by member identity. Keep team sharing explicit. Preserve unattributable legacy rows without automatically injecting them.
- Default to query expansion, keyword retrieval and model reranking (`MEMORY_RETRIEVAL_MODE=expanded`). Vectors are optional and disabled by default. Other modes are `full`, `lexical` and `hybrid`.
- Route memory query expansion and reranking to reviewed, registered low-price models. Prefer the current provider, then other providers in the same team. Unknown or expensive models are not automatic fallbacks.
- Share five-minute failure cooldowns through Redis, expose selection through `GET /api/bots/:id/memory-model`, and record the selected provider/model and token usage. Manual overrides and disabling use `agentConfig.memoryAuxiliaryModel` and `memoryAuxiliaryEnabled`.

Automatic routing uses dated public reference prices, not reseller invoice prices. Only this memory helper path uses the new router; reflection and consolidation retain their existing model resolution.

## Real retrieval comparison

24 frozen synthetic questions, three repetitions, 72 answers per group. Real DeepSeek Flash performed query expansion, reranking and controlled answers. Vectors were computed by real local embedding models. These are not full Bot workflow or long-term production accuracy measurements.

| Path | Correct answers | Median total latency | Estimated remote API cost per group |
| --- | ---: | ---: | ---: |
| Full title catalogue | 63/72 | 1.69 s | $0.03617 |
| Keyword shortlist | 63/72 | 1.50 s | $0.00516 |
| Query expansion + keyword shortlist | 72/72 | 2.38 s | $0.00816 |
| Keyword + Chinese BGE vectors | 66/72 | 1.58 s | $0.01070 |
| Keyword + multilingual MiniLM vectors | 72/72 | 1.54 s | $0.01059 |

The last vector group was a supplementary run. Shared provider caching and execution time can affect cost comparisons. Local embedding hardware/energy costs are excluded from the dollar column. Shortlists include 160-character body previews; the full-catalogue baseline includes titles only. Comparing those paths therefore measures both candidate retrieval and preview changes. Expansion versus keyword-only uses the same preview format.

All groups abstained on 12/12 unanswered questions. The experiment made 780 real remote calls. It demonstrates that vectors are not required for this suite, rather than proving that all real workloads achieve perfect recall.

## Real routing checks

- Pro main model → Flash helper: 3/3 retrieval cases passed.
- OpenAI provider without Flash → Luna helper: 3/3 retrieval cases passed.
- The configured Claude reseller did not support the requested helper reliably. It entered cooldown and fell back to lexical retrieval; two semantic cases remained failures. This is not counted as successful Haiku inference.
- Initial 2.5-second Luna timeouts and a registered-but-rejected mini model are retained in the local reports. Flash keeps a 2.5-second call limit; other automatically resolved helpers allow six seconds per stage.
- Final routing run: 13 real requests; no Pro/Astra/Opus main-model request was made. Disposable databases and the selected empty Redis namespace were cleaned up.

## Verification

79 unit checks passed. The broad service integration run passed 44 checks. A final remote-provider credential guard was then added and the relevant 10 service integration checks passed again. Server typechecking and `git diff --check` passed.

Unit checks, from `apps/server`:

```sh
node --import tsx --import ./test/unit-env.ts --test test/54-memory-index.test.ts test/65-memory-v2.test.ts test/104-memory-p0.test.ts test/105-memory-selector.test.ts test/106-memory-context.test.ts test/109-memory-retrieval.test.ts test/110-memory-auxiliary-policy.test.ts
```

Service integration checks require local PostgreSQL, Redis and Docker; the model in these checks is a local test server:

```sh
node --import tsx --test --test-concurrency=1 --test-timeout=120000 --test-global-setup=test/global-setup.ts test/18-templates.test.ts test/26-learning.test.ts test/35-share-memory.test.ts test/56-memory-files.test.ts test/64-memory-hardening.test.ts test/66-memory-v2-e2e.test.ts test/107-memory-context-e2e.test.ts test/108-memory-owner-e2e.test.ts test/111-memory-auxiliary-e2e.test.ts
```

Paid evaluation scripts are opt-in. `memory-retrieval-live.ts` runs the controlled retrieval comparison through `with-provider.ts`; `memory-local-embedding.py` supplies an evaluation-only embedding endpoint using FastEmbed 0.9.1. `memory-auxiliary-live.ts` exercises configured real providers in a disposable database; its provider IDs must match the local environment. Do not confuse model registration with successful API availability.

## Remaining boundaries

- Automatic catalogue loading is bounded at 1,000 rows.
- Stable snapshot/replay validation primarily covers native model direct chats, not external CLI engines or all group-history transformations.
- Personal recall filtering does not replace application-wide conversation/file access control.
- Forgetting clears derived memory context, not original chat messages, arbitrary files or every historical episode.
- Apply migration `0038_memory_owner.sql` through the repository migration workflow. Existing databases created with `db:push` need their migration state inspected before using the full migrator; do not recreate tables or fabricate migration history.

Detailed chronological notes and local artifact names are in [MEMORY-IMPROVEMENT.md](MEMORY-IMPROVEMENT.md).
