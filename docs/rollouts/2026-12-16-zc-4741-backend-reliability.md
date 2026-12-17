# 2026-12-16 - zc-4741-backend-reliability

## Summary

Backend reliability batch of ST-4741 (report `docs/reports/2026-12-16-app-improvement-report.md`, section 2, items 2.2-2.8), landed in lane `zc-4741-backend-reliability` on branch `zc/4741-backend-reliability` (base `e7f292ad8`).  Four additive schema migrations (117-120), fire-and-forget notification delivery for every notification sent inside an account-mutation lease, reconcile-lane failure escalation, a stuck-fill write skip, SQL-aggregate cap and red-team stats, a cheaper placement-error reconcile, a sector-cap query prefetch, and an indexed stale-run liveness check.  Every behavior change carries a test that fails without the change.

## Context and Objective

The 2026-12-16 improvement report identified hot paths that JSON.parse whole blobs per call, awaited network delivery inside serialized mutation leases, and left a protective reconcile lane without streak alarms.  The objective: keep every observable behavior identical while removing the per-tick waste and the silent-failure modes.  All changes are additive; no destructive migration and no table rewrite.

## Changes Made

### Migrations (all additive, idempotent, `src/lib/db.ts`)

- **117 `notification_events_fingerprint`** - `notification_events.fingerprint` TEXT + `idx_notification_events_user_fingerprint (user_id, fingerprint)`. **Old-row exclusion choice: no backfill.** Rows written before 117 keep fingerprint NULL; the dedup reader (`recentRepeatNotificationSent`) first does one indexed seek, then falls back to the old bounded 200-row re-derivation scan restricted to `fingerprint IS NULL` rows.  The fallback's `created_at` cooldown window shrinks the legacy set to zero on its own, so the scan disappears naturally and no boot-time write is spent on it.
- **118 `trade_proposals_side_column`** - `trade_proposals.side` TEXT. **Backfill: boot-time `UPDATE ... SET side = json_extract(proposal, '$.side') WHERE side IS NULL AND json_extract(...) IS NOT NULL`** (self-guarding, mirrors the migration-72 symbol-column precedent).  Reader fallback for rows that are still NULL: the original per-row JSON derivation in `db-execution.ts`.
- **119 `trade_proposals_red_team_columns`** - `red_team_available` INTEGER (JSON booleans only: `json_extract IN (0,1)` is exactly the values the JS reader accepted for `typeof available === "boolean"`), `red_team_failure_kind` TEXT, `red_team_model` TEXT, with the same self-guarding JSON backfill.  The reader keeps the empty-to-'unavailable' fallback and the `canonicalModelId` normalization; only failure rows (bounded by the window) reach JS.
- **120 `audit_events_run_id_column`** - `audit_events.run_id` TEXT + `idx_audit_events_run_created (run_id, created_at)`. **No backfill; writer plumbing**: `audit()` stamps `run_id` from the payload object (a property read, not a JSON round trip) on every write, so the sweep's liveness check is an index seek.  Rows predating 120 are excluded from the recency check by `created_at` anyway; a run's receipt `lastStep` degrades to null for at most the one run spanning the deploying restart. `sweepStaleRunningRuns` (`db-execution.ts`) reads the column for both its liveness check and its ST-4713 `lastStep` lookup.

### Fire-and-forget notifications (report 2.2)

- `sendNotificationFireAndForget(input, options, context)` in `src/lib/notifications.ts`: `void sendNotification(...).catch(err => logError("notification.send", {event, type, title, ...context, error}))`.  The promise is tracked, so a delivery failure can never become an unhandled rejection; the already-committed durable state is untouched.
- **17 sites converted** in `executeProposal`'s `withAccountMutation` callback (`src/lib/strategy-execution.ts`, the 1329-1752 band) and **15 sites** in the autonomous placement lane (`src/lib/strategy.ts` runStrategyOnce, the 5110-5548 lease callback).  Every converted site's durable write (proposal status, audit row, fill receipt) already precedes the notification and none reads the delivery result, verified site by site.
- **Kept awaited (noted):** every `await sendNotification` outside those two lease callbacks (protective-exit paths, escalation advisories in `escalateAgedPendingFills`, run-level kill-switch alerts, and the route-level send paths) - those are outside the mutation lease or genuinely advisory-then-continue paths the brief scoped out.  No converted site's result feeds an HTTP response or control flow.

### Reconcile-lane escalation (report 2.6)

