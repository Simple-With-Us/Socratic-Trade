# ST-4703: respect an explicitly empty Alpaca Paper cash-transfer ledger

## Context and objective
A paper-account cash residual should not be shown as a deposit or withdrawal when the scoped broker ledger successfully confirms it has no relevant activity.

## Changes made
- `src/lib/broker-cash-flows.ts` provides a conservative verified-empty predicate.
- `src/lib/dashboard.ts` uses the predicate only for a paper-mode Alpaca Paper account's successful first unfiltered activity page.
- `test/broker-cash-flows.test.ts` tests confirmed-empty, missing, filtered, live, and incomplete conditions.
- `STATUS.md` records the scope and handoff.

## Decisions and trade-offs
A missing, failed, or partial result is not proof of zero. Keep known broker records and avoid changing broker records or trading behavior. This does not change Tradier Sandbox, whose empty-result semantics still need an independent check. No live broker calls were made.

## Verification state
Against exact main `72312c705366755469e30ab91b9313fdef88092c` input blobs in the existing offline test fixture:
- `./node_modules/.bin/vitest run test/model-stats-per-run.test.ts test/model-picker-label.test.ts test/broker-cash-flows.test.ts test/dashboard-feed.test.ts`: 67 tests passed across four files with both independent candidates overlaid.
- `./node_modules/.bin/tsc --noEmit`: exit 0 with the merged receipt types and both independent candidates overlaid.

## Next steps and blockers
Run required hosted CI and review on the actual publication head. Independently validate Tradier Sandbox's success/empty contract without sending orders or modifying records.
