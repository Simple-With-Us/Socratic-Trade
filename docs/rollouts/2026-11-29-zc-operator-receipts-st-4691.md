# 2026-11-29 [ZC:   RR.3.S] ST-4691: OD-6 / OD-7 operator runs made runnable against the live database

Parent: ST-4668 (AG roadmap takeover).  Related: ST-4682 (OD-6 embed-revision backfill), ST-4683 (OD-7 index prune).  Linear: ST-4691.

## 1. Context & Objective

Jay approved the OD-6 and OD-7 recommendations on 2026-11-24, each with a receipted operator run to perform in production after the code merged.  Both code PRs had merged (#5483 on 2026-11-25, #5489 on 2026-11-28), so on 2026-11-29 this session ran the receipts.  Neither run could complete, for two reasons that are properties of the merged tooling rather than of the data.  This note records what failed, what was measured, and the fix.

## 2. Changes Made

`src/lib/rag/operational-index-prune.ts`

- `inventoryPruneCandidatesFromLocal` no longer joins `document_chunks_fts` and `sec_filings` from `chunk_occurrences`.  It reads the occurrence rows once, then resolves chunk text through `document_chunks_fts_index` (primary-key prefix on `content_hash, symbol, source`) to the FTS rowid, and the filing form by primary-key lookups on each colon segment of the accession.
- The live FTS row is re-checked against the side-index triple, because FTS5 reuses rowids after a DELETE.  A stale side-index row reads as no text, never as another chunk's text.
- Segment eligibility for the filing form mirrors the three former GLOB shapes exactly: the whole string, a leading segment, or a middle segment.  A filing accession that ends a multi-part key was never matched before and still is not.
- New `buildLocalFilingCopyLookup` answers `hasLocalFilingCopy` for a whole census in a handful of set-based reads: one covering-index scan of the side index for the three FTS accession shapes, batched `IN` lookups for abstracts and artifacts, and one pass over the transcripts table for whatever remains. `planOperationalIndexPrune` uses it by default, resolved lazily on first use.

`src/lib/operator-sqlite.ts` (new)

- `applyOperatorSqliteLockBudget()` sets `busy_timeout` to 60,000 ms on the calling script's own connection.  The serving process pins the same connection factory to 100 ms (`SQLITE_BUSY_PIN_MS`) so a contended writer never sleeps on the event loop that serves `/api/live`.  A script serves nothing, so it can wait.  The pragma is per-connection.  Same pattern as `scripts/rotate-encryption-key.ts`.

`scripts/backfill-embed-rev.ts`, `scripts/od7-vector-prune.ts`, `scripts/prune-operational-index.ts`

- Each script applies the operator lock budget before its first write.  The backfill header now also documents the in-container invocation (the Infisical environment supplies its own `NODE_OPTIONS` and tsx relaunches node without a `--conditions` flag, so the react-server condition has to be appended inside the command).

`src/lib/rag/embed-rev-backfill.ts`

- The driver retries a slice whose runner rejects with a SQLite lock error (5 retries, 2 s times the attempt), then stops cleanly with reason `sqlite-busy` and records that in the watermark.  A slice lost to the lock after its retries still counts the rows it finished.  Non-lock errors are raised unchanged.

Tests

- `test/operational-index-prune-inventory.test.ts` (new, 7): the former join and the per-call `hasLocalFilingCopy` are kept in the test as the oracle.  The census must classify exactly what it classified before.
- `test/operator-sqlite.test.ts` (new, 2).
- `test/embed-rev-backfill.test.ts`: two driver cases for the lock retry.

Docs: `STATUS.md`, this note, the receipts row in `docs/rollouts/2026-11-25-zc-od7-index-prune.md`.

## 3. Decisions & Trade-offs

- Same classification, faster, was the bar for the census rewrite.  The fixture test runs the old SQL beside the new code, including the cases where the old join was odd (a trailing filing accession never matched, and an occurrence mirrored under two accessions was returned twice).  The duplicate row is the one deliberate difference: the census now returns one row per occurrence.
- The only-copy check reads FTS accession shapes from the side index, not the virtual table.  A side-index row whose FTS row is gone can only answer "has a copy", which keeps a vector.  That is the safe direction and it is documented in the code.
- A 60 s lock wait is per-connection and cannot reach the serving process.  It does not add a new class of lock holder: the script runs the same short ledger transactions the app runs.
- The tokens-per-row estimate (600) in the backfill planner is left alone.  The ledger shows about 163 tokens per embed input, so the planner's estimate is conservative by roughly 3.7x.  It is a budget, not a bill.

## 4. Verification State

Local lane `zc-4691-operator-receipts`:

```bash
npx tsc --noEmit            # clean
npx eslint <9 changed files>  # 0 errors (1 pre-existing warning in backfill-embed-rev.ts)
npx vitest run test/operational-index-prune-inventory.test.ts test/operational-index-prune.test.ts \
  test/embed-rev-backfill.test.ts test/operator-sqlite.test.ts test/text-payload-codec.test.ts   # 35 passed
```

Production, read-only (2026-11-29 07:00 to 07:50 UTC, app container, `query_only` connections):

- The merged census query plans as `SCAN o` / `SCAN f VIRTUAL TABLE INDEX 0` / `SCAN sf`: one full scan of the 7,621,498-row FTS5 table and of the 20,670-row `sec_filings` table per occurrence row.  The dry run was stopped after 21 minutes at 1.3 TB of logical reads with an empty report. `hasLocalFilingCopy` then adds one more full FTS scan per low-value accession.
- Every rewritten statement plans as a primary-key or covering-index search, except the FTS rowid lookup (`VIRTUAL TABLE INDEX 0:=`, the direct rowid path) and the single transcripts pass.
- Timing preview of the rewritten lookups over the real 20,000-row census population: occurrences 81 ms, text plus form for all rows 4,975 ms, the one-time side-index pass 8,784 ms.  Text resolves for 11,925 rows, the filing form for 19,893.  A separate probe confirmed those 11,925 are exactly the rows the old three-column join would have matched: of the other 8,075, 7,998 have no FTS row with that content hash and 77 have one under a different symbol or source.

OD-6 dry run (2026-11-29 07:14 UTC, first attempt, completed in seconds):

| collection | source | commits stale / total | rows stale / total | runner | 
|--- | --- | --- | --- | --- | 
| managed | document-summarizer | 13,945 / 14,268 | 145,147 / 148,135 | live-touch only | 
| managed | roic-earnings-transcript | 302 / 306 | 29,108 / 29,392 | live-touch only | 
| managed | sec-8k | 8,349 / 8,516 | 135,411 / 137,503 | live-touch only | 
| managed | sec-edgar | 6,957 / 7,121 | 2,011,644 / 2,319,928 | re-embeds | 

Totals: 29,553 stale commits, 2,321,310 stale rows (2,011,644 coverable, 309,666 live-touch only).  Planner estimate at 600 tokens per row: 1,206,986,400 tokens.  The ledger's realized rate for `baai/bge-m3` over the prior ten days is 66,362,145 tokens for 406,916 embed inputs (163 per input) at an estimated $0.01 per million tokens, which puts the coverable drain near 330M tokens and a few dollars.

OD-6 bounded execute, first attempt (2026-11-29 07:23 to 07:24 UTC, default budgets): embedded 15 filings, then `audit()` threw `database is locked` out of the slice runner and the process exited 1 with no run watermark.  The serving log for the window has no lock errors.  The durable re-index lease the crashed process held expired on its own at 07:28:13 UTC (5 minute TTL).  Per-item re-embed progress is durable, so the rerun resumes.

CI: `verify` on the PR is the full gate (lint, tsc, vitest, build).  No iOS files changed.

## 5. Next Steps & Blockers

1. Merge ST-4691 and confirm the deploy (`bash scripts/verify-deploy-sha.sh`).  Sunday, so the weekday RTH latch does not apply.
2. OD-7 receipt 1: dry-run census with the fixed planner; paste the report into section 6 of the OD-7 note.
3. OD-7 receipt 2: `--apply --confirm=prune-operational-junk`, then receipt 3: confirm the `soft-archive-sweep` lane and the `soft_archive_sweep` audit event.
4. OD-6: rerun the bounded execute with the lock budget in place; verify the coverable count shrinks and a sample vector carries `embed_revision = v4-...` with the `[TICKER | FORM PERIOD | SECTION]` header.
5. Owner decision, not this PR: the coverable drain is 2,011,644 rows.  At the shared daily embed fuse (40,000 per day) it is a multi-week campaign whichever way it is driven.  The options and their cost go to Jay with the bounded-run receipts.

## 6. Zero-Code Findings

- The census tool had no test against a real table shape before this PR: `test/operational-index-prune.test.ts` covers the pure planner only, which is how a join that cannot finish on a 7.6M-row FTS5 table reached production.
- Operator scripts inherit the serving process's 100 ms busy pin by default.  Any script that writes to the live database from a second process needs the lock budget, and until this PR only `scripts/rotate-encryption-key.ts` set it.