- `src/lib/scheduler.ts`: the pending-fill-reconcile lane now gets `onOk: recordLaneRecovery("pending-fill reconcile", key)` and `onError: recordLaneFailure("pending-fill reconcile", key, err)`, the same streak-alarm contract as the stale-limit and synthetic-stop sibling lanes (lane_degraded at the threshold, cleared on the first healthy pass).
- `src/lib/strategy-execution.ts`: `reconcilePendingReceipts`'s whole-pass catch additionally does `recordBrokerCall("unknown", "reconcilePendingFills", 0, "failure")` + `logError("broker.call", ...)`, the same shape as the sibling stale-placing sweep's catch, so a days-long reconcile outage reaches Sentry instead of only the console.

### Stuck-fill write skip (report 2.5)

- `src/lib/strategy-execution.ts`: the executed-but-unpriced branch serializes the freshly built `raw` and compares it against the stored `fill.raw`; a byte-identical result (a no-progress pass - `reconciliationRaw` is a pure spread plus snapshot with no timestamps) skips the `updateFillEvent` write entirely.  Prod evidence: ~1,440 identical writes/day per stuck fill.

### Cap aggregates in SQL (report 2.3)

- `src/lib/db-execution.ts`: `dailyExecutionStats` and `notionalInLastMinutes` share `capWindowStats` - one grouped SQL scan computing orderCount, openingOrderCount and the opening-notional SUM over the `side` column. **Fallback for pre-backfill rows:** rows with `side IS NULL` still run the original JSON derivation; opening rows whose `estimated_notional` is NULL (e.g. the mobile staging path persists the column only when a fresh review returned a positive estimate) keep the reader's `dollarAmount, else quantity*limitPrice` fallback INSIDE the SQL SUM via a short-circuiting CASE/COALESCE, so the cap can never silently undercount.

### Red-team columns (report 2.4)

