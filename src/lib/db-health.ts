import "server-only";
import { createHash, randomUUID } from "crypto";
import { getDb } from "./db";
import { captureHandledException, logWarn } from "./sentry-metrics";
import { safeErrorMessage } from "./telemetry-sanitize";
import {
  HEALTH_FAILURE_CLASS_DEPENDENCY_DB,
  isDependencyDbContentionMessage,
  isLocalDbFaultMessage,
  noteDependencyDbContention,
  noteLocalDbFault
} from "./local-db-fault";
import { intentionalOffHealthReason, isIntentionalOffHealthService } from "./retired-direct-vendors";
import { isFilingApiAuthErrorText } from "./filingapi-auth-classify";
import { isTransientNetworkErrorText } from "./network-errors";
import { isRagEmbedProviderTimeoutText, RAG_EMBED_PROVIDER_TIMEOUT_MESSAGE } from "./rag/embed-resilience";
import { isStrategyRagRetrievalTimeoutText } from "./rag-retrieval-deadline";

// `stoppedWorking` is set for a few distinct reasons (see getServiceHealthSummaries). This one is the
// "5 consecutive failures" condition — the only one strong enough to act on automatically (e.g. the
// enrichment circuit breaker), as opposed to the softer "no success yet this hour" heuristics that a
// single cold failure can trip. Exported so consumers key off the condition, not a brittle string.
export const HEALTH_REASON_CONSECUTIVE_FAILURES = "Last 5 consecutive calls all failed";

/**
 * Prefix written into `error_text` when a failure is an *expected limit* (HTTP 429, daily quota
 * cap, proactive budget exhaustion) rather than a broken integration. No schema column is needed:
 * consecutive-failure STOPPED and the enrichment circuit breaker ignore these rows so a free-tier
 * 25/day provider (or a Yahoo 429 burst) cannot paint the lane red "STOPPED" forever until a
 * success sneaks through. Soft yellow "active this hour, no success" may still apply.
 */
export const HEALTH_SOFT_FAILURE_PREFIX = "[expected-limit] ";

/**
 * Prefix for a caller-side strategy RAG deadline. It is not an expected quota and not a
 * provider outage, and it must not paint the lane STOPPED.
 */
export const HEALTH_CALLER_TIMEOUT_PREFIX = "[caller-timeout] ";

/**
 * A provider wait that expired, as it shows up in `error_text`.
 *
 * These are transport-class blips (ST-3079): they still count toward the hard streak so a
 * lane that keeps timing out escalates after `HEALTH_TRANSIENT_ESCALATION_MS`, but a single
 * burst must not page. Named shapes only — a bare caller-budget abort ("This operation was
 * aborted", or the message-only "The operation was aborted due to timeout" that
 * `AbortSignal.timeout()` budgets such as brokerAbortSignal produce) stays an expected limit,
 * and a provider status (HTTP or the embed/rerank "API failed …: <status>" form) stays hard
 * even when the body mentions a timeout. Strategy RAG deadlines keep the caller-timeout class. Ingest embed
 * provider timeouts (ST-4607, message "embed provider timed out") keep the timeout class
 * even when describeNetworkError also prefixes TimeoutError or AbortError.
 *
 * Deliberately not folded into `isTransientNetworkError` in network-errors.ts. That helper
 * also decides whether a fetch is retried, and widening it would change quote, scan, and
 * order retries.
 */
const PROVIDER_TIMEOUT_HEALTH_TEXT =
  /\b(?:AbortError|TimeoutError|HeadersTimeoutError|BodyTimeoutError)\b|\bUND_ERR_(?:HEADERS|BODY)_TIMEOUT\b|\b(?:headers|body) timeout error\b|\btimed out waiting for\b|\bbroker call timed out\b/i;

export function isProviderTimeoutHealthText(errorText: string | null | undefined): boolean {
  if (!errorText) return false;
  if (isStrategyRagRetrievalTimeoutText(errorText)) return false;
  if (errorText.startsWith(HEALTH_CALLER_TIMEOUT_PREFIX)) return false;
  // ST-4607: ingest embed slowness is a timeout, not a transport blip. describeNetworkError
  // flattens `TimeoutError embed provider timed out`, which would otherwise match below.
  if (errorText.includes(RAG_EMBED_PROVIDER_TIMEOUT_MESSAGE)) return false;
  // The provider answered. 401/403/5xx stay hard even if the body says "timed out".
  if (/\bHTTP\s+[1-5]\d\d\b/i.test(errorText)) return false;
  // Same guard as isTransientNetworkErrorText: `Embedding API failed …: ${status} ${body}`
  // carries the status without an "HTTP" prefix.
  if (/\b(?:Embedding|Rerank)\s+API\s+failed\b[^:\n]{0,120}:\s*[1-5]\d\d\b/i.test(errorText)) return false;
  return PROVIDER_TIMEOUT_HEALTH_TEXT.test(errorText);
}

/**
 * True when an api_health_log failure row is a soft/expected limit (rate limit, daily cap, …).
 * Matches both the explicit prefix logApiHealth stamps for `soft: true`, and common free-text
 * shapes from older rows / call sites that forget the flag but still say "HTTP 429".
 */
export function isSoftHealthFailure(errorText: string | null | undefined): boolean {
  if (!errorText) return false;
  if (errorText.startsWith(HEALTH_CALLER_TIMEOUT_PREFIX)) return true;
  if (isStrategyRagRetrievalTimeoutText(errorText)) return true;
  if (errorText.includes(RAG_EMBED_PROVIDER_TIMEOUT_MESSAGE)) return true;
  // An explicit soft stamp wins. Rows already persisted as `[expected-limit] …` (fetchWithRetry
  // marks every AbortError/TimeoutError soft) must not turn hard and trip the breaker.
  if (errorText.startsWith(HEALTH_SOFT_FAILURE_PREFIX)) return true;
  // A named provider timeout must stay on the transient streak so it can escalate.
  if (isProviderTimeoutHealthText(errorText)) return false;
  // Legacy / free-text shapes that should never hard-STOP a lane on their own.
  return (
    /\bHTTP 429\b/i.test(errorText) ||
    /\brate limit(?:ed|ing)?\b/i.test(errorText) ||
    /\btoo many requests\b/i.test(errorText) ||
    /\bdaily (?:call )?budget exhausted\b/i.test(errorText) ||
    /\bkey pool exhausted\b/i.test(errorText) ||
    /\b25\/day cap\b/i.test(errorText) ||
    /\b25 requests per day\b/i.test(errorText) ||
    /\bproactive daily call budget\b/i.test(errorText) ||
    // Caller-budget cancellations whose text does not name a timeout. fetchWithRetry stores
    // the message, not the error name. nasdaq-calendar's per-day fetch aborts at 8s with
    // "This operation was aborted"; an AbortSignal.timeout() budget stores "The operation
    // was aborted due to timeout". GET /api/quote's 6s cascade aborts with its own reasons
    // (quote-cascade-budget.ts "cascade budget elapsed", route.ts "yahoo floor ready"), which
    // isAbortOrTimeoutError does not recognize, so they are matched here.
    /\bthis operation was aborted\b/i.test(errorText) ||
    /\bthe operation was aborted\b/i.test(errorText) ||
    /\bcascade budget elapsed\b/i.test(errorText) ||
    /\byahoo floor ready\b/i.test(errorText)
  );
}

/**
 * Prefix written into `error_text` when a failure is a **transport blip** — Node's `fetch()`
 * collapsing a dead keep-alive socket, a DNS hiccup, or an `ECONNRESET` into a bare
 * `"fetch failed"` with the real reason hidden on `err.cause`.
 *
 * This is a THIRD class, deliberately not folded into `HEALTH_SOFT_FAILURE_PREFIX`:
 *
 * - An **expected limit** (429, daily cap) is not a failure of the integration at all, so it is
 *   excluded from the hard consecutive-failure streak entirely.
 * - A **transport blip** might be the first second of a real outage.  It therefore still counts
 *   toward the hard streak — a provider that is genuinely unreachable must still page — but it
 *   does not get to page on its own the instant five of them land back to back.  Five failures
 *   twenty seconds apart is a blip; five failures still going ten minutes later is an outage.
 *
 * That distinction is the whole point: classifying these as plain soft would make a real network
 * outage silent, which is strictly worse than the noise this replaces.
 */
export const HEALTH_TRANSIENT_FAILURE_PREFIX = "[transient-network] ";

/**
 * True when an api_health_log failure row is a transport blip (see the prefix above).  An
 * expected-limit row is never also transient — soft classification wins, so a 429 keeps its
 * existing "does not count at all" treatment rather than being promoted into the streak.
 */
export function isTransientHealthFailure(errorText: string | null | undefined): boolean {
  if (!errorText) return false;
  if (errorText.startsWith(HEALTH_TRANSIENT_FAILURE_PREFIX)) return true;
  if (
    isStrategyRagRetrievalTimeoutText(errorText)
    || errorText.startsWith(HEALTH_CALLER_TIMEOUT_PREFIX)
    || errorText.includes(RAG_EMBED_PROVIDER_TIMEOUT_MESSAGE)
  ) {
    return false;
  }
  if (isProviderTimeoutHealthText(errorText)) return true;
  if (isSoftHealthFailure(errorText)) return false;
  return isTransientNetworkErrorText(errorText);
}

/**
 * Classifies the latest failure text for a dependency lane (ops / detailed health). Returns null when
 * the text is a normal provider/transport failure.
 */
export function connectionHealthFailureClass(errorText: string | null | undefined): string | null {
  if (!errorText) return null;
  if (
    isStrategyRagRetrievalTimeoutText(errorText)
    || isRagEmbedProviderTimeoutText(errorText)
    || errorText.startsWith(HEALTH_CALLER_TIMEOUT_PREFIX)
  ) {
    return "timeout";
  }
  if (isDependencyDbContentionMessage(errorText)) return HEALTH_FAILURE_CLASS_DEPENDENCY_DB;
  if (isLocalDbFaultMessage(errorText)) return "local-db-contention";
  if (isTransientHealthFailure(errorText)) return "transient-network";
  if (isSoftHealthFailure(errorText)) return "expected-limit";
  return null;
}

/**
 * How long a run of consecutive transport blips must keep failing before it is treated as a real
 * outage and captured at Sentry `error` level (which is what pages).  Below this, the lane is
 * captured at `warning`: the event is still recorded, Admin Connections still paints the lane,
 * but nobody is woken for a socket that died and came back.
 *
 * Ten minutes is chosen against the two shapes actually seen in prod.  A burst lane (a calendar
 * fetch that issues several requests seconds apart) produces its whole five-failure streak inside
 * one blip and stays a warning.  A low-frequency lane (an hourly probe) spreads five consecutive
 * failures over hours, so a genuine outage there clears this window on the very first alert and
 * pages exactly as it does today.
 */
export const HEALTH_TRANSIENT_ESCALATION_MS = 10 * 60_000;

/** `HEALTH_TRANSIENT_ESCALATION_MINUTES` override, falling back to the constant above. */
export function transientEscalationWindowMs(env: Record<string, string | undefined> = process.env): number {
  // `Number("")` is 0, so an empty/unset variable must be rejected BEFORE the numeric check —
  // otherwise a blank env var silently means "escalate every blip immediately".
  const text = (env.HEALTH_TRANSIENT_ESCALATION_MINUTES ?? "").trim();
  if (text === "") return HEALTH_TRANSIENT_ESCALATION_MS;
  const minutes = Number(text);
  if (Number.isFinite(minutes) && minutes >= 0) return minutes * 60_000;
  return HEALTH_TRANSIENT_ESCALATION_MS;
}

