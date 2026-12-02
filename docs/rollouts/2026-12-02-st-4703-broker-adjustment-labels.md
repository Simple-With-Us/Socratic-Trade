# ST-4703: distinguish broker cash adjustments from deposits and withdrawals

## Context and objective
Results used the sign of a daily broker cash-flow total to label it as a deposit or withdrawal. The total can include non-transfer activities, such as dividends and fees, and does not contain transaction-level provenance.

## Changes made
- `app/console/results/page.tsx` uses a neutral cash-adjustment label and preserves signed amounts, excluded rows, and the missing-data behavior.
- `test/cash-flow-display-page-wiring.test.ts` exercises the actual Results JSX for positive, negative, inferred, and excluded conditions.
- `STATUS.md` records the change and what's still unresolved.

## Decisions and trade-offs
Do not use the sign of the total to infer a transaction type. Keep the existing amount, calculation and broker data. This does not claim that any historical row was identified or that the separate Alpaca Paper ledger fix or Tradier Sandbox diagnosis is complete.

## Verification state
- `./node_modules/.bin/vitest run test/cash-flow-display-page-wiring.test.ts test/cash-flow-display.test.ts test/benchmark.test.ts`: 56 tests passed (three files).
- `./node_modules/.bin/eslint app/console/results/page.tsx test/cash-flow-display-page-wiring.test.ts`: exit 0.
- `./node_modules/.bin/tsc --noEmit`: exit 0.

## Next steps and blockers
Check required review and hosted CI on the exact publication head, then verify normal rollout. Keep ST-4703 open for the actual account-specific report.
