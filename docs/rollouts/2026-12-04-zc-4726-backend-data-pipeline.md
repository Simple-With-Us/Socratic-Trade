# 2026-12-04 — ZC ST-4726: audit wave, data and LLM pipeline fixes (BD-01..BD-11)

## Context & Objective

The owner-approved app-wide audit wave (Linear ST-4723) produced a backend-data findings report
(`reports/backend-data.md`, findings BD-01..BD-11).  This lane implements all eleven findings for
ST-4726, one commit per finding, with tests that fail without each behavior change.  The
coordinator reviews, squashes and opens the PR; nothing is pushed from this lane.

## Changes Made

- **BD-01** `7b3ee8fc3` + companion `b8c7cc741`: `rerankMatches` (`src/lib/vector-db.ts`) takes the
  caller's `AbortSignal` and bounds each HTTP attempt with `createEmbedAttemptAbort` at
  `RAG_QUERY_IO_DEADLINE_MS` (15 s); an aborted caller gets the fused order or its own reason, and a
  provider timeout ends the loop (no retry).  The companion files a rerank provider timeout through
  the ST-4607/ST-4673 soft-timeout path (`alertRagConnectionFailure` + `withRagApiHealth`) instead
  of paging it as a hard connection failure.  Tests: 4 deadline/abort cases in
  `test/vector-db-retrieval.test.ts`, 1 classification case in
  `test/rag-ingest-embed-timeout-classification.test.ts`.
- **BD-02** `6695adc49`: `sumLedgerUsage` (`src/lib/llm-budget.ts`) passes `userId` into
  `getLlmUsageSummary` and the new `userId` option of `getRagUsageSummary` (`src/lib/rag-metering.ts`)
  instead of filtering every user's day in JavaScript.  No schema change, no new index; the existing
  `(user_id, created_at)` indexes answer the narrowed reads.  Tests: two-user same-day sum case and
  a captured `EXPLAIN QUERY PLAN` pinning both user indexes in
  `test/llm-budget-enforcement.test.ts`, plus a `userId`-option case in `test/rag-metering.test.ts`.
- **BD-03** `271cd80f5`: provider error bodies are scrubbed (`scrubProviderErrorText`) and cut at
  construction — 300 chars at the embed/rerank HTTP sites (`summarizeProviderBody`), 500 chars for
  everything `withRagApiHealth`/`alertRagConnectionFailure` store, alert or push
  (`ragErrorTextForHealth`), and the vix-fred lane's thrown error is scrubbed before logging
  (`src/lib/macro.ts`).  The `Embedding|Rerank API failed ...: <status>` shape survives for the
  failure classifiers.  Tests: 3 bounded/scrubbed cases (row size, key redaction, one pattern per
  failure class, classifier compatibility, push content) in
  `test/rag-ingest-embed-timeout-classification.test.ts`; 1 vix-fred redaction case in
  `test/macro-live-vix.test.ts`.
- **BD-04** `331608228`: `fetchMacroData` single-flights per cache scope, `fetchLiveVix` per module
  (`src/lib/macro.ts`); a complete FRED suite still caches 24 h, a partial suite 15 min, an
  all-failed snapshot 5 min, a null live-VIX 60 s.  `clearMacroCacheForTests` also clears the
  in-flight state.  Tests: 3 snapshot cases in `test/cache-provenance.test.ts` (ten concurrent
  misses = one refresh; all-failed recovery within minutes; partial refetch after 16 min) and 2
  live-VIX cases in `test/macro-live-vix.test.ts` (60 s null TTL; ten concurrent misses = one
  cascade).  All five fail against the previous caching.
- **BD-05** `4c34ff4d5`: the per-cache-active-call `audit("llm_cache_usage", ...)` block
  (`src/lib/llm-usage.ts`) is removed; the `"llm_cache_usage"` kind stays in the activity
  feed's `OPS_AUDIT_KINDS` (`src/lib/dashboard-feed.ts`) so the retained historical rows stay
  excluded from the decisions window; cache tokens persist in the migration-99 `llm_usage`
  columns.  Test: cache-active `recordLlmUsage` writes the columns and zero `llm_cache_usage` audit
  rows (`test/llm-usage-per-account.test.ts`).
