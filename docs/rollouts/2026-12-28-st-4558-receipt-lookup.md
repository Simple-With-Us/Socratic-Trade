# ST-4558: managed receipt lookup stalls the event loop (2026-12-28)

## Symptom
`[slow-sqlite]` shows the committed receipt lookup (`db-vector-commits.ts`, `receiptLookupStatement`) blocking the
event loop for up to about 90 s (PagerDuty #810, `/api/health` downtime alerts).

## Cause
The database has no table statistics. For unscoped lookups of 50 or more ids the planner drove the join from every
committed row in `vector_ingest_commits` instead of the requested `vector_id`s.

## Change
`CROSS JOIN` pins `chunk_occurrences` as the outer loop. Same rows. Read-only production timing: 21 ms for 50 ids,
58 ms for 200, 60 ms for 400.

## Correction
The note in `2026-12-28-st-4558-event-loop-stalls.md` (PR #5630) names the reconcile occurrence read as the second
stalling statement. That was a misidentification: the logs show this lookup, and no reconcile read.

## Verify after deploy
Watch `[slow-sqlite]` across two hourly cycles. The `SELECT o.vector_id, o.commit_id` statement should not appear.

## Rollback
Revert the commit. No schema or data change.
