# ST-4682 — the OD-6 corpus re-embed, scoped to the account's universe

## 1. Context & Objective

ST-4682's live re-embed measured out as a multi-week job (63 documents in 91 seconds, one provider call per chunk, so 2,011,644 coverable rows is about 34 days of continuous running), and its recommendation was to narrow the campaign rather than run all of it.  The runner could already filter candidates by symbol, and the July corpus CLI (scripts/reindex-all.ts --ticker) could scope a run to a single ticker, but the OD-6 drain driver — the one this campaign runs through, with the bounded row and token budget — could not ask for a scope, so a narrowed campaign had no way to start.  This change gives the script a symbol scope.

## 2. Changes Made

- `src/lib/rag/embed-rev-backfill.ts`: new `parseEmbedRevSymbolScope(raw)` — a CSV of symbols into unique uppercase tickers, empty for an unset scope; and new `planEmbedRevScope(...)`, the tested statement of what a scoped run does to the corpus cursor and what an invocation's caps have to cover.
- `scripts/backfill-embed-rev.ts`: reads `BACKFILL_EMBED_REV_SYMBOLS`, measures the scope with a scoped dry run over the docTypes that honour the symbol filter, passes the same docTypes to the corpus re-embed, prints the scope's semantics on every run, refuses an execute whose row and token caps cannot cover the scope in one invocation, and decides its exit code from the SCOPE's completion rather than the whole corpus's.
- `test/embed-rev-backfill.test.ts`: cases for the parser (CSV, case, duplicates, blanks, unset) and for the scope plan (the semantics, the required caps, the refusal, and the docTypes whose watermark a scoped run does advance).
- `docs/rollouts/2026-12-02-zc-od6-universe-scope.md`: this note.

## 3. Decisions & Trade-offs

- The scope is a SYMBOL list, not a date bound.  Measured on the production corpus: the SEC filing corpus holds 2,569,083 chunks across 764 issuers, and 2,559,273 of those chunks (99.6%) have no row in `sec_filings` at all, so a `filed_at` bound cannot select a slice of this corpus.  The issuer is the only value signal the data carries.  A scoped run's completion is judged by the candidates it VISITED (embedded plus reused), not by the pre-run embed count: the pre-run count can be stale (a filing committed after the measurement) and cannot tell a scope that was already in the embedding space from one that was genuinely embedded.  Superseded on 2026-12-04: the verdict is the rows COVERED once (the furthest scan of each docType, never the slices' totals, because every slice rescans the scope), see `docs/rollouts/2026-12-03-zc-od6-scope-receipt.md` under "A false COMPLETE (2026-12-04)".
- The account's universe is the scope: the six symbols it holds (CVX, DIS, EOG, MDT, VZ, XEL) and the two it watches (SPCX, XOM) are 18,463 chunks, 0.72% of the corpus.  That is the slice whose retrieval the account can feel.
- A scoped run over the symbol-honoring docTypes is a STATELESS top-up, not a watermark reset.  Under a symbol filter those docTypes neither read nor write the per-docType watermark (`isScopedPersist` in `src/lib/rag/corpus-reembed.ts`), so a later full-corpus run resumes from its own cursor and needs no watermark cleared.  The exception is `experience-memory`, which ignores the symbol filter (it scans every connected account of every user) and therefore keeps its own cursor even under a scope.  A scoped campaign runs the symbol-honoring docTypes only, so it advances no watermark at all and visits exactly the rows the scope asked about.  One row of slack is added to the required caps, because live ingestion commits filings continuously: without it a filing committed while the run starts would leave the scope one candidate short and the campaign would report INCOMPLETE, costing the operator the whole scope again.
- The daily embed cap is untouched BY THE CODE, but the campaign's text budget is a rolling 24-hour window, and the last recorded measurement had about 243,000 of the 250,000 daily texts spent — roughly 6,900 of headroom, LESS than the scope's 18,463.  Off hours do not create headroom in a rolling window.  So the scoped campaign needs either a raised cap (Admin > Operations > RAG_INGEST_MAX_TEXTS_PER_DAY) or a window that has rolled, and the script now measures the window's headroom before it spends anything and refuses a scope that does not fit.  The spend itself is about $0.03 of embedding.

## 4. Verification State

- `npx vitest run test/embed-rev-backfill.test.ts` — 22 tests passed.
- `npx tsc --noEmit` — clean.
- `npx eslint src/lib/rag/embed-rev-backfill.ts scripts/backfill-embed-rev.ts test/embed-rev-backfill.test.ts` — 0 errors.

## 5. Next Steps & Blockers

- Run the scoped campaign against production (off hours) and take the receipts: coverage of the account's universe, the measured rate, and what is left for the other 756 issuers.  The row and token caps have to cover the scope in one invocation, and the script prints the numbers its scope measurement produced.
- The remaining corpus (2,550,620 chunks) is the owner's next scope decision; it is about 34 days of provider time at the measured rate, and the batching of provider calls is the only change that would make it shorter.

## 6. Zero-Code Findings

- 99.6% of the SEC filing corpus has no filing-date row, so "the filings that carry the most retrieval value" cannot be selected by date.  Any campaign scope for this corpus has to be an issuer scope.
- The corpus holds 764 issuers for one account that holds eight.  The bulk of the corpus is text the account cannot ask about, which is what makes a narrow scope the right shape rather than a compromise.
- A symbol-scoped corpus re-embed is a stateless top-up BY DESIGN for the docTypes that honour the symbol filter (a scoped watermark would skip the symbols the scan never visited), so a scope can never double as a resumable campaign cursor: the same scope has to be re-covered from its head on every invocation, and only the embed path's committed-receipt reuse keeps that from re-embedding.  A scoped campaign therefore has to be sized to fit one invocation.  The docType that ignores the symbol filter (`experience-memory`) is the one exception that both visits unfiltered rows and keeps its own cursor, so a scoped campaign excludes it.
