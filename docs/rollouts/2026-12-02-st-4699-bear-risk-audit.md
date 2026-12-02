# ST-4699: make Bear risk timeline labels accurate

## Context & Objective

A deterministic Bear event can indicate a hard drop or an advisory that remains reviewable. Current history calls both vetoes, so it can sound like Red reviewed a proposal that had already been dropped.

## Changes Made

- `src/lib/bear-risk-event-display.ts`, `src/lib/dashboard-feed.ts`, and `src/lib/dashboard-ui.ts`: label conclusive no-position drops distinctly; use a neutral rule-check label for ambiguous records. Do not invent a missing reason.
- `test/dashboard-feed.test.ts`: exercise advisory, known hard-drop, and missing-reason cases in both displays.

## Decisions & Trade-offs

No trading, model calls, writes to the audit, or override behavior change. Green must supply the symbol and side before the rule runs. The impossible sell falls out before Red, while risk-adding openings that retain only advisory flags can go to Red under the existing policy. A historical display label alone does not establish a provider charge.

## Verification State

- `./node_modules/.bin/vitest run test/dashboard-feed.test.ts test/dashboard-ui.test.ts test/strategy-bear-fail-closed.test.ts`: 3 files, 54 tests passed, including three direct notification title cases.
- `./node_modules/.bin/tsc --noEmit`: exit 0.
- `./node_modules/.bin/eslint src/lib/bear-risk-event-display.ts src/lib/dashboard-feed.ts src/lib/dashboard-ui.ts test/dashboard-feed.test.ts`: exit 0, two unchanged warnings.
- [Hosted CI for the prior head](https://github.com/Simple-With-Us/Socratic-Trade/actions/runs/46777932369): historical only; confirm CI on the current head before merge.

## Next Steps & Blockers

Follow exact-head review and normal deployment. If an exact production run and proposal are identified, correlate their review evidence before drawing a billing conclusion. The optional write-side disposition is not in this PR.

## Zero-Code Findings

The initial deterministic result and the eventual policy decision are different events. A neutral label is more accurate than guessing from incomplete historical events.
