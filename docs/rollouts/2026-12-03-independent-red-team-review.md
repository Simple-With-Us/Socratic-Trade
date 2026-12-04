# ST-4722: Prefer an independent Red Team reviewer

## Scope
Selecting the same model explicitly for both teams is allowed. Overlap between pools does not authorize first-choice self-review. When no eligible independent reviewer can serve, Red may use a configured model on the actual proposer's line as a last resort. If nothing is eligible, the existing human-approval hold remains.

## Implementation
- `src/lib/red-team.ts`: Compare candidates with the actual proposer. Plan independent attempts before the deferred same-line attempt, including retry and final-size reviews. Recover only matching configured Red candidates that selection may have filtered, not unrelated Green or catalog models. Preserve account credentials, named fallback limits and the budget gate.
- `src/lib/model-identity.ts` and `src/lib/strategy.ts`: Use concrete provider-reported model identity for routed responses when available. Unidentified routed replies are not counted as an independent review; a routed self-review does not gain last-resort authorization on its own.
- `src/lib/types.ts`, `src/lib/model-decision-ledger.ts`, and `app/console/lib/evidence-rows.ts`: Save and display a distinct same-model-fallback receipt. Explicit pairing retains its own marker.
- `app/console/strategy/page.tsx`: Explain the independent-first behavior where model choices overlap.
- `src/lib/model-rotation.ts` supplies the Red resolver's eligible pool, including pin constraints.  `src/lib/model-note-lines.ts` and `src/lib/ops-runs.ts` keep the receipt visible in model notes and run details.
- Tests: `test/red-team-openrouter-access-error-failover.test.ts`, `test/red-team-self-review.test.ts`, `test/red-team-set-failover.test.ts`, `test/st-4692-named-fallback-run.test.ts`, `test/strategy-error-capture.test.ts`, `test/strategy-model-set-failover.test.ts`, `test/strategy-production-shape.test.ts`, and `test/usage-budget-strategy-integration.test.ts`.

## Verification and rollout
With Node 24 and mocked providers, 216 focused tests passed across 12 files.  The full `vitest run` passed 12,585 tests (42 skipped).  `tsc --noEmit --incremental false`, `npm run lint`, `npm run build`, and `git diff --check` passed on the local implementation.

Next: hosted checks and protected review, followed by read-only release verification.  No live strategies, broker calls, settings changes or manual deployment were used for verification.
