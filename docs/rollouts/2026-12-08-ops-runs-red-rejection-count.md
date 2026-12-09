# 2026-12-08 [CLAUDE] Ops runs: count a Red Team rejection once

## Context & Objective

The read-only ops routes (ST-4692) report each strategy run's proposals and Red Team verdicts.  On December 8, reading production with `OPS_READ_TOKEN`, the Dec 4 run `dba79d13` showed `total 2`, `rejectedByRed 1`, `other 1` and Red `reviews 2` for a run with one proposal (ABBV) and one Red review.  Every Red rejection was being counted twice.

## Changes Made

`src/lib/ops-runs.ts` assumed a Red rejection is never stored as a proposal and is known only from its `proposal_rejected_by_red_team` audit.  That has not been true since the single-adversary consolidation (#1191, July 2026): `src/lib/strategy.ts` stores each veto as a `trade_proposals` row with status `rejected_by_red_team` AND writes the audit.  So the run list counted the stored row as `other` and added the audit on top, the Red summary counted the veto twice, and the run detail listed the rejection twice (once as `trade_proposals`, once as `audit`).

- New pure helper `auditOnlyRedRejections(audits, storedFacts)`: the rejection audits that no stored `rejected_by_red_team` row pairs with, one to one by symbol and side.  Only these are added on top of the stored rows.  (The row insert is best-effort, so an audit-only rejection can still happen.)
- `countRunProposals` counts a stored `rejected_by_red_team` row as `rejectedByRed`, not `other`.
- `summarizeRunLlm` adds only audit-only rejections to the Red reject count.
- The run detail lists an audit row only for an audit-only rejection.
- `ProposalRedFacts` carries the proposal's `symbol` and `side` so the pairing can be done.  Both are read in SQL from the whole row (the `symbol` column, else the JSON; `side` from the JSON behind `json_valid`), uncut.  An independent review found that the first version paired on values parsed from the detail read's 400,000-character cut and capped at 20 characters, so a very long stored proposal would still have been counted twice in the run detail.

- `docs/runbooks/ops-run-inspection.md`: says how a Red rejection is counted and listed, and documents the `sameModelFallback` receipt Jet's ST-4722 added to `modelSelection.red`.

Files: `src/lib/ops-runs.ts`, `test/ops-runs-projection.test.ts`, `test/ops-runs.test.ts`, `docs/runbooks/ops-run-inspection.md`, `STATUS.md`, this note.

## Decisions & Trade-offs

- Pairing is by symbol and side because the audit payload carries no proposal id.  Two vetoes of the same symbol and side in one run pair in order; an audit with no symbol cannot pair and is kept (shown, not dropped).
- `listRedTeamVetoDates` and `getRedTeamEfficacy` already key by run and symbol, so they were not double counting and were left alone.

## Verification State

- The five ops test files (`test/ops-runs.test.ts`, `test/ops-runs-projection.test.ts`, `test/ops-runs-yield.test.ts`, `test/ops-llm-errors.test.ts`, `test/ops-run-inspection-runbook.test.ts`): 66 passed.  New: the Dec 4 production shape (stored and audited, listed and counted once), an audit-only rejection beside it, a stored rejection with no verdict object, and a stored rejection too long to parse in detail.  The stored-and-audited test fails on the code before this change (ABBV listed twice), and the too-long test fails on this change's first version.
- An independent adversarial review (four reviewers, each finding checked by a skeptic) confirmed no high or medium finding on this diff.
- Full gate (`npx tsc --noEmit`, `npm run lint`, `npm test`, `npm run build`): see the PR.

## Next Steps & Blockers

- After deploy: `bash scripts/fetch-prod-ops-runs.sh run dba79d13-76e6-45df-a77f-9179d48540de` should list one ABBV proposal, and the run list should show `total 1`, `rejectedByRed 1`, `other 0`, Red `reviews 1`.

## Zero-Code Findings

The same production read found the DeepSeek Green failures fixed separately (`docs/rollouts/2026-12-08-deepseek-openrouter-reasoning-off.md`).  The review also found, outside this diff, that a run's summary text ("Evaluated N proposal(s)." in `src/lib/strategy.ts`) leaves out proposals the Red Team vetoed, so it can read "Evaluated 0 proposal(s)" beside `rejectedByRed: 1`.  That is not changed here.
