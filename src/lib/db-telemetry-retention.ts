// db-telemetry-retention.ts — bounded FIFO retention for operational telemetry.
//
// ST-4681 (OD-4, owner-approved Tue, Nov 24, 2026): FIFO retention for operational telemetry
// ONLY.  The owner-approved scope is exactly these tables:
//   - provider_dispatch_attempts  (30d, PROVIDER_DISPATCH_ATTEMPTS_RETENTION_DAYS)
//   - provider_usage_outbox       (14d, PROVIDER_USAGE_OUTBOX_RETENTION_DAYS, delivered-only)
//   - sec_ingest_task_attempts    (30d, SEC_INGEST_TASK_ATTEMPTS_RETENTION_DAYS)
//
// Keep-forever tables this module MUST NEVER touch: audit_events, llm_usage, rag_usage,
// strategy_runs, portfolio_snapshots, headline_first_seen, task_journal, and all learning
// tables.  notification_events is NOT swept on a standing schedule: every row is a user-visible
// alert-center / Activity Notifications row that doubles as its own delivery ledger entry, and
// the delivery-telemetry-vs-user-visible split is not provable.  It IS swept under a MEASURED
// trigger, and only for rows the user has acknowledged (ST-4721, owner ruling of Dec 2, 2026) —
// see section 4.  Evidence + reasoning:
// docs/rollouts/2026-11-24-zc-od4-telemetry-retention.md (Zero-Code Finding) and
// docs/rollouts/2026-12-03-zc-notification-events-trigger.md.
//
// Every sweep mirrors the api_health_log template (db-health-retention.ts, ST-4644) exactly:
// a due-watermark (10 min), an env knob where 0 disables, 2,000-row bounded batches served by
// a created_at/finished_at index, an event-loop yield between batches (the ST-4635 hard
// constraint), and one log line per run.  Rows with a NULL age timestamp can never match a
// `col < cutoff` comparison and are additionally guarded explicitly where the column is
// nullable, so in-flight rows are never deleted.
//
// Wiring: runApiHealthLogRetentionIfDue() in db-health-retention.ts is the ONE exported
// periodic entry the scheduler already calls (scheduler.ts, journalLane
// "api-health-log-retention").  It invokes runOd4TelemetryRetentionIfDue() from this module,
// so no scheduler.ts edit is needed.

import { getDb } from "./db";
import { getInternalSetting, setInternalSetting } from "./db-settings";
import { yieldEventLoop } from "./slow-sync-guard";

/** Rows deleted per batch — same bound as the api_health_log template. */
export const TELEMETRY_SWEEP_BATCH_LIMIT = 2_000;

/** Batches per run.  20 x 2000 = 40k rows per pass — the run yields between batches. */
export const TELEMETRY_SWEEP_MAX_BATCHES = 20;

/** How often each sweep is allowed to run (same cadence as the api_health_log lane). */
const RETENTION_INTERVAL_MS = 10 * 60_000;

/**
 * `0` disables a sweep entirely; a missing/invalid value falls back to the default.
 * Mirrors apiHealthLogRetentionDays() byte-for-byte in shape.
 */
/**
 * Upper bound (10 years). Days beyond this would push `now - days*86_400_000` outside the Date
 * range and throw RangeError inside telemetryRetentionCutoff, stalling the sweep forever; a
 * fraction is floored so the whole-day contract holds. Env parsing AND the cutoff builder both
 * clamp so no caller path can overflow the Date constructor.
 */
const RETENTION_DAYS_MAX = 3650;

export function telemetryRetentionDaysFromEnv(envName: string, defaultDays: number): number {
  const raw = process.env[envName];
  if (raw === undefined || raw.trim() === "") return defaultDays;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return defaultDays;
  // Non-finite days return the epoch cutoff above; finite days clamp to RETENTION_DAYS_MAX
  // so an absurd retention window cannot outlive the design bound.
  return Math.min(Math.floor(parsed), RETENTION_DAYS_MAX);
}

/**
 * Cutoff ISO timestamp `days` before `now` (ISO strings compare correctly). Clamped defensively:
 * a NON-FINITE `days` is a configuration error, not a zero window — it must never collapse the
 * cutoff to `now` (that would mark every older row deletable). Non-finite input returns the epoch
 * cutoff so the sweep deletes nothing, and callers keep the explicit `days <= 0` disable path.
 */
