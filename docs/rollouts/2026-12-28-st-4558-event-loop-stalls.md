# ST-4558: a rejected-version count stalls the event loop (2026-12-28)

## Symptom
PagerDuty #810 (server span failure rate) and repeated `/api/health` downtime alerts. `[slow-sqlite]` logged two
statements about once an hour, five minutes apart, each blocking the event loop for up to about 90 s.

## Change (`src/lib/vector-db.ts`)
`managedVersionRejectedUpperBound` stops counting at the top-K cap, the only range its caller uses. All-symbol
counts start from `vector_ingest_commits`. Read-only production timing: 20 to 125 ms, was 70 to 95 s.
The audit field `rejectedVersionUpperBound` is now capped at that value.

## Still open
The second statement, the occurrence read in `reconcileManagedVectorRecordsUnlocked`, is unchanged. Splitting it
needs a revalidation step before any vector delete or promote, so it is a separate change.

## Verify after deploy
Watch `[slow-sqlite]` across the next two hourly cycles. The `COUNT(*) AS rejected` statement should not appear.

## Rollback
Revert the commit. No schema or data change.
