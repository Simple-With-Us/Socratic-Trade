# Usage Monitor Rollup Retry Coverage

## Context and Objective

Recover the local regression test from commit `104a7965ab2d7c6533ed72a9f1319ccbe603575c` during HH-287.  Current main already implements a 100-event POST cap for usage rollups.  The recovered test covers a replay window that spans several POSTs.

## Changes Made

- `test/usage-monitor-replay.test.ts` exercises 250 Qdrant groups, a later replay window, and a failed delivery followed by a retry.
- This rollout and ST-4743 record the recovery and its review status.

## Decisions and Trade-Offs

The test uses the existing SQLite fixtures and a stubbed Usage Monitor receiver without adding dependencies.  It checks batch sizes, unique event identities, reuse of the failed attempt’s identities, and watermark movement after recovery.

`STATUS.md` exceeds the relay’s full-file replay limit.  The guarded patch attempt returned an unknown outcome, and the branch readback showed that its head and tree still matched the test and rollout commit.  The rollout and Linear issue carry the status, following the documented AFC-623 precedent.

## Verification State

- `git diff --cached --check` passed for the recovered patch.
- `node node_modules/vitest/vitest.mjs run test/usage-monitor-replay.test.ts` passed all 33 tests with Node 24.22.1 and a lane-local temporary directory.
- `npm run lint` passed with zero errors, and `npx --no-install tsc --noEmit` passed.
- `npm test` covered all 1,119 files in three isolated shards and follow-up batches, with each file passing or retaining its existing skip.  The two deployment-latch cases that hit the local Unix socket path limit passed when rerun with a short temporary directory.
- `npm run build` passed in an isolated environment with a temporary SQLite database.

## Next Steps and Blockers

Complete hosted verification, review, and merge under ST-4743.

## Zero-Code Findings

The replay implementation and pre-change test file on the recovery base match the original commit’s parent byte for byte.  All changed paths are outside the production image’s watched inputs.
