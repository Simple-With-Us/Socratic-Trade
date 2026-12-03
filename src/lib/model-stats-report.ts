// Server-side assembly behind GET /api/llm-usage/model-stats (ST-4692).
//
// The route used to gather its inputs inline, and the window selector reached only two of them:
// usage and latency were windowed while realized performance and veto value-add stayed all-time,
// so a "30 Days" view showed lifetime win rates.  This module reads every source for ONE window
// and hands the rows to the pure aggregators (./model-stats for per-model rows, strictly own
// numbers; ./model-class-stats for the class layer).  It lives outside the route so the whole
// assembly can be exercised against a temp database.
//
// Cost of one request (class-stats-11).  The sheet runs on the trading process, so a drawer open
// or a window switch must not redo the user's whole history each time:
//   - Window-INDEPENDENT pieces are read once per user and kept for MODEL_STATS_REPORT_CACHE_MS:
//     the usage / audit cutover, each seat's timing coverage start, the latest served model per
//     own id, the full decision ledger (after at most one ledger sync per that interval: the sync
//     also runs after every strategy run), every closed lot (one FIFO replay per account) and the
//     matured Red Team vetoes with their dates.
//   - Window-DEPENDENT pieces are read per request, limited to the window in SQL (All Time has no
//     lower bound, so those reads cover the whole history): the user's llm_usage rows of the stats
//     contexts GROUPED in SQL (one row per model, served model, context and outcome, never one row
//     per call), the per-call timing rows (only rows with a latency or a failed status), the
//     latency audit (capped) and OpenRouter's hourly records.
import "server-only";
import { getDb, listAuditByKind, listConnectedAccounts, listFillEvents } from "./db";
import { isRecord } from "./is-record";
import { CATALOG_DISPLAY_SLUGS } from "./llm-model-catalog";
import { attachServedModels } from "./llm-served-model";
import {
  aggregateDecisionSideBuckets,
  aggregateModelClassStats,
  type ModelClassRoleStats,
  type ModelStatsResponse
} from "./model-class-stats";
import { listModelDecisionLedger, syncModelDecisionLedger, type ModelDecisionLedgerRow } from "./model-decision-ledger";
import { isCatalogPrimaryId, ownModelId } from "./model-own-id";
import {
  aggregateModelStats,
  closedLotsSince,
  resolveLatencySamples,
  reviewerPerfByModelSince,
  type BenchmarkRoleSummary,
  type ClosedLotLike,
  type LatencyCutover,
  type LatencyEventLike,
  type ModelRoleStats,
  type ReviewerVetoRecordLike,
  type UsageLatencyRowLike,
  type UsageRowLike
} from "./model-stats";
import { normalizeSymbol } from "./money";
import { listOpenRouterSeatLatency, type OpenRouterSeatLatencyRow } from "./openrouter-records";
import { calculatePnl, getRedTeamEfficacy, RED_TEAM_EFFICACY_DEFAULT_AUDIT_LIMIT } from "./performance";
import type { FillEvent } from "./types";

/** llm_usage contexts the model stats read: the two seats (live and late) and the strategist. */
const SEAT_LIVE_CONTEXTS = ["strategy", "strategy-bear", "red-team"] as const;
const GREEN_LIVE_CONTEXTS = ["strategy"] as const;
const RED_LIVE_CONTEXTS = ["strategy-bear", "red-team"] as const;
// "red-team-retry-late": a late reviewer reply to the owner's manual Red retry (ST-4692 V1); Red's
// late spend, mapped by lateRoleForUsageContext.
const STATS_CONTEXTS = [...SEAT_LIVE_CONTEXTS, "strategy-tuning", "strategy-late", "red-team-late", "red-team-retry-late"] as const;

/**
 * Ceiling on llm_call_latency audit rows read for one request.  The old route took the newest
 * 10,000 rows and filtered by date afterwards, so All Time silently lost everything older.  The
 * window is now applied in SQL and only five payload fields are extracted, so the ceiling can sit
 * far above any real history (production held about 2,000 rows in November 2026); it exists only
 * to bound a pathological table, and hitting it is reported, never silent.
 */
export const MODEL_STATS_LATENCY_AUDIT_CAP = 250_000;

/** How long the window-independent half of the report is reused for one user, and the shortest
 *  gap between two ledger syncs started by the sheet (class-stats-11). */
export const MODEL_STATS_REPORT_CACHE_MS = 60_000;

/** Most users whose window-independent half is kept at once (the oldest is dropped first). */
const MODEL_STATS_REPORT_CACHE_MAX_USERS = 64;

/** Longest window `buildModelStatsReport` accepts (days).  The route only sends 0, 30 or 90; the
 *  clamp keeps a direct caller from building an invalid date (class-stats-10). */
export const MODEL_STATS_MAX_SINCE_DAYS = 36_500;