- `src/lib/db-proposals.ts`: `getRedTeamCriticFailureStats` is now one grouped SQL scan (GROUP BY the same empty-to-'unavailable' kind expression the JS reader used); only failure rows reach the JS `canonicalModelId` normalization, keeping byAttribution/topFailure identical. `dashboard.ts:1914` is a pure consumer and needs no change.  Columns are stamped at **insert** (`insertProposal`) **and at both blob-replacing update paths** - `updatePendingProposalReprice` (unconditional re-stamp from the new blob, because `retryProposalRedTeam` attaches a fresh verdict through exactly this path) and `claimProposalForExecution` (COALESCE-keep, matching that statement's other derived columns).

### Placement-error reconcile (report 2.7)

- `reconcilePlacementError` (`src/lib/strategy-execution.ts`): the fixed 1000ms sleep is now `PLACEMENT_RECONCILE_LIST_INDEX_DELAY_MS` (300ms, exported) plus ONE adaptive re-listing - absence after the first look takes a second 300ms wait and a fresh listing before any conclusion; a second listing failure stays uncertain.  The race guard keeps its two-looks-over-time shape (a just-placed order that indexes late can still never resolve not_placed off a fast negative), and the found path waits 300ms instead of 1000ms.

### Escalation reuses the in-scope pending list (report 2.8)

- `escalateAgedPendingFills` takes the `pending` array the calling pass already loaded; every candidate id comes from that list and each candidate's raw was last written by that same pass, so the re-query was a duplicate read per tick.

### Sector-cap prefetch (report 2.9)

- `src/lib/policy.ts`: `projectedSectorExposurePct` prefetches the proposal symbol plus every held symbol's sector with ONE `imported_securities_ref` IN(...) query (`sectorPrefetchForSymbols`, capped at 900 parameters defensively, empty map on DB error) and `sectorForSymbol` consults the map instead of one per-position query, keeping the identical resolution order (position.sector, market scan, then the table).

## Files

- `src/lib/db.ts` (migrations 117-120, `extractAuditRunId`, audit writer)
- `src/lib/db-notifications.ts` (fingerprint insert param)
- `src/lib/notifications.ts` (fingerprint persistence at `record`, indexed dedup seek + NULL-fingerprint fallback, `sendNotificationFireAndForget`)
- `src/lib/db-proposals.ts` (`deriveProposalSide`, `deriveRedTeamVerdictColumns`, SQL stats, insert + both update-path stamps)
- `src/lib/db-execution.ts` (`capWindowStats`, run_id sweep lookups)
- `src/lib/scheduler.ts` (lane escalation wiring)
- `src/lib/strategy-execution.ts` (17 fire-and-forget sites, catch logging, write skip, adaptive re-listing, pending reuse)
- `src/lib/strategy.ts` (15 fire-and-forget sites)
- `src/lib/policy.ts` (sector prefetch)
- Tests: `test/st-4741-backend-reliability.test.ts` (new, 16 cases), `test/st-4741-placement-reconcile-adaptive.test.ts` (new, 7 cases), plus fixture reconciliation in 14 existing suites listed under Verification.

## Decisions and Trade-offs

- **Fingerprint: no backfill, bounded legacy scan** (117) versus a boot-time rewrite of delivered-notification history: the scan is bounded (LIMIT 200), only touches NULL-fingerprint rows, and decays to zero through its own cooldown window.
- **Side: backfilled at boot** (118) because the cap reader must stay exact; the reader ALSO keeps a JSON fallback for any still-NULL row, so a partially backfilled database can never undercount.
- **estimated_notional deliberately NOT rewritten in migration 118**: the column is read for display elsewhere, so the backfill does not fabricate values into it; the cap's dollarAmount fallback lives in the read path instead (short-circuited, so only NULL-notional rows touch the JSON).
- **Red-team update-path stamping**: `updatePendingProposalReprice` re-stamps unconditionally (a verdict absent from the new blob must not survive from the old one - the red-team retry drops stale verdicts faithfully); `claimProposalForExecution` uses COALESCE-keep because its blob argument is optional and that statement's every other derived column keeps the same contract.
- **Run_id: no json_extract fallback in the sweep** (120): adding one would reintroduce the per-row scan the column removes.  Rows written before 120 are excluded from the sweep's recency check by `created_at` regardless; two existing suites' raw-SQL activity fixtures were updated to stamp `run_id` the way production's `audit()` writer does.
- **Fire-and-forget kept scoped to the two lease callbacks** per the brief: the remaining awaited sites sit outside account-mutation leases (protective exits, escalation advisories, route-level sends) or feed the caller.
- **Verification ran on Node v22** (the lane host's runtime; `.nvmrc` pins 26 for CI/production).  Nothing in this batch depends on Node 26 behavior; CI's `verify` gate runs the pinned 26.
- Money-path note: no live broker call was added or changed; the only placement-path behavior change (item 7) shortens a sleep and adds a read-only re-listing.

## Verification State

- `npx tsc --noEmit` - clean.
- `npx eslint` on all 9 touched source files and all 16 touched test files - 0 errors (56 warnings, all pre-existing grandfathered debt; none on lines this batch touched).
- Targeted `npx vitest run` over every suite exercising the touched modules - 104 files, 1501 tests, all passing, including the two new suites (16 + 7 cases).  Suites whose fixtures were reconciled: `stale-running-runs`, `strategy-run-restart-retry` (run_id-stamped activity rows), `persistence-hardening` (latest-migration pin 116 -> 120), `order-confirmation-status`, `mobile-trade-commands`, `strategy-money-path-f-g`, `capture-routing-split`, `liveness-sentry-dedupe`, `liveness-warning-escalation`, `run-failure-watchdog`, `rag-ingest-budget-sentry-cooldown`, `rag-ingest-budget-sentry-rollup`, `vector-db-lease-fencing`, `price-alerts-evaluation`, `rag-ingest-budget-accounting` (notifications-mock export list learned `sendNotificationFireAndForget`, delegating to the same mock so existing assertions hold).
- The new race-guard test fails without item 7 (it asserts a second-listing recovery plus call count 2); the cap undercount guard fails without the SQL fallback chain (asserts dollarAmount counts when the column is NULL); the fingerprint test asserts the stamped column and the suppressed second delivery; the red-team reprice test fails without the update-path re-stamp; the stuck-fill test asserts zero `UPDATE fill_events` statements on no-progress passes.
- Full-repo gates (`npm test`, `npm run build`) are left to CI's `verify` on the PR; this lane ran the targeted set above.

## Next Steps

- Coordinator opens the PR (this lane does not open one); merge lands migrations 117-120 on the next deploy (SQLite `ALTER TABLE ADD COLUMN` + `CREATE INDEX IF NOT EXISTS` on notification_events, trade_proposals and audit_events; the 118/119 backfills run inside the same boot migrate pass).
- After deploy, optionally watch `notification.send` Sentry events for the first fire-and-forget delivery failures and `lane_degraded` for `pending-fill reconcile` to confirm the new observability is quiet on healthy lanes.

## Blockers

- None.  (The inherited working tree's strategy-execution/strategy hunks were mid-edit corruption - orphaned context-object literals at wrong offsets, zero valid call sites converted - and were reverted to HEAD and re-implemented; the six sibling files' inherited work was audited hunk by hunk, kept, and corrected in two places: the cap SUM's NULL-notional handling and the missing update-path column stamps.)

## Zero-Code Findings

- `dashboard.ts:1914` (brief item 6's second citation) is only a consumer of `getRedTeamCriticFailureStats`; the aggregation lived solely in `db-proposals.ts` and is fully converted.
- `ops-runs.ts:1361` reads `json_extract(proposal, '$.redTeamVerdict')` for the ops-run report - a separate bounded reader outside this batch's scope, left untouched.

CI trigger note: the original push to this branch rode a workflow-token credential that suppresses Actions triggers (the ST-4551/ST-4568 pattern), so this line is the triggering push that lets verify-hosted run on the head.
