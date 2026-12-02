// ST-4692: OpenRouter's own records for this app's traffic, copied into our tables and kept forever.
//
// Why (owner: "you can also use openrouter records for any call thru openrouter"): OpenRouter's
// Analytics API holds this app's traffic with dated model versions, the amount it charged and
// latency percentiles.  It is the only timing record for the Red calls made before our own
// latency audit existed, the only record of which concrete model an alias such as
// `gemini-flash-latest` served before `llm_usage.served_model` existed, and an independent
// check on recorded spend.  Their retention is undocumented, so every row is copied into
// `openrouter_activity_daily` (per day) and `openrouter_model_hourly` (per hour) and never
// deleted here.
//
// Key handling: the MANAGEMENT key authorises the query and the user's own inference key is
// reduced to its SHA-256 (OpenRouter's `api_key_id`) to filter it.  Neither key, nor that hash,
// is ever stored, returned or logged: error text from OpenRouter is scrubbed of all three (and of
// anything shaped like key material) before it is kept or sent to a client.
//
// The class-stats package imports `listOpenRouterSeatLatency` and `OpenRouterSeatLatencyRow`
// from here: those two names and shapes are a cross-package contract.

import type { Database, Statement } from "better-sqlite3";
import crypto from "crypto";
import { z } from "zod";
import { accountSubjectToken, getDb, resolveLlmCredential, tableExists } from "./db";
import { isUnclassifiedModelClass, modelClassIdFor, modelClassInfo } from "./model-classes";
import { sqliteYieldRetry, yieldIfDue } from "./sqlite-event-loop";
import { captureUserWriteEpoch, runWithUserWriteEpoch, type UserWriteEpoch } from "./user-write-fence";

export const OPENROUTER_ANALYTICS_URL = "https://openrouter.ai/api/v1/analytics/query";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** A user's records are refreshed at most this often unless the caller forces it. */
const SYNC_MIN_INTERVAL_MS = 6 * HOUR_MS;
const MAX_BACKFILL_MONTHS = 12;
/** A later run re-reads this many trailing days: the newest buckets were partial last time. */
const REFRESH_DAYS = 3;
/** OpenRouter allows at most 31 days per request for hourly or latency queries; stay under it. */
const MAX_TAIL_DAYS = 30;
/** Hourly cost is only served for roughly the last 31 days (verified live Nov 29, 2026). */
const HOURLY_COST_HISTORY_DAYS = 30;
const QUERY_ROW_LIMIT = 10_000;
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_REQUEST_DELAY_MS = 250;
const DEFAULT_MAX_DURATION_MS = 60_000;
/** A dead or rejecting endpoint is abandoned after this many failed requests in a row. */
const MAX_CONSECUTIVE_FAILURES = 3;
/** A month whose request fails for a passing reason is asked for at most this many times in all
 *  (the first attempt plus later runs).  The run of the last failed attempt gives up on it at once
 *  and lists it as incomplete, so the card never says a month is "asked again" when it is not. */
const MAX_MONTH_RETRIES = 3;
const UPSERT_CHUNK = 400;
const MAX_NOTES = 12;
/** Months listed as incomplete in the sync state; older entries drop off the list. */
const MAX_INCOMPLETE_MONTHS = 24;
const SYNC_STATE_NAMESPACE = "openrouter-records-sync";
/** A run's lease outlives its time budget by this much, so a live run is never taken over. */
const LEASE_MARGIN_MS = 30_000;
/** A call recorded this early in an hour may have started in the hour before it. */
const SPILL_WINDOW_MS = 10 * 60_000;
/** The recorded side of a reconciliation is reused for this long (it reads only past rows). */
const RECORDED_CACHE_TTL_MS = 10 * 60_000;
const RECORDED_CACHE_MAX_ENTRIES = 32;

const DAILY_METRICS = ["request_count", "total_usage", "tokens_prompt", "tokens_completion", "reasoning_tokens", "cached_tokens"];
// ST-4692 (D13): OpenRouter splits total_usage into credits_usage + byok_usage (the part billed
// through the account's own provider key).  Verified live: it combines with the daily metrics in
// one request.  If a request with it is ever refused, the run asks again without it, so the daily
// copy never stops on the split.
const DAILY_METRICS_WITH_BYOK = [...DAILY_METRICS, "byok_usage"];
const HOURLY_LATENCY_METRICS = [
  "request_count",
  "p50_latency",
  "p90_latency",
  "p50_generation_time",
  "p90_generation_time",
  "avg_generation_time"
];
// The failure-side metrics can only be combined with each other, so this is its own query.
const HOURLY_TOTAL_METRICS = ["total_request_count"];
const HOURLY_COST_METRICS = ["total_usage"];

// ── Public types ─────────────────────────────────────────────────────────────

export type OpenRouterSeat = "green" | "red";

/** One UTC hour of one dated OpenRouter model that every matching ledger row attributes to a single
 *  team seat.  Mixed and unmatched hours are never returned (they are reported, not guessed). */
export interface OpenRouterSeatLatencyRow {
  classId: string;
  seat: OpenRouterSeat;
  /** UTC hour, "YYYY-MM-DD HH:00:00". */
  hour: string;
  requestCount: number;
  /** OpenRouter's full generation time (ms).  Null when OpenRouter reported none for the hour. */
  p50GenerationMs: number | null;
  p90GenerationMs: number | null;
  /** OpenRouter's "latency" (ms), roughly time to first token. */
  p50LatencyMs: number | null;
  /** Dated model id as OpenRouter reports it, e.g. "google/gemini-3.8-flash-20260902". */
  modelPermaslug: string;
}

export interface OpenRouterSyncOptions {
  /** Run even when the last attempt was under six hours ago. */
  force?: boolean;
  /** How many months of history the first run walks back (1 to 12, default 12). */
  backfillMonths?: number;
  /** Restart the month-by-month history walk from the current month. */
  backfill?: boolean;
  /** Injectable for tests; every test passes a mocked fetch. */
  fetcher?: typeof fetch;
  now?: Date;
  /** Pause between OpenRouter requests (default 250 ms). */
  requestDelayMs?: number;
  /** Timeout of each OpenRouter request (default 20 s). */
  timeoutMs?: number;
  /** Stop cleanly after this long; the history walk resumes on the next call (default 60 s). */
  maxDurationMs?: number;
}

export interface OpenRouterSyncResult {
  /** "ok": every request succeeded.  "partial": some data was copied and something is left to do.
   *  "failed": nothing was copied.  "skipped": synced recently, or another run for this account
   *  is in progress.  "no-key": a key is missing.
   *  "fenced": the account is being (or has been) erased, so nothing may be written for it. */
  status: "ok" | "partial" | "failed" | "skipped" | "no-key" | "fenced";
  /** With "no-key": which key is missing. */
  missingKey?: "management" | "inference";
  /** With "skipped": "recent" (the six-hour guard) or "running" (another run holds the account). */
  reason?: "recent" | "running";
  mode?: "backfill" | "refresh";
  /** Month or trailing-day windows worked on. */
  windows: number;
  /** OpenRouter requests made, and how many of them failed. */
  requests: number;
  failedRequests: number;
  dailyRows: number;
  hourlyRows: number;
  backfillComplete: boolean;
  /** When the newest records were last copied successfully. */
  lastSyncAt: string | null;
  nextSyncAt: string | null;
  /** Short, key-free notes about failed or truncated requests. */
  notes: string[];
}

export interface OpenRouterSyncStatus {
  managementKeyConfigured: boolean;
  inferenceKeyConfigured: boolean;
  lastAttemptAt: string | null;
  /** When the newest records were last copied with every query succeeding (daily and hourly). */
  lastSyncAt: string | null;
  /** When the DAILY figures were last copied up to that moment.  The reconciliation compares
   *  through this time, so it can be later than lastSyncAt while an hourly query keeps failing. */
  dailyCopiedAt: string | null;
  lastStatus: "ok" | "partial" | "failed" | null;
  backfillComplete: boolean;
  /** The month ("YYYY-MM") the history walk continues from, null when it has not started or is done. */
  backfillResumeMonth: string | null;
  /** Months ("YYYY-MM") whose request failed for a passing reason and that the next run really
   *  asks for again (under the attempt cap, and still inside the months a sync asks for). */
  retryMonths: string[];
  /** Months ("YYYY-MM") whose copy is incomplete for good: a request was refused, or it failed on
   *  every retry.  OpenRouter's figures for them may be short. */
  incompleteMonths: string[];
  /** Months ("YYYY-MM") whose DAILY figures are not in the copy.  The reconciliation reads only the
   *  daily figures, so only these months make a gap unreliable (a month missing only hourly timing
   *  still has a real gap). */
  dailyMissingMonths: string[];
  /** True while a run for this account holds its lease. */
  running: boolean;
  /** True when a call without `force` would contact OpenRouter now. */
  due: boolean;
  nextSyncAt: string | null;
  /** Notes of the last attempt (key-free). */
  notes: string[];
}

/** One stored hour of one dated model (openrouter_model_hourly). */
export interface OpenRouterHourlyRecord {
  hour: string;
  modelPermaslug: string;
  requestCount: number | null;
  p50LatencyMs: number | null;
  p50GenerationMs: number | null;
  p90GenerationMs: number | null;
}

/** The part of an llm_usage row the seat attribution reads. */
export interface OpenRouterSeatUsageRecord {
  model: string | null;
  context: string | null;
  createdAt: string;
  latencyMs?: number | null;
  /** Provider requests the row covers (NULL or absent means one). */
  requestCount?: number | null;
}

// The DB wrapper passes only ledger rows sent THROUGH OpenRouter (provider 'openrouter'): a call
// made on a direct or Code CLI route cannot be inside OpenRouter's hourly figure.

export interface OpenRouterUnattributedHour {
  classId: string;
  hour: string;
  modelPermaslug: string;
  requestCount: number;
}

export interface OpenRouterMixedHour extends OpenRouterUnattributedHour {
  /** Seats found among the ledger rows of the class in that hour. */
  seats: OpenRouterSeat[];
  /** Ledger contexts that belong to neither seat (chat, RAG query expansion, reviews, ...). */
  otherContexts: string[];
}

/** An hour whose ledger rows all have one seat, but OpenRouter counted more requests of the class
 *  than those rows explain: the rest were calls the ledger never recorded, so their seat is
 *  unknown and the hour's percentile is not that seat's timing. */
export interface OpenRouterUnexplainedHour extends OpenRouterUnattributedHour {
  seat: OpenRouterSeat;
  /** OpenRouter's requests of the class in that hour, over every dated version. */
  classRequests: number;
  /** Ledger calls of the class that account for them (the hour's own plus any borrowed from the
   *  first minutes of the next hour). */
  ledgerCalls: number;
}

export interface OpenRouterSeatAttribution {
  attributed: OpenRouterSeatLatencyRow[];
  mixed: OpenRouterMixedHour[];
  unmatched: OpenRouterUnattributedHour[];
  unexplained: OpenRouterUnexplainedHour[];
}

export interface OpenRouterReconciliationVersion {
  /** Dated model id as OpenRouter reports it. */
  modelPermaslug: string;
  /** The same id without its date suffix. */
  model: string;
  requests: number;
  usd: number;
  firstDate: string;
  lastDate: string;
}

