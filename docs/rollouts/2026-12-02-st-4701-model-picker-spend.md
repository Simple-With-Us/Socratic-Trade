# ST-4701: show unknown strategy model spend honestly

## Context and objective
A model that ran could show a zero average when its usage receipt did not record a price. This affects the Green and Red model pickers.

## Changes made
- `app/api/llm-usage/model-picker-stats/route.ts` reuses the existing priced-call receipt fields from ST-4700.
- `src/lib/model-stats.ts` preserves run counts while suppressing the average when any included call lacks a price.
- `test/model-stats-per-run.test.ts` covers unpriced, partially priced, genuine zero and small positive costs.
- `STATUS.md` records the scope and handoff.

## Decisions and trade-offs
Keep the existing API and picker wording: unavailable or partial averages display TBD, observed zero is numeric, and a positive amount smaller than the display precision keeps the sub-cent indicator. Do not estimate or infer what any historical provider charged. No model call, setting, or trading logic changes.

## Verification state
Against exact main `72312c705366755469e30ab91b9313fdef88092c` input blobs in the existing offline test fixture:
- `./node_modules/.bin/vitest run test/model-stats-per-run.test.ts test/model-picker-label.test.ts test/broker-cash-flows.test.ts test/dashboard-feed.test.ts`: 67 tests passed across four files with both independent candidates overlaid.
- `./node_modules/.bin/tsc --noEmit`: exit 0 with the merged receipt types and both independent candidates overlaid.

## Next steps and blockers
Run required hosted CI and review on the actual publication head. Verify the normal rollout without initiating a strategy run.
