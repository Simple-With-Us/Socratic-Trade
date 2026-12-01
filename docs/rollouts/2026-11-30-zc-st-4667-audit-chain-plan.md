# 2026-11-30 [ZC:   RR.3.S] ST-4667 item 4: the audit chain tip gets the index it depends on, and the plan is pinned

Parent: ST-4667 (residuals from the ST-4662 wave).  Linear: ST-4667.  Supersedes PR #5514, which was closed without landing.

## 1. Context & Objective

ST-4667 item 4 was the backend F8 residual from the 2026-11-21 backend audit: carry the per-user tip hash in a table when the audit chain region is next touched.

The first attempt at that (PR #5514) added a tip table, and the review showed why a tip table is the wrong shape for this problem.  The real finding was simpler and worse than the item assumed, and this note records the measurements, the reasoning, and what lands.

## 2. Changes Made

`src/lib/db.ts`

- Migration 109 `audit_events_user_index`: `CREATE INDEX IF NOT EXISTS idx_audit_events_user ON audit_events (user_id)`.
- The chain tip lookup is unchanged in behavior and now says what it depends on: `idx_audit_events_user` carries rowid as the implicit trailing key of the index, so `(user_id, rowid)` is a range seek and the newest entry for the user is reached in one step.  The comment names the test that pins the plan.

`test/audit-chain-plan.test.ts` (new, 3)

- The plan for the tip lookup must be an index seek, never a scan of `audit_events`, and never a temporary B-tree sort (`USE TEMP B-TREE FOR ORDER BY`), because an index that cannot provide the rowid order makes SQLite sort the user's rows.  The fixture has a 6,000-row user and a 40-row user, so a plan change would show, and the test also asserts that the migration created the index.
- The tip is the newest CHAINED row: a row written before the chain columns existed (no `chain_hash`) is stepped over.

## 3. Decisions & Trade-offs

- **The finding.** The tip lookup plans as `SEARCH audit_events USING INDEX idx_audit_events_user (user_id=?)` on the production database and takes 0 ms for the 2,125,419-row user, 0 ms for a 763-row user and 0 ms for an absent user.  That measurement says the plan is fine HERE, and it nearly hid the real problem: `idx_audit_events_user` exists in the production database, a leftover from the 2026 chain-hash security fix (v67), but NO migration creates it.  A fresh or restored database uses `idx_audit_events_user_chain` (user_id, created_at DESC, id DESC) instead and sorts the user's rows in a temporary B-tree: the backwards walk the item was filed about.  The migration makes the plan a property of the schema rather than of one database, and the test pins it.
- **No tip table.** A stored tip only pays off if it can be trusted, and every way of making it trustworthy costs about as much as the lookup it replaces.  The review found the price of trust in four places: the account write fence blocks tip writes under a prepared deletion (an allow-list entry fixes it); a stale tip is trusted over newer audit rows, which a rolling deploy guarantees because the outgoing container keeps committing audit rows and cannot update a table it does not know (a stored rowid plus a newer-row check fixes it, and that check is the seek the tip replaced); an audit row deleted by id leaves the tip pointing at a hash that no longer exists, while the backwards scan re-derives the newest surviving row every time (a delete trigger that repairs the tip fixes it); and a tip-write fault swallowed by the fallback writes an unchained audit row that `verifyAuditChain` skips forever (the fallback has to be narrowed to "the chain columns are absent").  That is two triggers, a fence allow-list entry, a delete-repair path and a read that verifies the tip, on the tamper-evidence path, to remove a dependency a migration and a plan assertion remove instead.
- **No covering index.** An index that carried `chain_hash` would have to put it between `user_id` and rowid, and then it could no longer answer the rowid order without a sort.  The plain `(user_id)` index is the one the query wants, and the lookup fetches the one row it needs.
- **The migration is a no-op in production**, where the index already exists, so the deploy costs nothing there.  On a fresh or restored database it is an ordinary index build.

## 4. Verification State

```bash
npx tsc --noEmit     # clean
npx vitest run test/audit-chain-plan.test.ts test/audit-chain.test.ts   # 5 passed
```

The plan the test pins, on the fixture and on the production ledger, is the same:

```
SEARCH audit_events USING INDEX idx_audit_events_user (user_id=?)
```

Production, read-only on 2026-11-29: the audit table holds 2,516,251 rows, 2,125,419 of them for one user; `sqlite_master` lists `idx_audit_events_user ON audit_events (user_id)` among the audit indexes, and the code that creates it did not exist anywhere in `src/lib/db.ts`.  The tip lookup itself was measured on the production ledger: it plans as `SEARCH audit_events USING INDEX idx_audit_events_user (user_id=?)` with no temporary B-tree sort, and it returns in 0 ms for the 2,125,419-row user, for a 763-row user and for an absent user.  The census population it reads is `chunk_occurrences`, which holds 2,942,016 occurrence rows.

CI: `verify` on the PR is the full gate (lint, tsc, vitest, build).  No iOS files changed.

## 4a. The audit's own prescription, and the owner's sign-off

- F8 in `docs/audits/2026-11-21-zc-backend-perf.md` prescribed a `chain_tip(user_id, chain_hash)` table and recorded that the lookup could not be served by an index as written.  That row is updated with the 2026-11-29 measurement and the reason the prescription is dropped: an index on `user_id` ALONE carries rowid as its implicit trailing key, so it does serve the rowid order.  The audit's own note is corrected in the same file.  - The audit's measurement was right about a database without `idx_audit_events_user`, which is every fresh database, and it missed the production database, which has had that index since 2026.  The difference between those two databases is the whole item.
- **Owner sign-off pending.** ST-4667 item 4 is implemented, but the item is not closed as done until Jay signs off on dropping the `chain_tip` prescription.  The Linear comment on ST-4667 carries the reasoning and the measurements.

## 5. Next Steps & Blockers

1. Merge and confirm the deploy (`bash scripts/verify-deploy-sha.sh`).
2. ST-4667 is then done: items 1 to 3 are absorbed by ST-4689 and ST-4676, item 4 by this PR, item 5 is the owner call on the iOS STOP micro-label, item 6 is filed elsewhere.  The absorption note is the Linear comment on ST-4667.
3. Nothing else is owed on this item.

## 6. Zero-Code Findings

- The audit tip lookup had no plan test.  A plan regression would have shown up only as latency in production, never as a failure.  The new test turns that into a CI failure.
- The production plan for the tip lookup depended on an index that no migration creates.  The production database kept it from the 2026 chain-hash security fix; the code stopped creating it, and nobody noticed because production still had it.  That is the whole item in one sentence.
- The first attempt at this item is in the record: PR #5514, closed with the review findings and this reasoning, so the next session does not try the tip table again.