/**
 * Max rows read from api_health_log when walking a lane's history for hard-streak heuristics
 * (getLaneHealth).  Storage retention is forever (Jay 2026-10-15); this is a read bound only.
 */
export const HEALTH_LOG_LANE_CAP = 500;

/** Durable ISO start of the current unbroken hard-failure run — survives unbounded api_health_log history. */
export const HEALTH_HARD_STREAK_START_PREFIX = "health:hard-streak-start:";

export function hardStreakStartSettingKey(
  service: string,
  keySource: string | null,
  userId?: string | null
): string {
  const src = keySource ?? "none";
  if (src === "user" && userId != null) {
    return `${HEALTH_HARD_STREAK_START_PREFIX}${service}:user:${userId}`;
  }
  return `${HEALTH_HARD_STREAK_START_PREFIX}${service}:${src}`;
}

/** Durable hard-streak record — survives api_health_log FIFO for both start and class. */
export type DurableHardStreak = {
  startedTs: string;
  /** Sticky false once any hard non-transient failure is observed in the run. */
  entirelyTransient: boolean;
};

function readDurableHardStreak(key: string): DurableHardStreak | null {
  try {
    const row = getDb().prepare(`SELECT value FROM settings WHERE key = ?`).get(key) as
      | { value: string }
      | undefined;
    if (!row?.value) return null;
    const parsed = JSON.parse(row.value) as unknown;
    // Legacy: bare ISO string from the first durable-start tip.
    if (typeof parsed === "string") {
      return Number.isFinite(Date.parse(parsed))
        ? { startedTs: parsed, entirelyTransient: true }
        : null;
    }
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as DurableHardStreak).startedTs === "string" &&
      typeof (parsed as DurableHardStreak).entirelyTransient === "boolean" &&
      Number.isFinite(Date.parse((parsed as DurableHardStreak).startedTs))
    ) {
      return parsed as DurableHardStreak;
    }
    return null;
  } catch {
    return null;
  }
}

function writeDurableHardStreak(key: string, streak: DurableHardStreak): void {
  try {
    const updated_at = new Date().toISOString();
    getDb()
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(key, JSON.stringify(streak), updated_at);
  } catch {
    // Health path must never throw.
  }
}

function clearHardStreakStart(key: string): void {
  try {
    getDb().prepare(`DELETE FROM settings WHERE key = ?`).run(key);
  } catch {
    // Health path must never throw.
  }
}


/**
 * Which condition set `stoppedWorking` (see getServiceHealthSummaries). "consecutive-failures" is
 * the HARD one — the only one strong enough to act on automatically (`app/api/health` fails
 * liveness on it, data-providers.ts trips the enrichment breaker on it). The two "no-success"
 * kinds are SOFT heuristics that a single cold-start failure can trip, and consumers that count or
 * alarm on stopped lanes must weight them below the hard one rather than lumping all three into one
 * number. Carried alongside `stoppedReason` so a client that cannot import this module (the admin
 * connections page is "use client") discriminates on the kind instead of string-matching the prose.
 */
// "expected-limit" is a fourth, ANNOTATION-ONLY kind: never derived from the log here, only
// stamped by surfaces that know a lane is inside a known quota window (e.g. the Pinecone
// monthly write-unit breaker in pinecone-wu-breaker.ts). Clients must render it as SOFT
// (yellow expected-limit), never hard STOPPED.
export type HealthStoppedReasonKind = "consecutive-failures" | "no-success-ever" | "no-success-this-hour" | "expected-limit";
// RAG services (Pinecone, embed, rerank) already get their OWN explicit, operation-scoped alert
// from vector-db.ts's withRagApiHealth -> alertRagConnectionFailure (richer message: which
// operation failed, usage-limit escalation via alertUsageLimitHit, its own 1h cooldown). Without
// this exclusion, logApiHealth's automatic alertConnectionFailure below ALSO fires for the same
// failure (generic "<service> connection failed" text, its own separate 6h cooldown clock) — two
// uncoordinated alerts, ~1s apart, for one underlying event (confirmed 2026-07-07T14:01Z and
// 22:01Z in prod). Keep the richer vector-db.ts alert as the single source of truth for these
// lanes; every OTHER provider (finnhub, tiingo, twelvedata, etc.) has no dedicated alerter, so it
// still needs this generic automatic path.
//
// "voyage"/"voyage-rerank" are the pre-2026-07-19 lane names (still written by
// recordMissingRagKey's missing-API-key path, and possibly present in historical rows/branches in
// flight elsewhere) — kept for back-compat. "rag-embed"/"rag-rerank" are the provider-generic lane
// names withRagApiHealth now uses for actual embed/rerank call failures, so an OpenRouter/
// SiliconFlow-served operation gets the same dedicated-alerting exclusion Voyage always had.
const RAG_SERVICES_WITH_OWN_ALERTING = new Set(["pinecone", "voyage", "voyage-rerank", "rag-embed", "rag-rerank"]);
// congress-inbound-push pages from alertPeerPushReceiptGap on the first missing ack.
// Leaving it on the generic 5-streak path would either delay that page or send a second one.
const LANES_WITH_OWN_ALERTING = new Set([...RAG_SERVICES_WITH_OWN_ALERTING, "congress-inbound-push"]);

/**
 * Per-credential-lane health for the API circuit breaker. A "lane" is (service, keySource) — the SAME
 * granularity `getServiceHealthSummaries` and the whole health store already use — NOT per-user, so a
 * globally-dead env key trips once (not per user) and a user's own bad key trips only that user's lane
 * without stopping the shared env lane. `stoppedWorking` reuses the exact predicate below (kept in sync
 * with getServiceHealthSummaries): the last 5 calls all failed, or active-this-hour with no recent
 * success. Read-only; never throws (returns a not-stopped default on any DB error).
 */
export function getLaneHealth(
  service: string,
  keySource: string | null,
  userId?: string | null
): {
  stoppedWorking: boolean;
  reason: string | null;
  lastFailureTs: string | null;
  /** True only when the HARD streak holds AND every row in it is a transport blip. */
  transientStreak: boolean;
  /**
   * ts of the first failure in the ENTIRE consecutive hard-failure run (not merely the oldest of
   * the last-5 sample, and not truncated by HEALTH_LOG_LANE_CAP FIFO). Backed by a durable
   * settings key so a high-volume outage cannot reset the escalation clock. Set whenever the tip
   * row is a hard failure — including short runs (<5) — so sparse RAG lanes can escalate via
   * wall-clock before five rows accumulate. Null only when the tip is not a hard failure.
   */
  streakStartedTs: string | null;
} {
  try {
    const db = getDb();
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    // For a per-USER credential lane (keySource "user"), scope the failure streak to THIS user's own
    // history — otherwise one tenant's 5 failures would trip a provider-degraded alert for every other
    // user sharing the (service, "user") lane. Global/env/none lanes stay aggregate (no user predicate).
    const scopeUser = keySource === "user" && userId != null;
    const userClause = scopeUser ? " AND user_id IS ?" : "";
    const withUser = (params: unknown[]): unknown[] => (scopeUser ? [...params, userId] : params);
    // Pull error_text so expected-limit (soft) failures can be excluded from the HARD consecutive
    // streak — five 429s or a daily-cap row must not trip the enrichment circuit breaker.
    const pendingNewestFirst = pendingHealthRows(service, keySource, userId);
    const last5db = db
      .prepare(
        `SELECT ok, error_text, ts FROM api_health_log WHERE service = ? AND key_source IS ?${userClause} ORDER BY ts DESC, rowid DESC LIMIT 5`
      )
      .all(...withUser([service, keySource])) as Array<{ ok: number; error_text: string | null; ts: string }>;
    const last5 = [...pendingNewestFirst, ...last5db].slice(0, 5);
    const lastSuccessDb = db
      .prepare(`SELECT ts FROM api_health_log WHERE service = ? AND key_source IS ?${userClause} AND ok = 1 ORDER BY ts DESC, rowid DESC LIMIT 1`)
      .get(...withUser([service, keySource])) as { ts: string } | undefined;
    const lastFailureDb = db
      .prepare(`SELECT ts FROM api_health_log WHERE service = ? AND key_source IS ?${userClause} AND ok = 0 ORDER BY ts DESC, rowid DESC LIMIT 1`)
      .get(...withUser([service, keySource])) as { ts: string } | undefined;
    const lastSuccess = pendingNewestFirst.find((row) => row.ok === 1) ?? lastSuccessDb;
    const lastFailure = pendingNewestFirst.find((row) => row.ok === 0) ?? lastFailureDb;
    const pendingLastHour = pendingNewestFirst.filter((row) => row.ts >= hourAgo).length;
    const callsLastHour =
      pendingLastHour +
      (
        db.prepare(`SELECT COUNT(*) as cnt FROM api_health_log WHERE service = ? AND key_source IS ?${userClause} AND ts >= ?`).get(...withUser([service, keySource]), hourAgo) as { cnt: number }
      ).cnt;

    let stoppedWorking = false;
    let reason: string | null = null;
    // `streakStartedTs` is the start of the ENTIRE consecutive hard-failure run (walk newest→oldest
    // past the last-5 sample until a success or soft row), so `now - streakStartedTs` is how long
    // the lane has been failing — the quantity that separates a burst of blips from an outage.
    // Anchoring only to last-5 would keep a busy lane forever inside the escalation window.
    // Importantly: set this whenever the tip is a hard failure, EVEN when the run is shorter than
    // five rows — sparse RAG lanes otherwise stay warning forever because they never fill last-5.
    let transientStreak = false;
    let streakStartedTs: string | null = null;
    // Whether EVERY hard row in the unbroken run (not just last-5) is a transport blip.
    // Computed on the same walk as streakStartedTs so a hard HTTP 401 that aged out of the
    // last-5 sample cannot be erased by later socket errors (Codex P2 on #3195).
    let runEntirelyTransient = false;
    const tipIsHardFailure =
      last5.length > 0 && last5[0].ok === 0 && !isSoftHealthFailure(last5[0].error_text);
    if (tipIsHardFailure) {
      // Walk the capped lane history newest-first; the last hard row before a success/soft break
      // is the start of this consecutive run (may be far older than last5 on a busy lane, or
      // shorter than 5 on a sparse one).
      const historyDb = db
        .prepare(
          `SELECT ok, error_text, ts FROM api_health_log WHERE service = ? AND key_source IS ?${userClause} ORDER BY ts DESC, rowid DESC LIMIT ?`
        )
        .all(...withUser([service, keySource]), HEALTH_LOG_LANE_CAP) as Array<{
          ok: number;
          error_text: string | null;
          ts: string;
        }>;
      const history = [...pendingNewestFirst, ...historyDb].slice(0, HEALTH_LOG_LANE_CAP);
      let runStart: string | null = null;
      let entirelyTransient = true;
      let sawHard = false;
      for (const row of history) {
        if (row.ok === 1 || isSoftHealthFailure(row.error_text)) break;
        sawHard = true;
        runStart = row.ts;
        if (!isTransientHealthFailure(row.error_text)) entirelyTransient = false;
      }
      const walkStart = runStart ?? last5[0]?.ts ?? null;
      const walkEntirelyTransient = sawHard && entirelyTransient;
      // Persist start + hard/transient class outside the FIFO health log (Codex P1/P2 on #3195).
      // Once written, never advance startedTs; entirelyTransient is sticky-false. Cleared only
      // from logApiHealth on success/soft — getLaneHealth stays read-only for circuit-breaker
      // preflight (no DELETE on healthy/soft/empty tips).
      const durableKey = hardStreakStartSettingKey(service, keySource, scopeUser ? userId : null);
      let durable = readDurableHardStreak(durableKey);
      if (!durable && walkStart) {
        durable = { startedTs: walkStart, entirelyTransient: walkEntirelyTransient };
        writeDurableHardStreak(durableKey, durable);
      } else if (durable && durable.entirelyTransient && !walkEntirelyTransient && sawHard) {
        durable = { startedTs: durable.startedTs, entirelyTransient: false };
        writeDurableHardStreak(durableKey, durable);
      }
      streakStartedTs = durable?.startedTs ?? walkStart;
      runEntirelyTransient = durable
        ? durable.entirelyTransient && walkEntirelyTransient
        : walkEntirelyTransient;
      // Sticky: if durable already recorded a hard non-transient, keep false even when FIFO
      // dropped that row from the retained walk.
      if (durable && !durable.entirelyTransient) runEntirelyTransient = false;
    }
    // HARD consecutive-failures: every one of the last 5 rows is a non-soft failure. Soft/expected
    // limits (429, daily cap) alone never set this reason — they may still surface as the softer
    // "no success this hour" heuristics below (yellow DEGRADED, not red STOPPED for circuit trips
    // that only key off HEALTH_REASON_CONSECUTIVE_FAILURES in the enrichment breaker).
    // Still requires length >= 5 even though streakStartedTs is set for shorter hard runs above.
    if (
      last5.length >= 5 &&
      last5.every((r) => r.ok === 0 && !isSoftHealthFailure(r.error_text))
    ) {
      stoppedWorking = true;
      reason = HEALTH_REASON_CONSECUTIVE_FAILURES;
      transientStreak = runEntirelyTransient;
    } else if (callsLastHour > 0 && !lastSuccess) {
      stoppedWorking = true;
      reason = "Active in past hour but no successful call ever";
    } else if (callsLastHour > 0 && lastSuccess && lastSuccess.ts < hourAgo) {
      stoppedWorking = true;
      reason = "Active in past hour but no success in 60 min";
    }
    return { stoppedWorking, reason, lastFailureTs: lastFailure?.ts ?? null, transientStreak, streakStartedTs };
  } catch {
    return { stoppedWorking: false, reason: null, lastFailureTs: null, transientStreak: false, streakStartedTs: null };
  }
}
// ── Types ─────────────────────────────────────────────────────────────────────