function placeholders(values: readonly unknown[]): string {
  return values.map(() => "?").join(", ");
}

function windowClause(sinceIso: string | undefined, params: unknown[]): string {
  if (!sinceIso) return "";
  params.push(sinceIso);
  return "AND created_at >= ?";
}

/**
 * A row's call failed (D8): its status is set and is not "success".  NULL (and a blank status) is a
 * legacy success.  SQL form, so the grouping stays in the database (cs-v4).
 */
const FAILED_STATUS_SQL = "(status IS NOT NULL AND TRIM(status) NOT IN ('', 'success'))";

/**
 * A call whose cost is not on record (D9): no cost at all, or $0 although tokens were used (a call
 * routed through the owner's own provider key and stored at OpenRouter's fee only, or a Code CLI
 * call).  SQL form.
 */
const UNCOSTED_SQL = "(cost_usd IS NULL OR (cost_usd = 0 AND COALESCE(total_tokens, 0) > 0))";

/** One grouped llm_usage row of the stats contexts, as `readSeatUsage` selects it. */
interface SeatUsageGroupRaw {
  model: string | null;
  served: string | null;
  context: string | null;
  failed: number;
  calls: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  calls_with_tokens: number;
  uncosted_calls: number;
  cost_usd: number;
  billed_cost_usd: number;
  estimated_cost_usd: number;
  timed_calls: number;
  first_at: string | null;
  last_at: string | null;
}

/**
 * This user's llm_usage rows of the stats contexts for the window (class-stats-11, cs-v4), in two
 * reads:
 *   - the totals GROUPED IN SQL by requested model, served model, context and whether the call
 *     failed (D8), so a read returns one row per distinct (model, served model, context, outcome),
 *     never one row per call, also for All Time;
 *   - the per-call timing rows (successes that carry a latency, and every failed attempt), the
 *     only rows the response-time percentiles need.
 * `timingSince` is each seat's coverage start (getSeatTimingSince): live calls on or after it are
 * counted as `timedCalls`.  `sinceIso` bounds the window in SQL.
 */
export function readSeatUsage(
  userId: string,
  sinceIso?: string,
  /** Per seat, when every call of the seat started being timed: live calls on or after it are
   *  counted as `timedCalls`.  Absent or null: no call is counted as timed. */
  timingSince?: { green?: string | null; red?: string | null }
): { usageRows: UsageRowLike[]; latencyRows: UsageLatencyRowLike[] } {
  const greenSince = timingSince?.green || null;
  const redSince = timingSince?.red || null;
  const groupParams: unknown[] = [...GREEN_LIVE_CONTEXTS, greenSince, greenSince, ...RED_LIVE_CONTEXTS, redSince, redSince, userId, ...STATS_CONTEXTS];
  const groupWindow = windowClause(sinceIso, groupParams);
  const groups = getDb()
    .prepare(
      `SELECT model, NULLIF(TRIM(served_model), '') AS served, context,
              CASE WHEN ${FAILED_STATUS_SQL} THEN 1 ELSE 0 END AS failed,
              COUNT(*) AS calls,
              COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
              COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
              COALESCE(SUM(total_tokens), 0) AS total_tokens,
              SUM(CASE WHEN total_tokens IS NOT NULL THEN 1 ELSE 0 END) AS calls_with_tokens,
              SUM(CASE WHEN ${UNCOSTED_SQL} THEN 1 ELSE 0 END) AS uncosted_calls,
              COALESCE(SUM(cost_usd), 0) AS cost_usd,
              COALESCE(SUM(CASE WHEN cost_source = 'billed' THEN cost_usd ELSE 0 END), 0) AS billed_cost_usd,
              COALESCE(SUM(CASE WHEN cost_source = 'billed' THEN 0 ELSE cost_usd END), 0) AS estimated_cost_usd,
              SUM(CASE
                    WHEN context IN (${placeholders(GREEN_LIVE_CONTEXTS)}) AND ? IS NOT NULL AND created_at >= ? THEN 1
                    WHEN context IN (${placeholders(RED_LIVE_CONTEXTS)}) AND ? IS NOT NULL AND created_at >= ? THEN 1
                    ELSE 0
                  END) AS timed_calls,
              MIN(created_at) AS first_at,
              MAX(created_at) AS last_at
       FROM llm_usage
       WHERE user_id = ? AND context IN (${placeholders(STATS_CONTEXTS)}) ${groupWindow}
       GROUP BY model, served, context, failed`
    )
    .all(...groupParams) as SeatUsageGroupRaw[];

  const usageRows: UsageRowLike[] = groups.map((row) => {
    const failed = Number(row.failed) === 1;
    return {
      model: row.model == null ? null : String(row.model),
      servedModel: row.served == null ? null : String(row.served),
      context: row.context == null ? null : String(row.context),
      calls: Number(row.calls),
      promptTokens: Number(row.prompt_tokens),
      completionTokens: Number(row.completion_tokens),
      totalTokens: Number(row.total_tokens),
      callsWithTokens: Number(row.calls_with_tokens),
      uncostedCalls: Number(row.uncosted_calls),
      // Only a live call can be inside the timed period: a failed attempt is counted apart.
      timedCalls: failed ? 0 : Number(row.timed_calls),
      costUsd: Number(row.cost_usd),
      // Rows written before cost_source existed were estimates (same rule as the Usage page).
      billedCostUsd: Number(row.billed_cost_usd),
      estimatedCostUsd: Number(row.estimated_cost_usd),
      firstAt: row.first_at,
      lastAt: row.last_at,
      ...(failed ? { failed: true } : {})
    };
  });

  const latencyParams: unknown[] = [userId, ...SEAT_LIVE_CONTEXTS];
  const latencyWindow = windowClause(sinceIso, latencyParams);
  const timed = getDb()
    .prepare(
      `SELECT model, context, latency_ms, created_at, CASE WHEN ${FAILED_STATUS_SQL} THEN 1 ELSE 0 END AS failed
       FROM llm_usage
       WHERE user_id = ? AND context IN (${placeholders(SEAT_LIVE_CONTEXTS)}) ${latencyWindow}
         AND (latency_ms IS NOT NULL OR ${FAILED_STATUS_SQL})`
    )
    .all(...latencyParams) as Array<{ model: string | null; context: string | null; latency_ms: number | null; created_at: string; failed: number }>;
  const latencyRows: UsageLatencyRowLike[] = timed.map((row) => {
    const model = row.model == null ? null : String(row.model);
    const context = row.context == null ? null : String(row.context);
    // A failed attempt (D8) is counted whatever its timing; a success needs its latency.
    return Number(row.failed) === 1
      ? { model, context, latencyMs: Number(row.latency_ms ?? 0), createdAt: row.created_at, ok: false }
      : { model, context, latencyMs: Number(row.latency_ms), createdAt: row.created_at };
  });
  return { usageRows, latencyRows };
}

