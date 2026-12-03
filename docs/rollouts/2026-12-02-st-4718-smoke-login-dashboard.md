# 2026-12-02 - ST-4718 Playwright Smoke green again (login baseline, mobile dashboard assertion)

## Context & Objective

Playwright Smoke (`.github/workflows/e2e.yml`, job `smoke`) failed on every push to `main` from at least Nov 30, 2026 (for example run 47025885673 on fd109b01), always on the same two tests.  Smoke is not a required merge check (the ruleset requires `verify` and `gitleaks`), so `main` stayed red while PRs kept merging.  This change makes it green again without loosening any assertion.

## Changes Made

- **Login visual baseline.**  `[chromium] test/e2e/visual.spec.ts` "login page" differed from `login-chromium-linux.png` by 23,291 pixels (3%, budget 1%).  The diff is only the intended ST-4627 copy change from 7b77bbb52 (Nov 12): the bullet "Control the backend agent without moving credentials onto the device" became "Broker passwords stay with the broker", and the unconfigured-auth box became "Sign-in is not set up on this server." plus "Ask the person who runs this site to turn on Google, GitHub, X, or Apple sign-in."  `docs/rollouts/2026-11-12-st-4627-ui-polish.md` says to regenerate the baseline in CI.  ST-4671 did that on Nov 25 (run 45539572802) but the PNG never landed, so the committed baseline was still the Sep 27 one from 606a4c7b.  This PR commits the PNG from the workflow's own `update-visual-baselines` dispatch on this branch (CI browser, production build); no local screenshot was taken.  Only `login-chromium-linux.png` is committed from that artifact.
- **Mobile dashboard assertion.**  `[mobile-chrome] test/e2e/dashboard-smoke.spec.ts` asserted `getByText("Decision").first()`.  That once matched the old dashboard's always-visible "Decision" tab (da4974ca, June 2026).  After the console rewrite its first match is the desktop rail's `<span class="flex-1">Decisions</span>` (`app/console/components/nav.tsx:81`), which is hidden at phone width.  The test now asserts the Home card heading "Outcome Learning Loop" inside `<main>`, which `app/console/page.tsx` renders unconditionally at every width.

Files:

- `test/e2e/dashboard-smoke.spec.ts`
- `test/e2e/visual.spec.ts-snapshots/login-chromium-linux.png`
- `docs/rollouts/2026-12-02-st-4718-smoke-login-dashboard.md`
- `STATUS.md`

## Decisions & Trade-offs

- "Autonomous Actions" was rejected as the target:  it is the empty-state branch of a ternary in `app/console/page.tsx` and gives way to "Latest Strategy Run" once any decision trace or pending proposal exists, so it would only pass on an empty database.
- The other regenerated baselines in the artifact are not committed:  they were not failing, and committing them would silently accept drift no one reviewed.
- No product code changed.

## Verification State

- Baseline regeneration:  `e2e.yml` dispatched on `claude/st-4718-smoke-login-dashboard` with `update-visual-baselines=true` (run 47031435254).
- Local:  `npx eslint test/e2e/dashboard-smoke.spec.ts` and `npx tsc --noEmit`.  `npm test` and `npm run build` were not run locally because this server also hosts production;  the PR's `verify` job runs lint, tsc, the full vitest suite and the build.
- Smoke:  `e2e.yml` dispatched on the PR head with the normal inputs;  the run id and result are recorded on the PR and ST-4718.

## Next Steps & Blockers

- Confirm the first `main` push after merge runs Smoke green.
- The new login copy wraps "sign-in." so that "in." sits alone on the last line of the unconfigured-auth box at 1280px.  Cosmetic, out of scope here.

## Zero-Code Findings

- No regression on the login page:  `app/login/page.tsx` changed only in 7b77bbb52 since the Sep 27 baseline.
