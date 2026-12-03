# ST-4721 — notification_events gets a measured trigger instead of a standing sweep

## 1. Context & Objective

ST-4681's decision package left notification_events unswept on purpose, and the owner's ruling of Dec 2, 2026 was "no sweep, with a trigger at 250,000 rows or 300 MB".  This change implements that ruling: the table is swept only once it has actually become a problem, and then only for rows the user has acknowledged.

## 2. Changes Made

- `src/lib/db-telemetry-retention.ts`: a fourth sweep in the OD-4 lane.  The trigger is measured (the row count, and the table's own on-disk size through SQLite's dbstat, whose name constraint walks only this table's b-tree), the sweep removes ACKNOWLEDGED rows older than 90 days, the batch primitive keeps the lane's bounded-batch shape and its created_at index, and three env knobs carry the thresholds.
- `test/od4-telemetry-retention.test.ts`: the trigger's measurement (below it nothing is touched, the row trigger, the size trigger), the sweep's acknowledged-only rule, the 0-disables paths, the watermark, and the query plan.
- `docs/rollouts/2026-12-03-zc-notification-events-trigger.md`: this note.

## 3. Decisions & Trade-offs

- The age column is created_at, not acknowledged_at.  The sweep removes rows that are old AND acknowledged, so a row the user acknowledged today is still swept when it is old enough, because it is no longer unread state.  created_at is the indexed column (idx_notification_events_created), so the oldest-N subquery needs no sort and no table scan.
- An unacknowledged row is the user's own unread state and is never swept, whatever its age.
- The trigger is measured, never assumed.  dbstat is an optional SQLite extension, so the size is read in a try/catch and reports 0 when it cannot be measured: fail closed on the size side, with the row trigger carrying the guard on its own.
- The sweep keeps the lane's shape: a 10-minute due watermark, 2,000-row bounded batches, a yield between batches, and one log line per run.  No scheduler.ts edit — runOd4TelemetryRetentionIfDue, which the existing api-health-log lane already calls, now drives it too.
- The lane is quiet by design.  Measured on production (Dec 2, 2026): 7,244 rows, 873 acknowledged, 8.17 MB of text, growing about 1,400 rows a month, so the trigger is about twelve years away.  That is the point of the decision: a standing sweep would be work with nothing to remove.

## 4. Verification State

- `npx vitest run test/od4-telemetry-retention.test.ts` — 33 tests passed.
- `npx tsc --noEmit` — clean.
- `npx eslint src/lib/db-telemetry-retention.ts test/od4-telemetry-retention.test.ts` — 0 errors.

## 5. Next Steps & Blockers

- PR (this one) goes through review and merge, then deploys.
- Nothing in the product depends on the trigger firing; the production measurements are the receipt that the decision is safe.

## 6. Zero-Code Findings

- SQLite's dbstat virtual table pushes its `name` constraint down: measuring one table's on-disk size walks only that table's b-tree, so a per-table size trigger costs about a millisecond on a multi-gigabyte database instead of a full page walk.
- A standing sweep on a table that grows about 1,400 rows a month would have been pure overhead: the row threshold is about twelve years away, and the measured footprint (8.17 MB against a 300 MB threshold) says the same about the size threshold.