/**
 * This user's llm_usage totals for the stats contexts, grouped by the RAW requested model, the
 * concrete served model, the context and whether the call failed (D8), so the aggregators can say
 * which raw ids a figure is made of.  `sinceIso` limits the window in SQL.
 */
export function listModelUsageBySlug(userId: string, sinceIso?: string): UsageRowLike[] {
  return readSeatUsage(userId, sinceIso).usageRows;
}

/** Green / Red calls timed on their own usage row (llm_usage.latency_ms), plus usage rows whose
 *  status says the call failed (D8, `ok: false`). */
export function listUsageLatencyRows(userId: string, sinceIso?: string): UsageLatencyRowLike[] {
  return readSeatUsage(userId, sinceIso).latencyRows;
}

/** The earliest row of `contexts` for this user that carries a latency, with that latency. */
function firstTimedUsageRow(userId: string, contexts: readonly string[]): { createdAt: string; latencyMs: number } | null {
  const row = getDb()
    .prepare(
      `SELECT created_at, latency_ms
       FROM llm_usage
       WHERE user_id = ? AND context IN (${placeholders(contexts)}) AND latency_ms IS NOT NULL
       ORDER BY created_at ASC
       LIMIT 1`
    )
    .get(userId, ...contexts) as { created_at: string; latency_ms: number } | undefined;
  return row ? { createdAt: row.created_at, latencyMs: Number(row.latency_ms) } : null;
}

/**
 * Per seat, the earliest llm_usage row of this user that carries a latency (T0 of ST-4692
 * amendment C), and that row's own latency (class-stats-8: the audit of that same call was
 * written up to that long before the row).  ALL TIME on purpose: the cutover is a fact about the
 * data, not about the window being viewed, so a 30-day view and the all-time view agree on which
 * source a call belongs to.
 */
export function getUsageLatencyCutover(userId: string): LatencyCutover {
  const green = firstTimedUsageRow(userId, GREEN_LIVE_CONTEXTS);
  const red = firstTimedUsageRow(userId, RED_LIVE_CONTEXTS);
  return {
    green: green?.createdAt ?? null,
    red: red?.createdAt ?? null,
    greenFirstLatencyMs: green?.latencyMs ?? null,
    redFirstLatencyMs: red?.latencyMs ?? null
  };
}

/** Latency audit steps per seat; must agree with roleForLatencyStep in ./model-stats. */
const LATENCY_STEPS: Readonly<Record<"green" | "red", readonly string[]>> = {
  green: ["bull"],
  red: ["bear", "red"]
};

/** `iso` plus one millisecond (ISO-8601), or `iso` itself when it cannot be parsed. */
function justAfter(iso: string): string {
  const at = Date.parse(iso);
  return Number.isFinite(at) ? new Date(at + 1).toISOString() : iso;
}