export function telemetryRetentionCutoff(now: number, days: number): string {
  if (!Number.isFinite(days)) return "1970-01-01T00:00:00.000Z";
  const safeDays = Math.min(Math.max(Math.floor(days), 0), RETENTION_DAYS_MAX);
  return new Date(now - safeDays * 24 * 60 * 60_000).toISOString();
}

/** True when the sweep is due (never run before, or the interval has elapsed). */
function isSweepDue(lastRunKey: string, now: number = Date.now()): boolean {
  try {
    const last = getInternalSetting<string>(lastRunKey);
    if (!last) return true;
    const lastMs = Date.parse(last);
    if (!Number.isFinite(lastMs)) return true;
    return now - lastMs >= RETENTION_INTERVAL_MS;
  } catch {
    return true;
  }
}

/**
 * Loop ONE sweep's bounded batches until drained or the per-run cap, yielding between batches.
 * `runBatch` must delete at most `batchLimit` of the OLDEST eligible rows and return the count.
 */
async function sweepBatches(
  runBatch: (batchLimit: number) => number,
  maxBatches = TELEMETRY_SWEEP_MAX_BATCHES
): Promise<number> {
  let deleted = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    const changes = runBatch(TELEMETRY_SWEEP_BATCH_LIMIT);
    deleted += changes;
    if (changes < TELEMETRY_SWEEP_BATCH_LIMIT) break; // drained
    // Yield between batches so a big backlog never pins the event loop (ST-4635).
    await yieldEventLoop();
  }
  return deleted;
}

/** Run `sweep` when due, stamp the watermark after it, and log one line.  Never throws. */
async function runDueSweep(
  label: string,
  lastRunKey: string,
  now: number,
  sweep: () => Promise<number>
): Promise<number | null> {
  try {
    if (!isSweepDue(lastRunKey, now)) return null;
    const deleted = await sweep();
    // Watermark AFTER the sweep (template rule): a failed sweep leaves the lane due so the
    // backlog is retried on the next tick instead of being suppressed for the whole interval.
    setInternalSetting(lastRunKey, new Date(now).toISOString());
    console.log(`[${label}] deleted=${deleted}`);
    return deleted;
  } catch (err) {
    console.error(`[${label}] sweep error:`, err instanceof Error ? err.message : err);
    return null;
  }
}

// ---------------------------------------------------------------------------
// 1. provider_dispatch_attempts — 30d FIFO on created_at (idx_pda_created_at).
// ---------------------------------------------------------------------------
// The ledger's durable purpose (idempotency replay, quota windows, cost caps) is all
// time-scoped: the reserve() queries sum units/cost over windows of at most 24h and replay is
// keyed on rows the same request would have just written.  A 30-day-old attempt — settled,
// cancelled, or reconciled-to-unknown long before any lease could still be live — is pure
// operational telemetry.  created_at is NOT NULL in the schema, so no row can slip the guard.

export const PROVIDER_DISPATCH_ATTEMPTS_RETENTION_DAYS_DEFAULT = 30;
const PROVIDER_DISPATCH_ATTEMPTS_LAST_RUN_KEY = "providerdispatchattempts:lastRunAt";

export function providerDispatchAttemptsRetentionDays(): number {
  return telemetryRetentionDaysFromEnv(
    "PROVIDER_DISPATCH_ATTEMPTS_RETENTION_DAYS",
    PROVIDER_DISPATCH_ATTEMPTS_RETENTION_DAYS_DEFAULT
  );
}

export function providerDispatchAttemptsRetentionCutoff(
  now: number = Date.now(),
  days = providerDispatchAttemptsRetentionDays()
): string {
  return telemetryRetentionCutoff(now, days);
}

/**
 * DELETE ONE bounded batch of the oldest attempts older than `cutoffIso`. Rows that
 * `account-deletion.ts` counts as ACTIVE provider dispatches (`reserved`, `dispatched`, or
 * `unknown` + `stale-owner-unresolved`) are NEVER deleted regardless of age — the deletion gate
 * treats them as pending money-path accounting with no time bound, so pruning them would silently
 * drop a user's account-deletion block. Settled/cancelled/failed rows and fully reconciled unknowns
 * are pure telemetry and age out normally.
 */
