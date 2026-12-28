# ST-4558: the reconcile occurrence read stalls the event loop (2026-12-28)

## Symptom
`[slow-sqlite]` showed the occurrence read in `reconcileManagedVectorRecordsUnlocked` blocking the event loop for
up to about 90 s, about once an hour (PagerDuty #810, `/api/health` downtime alerts).

## Change (`src/lib/vector-db.ts`)
- The read runs in 5,000-rowid windows with a yield, abort check and lease check between them. Read-only
  production sample of 40 windows: 114 ms average, 185 ms worst. Total read time does not shrink.
- Every commit is stamped (state, attempt token, updated_at) before the provider inventory. A commit that is new
  or changed by claim time gets no delete, promote or invalidate until the next pass.

## Verify after deploy
Watch `[slow-sqlite]` across two hourly cycles. The `SELECT o.vector_id, o.commit_id` statement should not appear.

## Rollback
Revert the commit. No schema or data change.