/**
 * Per seat, when EVERY call of the seat started being timed (class-stats-7, cs-v1): the coverage
 * start the class rows' Response Time and Failure Rate are measured from.  All time.
 *
 * The timing record has holes: neither seat was timed before July 8, 2026, and Red Team calls from
 * July 10 to August 31, 2026 were never timed (the audit wrote "bear" for two days, then nothing
 * until "red" began on September 1).  So the start is not simply the first timing record:
 *   - a live call of the seat is UNTIMED when its usage row carries no latency, no latency audit
 *     of the seat was written that (UTC) day, and it predates the seat's usage cutover (after it,
 *     a row without a latency is a writer bug, not a hole in the record);
 *   - the start is the first timing record (a latency audit of the seat, or a usage row with its
 *     own latency) after the LATEST untimed call; just after that call when none follows it;
 *   - with no untimed call, the start is the seat's first timing record (the first audit or the
 *     usage cutover, whichever is earlier).
 * A day with no calls is never a hole: Green had no audits from August 20 to September 1 because it
 * had no runs, and its start stays July 8.  Null when the seat has no timing record at all.
 */
export function getSeatTimingSince(userId: string, cutover: LatencyCutover): { green: string | null; red: string | null } {
  const db = getDb();
  const seatStart = (seat: "green" | "red"): string | null => {
    const steps = LATENCY_STEPS[seat];
    const contexts = seat === "green" ? GREEN_LIVE_CONTEXTS : RED_LIVE_CONTEXTS;
    // First latency audit of each day this seat wrote one (index idx_audit_events_kind_user_created).
    const auditDays = db
      .prepare(
        `SELECT substr(created_at, 1, 10) AS day, MIN(created_at) AS first_at
         FROM audit_events
         WHERE kind = 'llm_call_latency' AND user_id = ? AND json_valid(payload)
           AND json_extract(payload, '$.step') IN (${placeholders(steps)})
         GROUP BY day`
      )
      .all(userId, ...steps) as Array<{ day: string; first_at: string }>;
    const auditedDays = new Set(auditDays.map((row) => row.day));
    // Live calls with no latency of their own, last one per day.  Only BEFORE the seat's usage
    // cutover: from then on both seat writers stamp every row with its latency, so a row without
    // one is a writer bug, and letting it move the start would drop every earlier sample.
    const firstUsageTimed = seat === "green" ? cutover.green : cutover.red;
    const untimedParams: unknown[] = [userId, ...contexts];
    if (firstUsageTimed) untimedParams.push(firstUsageTimed);
    const untimedDays = db
      .prepare(
        `SELECT substr(created_at, 1, 10) AS day, MAX(created_at) AS last_at
         FROM llm_usage
         WHERE user_id = ? AND context IN (${placeholders(contexts)}) AND latency_ms IS NULL
           ${firstUsageTimed ? "AND created_at < ?" : ""}
         GROUP BY day`
      )
      .all(...untimedParams) as Array<{ day: string; last_at: string }>;
    let lastUntimed: string | null = null;
    for (const row of untimedDays) {
      if (auditedDays.has(row.day)) continue;
      if (lastUntimed === null || row.last_at > lastUntimed) lastUntimed = row.last_at;
    }
    if (lastUntimed === null) {
      const candidates = [auditDays.map((row) => row.first_at).sort()[0], firstUsageTimed].filter(
        (value): value is string => typeof value === "string" && value.length > 0
      );
      return candidates.sort()[0] ?? null;
    }
    const after = lastUntimed;
    const nextAudit = auditDays
      .map((row) => row.first_at)
      .filter((at) => at > after)
      .sort()[0];
    const nextUsage = db
      .prepare(
        `SELECT MIN(created_at) AS first_at
         FROM llm_usage
         WHERE user_id = ? AND context IN (${placeholders(contexts)}) AND latency_ms IS NOT NULL AND created_at > ?`
      )
      .get(userId, ...contexts, after) as { first_at: string | null } | undefined;
    const candidates = [nextAudit, nextUsage?.first_at].filter((value): value is string => typeof value === "string" && value.length > 0);
    return candidates.sort()[0] ?? justAfter(after);
  };
  return { green: seatStart("green"), red: seatStart("red") };
}

/**
 * This user's llm_call_latency audit rows for the window, as the aggregators read them.  The
 * window and the field extraction happen in SQL (index idx_audit_events_kind_user_created), so
 * All Time reads the whole history instead of the newest slice.  `truncated` is true only when
 * the ceiling was hit.  `late` is read so a reply after the soft timeout counts as a timed-out
 * attempt (class-stats-3).
 */
