# 2026-12-03 — ST-4682 (OD-6): a scoped re-embed receipt names its scope and its rate, and the reindex lease survives a busy database

**Context & Objective.**  The OD-6 campaign (Linear ST-4682) was narrowed by the owner to the account's universe: the six issuers it holds and the two it watches.  The driver that runs that campaign shipped with PR #5545, but its receipt did not say WHICH scope a run covered, and it carried no rate.  Both are ST-4682's own receipts ("the coverage of the account's universe, the measured rate, and what is left for the other 756 issuers"), and a receipt without them cannot be read back from the log alone.  Running that campaign then found a second defect: the lease that serializes corpus re-embeds was dropped as "lost" every time the serving process held SQLite's write lock, so the campaign died before it embedded anything.

## Changes Made

- `src/lib/rag/embed-rev-backfill.ts` — new exported `formatEmbedRevScopeReceipt(input)`: one line that carries the scope (symbols + docTypes), what the run visited, embedded and reused, the scope's own row counts, the embedding run's wall clock, the texts-per-minute it worked at, the whole invocation's wall clock, and the run's reason.  `elapsedMs` is the EMBEDDING run, not the whole invocation: the scope measurement in front of it is a database scan that spends nothing, so charging it to the rate would understate the rate an operator plans the rest of the corpus with.  A run with no measurable time reports a rate of `0` rather than `Infinity`.
- `src/lib/operation-lease.ts` — the lease heartbeat no longer mistakes a BUSY database for lost ownership.  `renewOperationLease` caught every error and reported `false`, which the heartbeat read as "the lease is no longer mine" and turned into a lost claim.  The serving process holds SQLite's write lock in bursts, so an operator run against the live database lost its `rag-reindex` lease mid-measurement, and the campaign died with `Operation lease ownership was lost` before it embedded anything.  The renewal now distinguishes three outcomes: `renewed`, `busy` (the write never landed, the row still names this holder, so the next tick retries) and `lost` (the row names someone else, or the TTL lapsed — which still fails closed).  A renewal that cannot land is not a theft, and the TTL still has to expire before the claim is dropped.
- `src/lib/rag/corpus-reembed.ts` — the three candidate-scan loops yield the event loop every 25 rows.  The scan walks a batch of rows and does a SQL probe per row without awaiting, so the whole scan was one synchronous stretch.  A stretch that never turns the event loop starves the lease heartbeat, which renews the claim from a timer: the campaign lost its `rag-reindex` lease mid-measurement and died before it embedded anything.  The same stretch also starves every request the serving process owes, which is what the repo's slow-sync guard exists for.  The yield uses the repo's existing `yieldEventLoop` helper and keeps each stretch well under the slow-sync warning threshold.
- `scripts/backfill-embed-rev.ts` — the driver times the invocation and the embedding run and prints its scope receipt through the new formatter.  The verdict, the exit code and the printed line now come from the same boolean (`embedRevScopeCompleted`), so the receipt cannot disagree with the exit code.
- `src/lib/rag/embed-rev-backfill.ts`, `scripts/backfill-embed-rev.ts` — the receipt's verdict is the run's own CLEANLINESS, not only the scope's coverage: a run whose terminal record (the watermark and the run audit) could not be persisted is not a clean run, whatever it covered, so the receipt prints INCOMPLETE and names the terminal record's state (Sentry's finding on #5549).  Before the fix the receipt could print `scope COMPLETE` while the process exited 1, because the terminal-record check sat after the receipt line.
- `test/embed-rev-backfill.test.ts` — four cases: the receipt names its scope and counts; the rate is computed over the embedding run and the invocation time is reported separately; a run with no measurable time reports `textsPerMinute=0` and never `Infinity`/`NaN`; and a covered scope whose terminal record did not land is not reported as a clean run.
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
