# ST-4700: Green and Red model receipts in Strategy Runs

## Context & Objective

Show recorded model calls for each team in run history without borrowing the account's current model settings or claiming which call supplied the final decision. If only the request is stored, label it Requested.

## Changes Made

- `app/console/activity/strategy-runs-list.tsx`, `app/console/lib/models.ts`: render separately labeled Green and Red model receipts, using bundled branding only when the model is recognized.
- `src/lib/dashboard.ts`, `src/lib/llm-usage.ts`, `src/lib/types.ts`, `src/lib/strategy-run-model-receipts.ts`: project usage receipts for the user's visible runs; separate served IDs from requested IDs and include the count of priced calls.
- `test/strategy-run-model-logo.test.ts`: cover known and unknown branding, served/requested labels, the scope of on-time calls, and partial/sub-cent cost labels.

## Decisions & Trade-offs

No provider calls, model settings, strategy behavior, or execution changes. A metered HTTP 200 can precede verdict validation. An empty primary reply and the fallback that supplied the verdict can therefore both appear as recorded team calls, with independent costs. Failed and late attempts still exist in the usage ledger. No cost is guessed where it was not metered.

## Verification State

- `./node_modules/.bin/vitest run test/strategy-run-model-logo.test.ts test/model-rotation.test.ts test/copy-rules-lint.test.ts`: 70 tests passed.
- `./node_modules/.bin/eslint <changed TS/TSX files>`: 0 errors, one pre-existing unused-disable warning.
- `./node_modules/.bin/tsc --noEmit`: exit 0.

- Attribution follow-up: 79 focused tests passed, including a metered empty primary and metered valid Red fallback; typecheck passed and targeted lint reported no errors (one unchanged test warning).

## Next Steps & Blockers

Review exact-head attribution and wait for required CI. Verify the deployed history without launching a production strategy run. ST-4701 (picker averages) is separate from the receipt-cost display here.

## Zero-Code Findings

A displayed requested model or a recorded partial total is not a complete provider bill.
