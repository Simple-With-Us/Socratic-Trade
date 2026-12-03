# ST-4721 — notification_events gets a measured trigger instead of a standing sweep

## 1. Context & Objective

ST-4681's decision package left notification_events unswept on purpose, and the owner's ruling of Dec 2, 2026 was "no sweep, with a trigger at 250,000 rows or 300 MB".  This change implements that ruling: the table is swept only once it has actually become a problem, and then only for rows the user has acknowledged.

## 2. Changes Made

- `src/lib/db-telemetry-retention.ts`: a fourth sweep in the OD-4 lane.  The trigger is measured (the rows the sweep could actually remove, and the table's own on-disk size including its index pages, through SQLite's dbstat, whose name constraint walks only this table's b-tree), the sweep removes ACKNOWLEDGED rows older than 90 days and never the permanent option-alert dedupe rows, the batch primitive keeps the lane's bounded-batch shape and its created_at index, and three env knobs carry the thresholds.  The aggregate entry drives it, so the scheduler's single lane reaches it too.
- `test/od4-telemetry-retention.test.ts`: the trigger's measurement (below it nothing is touched, the row trigger over the sweepable rows, the size trigger), the sweep's acknowledged-only rule, the option-alert exclusion, the inside-the-window case, the 0-disables paths, the watermark, the aggregate entry's four tables, and the query plan.
- `docs/rollouts/2026-12-03-zc-notification-events-trigger.md`: this note.

## 3. Decisions & Trade-offs

- The age column is created_at, not acknowledged_at.  The sweep removes rows that are old AND acknowledged, so a row the user acknowledged today is still swept when it is old enough, because it is no longer unread state.  created_at is the indexed column (idx_notification_events_created), so the oldest-N subquery needs no sort and no table scan.
- An unacknowledged row is the user's own unread state and is never swept, whatever its age.  `option_alert` rows are never swept either: they are the PERMANENT option-alert dedupe ledger (read with no time window), so deleting one would let the same alert be delivered again once the reservation TTL lapses.
- The trigger is measured, never assumed, and cheaply.  It counts the rows the sweep could actually REMOVE under the window — acknowledged, older than the cutoff, and not a permanent dedupe row, the SAME predicate the batch delete uses — so a table whose growth is unread user state, or whose acknowledged rows are still inside the window, cannot arm a sweep with provably nothing to remove.  The size trigger reads the table's pages AND its index pages through dbstat, one name-equality query per object, and it also needs removable work, because a table whose bytes are mostly unread or permanent dedupe rows can never come back under the threshold and would otherwise latch the lane armed forever.  The filtered count needs the row data and no index covers it, so it is a full table scan: it is measured only when a cheap counter is within reach of a threshold, because the eligible count can never exceed the row count and the byte trigger needs the bytes — below both thresholds neither trigger can fire.  dbstat is an optional SQLite extension, so the size is read in a try/catch and reports 0 when it cannot be measured: fail closed on the size side, with the row trigger carrying the guard on its own.
- The sweep keeps the lane's shape: a 10-minute due watermark, 2,000-row bounded batches, a yield between batches, and one log line per run.  No scheduler.ts edit — runOd4TelemetryRetentionIfDue, which the existing api-health-log lane already calls, now drives it too.
- The lane is quiet by design.  Measured on production (Dec 2, 2026): 7,244 rows, 873 acknowledged, 8.17 MB of text, growing about 1,400 rows a month, so the trigger is about twelve years away.  That is the point of the decision: a standing sweep would be work with nothing to remove.

## 4. Verification State

- `npx vitest run test/od4-telemetry-retention.test.ts` — 36 tests passed.
- `npx tsc --noEmit` — clean.
- `npx eslint src/lib/db-telemetry-retention.ts test/od4-telemetry-retention.test.ts` — 0 errors.

## 5. Next Steps & Blockers

- PR (this one) goes through review and merge, then deploys.
- Nothing in the product depends on the trigger firing; the production measurements are the receipt that the decision is safe.

## 6. Zero-Code Findings

- SQLite's dbstat virtual table pushes its `name` EQUALITY down to that object's b-tree, so one `WHERE name = ?` query per object measures one table in about a millisecond on a multi-gigabyte database.  The shape of the predicate matters: an `OR`/`LIKE` predicate cannot be pushed down and makes dbstat walk every page of every object instead — the same full walk the repo's own storage-hygiene reader avoids by issuing one equality query per object.
- A standing sweep on a table that grows about 1,400 rows a month would have been pure overhead: the row threshold is about twelve years away, and the measured footprint (8.17 MB against a 300 MB threshold) says the same about the size threshold.  Every acknowledged row in production is one the SYSTEM acknowledged: the 873 acknowledged rows are 622 run_failed and 252 pending_approval rows, which the auto-ack sweep clears because the proposal left "proposed" or the account later succeeded.  So a sweep gated on a USER-acknowledgement marker would have nothing to remove in production, and the lane would be decorative; the rows the auto-ack clears are provably resolved, and removing them is the point.