export interface ServiceHealthSummary {
  service: string;
  keySource: string | null;
  lastSuccessTs: string | null;
  lastSuccessLatencyMs: number | null;
  lastFailureTs: string | null;
  lastFailureError: string | null;
  /** Calls in the trailing hour / 24h (full table count for the lane). */
  callsLastHour: number;
  callsLast24h: number;
  stoppedWorking: boolean;
  stoppedReason: string | null;
  /** Which condition set `stoppedWorking` — hard vs soft; null when not stopped. Optional so the
   *  admin connections route can keep synthesizing never-used placeholder lanes as plain object
   *  literals (they have no log and no stop state). */
  stoppedReasonKind?: HealthStoppedReasonKind | null;
  /** @deprecated FIFO lane cap removed 2026-10-15; omitted on live summaries. */
  laneLogCap?: number;
  /**
   * Product-retired vendor lane (FMP / Quiver / UW / FilingAPI). Admin Connections must
   * render these as muted OFF — not red STOPPED — and exclude them from the "N stopped"
   * header. Stamped by `getServiceHealthSummaries` from `retired-direct-vendors` so ops
   * snapshot and `/api/health` see the same OFF as Connections (leftover 401 rows must
   * not paint a retired vendor as a live outage).
   */
  intentionalOff?: boolean;
}

/**
 * Coolify `DB_BOOTSTRAP=live` restarts page every probe that 5xxs during the first minutes
 * (nasdaq-quote / vix / congress.trade / alpaca-broker). Those are boot, not an outage.
 * Tests and local/dev never set `DB_BOOTSTRAP=live`, so the existing hard-streak pages stay.
 */
export const CONNECTION_ALERT_STARTUP_GRACE_SECONDS = 5 * 60;

export function shouldSuppressConnectionAlertForStartup(
  processUptimeSeconds: number,
  env: Record<string, string | undefined> = process.env
): boolean {
  if (env.DB_BOOTSTRAP !== "live") return false;
  const raw = Number(env.HEALTH_ALERT_STARTUP_GRACE_SECONDS ?? CONNECTION_ALERT_STARTUP_GRACE_SECONDS);
  const grace = Number.isFinite(raw) && raw >= 0 ? raw : CONNECTION_ALERT_STARTUP_GRACE_SECONDS;
  return processUptimeSeconds < grace;
}

export interface HealthLogRow {
  id: string;
  service: string;
  ts: string;
  ok: number;
  latency_ms: number | null;
  error_text: string | null;
  key_source: string | null;
  user_id: string | null;
}

export interface ErrorPatternRow {
  id: string;
  service: string;
  fingerprint: string;
  error_text: string;
  first_seen: string;
  last_seen: string;
  count: number;
  key_source: string | null;
}

// ── Write ──────────────────────────────────────────────────────────────────────


type ApiHealthLogOpts = {
  service: string;
  ok: boolean;
  latencyMs?: number;
  errorText?: string;
  keySource?: string;
  userId?: string;
  quotaResetAt?: string;
  soft?: boolean;
};

type BufferedHealth = ApiHealthLogOpts & { bufferedAt: string };

const apiHealthBuffer: BufferedHealth[] = [];
let apiHealthFlushTimeout: ReturnType<typeof setTimeout> | null = null;

function healthErrorTextForLog(opts: ApiHealthLogOpts): string | null {
  let errorText = opts.errorText ?? null;
  if (!opts.ok && errorText && isStrategyRagRetrievalTimeoutText(errorText)) {
    if (!errorText.startsWith(HEALTH_CALLER_TIMEOUT_PREFIX)) {
      errorText = `${HEALTH_CALLER_TIMEOUT_PREFIX}${errorText}`;
    }
    return errorText;
  }
  const filingApiAuthSoft =
    opts.service === "filingapi" && !opts.ok && isFilingApiAuthErrorText(errorText);
  // Named provider timeouts win over a caller's `soft: true`. fetchWithRetry sets that flag
  // for every AbortError/TimeoutError, including a headers timeout whose message names the
  // error. A bare "This operation was aborted" does not match and stays an expected limit.
  if (!opts.ok && errorText && isProviderTimeoutHealthText(errorText)) {
    if (!errorText.startsWith(HEALTH_TRANSIENT_FAILURE_PREFIX)) {
      errorText = `${HEALTH_TRANSIENT_FAILURE_PREFIX}${errorText}`;
    }
    return errorText;
  }
  if (!opts.ok && errorText && (opts.soft || filingApiAuthSoft || isSoftHealthFailure(errorText))) {
    if (!errorText.startsWith(HEALTH_SOFT_FAILURE_PREFIX)) {
      errorText = `${HEALTH_SOFT_FAILURE_PREFIX}${errorText}`;
    }
  } else if (!opts.ok && errorText && isTransientHealthFailure(errorText)) {
    if (!errorText.startsWith(HEALTH_TRANSIENT_FAILURE_PREFIX)) {
      errorText = `${HEALTH_TRANSIENT_FAILURE_PREFIX}${errorText}`;
    }
  }
  return errorText;
}

function bufferMatchesLane(
  opts: BufferedHealth,
  service: string,
  keySource: string | null,
  userId?: string | null
): boolean {
  if (opts.service !== service) return false;
  if ((opts.keySource ?? null) !== keySource) return false;
  if (keySource === "user" && userId != null) return (opts.userId ?? null) === userId;
  return true;
}

function pendingHealthRows(
  service: string,
  keySource: string | null,
  userId?: string | null
): Array<{ ok: number; error_text: string | null; ts: string }> {
  return apiHealthBuffer
    .filter((opts) => bufferMatchesLane(opts, service, keySource, userId))
    .map((opts) => ({
      ok: opts.ok ? 1 : 0,
      error_text: healthErrorTextForLog(opts),
      ts: opts.bufferedAt
    }))
    .reverse();
}

function scheduleApiHealthFlush(): void {
  if (apiHealthFlushTimeout) return;
  apiHealthFlushTimeout = setTimeout(flushApiHealthBuffer, 5000);
  apiHealthFlushTimeout.unref();
}

