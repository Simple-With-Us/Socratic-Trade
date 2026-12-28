# ST-4558: two SQLite reads stall the event loop (2026-12-28)

## Symptom
PagerDuty #810 (server span failure rate) and repeated `/api/health` downtime alerts. `[slow-sqlite]` logged two
statements about once an hour, five minutes apart, each blocking the event loop for up to about 90 s.

## Change (`src/lib/vector-db.ts`)
- `managedVersionRejectedUpperBound` stops counting at the top-K cap, the only range its caller uses. All-symbol
  counts start from `vector_ingest_commits`. Read-only production timing: 20 to 125 ms, was 70 to 95 s.
  The audit field `rejectedVersionUpperBound` is now capped at that value.
- `reconcileManagedVectorRecordsUnlocked` reads occurrences in 5,000-rowid windows and yields between them.
  Read-only production sample of 40 windows: 114 ms average, 185 ms worst. Total read time does not shrink.

## Verify after deploy
Watch `[slow-sqlite]` across the next two hourly cycles. Neither statement should appear.

## Rollback
Revert the commit. No schema or data change.
