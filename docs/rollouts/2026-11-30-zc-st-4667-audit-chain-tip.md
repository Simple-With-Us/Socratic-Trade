# 2026-11-30 [ZC:   RR.3.S] ST-4667 item 4: the audit chain tip moves into its own table

Parent: ST-4667 (residuals from the ST-4662 wave).  Linear: ST-4667.

## 1. Context & Objective

ST-4667 item 4 was the backend F8 residual from the 2026-11-21 backend audit: carry the per-user tip hash in a `chain_tip(user_id, chain_hash)` table when the audit chain region is next touched.  The region had not been touched since, so this is that touch.

The tip is what `audit()` reads to chain a new audit row to the previous one for the same user.  Until now it was found by walking that user's audit rows backwards (`WHERE user_id = ? AND chain_hash IS NOT NULL ORDER BY rowid DESC LIMIT 1`).  The audit table holds 2,516,251 rows in production, 2,125,419 of them for one user, so the plan for that lookup was a property of the table's size and of SQLite's index choice, not a bounded read.

## 2. Changes Made

`src/lib/db.ts`

- Migration 109 `audit_chain_tip`: `user_id` primary key, `chain_hash`, `updated_at`.  No backfill: a full-table backfill would hold the write lock for seconds during a deploy, while the outgoing container is still serving writes.
- `audit()` reads the tip from `audit_chain_tip` (one primary-key row).  A user with no tip row yet (every user that existed before the table) falls back to the old backwards scan for that one write, and the tip row is written from then on.
- The audit row and the tip row are written in one transaction, so a tip can never point at a row the write did not make.

`src/lib/account-deletion.ts`

- `audit_chain_tip` is registered in `DELETE_TABLES_BY_USER_ID`: one tip row per user, and a deleted account must not leave it behind.

Tests: `test/audit-chain-tip.test.ts` (5): the tip holds the last row per user and the chain still verifies; the next row continues from the tip; the fallback to the audit history for a user without a tip row; a fresh chain for a new user; and the account-deletion registration.

Docs: this note, `STATUS.md`, and a Linear comment on ST-4667 for the absorption of items 1 to 3 and the owner call on item 5.

## 3. Decisions & Trade-offs

- No backfill in the migration.  The deploy window is the worst possible time for a multi-second write transaction on a 24 GB database, and the fallback makes the backfill unnecessary: each user pays the old scan once.
- The tip is an accelerator, not the source of truth. `verifyAuditChain` still reads `audit_events`, so the tamper-evidence property does not depend on the tip table being correct.
- The read and the write are not made atomic with each other.  Two concurrent audits for the same user can still read the same tip and fork the chain.  That race predates this change (the old code had the same window), and closing it means taking the write lock for the lookup, which the serving process deliberately avoids.

## 4. Verification State

```bash
npx tsc --noEmit     # clean
npx eslint src/lib/db.ts src/lib/account-deletion.ts test/audit-chain-tip.test.ts   # 0 errors
npx vitest run test/audit-chain-tip.test.ts test/audit-chain.test.ts test/audit-hygiene.test.ts \
  test/account-deletion.test.ts test/account-deletion-coverage.test.ts test/account-delete-cleanup.test.ts \
  test/halt-audit-invalidation.test.ts test/st4561-audit-events-index.test.ts test/backfill-latency-audits.test.ts \
  test/lookahead-audit.test.ts test/synthetic-stops-purge-audit-sqlite-busy.test.ts
# 63 passed across 11 files
```

Production, read-only (2026-11-29 07:5x UTC): the old tip lookup measured 0 ms for the 2,125,419-row user, 0 ms for a 763-row user and 0 ms for an absent user, and planned as `SEARCH audit_events USING INDEX idx_audit_events_user (user_id=?)`.  The item was filed as "L today / M over years", and the measurement agrees with that: the cost is the plan, not the current latency.

CI: `verify` on the PR is the full gate (lint, tsc, vitest, build).  No iOS files changed.

## 5. Next Steps & Blockers

1. Merge and confirm the deploy (`bash scripts/verify-deploy-sha.sh`).
2. ST-4667 items 1 to 3 are absorbed by ST-4689 (the `fields=` slice, the `motion` dependency removal and the Orders/Watchlist dual trees) and ST-4676; item 5 is an owner call on the iOS STOP micro-label; item 6 is filed elsewhere.  The absorption note is the Linear comment on ST-4667.
3. Item 4 is this PR.  When it lands, ST-4667 is done.

## 6. Zero-Code Findings

- The audit tip lookup has no query-plan test.  A plan regression (a backwards scan over one user's rows) would only show up as latency in production, never as a failure.  The new test asserts the CHAIN, not the plan, which is the property that matters; a plan assertion would need a fixture large enough to make SQLite choose differently.