export function flushApiHealthBuffer(): void {
  if (apiHealthFlushTimeout) {
    clearTimeout(apiHealthFlushTimeout);
    apiHealthFlushTimeout = null;
  }
  if (apiHealthBuffer.length === 0) return;
  const batch = apiHealthBuffer.splice(0, apiHealthBuffer.length);
  let processed: Array<{
    service: string;
    ok: boolean;
    latencyMs?: number;
    quotaResetAt?: string;
    now: string;
    id: string;
    keySource: string | null;
    userId: string | null;
    errorText: string | null;
    isSoft: boolean;
  }>;
  try {
    const db = getDb();

    processed = batch.map((opts) => {
      const now = opts.bufferedAt;
      const id = randomUUID();
      const keySource = opts.keySource ?? null;
      const userId = opts.userId ?? null;
      const errorText = healthErrorTextForLog(opts);
      return {
        service: opts.service,
        ok: opts.ok,
        latencyMs: opts.latencyMs,
        quotaResetAt: opts.quotaResetAt,
        now,
        id,
        keySource,
        userId,
        errorText,
        isSoft: isSoftHealthFailure(errorText ?? "")
      };
    });

    db.transaction(() => {
      const insertRow = db.prepare(`INSERT INTO api_health_log (id, service, ts, ok, latency_ms, error_text, key_source, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      const updatePattern = db.prepare(`INSERT INTO api_health_error_patterns
               (id, service, fingerprint, error_text, first_seen, last_seen, count, key_source)
             VALUES (?, ?, ?, ?, ?, ?, 1, ?)
             ON CONFLICT(service, fingerprint, key_source) DO UPDATE SET
               last_seen = excluded.last_seen,
               count = count + 1`);
      for (const p of processed) {
        insertRow.run(p.id, p.service, p.now, p.ok ? 1 : 0, p.latencyMs ?? null, p.errorText, p.keySource, p.userId);

        if (!p.ok && p.errorText) {
          const normalized = p.errorText.trim().toLowerCase().replace(/\s+/g, " ");
          const fingerprint = createHash("sha256").update(normalized).digest("hex").slice(0, 12);
          const patternId = randomUUID();
          const patternKeySource = p.keySource ?? "";
          updatePattern.run(patternId, p.service, fingerprint, p.errorText, p.now, p.now, patternKeySource);
        }
      }
    })();
    rememberHealthLanes(db, processed);
  } catch {
    apiHealthBuffer.unshift(...batch);
    if (apiHealthBuffer.length > 200) apiHealthBuffer.length = 200;
    if (!process.env.VITEST) scheduleApiHealthFlush();
    return;
  }

  try {
    // Post-transaction operations
    for (const p of processed) {
      const streakKey = hardStreakStartSettingKey(p.service, p.keySource, p.userId);
      if (p.ok || p.isSoft) {
        clearHardStreakStart(streakKey);
      }

      if (
        !p.ok &&
        p.errorText &&
        !LANES_WITH_OWN_ALERTING.has(p.service) &&
        !isIntentionalOffHealthService(p.service)
      ) {
        if (p.isSoft && !p.quotaResetAt) {
          // pure expected-limit with no known reset: no automatic alert
        } else {
          const lane = getLaneHealth(p.service, p.keySource, p.userId);
          if (p.quotaResetAt || lane.reason === HEALTH_REASON_CONSECUTIVE_FAILURES) {
            const escalationWindowMs = transientEscalationWindowMs();
            const streakStartedMs = lane.streakStartedTs ? Date.parse(lane.streakStartedTs) : NaN;
            const transientBlip =
              !p.quotaResetAt &&
              lane.reason === HEALTH_REASON_CONSECUTIVE_FAILURES &&
              lane.transientStreak &&
              (!Number.isFinite(streakStartedMs) || Date.now() - streakStartedMs < escalationWindowMs);
            void alertConnectionFailure(p.service, p.keySource, p.userId, p.errorText, {
              // This caller HAS aged the streak: anything that is not a within-window
              // transient blip is escalated, so the helper must not re-classify the
              // latest row's text back down to record-only.
              escalated: !transientBlip,
              skipSentry: p.isSoft || /429|rate limit/i.test(p.errorText),
              cooldownUntil:
                p.quotaResetAt ??
                (transientBlip
                  ? new Date(
                      (Number.isFinite(streakStartedMs) ? streakStartedMs : Date.now()) + escalationWindowMs
                    ).toISOString()
                  : undefined),
              transientBlip
            });
          }
        }
      }
    }
  } catch {
    // Alerts must never resurrect a committed batch or throw out of health logging.
  }
}

export function logApiHealth(opts: ApiHealthLogOpts): void {
  apiHealthBuffer.push({ ...opts, bufferedAt: new Date().toISOString() });
  if (process.env.VITEST || apiHealthBuffer.length >= 50) {
    flushApiHealthBuffer();
    return;
  }
  scheduleApiHealthFlush();
}

// ── Read ───────────────────────────────────────────────────────────────────────

interface ServiceKeyLane { service: string; key_source: string | null }

// ST-4635: `/api/health` (snapshot refresh) and the per-tick health-lane re-probe both need the
// list of (service, key_source) lanes.  It used to come from
// `SELECT DISTINCT service, key_source FROM api_health_log`, which walks the whole covering index.
// api_health_log keeps every row (lifetime retention, ~1.8M rows on prod 2026-11-16), and that one
// synchronous statement held the event loop 15.9-18.8s on prod.  The host watchdog then failed
// two /api/health probes and restarted the container, killing in-flight strategy runs.
//
// Two layers now:
//  1. A loose index scan.  Each step is a MIN() seek on idx_api_health_log_service_key
//     (service, key_source, ts DESC), so a load costs O(lanes * log rows) instead of O(rows).
//  2. A per-connection lane cache.  The first load on a connection is synchronous (once per
//     process).  After the TTL the cache keeps serving the last list and refreshes in the
//     background with an async loose scan that yields the event loop between services, so the
//     serving path never runs a bulk reload.  flushApiHealthBuffer adds every lane it inserts, so
//     a new lane shows up at once, not one TTL later.
const DEFAULT_HEALTH_LANE_CACHE_TTL_MS = 5 * 60_000;

function healthLaneCacheTtlMs(): number {
  const raw = process.env.HEALTH_LANE_CACHE_TTL_MS;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  // Tests write api_health_log rows directly with SQL and read them back at once.  Production has
  // one writer (flushApiHealthBuffer), which keeps the cache current itself.
  return process.env.VITEST ? 0 : DEFAULT_HEALTH_LANE_CACHE_TTL_MS;
}

interface HealthLaneCache {
  lanes: Map<string, ServiceKeyLane>;
  loadedAtMs: number;
  /** In-flight background refresh, if any. */
  refreshing?: Promise<void>;
  /** Lanes the writer committed while a refresh was running; merged into its result. */
  addedDuringRefresh?: Map<string, ServiceKeyLane>;
}

// Keyed by connection so a test that swaps DATABASE_URL (or a reopened handle) never reads
// another database's lanes.  Pinned on globalThis so separate Next.js bundle copies of this
// module share one cache instead of each paying for its own load.
declare global {
  var __stHealthLaneCaches: WeakMap<object, HealthLaneCache> | undefined;
}
const healthLaneCaches = (globalThis.__stHealthLaneCaches ??= new WeakMap<object, HealthLaneCache>());

// JSON keeps NULL and '' key_source distinct, and a `::` inside a service name cannot collide
// with another (service, key_source) pair.
function healthLaneKey(service: string, keySource: string | null): string {
  return JSON.stringify([service, keySource]);
}

type HealthDb = ReturnType<typeof getDb>;

function healthLaneStatements(db: HealthDb) {
  return {
    firstService: db.prepare(`SELECT MIN(service) AS service FROM api_health_log`),
    nextService: db.prepare(`SELECT MIN(service) AS service FROM api_health_log WHERE service > ?`),
    hasNullKey: db.prepare(
      `SELECT 1 AS hit FROM api_health_log WHERE service = ? AND key_source IS NULL LIMIT 1`
    ),
    firstKey: db.prepare(
      `SELECT MIN(key_source) AS key_source FROM api_health_log WHERE service = ? AND key_source IS NOT NULL`
    ),
    nextKey: db.prepare(
      `SELECT MIN(key_source) AS key_source FROM api_health_log WHERE service = ? AND key_source > ?`
    )
  };
}

function serviceLanes(stmts: ReturnType<typeof healthLaneStatements>, service: string): ServiceKeyLane[] {
  const lanes: ServiceKeyLane[] = [];
  // Same order as the old `ORDER BY service, key_source`: SQLite sorts NULL first.
  if (stmts.hasNullKey.get(service)) lanes.push({ service, key_source: null });
  let key = (stmts.firstKey.get(service) as { key_source: string | null } | undefined)?.key_source ?? null;
  while (key !== null) {
    lanes.push({ service, key_source: key });
    key = (stmts.nextKey.get(service, key) as { key_source: string | null } | undefined)?.key_source ?? null;
  }
  return lanes;
}

function firstLaneService(stmts: ReturnType<typeof healthLaneStatements>): string | null {
  return (stmts.firstService.get() as { service: string | null } | undefined)?.service ?? null;
}

function nextLaneService(stmts: ReturnType<typeof healthLaneStatements>, service: string): string | null {
  return (stmts.nextService.get(service) as { service: string | null } | undefined)?.service ?? null;
}

/** Loose index scan over idx_api_health_log_service_key.  Exported for the plan regression test. */
export function loadHealthLanesFromDb(db: HealthDb): ServiceKeyLane[] {
  const stmts = healthLaneStatements(db);
  const lanes: ServiceKeyLane[] = [];
  for (let service = firstLaneService(stmts); service !== null; service = nextLaneService(stmts, service)) {
    lanes.push(...serviceLanes(stmts, service));
  }
  return lanes;
}

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Same result as {@link loadHealthLanesFromDb}, but yields the event loop after every service, so
 * one synchronous slice is a handful of index seeks no matter how many lanes exist.
 */
export async function loadHealthLanesFromDbAsync(
  db: HealthDb,
  yieldBetweenServices: () => Promise<void> = yieldToEventLoop
): Promise<ServiceKeyLane[]> {
  const stmts = healthLaneStatements(db);
  const lanes: ServiceKeyLane[] = [];
  for (let service = firstLaneService(stmts); service !== null; service = nextLaneService(stmts, service)) {
    lanes.push(...serviceLanes(stmts, service));
    await yieldBetweenServices();
  }
  return lanes;
}

function laneMap(lanes: ServiceKeyLane[]): Map<string, ServiceKeyLane> {
  const map = new Map<string, ServiceKeyLane>();
  for (const lane of lanes) map.set(healthLaneKey(lane.service, lane.key_source), lane);
  return map;
}

function startBackgroundLaneRefresh(db: HealthDb, cache: HealthLaneCache): void {
  if (cache.refreshing) return;
  cache.addedDuringRefresh = new Map();
  cache.refreshing = (async () => {
    try {
      const lanes = laneMap(await loadHealthLanesFromDbAsync(db));
      for (const [key, lane] of cache.addedDuringRefresh ?? []) lanes.set(key, lane);
      // Only publish if this cache is still the live one (not invalidated mid-refresh).
      if (healthLaneCaches.get(db) === cache) {
        cache.lanes = lanes;
        cache.loadedAtMs = Date.now();
      }
    } catch (err) {
      // Keep serving the previous list, but back off: stamp the attempt so the next refresh waits
      // a full TTL instead of every stale read launching another scan.
      if (healthLaneCaches.get(db) === cache) cache.loadedAtMs = Date.now();
      console.warn(
        "[db-health] health lane refresh failed; serving the previous lane list until the next TTL:",
        safeErrorMessage(err)
      );
      // Sanitized message and stack only; no SQL binds, lane names or user data in the payload.
      captureHandledException(err, "health-lane-refresh", { cachedLaneCount: cache.lanes.size }, {
        component: "health-lane-cache"
      });
    } finally {
      cache.refreshing = undefined;
      cache.addedDuringRefresh = undefined;
    }
  })();
}

function cachedHealthLanes(db: HealthDb): Map<string, ServiceKeyLane> {
  const ttlMs = healthLaneCacheTtlMs();
  const now = Date.now();
  const cached = healthLaneCaches.get(db);
  if (cached && ttlMs > 0) {
    if (now - cached.loadedAtMs >= ttlMs) startBackgroundLaneRefresh(db, cached);
    return cached.lanes;
  }
  // Cold start (once per connection) or TTL 0: read synchronously.
  const lanes = laneMap(loadHealthLanesFromDb(db));
  healthLaneCaches.set(db, { lanes, loadedAtMs: now });
  return lanes;
}

/** Resolves when any in-flight background lane refresh finishes (tests). */
export async function awaitHealthLaneRefresh(): Promise<void> {
  try {
    await healthLaneCaches.get(getDb())?.refreshing;
  } catch {
    // No database yet: nothing to wait for.
  }
}

/** Record lanes that just committed so the cache never lags a new lane by a TTL. */
function rememberHealthLanes(db: HealthDb, inserted: Array<{ service: string; keySource: string | null }>): void {
  const cached = healthLaneCaches.get(db);
  if (!cached) return;
  for (const row of inserted) {
    const key = healthLaneKey(row.service, row.keySource);
    const lane = { service: row.service, key_source: row.keySource };
    if (!cached.lanes.has(key)) cached.lanes.set(key, lane);
    cached.addedDuringRefresh?.set(key, lane);
  }
}

/** Drop the cached lane list (tests, and any future bulk delete of api_health_log rows). */
export function invalidateHealthLaneCache(): void {
  try {
    healthLaneCaches.delete(getDb());
  } catch {
    // No database yet: nothing cached.
  }
}

function compareLanes(a: ServiceKeyLane, b: ServiceKeyLane): number {
  if (a.service !== b.service) return a.service < b.service ? -1 : 1;
  if (a.key_source === b.key_source) return 0;
  if (a.key_source === null) return -1;
  if (b.key_source === null) return 1;
  return a.key_source < b.key_source ? -1 : 1;
}

function listHealthLanes(): ServiceKeyLane[] {
  try {
    const db = getDb();
    const lanes = new Map(cachedHealthLanes(db));
    for (const opts of apiHealthBuffer) {
      const keySource = opts.keySource ?? null;
      const key = healthLaneKey(opts.service, keySource);
      if (!lanes.has(key)) lanes.set(key, { service: opts.service, key_source: keySource });
    }
    return [...lanes.values()].sort(compareLanes);
  } catch {
    return [];
  }
}

export function listHealthServices(): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const lane of listHealthLanes()) {
    if (seen.has(lane.service)) continue;
    seen.add(lane.service);
    names.push(lane.service);
  }
  return names;
}

export function getServiceHealthSummaries(): ServiceHealthSummary[] {
  try {
    const db = getDb();
    const lanes = listHealthLanes();
    const now = Date.now();
    const hourAgo = new Date(now - 60 * 60 * 1000).toISOString();
    const dayAgo = new Date(now - 24 * 60 * 60 * 1000).toISOString();
    // Prepare once.  The public health refresh calls this on the serving thread;
    // per-lane prepare() was N*5 statement compiles on every probe.
    const lastSuccessStmt = db.prepare(
      `SELECT ts, latency_ms FROM api_health_log
       WHERE service = ? AND key_source IS ? AND ok = 1
       ORDER BY ts DESC, rowid DESC LIMIT 1`
    );
    const lastFailureStmt = db.prepare(
      `SELECT ts, error_text FROM api_health_log
       WHERE service = ? AND key_source IS ? AND ok = 0
       ORDER BY ts DESC, rowid DESC LIMIT 1`
    );
    const callsSinceStmt = db.prepare(
      `SELECT COUNT(*) as cnt FROM api_health_log
       WHERE service = ? AND key_source IS ? AND ts >= ?`
    );
    const last5Stmt = db.prepare(
      `SELECT ok, error_text FROM api_health_log
       WHERE service = ? AND key_source IS ?
       ORDER BY ts DESC, rowid DESC LIMIT 5`
    );

    return lanes.map(({ service, key_source: ks }) => {
      const lastSuccess = lastSuccessStmt.get(service, ks) as { ts: string; latency_ms: number | null } | undefined;

      const lastFailure = lastFailureStmt.get(service, ks) as { ts: string; error_text: string | null } | undefined;

      const callsLastHour = (callsSinceStmt.get(service, ks, hourAgo) as { cnt: number }).cnt;

      const callsLast24h = (callsSinceStmt.get(service, ks, dayAgo) as { cnt: number }).cnt;

      // "Stopped working" detection — scoped per credential lane. Soft/expected-limit failures
      // (429, daily caps) do NOT count toward the hard consecutive-failures kind.
      const last5 = last5Stmt.all(service, ks) as Array<{ ok: number; error_text: string | null }>;

      let stoppedWorking = false;
      let stoppedReason: string | null = null;
      let stoppedReasonKind: HealthStoppedReasonKind | null = null;

      if (
        last5.length >= 5 &&
        last5.every((r) => r.ok === 0 && !isSoftHealthFailure(r.error_text))
      ) {
        stoppedWorking = true;
        stoppedReason = HEALTH_REASON_CONSECUTIVE_FAILURES;
        stoppedReasonKind = "consecutive-failures";
      } else if (callsLastHour > 0 && !lastSuccess) {
        stoppedWorking = true;
        stoppedReason = "Active in past hour but no successful call ever";
        stoppedReasonKind = "no-success-ever";
      } else if (callsLastHour > 0 && lastSuccess && lastSuccess.ts < hourAgo) {
        stoppedWorking = true;
        stoppedReason = "Active in past hour but no success in 60 min";
        stoppedReasonKind = "no-success-this-hour";
      }

      const intentionalOff = isIntentionalOffHealthService(service);
      return {
        service,
        keySource: ks,
        lastSuccessTs: lastSuccess?.ts ?? null,
        lastSuccessLatencyMs: lastSuccess?.latency_ms ?? null,
        lastFailureTs: lastFailure?.ts ?? null,
        lastFailureError: lastFailure?.error_text ?? null,
        callsLastHour,
        callsLast24h,
        // Leftover 401/5xx rows after a vendor retire must not paint the lane STOPPED.
        stoppedWorking: intentionalOff ? false : stoppedWorking,
        stoppedReason: intentionalOff ? intentionalOffHealthReason(service) : stoppedReason,
        stoppedReasonKind: intentionalOff ? null : stoppedReasonKind,
        intentionalOff: intentionalOff || undefined
      };
    });
  } catch {
    return [];
  }
}

/**
 * Hard outage only: last 5 calls all failed.  Soft "no success this hour" and
 * rate-limit rows are degraded signal, not a reason to paint the dependency down
 * or abandon a backup lane.
 */
export function isHardStoppedHealthSummary(
  summary: Pick<ServiceHealthSummary, "stoppedWorking" | "stoppedReasonKind" | "intentionalOff">
): boolean {
  if (summary.intentionalOff) return false;
  if (!summary.stoppedWorking) return false;
  return summary.stoppedReasonKind === "consecutive-failures";
}

// NOTE: `rowid DESC` tiebreaker — `ts` is ms-resolution, so rows written in the same millisecond
// otherwise return in arbitrary order and "the newest row" reads become nondeterministic (bit
// test/data-providers.test.ts's newest-row assertion, 2026-07-10). It must be `rowid` (implicit
// monotonic insertion order; `id TEXT PRIMARY KEY` does not alias it): `id` is a randomUUID, so
// ordering by it is a per-run coin flip, not a tiebreak.
export function getServiceHealthLog(
  service: string,
  limit = 100,
  offset = 0,
  keySource?: string | null
): HealthLogRow[] {
  try {
    const db = getDb();
    if (keySource !== undefined) {
      return db
        .prepare(
          `SELECT id, service, ts, ok, latency_ms, error_text, key_source, user_id
           FROM api_health_log
           WHERE service = ? AND key_source IS ?
           ORDER BY ts DESC, rowid DESC
           LIMIT ? OFFSET ?`
        )
        .all(service, keySource ?? null, limit, offset) as HealthLogRow[];
    }
    return db
      .prepare(
        `SELECT id, service, ts, ok, latency_ms, error_text, key_source, user_id
         FROM api_health_log
         WHERE service = ?
         ORDER BY ts DESC, rowid DESC
         LIMIT ? OFFSET ?`
      )
      .all(service, limit, offset) as HealthLogRow[];
  } catch {
    return [];
  }
}

export function getServiceErrorPatterns(
  service: string,
  keySource?: string | null
): ErrorPatternRow[] {
  try {
    const db = getDb();
    if (keySource !== undefined) {
      // Error patterns use "" sentinel (not NULL) so UNIQUE dedup works; map null → ""
      return db
        .prepare(
          `SELECT id, service, fingerprint, error_text, first_seen, last_seen, count, key_source
           FROM api_health_error_patterns
           WHERE service = ? AND key_source = ?
           ORDER BY last_seen DESC`
        )
        .all(service, keySource ?? "") as ErrorPatternRow[];
    }
    return db
      .prepare(
        `SELECT id, service, fingerprint, error_text, first_seen, last_seen, count, key_source
         FROM api_health_error_patterns
         WHERE service = ?
         ORDER BY last_seen DESC`
      )
      .all(service) as ErrorPatternRow[];
  } catch {
    return [];
  }
}

export function getAllErrorPatterns(): Record<string, ErrorPatternRow[]> {
  try {
    const db = getDb();
    const rows = db
      .prepare(
        `SELECT id, service, fingerprint, error_text, first_seen, last_seen, count, key_source
         FROM api_health_error_patterns
         ORDER BY last_seen DESC`
      )
      .all() as ErrorPatternRow[];
    const result: Record<string, ErrorPatternRow[]> = {};
    for (const row of rows) {
      // key_source is "" for no-key services (sentinel), never NULL in error_patterns
      const lane = `${row.service}:${row.key_source ?? ""}`;
      if (!result[lane]) result[lane] = [];
      result[lane].push(row);
    }
    return result;
  } catch {
    return {};
  }
}

// ── Connection Health & Storage Alerts ────────────────────────────────────────

const HEALTH_ALERT_COOLDOWN_PREFIX = "healthAlertSent";
// Default cooldown for an ordinary transient failure. A caller that knows the failure is a
// daily-quota exhaustion (persists until a known reset instant, not just "some hours") overrides
// this per-call via alertConnectionFailure's `opts.cooldownUntil` — see its doc comment.
const HEALTH_ALERT_COOLDOWN_MS = 6 * 60 * 60_000; // 6 hours

const STORAGE_ALERT_COOLDOWN_PREFIX = "storageAlertSent";
const STORAGE_ALERT_COOLDOWN_MS = 12 * 60 * 60_000; // 12 hours

function operatorAlertEmail(): string | undefined {
  return (
    process.env.USAGE_LIMIT_ALERT_EMAIL?.trim() ||
    process.env.ADMIN_ALERT_EMAIL?.trim() ||
    process.env.PRIMARY_USER_EMAIL?.trim() ||
    undefined
  );
}

/**
 * System-wide alerts go to every administrator via sendNotification (APNs is
 * auto-included when they have a registered device).  Pushover/email remain a
 * last-resort additionalDelivery only when no admin has a live device token and
 * those channels are not already in prefs — otherwise we double-send.
 */
async function deliverSystemAlertToAdmins(input: {
  type: "provider_degraded" | "storage_warning" | "liveness_warning";
  title: string;
  body: string;
  payload: unknown;
  kind: string;
}): Promise<void> {
  const { getNotifyPrefs, getPolicy, listActiveDeviceTokens } = await import("./db");
  const { isPushoverDeliverable, loadNotifyConfig, notify, operatorPushoverUserKey } = await import("./notify");
  const { sendNotification } = await import("./notifications");
  const { listAdminUserIds } = await import("./admin-user-ids");

  const adminIds = listAdminUserIds();
  const config = loadNotifyConfig();
  const prefs = getNotifyPrefs("local");
  const alreadySendingPushover = prefs.channels.includes("pushover");
  const alreadySendingEmail = prefs.channels.includes("email") && Boolean(prefs.email.trim());
  let anyAdminHasApns = false;
  for (const id of adminIds) {
    try {
      if (listActiveDeviceTokens(id).length > 0) {
        anyAdminHasApns = true;
        break;
      }
    } catch {
      /* registry hiccup must not block the rest of delivery */
    }
  }

  const fallbackEmail = operatorAlertEmail();
  const additionalDelivery =
    anyAdminHasApns || alreadySendingPushover || alreadySendingEmail
      ? undefined
      : isPushoverDeliverable(prefs, config)
        ? () =>
            notify(
              "local",
              { title: input.title, body: input.body, kind: input.kind, data: input.payload },
              {
                config,
                prefs: {
                  ...prefs,
                  channels: ["pushover"],
                  pushoverTarget: operatorPushoverUserKey(prefs),
                  updatedAt: prefs.updatedAt
                }
              }
            )
        : fallbackEmail && config.email.resendKey && config.email.from
          ? () =>
              notify(
                "local",
                { title: input.title, body: input.body, kind: input.kind, data: input.payload },
                {
                  config,
                  prefs: {
                    ...prefs,
                    channels: ["email" as const],
                    email: fallbackEmail,
                    updatedAt: prefs.updatedAt
                  }
                }
              )
          : undefined;

  for (const userId of adminIds) {
    const policy = getPolicy(userId);
    await sendNotification(
      { type: input.type, title: input.title, payload: input.payload },
      {
        userId,
        policy,
        directBody: input.body,
        notifyDeps: { config },
        ...(userId === "local" && additionalDelivery ? { additionalDelivery } : {})
      }
    ).catch(() => {});
  }
}

async function captureHealthSentryMessage(
  level: "warning" | "error",
  message: string,
  context: Record<string, string | number | boolean | null | undefined>
): Promise<boolean> {
  if (!process.env.SENTRY_DSN) return false;
  try {
    const mod = (await import("@sentry/nextjs")) as typeof import("@sentry/nextjs") & {
      default?: typeof import("@sentry/nextjs");
    };
    const captureMessage = mod.captureMessage ?? mod.default?.captureMessage;
    const withScope = mod.withScope ?? mod.default?.withScope;
    if (typeof captureMessage !== "function" || typeof withScope !== "function") return false;
    withScope((scope) => {
      scope.setLevel(level);
      scope.setTag("component", "api-health");
      if (context.service) scope.setTag("health.service", String(context.service));
      if (context.keySource) scope.setTag("health.key_source", String(context.keySource));
      // Lets an alert rule route on the CLASS of failure, not the level alone: "hard" is a real
      // provider/auth outage, "transient-network" is a socket/DNS blip that has not escalated.
      if (context.failureClass) scope.setTag("health.failure_class", String(context.failureClass));
      // Paging-class captures (liveness halt / escalation) carry an explicit tag so the
      // Sentry → PagerDuty alert rule can route on the class alone.
      if (context.paging !== undefined && context.paging !== null) {
        scope.setTag("health.paging", String(context.paging));
      }
      // Group by the STABLE lane identifier, not by the rendered message. Sentry's default
      // fingerprint for captureMessage is the message text, and these messages embed a DISPLAY
      // name that drifts ("Voyage" vs "voyage", "OpenRouter" vs "OpenRouter embed") — one lane
      // fragmented into six issues that way. `service` is the health-log service id and never
      // drifts, so grouping survives any future title rewording.
      if (context.service) {
        // Include the warning type so distinct liveness incidents (scheduler-stale vs
        // trading-liveness-degraded vs run-failure) group into separate Sentry issues
        // instead of collapsing into one.
        const fingerprint = ["api-health", String(context.service)];
        if (context.warningType) fingerprint.push(String(context.warningType));
        scope.setFingerprint(fingerprint);
      }
      scope.setContext("api-health", context);
      captureMessage(message);
    });
    return true;
  } catch {
    // Observability must not affect trading control flow.
    return false;
  }
}

function livenessWarningSentryService(warningType: string): string {
  if (warningType.startsWith("run_failure")) {
    return "run-failure-watchdog";
  }
  if (warningType.startsWith("scheduler")) {
    return "scheduler";
  }
  return "trading-liveness";
}

/**
 * Raise the generic "<service> connection failed" provider-degraded alert for a lane.
 *
 * A failure whose text is one of OUR OWN SQLite fault shapes never gets here past the
 * isLocalDbFaultMessage guard in the body — defense in depth for every non-RAG lane; the
 * Pinecone/RAG lanes are classified earlier, at withRagApiHealth in vector-db.ts (prod bug
 * 2026-08-09, see docs/rollouts/2026-08-09-pinecone-lock-mislabel.md).
 */
export async function alertConnectionFailure(
  service: string,
  keySource: string | null,
  userId: string | null,
  errorText: string,
  // `cooldownUntil`: an ISO instant a caller passes when it KNOWS this failure won't clear
  // before then (e.g. Alpha Vantage's daily-quota exhaustion, cooldownUntil = next
  // America/New_York midnight reset) — the alert is suppressed until that instant instead of
  // the generic HEALTH_ALERT_COOLDOWN_MS window. Falls back to the generic window when absent,
  // unparsable, or already in the past, so a bad/stale value never shortens the cooldown to
  // "always re-alert" or silences alerts forever.
  opts?: {
    skipSentry?: boolean;
    cooldownUntil?: string;
    /**
     * This streak is made entirely of transport blips and has not yet lasted the escalation
     * window (see `HEALTH_TRANSIENT_ESCALATION_MS`). Record it — audit row plus a `warning`
     * Sentry capture — but do NOT page: no `error` level, no operator push. It escalates on its
     * own if the lane keeps failing past the window.
     */
    transientBlip?: boolean;
    /**
     * The caller (the health-log streak walk) has already aged this failure past the
     * transient escalation window, or the streak contains a hard failure: capture at
     * `error` / `hard` even when the latest row's text alone looks transient. Callers
     * that know nothing about streaks omit this, and the helper then classifies the
     * failure text itself (see `textTransient` below).
     */
    escalated?: boolean;
  }
): Promise<void> {
  try {
    const targetUserId = userId || "local";
    const actualKeySource = keySource || "none";
    // Peer-app DB contention (Congress.Trade D1 SQLITE_BUSY on an HTTP-200 import) is NOT a broken
    // share connection on ST. Record honestly and capture at warning — never the generic
    // "<service> connection failed" title/`hard` class that pages P0 production rules (ST-3988).
    if (isDependencyDbContentionMessage(errorText)) {
      await noteDependencyDbContention({
        lane: service,
        operation: "connection health",
        message: errorText,
        userId: targetUserId
      });
      if (shouldSuppressConnectionAlertForStartup(process.uptime())) {
        return;
      }
      const baseKey =
        actualKeySource === "user"
          ? `${HEALTH_ALERT_COOLDOWN_PREFIX}:${service}:${actualKeySource}:${targetUserId}:dependency-db`
          : `${HEALTH_ALERT_COOLDOWN_PREFIX}:${service}:${actualKeySource}:dependency-db`;
      const { getInternalSetting, setInternalSetting, audit } = await import("./db");
      const now = Date.now();
      const last = getInternalSetting<string>(baseKey);
      if (last) {
        const suppressedUntilMs = Date.parse(last);
        if (Number.isFinite(suppressedUntilMs) && now < suppressedUntilMs) return;
      }
      setInternalSetting(baseKey, new Date(now + HEALTH_ALERT_COOLDOWN_MS).toISOString());
      audit(
        "dependency_db_contention_alert",
        { service, keySource: actualKeySource, userId: targetUserId, errorText },
        targetUserId
      );
      if (!opts?.skipSentry) {
        await captureHealthSentryMessage("warning", `${service} dependency database contention`, {
          service,
          keySource: actualKeySource,
          userSpecific: actualKeySource === "user",
          failureClass: HEALTH_FAILURE_CLASS_DEPENDENCY_DB,
          reason: errorText
        });
      }
      return;
    }
    // Local SQLite contention/misconfiguration incidental to a provider call is OUR fault, not the
    // vendor's. Never let it mint a "<service> connection failed" push; record it under its real
    // cause instead (audit row + threshold-gated "local database contention" advisory).
    if (isLocalDbFaultMessage(errorText)) {
      await noteLocalDbFault({ lane: service, operation: "connection health", message: errorText, userId: targetUserId });
      return;
    }
    // process.uptime() — do not import runtime-health here.  That module loads
    // node:fs / node:http / node:path, and db.ts re-exports this file into client
    // graphs (PR #2798 verify-hosted webpack UnhandledSchemeError).
    if (shouldSuppressConnectionAlertForStartup(process.uptime())) {
      return;
    }
    // Cool down GLOBAL lanes (env/none) by service+source only — NOT per-user. In a multi-user outage
    // each tenant's failure hits the SAME global dependency, so a userId-scoped cooldown key would let
    // every tenant mint its own cooldown row and re-alert the admin every 6h for the one shared outage.
    // Only per-USER credential lanes ("user") key the cooldown by userId (each user's own key/alert).
    //
    // Transient-blip warnings use a SEPARATE `:transient` suffix so their short escalation-window
    // cooldown cannot suppress a later hard failure (HTTP 401/500) on the same lane. Hard / escalated
    // captures keep the unsuffixed key and ignore any active transient cooldown.
    const baseKey =
      actualKeySource === "user"
        ? `${HEALTH_ALERT_COOLDOWN_PREFIX}:${service}:${actualKeySource}:${targetUserId}`
        : `${HEALTH_ALERT_COOLDOWN_PREFIX}:${service}:${actualKeySource}`;
    // Classify the failure TEXT itself when the caller did not already classify the streak
    // (computed here, before the cooldown key is chosen, so record-only failures land on the
    // `:transient` key — see the capture block below for the full rationale). A caller that
    // passes `cooldownUntil` has already classified the failure itself (quota exhaustion
    // with a known reset instant) and owns the alert cadence, so the text downgrade must
    // not silence that deliberate alert.
    const textTransient =
      !opts?.transientBlip && !opts?.escalated && !opts?.cooldownUntil && isTransientHealthFailure(errorText);
    const textExpectedLimit =
      !opts?.transientBlip &&
      !opts?.escalated &&
      !opts?.cooldownUntil &&
      !textTransient &&
      isSoftHealthFailure(errorText);
    const recordOnly = Boolean(opts?.transientBlip || textTransient || textExpectedLimit);
    const key = recordOnly ? `${baseKey}:transient` : baseKey;

    // Cooldown check. The stored setting value is the "suppressed until" instant (not "last sent
    // at"): this lets a quota-exhaustion caller stretch the window arbitrarily far (to the
    // provider's actual daily reset) while an ordinary transient failure keeps the fixed 6h
    // window, using the exact same comparison. Audit + Sentry stay gated behind this SAME check
    // as the notification (not split into an always-fires audit path) — the per-request
    // api_health_log/error-pattern rows above already record every occurrence for forensics, so
    // an audit row per occurrence here would just duplicate that without adding signal; only the
    // repeat-alert noise is the target of this cooldown.
    const { getInternalSetting, setInternalSetting, audit } = await import("./db");
    const now = Date.now();
    const last = getInternalSetting<string>(key);
    if (last) {
      const suppressedUntilMs = Date.parse(last);
      if (Number.isFinite(suppressedUntilMs) && now < suppressedUntilMs) return;
    }
    const requestedCooldownMs = opts?.cooldownUntil ? Date.parse(opts.cooldownUntil) : NaN;
    const cooldownUntilMs =
      Number.isFinite(requestedCooldownMs) && requestedCooldownMs > now
        ? requestedCooldownMs
        : now + HEALTH_ALERT_COOLDOWN_MS;
    setInternalSetting(key, new Date(cooldownUntilMs).toISOString());

    const isGlobal = actualKeySource !== "user";
    const title = `${service} connection failed`;
    const body = `Connection to ${service} (${actualKeySource} lane) failed: ${errorText}`;

    const payload = {
      service,
      keySource: actualKeySource,
      userId: targetUserId,
      errorText,
      global: isGlobal
    };

    // Log audit event
    audit("connection_health_alert", payload, targetUserId);

    // The text classification itself is computed above, before the cooldown key is
    // chosen. Direct callers (e.g. congress-share) never pass `transientBlip`/`escalated`,
    // so before this a first transport blip or a 429 from such a caller captured at
    // `error` and paged exactly like a hard outage (the SOCRATIC-TRADE-3D/-4H/-45 class
    // of synthetic issues). A transient-network text (connection failure, provider
    // timeout) or an expected-limit text (429 / quota) is therefore record-only here:
    // audit row plus a `warning` capture, no operator push. Genuine failures stay hard:
    // an HTTP 5xx means the provider answered and is down (the negative-side invariant
    // in health-transient-network-classification), and 401/403 auth/config failures are
    // ours to fix. The streak walk opts out of this downgrade with `escalated` once a
    // transient streak has outlasted the window, so a persistent transport outage still
    // ends at `error`.

    // Send Sentry event. A record-only failure is warning-level on every lane, global or
    // not — the level is what PagerDuty routes on, so this is the difference between
    // "recorded" and "paged".
    if (!opts?.skipSentry) {
      await captureHealthSentryMessage(recordOnly || !isGlobal ? "warning" : "error", title, {
        service,
        keySource: actualKeySource,
        userSpecific: !isGlobal,
        failureClass:
          opts?.transientBlip || textTransient
            ? "transient-network"
            : textExpectedLimit
              ? (connectionHealthFailureClass(errorText) ?? "expected-limit")
              : "hard",
        reason: errorText
      });
    }

    // Not yet an outage: the audit row and the warning capture above are the whole response.
    if (recordOnly) return;

    if (isGlobal) {
      await deliverSystemAlertToAdmins({
        type: "provider_degraded",
        title,
        body,
        payload,
        kind: "provider_degraded"
      });
    } else {
      // User-key failures: Route to user notifications only. Same real-toggle delivery as above.
      const { sendNotification } = await import("./notifications");
      const { getPolicy } = await import("./db");
      const policy = getPolicy(targetUserId);
      await sendNotification(
        { type: "provider_degraded", title, payload },
        { userId: targetUserId, policy, directBody: body }
      ).catch(() => {});
    }
  } catch (err) {
    // Health alerts must never throw
    console.error("Health alert error:", err);
  }
}

const PEER_PUSH_ALERT_COOLDOWN_PREFIX = "peerPushAckAlertSent";
const PEER_PUSH_ALERT_COOLDOWN_MS = 60 * 60_000;

/**
 * Page on the first inbound Congress.Trade receipt that is not `ok`.  The health
 * lane still records every attempt.  This alert does not wait for five failures,
 * and a later success on that lane does not erase it.  Repeats of the same health
 * value are cooled down for an hour.
 */
export async function alertPeerPushReceiptGap(health: string, pushId: string | null): Promise<void> {
  try {
    const key = `${PEER_PUSH_ALERT_COOLDOWN_PREFIX}:${health}`;
    const { getInternalSetting, setInternalSetting } = await import("./db");
    const last = getInternalSetting<string>(key);
    if (last && Date.now() - Date.parse(last) < PEER_PUSH_ALERT_COOLDOWN_MS) return;
    setInternalSetting(key, new Date().toISOString());

    const title = "Congress.Trade push is missing an ack";
    const body = pushId
      ? `Inbound Congress.Trade push ${pushId} receipt health is ${health}.  Expected a push id plus delivered and consumed acks.`
      : `Inbound Congress.Trade push receipt health is ${health}.  Expected a push id plus delivered and consumed acks.`;
    const payload = { health, pushId, service: "congress-inbound-push" };

    await captureHealthSentryMessage("error", title, {
      service: "congress-inbound-push",
      failureClass: "hard",
      warningType: health,
      reason: body,
    });
    await deliverSystemAlertToAdmins({
      type: "liveness_warning",
      title,
      body,
      payload,
      kind: "liveness_warning",
    });
  } catch (err) {
    console.error("Peer push receipt alert error:", err);
  }
}

export async function alertStorageWarning(warningType: string, message: string): Promise<void> {
  try {
    const key = `${STORAGE_ALERT_COOLDOWN_PREFIX}:${warningType}`;
    const { getInternalSetting, setInternalSetting, audit } = await import("./db");
    const last = getInternalSetting<string>(key);
    if (last && Date.now() - Date.parse(last) < STORAGE_ALERT_COOLDOWN_MS) return;
    setInternalSetting(key, new Date().toISOString());

    const title = `Storage Warning: ${warningType.replace(/_/g, " ")}`;
    const body = message;
    const payload = { warningType, message };

    audit("storage_warning_alert", payload, "local");

    await deliverSystemAlertToAdmins({
      type: "storage_warning",
      title,
      body,
      payload,
      kind: "storage_warning"
    });
  } catch {
    // never throw on warnings
  }
}

const LIVENESS_ALERT_COOLDOWN_PREFIX = "livenessAlertSent";
const LIVENESS_ALERT_COOLDOWN_MS = 15 * 60_000;
const LIVENESS_SENTRY_COOLDOWN_MS = 60 * 60_000;
const LIVENESS_SENTRY_SIGNATURE_PREFIX = "livenessSentrySignature";
const LIVENESS_SENTRY_SENT_PREFIX = "livenessSentrySentAt";
// Episode tracking for escalation: a degradation nobody acts on must get LOUDER,
// not just repeat.  Per-account types store `livenessDegradedSince:<type>:<accountKey>`;
// fleet-global types keep `livenessDegradedSince:<type>`.  `livenessEscalatedAt:<type>`
// is still one row per warning type (Sentry fingerprint + escalation cadence).
const LIVENESS_DEGRADED_SINCE_PREFIX = "livenessDegradedSince";
const LIVENESS_ESCALATED_AT_PREFIX = "livenessEscalatedAt";

const PER_ACCOUNT_LIVENESS_WARNING_TYPES = new Set([
  "run_failure_streak",
  "run_failure_streak_halted",
  "trading_liveness_degraded"
]);

export type LivenessWarningAccountRef = {
  accountKey: string;
  accountLabel?: string;
};

export type LivenessWarningContext = {
  account?: LivenessWarningAccountRef;
  accounts?: LivenessWarningAccountRef[];
  stateSignature?: string;
};

type StoredLivenessEpisode = string | { since: string; label?: string };

export function evaluateLivenessSentryCapture(input: {
  stateSignature: string;
  previousSignature: string | undefined;
  lastSentAtIso: string | undefined;
  dueForEscalation: boolean;
  nowMs?: number;
}): boolean {
  const now = input.nowMs ?? Date.now();
  if (input.previousSignature !== input.stateSignature) {
    return true;
  }
  if (input.dueForEscalation) {
    return true;
  }
  if (!input.lastSentAtIso || Number.isNaN(Date.parse(input.lastSentAtIso))) {
    return true;
  }
  return now - Date.parse(input.lastSentAtIso) >= LIVENESS_SENTRY_COOLDOWN_MS;
}

function livenessEscalationHours(): number {
  const raw = Number(process.env.ST_LIVENESS_ESCALATION_HOURS ?? 4);
  return Number.isFinite(raw) && raw > 0 ? raw : 4;
}

function isPerAccountLivenessWarningType(warningType: string): boolean {
  return PER_ACCOUNT_LIVENESS_WARNING_TYPES.has(warningType);
}

function resolveLivenessWarningArg(
  contextOrSignature?: LivenessWarningContext | string
): { accounts: LivenessWarningAccountRef[]; stateSignature?: string } {
  if (contextOrSignature === undefined) {
    return { accounts: [] };
  }
  if (typeof contextOrSignature === "string") {
    return { accounts: [], stateSignature: contextOrSignature };
  }
  return {
    accounts: normalizeLivenessWarningAccounts(contextOrSignature),
    stateSignature: contextOrSignature.stateSignature
  };
}

function livenessAccountSinceKey(warningType: string, accountKey: string): string {
  return `${LIVENESS_DEGRADED_SINCE_PREFIX}:${warningType}:${accountKey}`;
}

function livenessAccountSincePrefix(warningType: string): string {
  return `${LIVENESS_DEGRADED_SINCE_PREFIX}:${warningType}:`;
}

function readLivenessEpisodeSince(stored: unknown): string | undefined {
  if (typeof stored === "string" && !Number.isNaN(Date.parse(stored))) return stored;
  if (stored && typeof stored === "object" && "since" in stored) {
    const since = (stored as { since: string }).since;
    if (typeof since === "string" && !Number.isNaN(Date.parse(since))) return since;
  }
  return undefined;
}

function readLivenessEpisodeLabel(stored: unknown): string | undefined {
  if (stored && typeof stored === "object" && "label" in stored) {
    const label = (stored as { label?: string }).label;
    return typeof label === "string" && label.length > 0 ? label : undefined;
  }
  return undefined;
}

function normalizeLivenessWarningAccounts(context: LivenessWarningContext): LivenessWarningAccountRef[] {
  if (context.account) return [context.account];
  if (context.accounts) return context.accounts;
  return [];
}

function discardLegacyGlobalLivenessEpisode(
  warningType: string,
  getInternalSetting: (key: string) => unknown,
  deleteInternalSetting: (key: string) => void
): void {
  if (!isPerAccountLivenessWarningType(warningType)) return;
  const legacyKey = `${LIVENESS_DEGRADED_SINCE_PREFIX}:${warningType}`;
  if (getInternalSetting(legacyKey) !== undefined) {
    // Pre-ST-4603 clocks were fleet-wide: drop them so a new account does not
    // inherit another account's age and page immediately after upgrade.
    deleteInternalSetting(legacyKey);
  }
}

function touchLivenessAccountEpisode(
  warningType: string,
  account: LivenessWarningAccountRef,
  nowIso: string,
  getInternalSetting: (key: string) => unknown,
  setInternalSetting: (key: string, value: unknown) => void,
  deleteInternalSetting: (key: string) => void
): void {
  discardLegacyGlobalLivenessEpisode(warningType, getInternalSetting, deleteInternalSetting);
  const key = livenessAccountSinceKey(warningType, account.accountKey);
  const existing = getInternalSetting(key);
  const existingSince = readLivenessEpisodeSince(existing);
  if (!existingSince) {
    const value: StoredLivenessEpisode = account.accountLabel
      ? { since: nowIso, label: account.accountLabel }
      : nowIso;
    setInternalSetting(key, value);
    return;
  }
  if (account.accountLabel && readLivenessEpisodeLabel(existing) !== account.accountLabel) {
    setInternalSetting(key, { since: existingSince, label: account.accountLabel });
  }
}

type OldestLivenessAccountEpisode = {
  accountKey: string;
  accountLabel?: string;
  sinceIso: string;
  degradedHours: number;
};

function oldestOpenLivenessAccountEpisode(
  warningType: string,
  nowMs: number,
  getInternalSetting: (key: string) => unknown,
  listInternalSettingKeysByPrefix: (prefix: string) => string[],
  deleteInternalSetting: (key: string) => void
): OldestLivenessAccountEpisode | null {
  discardLegacyGlobalLivenessEpisode(warningType, getInternalSetting, deleteInternalSetting);
  const prefix = livenessAccountSincePrefix(warningType);
  const keys = listInternalSettingKeysByPrefix(prefix);
  let oldest: OldestLivenessAccountEpisode | null = null;
  for (const key of keys) {
    const stored = getInternalSetting(key);
    const sinceIso = readLivenessEpisodeSince(stored);
    if (!sinceIso) continue;
    const sinceMs = Date.parse(sinceIso);
    if (Number.isNaN(sinceMs)) continue;
    const accountKey = key.slice(prefix.length);
    const candidate: OldestLivenessAccountEpisode = {
      accountKey,
      accountLabel: readLivenessEpisodeLabel(stored),
      sinceIso,
      degradedHours: (nowMs - sinceMs) / 3_600_000
    };
    if (!oldest || sinceMs < Date.parse(oldest.sinceIso)) {
      oldest = candidate;
    }
  }
  return oldest;
}

/**
 * Drop per-account episode rows that are no longer degraded (health / watchdog
 * reconciliation).  Does not clear fleet-wide `livenessEscalatedAt`.
 */
export async function reconcileLivenessAccountEpisodes(
  warningType: string,
  activeAccountKeys: string[]
): Promise<void> {
  if (!isPerAccountLivenessWarningType(warningType)) return;
  try {
    const { getInternalSetting, deleteInternalSetting, listInternalSettingKeysByPrefix } =
      await import("./db");
    discardLegacyGlobalLivenessEpisode(warningType, getInternalSetting, deleteInternalSetting);
    const active = new Set(activeAccountKeys);
    const prefix = livenessAccountSincePrefix(warningType);
    for (const key of listInternalSettingKeysByPrefix(prefix)) {
      const accountKey = key.slice(prefix.length);
      if (!active.has(accountKey)) {
        deleteInternalSetting(key);
      }
    }
  } catch {
    // never throw on warnings
  }
}

export async function alertLivenessWarning(
  warningType: string,
  message: string,
  contextOrSignature?: LivenessWarningContext | string
): Promise<void> {
  try {
    const adminCooldownKey = `${LIVENESS_ALERT_COOLDOWN_PREFIX}:${warningType}`;
    const sentrySignatureKey = `${LIVENESS_SENTRY_SIGNATURE_PREFIX}:${warningType}`;
    const sentrySentKey = `${LIVENESS_SENTRY_SENT_PREFIX}:${warningType}`;
    const {
      getInternalSetting,
      setInternalSetting,
      deleteInternalSetting,
      listInternalSettingKeysByPrefix,
      audit
    } = await import("./db");
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const { accounts, stateSignature } = resolveLivenessWarningArg(contextOrSignature);
    const effectiveSignature = stateSignature ?? warningType;

    if (isPerAccountLivenessWarningType(warningType)) {
      for (const account of accounts) {
        touchLivenessAccountEpisode(
          warningType,
          account,
          nowIso,
          getInternalSetting,
          setInternalSetting,
          deleteInternalSetting
        );
      }
    }

    let degradedHours = 0;
    let escalationSubjectLabel: string | undefined;
    if (isPerAccountLivenessWarningType(warningType)) {
      const oldest =
        accounts.length > 0
          ? oldestOpenLivenessAccountEpisode(
              warningType,
              nowMs,
              getInternalSetting,
              listInternalSettingKeysByPrefix,
              deleteInternalSetting
            )
          : null;
      if (oldest) {
        degradedHours = oldest.degradedHours;
        escalationSubjectLabel = oldest.accountLabel ?? oldest.accountKey;
      } else {
        const sinceKey = `${LIVENESS_DEGRADED_SINCE_PREFIX}:${warningType}`;
        let sinceIso = readLivenessEpisodeSince(getInternalSetting(sinceKey));
        if (!sinceIso) {
          sinceIso = nowIso;
          setInternalSetting(sinceKey, sinceIso);
        }
        degradedHours = (nowMs - Date.parse(sinceIso)) / 3_600_000;
      }
    } else {
      const sinceKey = `${LIVENESS_DEGRADED_SINCE_PREFIX}:${warningType}`;
      let sinceIso = readLivenessEpisodeSince(getInternalSetting(sinceKey));
      if (!sinceIso) {
        sinceIso = nowIso;
        setInternalSetting(sinceKey, sinceIso);
      }
      degradedHours = (nowMs - Date.parse(sinceIso)) / 3_600_000;
    }

    const escalationHours = livenessEscalationHours();
    const escalatedAtKey = `${LIVENESS_ESCALATED_AT_PREFIX}:${warningType}`;
    const escalatedAt = getInternalSetting<string>(escalatedAtKey);
    const escalatedAtMs = escalatedAt ? Date.parse(escalatedAt) : NaN;
    const dueForEscalation =
      degradedHours >= escalationHours &&
      (Number.isNaN(escalatedAtMs) || nowMs - escalatedAtMs >= escalationHours * 3_600_000);

    const shouldCaptureSentry = evaluateLivenessSentryCapture({
      stateSignature: effectiveSignature,
      previousSignature: getInternalSetting<string>(sentrySignatureKey),
      lastSentAtIso: getInternalSetting<string>(sentrySentKey),
      dueForEscalation
    });

    const lastAdminSent = getInternalSetting<string>(adminCooldownKey);
    const lastAdminMs = lastAdminSent ? Date.parse(lastAdminSent) : NaN;
    const adminDue =
      dueForEscalation ||
      !lastAdminSent ||
      Number.isNaN(lastAdminMs) ||
      nowMs - lastAdminMs >= LIVENESS_ALERT_COOLDOWN_MS;

    if (!shouldCaptureSentry && !adminDue) {
      return;
    }

    const typeLabel = warningType.replace(/_/g, " ");
    const title = dueForEscalation
      ? escalationSubjectLabel
        ? `ESCALATED Liveness: ${typeLabel} — ${escalationSubjectLabel} still degraded after ${Math.floor(degradedHours)}h`
        : `ESCALATED Liveness: ${typeLabel} still degraded after ${Math.floor(degradedHours)}h`
      : `Liveness Warning: ${typeLabel}`;
    const body = dueForEscalation
      ? `${message}\n\nThis condition has persisted for ${degradedHours.toFixed(1)} hours without recovery. Trading may be silently stalled; human intervention is needed.`
      : message;
    const payload = {
      warningType,
      message,
      degradedHours: Math.round(degradedHours * 10) / 10,
      escalated: dueForEscalation,
      sentryStateSignature: effectiveSignature,
      ...(escalationSubjectLabel ? { accountLabel: escalationSubjectLabel } : {})
    };

    const sentryService = livenessWarningSentryService(warningType);

    // Deliberate split (Jay's thorough-fix ruling, 2026-12-14; SOCRATIC-TRADE-3V/-2R/-2T):
    // a liveness warning is diagnostic by default and paging only for the two conditions
    // that mean trading is stopped or nobody has acted for the full escalation window —
    // `run_failure_streak_halted` (the watchdog auto-halted the account) and an episode
    // that reaches `dueForEscalation`. Diagnostics are captured at `warning` and always
    // written as a structured warning log below, so the full streak/halt detail stays in
    // Sentry without minting an error issue. Paging-class captures keep the established
    // PagerDuty route — Sentry alert rules routing on level plus the `health.failure_class`
    // tag to Firefighter/PagerDuty, the same route the downtime and scheduler alerts use —
    // and are tagged `health.failure_class: paging` so the rule routes on the class, not
    // on liveness errors generally.
    const paging = warningType === "run_failure_streak_halted" || dueForEscalation;
    logWarn("liveness.warning", {
      warningType,
      service: sentryService,
      paging,
      escalated: dueForEscalation,
      degradedHours: Math.round(degradedHours * 10) / 10,
      stateSignature: effectiveSignature,
      ...(escalationSubjectLabel ? { accountLabel: escalationSubjectLabel } : {})
    });
    if (shouldCaptureSentry) {
      const sentryMessage = dueForEscalation ? `${title} (escalated)` : title;
      const captured = await captureHealthSentryMessage(paging ? "error" : "warning", sentryMessage, {
        service: sentryService,
        failureClass: paging ? "paging" : "persistent-degradation",
        warningType,
        paging,
        degradedHours: Math.round(degradedHours * 10) / 10,
        escalated: dueForEscalation,
        stateSignature: effectiveSignature,
        ...(escalationSubjectLabel ? { accountLabel: escalationSubjectLabel } : {})
      });
      if (captured) {
        setInternalSetting(sentrySignatureKey, effectiveSignature);
        setInternalSetting(sentrySentKey, new Date().toISOString());
      }
    }

    if (adminDue) {
      setInternalSetting(adminCooldownKey, nowIso);
      if (dueForEscalation) {
        setInternalSetting(escalatedAtKey, nowIso);
      }
      audit("liveness_warning_alert", payload, "local");
      await deliverSystemAlertToAdmins({
        type: "liveness_warning",
        title,
        body,
        payload,
        kind: "liveness_warning"
      });
    }
  } catch {
    // never throw on warnings
  }
}

/**
 * Clear a liveness episode's escalation state once the condition recovers, so
 * the next episode starts its clock fresh instead of escalating immediately.
 * Call from the healthy branch wherever alertLivenessWarning is raised.
 *
 * Per-account warning types accept an optional `accountKey` to clear one
 * account without resetting others still in the episode.
 */
export async function clearLivenessWarning(
  warningType: string,
  accountKey?: string
): Promise<boolean> {
  try {
    const { getInternalSetting, deleteInternalSetting, listInternalSettingKeysByPrefix } =
      await import("./db");
    let cleared = false;
    if (isPerAccountLivenessWarningType(warningType)) {
      discardLegacyGlobalLivenessEpisode(warningType, getInternalSetting, deleteInternalSetting);
      if (accountKey) {
        const key = livenessAccountSinceKey(warningType, accountKey);
        if (getInternalSetting(key) !== undefined) {
          deleteInternalSetting(key);
          cleared = true;
        }
        return cleared;
      }
      const prefix = livenessAccountSincePrefix(warningType);
      for (const key of listInternalSettingKeysByPrefix(prefix)) {
        deleteInternalSetting(key);
        cleared = true;
      }
      for (const episodePrefix of [
        LIVENESS_ESCALATED_AT_PREFIX,
        LIVENESS_SENTRY_SIGNATURE_PREFIX,
        LIVENESS_SENTRY_SENT_PREFIX,
        LIVENESS_DEGRADED_SINCE_PREFIX
      ]) {
        const key = `${episodePrefix}:${warningType}`;
        if (getInternalSetting<string>(key) !== undefined) {
          deleteInternalSetting(key);
          cleared = true;
        }
      }
      return cleared;
    }
    for (const prefix of [
      LIVENESS_DEGRADED_SINCE_PREFIX,
      LIVENESS_ESCALATED_AT_PREFIX,
      LIVENESS_SENTRY_SIGNATURE_PREFIX,
      LIVENESS_SENTRY_SENT_PREFIX
    ]) {
      const key = `${prefix}:${warningType}`;
      if (getInternalSetting<string>(key) !== undefined) {
        deleteInternalSetting(key);
        cleared = true;
      }
    }
    return cleared;
  } catch {
    // never throw on warnings
    return false;
  }
}