export function sweepProviderDispatchAttemptsBatch(
  cutoffIso: string,
  batchLimit = TELEMETRY_SWEEP_BATCH_LIMIT
): number {
  const result = getDb()
    .prepare(
      `DELETE FROM provider_dispatch_attempts WHERE rowid IN (
         SELECT rowid FROM provider_dispatch_attempts
         WHERE created_at IS NOT NULL AND created_at < ?
           AND NOT (
             status IN ('reserved','dispatched')
             OR (status = 'unknown' AND outcome_code = 'stale-owner-unresolved')
           )
         ORDER BY created_at ASC LIMIT ?
       )`
    )
    .run(cutoffIso, batchLimit);
  return result.changes;
}

export async function sweepProviderDispatchAttemptsRetention(
  now: number = Date.now(),
  days = providerDispatchAttemptsRetentionDays()
): Promise<number> {
  if (days <= 0) return 0; // retention disabled by configuration
  const cutoffIso = providerDispatchAttemptsRetentionCutoff(now, days);
  return sweepBatches((limit) => sweepProviderDispatchAttemptsBatch(cutoffIso, limit));
}

export async function runProviderDispatchAttemptsRetentionIfDue(
  now: number = Date.now()
): Promise<number | null> {
  return runDueSweep(
    "provider-dispatch-attempts-retention",
    PROVIDER_DISPATCH_ATTEMPTS_LAST_RUN_KEY,
    now,
    () => sweepProviderDispatchAttemptsRetention(now)
  );
}

// ---------------------------------------------------------------------------
// 2. provider_usage_outbox — 14d FIFO on created_at (idx_puo_created_at), DELIVERED rows only.
// ---------------------------------------------------------------------------
// Two rules, both provable from this module's own reads:
//
// (a) SETTLED only.  The outbox has no delivery-state column: rows are inserted exclusively by
//     insertUsageOutbox() (db-provider-dispatch.ts), which runs only inside settleProviderDispatch
//     and the lease-expiry reconcile path — i.e. after the attempt reached a terminal outcome —
//     and the schema CHECK constrains `outcome` to ('succeeded','failed','unknown'), all terminal.
//     A row that could not exist by construction today is still refused by the explicit predicate,
//     so a future writer relaxation cannot make the sweep delete a pending row.
//
// (b) DELIVERED only.  Usage Monitor replay (usage-monitor-replay.ts) is the outbox's only
//     consumer; it groups whole closed windows [startIso, endIso), sends them, and advances the
//     settings-table watermark cursor to the LAST row of the acknowledged window only after the
//     send is acknowledged (a collision-skip is itself proof of prior delivery).  created_at can
//     never be backdated (the writer stamps settlement time), so any row with
//     created_at < watermark.createdAt lay in an already-delivered window.  With no valid
//     watermark the sweep deletes NOTHING (fail-closed: nothing is provably delivered).
//
// The effective cutoff is min(retention window cutoff, watermark.createdAt); rows at or after
// the watermark are pending/unsent and are never deleted.

export const PROVIDER_USAGE_OUTBOX_RETENTION_DAYS_DEFAULT = 14;
const PROVIDER_USAGE_OUTBOX_LAST_RUN_KEY = "providerusageoutbox:lastRunAt";

/**
 * Settings key of the Usage Monitor replay watermark for this ledger.  Duplicated from
 * USAGE_MONITOR_REPLAY_WATERMARK_KEYS.provider (usage-monitor-replay.ts) because that module is
 * deliberately lazy-imported at startup (background-worker-startup.ts) and this retention module
 * must not drag its dependency graph into the db layer; the equality is pinned by a test.
 */
export const PROVIDER_USAGE_OUTBOX_REPLAY_WATERMARK_KEY =
  "usage_monitor_replay:provider_usage_outbox:watermark:v1";

/** Terminal dispatch outcomes — every outbox row is one settled attempt's usage record. */
const OUTBOX_TERMINAL_OUTCOMES = ["succeeded", "failed", "unknown"] as const;

export function providerUsageOutboxRetentionDays(): number {
  return telemetryRetentionDaysFromEnv(
    "PROVIDER_USAGE_OUTBOX_RETENTION_DAYS",
    PROVIDER_USAGE_OUTBOX_RETENTION_DAYS_DEFAULT
  );
}

/**
 * The delivered-through watermark cursor as an ISO created_at bound, or null when the replay
 * lane has never acknowledged anything (corrupt/missing value counts as never acknowledged).
 */
