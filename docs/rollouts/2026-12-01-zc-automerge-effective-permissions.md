# ST-4691 / OPS-1150 — assert the EFFECTIVE auto-merge permissions, and never commit a node_modules symlink

## 1. Context & Objective

Echo's PR #5504 fixed the repo-wide auto-merge failure by adding a job-level `permissions:` block to the caller `.github/workflows/auto-merge-prs.yml`.  Its Sentry review then found that `test/branch-protection-gate.test.ts` still validated the WORKFLOW-level block, which is no longer the block that governs the `auto-merge` job.  That gap is what let the mismatch ship in the first place, so the follow-up belongs with the fix rather than after it.

The second half is the same failure in another shape: two of this seat's branches had a `node_modules` symlink committed, because the `node_modules/` ignore pattern does not match a symlink.  One of those commits put the pull request into the merge queue's UNMERGEABLE state, and the other would have landed a dangling absolute path in `main`.

## 2. Changes Made

- `test/branch-protection-gate.test.ts`: added `effectiveAutoMergePermissions(source)`, which returns the block that actually governs the `auto-merge` job (its own `permissions:` block when it declares one, the workflow-level block otherwise), and rewrote the caller's permission assertions against it.  The assertion set now includes `issues: write`, the scope the shared reusable's `ensure-hold-labels` job asks for.
- `.gitignore`: added the bare name `node_modules` beside the existing `node_modules/`, so a symlinked dependency directory can never be committed again.
- `docs/rollouts/2026-12-01-zc-automerge-effective-permissions.md`: this note.

## 3. Decisions & Trade-offs

- The helper reads the effective block instead of asserting both blocks, because GitHub resolves a job's permissions from the job block when it has one: asserting the workflow-level block alone would keep validating the wrong thing, and asserting both would fail the moment either one is edited deliberately.
- The bare `node_modules` pattern ignores the name at any depth, which is a superset of what `node_modules/` already ignored for directories.  Nothing else in the repo uses that name.
- No production code changed: this is a test guard and an ignore rule.

## 4. Verification State

- `node scripts/check-effective.mjs .github/workflows/auto-merge-prs.yml` (the helper logic, run against the real file): after #5504, the effective block is the job-level one and all five scopes resolve, including `issues: write`.
- `npx vitest run test/branch-protection-gate.test.ts`: the caller-permissions case passes on the merged base.
- The same helper run against the PRE-#5504 file resolves the workflow-level block and reports `issues: write` as missing, which is the failure mode the new assertion now catches.

## 5. Next Steps & Blockers

- None.  The change is self-contained; the only ordering constraint was that the effective block changes with #5504, so this follows it.

## 6. Zero-Code Findings

- A called workflow whose job asks for a scope the caller does not grant fails at startup with ZERO jobs, not one failed job.  The symptom looks like a platform outage rather than a permissions problem, and it was repo-wide.
- A branch that is in the merge queue cannot be pushed to (422, dequeue first).  A fix that changes the branch therefore has to dequeue, push, and re-enqueue.
- The `node_modules/` ignore pattern does not match a symlink; the ignore name has to be bare for a lane that shares `node_modules` with a sibling lane.
