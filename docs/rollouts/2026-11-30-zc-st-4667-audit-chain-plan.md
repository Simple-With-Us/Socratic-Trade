# 2026-11-30 [ZC:   RR.3.S] ST-4667 item 4: the audit chain tip stays a seek, and the plan is pinned

Parent: ST-4667 (residuals from the ST-4662 wave).  Linear: ST-4667.  Supersedes PR #5514, which was closed without landing.

## 1. Context & Objective

ST-4667 item 4 was the backend F8 residual from the 2026-11-21 backend audit: carry the per-user tip hash in a `chain_tip(user_id, chain_hash)` table when the audit chain region is next touched.

The first attempt at that (PR #5514) added the table, and the review showed why a tip table is the wrong shape for this problem.  This note records the measurements, the reasoning, and what lands instead.

## 2. Changes Made

`src/lib/db.ts`

- The chain tip lookup is unchanged in behavior and now says what it depends on: `idx_audit_events_user` carries rowid as the implicit trailing key of the index, so `(user_id, rowid)` is a range seek and the newest entry for the user is reached in one step.  The comment names the test that pins the plan.

`test/audit-chain-plan.test.ts` (new, 2)

- The plan for the tip lookup must be an index seek, never a scan of `audit_events`.  The fixture has a 6,000-row user and a 40-row user, so a plan change would show.
- The tip is the newest CHAINED row: a row written before the chain columns existed (no `chain_hash`) is stepped over.

## 3. Decisions & Trade-offs

- **No tip table.** A stored tip only pays off if it can be trusted, and every way of making it trustworthy costs about as much as the lookup it replaces.  The tip read is one index seek plus one row fetch, which is exactly what the backwards scan is on this schema.  The review found the price of trust in four places: the account write fence blocks tip writes under a prepared deletion (an allow-list entry fixes it); a stale tip is trusted over newer audit rows, which a rolling deploy guarantees because the outgoing container keeps committing audit rows and cannot update a table it does not know (a stored rowid plus a newer-row check fixes it, and that check is the seek the tip replaced); an audit row deleted by id leaves the tip pointing at a hash that no longer exists, while the backwards scan re-derives the newest surviving row every time (a delete trigger that repairs the tip fixes it); and a tip-write fault swallowed by the fallback writes an unchained audit row that `verifyAuditChain` skips forever (the fallback has to be narrowed to "the chain columns are absent").
  That is two triggers, a fence allow-list entry, a delete-repair path and a read that verifies the tip, on the tamper-evidence path, to remove a dependency a plan assertion can pin.
- **Measurements, 2026-11-29, read-only on production.** The tip lookup planned as `SEARCH audit_events USING INDEX idx_audit_events_user (user_id=?)` and took 0 ms for the 2,125,419-row user, 0 ms for a 763-row user and 0 ms for an absent user.  The item was filed as "L today / M over years"; the measurement agrees with "L today" and the plan is a seek, not a scan.  The plan is what the new test pins.
- **If the owner wants the plan to stop depending on that index at all**, the alternative is a covering partial index (`audit_events (user_id, rowid DESC, chain_hash) WHERE chain_hash IS NOT NULL`), which answers the lookup from the index alone with no table fetch.  It is not in this change because building it holds the write lock for the length of the build (tens of seconds over 2.5M rows), and a rolling deploy has the outgoing container still writing.  That belongs in a deliberate off-hours step with the app's write path protected, not in a deploy.

## 4. Verification State

```bash
npx tsc --noEmit     # clean
npx vitest run test/audit-chain-plan.test.ts test/audit-chain.test.ts   # 4 passed
```

The plan the test pins, on a fixture and on the production ledger, is the same:

```
SEARCH audit_events USING INDEX idx_audit_events_user (user_id=?)
```

CI: `verify` on the PR is the full gate (lint, tsc, vitest, build).  No iOS files changed.

## 5. Next Steps & Blockers

1. Merge and confirm the deploy (`bash scripts/verify-deploy-sha.sh`).
2. ST-4667 is then done: items 1 to 3 are absorbed by ST-4689 and ST-4676, item 4 by this PR, item 5 is the owner call on the iOS STOP micro-label, item 6 is filed elsewhere.  The absorption note is the Linear comment on ST-4667.
3. Optional and owner-decided: the covering partial index, as an off-hours step, if the plan should stop depending on `idx_audit_events_user`.

## 6. Zero-Code Findings

- The audit tip lookup had no plan test.  A plan regression would have shown up only as latency in production, never as a failure.  The new test turns that into a CI failure.
- The first attempt at this item is in the record: PR #5514, closed with the review findings and this reasoning, so the next session does not try the tip table again.