export function providerUsageOutboxDeliveredThrough(now: number = Date.now()): string | null {
  try {
    // Replay writes the cursor with raw SQL as a JSON object; getInternalSetting JSON-parses the
    // stored value, so it arrives already parsed (a string would be a corrupt shape -> null).
    const parsed = getInternalSetting<{ createdAt?: unknown; id?: unknown }>(
      PROVIDER_USAGE_OUTBOX_REPLAY_WATERMARK_KEY
    );
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.createdAt !== "string" || parsed.createdAt.length === 0) return null;
    if (typeof parsed.id !== "string" || parsed.id.length === 0) return null;
    if (!Number.isFinite(Date.parse(parsed.createdAt))) return null;
    return new Date(parsed.createdAt).toISOString();
  } catch {
    return null;
  }
}

/**
 * Effective delete bound: older than the retention window AND strictly before the delivered
 * watermark.  Returns null when nothing is provably deletable (disabled, or no watermark).
 */
export function providerUsageOutboxEffectiveCutoff(
  now: number = Date.now(),
  days = providerUsageOutboxRetentionDays()
): string | null {
  if (days <= 0) return null;
  const delivered = providerUsageOutboxDeliveredThrough();
  if (!delivered) return null;
  const windowCutoff = telemetryRetentionCutoff(now, days);
  return windowCutoff < delivered ? windowCutoff : delivered;
}

/** DELETE ONE bounded batch of settled, delivered outbox rows older than `cutoffIso`. */
export function sweepProviderUsageOutboxBatch(
  cutoffIso: string,
  batchLimit = TELEMETRY_SWEEP_BATCH_LIMIT
): number {
  const placeholders = OUTBOX_TERMINAL_OUTCOMES.map(() => "?").join(", ");
  const result = getDb()
    .prepare(
      `DELETE FROM provider_usage_outbox WHERE rowid IN (
         SELECT rowid FROM provider_usage_outbox
         WHERE created_at IS NOT NULL AND created_at < ?
           AND outcome IN (${placeholders})
         ORDER BY created_at ASC LIMIT ?
       )`
    )
    .run(cutoffIso, ...OUTBOX_TERMINAL_OUTCOMES, batchLimit);
  return result.changes;
}

export async function sweepProviderUsageOutboxRetention(
  now: number = Date.now(),
  days = providerUsageOutboxRetentionDays()
): Promise<number> {
  const cutoffIso = providerUsageOutboxEffectiveCutoff(now, days);
  if (!cutoffIso) return 0; // disabled, or nothing provably delivered
  return sweepBatches((limit) => sweepProviderUsageOutboxBatch(cutoffIso, limit));
}

export async function runProviderUsageOutboxRetentionIfDue(
  now: number = Date.now()
): Promise<number | null> {
  return runDueSweep(
    "provider-usage-outbox-retention",
    PROVIDER_USAGE_OUTBOX_LAST_RUN_KEY,
    now,
    () => sweepProviderUsageOutboxRetention(now)
  );
}

// ---------------------------------------------------------------------------
// 3. sec_ingest_task_attempts — 30d FIFO on finished_at, finished attempts only.
// ---------------------------------------------------------------------------
// One row per ingest-task attempt (db-rag-ingest.ts claim writer).  started_at/heartbeat_at are
// stamped when the attempt begins; finished_at is written when the attempt ends and is NULL while
// the attempt is still live.  Ageing on finished_at (never started_at) means an in-flight or
// wedged-but-renewing attempt cannot be deleted, and the explicit NULL guard means unfinished
// attempts — however ancient — are always kept.  The task row itself (sec_ingest_tasks) and its
// FK cascade are untouched; this prunes only the per-attempt history of closed attempts.

export const SEC_INGEST_TASK_ATTEMPTS_RETENTION_DAYS_DEFAULT = 30;
const SEC_INGEST_TASK_ATTEMPTS_LAST_RUN_KEY = "secingesttaskattempts:lastRunAt";

export function secIngestTaskAttemptsRetentionDays(): number {
  return telemetryRetentionDaysFromEnv(
    "SEC_INGEST_TASK_ATTEMPTS_RETENTION_DAYS",
    SEC_INGEST_TASK_ATTEMPTS_RETENTION_DAYS_DEFAULT
  );
}