export function listLatencyAuditEvents(userId: string, sinceIso?: string): { events: LatencyEventLike[]; truncated: boolean } {
  const params: unknown[] = [userId];
  const window = windowClause(sinceIso, params);
  params.push(MODEL_STATS_LATENCY_AUDIT_CAP + 1);
  const rows = getDb()
    .prepare(
      `SELECT created_at,
              json_extract(payload, '$.step') AS step,
              json_extract(payload, '$.model') AS model,
              json_extract(payload, '$.durationMs') AS duration_ms,
              json_extract(payload, '$.ok') AS ok,
              json_extract(payload, '$.late') AS late
       FROM audit_events
       WHERE kind = 'llm_call_latency' AND user_id = ? AND json_valid(payload) ${window}
       ORDER BY created_at DESC
       LIMIT ?`
    )
    .all(...params) as Array<{ created_at: string; step: unknown; model: unknown; duration_ms: unknown; ok: unknown; late: unknown }>;
  const truncated = rows.length > MODEL_STATS_LATENCY_AUDIT_CAP;
  // json_extract returns a JSON boolean as 1 / 0.
  const bool = (value: unknown): boolean | undefined => (value === 1 || value === true ? true : value === 0 || value === false ? false : undefined);
  const events = (truncated ? rows.slice(0, MODEL_STATS_LATENCY_AUDIT_CAP) : rows).map((row) => ({
    createdAt: row.created_at,
    payload: {
      step: row.step,
      model: row.model,
      durationMs: row.duration_ms,
      ok: bool(row.ok),
      late: bool(row.late)
    }
  }));
  return { events, truncated };
}

/**
 * When each Red Team veto was issued, keyed `${runId}:${SYMBOL}` (the key getRedTeamEfficacy
 * scores on).  The earliest audit of a key is the decision moment, as in that function.
 */
export function listRedTeamVetoDates(userId: string, auditLimit: number): Map<string, string> {
  const dates = new Map<string, string>();
  for (const event of listAuditByKind("proposal_rejected_by_red_team", auditLimit, userId)) {
    // A stored audit payload: checked field by field, and a payload that is not an object is skipped.
    if (!isRecord(event.payload)) continue;
    const { runId, symbol } = event.payload;
    if (typeof runId !== "string" || typeof symbol !== "string" || !runId || !symbol) continue;
    const key = `${runId}:${normalizeSymbol(symbol)}`;
    const prior = dates.get(key);
    if (prior === undefined || event.createdAt < prior) dates.set(key, event.createdAt);
  }
  return dates;
}

/**
 * The most recent served model per OWN model id, all contexts, all time (one grouped read).  Keyed
 * by own id (D7): `getLatestServedModels` keys by the catalog display slug, which would give
 * Hydrogen's row the served ids of gemini-3.5-flash calls.
 */
function latestServedByOwnId(userId: string): Map<string, string> {
  const result = new Map<string, string>();
  const rows = getDb()
    .prepare(
      `SELECT model, served_model, MAX(created_at) AS last_at
       FROM llm_usage
       WHERE user_id = ? AND model IS NOT NULL AND model != ''
         AND served_model IS NOT NULL AND TRIM(served_model) != ''
       GROUP BY model, served_model`
    )
    .all(userId) as Array<{ model: string; served_model: string; last_at: string | null }>;
  const newest = new Map<string, string>();
  for (const row of rows) {
    const own = ownModelId(row.model);
    if (!own) continue;
    const at = row.last_at ?? "";
    const prior = newest.get(own);
    if (prior === undefined || at >= prior) {
      newest.set(own, at);
      result.set(own, row.served_model.trim());
    }
  }
  return result;
}

/** `servedModel` for every row that recorded one; the catalog's expected target only for a
 *  catalog row (an earlier own id such as "gemini-flash-latest" must not borrow Hydrogen's). */
function attachServedByOwnId(stats: ModelRoleStats[], served: ReadonlyMap<string, string>): Array<ModelRoleStats & { servedModel?: string; expectedModel?: string }> {
  return stats.map((row) => {
    if (isCatalogPrimaryId(row.model)) return attachServedModels([row], served)[0]!;
    const recorded = served.get(row.model);
    return recorded && recorded !== row.model ? { ...row, servedModel: recorded } : { ...row };
  });
}

/** Key of an opening fill and of the closed lots it opened: calculatePnl stamps a lot's `entryAt`
 *  with its opening fill's `filledAt` and its `symbol` normalised. */
function openingKey(symbol: string, at: string): string {
  return `${normalizeSymbol(symbol)}|${at}`;
}

/** Opening fills (buy / short), with the proposing and reviewing model ids exactly as the proposal
 *  stamped them.  `calculatePnl` hands closed lots the canonical id, which folds older ids onto the
 *  current catalog row; the lot's own model comes from here (D7). */
