# ST-4700: Green and Red model receipts in Strategy Runs

## Context & Objective

Show the model that actually answered for each team in run history, without borrowing the account's current model settings. If only the request is stored, label it Requested.

## Changes Made

- `app/console/activity/strategy-runs-list.tsx`, `app/console/lib/models.ts`: render separately labeled Green and Red model receipts, using bundled branding only when the model is recognized.
- `src/lib/dashboard.ts`, `src/lib/llm-usage.ts`, `src/lib/types.ts`, `src/lib/strategy-run-model-receipts.ts`: project usage receipts for the user's visible runs; separate served IDs from requested IDs and include the count of priced calls.
- `test/strategy-run-model-logo.test.ts`: cover known and unknown branding, served/requested labels, the scope of on-time decisions, and partial/sub-cent cost labels.

## Decisions & Trade-offs

No provider calls, model settings, strategy behavior, or execution changes. Failed and late attempts still exist as usage but do not claim to have authored a decision. No cost is guessed where it was not metered.

## Verification State

- `./node_modules/.bin/vitest run test/strategy-run-model-logo.test.ts test/model-rotation.test.ts test/copy-rules-lint.test.ts`: 70 tests passed.
- `./node_modules/.bin/eslint <changed TS/TSX files>`: 0 errors, one pre-existing unused-disable warning.
- `./node_modules/.bin/tsc --noEmit`: exit 0.

## Next Steps & Blockers

Review exact-head attribution and wait for required CI. Verify the deployed history without launching a production strategy run. ST-4701 (picker averages) is separate from the receipt-cost display here.

## Zero-Code Findings

A displayed requested model or a recorded partial total is not a complete provider bill.