export function secIngestTaskAttemptsRetentionCutoff(
  now: number = Date.now(),
  days = secIngestTaskAttemptsRetentionDays()
): string {
  return telemetryRetentionCutoff(now, days);
}

/** DELETE ONE bounded batch of the oldest FINISHED attempts older than `cutoffIso`. */
export function sweepSecIngestTaskAttemptsBatch(
  cutoffIso: string,
  batchLimit = TELEMETRY_SWEEP_BATCH_LIMIT
): number {
  const result = getDb()
    .prepare(
      `DELETE FROM sec_ingest_task_attempts WHERE rowid IN (
         SELECT rowid FROM sec_ingest_task_attempts
         WHERE finished_at IS NOT NULL AND finished_at < ?
         ORDER BY finished_at ASC LIMIT ?
       )`
    )
    .run(cutoffIso, batchLimit);
  return result.changes;
}

export async function sweepSecIngestTaskAttemptsRetention(
  now: number = Date.now(),
  days = secIngestTaskAttemptsRetentionDays()
): Promise<number> {
  if (days <= 0) return 0; // retention disabled by configuration
  const cutoffIso = secIngestTaskAttemptsRetentionCutoff(now, days);
  return sweepBatches((limit) => sweepSecIngestTaskAttemptsBatch(cutoffIso, limit));
}

export async function runSecIngestTaskAttemptsRetentionIfDue(
  now: number = Date.now()
): Promise<number | null> {
  return runDueSweep(
    "sec-ingest-task-attempts-retention",
    SEC_INGEST_TASK_ATTEMPTS_LAST_RUN_KEY,
    now,
    () => sweepSecIngestTaskAttemptsRetention(now)
  );
}

// ---------------------------------------------------------------------------
// 4. notification_events — a TRIGGERED sweep, acknowledged rows only (ST-4721).
// ---------------------------------------------------------------------------
// The owner ruling of Dec 2, 2026 on ST-4681's decision package: notification_events is NOT
// swept on a standing schedule.  Every row is user-visible state (the Alert Center's timeline)
// that doubles as its own delivery ledger entry, and the delivery-telemetry-vs-user-visible
// split is not provable, so an unconditional sweep would reach into a user's own history.  The
// table is swept only when it has actually become a problem:
//
//   - the trigger is MEASURED, never assumed: the number of rows the sweep could actually
//     remove (the acknowledged ones), and the table's own on-disk size including its index
//     pages (SQLite's dbstat, whose name constraint walks only this table's b-tree);
//   - only ACKNOWLEDGED rows older than the window go.  An unacknowledged row is the user's
//     unread state and is never swept, whatever its age;
//   - `option_alert` rows are NEVER swept: they are the permanent option-alert dedupe ledger;
//   - an armed sweep with nothing eligible to remove does nothing, so the lane cannot sit armed
//     over rows it may not touch;
//   - both triggers and the window are env knobs, and 0 disables the sweep.
//
// Measured on production (Dec 2, 2026): 7,244 rows, 873 acknowledged, 8.17 MB of text, growing
// about 1,400 rows a month.  The trigger is therefore years away and this lane is quiet by
// design: a standing sweep would be work with nothing to remove.

export const NOTIFICATION_EVENTS_TRIGGER_ROWS_DEFAULT = 250_000;
export const NOTIFICATION_EVENTS_TRIGGER_BYTES_DEFAULT = 300_000_000;
export const NOTIFICATION_EVENTS_SWEEP_DAYS_DEFAULT = 90;
const NOTIFICATION_EVENTS_LAST_RUN_KEY = "notificationevents:lastRunAt";

/**
 * A non-negative integer env knob.  `0` means "disabled"; junk falls back to the default.
 * Same shape as the days knob, but a count rather than a window, so it is not clamped to the
 * retention-days maximum.
 */
function telemetryRetentionCountFromEnv(envName: string, fallback: number): number {
  const raw = process.env[envName];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.floor(parsed);
}

export function notificationEventsTriggerRows(): number {
  return telemetryRetentionCountFromEnv(
    "NOTIFICATION_EVENTS_TRIGGER_ROWS",
    NOTIFICATION_EVENTS_TRIGGER_ROWS_DEFAULT
  );
}