export function rawEntryModels(fills: readonly FillEvent[]): Map<string, { proposedBy?: string; reviewedBy?: string }> {
  const byKey = new Map<string, { proposedBy?: string; reviewedBy?: string }>();
  for (const fill of fills) {
    if (fill.side !== "buy" && fill.side !== "short") continue;
    if (!fill.symbol || !fill.filledAt) continue;
    const raw = fill.raw as { proposal?: { proposedByModel?: unknown; reviewedByModel?: unknown } } | null | undefined;
    const proposal = raw && typeof raw === "object" ? raw.proposal : undefined;
    if (!proposal || typeof proposal !== "object") continue;
    const proposedBy = typeof proposal.proposedByModel === "string" && proposal.proposedByModel.trim() ? proposal.proposedByModel.trim() : undefined;
    const reviewedBy = typeof proposal.reviewedByModel === "string" && proposal.reviewedByModel.trim() ? proposal.reviewedByModel.trim() : undefined;
    if (proposedBy || reviewedBy) byKey.set(openingKey(fill.symbol, fill.filledAt), { proposedBy, reviewedBy });
  }
  return byKey;
}

/** A closed lot credited to the model ids its opening proposal recorded (D7). */
export function closedLotWithOwnModels<T extends { symbol?: string; entryAt?: string; entryModel?: string; reviewedByModel?: string }>(
  lot: T,
  entryModels: ReadonlyMap<string, { proposedBy?: string; reviewedBy?: string }>
): { entryModel?: string; reviewedByModel?: string } {
  const raw = lot.symbol && lot.entryAt ? entryModels.get(openingKey(lot.symbol, lot.entryAt)) : undefined;
  return { entryModel: raw?.proposedBy ?? lot.entryModel, reviewedByModel: raw?.reviewedBy ?? lot.reviewedByModel };
}

export interface BuildModelStatsReportInput {
  userId: string;
  /** 0 (or anything not above 0) = all time; otherwise the trailing window in days. */
  sinceDays: number;
  benchmarkSummaries: BenchmarkRoleSummary[];
  /** Clock override for tests. */
  now?: Date;
}

export type ModelStatsReport = Omit<ModelStatsResponse, "benchmark">;

/** Run `read`, returning `fallback` when it throws: one failing optional source (the ledger sync,
 *  OpenRouter's records) must never take the whole stats sheet down. */
function guarded<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/** The half of the report that does not depend on the window (see the header). */
interface WindowIndependentPart {
  readAtMs: number;
  latencyCutover: LatencyCutover;
  timingSince: { green: string | null; red: string | null };
  servedByOwnId: Map<string, string>;
  ledgerRows: ModelDecisionLedgerRow[];
  allClosedLots: ClosedLotLike[];
  vetoRecords: ReviewerVetoRecordLike[];
  vetoDates: Map<string, string>;
}

/** The Strategy page picker's own short memo of the two inputs it shares with the sheet. */
interface PickerInputsPart {
  readAtMs: number;
  closedLots: ClosedLotLike[];
  vetoRecords: ReviewerVetoRecordLike[];
}

/**
 * The three caches are pinned on `globalThis` so every copy of this module in a Next.js bundle
 * shares them: the model stats sheet's route and the Strategy page picker's route read the same
 * half-report (`readPickerModelStatsInputs` reuses the sheet's part), and a module-local map per
 * copy would keep two divergent copies and sync the ledger twice.
 */
declare global {
  // eslint-disable-next-line no-var
  var __st4692ModelStatsWindowIndependentCache: Map<string, WindowIndependentPart> | undefined;
  // eslint-disable-next-line no-var
  var __st4692ModelStatsLastLedgerSyncAtMs: Map<string, number> | undefined;
  // eslint-disable-next-line no-var
  var __st4692ModelStatsPickerInputsCache: Map<string, PickerInputsPart> | undefined;
}
const windowIndependentCache: Map<string, WindowIndependentPart> = (globalThis.__st4692ModelStatsWindowIndependentCache ??= new Map());
const lastLedgerSyncAtMs: Map<string, number> = (globalThis.__st4692ModelStatsLastLedgerSyncAtMs ??= new Map());
const pickerInputsCache: Map<string, PickerInputsPart> = (globalThis.__st4692ModelStatsPickerInputsCache ??= new Map());

/** Test hook: forget every cached half-report, picker memo and sync time. */
export function resetModelStatsReportCacheForTests(): void {
  windowIndependentCache.clear();
  lastLedgerSyncAtMs.clear();
  pickerInputsCache.clear();
}

/**
 * Closed lots across every connected account (paper + live), FIFO-replayed exactly as the Results
 * page does.  No currentPrices: only realized outcomes matter here.  Each lot is credited to the
 * model id its opening proposal recorded (D7), not the canonical id calculatePnl hands it.
 * Shared with the Strategy page's picker route (app/api/llm-usage/model-picker-stats) so a
 * picker's results and this sheet's own rows credit the same model.
 */
