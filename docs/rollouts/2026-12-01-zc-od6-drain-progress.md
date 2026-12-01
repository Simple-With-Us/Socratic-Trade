# ST-4697 — the OD-6 drain: separate the invocation cap from the budget fuse, and count the work

## 1. Context & Objective

ST-4697 recorded two defects that make the OD-6 corpus re-embed impossible to run as a campaign, both measured against production during the 2026-12-01 live attempt (ST-4682).  The drain stopped after one slice of 100 documents with the reason `embed-path-budget-fuse`, and that reason was wrong: the shared daily budget had 362,127 texts of headroom when it stopped.  Separately, the invocation's progress ledger never moved, so the run had no way to tell that it had done work.

This change makes one invocation able to carry a bounded campaign, with the work counted, so the operator can choose a scope and the run can report what it did.

## 2. Changes Made

- `src/lib/rag/embed-rev-backfill.ts`: `EmbedRevSliceResult` gains `stoppedForCap`, so the runner's own document cap is no longer the same signal as the shared daily fuse.  The driver breaks on a real `stoppedForBudget` and treats the cap as a slice ending. `rowsConsumedThisSlice` now counts the documents a slice dealt with (embedded plus confirmed in-space) with the plan's ledger movement kept as the floor, and the runner is handed the invocation's REMAINING document budget under both of its own budgets.  A failed attempt's reported work is deducted from the budget the retry is handed, so a retry cannot spend the invocation's row or token limit twice on the same documents.  A failed attempt's reported work is charged to the invocation's budget on both paths: the budget the retry is handed is reduced by it, and when the lock retries are exhausted the persisted watermark counts it too, so a later run cannot spend the same budget again.
- `scripts/backfill-embed-rev.ts`: the corpus re-embed is given that remaining budget instead of the slice size, and the two stop signals are reported separately.
- `test/embed-rev-backfill.test.ts`: three new cases (the runner is handed the remaining budget and a slice that hits its own cap does not end the run; the shared fuse still ends the run even when the runner also reports its cap; a failed attempt's reported work is deducted from the retry's budget).
- `docs/rollouts/2026-12-01-zc-od6-drain-progress.md`: this note.

## 3. Decisions & Trade-offs

- The daily fuse keeps priority over "no progress" as the reported reason: when the shared budget refused a write, that is the more useful thing for the operator to read than a slice that moved nothing.
- A slice that completed its candidate lists and moved nothing now reports `exhausted` rather than `no-progress`, because "the corpus re-embed has nothing left" is a different fact from "the runner is stuck".
- The plan's stale-row metric is left alone.  It counts the expected vectors of per-DOCUMENT commits while the re-embed writes per-CHUNK commits, so it cannot express this campaign's progress; the new accounting counts documents instead and keeps the ledger movement as a floor, so the two agree wherever they both move.  Changing the plan's unit is a bigger change and belongs with the scope decision (ST-4697).
- The shared daily fuse is never bypassed: the operator script cannot spend more than the cap allows, whatever the invocation's own bounds are.
- The retry-budget deduction honours the driver's documented `partialSlice` contract.  The corpus re-embed does not attach one today (it swallows a busy error inside its own doc-type loop rather than throwing it to the driver), so on that path a retry may repeat documents it already embedded; the store treats them as reuse, and making the corpus re-embed report its partial work is a separate change.

## 4. Verification State

- `npx vitest run test/embed-rev-backfill.test.ts` — 18 tests passed (13 driver cases, including the three new ones).
- `npx tsc --noEmit` — clean.
- `npx eslint src/lib/rag/embed-rev-backfill.ts scripts/backfill-embed-rev.ts test/embed-rev-backfill.test.ts` — 0 errors, 1 pre-existing warning in the script (`planEmbedRevBackfill` used as a type).

## 5. Next Steps & Blockers

- The campaign's SCOPE is still the owner's call (ST-4682): at the measured rate of about 2,500 documents an hour, 2,011,644 documents is about 34 days of continuous running, and the superseded-generation purge cannot run until the inventory ceiling is raised (ST-4698).  This change makes a bounded campaign runnable in one invocation; it does not make it cheap.

## 6. Zero-Code Findings

- The drain's stop reason was the most misleading part of the failure: `embed-path-budget-fuse` said "the shared daily budget", and the run had 362,127 texts of headroom.  A run reason that names a shared fuse it did not hit is worse than no reason, because an operator reads it as "come back tomorrow".
- The `stoppedForCap` field already existed on the corpus re-embed result.  The operator script had folded it into the budget flag, so the information was there and was discarded.