export function notificationEventsTriggerBytes(): number {
  return telemetryRetentionCountFromEnv(
    "NOTIFICATION_EVENTS_TRIGGER_BYTES",
    NOTIFICATION_EVENTS_TRIGGER_BYTES_DEFAULT
  );
}

export function notificationEventsSweepDays(): number {
  return telemetryRetentionDaysFromEnv(
    "NOTIFICATION_EVENTS_SWEEP_DAYS",
    NOTIFICATION_EVENTS_SWEEP_DAYS_DEFAULT
  );
}

export interface NotificationEventsFootprint {
  /** Rows in the table (a cheap count: an index b-tree walk). */
  rows: number;
  /** Rows the sweep could actually remove right now: acknowledged, older than the window, and
   *  not a permanent dedupe row — the SAME predicate the batch delete uses.  Measured ONLY when
   *  a cheap counter is within reach of a threshold; 0 with `eligibleRowsMeasured: false`. */
  eligibleRows: number;
  /** True when the eligible count was actually measured this pass. */
  eligibleRowsMeasured: boolean;
  /** The table's on-disk size in bytes, table pages plus its index pages (0 when unmeasurable). */
  bytes: number;
}

/**
 * The table's measured footprint: the row count, how many rows the sweep could actually remove
 * under the window, and its own on-disk size.  The eligible count uses the batch delete's own
 * predicate (including the age bound), so a table holding acknowledged rows that are still inside
 * the window cannot arm a sweep with provably nothing to remove (Kody's findings on #5548).
 * dbstat is an optional SQLite extension, so the size is measured in a try/catch: when it is
 * unavailable the size reports 0 and the ROW trigger carries the guard on its own (fail closed on
 * the size side — an unmeasurable size never arms the sweep).
 */