export function readOwnIdClosedLots(userId: string): ClosedLotLike[] {
  const allClosedLots: ClosedLotLike[] = [];
  for (const account of listConnectedAccounts(userId)) {
    if (!account.accountNumber) continue;
    const fills = listFillEvents(account.accountNumber, undefined, undefined, userId);
    const entryModels = rawEntryModels(fills);
    const { closedLots: lots } = calculatePnl(fills, {});
    for (const lot of lots) {
      allClosedLots.push({ ...closedLotWithOwnModels(lot, entryModels), pnl: lot.pnl, returnPct: lot.returnPct, exitAt: lot.exitAt ?? null });
    }
  }
  return allClosedLots;
}

/**
 * Matured, deduplicated vetoes, user-wide (all accounts), with the reviewer id the veto recorded.
 * The scorecard's own per-model rollup (`byModel`) folds ids onto the catalog row, so callers
 * re-group these records by own id with reviewerPerfByModelSince.  Shared with the picker route.
 */
export function readReviewerVetoRecords(userId: string): ReviewerVetoRecordLike[] {
  return getRedTeamEfficacy(userId, { auditLimit: RED_TEAM_EFFICACY_DEFAULT_AUDIT_LIMIT, limit: Number.MAX_SAFE_INTEGER }).records;
}

function readWindowIndependentPart(userId: string, nowMs: number): WindowIndependentPart {
  const cached = windowIndependentCache.get(userId);
  if (cached && nowMs - cached.readAtMs >= 0 && nowMs - cached.readAtMs < MODEL_STATS_REPORT_CACHE_MS) return cached;

  // The decision ledger is brought up to date first so a decision made minutes ago is in the
  // class rows, at most once per interval per user (the sync also runs after every strategy run).
  // The FULL history is read on purpose: the class rollup windows it itself and needs the older
  // rows to recognise repeats of one setup.
  const lastSync = lastLedgerSyncAtMs.get(userId);
  if (lastSync === undefined || nowMs - lastSync < 0 || nowMs - lastSync >= MODEL_STATS_REPORT_CACHE_MS) {
    lastLedgerSyncAtMs.set(userId, nowMs);
    guarded(() => syncModelDecisionLedger(userId), { scanned: 0, inserted: 0, updated: 0 });
  }
  const ledgerRows = guarded<ModelDecisionLedgerRow[]>(() => listModelDecisionLedger(userId), []);

  const latencyCutover = getUsageLatencyCutover(userId);
  const timingSince = getSeatTimingSince(userId, latencyCutover);

  const allClosedLots = readOwnIdClosedLots(userId);
  const vetoRecords = readReviewerVetoRecords(userId);
  const vetoDates = listRedTeamVetoDates(userId, RED_TEAM_EFFICACY_DEFAULT_AUDIT_LIMIT);

  const part: WindowIndependentPart = {
    readAtMs: nowMs,
    latencyCutover,
    timingSince,
    servedByOwnId: guarded(() => latestServedByOwnId(userId), new Map<string, string>()),
    ledgerRows,
    allClosedLots,
    vetoRecords,
    vetoDates
  };
  windowIndependentCache.delete(userId);
  windowIndependentCache.set(userId, part);
  while (windowIndependentCache.size > MODEL_STATS_REPORT_CACHE_MAX_USERS) {
    const oldest = windowIndependentCache.keys().next().value;
    if (oldest === undefined) break;
    windowIndependentCache.delete(oldest);
  }
  return part;
}

/**
 * What the Strategy page's Green / Red picker labels read (GET /api/llm-usage/model-picker-stats):
 * every closed lot credited to its own model id, and every matured Red Team veto.  ST-4692 main
 * merge verifier, V2: the picker read both on every Strategy page load, uncached, and the veto
 * read has no record limit.  Now a load inside MODEL_STATS_REPORT_CACHE_MS reads them at most once
 * per user: the sheet's window-independent half is reused when it is fresh (it holds the same two
 * reads), else the picker keeps its own memo for the same interval.  The picker never syncs the
 * decision ledger and never fills the sheet's cache, so it cannot delay the sheet's own refresh.
 */