export interface OpenRouterReconciliationClass {
  classId: string;
  classLabel: string;
  openRouterRequests: number;
  openRouterUsd: number;
  /** The part of openRouterUsd billed through the account's own provider key (BYOK). */
  openRouterByokUsd: number;
  /** Our own records of calls routed through OpenRouter: LLM ledger plus RAG embed / rerank rows. */
  recordedCalls: number;
  recordedUsd: number;
  /** recordedUsd by where each figure came from: the amount returned with the call ("billed"), or
   *  a price-table estimate (ledger rows with no billed amount, and every embed / rerank row). */
  recordedBilledUsd: number;
  recordedEstimatedUsd: number;
  recordedLlmCalls: number;
  recordedLlmUsd: number;
  recordedRagCalls: number;
  recordedRagUsd: number;
  /** OpenRouter minus recorded.  Positive means OpenRouter saw more than we recorded. */
  requestGap: number;
  usdGap: number;
  /** Every concrete dated version the class ran as, by requests. */
  versions: OpenRouterReconciliationVersion[];
  /** The model ids our own records used for the class, by calls. */
  recordedModels: Array<{ model: string; calls: number; usd: number }>;
}

export interface OpenRouterReconciliationTotals {
  openRouterRequests: number;
  openRouterUsd: number;
  openRouterByokUsd: number;
  recordedCalls: number;
  recordedUsd: number;
  recordedBilledUsd: number;
  recordedEstimatedUsd: number;
  requestGap: number;
  usdGap: number;
}

export interface OpenRouterReconciliation {
  /** 0 means all time. */
  sinceDays: number;
  /** False until at least one day of OpenRouter records has been copied for this user. */
  hasOpenRouterRecords: boolean;
  /** Both sides are compared over this span only, so a day we never copied is not a "gap".  The
   *  end is the last time the daily figures were copied up to that moment, not merely the newest
   *  write (a retried older month must not stretch the span over days that were never copied). */
  comparedFrom: string | null;
  comparedTo: string | null;
  /** True when the newest copy ends before the chosen window starts: nothing is compared. */
  copyOlderThanWindow: boolean;
  /** Everything copied so far for this user, regardless of the window. */
  coverage: { firstDate: string | null; lastDate: string | null; fetchedAt: string | null };
  totals: OpenRouterReconciliationTotals;
  classes: OpenRouterReconciliationClass[];
}

// ── Small helpers ────────────────────────────────────────────────────────────

type Granularity = "day" | "hour";
type AnalyticsRow = Record<string, unknown>;

/** OpenRouter's `api_key_id`: the SHA-256 hex of the API key string.  An identifier, not a secret. */
export function openRouterApiKeyId(key: string): string {
  return crypto.createHash("sha256").update(key.trim(), "utf8").digest("hex");
}

/** "google/gemini-3.8-flash-20260902" -> "google/gemini-3.8-flash".  Only a full calendar date is
 *  removed: a short numeric tail such as "mistral-small-2603" is a version, not a date. */
export function undatedOpenRouterModel(permaslug: string): string {
  return permaslug.replace(/-(?:20\d{2}-\d{2}-\d{2}|20\d{6})(?=$|:)/, "");
}

/** Class of a dated OpenRouter id.  A model no rule can place gets its one-model class from the
 *  UNDATED id, so OpenRouter's dated spelling and our undated one land in the same row. */
function classIdForOpenRouterModel(permaslug: string): string {
  const direct = modelClassIdFor(permaslug);
  if (direct && !isUnclassifiedModelClass(direct)) return direct;
  return modelClassIdFor(undatedOpenRouterModel(permaslug)) || direct || "unclassified:unknown";
}

function userScope(userId: string): string {
  return `user:${userId}`;
}

function isoSeconds(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function dayStartMs(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

function hourKeyOf(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 13).replace("T", " ")}:00:00`;
}

function hourKeyMs(hour: string): number {
  return Date.parse(`${hour.replace(" ", "T")}Z`);
}

function monthKeyOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7);
}

function monthStartMs(month: string): number {
  return Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 1);
}

function shiftMonth(month: string, delta: number): string {
  const date = new Date(monthStartMs(month));
  date.setUTCMonth(date.getUTCMonth() + delta);
  return monthKeyOf(date.getTime());
}

function numberOf(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  // Count metrics may arrive as strings.
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function countOf(value: unknown): number | null {
  const parsed = numberOf(value);
  return parsed === null || parsed < 0 ? null : Math.round(parsed);
}

function amountOf(value: unknown): number | null {
  const parsed = numberOf(value);
  return parsed === null || parsed < 0 ? null : parsed;
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/** The row's time bucket, normalised to "YYYY-MM-DD" (day) or "YYYY-MM-DD HH:00:00" (hour, UTC).
 *  OpenRouter names the key `date__<granularity>` or `created_at__<granularity>`. */
function timeBucketOf(row: AnalyticsRow, granularity: Granularity): string | undefined {
  const suffix = `__${granularity}`;
  const raw =
    row[`date${suffix}`] ??
    row[`created_at${suffix}`] ??
    Object.entries(row).find(([key]) => key.endsWith(suffix))?.[1];
  if (typeof raw !== "string") return undefined;
  const match = raw.trim().match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}))?/);
  if (!match) return undefined;
  if (granularity === "day") return match[1];
  return match[2] ? `${match[1]} ${match[2]}:00:00` : undefined;
}

function bucketMs(bucket: string, granularity: Granularity): number {
  return granularity === "day" ? Date.parse(`${bucket}T00:00:00Z`) : hourKeyMs(bucket);
}

function modelOf(row: AnalyticsRow): string | undefined {
  const raw = row.model;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, 200) : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isFenceError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { status?: unknown }).status === 409;
}

/** Shapes of key material, whatever text they turn up in: a long hex run (a key hash such as
 *  OpenRouter's api_key_id), an "sk-..." secret, and a bearer credential. */
const KEY_LIKE_PATTERNS: readonly RegExp[] = [/\b[0-9a-f]{32,}\b/gi, /\bsk-[A-Za-z0-9_-]{8,}/g, /\bBearer\s+\S+/gi];

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Text from OpenRouter (or a stored note) made safe to keep and to send to a client: every known
 *  secret is removed in any letter case, then anything shaped like key material, then the text is
 *  shortened.  Removal comes first, so a shortened note never keeps a partial key. */
function scrubText(text: string, secrets: readonly string[]): string {
  let clean = text;
  for (const secret of secrets) {
    if (secret) clean = clean.replace(new RegExp(escapeRegExp(secret), "gi"), "[redacted]");
  }
  for (const pattern of KEY_LIKE_PATTERNS) clean = clean.replace(pattern, "[redacted]");
  return clean.replace(/\s+/g, " ").trim().slice(0, 160);
}

// ── Keys ─────────────────────────────────────────────────────────────────────

/** The management key, resolved exactly as openrouter-credits.ts does.  No inference-key
 *  fallback: an inference key cannot read analytics, so its absence is reported, not papered over. */
function resolveManagementKey(): string | undefined {
  for (const name of ["OPENROUTER_MANAGEMENT_KEY", "OPENROUTER_ADMIN_KEY"] as const) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

/** The user's OWN OpenRouter inference key through the app's normal key resolution.  The
 *  operator-funded failover key is refused on purpose: it carries every tenant's traffic, so
 *  copying it under one user's scope would attribute other people's calls to that user.  One
 *  limit stays: for the operator's own account that shared key resolves as its own, so with
 *  LLM_OPERATOR_FALLBACK on, the operator's scope also holds the calls made for other users. */
function resolveUserInferenceKey(userId: string): string | undefined {
  try {
    const credential = resolveLlmCredential("openrouter", userId);
    if (credential.source !== "user" || !credential.key || credential.keyRef === "code-cli") return undefined;
    return credential.key.trim() || undefined;
  } catch {
    return undefined;
  }
}

// ── Sync state ───────────────────────────────────────────────────────────────

interface StoredSyncState {
  lastAttemptAt: string;
  /** When the trailing edge (the newest records) was last copied without a failure. */
  lastSyncAt: string | null;
  /** When the DAILY figures were last copied up to that moment with no gap behind it (a window
   *  reaching "now" got a good daily answer).  The upper bound of the reconciliation. */
  dailyCopiedAt: string | null;
  lastStatus: "ok" | "partial" | "failed";
  /** "budget" means the run only ran out of time, so the next call continues without waiting. */
  lastStop: "done" | "budget" | "aborted";
  backfillComplete: boolean;
  /** Next month ("YYYY-MM") the history walk fetches; null before it starts and after it ends. */
  backfillCursor: string | null;
  backfillSawData: boolean;
  /** Months whose request failed for a passing reason, with the attempts made so far. */
  retryMonths: Record<string, number>;
  /** Months whose copy is incomplete for good: a request was refused or failed on every retry.
   *  Kept so the card can say so after the run's own notes are gone. */
  incompleteMonths: string[];
  /** Months whose DAILY figures are not in the copy (the daily query failed and no later run
   *  copied them).  Only these make a reconciliation gap unreliable. */
  dailyMissingMonths: string[];
  notes: string[];
}

/** The stored row also carries the lease of the run in progress, if one is. */
interface SyncLeaseFields {
  leaseId?: unknown;
  leaseUntil?: unknown;
}

type StoredSyncRow = Record<string, unknown> & SyncLeaseFields;

// The row is read and written straight through SQLite, never through a createDurableMap cache.
// Another bundle or process may run a sync for the same account, and account erasure deletes the
// row with plain SQL, so a per-process cache would hand a run a stale cursor (moving the history
// walk backwards) or keep showing an erased account's state.

/** Keyed by the opaque account token, never the user id, and holds only timestamps, progress and
 *  key-free notes.  Account erasure deletes this row (account-deletion.ts). */
function syncStateKey(userId: string): string {
  return accountSubjectToken(userId);
}

function readSyncRow(database: Database, userId: string): StoredSyncRow | undefined {
  const row = database
    .prepare("SELECT value FROM durable_state WHERE namespace = ? AND key = ?")
    .get(SYNC_STATE_NAMESPACE, syncStateKey(userId)) as { value: string } | undefined;
  if (!row) return undefined;
  try {
    const parsed: unknown = JSON.parse(row.value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as StoredSyncRow) : undefined;
  } catch {
    return undefined;
  }
}

function updateSyncRow(database: Database, userId: string, value: StoredSyncRow | StoredSyncState): void {
  database
    .prepare("UPDATE durable_state SET value = ?, updated_at = ? WHERE namespace = ? AND key = ?")
    .run(JSON.stringify(value), new Date().toISOString(), SYNC_STATE_NAMESPACE, syncStateKey(userId));
}

const MONTH_KEY = /^\d{4}-\d{2}$/;

function monthList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((month): month is string => typeof month === "string" && MONTH_KEY.test(month)).slice(0, MAX_INCOMPLETE_MONTHS)
    : [];
}

function normalizeSyncState(stored: StoredSyncRow | undefined): StoredSyncState | undefined {
  if (!stored || typeof stored.lastAttemptAt !== "string") return undefined;
  const retrySource = stored.retryMonths && typeof stored.retryMonths === "object" ? (stored.retryMonths as Record<string, unknown>) : {};
  return {
    lastAttemptAt: stored.lastAttemptAt,
    lastSyncAt: typeof stored.lastSyncAt === "string" ? stored.lastSyncAt : null,
    dailyCopiedAt: typeof stored.dailyCopiedAt === "string" ? stored.dailyCopiedAt : null,
    lastStatus: stored.lastStatus === "ok" || stored.lastStatus === "partial" ? stored.lastStatus : "failed",
    lastStop: stored.lastStop === "budget" || stored.lastStop === "aborted" ? stored.lastStop : "done",
    backfillComplete: stored.backfillComplete === true,
    backfillCursor: typeof stored.backfillCursor === "string" && MONTH_KEY.test(stored.backfillCursor) ? stored.backfillCursor : null,
    backfillSawData: stored.backfillSawData === true,
    retryMonths: Object.fromEntries(
      Object.entries(retrySource).filter(
        (entry): entry is [string, number] => MONTH_KEY.test(entry[0]) && typeof entry[1] === "number" && Number.isFinite(entry[1])
      )
    ),
    incompleteMonths: monthList(stored.incompleteMonths),
    dailyMissingMonths: monthList(stored.dailyMissingMonths),
    // Scrubbed again on the way out, so no stored note can carry key material to a client.
    notes: Array.isArray(stored.notes)
      ? stored.notes
          .filter((note): note is string => typeof note === "string")
          .slice(0, MAX_NOTES)
          .map((note) => scrubText(note, []))
      : []
  };
}

function readSyncState(userId: string): StoredSyncState | undefined {
  return normalizeSyncState(readSyncRow(getDb(), userId));
}

/** The lease id when a run holds a live lease on the row.  Wall-clock time: it guards real runs. */
function liveLeaseId(stored: SyncLeaseFields | undefined, nowMs: number): string | null {
  if (!stored || typeof stored.leaseId !== "string" || typeof stored.leaseUntil !== "string") return null;
  const untilMs = Date.parse(stored.leaseUntil);
  return Number.isFinite(untilMs) && untilMs > nowMs ? stored.leaseId : null;
}

interface SyncLease {
  id: string;
  /** The stored state, read in the same transaction that took the lease. */
  state: StoredSyncState | undefined;
}

/**
 * One run per account, across bundles and processes (ST-4692 review).  The lease lives in the
 * account's sync-state row and is taken in one IMMEDIATE, fence-checked transaction together with
 * a fresh read of that row.  Null when another run holds a live lease.  Throws the fence's 409
 * when the account is being erased.  Erasure deletes the row, lease included.
 */
async function acquireSyncLease(userId: string, epoch: UserWriteEpoch, ttlMs: number): Promise<SyncLease | null> {
  return sqliteYieldRetry(() =>
    runWithUserWriteEpoch(userId, epoch, () => {
      const database = getDb();
      const stored = readSyncRow(database, userId);
      if (liveLeaseId(stored, Date.now())) return null;
      const id = crypto.randomUUID();
      const leased: StoredSyncRow = { ...(stored ?? {}), leaseId: id, leaseUntil: new Date(Date.now() + ttlMs).toISOString() };
      database
        .prepare(
          `INSERT INTO durable_state (namespace, key, value, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(namespace, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
        )
        .run(SYNC_STATE_NAMESPACE, syncStateKey(userId), JSON.stringify(leased), new Date().toISOString());
      return { id, state: normalizeSyncState(stored) };
    })
  );
}

