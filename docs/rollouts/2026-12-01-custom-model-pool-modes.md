# ST-4692: account model pools and draw mode

## Context and objective

Let the owner pick a different pool and draw method for Green and Red without
coupling those controls to the broader model-lineage, decision-ledger or RAG work.

## Changes and decisions

- Settings: the existing account-scoped checklists become collapsible model pools.
  Each team can choose equal odds or favor the models with fewer successful
  decision calls in that role and account over the last 30 days.
- For an explicit pool with either new method, the standard picker and implicit
  retry pool use only eligible selected members. There is no broad implicit backup.
  Explicitly configured named fallbacks and the existing budget policy are not changed.
- Existing saved settings without a method retain their prior behavior. No
  settings migration, change of current settings, deployment override, new model
  provider, or change to live order controls.
- Only the two strategy UI files, policy schema and type, runtime picker,
  and model rotation tests are touched.

## Verification and next steps

Deterministic tests cover the distinction between equal odds and less-used
weighting, and that a selected pool neither picks nor advertises an unrelated
backup when selected models are unavailable. Verify the final head in CI before
merging. Production picks up the change through the usual deployment gate.

2026-12-01 follow-up: hosted verification found two sentence-spacing violations in the new pool UI. Use the app’s rendered sentence gap in the option tooltip and the selected-pool explanation. Hosted CI and the exact-head review are pending; no runtime routing or deploy settings changed.

Verification of the spacing-only code changes on `f0b1d66b9fc6` in the isolated test checkout:

- `./node_modules/.bin/vitest run test/copy-rules-lint.test.ts test/model-rotation.test.ts`: 2 files, 67 tests passed.
- `./node_modules/.bin/vitest run test/rotation-models-select-all.test.ts test/rotation-models-stale-ticks.test.tsx`: 2 files, 5 tests passed.
- `./node_modules/.bin/eslint app/console/strategy/page.tsx app/console/strategy/rotation-models.tsx`: exit 0.
- [Hosted run for the spacing fix](https://github.com/Simple-With-Us/Socratic-Trade/actions/runs/46742074691). Verify required CI and review again on the final PR head.