export function readPickerModelStatsInputs(
  userId: string,
  nowMs: number = Date.now()
): { closedLots: ClosedLotLike[]; vetoRecords: ReviewerVetoRecordLike[] } {
  const fresh = (readAtMs: number) => nowMs - readAtMs >= 0 && nowMs - readAtMs < MODEL_STATS_REPORT_CACHE_MS;
  const sheet = windowIndependentCache.get(userId);
  if (sheet && fresh(sheet.readAtMs)) return { closedLots: sheet.allClosedLots, vetoRecords: sheet.vetoRecords };
  const memo = pickerInputsCache.get(userId);
  if (memo && fresh(memo.readAtMs)) return { closedLots: memo.closedLots, vetoRecords: memo.vetoRecords };

  const part: PickerInputsPart = { readAtMs: nowMs, closedLots: readOwnIdClosedLots(userId), vetoRecords: readReviewerVetoRecords(userId) };
  pickerInputsCache.delete(userId);
  pickerInputsCache.set(userId, part);
  while (pickerInputsCache.size > MODEL_STATS_REPORT_CACHE_MAX_USERS) {
    const oldest = pickerInputsCache.keys().next().value;
    if (oldest === undefined) break;
    pickerInputsCache.delete(oldest);
  }
  return { closedLots: part.closedLots, vetoRecords: part.vetoRecords };
}

/** The windows the sheet offers (days; 0 = all time). */
export const MODEL_STATS_WINDOWS: readonly number[] = [0, 30, 90];

/**
 * The `sinceDays` query value of GET /api/llm-usage/model-stats: absent or blank means all time
 * (0); otherwise exactly one of MODEL_STATS_WINDOWS.  Anything else ("7", "30abc", "2e8") is null,
 * which the route answers with 400 (class-stats-10: it used to be a 500 or a silent All Time).
 */
export function parseModelStatsSinceDaysParam(value: string | null | undefined): number | null {
  if (value === null || value === undefined || value.trim() === "") return 0;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const days = Number(trimmed);
  return MODEL_STATS_WINDOWS.includes(days) ? days : null;
}

/** The window in days the report uses: 0 (all time) for anything not a positive finite number,
 *  never more than MODEL_STATS_MAX_SINCE_DAYS. */
export function normalizeModelStatsSinceDays(sinceDays: unknown): number {
  const days = typeof sinceDays === "number" ? sinceDays : Number.NaN;
  if (!Number.isFinite(days) || days <= 0) return 0;
  return Math.min(days, MODEL_STATS_MAX_SINCE_DAYS);
}

/**
 * Everything the model stats sheet shows for one user and one window.  `sinceDays` windows EVERY
 * figure: usage, latency, the decision ledger (by decision time), closed lots (by exit date) and
 * reviewer veto value-add (by when the veto was issued).
 */
export function buildModelStatsReport(input: BuildModelStatsReportInput): ModelStatsReport {
  const { userId } = input;
  const sinceDays = normalizeModelStatsSinceDays(input.sinceDays);
  const nowMs = (input.now ?? new Date()).getTime();
  const sinceIso = sinceDays > 0 ? new Date(nowMs - sinceDays * 24 * 60 * 60_000).toISOString() : undefined;

  const fixed = readWindowIndependentPart(userId, nowMs);
  const { usageRows, latencyRows: usageLatencyRows } = readSeatUsage(userId, sinceIso, fixed.timingSince);
  const { events: latencyEvents, truncated: latencyAuditTruncated } = listLatencyAuditEvents(userId, sinceIso);
  const latencyCutover = fixed.latencyCutover;
  const closedLots = closedLotsSince(fixed.allClosedLots, sinceIso);
  const reviewerPerfByModel = reviewerPerfByModelSince(fixed.vetoRecords, fixed.vetoDates, sinceIso);

  const stats = aggregateModelStats({
    usageRows,
    latencyEvents,
    usageLatencyRows,
    latencyCutover,
    benchmarkSummaries: input.benchmarkSummaries,
    closedLots,
    reviewerPerfByModel,
    // Seed every catalog display slug so zero-sample new models (e.g. gpt-6-astra) still enter
    // the lineage loop and can show a labelled predecessor estimate during cold start.
    models: [...CATALOG_DISPLAY_SLUGS]
  });

  const openRouterLatency = guarded<OpenRouterSeatLatencyRow[]>(() => listOpenRouterSeatLatency(userId, { sinceIso }), []);
  const classes: ModelClassRoleStats[] = aggregateModelClassStats({
    usageRows,
    latencySamples: resolveLatencySamples({ latencyEvents, usageLatencyRows, cutover: latencyCutover }),
    ledgerRows: fixed.ledgerRows,
    openRouterLatency,
    sinceIso,
    timingSince: fixed.timingSince
  });
  const sideBuckets = aggregateDecisionSideBuckets({ ledgerRows: fixed.ledgerRows, sinceIso });

  return {
    sinceDays,
    stats: attachServedByOwnId(stats, fixed.servedByOwnId),
    classes,
    manual: sideBuckets.manual,
    systemRules: sideBuckets.systemRules,
    unattributed: sideBuckets.unattributed,
    latencySources: {
      green: { usageSince: latencyCutover.green ?? null, timingSince: fixed.timingSince.green },
      red: { usageSince: latencyCutover.red ?? null, timingSince: fixed.timingSince.red }
    },
    latencyAuditTruncated
  };
}
