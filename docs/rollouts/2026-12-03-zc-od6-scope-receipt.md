# 2026-12-03 — ST-4682 (OD-6): a scoped re-embed receipt names its scope and its rate, and the reindex lease survives a busy database

**Context & Objective.**  The OD-6 campaign (Linear ST-4682) was narrowed by the owner to the account's universe: the six issuers it holds and the two it watches.  The driver that runs that campaign shipped with PR #5545, but its receipt did not say WHICH scope a run covered, and it carried no rate.  Both are ST-4682's own receipts ("the coverage of the account's universe, the measured rate, and what is left for the other 756 issuers"), and a receipt without them cannot be read back from the log alone.  Running that campaign then found a second defect: the lease that serializes corpus re-embeds was dropped as "lost" every time the serving process held SQLite's write lock, so the campaign died before it embedded anything.

## Changes Made

- `src/lib/rag/embed-rev-backfill.ts` — new exported `formatEmbedRevScopeReceipt(input)`: one line that carries the scope (symbols + docTypes), what the run visited, embedded and reused, the scope's own row counts, the embedding run's wall clock, the texts-per-minute it worked at, the whole invocation's wall clock, and the run's reason.  `elapsedMs` is the EMBEDDING run, not the whole invocation: the scope measurement in front of it is a database scan that spends nothing, so charging it to the rate would understate the rate an operator plans the rest of the corpus with.  A run with no measurable time reports a rate of `0` rather than `Infinity`.
- `src/lib/operation-lease.ts` — the lease heartbeat no longer mistakes a BUSY database for lost ownership.  `renewOperationLease` caught every error and reported `false`, which the heartbeat read as "the lease is no longer mine" and turned into a lost claim.  The serving process holds SQLite's write lock in bursts, so an operator run against the live database lost its `rag-reindex` lease mid-measurement, and the campaign died with `Operation lease ownership was lost` before it embedded anything.  The renewal now distinguishes three outcomes: `renewed`, `busy` (the write never landed, the row still names this holder, so the next tick retries) and `lost` (the row names someone else, or the TTL lapsed — which still fails closed).  A renewal that cannot land is not a theft, and the TTL still has to expire before the claim is dropped.
- `src/lib/rag/corpus-reembed.ts` — the three candidate-scan loops yield the event loop every 25 rows.  The scan walks a batch of rows and does a SQL probe per row without awaiting, so the whole scan was one synchronous stretch.  A stretch that never turns the event loop starves the lease heartbeat, which renews the claim from a timer: the campaign lost its `rag-reindex` lease mid-measurement and died before it embedded anything.  The same stretch also starves every request the serving process owes, which is what the repo's slow-sync guard exists for.  The yield uses the repo's existing `yieldEventLoop` helper and keeps each stretch well under the slow-sync warning threshold.
- `src/lib/rag/embed-rev-backfill.ts`, `scripts/backfill-embed-rev.ts` — the driver times the invocation and the embedding run and prints its scope receipt through the new formatter.  The receipt's verdict is the run's own CLEANLINESS, not only the scope's coverage: a run whose terminal record (the watermark and the run audit) could not be persisted under a busy database is not a clean run, whatever it covered, so the receipt says INCOMPLETE and names the missing terminal record instead of claiming COMPLETE while the exit code says 1 (Sentry's finding on #5549).
- `test/embed-rev-backfill.test.ts` — four cases: the receipt names its scope and counts; the rate is computed over the embedding run and the invocation time is reported separately; a run with no measurable time reports `textsPerMinute=0` and never `Infinity`/`NaN`; and a run that covered the scope but did not land its terminal record reports `scope INCOMPLETE` and `terminalRecord=missing`.
- `test/operation-lease.test.ts` — one case: a heartbeat renewal blocked by another writer (a second connection holding the write lock) must not lose the claim, and the next tick renews the lease once the lock frees.

## Decisions & Trade-offs