/** Store the run's final state, which also drops its lease, but only while this run still holds
 *  the lease.  It never inserts: a run that outlives an erasure must not recreate the erased row. */
async function saveSyncState(userId: string, epoch: UserWriteEpoch, leaseId: string, next: StoredSyncState): Promise<boolean> {
  return sqliteYieldRetry(() =>
    runWithUserWriteEpoch(userId, epoch, () => {
      const database = getDb();
      const stored = readSyncRow(database, userId);
      if (!stored || stored.leaseId !== leaseId) return false;
      updateSyncRow(database, userId, next);
      return true;
    })
  );
}

/** Drop the lease of a run that ended without saving (a fault or a fence).  A row holding nothing
 *  but that lease goes again.  Best effort: a fenced account's row is removed by the erasure. */
async function releaseSyncLease(userId: string, epoch: UserWriteEpoch, leaseId: string): Promise<void> {
  try {
    await sqliteYieldRetry(() =>
      runWithUserWriteEpoch(userId, epoch, () => {
        const database = getDb();
        const stored = readSyncRow(database, userId);
        if (!stored || stored.leaseId !== leaseId) return;
        const rest: StoredSyncRow = { ...stored };
        delete rest.leaseId;
        delete rest.leaseUntil;
        if (Object.keys(rest).length === 0) {
          database.prepare("DELETE FROM durable_state WHERE namespace = ? AND key = ?").run(SYNC_STATE_NAMESPACE, syncStateKey(userId));
        } else {
          updateSyncRow(database, userId, rest);
        }
      })
    );
  } catch (error) {
    if (!isFenceError(error)) console.warn(`[openrouter-records] lease release failed: ${error instanceof Error ? error.name : "unknown error"}`);
  }
}

function syncIsDue(state: StoredSyncState | undefined, nowMs: number): boolean {
  if (!state) return true;
  if (state.lastStop === "budget") return true;
  const lastAttemptMs = Date.parse(state.lastAttemptAt);
  return !Number.isFinite(lastAttemptMs) || nowMs - lastAttemptMs >= SYNC_MIN_INTERVAL_MS;
}

function nextSyncAtOf(state: StoredSyncState | undefined): string | null {
  if (!state) return null;
  const lastAttemptMs = Date.parse(state.lastAttemptAt);
  return Number.isFinite(lastAttemptMs) ? new Date(lastAttemptMs + SYNC_MIN_INTERVAL_MS).toISOString() : null;
}

/** Whether the keys are in place and when this user's records were last copied.  Read-only. */
export function getOpenRouterSyncStatus(userId: string, opts: { now?: Date } = {}): OpenRouterSyncStatus {
  const nowMs = (opts.now ?? new Date()).getTime();
  const row = readSyncRow(getDb(), userId);
  const state = normalizeSyncState(row);
  const running = liveLeaseId(row, Date.now()) !== null;
  const managementKeyConfigured = Boolean(resolveManagementKey());
  const inferenceKeyConfigured = Boolean(resolveUserInferenceKey(userId));
  // A month the next run gives up on without asking (at the attempt cap, or now older than the
  // months a sync asks for) is shown as incomplete, never as "asked again" (ST-4692 review).
  const oldestAskedMonth = shiftMonth(monthKeyOf(nowMs), -(MAX_BACKFILL_MONTHS - 1));
  const pendingMonths = Object.entries(state?.retryMonths ?? {});
  const retryMonths = pendingMonths
    .filter(([month, attempts]) => attempts < MAX_MONTH_RETRIES && month >= oldestAskedMonth)
    .map(([month]) => month)
    .sort()
    .reverse();
  let incompleteMonths = state?.incompleteMonths ?? [];
  for (const [month] of pendingMonths) if (!retryMonths.includes(month)) incompleteMonths = addMonth(incompleteMonths, month);
  return {
    managementKeyConfigured,
    inferenceKeyConfigured,
    lastAttemptAt: state?.lastAttemptAt ?? null,
    lastSyncAt: state?.lastSyncAt ?? null,
    dailyCopiedAt: state?.dailyCopiedAt ?? null,
    lastStatus: state?.lastStatus ?? null,
    backfillComplete: state?.backfillComplete ?? false,
    backfillResumeMonth: state?.backfillCursor ?? null,
    retryMonths,
    incompleteMonths,
    dailyMissingMonths: state?.dailyMissingMonths ?? [],
    running,
    due: managementKeyConfigured && inferenceKeyConfigured && !running && syncIsDue(state, nowMs),
    nextSyncAt: nextSyncAtOf(state),
    notes: state?.notes ?? []
  };
}

// ── OpenRouter Analytics requests ────────────────────────────────────────────

const AnalyticsResponseSchema = z
  .object({
    data: z
      .object({
        data: z.array(z.record(z.string(), z.unknown())),
        metadata: z.object({ truncated: z.unknown().optional() }).passthrough().optional()
      })
      .passthrough()
  })
  .passthrough();

type QueryFailureKind = "auth" | "rejected" | "transient";

interface QueryFailure {
  ok: false;
  kind: QueryFailureKind;
  status: number;
  message: string;
}

interface QuerySuccess {
  ok: true;
  rows: AnalyticsRow[];
  /** True when a single day still came back truncated at the row limit. */
  truncated: boolean;
}

type PreparedStatement = Statement<unknown[]>;

interface SyncStatements {
  daily: PreparedStatement;
  hourlyLatency: PreparedStatement;
  hourlyTotal: PreparedStatement;
  hourlyCost: PreparedStatement;
}

interface SyncContext {
  userId: string;
  scope: string;
  apiKeyId: string;
  managementKey: string;
  /** Strings that must never survive into a note, a log line or a return value. */
  secrets: string[];
  fetcher: typeof fetch;
  timeoutMs: number;
  requestDelayMs: number;
  deadlineMs: number;
  nowMs: number;
  fetchedAt: string;
  epoch: UserWriteEpoch;
  statements: SyncStatements;
  requests: number;
  failedRequests: number;
  /** Requests refused only because they asked for the BYOK split; asked again without it.  Not a
   *  failure, and not a success either, for the run's status. */
  splitRefusals: number;
  /** Whether daily queries still ask for the BYOK split in this run. */
  askByokSplit: boolean;
  /** The note about a refused split.  Added after every other note at the end of the run, so a
   *  card that names the first note as the reason a run failed names the real failure. */
  splitNote: string | null;
  consecutiveFailures: number;
  dailyRows: number;
  hourlyRows: number;
  notes: string[];
  stop: "budget" | "aborted" | "fenced" | null;
}

function scrub(ctx: Pick<SyncContext, "secrets">, text: string): string {
  return scrubText(text, ctx.secrets);
}

function addNote(ctx: SyncContext, note: string): void {
  if (ctx.notes.length < MAX_NOTES) ctx.notes.push(scrub(ctx, note));
}