- **BD-06** `4ba5e08db`: six fetch sites keep their abort budget over the body read via a trailing
  `finally { clearTimeout(timeout) }`: `src/lib/market-signals/cftc.ts`, `massive-s3.ts`, `cboe.ts`,
  `famafrench.ts`, and both `src/lib/macro.ts` sites (the VIX lane's `parse(res)` moved inside the
  try, and `fetchFredSeries`).  Tests: 6 stalled-body cases (headers resolve, body errors only on
  abort) in `test/cboe-vol-stats.test.ts`, `test/market-signals.test.ts`,
  `test/massive-s3-timeout.test.ts` (new) and `test/macro-live-vix.test.ts`; each hangs to the suite
  timeout without the change.
- **BD-07** `9e47e819e`: `getStreamedHeadlines` deletes a stale entry and `recordStreamedArticle`
  caps the news-store map at 500 entries by oldest `updatedAt`
  (`src/lib/streams/news-store.ts`); both massive caches delete an expired entry on the stale hit
  and a `massiveCacheSizeForTests` seam exposes the counts (`src/lib/market-signals/massive.ts`).
  Tests: 2 eviction cases in `test/news-store.test.ts`, 4 in `test/massive-cache-eviction.test.ts`
  (new; the two failed-refresh cases isolate the deletion from a plain overwrite).
- **BD-08** `0de19765d`: thirteen zero-caller exports deleted after a repo-wide word search:
  `certifyForwardResolution` (`src/lib/backtest.ts`), `getChatTurn`
  (`src/lib/chat/turn-registry.ts`), `fetchRoicFinancials` (`src/lib/web-sources/roic-financials.ts`),
  `getLocalArtifactPath` (`src/lib/web-sources/sec-filings.ts`), `estimateProseTokens`
  (`src/lib/web-sources/sec-parser.ts`), `form4ReadPaths`/`thirteenFReadPaths`/`arkReadPaths`/
  `ensureCorpusKindDir` (`src/lib/rag/corpus-layout.ts`), `embedByteTokenEstimate`
  (`src/lib/rag/embed-request-pack.ts`), `chunkDocumentForLocalComplete`
  (`src/lib/rag/processed-corpus-write.ts`), `clearDocumentEmbeddingCacheForTest`
  (`src/lib/vector-db.ts`), `clearFtsRowsCacheForTests` (`src/lib/rag/sec-ingest-worker.ts`), with
  the two newly-orphaned imports dropped.  Kept deliberately: `isPointInTimeForwardExit`
  (test-referenced), the three Alpaca `stop*` functions and the roic data-catalog row (owner
  decisions).  Suites: backtest, roic-financials, embed-request-pack, sec-parser, corpus-layout.
- **BD-09** `bc6748467`: the per-candidate/per-element regex compilation is hoisted in
  `src/lib/learned-context/classify.ts` (cue-numeric patterns, per-subject boundary matchers,
  risk-intent and ambiguous-directional pattern lists) and `src/lib/web-sources/sec-parser.ts`
  (`isHiddenStyle` zero-value matchers).  Suites `test/learned-context.test.ts` and
  `test/sec-parser.test.ts` pass unchanged.
- **BD-10** `729bd7821`: `src/lib/rag/run-budget.ts` and `src/lib/rag-metering.ts` header comments
  corrected to the actual default ON (owner enablement 2026-07-24).  Comment-only.
- **BD-11** `73522b784`: the duplicated degraded-retrieval fallback + status row in the
  `src/lib/strategy.ts` retrieval loop is one local helper pair
  (`degradedFallbackChunks`/`recordDegradedRetrievalStatus`) serving both the run-level breaker and
  the per-call deadline.  Suites: strategy-rag-timeout-skip, strategy-rag-quickwins-wiring,
  rag-retrieval-deadline, strategy-prompt-wiring-counterfactuals.

## Decisions & Trade-offs

- BD-01 values: per-attempt budget `RAG_QUERY_IO_DEADLINE_MS` (15 s) as the report prescribes; a
  provider timeout is not retried (`isTransientNetworkError` is false for TimeoutError), so the
  worst case without a caller signal is one 15 s attempt.
- BD-01 companion (second commit): adding a real deadline means a slow reranker reaches the generic
  alert path; without the companion it would page hard, against the ST-4607/ST-4673 precedent the
  report cites.  Flagged to the coordinator as a paging-policy extension that can be dropped
  independently.