- The receipt is a pure function in the module rather than a `console.log` in the script: it is testable without a database, and the driver and the test agree by construction.
- The rate is derived from the run's own counters and its own wall clock.  It is NOT read from the embed provider's usage meter, which counts the whole fleet's traffic, not this run's.
- No change to the scoping semantics themselves: the scope still rescans from the start, still refuses a cap set that cannot cover it in one invocation, and still advances no corpus watermark for the docTypes that honour the symbol filter.
- The lease fix keeps the TTL rule intact: an expired lease is never resurrected, so a paused holder cannot stomp a successor.  Only the BUSY case changes, and it changes from "drop the claim" to "retry on the next tick".
- The receipt's COMPLETE/INCOMPLETE verdict is the run's cleanliness, so it and the exit code cannot disagree: the exit code is 0 only when the scope was covered AND the terminal record landed, and the receipt now says exactly that (and names the terminal record's state).

## Verification State

```
npx vitest run test/embed-rev-backfill.test.ts     # 27 passed
npx vitest run test/operation-lease.test.ts         # 8 passed (7 existing + the new case)
npx tsc --noEmit                                    # (see the PR's verify run)
npm run lint                                        # (see the PR's verify run)
```

The new lease case fails against the unfixed lease with the production error (`Operation lease heartbeat could not prove ownership of group "rag-reindex"`) and passes with the fix.  `npx tsc --noEmit` and `npm run lint` are run by the `verify` CI gate, which is authoritative: the local Node here is v22 while CI pins Node 26.

## Next Steps & Blockers

- The scoped campaign itself runs as an off-hours operator step inside the app container; its receipts are reported in Linear ST-4682, not here.
- The campaign ran against `main`'s driver bytes plus this branch's lease fix, both staged into the container byte-for-byte (sha256 verified), with the previous bytes kept for restoration.  The deploy that installs them for real is the merge below.
- The receipt lands the merged OD-6 scope work (#5545) and the notification-events trigger (#5548) in production: `scripts/**` and `src/**` are watched paths, so the merge fires the deploy that the 2026-12-03 RTH drain could not (its repo secrets were stale — see the fleet report).

## Zero-Code Findings

- The production image was still on 2f4a34068 while `main` was at d377ff5e3: the two merges landed during regular US equity hours, the Dockerfile's RTH latch refused the image build, and the 21:20Z drain could not nudge Coolify (all three of its levers were closed).  The campaign was therefore run against `main`'s exact driver bytes staged into the container, byte-verified, with the previous files kept for restoration.
- Four campaign attempts died the same way before the fixes.  The scope measurement takes about six minutes, longer than the lease's five-minute TTL, and the heartbeat's renewal write could not land: the lease row after an attempt still named the campaign's own holder with its ORIGINAL expiry, which is the evidence that no renewal ever landed.  The instrumented renewal showed why — the heartbeat's timer never fired, because the candidate scan holds the event loop in one synchronous stretch, so the timer could not run at all.  A separate lease-holder probe in the same container, against a different lease group, renewed a dozen times without trouble, which isolated the difference to the scan.

## A false COMPLETE (2026-12-04)

**Context & Objective.**  The first campaign run after the deploy above printed `scope COMPLETE` for a scope its own measurement had just said still needed work.  These are the lines that matter, in order:

```
[backfill-embed-rev] scope measured: rows=18604 needing-an-embed=7342 reused-in-space=11262
[corpus-reembed] sec-filings run failed: database is locked
execute finished: reason=budget-rows slices=2 embedded=86 reused=18519 failed=2 rowsConsumed=18605 ...
scope COMPLETE symbols=CVX,DIS,EOG,MDT,SPCX,VZ,XEL,XOM docTypes=sec-filings,earningscalls-transcripts visited=18605 embedded=86 reused=18519 scope-rows=18604 scope-needed-an-embed=7342 elapsedMs=155045 textsPerMinute=33 invocationMs=379515 terminalRecord=persisted reason=budget-rows
```

The verdict was `embedded + reused >= scopeRows`, read from the invocation's totals.  A scoped run never resumes from a watermark, so each of its slices rescans the scope from the start and a later slice reports the rows an earlier one covered again.  The sec-filings scan ended on `database is locked` (the run counts two failures, one per slice); the per-docType catch adds that single failure and lets the run carry on, and the slice came back as an ordinary result, so the driver started another.  Two partial scans added up to 18,605 against a scope of 18,604, and the receipt called the scope complete while 7,342 of its rows had never been reached.

### Changes Made

- `src/lib/rag/embed-rev-backfill.ts` — The driver keeps what a run COVERED apart from its totals.  `coveredByDocType` is optional on a slice result (the rows one continuous scan classified as embedded or already in the space, per docType) and required on the run's outcome, where it holds each docType's FURTHEST single slice: a per-key maximum across the slices, never a sum.  `abortedDocTypes` on the outcome lists the docTypes whose furthest scan ended on an error, sorted and unique.  `embedRevScopeCompleted(plan, visited, scanAborted)` now takes the rows covered once and refuses a run whose furthest scan of a docType ended on an error; the receipt's verdict word carries the same term, so COMPLETE is never printed beside `scan-aborted=` (Kody's and Sentry's findings on #5552).  The new `embedRevScopeRowsCovered(outcome)` sums the per-docType coverage, falling back to `embedded + reused` only when no slice reported one (a dry run, a lease-busy stop, a runner that predates the field).  The receipt takes `slices` (printed as `slices=`) and `scanAborted` (printed as `scan-aborted=`, last on the line, only when the list is not empty).
- `src/lib/rag/corpus-reembed.ts` — `abortedReason` on `DocTypeRunState` and on `CorpusReembedDocTypeResult`: the message the run logged, set in the generic branch of the per-docType catch and present on a result only when that scan ended on an error.  A result whose scan ended on its candidate list keeps the shape it always had.  The control flow is unchanged and the reason is never persisted.
- `scripts/backfill-embed-rev.ts` — The runner closure reports each docType's coverage (`embedded + reusedInSpace`) and the docTypes whose scan it aborted.  The verdict is `embedRevScopeCompleted(scopePlan, embedRevScopeRowsCovered(outcome), outcome.abortedDocTypes)`.  One note line is printed before the receipt when more than one slice ran, and another when a scan was aborted.  The exit-code rule: the scope covered with no furthest scan aborted, and the terminal record persisted.  The script's comments are ASCII now (five em dashes became ` - `).
- `test/embed-rev-backfill.test.ts` — Nine new cases, and the verdict's three-argument calls updated.  The per-docType maximum (two slices reporting 400 then 700 filings give 700, while the totals are 1,300); the verdict on a two-slice run (900 texts with 800 covered is complete, 900 texts with 700 covered is not); the one-row follow-up slice a clean scoped run makes; the aborted flag's life across slices; the verdict refusing an aborted furthest scan whose coverage meets the scope; the totals fallback; and the receipt's `visited`, `slices=` and `scan-aborted=`.
- `test/corpus-reembed.test.ts` — One new case: the filings scan's candidate listing throws a plain (non-lock) error, the filings result carries `abortedReason` with the message the run logged and one failure, the transcripts docType still runs to the end of its list with no reason on its result, and the run's persisted record does not contain the message.

### Decisions & Trade-offs

- Coverage is the furthest scan of each docType, not a union of the slices.  The scans are deterministic (filings by `rowid`, transcripts by `symbol, fiscal_year, fiscal_quarter`), so the furthest one slice reached is exactly what the run covered; a union could not be computed from counts alone.
- The aborted flag belongs to the same scan as the coverage.  A docType that aborted in one slice and was scanned to the end of its list in a later one is not reported aborted, and an equal rescan that reached the end clears the flag; a shorter rescan changes nothing.  So coverage and aborted flag never describe two different scans, and a COMPLETE receipt never carries `scan-aborted=`.  The verdict enforces that second clause as well as the flag placement: an aborted furthest scan is not COMPLETE whatever the coverage, because the first review of #5552 found that the coverage alone could still say COMPLETE.
- The runner's control flow is unchanged.  An aborted scan still counts one failure, the run still carries on to its next docType, and a full-corpus run still resumes the aborted docType from its watermark; only the report is new.
- A clean scoped run still makes a second slice.  The driver hands the runner the scope's own caps (its rows plus one of slack), and a first slice that covers the scope also consumes rows, so the loop goes round once more with ONE document of budget: the follow-up slice covers one row, stops on its document cap, and the run ends on `budget-rows` with `slices=2`.  The verdict is no longer fooled by that, because it reads the coverage; the extra slice costs one row and is left alone here.
- The operator script is ASCII now.  Five of its comments carried em dashes; the brief for this change required `grep -nP '[^\x00-\x7F]' scripts/backfill-embed-rev.ts` to print nothing, so they became ` - `.

### Verification State

```
npx tsc --noEmit                                                                  # clean
npx vitest run test/embed-rev-backfill.test.ts test/corpus-reembed.test.ts        # 50 passed (36 and 14)
npx eslint src/lib/rag/embed-rev-backfill.ts src/lib/rag/corpus-reembed.ts scripts/backfill-embed-rev.ts test/embed-rev-backfill.test.ts test/corpus-reembed.test.ts    # 0 errors, 2 warnings
grep -nP '[^\x00-\x7F]' scripts/backfill-embed-rev.ts                             # prints nothing
```

Both eslint warnings pre-date this change: the unused `planEmbedRevBackfill` binding on the script's import line and the unused `_input` parameter in the runner test's mocked upsert.  The new driver cases have teeth: with the verdict reading the totals again, the per-docType coverage summed instead of kept as a maximum and the verdict's abort term removed, seven of the 36 fail, the two-slice verdict case and the aborted-scan verdict case among them.  The local Node here is v22 while CI pins Node 26, so the `verify` gate remains authoritative.

### Next Steps & Blockers

- The operator rule, corrected: the campaign is finished only when a receipt says COMPLETE from a single-slice run, or when the next invocation's `scope measured` line reads `needing-an-embed=0`.  In practice the second clause is what confirms a finish, because a clean scoped run also reports two slices (see Decisions): a COMPLETE with `slices=1` is out of reach until the driver stops after a completed slice.
- A receipt that names `scan-aborted=` says the scan of those docTypes covered less than the scope, whatever its totals: take that run as unfinished, whatever the verdict line says.
- The campaign itself still runs as an off-hours operator step inside the app container, and its receipts are reported in Linear ST-4682.
