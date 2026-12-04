# 2026-12-03 — OPS-1150: the RTH deploy drain decides on the pending range, not on the head commit

**Context & Objective.**  The 21:20 UTC RTH drain (`scripts/rth-deploy-drain.sh`) nudges Coolify after the US equity close when a merge landed during regular hours.  On Dec 3 it could not nudge anything (all three of its levers are closed — see OPS-1150 and the fleet report), and while diagnosing it Jet reported a second, independent defect: the drain can skip a queued runtime change and still report success.  This note covers that defect.

## Changes Made

- `scripts/rth-deploy-drain.sh` — the first latch evaluation no longer decides on the HEAD commit's diff alone.  The latch resolves the changed files of ONE commit when `CHANGED_FILES` is unset, so a docs-only HEAD on top of a queued runtime change made the drain exit 0 with "HEAD is image-noop / docs-only; not nudging Coolify" — a silent no-op with the runtime change still undeployed.  A docs-only HEAD is now only a note; the PENDING RANGE (serving revision → `origin/main`) is what decides, and that is evaluated below against the live sha.  The RTH-hours exit (code 2) still short-circuits, and an evaluator failure still exits 1.
- `scripts/rth-deploy-drain.sh` — the PENDING-RANGE evaluation now handles all three of the latch's exit codes instead of only the image-noop one.  A pending range of exit code 2 is a HOLD (the build would be refused during regular hours, so the drain must not trigger it) and any other nonzero exit is an error (exit 1), so an in-hours runtime range can never fall through to the deployment trigger.  Jet's must-fix edge on the first version of this PR: the latch checks image-noop BEFORE market hours, so a docs-only head over a queued runtime change during regular hours is head exit 3 and pending exit 2 — and the pending branch handled only 3.
- `scripts/rth-deploy-drain.sh` — the pending RANGE is now computed fail-closed.  The `git diff` between the serving revision and the expected one had its failure swallowed, so an unfetchable serving revision made the range look EMPTY, which skipped the pending-latch evaluation entirely and reached the trigger with nothing checked (Jet's finding on #5550).  A range that cannot be computed now fails the job, and a range that computes to EMPTY (two revisions with the same tree) is a skip rather than a nudge.
- `scripts/rth-deploy-drain.sh` — one stray em-dash replaced with `--`.  The file's own header says to keep it ASCII, and the repo's operator-script rule says the same.
- `test/rth-deploy-drain.test.ts` — the mixed-range regression, in seven cases: a docs-only head over a queued runtime change reaches the trigger; a docs-only pending range skips; an in-hours runtime range stays latched; a mixed range during regular hours holds (head exit 3, pending exit 2) without reaching the trigger; an unresolvable serving revision fails the job without reaching the trigger; a range that computes to empty is skipped; and a broken pending-range evaluation fails the job.

## Decisions & Trade-offs

- The fix is in the drain, not in the latch.  The latch judges one commit by design (it runs inside the image build, where only the build's own commit exists); the drain is the only place that knows both the serving revision and the pending range, so the drain is where the range decision belongs.
- The head evaluation is kept, because its RTH answer (exit 2) is about the clock and is correct for the head.  Only its image-noop answer is dropped, and only because the range answer supersedes it.
- The regression runs the real script against stubs rather than asserting on its text: the previous drain test was a text check (`expect(drain).toMatch(...)`), which cannot fail when the control flow is wrong.  The mixed-range case fails against the unfixed script with the drain stopping before any trigger call, and passes with the fix.

## Verification State

```
npx vitest run test/rth-deploy-drain.test.ts     # 7 passed
bash -n scripts/rth-deploy-drain.sh              # ok
npx tsc --noEmit                                 # (see the PR's verify run)
npm run lint                                     # (see the PR's verify run)
```

The mixed-range case fails against the unfixed script (the drain stops at the head evaluation, before any HTTP call) and passes with the fix.  ShellCheck runs in the `verify-ops-scripts` CI job, which is authoritative for the shell lint.

## Next Steps & Blockers

- This PR restores the drain's ability to SKIP correctly; it does not give the drain a working credential.  Lever 3's `COOLIFY_DEPLOY` secret exists in the repo but answers 401 on Coolify's deploy endpoint, `COOLIFY_DEPLOY_WEBHOOK_URL` is unset, and lever 1 needs `GH_PAT` with `admin:repo_hooks`.  That is credential administration and it is the owner's: it is on OPS-1150 with tonight's evidence.
- The deploy that the drain could not deliver is landing through a watched-path merge instead (PR #5549).

## Zero-Code Findings

- With `CHANGED_FILES` unset, the latch resolves the changed files of a SINGLE commit (the head), so its image-noop answer is a statement about that commit, never about the range between the serving revision and `origin/main`.  Any caller that treats it as a range answer will skip work it should have done.
- The drain's own second latch evaluation (over `CHANGED_FILES`) was already correct — the range answer existed and was simply unreachable when the head evaluation exited first.
- The range itself has to be computed before it can be judged: swallowing the `git diff` failure turned "unknown" into "empty", and an empty range is the one answer that skips every check.
- The latch checks image-noop BEFORE the market-hours check, so its exit codes are not in the order a reader would guess: a docs-only change during regular hours exits 3 (image-noop), never 2.  Every caller that branches on the latch's exit code has to handle 3 and 2 separately, because either can be the answer for the same clock.