- BD-03 values: 300 body chars at construction, 500 chars for health/alert text (report: "about
  300"/"about 500").  Scrubbing runs before the cut so a key split by the limit is still redacted
  whole; the status stays recognizable to `classifyEmbedFailure`, `isTransientNetworkErrorText` and
  `db-health`.
- BD-04 values: 15 min partial / 5 min all-failed / 60 s null VIX (report's "about" values);
  `expiresAtRespectingMarketClose` can still extend a short TTL across a weekend closure by design.
  The report's optional M2SL single-fetch change was skipped (smallest correct diff).
- BD-07 massive eviction is unobservable through refetch alone (a stale entry is overwritten
  anyway), so the eviction tests use a failed refresh plus a `massiveCacheSizeForTests` seam to
  distinguish deletion from overwrite.
- BD-08 followed the task's stricter rule: test-referenced functions (`isPointInTimeForwardExit`,
  roic parse helpers) were kept and are listed here; the owner-ruled areas were untouched.
- BD-11 is insertion-only around the existing branch; no decision order, phase logic or prompt
  content changed.

## Verification State

Per finding (exact commands, all from the lane root):

- `npx tsc --noEmit` — exit 0 after every finding.
- `npx eslint <changed files>` — 0 errors; the only warnings are the files' pre-existing
  grandfathered backlog (counts verified equal against HEAD before/after where the file was
  touched: vector-db.ts, strategy.ts, macro.ts, the four market-signals files).
- `npx vitest run` on the per-finding suites listed above — all green, and each behavior-level
  test set was re-run against the pre-change source to confirm it fails there.
- `test/copy-rules-lint.test.ts` and `node scripts/copy-rules-lint.mjs --dir <touched dirs>` — no
  new violations from this branch (pre-existing backlog unchanged).
- `npm run build` and the full suite were NOT run, per the worker rules (65-minute suite; build
  belongs to CI).

## Next Steps & Blockers

- Coordinator: review, squash and open the PR; consider dropping the BD-01 companion commit if the
  paging classification is not wanted in this wave.
- Owner-adjacent follow-ups left open by the report (not this lane's scope): a canonical
  `api_health_error_patterns` fingerprint or cap (retention design), wiring or deleting the three
  Alpaca stream `stop*` functions, and the roic-financials catalog row.
- Recommended follow-up inside scope but not required by any finding: `usedPineconeWriteUnitsLast24h`
  (`src/lib/vector-db.ts`) still filters `getRagUsageSummary` output in JavaScript per candidate; it
  could take the same `userId` pushdown as BD-02.

## Zero-Code Findings

None — every finding produced a code change.

## Review Round — Kody findings on PR #5556 (2026-12-05)

Three review findings on the PR head were fixed in three commits (branch pushed at
`c3bd5f3f664678a8d2229719e4378bb5ef39f337`):

- `f64e2a9b8` — budget BEFORE eviction (the real one): the BD-07 stale-entry eviction ran before
  `reserveMassiveRestCall`, so a caller arriving with the REST budget exhausted deleted the expired
  entry and lost the stale data the budget-exhausted fallback is supposed to serve —
  `fetchMassiveNews` returned `[]` permanently.   Both massive caches now check the budget
  first: budget-refused callers keep getting the stale headlines and the expired grouped-bars
  entry survives a refused refresh; the stale data is dropped only once a refresh can proceed.  
  Two budget-exhaustion cases were added to `test/massive-cache-eviction.test.ts`, both failing
  against the previous ordering.
- `adc5baf82` — `groupedBarsCache` is pinned on globalThis
  (`__massiveGroupedBarsCache`, resolve-or-create) like the repo's other shared caches, so
  duplicate Next.js bundle copies of the module cannot hold separate stale entries.
- `c3bd5f3f6` — `src/lib/macro.ts` gains `import "server-only";`.   The import graph shows the
  module is provably server-side: all seven direct importers are server lib modules (two of them
  type-only), the only `app/` import is the type-only `MacroData` import in
  `app/dashboard-types.ts` that the build erases, and the module imports `./db` (better-sqlite3),
  so any client bundle containing it would fail the build that is green on every PR.

Gate on the pushed head: `npx tsc --noEmit` exit 0, `npx eslint` 0 errors (pre-existing warnings
only), and 79 targeted tests green across the massive and macro suites
(`test/massive-cache-eviction.test.ts`, `test/cache-provenance.test.ts`,
`test/macro-live-vix.test.ts`, `test/macro-indicators-treasury-sourcing.test.ts`,
`test/usage-compliance-classifier.test.ts`).   STATUS.md needed no change: its entry says the
massive caches drop expired entries without claiming an ordering, which the reorder preserves.