export function notificationEventsFootprint(
  cutoffIso: string,
  triggerRows: number = notificationEventsTriggerRows(),
  triggerBytes: number = notificationEventsTriggerBytes()
): NotificationEventsFootprint {
  const db = getDb();
  const rows = (db.prepare("SELECT COUNT(*) AS n FROM notification_events").get() as { n: number }).n;
  let bytes = 0;
  try {
    // dbstat pushes a NAME EQUALITY down to that object's b-tree; an OR/LIKE predicate would make
    // it walk every page of every object in the database instead, so the table and each of its
    // indexes are measured one at a time — the pattern sqlite-storage-hygiene.ts uses (Kody's
    // finding on #5548).  The table's own pages plus its index pages are its real footprint.
    const indexNames = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'notification_events'")
        .all() as { name: string }[]
    ).map((row) => row.name);
    for (const name of ["notification_events", ...indexNames]) {
      const stat = db
        .prepare("SELECT COALESCE(SUM(pgsize), 0) AS bytes FROM dbstat WHERE name = ?")
        .get(name) as { bytes: number } | undefined;
      bytes += Number(stat?.bytes) || 0;
    }
  } catch {
    bytes = 0;
  }
  // The eligible count needs the ROW data (acknowledged_at, created_at and type), and no index
  // covers them, so it degrades to a full table scan — two of them per 10-minute tick, for a
  // trigger that is years away (Kody's finding on #5548).  It is therefore measured only when a
  // CHEAP counter is within reach of a threshold: the eligible count can never exceed the row
  // count, and the byte trigger needs the bytes, so below both thresholds neither trigger can
  // fire and the measurement is not worth its scan.
  const nearReach =
    (triggerRows > 0 && rows >= triggerRows) || (triggerBytes > 0 && bytes >= triggerBytes);
  let eligibleRows = 0;
  if (nearReach) {
    eligibleRows = (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM notification_events
           WHERE acknowledged_at IS NOT NULL AND created_at IS NOT NULL AND created_at < ?
             AND type != 'option_alert'`
        )
        .get(cutoffIso) as { n: number }
    ).n;
  }
  return { rows, eligibleRows, eligibleRowsMeasured: nearReach, bytes };
}

export interface NotificationEventsTriggerState extends NotificationEventsFootprint {
  /** True when the table has passed the row or the size trigger. */
  armed: boolean;
  /** Which trigger fired; the row trigger wins when both have. */
  reason: "rows" | "bytes" | null;
}

/** Whether the table has crossed a trigger, and which one.  Pure: the footprint is a parameter. */
export function notificationEventsTriggerState(
  footprint: NotificationEventsFootprint,
  triggerRows: number = notificationEventsTriggerRows(),
  triggerBytes: number = notificationEventsTriggerBytes()
): NotificationEventsTriggerState {
  // The ROW trigger counts what the sweep can actually REMOVE (the acknowledged, non-dedupe
  // rows): a table full of unread user state must not arm a sweep that cannot touch it, and an
  // armed sweep with nothing eligible would run every pass and delete nothing (Sentry's finding
  // on #5548).
  const armedByRows = triggerRows > 0 && footprint.eligibleRows >= triggerRows;
  // The byte trigger also needs removable work: a table whose bytes are mostly unread or
  // permanent dedupe rows can never come back under the threshold, so latching on its size
  // alone would leave the lane re-measuring and re-attempting a sweep it cannot perform
  // (Kody's finding on #5548).
  const armedByBytes =
    triggerBytes > 0 && footprint.bytes >= triggerBytes && footprint.eligibleRows > 0;
  return {
    ...footprint,
    armed: armedByRows || armedByBytes,
    reason: armedByRows ? "rows" : armedByBytes ? "bytes" : null
  };
}

/**
 * DELETE ONE bounded batch of the oldest ACKNOWLEDGED rows older than `cutoffIso`.  The age
 * column is created_at (indexed by idx_notification_events_created, so the oldest-N subquery
 * needs no sort and no table scan); the acknowledgement is the guard that keeps the user's own
 * unread state out of the sweep.
 *
 * `option_alert` rows are NEVER swept: they are the PERMANENT option-alert dedupe ledger
 * (src/lib/notifications.ts reads every delivered option_alert for a user with no time window),
 * so deleting one would let the same alert be delivered again once the reservation TTL lapses
 * (Kody's finding on #5548).
 */
export function sweepNotificationEventsBatch(
  cutoffIso: string,
  batchLimit = TELEMETRY_SWEEP_BATCH_LIMIT
): number {
  const result = getDb()
    .prepare(
      `DELETE FROM notification_events WHERE rowid IN (
         SELECT rowid FROM notification_events
         WHERE acknowledged_at IS NOT NULL AND created_at IS NOT NULL AND created_at < ?
           AND type != 'option_alert'
         ORDER BY created_at ASC LIMIT ?
       )`
    )
    .run(cutoffIso, batchLimit);
  return result.changes;
}

/** Sweep the acknowledged rows older than the window, but only once the trigger has fired. */
export async function sweepNotificationEventsRetention(
  now: number = Date.now(),
  days = notificationEventsSweepDays()
): Promise<number> {
  if (days <= 0) return 0; // window disabled by configuration
  const cutoffIso = telemetryRetentionCutoff(now, days);
  // The footprint's eligible count uses the batch delete's own predicate, so an armed sweep
  // always has at least one removable row: the lane cannot sit armed with nothing to do.
  const trigger = notificationEventsTriggerState(
    notificationEventsFootprint(cutoffIso, notificationEventsTriggerRows(), notificationEventsTriggerBytes())
  );
  if (!trigger.armed) return 0; // the table has not become a problem the sweep can act on
  console.log(
    `[notification-events-retention] armed by ${trigger.reason}: rows=${trigger.rows} ` +
      `eligible=${trigger.eligibleRows} bytes=${trigger.bytes}`
  );
  return sweepBatches((limit) => sweepNotificationEventsBatch(cutoffIso, limit));
}

export async function runNotificationEventsRetentionIfDue(now: number = Date.now()): Promise<number | null> {
  return runDueSweep(
    "notification-events-retention",
    NOTIFICATION_EVENTS_LAST_RUN_KEY,
    now,
    () => sweepNotificationEventsRetention(now)
  );
}

// ---------------------------------------------------------------------------
// Aggregate entry — called from runApiHealthLogRetentionIfDue (db-health-retention.ts) so the
// scheduler's single periodic "api-health-log-retention" lane drives all of it.  Each sweep is
// independently due-gated (own watermark) and error-isolated; this function never throws.
// ---------------------------------------------------------------------------

export async function runOd4TelemetryRetentionIfDue(now: number = Date.now()): Promise<void> {
  await runProviderDispatchAttemptsRetentionIfDue(now);
  await runProviderUsageOutboxRetentionIfDue(now);
  await runSecIngestTaskAttemptsRetentionIfDue(now);
  await runNotificationEventsRetentionIfDue(now);
}