async function postAnalytics(ctx: SyncContext, body: Record<string, unknown>): Promise<QuerySuccess | QueryFailure> {
  if (ctx.requests > 0 && ctx.requestDelayMs > 0) await sleep(ctx.requestDelayMs);
  ctx.requests += 1;
  let response: Response;
  try {
    response = await ctx.fetcher(OPENROUTER_ANALYTICS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ctx.managementKey}`,
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ctx.timeoutMs)
    });
  } catch (error) {
    // The error NAME only (TimeoutError, TypeError): a message could carry request details.
    return { ok: false, kind: "transient", status: 0, message: error instanceof Error ? error.name : "request failed" };
  }
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (response.status !== 200) {
    const detail = (payload as { error?: { message?: unknown } } | null)?.error?.message;
    const kind: QueryFailureKind =
      response.status === 401 || response.status === 403
        ? "auth"
        : response.status === 400 || response.status === 404 || response.status === 422
          ? "rejected"
          : "transient";
    return { ok: false, kind, status: response.status, message: typeof detail === "string" ? scrub(ctx, detail) : "" };
  }
  const parsed = AnalyticsResponseSchema.safeParse(payload);
  if (!parsed.success) return { ok: false, kind: "transient", status: 200, message: "response was not in the expected shape" };
  return { ok: true, rows: parsed.data.data.data, truncated: parsed.data.data.metadata?.truncated === true };
}

/**
 * One query over [startMs, endExclusiveMs).  The request's `end` is sent one second short of the
 * boundary and rows whose bucket falls outside the window are dropped here, so the result is the
 * same whether OpenRouter treats `end` as inclusive or exclusive (an inclusive end would otherwise
 * return a nearly empty bucket of the NEXT window and overwrite that window's complete row).
 * A truncated reply is re-asked in halves, down to single days.
 */
async function queryWindow(
  ctx: SyncContext,
  metrics: string[],
  granularity: Granularity,
  startMs: number,
  endExclusiveMs: number
): Promise<QuerySuccess | QueryFailure> {
  if (Date.now() >= ctx.deadlineMs) {
    ctx.stop = "budget";
    return { ok: false, kind: "transient", status: 0, message: "time budget reached" };
  }
  const outcome = await postAnalytics(ctx, {
    metrics,
    dimensions: ["model"],
    filters: [{ field: "api_key_id", operator: "eq", value: ctx.apiKeyId }],
    granularity,
    time_range: { start: isoSeconds(startMs), end: isoSeconds(endExclusiveMs - 1000) },
    limit: QUERY_ROW_LIMIT
  });
  if (!outcome.ok) return outcome;
  // Rows came back but not one names a time bucket and a model: OpenRouter changed the reply's
  // shape.  That is a failed read, never "no traffic" (which would end the history walk and move
  // Last Synced forward while nothing was copied).  A row that is readable but falls outside the
  // window still counts as readable.
  if (outcome.rows.length > 0 && !outcome.rows.some((row) => timeBucketOf(row, granularity) !== undefined && modelOf(row) !== undefined)) {
    return { ok: false, kind: "transient", status: 0, message: "rows could not be read (the reply format may have changed)" };
  }
  const truncated = outcome.truncated || outcome.rows.length >= QUERY_ROW_LIMIT;
  if (truncated && endExclusiveMs - startMs > DAY_MS) {
    const middleMs = dayStartMs(startMs + (endExclusiveMs - startMs) / 2);
    const splitMs = middleMs > startMs && middleMs < endExclusiveMs ? middleMs : startMs + DAY_MS;
    const older = await queryWindow(ctx, metrics, granularity, startMs, splitMs);
    if (!older.ok) return older;
    const newer = await queryWindow(ctx, metrics, granularity, splitMs, endExclusiveMs);
    if (!newer.ok) return newer;
    return { ok: true, rows: [...older.rows, ...newer.rows], truncated: older.truncated || newer.truncated };
  }
  const floorMs = granularity === "day" ? dayStartMs(startMs) : Math.floor(startMs / HOUR_MS) * HOUR_MS;
  const rows = outcome.rows.filter((row) => {
    const bucket = timeBucketOf(row, granularity);
    if (!bucket) return false;
    const atMs = bucketMs(bucket, granularity);
    return Number.isFinite(atMs) && atMs >= floorMs && atMs < endExclusiveMs;
  });
  return { ok: true, rows, truncated };
}

/** queryWindow plus the bookkeeping: failure counters, notes, and when to give up on the run. */
async function runQuery(
  ctx: SyncContext,
  label: string,
  what: string,
  metrics: string[],
  granularity: Granularity,
  startMs: number,
  endExclusiveMs: number
): Promise<QuerySuccess | QueryFailure> {
  return accountQuery(ctx, label, what, await queryWindow(ctx, metrics, granularity, startMs, endExclusiveMs));
}

/** The daily query, asking for the BYOK split while OpenRouter accepts it.  A refusal of that
 *  request is asked again at once without the split, and the rest of the run leaves it out. */
async function runDailyQuery(ctx: SyncContext, label: string, startMs: number, endExclusiveMs: number): Promise<QuerySuccess | QueryFailure> {
  if (ctx.askByokSplit) {
    const withSplit = await queryWindow(ctx, DAILY_METRICS_WITH_BYOK, "day", startMs, endExclusiveMs);
    if (withSplit.ok || withSplit.kind !== "rejected" || ctx.stop) return accountQuery(ctx, label, "daily usage", withSplit);
    ctx.askByokSplit = false;
    ctx.splitRefusals += 1;
    // Not a note yet: the retry below has not answered, and the run's failures come first.
    ctx.splitNote = `${label} daily usage: the BYOK split was refused (HTTP ${withSplit.status}); asked again without it`;
  }
  return runQuery(ctx, label, "daily usage", DAILY_METRICS, "day", startMs, endExclusiveMs);
}

function accountQuery(ctx: SyncContext, label: string, what: string, outcome: QuerySuccess | QueryFailure): QuerySuccess | QueryFailure {
  if (outcome.ok) {
    ctx.consecutiveFailures = 0;
    if (outcome.truncated) addNote(ctx, `${label} ${what}: more rows than one request returns; a busy day is incomplete`);
    return outcome;
  }
  if (ctx.stop === "budget") return outcome;
  ctx.failedRequests += 1;
  ctx.consecutiveFailures += 1;
  addNote(ctx, `${label} ${what}: ${outcome.status ? `HTTP ${outcome.status}` : outcome.message}${outcome.status && outcome.message ? ` ${outcome.message}` : ""}`);
  // A refused key fails every request the same way; a dead endpoint is not worth 36 timeouts.
  if (outcome.kind === "auth" || ctx.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) ctx.stop = "aborted";
  return outcome;
}

// ── Writes ───────────────────────────────────────────────────────────────────

function prepareStatements(): SyncStatements {
  const db = getDb();
  // Every figure is COALESCEd with the stored one: a reply that lacks a metric (renamed, or null
  // on OpenRouter's side) must never blank a figure this permanent copy already holds.
  return {
    // endpoint_id '' and provider_name NULL: the copy is per model, not per upstream endpoint.
    daily: db.prepare(
      `INSERT INTO openrouter_activity_daily
         (scope, date, model, model_permaslug, endpoint_id, provider_name, usage_usd, byok_usage_usd, requests, prompt_tokens, completion_tokens, reasoning_tokens, cached_tokens, fetched_at)
       VALUES (?, ?, ?, ?, '', NULL, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope, date, model_permaslug, endpoint_id) DO UPDATE SET
         model = excluded.model,
         usage_usd = COALESCE(excluded.usage_usd, usage_usd),
         byok_usage_usd = COALESCE(excluded.byok_usage_usd, byok_usage_usd),
         requests = COALESCE(excluded.requests, requests),
         prompt_tokens = COALESCE(excluded.prompt_tokens, prompt_tokens),
         completion_tokens = COALESCE(excluded.completion_tokens, completion_tokens),
         reasoning_tokens = COALESCE(excluded.reasoning_tokens, reasoning_tokens),
         cached_tokens = COALESCE(excluded.cached_tokens, cached_tokens),
         fetched_at = excluded.fetched_at`
    ),
    // The three hourly queries each own some columns, so each upsert touches only its own: a
    // later cost or totals query must not blank the timing an earlier query stored.
    hourlyLatency: db.prepare(
      `INSERT INTO openrouter_model_hourly
         (scope, hour, model_permaslug, request_count, p50_latency_ms, p90_latency_ms, p50_generation_ms, p90_generation_ms, avg_generation_ms, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope, hour, model_permaslug) DO UPDATE SET
         request_count = COALESCE(excluded.request_count, request_count),
         p50_latency_ms = COALESCE(excluded.p50_latency_ms, p50_latency_ms),
         p90_latency_ms = COALESCE(excluded.p90_latency_ms, p90_latency_ms),
         p50_generation_ms = COALESCE(excluded.p50_generation_ms, p50_generation_ms),
         p90_generation_ms = COALESCE(excluded.p90_generation_ms, p90_generation_ms),
         avg_generation_ms = COALESCE(excluded.avg_generation_ms, avg_generation_ms),
         fetched_at = excluded.fetched_at`
    ),
    hourlyTotal: db.prepare(
      `INSERT INTO openrouter_model_hourly (scope, hour, model_permaslug, total_request_count, fetched_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(scope, hour, model_permaslug) DO UPDATE SET
         total_request_count = COALESCE(excluded.total_request_count, total_request_count),
         fetched_at = excluded.fetched_at`
    ),
    hourlyCost: db.prepare(
      `INSERT INTO openrouter_model_hourly (scope, hour, model_permaslug, usage_usd, fetched_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(scope, hour, model_permaslug) DO UPDATE SET
         usage_usd = COALESCE(excluded.usage_usd, usage_usd),
         fetched_at = excluded.fetched_at`
    )
  };
}

/**
 * Upsert in short transactions, each one checking the account write epoch in the SAME
 * transaction.  The fence triggers only cover tables with a user_id column and these tables key
 * a user by `scope`, so this check is what keeps a sync that outlives an account erasure from
 * putting the erased `user:<id>` rows back.  Returns the rows written; when the account became
 * fenced it sets `ctx.stop` and writes nothing more.
 */
async function writeRows(ctx: SyncContext, rows: AnalyticsRow[], write: (row: AnalyticsRow) => boolean): Promise<number> {
  let written = 0;
  for (let index = 0; index < rows.length; index += UPSERT_CHUNK) {
    const chunk = rows.slice(index, index + UPSERT_CHUNK);
    try {
      written += await sqliteYieldRetry(() =>
        runWithUserWriteEpoch(ctx.userId, ctx.epoch, () => {
          let count = 0;
          for (const row of chunk) if (write(row)) count += 1;
          return count;
        })
      );
    } catch (error) {
      if (!isFenceError(error)) throw error;
      ctx.stop = "fenced";
      return written;
    }
  }
  return written;
}

interface WindowOutcome {
  /** Daily rows returned; null when the daily query itself failed. */
  dailyRows: number | null;
  /** A request failed for a passing reason (network, timeout, 429, 5xx): worth another try. */
  transientFailure: boolean;
  /** A request was refused (400, 404, 422): final for this window, so its copy stays incomplete. */
  refused: boolean;
}

/** Copy one window: the per-day usage, then the three per-hour queries. */
async function syncWindow(ctx: SyncContext, label: string, startMs: number, endExclusiveMs: number): Promise<WindowOutcome> {
  const outcome: WindowOutcome = { dailyRows: null, transientFailure: false, refused: false };
  const noteFailure = (failure: QueryFailure) => {
    if (failure.kind === "transient") outcome.transientFailure = true;
    if (failure.kind === "rejected") outcome.refused = true;
  };

  const daily = await runDailyQuery(ctx, label, startMs, endExclusiveMs);
  if (ctx.stop) return outcome;
  if (daily.ok) {
    outcome.dailyRows = daily.rows.length;
    ctx.dailyRows += await writeRows(ctx, daily.rows, (row) => {
      const date = timeBucketOf(row, "day");
      const permaslug = modelOf(row);
      if (!date || !permaslug) return false;
      ctx.statements.daily.run(
        ctx.scope,
        date,
        undatedOpenRouterModel(permaslug),
        permaslug,
        amountOf(row.total_usage),
        amountOf(row.byok_usage),
        countOf(row.request_count),
        countOf(row.tokens_prompt),
        countOf(row.tokens_completion),
        countOf(row.reasoning_tokens),
        countOf(row.cached_tokens),
        ctx.fetchedAt
      );
      return true;
    });
    if (ctx.stop) return outcome;
    // Nothing ran on this key in the window, so the hourly queries have nothing to return.
    if (daily.rows.length === 0) return outcome;
  } else {
    noteFailure(daily);
  }

  const latency = await runQuery(ctx, label, "hourly timing", HOURLY_LATENCY_METRICS, "hour", startMs, endExclusiveMs);
  if (ctx.stop) return outcome;
  if (latency.ok) {
    ctx.hourlyRows += await writeRows(ctx, latency.rows, (row) => {
      const hour = timeBucketOf(row, "hour");
      const permaslug = modelOf(row);
      if (!hour || !permaslug) return false;
      ctx.statements.hourlyLatency.run(
        ctx.scope,
        hour,
        permaslug,
        countOf(row.request_count),
        amountOf(row.p50_latency),
        amountOf(row.p90_latency),
        amountOf(row.p50_generation_time),
        amountOf(row.p90_generation_time),
        amountOf(row.avg_generation_time),
        ctx.fetchedAt
      );
      return true;
    });
    if (ctx.stop) return outcome;
  } else {
    noteFailure(latency);
  }

  const totals = await runQuery(ctx, label, "hourly totals", HOURLY_TOTAL_METRICS, "hour", startMs, endExclusiveMs);
  if (ctx.stop) return outcome;
  if (totals.ok) {
    await writeRows(ctx, totals.rows, (row) => {
      const hour = timeBucketOf(row, "hour");
      const permaslug = modelOf(row);
      if (!hour || !permaslug) return false;
      ctx.statements.hourlyTotal.run(ctx.scope, hour, permaslug, countOf(row.total_request_count), ctx.fetchedAt);
      return true;
    });
    if (ctx.stop) return outcome;
  } else {
    noteFailure(totals);
  }

  // Hourly cost only exists for about the last month; older windows are not asked at all.
  const costStartMs = Math.max(startMs, dayStartMs(ctx.nowMs - HOURLY_COST_HISTORY_DAYS * DAY_MS));
  if (costStartMs < endExclusiveMs) {
    const cost = await runQuery(ctx, label, "hourly cost", HOURLY_COST_METRICS, "hour", costStartMs, endExclusiveMs);
    if (ctx.stop) return outcome;
    if (cost.ok) {
      await writeRows(ctx, cost.rows, (row) => {
        const hour = timeBucketOf(row, "hour");
        const permaslug = modelOf(row);
        if (!hour || !permaslug) return false;
        ctx.statements.hourlyCost.run(ctx.scope, hour, permaslug, amountOf(row.total_usage), ctx.fetchedAt);
        return true;
      });
    } else {
      noteFailure(cost);
    }
  }
  return outcome;
}

// ── Sync ─────────────────────────────────────────────────────────────────────

interface OpenRouterRecordsHost {
  __socraticOpenRouterSyncsInFlight?: Map<string, Promise<OpenRouterSyncResult>>;
  __socraticOpenRouterRecordedCache?: Map<string, RecordedCacheEntry>;
}
const recordsHost = globalThis as unknown as OpenRouterRecordsHost;

/** Runs in progress in THIS process, by user, so a second caller joins the running one.  Pinned
 *  on globalThis: Next.js loads this module into the route bundle and the instrumentation bundle
 *  as separate module graphs (see autonomy-halt-cause.ts), and both must share it.  The lease in
 *  the database (acquireSyncLease) is what keeps a run in another process out. */
function inFlightSyncs(): Map<string, Promise<OpenRouterSyncResult>> {
  return recordsHost.__socraticOpenRouterSyncsInFlight ?? (recordsHost.__socraticOpenRouterSyncsInFlight = new Map());
}

function emptyResult(
  status: OpenRouterSyncResult["status"],
  state: StoredSyncState | undefined,
  extra: Partial<OpenRouterSyncResult> = {}
): OpenRouterSyncResult {
  return {
    status,
    windows: 0,
    requests: 0,
    failedRequests: 0,
    dailyRows: 0,
    hourlyRows: 0,
    backfillComplete: state?.backfillComplete ?? false,
    lastSyncAt: state?.lastSyncAt ?? null,
    nextSyncAt: nextSyncAtOf(state),
    notes: [],
    ...extra
  };
}

/**
 * Copy this user's OpenRouter records into our tables.  Never throws and never returns key
 * material.  At most once per six hours per user unless `force` is set.
 *
 * The first run walks back month by month, newest first, and stops at the first month with no
 * traffic after at least one month that had some (hard cap 12 months).  Later runs re-read the
 * last three days.  Requests are sequential with a pause between them; a failed request is a
 * soft failure for that window and the run continues.
 *
 * One run per account: a caller in this process joins the running one, and a run elsewhere
 * (another process) is seen through its lease and answered "skipped" with reason "running".
 */
export function syncOpenRouterRecords(userId: string, opts: OpenRouterSyncOptions = {}): Promise<OpenRouterSyncResult> {
  const inFlight = inFlightSyncs();
  const running = inFlight.get(userId);
  if (running) return running;
  const run = runSync(userId, opts)
    .catch((error): OpenRouterSyncResult => {
      // The error's name and code only, never its message: a driver or fetch error could quote
      // request details.
      const code = (error as { code?: unknown } | null)?.code;
      console.warn(
        `[openrouter-records] sync failed: ${error instanceof Error ? error.name : "unknown error"}${typeof code === "string" ? ` (${code})` : ""}`
      );
      return emptyResult("failed", undefined, { notes: ["The sync stopped on an internal error."] });
    })
    .finally(() => {
      inFlight.delete(userId);
    });
  inFlight.set(userId, run);
  return run;
}

async function runSync(userId: string, opts: OpenRouterSyncOptions): Promise<OpenRouterSyncResult> {
  const nowMs = (opts.now ?? new Date()).getTime();
  const stored = readSyncState(userId);

  // An account whose erasure is prepared or completed is refused before anything else, whatever
  // its keys: nothing may be written for it (no rows, no sync state), and that is the true reason.
  let epoch: UserWriteEpoch;
  try {
    epoch = captureUserWriteEpoch(userId);
  } catch (error) {
    if (isFenceError(error)) return emptyResult("fenced", stored);
    throw error;
  }

  const managementKey = resolveManagementKey();
  if (!managementKey) return emptyResult("no-key", stored, { missingKey: "management" });
  const inferenceKey = resolveUserInferenceKey(userId);
  if (!inferenceKey) return emptyResult("no-key", stored, { missingKey: "inference" });

  if (!opts.force && !opts.backfill && !syncIsDue(stored, nowMs)) return emptyResult("skipped", stored, { reason: "recent" });

  const timeoutMs = Math.max(1_000, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const maxDurationMs = Math.max(1_000, opts.maxDurationMs ?? DEFAULT_MAX_DURATION_MS);
  let lease: SyncLease | null;
  try {
    // The run stops asking after maxDurationMs; one request may still be in flight then.
    lease = await acquireSyncLease(userId, epoch, maxDurationMs + 2 * timeoutMs + LEASE_MARGIN_MS);
  } catch (error) {
    if (isFenceError(error)) return emptyResult("fenced", stored);
    throw error;
  }
  if (!lease) return emptyResult("skipped", stored, { reason: "running" });
  try {
    // The state read with the lease is the one to build on: a run elsewhere may have just ended.
    const state = lease.state;
    if (!opts.force && !opts.backfill && !syncIsDue(state, nowMs)) return emptyResult("skipped", state, { reason: "recent" });
    return await runLeasedSync(userId, opts, { nowMs, state, epoch, leaseId: lease.id, managementKey, inferenceKey, timeoutMs, maxDurationMs });
  } finally {
    // A no-op after a saved run (saving drops the lease); clears it after a fault or a fence.
    await releaseSyncLease(userId, epoch, lease.id);
  }
}

interface LeasedSyncInput {
  nowMs: number;
  state: StoredSyncState | undefined;
  epoch: UserWriteEpoch;
  leaseId: string;
  managementKey: string;
  inferenceKey: string;
  timeoutMs: number;
  maxDurationMs: number;
}

function addMonth(months: string[], month: string): string[] {
  return [...new Set([month, ...months])].sort().reverse().slice(0, MAX_INCOMPLETE_MONTHS);
}

async function runLeasedSync(userId: string, opts: OpenRouterSyncOptions, input: LeasedSyncInput): Promise<OpenRouterSyncResult> {
  const { nowMs, state, epoch, leaseId, managementKey, inferenceKey } = input;
  const apiKeyId = openRouterApiKeyId(inferenceKey);
  const ctx: SyncContext = {
    userId,
    scope: userScope(userId),
    apiKeyId,
    managementKey,
    // The key hash too: OpenRouter may echo the filter value in an error message.
    secrets: [managementKey, inferenceKey, apiKeyId],
    fetcher: opts.fetcher ?? fetch,
    timeoutMs: input.timeoutMs,
    requestDelayMs: Math.max(0, opts.requestDelayMs ?? DEFAULT_REQUEST_DELAY_MS),
    deadlineMs: Date.now() + input.maxDurationMs,
    nowMs,
    fetchedAt: new Date(nowMs).toISOString(),
    epoch,
    statements: prepareStatements(),
    requests: 0,
    failedRequests: 0,
    splitRefusals: 0,
    askByokSplit: true,
    splitNote: null,
    consecutiveFailures: 0,
    dailyRows: 0,
    hourlyRows: 0,
    notes: [],
    stop: null
  };

  const backfillMonths = Math.min(MAX_BACKFILL_MONTHS, Math.max(1, Math.floor(opts.backfillMonths ?? MAX_BACKFILL_MONTHS)));
  const currentMonth = monthKeyOf(nowMs);
  const oldestMonth = shiftMonth(currentMonth, -(backfillMonths - 1));
  // One second past "now", so the newest (partial) bucket is inside the half-open window.
  const nowEndMs = Math.floor(nowMs / 1000) * 1000 + 1000;

  let backfillComplete = !opts.backfill && (state?.backfillComplete ?? false);
  let cursor = opts.backfill ? null : (state?.backfillCursor ?? null);
  let sawData = opts.backfill ? false : (state?.backfillSawData ?? false);
  const retryMonths: Record<string, number> = opts.backfill ? {} : { ...(state?.retryMonths ?? {}) };
  // Kept through a backfill restart too: a month leaves these lists only when it is copied.
  let incompleteMonths = [...(state?.incompleteMonths ?? [])];
  let dailyMissingMonths = [...(state?.dailyMissingMonths ?? [])];
  if (cursor && (cursor > currentMonth || cursor < oldestMonth)) cursor = null;
  /** Bookkeeping after a whole month window ran (not one the run stopped inside). */
  const settleMonth = (month: string, outcome: WindowOutcome) => {
    const attempts = outcome.transientFailure ? (retryMonths[month] ?? 0) + 1 : 0;
    if (attempts >= MAX_MONTH_RETRIES) {
      // The last allowed attempt failed: give up in this run, so the state never lists a month as
      // "asked again on the next sync" that the next sync would drop without a request.
      delete retryMonths[month];
      incompleteMonths = addMonth(incompleteMonths, month);
      addNote(ctx, `${month}: gave up after ${MAX_MONTH_RETRIES} failed attempts`);
    } else if (attempts > 0) {
      retryMonths[month] = attempts;
    } else {
      delete retryMonths[month];
    }
    if (outcome.refused) incompleteMonths = addMonth(incompleteMonths, month);
    else if (!outcome.transientFailure) incompleteMonths = incompleteMonths.filter((entry) => entry !== month);
    // The reconciliation reads only the daily figures, so it tracks the daily copy on its own: a
    // month whose hourly timing is missing still has a real gap.
    if (outcome.dailyRows === null) dailyMissingMonths = addMonth(dailyMissingMonths, month);
    else dailyMissingMonths = dailyMissingMonths.filter((entry) => entry !== month);
  };

  // The trailing edge.  Needed when the month walk is finished, or resumes at an older month and
  // so will not pass through "now" again.  It reaches back to the last good copy of the newest
  // records; a gap too long for one request restarts the walk instead.
  let tailStartMs: number | null = null;
  if (backfillComplete || (cursor !== null && cursor < currentMonth)) {
    tailStartMs = dayStartMs(nowMs - REFRESH_DAYS * DAY_MS);
    // Back to the older of the last full copy and the last daily copy: dailyCopiedAt must never
    // jump over days that were not copied (lastSyncAt stays null while an hourly query keeps
    // failing, and a long outage would otherwise leave a hole the reconciliation compares over).
    for (const stamp of [state?.lastSyncAt, state?.dailyCopiedAt]) {
      const stampMs = stamp ? Date.parse(stamp) : Number.NaN;
      if (Number.isFinite(stampMs)) tailStartMs = Math.min(tailStartMs, dayStartMs(stampMs - DAY_MS));
    }
    if (nowEndMs - tailStartMs > MAX_TAIL_DAYS * DAY_MS) {
      tailStartMs = null;
      backfillComplete = false;
      cursor = null;
      sawData = false;
    }
  }

  const mode: "backfill" | "refresh" = backfillComplete ? "refresh" : "backfill";
  let windows = 0;
  let tailCopied = false;
  // The daily figures reach "now" once a window ending at "now" got a good daily answer, even if
  // an hourly query of that window failed afterwards (the reconciliation reads only the daily).
  let dailyCopied = false;

  if (tailStartMs !== null) {
    windows += 1;
    const tail = await syncWindow(ctx, "last days", tailStartMs, nowEndMs);
    if (tail.dailyRows !== null) dailyCopied = true;
    tailCopied = !ctx.stop && tail.dailyRows !== null && !tail.transientFailure;
  }

  // Months an earlier run could not read for a passing reason.
  for (const month of Object.keys(retryMonths).sort().reverse()) {
    if (ctx.stop) break;
    // settleMonth gives up on a month in the run of its last attempt; the cap check here only
    // catches a state stored before it did.
    if (month > currentMonth || month < oldestMonth || retryMonths[month] >= MAX_MONTH_RETRIES) {
      if (month <= currentMonth) {
        // A hole in the copy for good: say so now, and keep it listed for the card.
        addNote(
          ctx,
          retryMonths[month] >= MAX_MONTH_RETRIES
            ? `${month}: gave up after ${MAX_MONTH_RETRIES} failed attempts`
            : `${month}: now older than the months a sync asks for; left incomplete`
        );
        incompleteMonths = addMonth(incompleteMonths, month);
      }
      delete retryMonths[month];
      continue;
    }
    if (!backfillComplete && (cursor === null || month <= cursor)) continue; // the walk below reaches it
    windows += 1;
    const endMs = month === currentMonth ? nowEndMs : monthStartMs(shiftMonth(month, 1));
    const retried = await syncWindow(ctx, month, monthStartMs(month), endMs);
    if (month === currentMonth && retried.dailyRows !== null) dailyCopied = true;
    if (ctx.stop) break;
    settleMonth(month, retried);
  }

  if (!backfillComplete && !ctx.stop) {
    let month = cursor ?? currentMonth;
    for (;;) {
      if (month < oldestMonth) {
        backfillComplete = true;
        break;
      }
      windows += 1;
      const endMs = month === currentMonth ? nowEndMs : monthStartMs(shiftMonth(month, 1));
      const walked = await syncWindow(ctx, month, monthStartMs(month), endMs);
      if (month === currentMonth && walked.dailyRows !== null) dailyCopied = true;
      // A month the run did not finish is where the next run resumes.
      if (ctx.stop) break;
      settleMonth(month, walked);
      if (month === currentMonth) tailCopied = walked.dailyRows !== null && !walked.transientFailure;
      const older = shiftMonth(month, -1);
      if (walked.dailyRows !== null && walked.dailyRows > 0) {
        sawData = true;
      } else if (walked.dailyRows === 0 && sawData) {
        // The first month with no traffic after one that had some: history starts here.
        backfillComplete = true;
        break;
      }
      month = older;
    }
    cursor = backfillComplete ? null : month;
  }

  if (ctx.stop === "fenced") {
    // Erasure began while the sync ran: keep what the fenced writes refused, record nothing.
    return emptyResult("fenced", state, {
      mode,
      windows,
      requests: ctx.requests,
      failedRequests: ctx.failedRequests,
      dailyRows: ctx.dailyRows,
      hourlyRows: ctx.hourlyRows
    });
  }

  if (ctx.stop === "budget") addNote(ctx, "Stopped at the time limit; the next sync continues from here.");
  if (ctx.stop === "aborted") addNote(ctx, "Stopped early after failed requests; nothing further was asked of OpenRouter.");
  // Last of all: a refused split is not why a run failed or stopped (ST-4692 review).
  if (ctx.splitNote) addNote(ctx, ctx.splitNote);

  // A request refused only for the BYOK split was asked again without it: neither a failure nor a
  // success of its own, so it cannot turn an ok run partial or a failed run partial.
  const succeeded = ctx.requests - ctx.failedRequests - ctx.splitRefusals;
  const status: "ok" | "partial" | "failed" =
    succeeded <= 0 ? "failed" : ctx.failedRequests > 0 || ctx.stop || !backfillComplete ? "partial" : "ok";
  const nextState: StoredSyncState = {
    lastAttemptAt: new Date(nowMs).toISOString(),
    lastSyncAt: tailCopied ? new Date(nowMs).toISOString() : (state?.lastSyncAt ?? null),
    dailyCopiedAt: dailyCopied ? new Date(nowMs).toISOString() : (state?.dailyCopiedAt ?? null),
    lastStatus: status,
    lastStop: ctx.stop === "budget" ? "budget" : ctx.stop === "aborted" ? "aborted" : "done",
    backfillComplete,
    backfillCursor: cursor,
    backfillSawData: sawData,
    retryMonths,
    incompleteMonths,
    dailyMissingMonths,
    notes: ctx.notes
  };
  let saved: boolean;
  try {
    // Same epoch check as the row writes, so sync state is never recorded for a fenced account,
    // and only while this run still holds the lease.
    saved = await saveSyncState(userId, epoch, leaseId, nextState);
  } catch (error) {
    if (!isFenceError(error)) throw error;
    return emptyResult("fenced", state, { mode, windows, requests: ctx.requests, failedRequests: ctx.failedRequests });
  }
  if (!saved) addNote(ctx, "Another sync took this account over, so this run's progress was not recorded.");
  // The recorded side of a reconciliation is cached per span; a new copy starts a new span anyway,
  // but this keeps a just-synced account from showing a cached figure for up to ten minutes.
  forgetRecordedSide(userId);

  return {
    status,
    mode,
    windows,
    requests: ctx.requests,
    failedRequests: ctx.failedRequests,
    dailyRows: ctx.dailyRows,
    hourlyRows: ctx.hourlyRows,
    backfillComplete,
    lastSyncAt: nextState.lastSyncAt,
    nextSyncAt: nextSyncAtOf(nextState),
    notes: ctx.notes
  };
}

// ── Seat attribution ─────────────────────────────────────────────────────────

/** Which team a ledger context belongs to; null for everything that is neither seat. */
function seatForContext(context: string | null | undefined): OpenRouterSeat | null {
  if (context === "strategy" || context === "strategy-late") return "green";
  // "red-team-retry-late": a late reviewer reply to the owner's manual Red retry (ST-4692 V1).
  if (context === "red-team" || context === "red-team-late" || context === "red-team-retry-late" || context === "strategy-bear") return "red";
  return null;
}

interface SeatTally {
  calls: number;
  seats: Set<OpenRouterSeat>;
  others: Set<string>;
}

function newTally(): SeatTally {
  return { calls: 0, seats: new Set(), others: new Set() };
}

function addToTally(tally: SeatTally, seat: OpenRouterSeat | null, context: string | null, calls: number): void {
  tally.calls += calls;
  if (seat) tally.seats.add(seat);
  else tally.others.add(context || "unknown");
}

/**
 * Pure core.  An hourly OpenRouter row belongs to Green or Red only when EVERY ledger row of the
 * same model class in that UTC hour has that one seat.  A row of any other context (chat, RAG
 * query expansion, a review) makes the hour mixed too: OpenRouter's percentile for the hour would
 * blend that traffic in, so it is not a seat's timing.
 *
 * Hour matching: OpenRouter buckets a call by when it started; the ledger stamps it when it
 * finished.  A ledger row with a measured latency is moved back to its start hour.  One without
 * (all history) stays in its recorded hour, and when it was recorded in the first ten minutes of
 * the next hour it may also explain a request of this one: only when this hour's own rows do not
 * already account for every request OpenRouter counted for the class, and only as many as the
 * next hour can spare (its own rows beyond its own OpenRouter count), so one ledger row never
 * explains a request in two hours.
 *
 * Counts are compared per class and hour over every dated version, the way the ledger rows are
 * matched.  When OpenRouter counted more requests than the ledger rows explain, the rest were
 * calls the ledger never recorded: their seat is unknown, so the hour is reported as
 * `unexplained`, never given to the seat of the rows that are there.
 *
 * Mixed, unmatched and unexplained hours are reported, never guessed.
 */
export function attributeOpenRouterHoursToSeats(
  hourly: readonly OpenRouterHourlyRecord[],
  usage: readonly OpenRouterSeatUsageRecord[]
): OpenRouterSeatAttribution {
  const classCache = new Map<string, string>();
  const classOf = (model: string): string => {
    let classId = classCache.get(model);
    if (classId === undefined) {
      classId = classIdForOpenRouterModel(model);
      classCache.set(model, classId);
    }
    return classId;
  };

  const hourlyClasses = new Set<string>();
  for (const row of hourly) hourlyClasses.add(classOf(row.modelPermaslug));

  const inHour = new Map<string, SeatTally>();
  const spill = new Map<string, SeatTally>();
  const tallyAt = (index: Map<string, SeatTally>, key: string): SeatTally => {
    let tally = index.get(key);
    if (!tally) {
      tally = newTally();
      index.set(key, tally);
    }
    return tally;
  };
  for (const row of usage) {
    if (!row.model) continue;
    const classId = classOf(row.model);
    if (!hourlyClasses.has(classId)) continue;
    const recordedMs = Date.parse(row.createdAt);
    if (!Number.isFinite(recordedMs)) continue;
    const measured = typeof row.latencyMs === "number" && Number.isFinite(row.latencyMs) && row.latencyMs > 0;
    const startedMs = measured ? recordedMs - (row.latencyMs as number) : recordedMs;
    const calls = typeof row.requestCount === "number" && row.requestCount > 1 ? Math.round(row.requestCount) : 1;
    const seat = seatForContext(row.context);
    const hourMs = Math.floor(startedMs / HOUR_MS) * HOUR_MS;
    addToTally(tallyAt(inHour, `${classId}|${hourKeyOf(hourMs)}`), seat, row.context, calls);
    if (!measured && startedMs - hourMs < SPILL_WINDOW_MS) {
      addToTally(tallyAt(spill, `${classId}|${hourKeyOf(hourMs)}`), seat, row.context, calls);
    }
  }

  // OpenRouter's requests per class and hour, over every dated version of the class.
  const openRouterTotals = new Map<string, number>();
  for (const row of hourly) {
    const requestCount = row.requestCount ?? 0;
    if (requestCount <= 0 || !Number.isFinite(hourKeyMs(row.hour))) continue;
    const key = `${classOf(row.modelPermaslug)}|${row.hour}`;
    openRouterTotals.set(key, (openRouterTotals.get(key) ?? 0) + requestCount);
  }

  const result: OpenRouterSeatAttribution = { attributed: [], mixed: [], unmatched: [], unexplained: [] };
  for (const row of hourly) {
    const requestCount = row.requestCount ?? 0;
    if (requestCount <= 0) continue;
    const classId = classOf(row.modelPermaslug);
    const hourMs = hourKeyMs(row.hour);
    if (!Number.isFinite(hourMs)) continue;
    const key = `${classId}|${row.hour}`;
    const nextKey = `${classId}|${hourKeyOf(hourMs + HOUR_MS)}`;
    const classRequests = openRouterTotals.get(key) ?? requestCount;
    const own = inHour.get(key);
    const ownCalls = own?.calls ?? 0;
    // Borrow early rows of the next hour only for requests this hour's own rows leave unexplained,
    // and only what the next hour does not need for its own requests.
    let borrowed = 0;
    let next: SeatTally | undefined;
    const spillTally = classRequests > ownCalls ? spill.get(nextKey) : undefined;
    if (spillTally) {
      const nextSpare = Math.max(0, (inHour.get(nextKey)?.calls ?? 0) - (openRouterTotals.get(nextKey) ?? 0));
      borrowed = Math.min(spillTally.calls, nextSpare, classRequests - ownCalls);
      if (borrowed > 0) next = spillTally;
    }
    const seats = new Set<OpenRouterSeat>([...(own?.seats ?? []), ...(next?.seats ?? [])]);
    const others = new Set<string>([...(own?.others ?? []), ...(next?.others ?? [])]);
    const ledgerCalls = ownCalls + borrowed;
    const base = { classId, hour: row.hour, modelPermaslug: row.modelPermaslug, requestCount };
    if (seats.size === 0 && others.size === 0) {
      result.unmatched.push(base);
    } else if (seats.size === 1 && others.size === 0 && classRequests > ledgerCalls) {
      result.unexplained.push({ ...base, seat: [...seats][0], classRequests, ledgerCalls });
    } else if (seats.size === 1 && others.size === 0) {
      result.attributed.push({
        classId,
        seat: [...seats][0],
        hour: row.hour,
        requestCount,
        p50GenerationMs: row.p50GenerationMs,
        p90GenerationMs: row.p90GenerationMs,
        p50LatencyMs: row.p50LatencyMs,
        modelPermaslug: row.modelPermaslug
      });
    } else {
      result.mixed.push({ ...base, seats: [...seats].sort(), otherContexts: [...others].sort() });
    }
  }
  return result;
}

/** Thin database wrapper around attributeOpenRouterHoursToSeats for one user. */
export function attributeHourlyToSeats(userId: string, sinceIso?: string): OpenRouterSeatAttribution {
  const db = getDb();
  if (!tableExists(db, "openrouter_model_hourly")) return { attributed: [], mixed: [], unmatched: [], unexplained: [] };
  const sinceMs = sinceIso ? Date.parse(sinceIso) : Number.NaN;
  const sinceHour = Number.isFinite(sinceMs) ? hourKeyOf(sinceMs) : null;
  const hourly = db
    .prepare(
      `SELECT hour, model_permaslug AS modelPermaslug, request_count AS requestCount,
              p50_latency_ms AS p50LatencyMs, p50_generation_ms AS p50GenerationMs, p90_generation_ms AS p90GenerationMs
       FROM openrouter_model_hourly
       WHERE scope = ? AND request_count > 0 ${sinceHour ? "AND hour >= ?" : ""}
       ORDER BY hour, model_permaslug`
    )
    .all(...(sinceHour ? [userScope(userId), sinceHour] : [userScope(userId)]))
    // Only this module writes the table, always with a normalised hour; the filter keeps a
    // hand-edited row from breaking the date bounds below.
    .filter((row) => Number.isFinite(hourKeyMs((row as OpenRouterHourlyRecord).hour))) as OpenRouterHourlyRecord[];
  if (hourly.length === 0) return { attributed: [], mixed: [], unmatched: [], unexplained: [] };
  const firstMs = hourKeyMs(hourly[0].hour);
  // Two hours past the last stored hour (the spill hour) plus room for a call's own duration.
  const lastMs = hourKeyMs(hourly[hourly.length - 1].hour) + 3 * HOUR_MS;
  // Only calls sent through OpenRouter: a direct or Code CLI call of the same class cannot be in
  // OpenRouter's hourly figure, and counting it would give that figure a seat it never had.
  const usage = db
    .prepare(
      `SELECT model, context, created_at AS createdAt, latency_ms AS latencyMs, request_count AS requestCount
       FROM llm_usage
       WHERE user_id = ? AND provider = 'openrouter' AND created_at >= ? AND created_at < ?`
    )
    .all(userId, new Date(firstMs).toISOString(), new Date(lastMs).toISOString()) as OpenRouterSeatUsageRecord[];
  return attributeOpenRouterHoursToSeats(hourly, usage);
}

/**
 * OpenRouter's own per-hour timing for the hours that belong to exactly one team seat, as a
 * labelled "reported by OpenRouter" latency source.  Never throws: it is an extra source for the
 * stats view, so a problem here must not take that view down.
 */
export function listOpenRouterSeatLatency(userId: string, opts: { sinceIso?: string } = {}): OpenRouterSeatLatencyRow[] {
  try {
    return attributeHourlyToSeats(userId, opts.sinceIso).attributed;
  } catch (error) {
    console.warn(`[openrouter-records] seat latency unavailable: ${error instanceof Error ? error.name : "unknown error"}`);
    return [];
  }
}

// ── Reconciliation ───────────────────────────────────────────────────────────

export interface OpenRouterReconciliationInput {
  /** OpenRouter's records per dated model for the compared span.  `byokUsd`: the part of `usd`
   *  billed through the account's own provider key. */
  openRouter: ReadonlyArray<{ modelPermaslug: string; requests: number; usd: number; byokUsd?: number; firstDate: string; lastDate: string }>;
  /** Our LLM ledger rows with provider "openrouter", grouped by requested model.  `billedUsd`: the
   *  part of `usd` returned with the call (cost_source 'billed'); the rest is a price-table
   *  estimate (rows written before cost_source existed were estimates too). */
  llm: ReadonlyArray<{ model: string | null; calls: number; usd: number; billedUsd?: number }>;
  /** Our RAG embed / rerank rows with provider "openrouter", grouped by model.  Always estimates. */
  rag: ReadonlyArray<{ model: string | null; calls: number; usd: number }>;
}

const ZERO_TOTALS: OpenRouterReconciliationTotals = {
  openRouterRequests: 0,
  openRouterUsd: 0,
  openRouterByokUsd: 0,
  recordedCalls: 0,
  recordedUsd: 0,
  recordedBilledUsd: 0,
  recordedEstimatedUsd: 0,
  requestGap: 0,
  usdGap: 0
};

/** Pure core: group both sides by model class and compute the gap. */
export function buildOpenRouterReconciliation(input: OpenRouterReconciliationInput): {
  classes: OpenRouterReconciliationClass[];
  totals: OpenRouterReconciliationTotals;
} {
  interface Draft {
    classId: string;
    openRouterRequests: number;
    openRouterUsd: number;
    openRouterByokUsd: number;
    llmCalls: number;
    llmUsd: number;
    llmBilledUsd: number;
    ragCalls: number;
    ragUsd: number;
    versions: OpenRouterReconciliationVersion[];
    recordedModels: Map<string, { calls: number; usd: number }>;
  }
  const drafts = new Map<string, Draft>();
  const draftFor = (classId: string): Draft => {
    let draft = drafts.get(classId);
    if (!draft) {
      draft = {
        classId,
        openRouterRequests: 0,
        openRouterUsd: 0,
        openRouterByokUsd: 0,
        llmCalls: 0,
        llmUsd: 0,
        llmBilledUsd: 0,
        ragCalls: 0,
        ragUsd: 0,
        versions: [],
        recordedModels: new Map()
      };
      drafts.set(classId, draft);
    }
    return draft;
  };
  const recordedClass = (model: string | null): string => (model ? classIdForOpenRouterModel(model) : "unclassified:unknown");
  const addRecorded = (draft: Draft, model: string | null, calls: number, usd: number) => {
    const name = model || "unknown";
    const entry = draft.recordedModels.get(name) ?? { calls: 0, usd: 0 };
    entry.calls += calls;
    entry.usd += usd;
    draft.recordedModels.set(name, entry);
  };

  for (const row of input.openRouter) {
    const draft = draftFor(classIdForOpenRouterModel(row.modelPermaslug));
    draft.openRouterRequests += row.requests;
    draft.openRouterUsd += row.usd;
    draft.openRouterByokUsd += row.byokUsd ?? 0;
    draft.versions.push({
      modelPermaslug: row.modelPermaslug,
      model: undatedOpenRouterModel(row.modelPermaslug),
      requests: row.requests,
      usd: round6(row.usd),
      firstDate: row.firstDate,
      lastDate: row.lastDate
    });
  }
  for (const row of input.llm) {
    const draft = draftFor(recordedClass(row.model));
    draft.llmCalls += row.calls;
    draft.llmUsd += row.usd;
    draft.llmBilledUsd += row.billedUsd ?? 0;
    addRecorded(draft, row.model, row.calls, row.usd);
  }
  for (const row of input.rag) {
    const draft = draftFor(recordedClass(row.model));
    draft.ragCalls += row.calls;
    draft.ragUsd += row.usd;
    addRecorded(draft, row.model, row.calls, row.usd);
  }

  const classes = [...drafts.values()].map((draft): OpenRouterReconciliationClass => {
    const recordedCalls = draft.llmCalls + draft.ragCalls;
    const recordedUsd = draft.llmUsd + draft.ragUsd;
    return {
      classId: draft.classId,
      classLabel: modelClassInfo(draft.classId).label || draft.classId,
      openRouterRequests: draft.openRouterRequests,
      openRouterUsd: round6(draft.openRouterUsd),
      openRouterByokUsd: round6(draft.openRouterByokUsd),
      recordedCalls,
      recordedUsd: round6(recordedUsd),
      recordedBilledUsd: round6(draft.llmBilledUsd),
      // Every RAG row is an estimate, and so is every ledger amount not marked billed.
      recordedEstimatedUsd: round6(recordedUsd - draft.llmBilledUsd),
      recordedLlmCalls: draft.llmCalls,
      recordedLlmUsd: round6(draft.llmUsd),
      recordedRagCalls: draft.ragCalls,
      recordedRagUsd: round6(draft.ragUsd),
      requestGap: draft.openRouterRequests - recordedCalls,
      usdGap: round6(draft.openRouterUsd - recordedUsd),
      versions: draft.versions.sort((left, right) => right.requests - left.requests || left.modelPermaslug.localeCompare(right.modelPermaslug)),
      recordedModels: [...draft.recordedModels.entries()]
        .map(([model, entry]) => ({ model, calls: entry.calls, usd: round6(entry.usd) }))
        .sort((left, right) => right.calls - left.calls || left.model.localeCompare(right.model))
    };
  });
  classes.sort(
    (left, right) =>
      right.openRouterUsd - left.openRouterUsd ||
      right.openRouterRequests - left.openRouterRequests ||
      right.recordedCalls - left.recordedCalls ||
      left.classId.localeCompare(right.classId)
  );

  const totals = classes.reduce<OpenRouterReconciliationTotals>(
    (sum, row) => ({
      openRouterRequests: sum.openRouterRequests + row.openRouterRequests,
      openRouterUsd: sum.openRouterUsd + row.openRouterUsd,
      openRouterByokUsd: sum.openRouterByokUsd + row.openRouterByokUsd,
      recordedCalls: sum.recordedCalls + row.recordedCalls,
      recordedUsd: sum.recordedUsd + row.recordedUsd,
      recordedBilledUsd: sum.recordedBilledUsd + row.recordedBilledUsd,
      recordedEstimatedUsd: sum.recordedEstimatedUsd + row.recordedEstimatedUsd,
      requestGap: sum.requestGap + row.requestGap,
      usdGap: sum.usdGap + row.usdGap
    }),
    { ...ZERO_TOTALS }
  );
  return {
    classes,
    totals: {
      ...totals,
      openRouterUsd: round6(totals.openRouterUsd),
      openRouterByokUsd: round6(totals.openRouterByokUsd),
      recordedUsd: round6(totals.recordedUsd),
      recordedBilledUsd: round6(totals.recordedBilledUsd),
      recordedEstimatedUsd: round6(totals.recordedEstimatedUsd),
      usdGap: round6(totals.usdGap)
    }
  };
}

type RecordedLlmRow = OpenRouterReconciliationInput["llm"][number];
type RecordedRagRow = OpenRouterReconciliationInput["rag"][number];
type OpenRouterDailyRow = OpenRouterReconciliationInput["openRouter"][number];

interface RecordedSide {
  llm: RecordedLlmRow[];
  rag: RecordedRagRow[];
}

interface RecordedCacheEntry {
  at: number;
  side: RecordedSide;
}

interface ReconciliationSpan {
  scope: string;
  coverage: { firstDate: string; lastDate: string | null; fetchedAt: string };
  fromIso: string;
  toIso: string;
  fromDate: string;
  toDate: string;
  copyOlderThanWindow: boolean;
}

function reconciliationWindow(opts: { sinceDays?: number; now?: Date }): { sinceDays: number; nowMs: number } {
  const sinceDays = typeof opts.sinceDays === "number" && Number.isFinite(opts.sinceDays) && opts.sinceDays > 0 ? Math.floor(opts.sinceDays) : 0;
  return { sinceDays, nowMs: (opts.now ?? new Date()).getTime() };
}

function emptyReconciliation(sinceDays: number): OpenRouterReconciliation {
  return {
    sinceDays,
    hasOpenRouterRecords: false,
    comparedFrom: null,
    comparedTo: null,
    copyOlderThanWindow: false,
    coverage: { firstDate: null, lastDate: null, fetchedAt: null },
    totals: { ...ZERO_TOTALS },
    classes: []
  };
}

/**
 * The moment OpenRouter's daily figures are known to be copied up to, with no gap behind it: the
 * stored time a window reaching "now" got a good daily answer, else the last good trailing copy.
 * Never MAX(fetched_at): a retried older month stamps a fresh fetched_at on old days, and that
 * would stretch the comparison over days that were never copied (ST-4692 review).  With no
 * record of either (rows written another way, or a first run whose newest window failed) the
 * end of the newest copied day is the honest bound.
 */
function copiedThroughMs(userId: string, coverage: ReconciliationSpan["coverage"]): number {
  const state = readSyncState(userId);
  for (const candidate of [state?.dailyCopiedAt, state?.lastSyncAt]) {
    const candidateMs = candidate ? Date.parse(candidate) : Number.NaN;
    if (Number.isFinite(candidateMs)) return candidateMs;
  }
  const endOfNewestDayMs = Date.parse(`${coverage.lastDate ?? coverage.firstDate}T00:00:00Z`) + DAY_MS;
  const fetchedMs = Date.parse(coverage.fetchedAt);
  return Number.isFinite(fetchedMs) ? Math.min(endOfNewestDayMs, fetchedMs) : endOfNewestDayMs;
}

/** Both sides are compared from the first copied day (or the window start, when later) to the
 *  moment the daily copy reaches; null when nothing has been copied for this user. */
function reconciliationSpan(userId: string, sinceDays: number, nowMs: number): ReconciliationSpan | null {
  const db = getDb();
  if (!tableExists(db, "openrouter_activity_daily")) return null;
  const scope = userScope(userId);
  const coverage = db
    .prepare("SELECT MIN(date) AS firstDate, MAX(date) AS lastDate, MAX(fetched_at) AS fetchedAt FROM openrouter_activity_daily WHERE scope = ?")
    .get(scope) as { firstDate: string | null; lastDate: string | null; fetchedAt: string | null } | undefined;
  if (!coverage?.firstDate || !coverage.fetchedAt) return null;
  const covered = { firstDate: coverage.firstDate, lastDate: coverage.lastDate, fetchedAt: coverage.fetchedAt };
  const windowStartMs = sinceDays > 0 ? dayStartMs(nowMs - sinceDays * DAY_MS) : Number.NEGATIVE_INFINITY;
  const fromMs = Math.max(windowStartMs, Date.parse(`${covered.firstDate}T00:00:00Z`));
  const toMs = copiedThroughMs(userId, covered);
  const fromIso = new Date(fromMs).toISOString();
  const toIso = new Date(toMs).toISOString();
  return { scope, coverage: covered, fromIso, toIso, fromDate: fromIso.slice(0, 10), toDate: toIso.slice(0, 10), copyOlderThanWindow: fromMs > toMs };
}

function readOpenRouterSide(span: ReconciliationSpan): OpenRouterDailyRow[] {
  return getDb()
    .prepare(
      `SELECT model_permaslug AS modelPermaslug, SUM(COALESCE(requests, 0)) AS requests, SUM(COALESCE(usage_usd, 0)) AS usd,
              SUM(COALESCE(byok_usage_usd, 0)) AS byokUsd, MIN(date) AS firstDate, MAX(date) AS lastDate
       FROM openrouter_activity_daily
       WHERE scope = ? AND date >= ? AND date <= ?
       GROUP BY model_permaslug`
    )
    .all(span.scope, span.fromDate, span.toDate) as OpenRouterDailyRow[];
}

/** Our records of OpenRouter-routed calls in [fromIso, toIso] (or [fromIso, toIso) for a slice). */
function readRecordedSlice(database: Database, userId: string, fromIso: string, toIso: string, toInclusive: boolean): RecordedSide {
  const upper = toInclusive ? "<=" : "<";
  // request_count is how many provider requests one ledger row covers (NULL means one).  An
  // amount counts as billed only when the row says so; every other amount is an estimate.
  const llm = database
    .prepare(
      `SELECT model, SUM(COALESCE(request_count, 1)) AS calls, SUM(COALESCE(cost_usd, 0)) AS usd,
              SUM(CASE WHEN cost_source = 'billed' THEN COALESCE(cost_usd, 0) ELSE 0 END) AS billedUsd
       FROM llm_usage
       WHERE user_id = ? AND provider = 'openrouter' AND created_at >= ? AND created_at ${upper} ?
       GROUP BY model`
    )
    .all(userId, fromIso, toIso) as RecordedLlmRow[];
  // Embeddings and reranks also bill through OpenRouter but are metered in rag_usage, not the
  // LLM ledger; without them every embedding model would read as a gap.
  const rag = tableExists(database, "rag_usage")
    ? (database
        .prepare(
          `SELECT model, COUNT(*) AS calls, SUM(COALESCE(cost_est_usd, 0)) AS usd
           FROM rag_usage
           WHERE user_id = ? AND provider = 'openrouter' AND operation IN ('embed', 'rerank') AND created_at >= ? AND created_at ${upper} ?
           GROUP BY model`
        )
        .all(userId, fromIso, toIso) as RecordedRagRow[])
    : [];
  return { llm, rag };
}

function mergeRecordedSides(sides: readonly RecordedSide[]): RecordedSide {
  const llm = new Map<string | null, RecordedLlmRow>();
  const rag = new Map<string | null, RecordedRagRow>();
  for (const side of sides) {
    for (const row of side.llm) {
      const entry = llm.get(row.model);
      if (entry) {
        entry.calls += row.calls;
        entry.usd += row.usd;
        entry.billedUsd = (entry.billedUsd ?? 0) + (row.billedUsd ?? 0);
      } else {
        llm.set(row.model, { ...row });
      }
    }
    for (const row of side.rag) {
      const entry = rag.get(row.model);
      if (entry) {
        entry.calls += row.calls;
        entry.usd += row.usd;
      } else {
        rag.set(row.model, { ...row });
      }
    }
  }
  return { llm: [...llm.values()], rag: [...rag.values()] };
}

/**
 * The same read in one-day slices, yielding to the event loop between them.  rag_usage holds
 * every embed and rerank call (over a million rows in production) and a scan of it once held the
 * event loop for seconds (migration 103), so an All Time window must never be one statement on
 * the trading process.
 */
async function readRecordedSideSliced(userId: string, fromIso: string, toIso: string): Promise<RecordedSide> {
  const fromMs = Date.parse(fromIso);
  const toMs = Date.parse(toIso);
  const sides: RecordedSide[] = [];
  const lastYield = { ms: Date.now() };
  for (let sliceStartMs = fromMs; sliceStartMs <= toMs; ) {
    const sliceEndMs = dayStartMs(sliceStartMs) + DAY_MS;
    const last = sliceEndMs > toMs;
    sides.push(readRecordedSlice(getDb(), userId, new Date(sliceStartMs).toISOString(), last ? toIso : new Date(sliceEndMs).toISOString(), last));
    if (last) break;
    sliceStartMs = sliceEndMs;
    await yieldIfDue(lastYield);
  }
  return mergeRecordedSides(sides);
}

// The recorded side reads only rows created up to the span's end, which is in the past, so it is
// reused per (user, span) for a few minutes instead of re-reading rag_usage on every card load
// and window toggle.  A sync forgets the user's entries.  Pinned on globalThis like the other
// per-process state, so the route bundle and the instrumentation bundle share it.
function recordedCache(): Map<string, RecordedCacheEntry> {
  return recordsHost.__socraticOpenRouterRecordedCache ?? (recordsHost.__socraticOpenRouterRecordedCache = new Map());
}

function recordedCacheKey(userId: string, span: ReconciliationSpan): string {
  return `${userId}\n${span.fromIso}\n${span.toIso}`;
}

function cachedRecordedSide(key: string): RecordedSide | undefined {
  const cache = recordedCache();
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.at > RECORDED_CACHE_TTL_MS) {
    cache.delete(key);
    return undefined;
  }
  return entry.side;
}

function rememberRecordedSide(key: string, side: RecordedSide): void {
  const cache = recordedCache();
  cache.delete(key);
  cache.set(key, { at: Date.now(), side });
  while (cache.size > RECORDED_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function forgetRecordedSide(userId: string): void {
  const cache = recordedCache();
  for (const key of [...cache.keys()]) if (key.startsWith(`${userId}\n`)) cache.delete(key);
}

function finishReconciliation(sinceDays: number, span: ReconciliationSpan, recorded: RecordedSide | null): OpenRouterReconciliation {
  const base = {
    sinceDays,
    hasOpenRouterRecords: true,
    comparedFrom: span.fromIso,
    comparedTo: span.toIso,
    copyOlderThanWindow: span.copyOlderThanWindow,
    coverage: { firstDate: span.coverage.firstDate, lastDate: span.coverage.lastDate, fetchedAt: span.coverage.fetchedAt }
  };
  // The copy ends before the window starts: nothing to compare, and the card says why.
  if (!recorded) return { ...base, totals: { ...ZERO_TOTALS }, classes: [] };
  const built = buildOpenRouterReconciliation({ openRouter: readOpenRouterSide(span), llm: recorded.llm, rag: recorded.rag });
  return { ...base, totals: built.totals, classes: built.classes };
}

/**
 * OpenRouter's requests and charges against our own records of OpenRouter-routed calls, per model
 * class, with the concrete dated versions each class ran as.  Reads only our copy; no network.
 *
 * Both sides are cut to the same span (from the first copied day, or the window start when that
 * is later, to the moment the daily copy reaches) so history OpenRouter no longer serves, or
 * calls made since the last copy, are not shown as a gap.  One statement per side; the admin
 * route uses loadOpenRouterReconciliation, which reads the recorded side in slices.
 */
export function getOpenRouterReconciliation(userId: string, opts: { sinceDays?: number; now?: Date } = {}): OpenRouterReconciliation {
  const { sinceDays, nowMs } = reconciliationWindow(opts);
  const span = reconciliationSpan(userId, sinceDays, nowMs);
  if (!span) return emptyReconciliation(sinceDays);
  if (span.copyOlderThanWindow) return finishReconciliation(sinceDays, span, null);
  const key = recordedCacheKey(userId, span);
  let recorded = cachedRecordedSide(key);
  if (!recorded) {
    recorded = readRecordedSlice(getDb(), userId, span.fromIso, span.toIso, true);
    rememberRecordedSide(key, recorded);
  }
  return finishReconciliation(sinceDays, span, recorded);
}

/** getOpenRouterReconciliation for a request handler: the recorded side comes from the cache or
 *  is read in one-day slices with yields, so no window holds the event loop. */
export async function loadOpenRouterReconciliation(userId: string, opts: { sinceDays?: number; now?: Date } = {}): Promise<OpenRouterReconciliation> {
  const { sinceDays, nowMs } = reconciliationWindow(opts);
  const span = reconciliationSpan(userId, sinceDays, nowMs);
  if (!span) return emptyReconciliation(sinceDays);
  if (span.copyOlderThanWindow) return finishReconciliation(sinceDays, span, null);
  const key = recordedCacheKey(userId, span);
  let recorded = cachedRecordedSide(key);
  if (!recorded) {
    recorded = await readRecordedSideSliced(userId, span.fromIso, span.toIso);
    rememberRecordedSide(key, recorded);
  }
  return finishReconciliation(sinceDays, span, recorded);
}
