/**
 * Nightly rolling fundamentals backfill into the durable `symbol_field_latest` store.
 *
 * The enrichment cascade only reaches the ~500-name scan pool; the rest of the
 * ~7k screener universe has no fundamentals for outlier screening (2026-12-16
 * improvement report, data-cascade item 1). This lane walks the demand-first
 * universe overnight (America/Chicago off-peak window), refetches each symbol's
 * Yahoo quoteSummary through the EXISTING shared Yahoo pacer (400ms,
 * concurrency 2 — no new pacer), and writes the result into the durable
 * per-field store via the existing db-fundamentals write path. Strategy scans
 * already seed from that store, so no scan-path change is needed.
 *
 * Bounds (so a cold start cannot hammer Yahoo):
 *   - a nightly cap (FUNDAMENTALS_BACKFILL_MAX_PER_NIGHT, default 2000 symbols),
 *   - a per-tick batch (FUNDAMENTALS_BACKFILL_PER_TICK, default 50),
 *   - freshness skip: symbols whose durable fundamentals rows are newer than
 *     the enrichment TTL are skipped without a fetch (existing 6h TTL
 *     semantics, NEWS_CACHE_TTL_MS class),
 *   - a UTC-day-independent cursor that resumes where the previous tick/night
 *     left off and only wraps when the whole universe has been covered.
 *
 * Off-peak window: the lane only runs inside the America/Chicago overnight
 * window (default 20:00-08:00 CT) and is additionally skipped while a strategy
 * run is in flight (the scheduler gate). A "night" is the window that STARTS on
 * a CT calendar date: runs on the morning side (00:00-endHour) belong to the
 * previous date's night, so one overnight window shares one cap and one
 * cursor.
 */

import { audit, deleteInternalSetting, getInternalSetting, setInternalSetting } from "./db";
import { enrichYahooFinanceSymbol } from "./data-providers";
import { recordsFromEnrichmentMap, upsertSymbolFieldLatestAsync, getSymbolFieldLatestBySymbol, type SymbolFieldLatestRow } from "./db-fundamentals";
import { normalizeSymbol } from "./money";
import { rankDemandFirstSymbols } from "./rag/demand-first-symbols";

const NIGHT_KEY_SETTING = "fundamentals_backfill_night";
const CURSOR_SETTING = "fundamentals_backfill_cursor";
const ATTEMPTED_SETTING = "fundamentals_backfill_attempted_night";
const COMPLETE_SETTING = "fundamentals_backfill_complete";
const FAILURE_MS_SETTING = "fundamentals_backfill_last_failure_ms";

const DEFAULT_FAILURE_BACKOFF_MS = 30 * 60_000;
const DEFAULT_MAX_PER_NIGHT = 2000;
const DEFAULT_PER_TICK = 50;
const MAX_PER_TICK = 200;
const DEFAULT_INTER_SYMBOL_DELAY_MS = 150;
/** Matches the enrichment-cascade fundamentals TTL semantics (6h default). */
const DEFAULT_FRESH_TTL_MS = 6 * 60 * 60_000;

const CENTRAL_TIME_ZONE = "America/Chicago";

/**
 * Durable fundamentals fields the backfill fills. A symbol counts as "fresh"
 * when any of these was written inside the freshness TTL — one Yahoo
 * quoteSummary call refreshes all of them together.
 */
export const BACKFILL_CORE_FIELDS = [
  "peRatio",
  "eps",
  "marketCap",
  "dividendYield",
  "pbRatio",
  "shortPercentOfFloat",
  "beta",
  "debtToEquity",
  "epsGrowth",
  "fcfYield",
  "targetMean",
  "revenueGrowth",
  "daysToEarnings",
  "institutionOwnershipPct"
] as const;

/** Owner/env gate, default ON; "off"/"0"/"false"/"no" disables the lane. */
export function fundamentalsBackfillEnabled(raw: string | undefined = process.env.FUNDAMENTALS_BACKFILL_ENABLED): boolean {
  const v = String(raw ?? "").trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(v);
}

function envNumber(name: string, fallback: number, min = 0, max = Number.POSITIVE_INFINITY): number {
  const v = Number(process.env[name]);
  if (!Number.isFinite(v) || v < min) return fallback;
  return Math.min(v, max);
}

export function fundamentalsBackfillMaxPerNight(): number {
  return Math.floor(envNumber("FUNDAMENTALS_BACKFILL_MAX_PER_NIGHT", DEFAULT_MAX_PER_NIGHT, 1));
}

export function fundamentalsBackfillPerTick(): number {
  return Math.floor(envNumber("FUNDAMENTALS_BACKFILL_PER_TICK", DEFAULT_PER_TICK, 1, MAX_PER_TICK));
}

export function fundamentalsBackfillFreshTtlMs(): number {
  return Math.floor(envNumber("FUNDAMENTALS_BACKFILL_FRESH_TTL_MS", DEFAULT_FRESH_TTL_MS, 0));
}

export function fundamentalsBackfillInterSymbolDelayMs(): number {
  return Math.floor(envNumber("FUNDAMENTALS_BACKFILL_INTER_SYMBOL_DELAY_MS", DEFAULT_INTER_SYMBOL_DELAY_MS, 0, 60_000));
}

function failureBackoffMs(): number {
  return Math.floor(envNumber("FUNDAMENTALS_BACKFILL_FAILURE_BACKOFF_MS", DEFAULT_FAILURE_BACKOFF_MS, 0));
}

export function fundamentalsBackfillWindowHours(): { start: number; end: number } {
  return {
    start: Math.floor(envNumber("FUNDAMENTALS_BACKFILL_WINDOW_START_HOUR", 20, 0, 23)),
    end: Math.floor(envNumber("FUNDAMENTALS_BACKFILL_WINDOW_END_HOUR", 8, 0, 23))
  };
}

/** CT local hour (0-23) and calendar date of a UTC instant. */
export function centralTimeParts(now: number): { hour: number; minute: number; date: string } {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: CENTRAL_TIME_ZONE,
    hour: "numeric",
    hour12: false,
    minute: "numeric",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(now)).map((p) => [p.type, p.value]));
  const rawHour = Number(parts.hour);
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(parts.minute);
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  return { hour: Number.isFinite(hour) ? hour : 0, minute: Number.isFinite(minute) ? minute : 0, date };
}

/** True when `now` falls inside the CT off-peak window (wrapping overnight window). */
export function isFundamentalsBackfillWindow(now: number): boolean {
  const { start, end } = fundamentalsBackfillWindowHours();
  const { hour } = centralTimeParts(now);
  if (start === end) return true; // degenerate config: always in-window
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

/**
 * The CT calendar date whose evening window this instant belongs to. Morning-side
 * runs (00:00-endHour) belong to the PREVIOUS date's night so one window shares
 * one cap and one cursor.
 */
export function fundamentalsBackfillNightKey(now: number): string {
  const { hour } = centralTimeParts(now);
  const morningSide = hour < fundamentalsBackfillWindowHours().end;
  return centralTimeParts(morningSide ? now - 12 * 60 * 60_000 : now).date;
}

/** True when the lane may run now: enabled, in-window, not in failure backoff. */
export function isFundamentalsBackfillDue(now: number): boolean {
  if (!fundamentalsBackfillEnabled()) return false;
  if (!isFundamentalsBackfillWindow(now)) return false;
  const lastFailure = getInternalSetting<number>(FAILURE_MS_SETTING);
  if (lastFailure && now - lastFailure < failureBackoffMs()) return false;
  return true;
}

/** Record a lane-level failure (also the wrapper's catch handler) for backoff. */
export function noteFundamentalsBackfillFailure(now: number): void {
  setInternalSetting(FAILURE_MS_SETTING, now);
}

/** Fresh when any durable core fundamentals field was written inside the TTL. */
export function isSymbolFundamentalsFresh(
  rows: Record<string, SymbolFieldLatestRow> | undefined,
  now: number,
  ttlMs = fundamentalsBackfillFreshTtlMs()
): boolean {
  if (!rows) return false;
  if (ttlMs <= 0) return false;
  const cutoff = now - ttlMs;
  for (const field of BACKFILL_CORE_FIELDS) {
    const row = rows[field];
    if (!row) continue;
    const ts = Date.parse(row.fetchedAt);
    if (Number.isFinite(ts) && ts >= cutoff) return true;
  }
  return false;
}

export type FundamentalsBackfillSummary = {
  night: string;
  attempted: number;
  refreshed: number;
  skippedFresh: number;
  empty: number;
  cursor: number;
  attemptedTonight: number;
  universe: number;
  cap: number;
  completed: boolean;
};

type NightState = { night: string; cursor: number; attempted: number; complete: boolean };

/**
 * Read the current night's state, persisting the night rollover: the cap and
 * completion flag reset on a new night while the cursor PERSISTS so the next
 * night resumes where the previous one stopped.
 */
function readNightState(now: number): NightState {
  const currentNight = fundamentalsBackfillNightKey(now);
  const storedNight = getInternalSetting<string>(NIGHT_KEY_SETTING);
  if (storedNight !== currentNight) {
    setInternalSetting(NIGHT_KEY_SETTING, currentNight);
    setInternalSetting(ATTEMPTED_SETTING, 0);
    deleteInternalSetting(COMPLETE_SETTING);
    let cursor = getInternalSetting<number>(CURSOR_SETTING) ?? 0;
    if (!Number.isFinite(cursor) || cursor < 0) cursor = 0;
    return { night: currentNight, cursor, attempted: 0, complete: false };
  }
  let cursor = getInternalSetting<number>(CURSOR_SETTING) ?? 0;
  if (!Number.isFinite(cursor) || cursor < 0) cursor = 0;
  const attempted = getInternalSetting<number>(ATTEMPTED_SETTING) ?? 0;
  const complete = getInternalSetting<string>(COMPLETE_SETTING) === "1";
  return { night: currentNight, cursor, attempted, complete };
}

function delay(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

export type FundamentalsBackfillOptions = {
  /** Injected universe (defaults to the demand-first list). */
  symbols?: string[];
  /** Injected per-symbol fetch (defaults to the shared Yahoo quoteSummary path). */
  fetchSymbol?: (symbol: string) => Promise<Record<string, unknown>>;
};

/**
 * Advance the nightly rolling backfill by up to FUNDAMENTALS_BACKFILL_PER_TICK
 * symbols. Returns null when the lane is not due (disabled, outside the
 * off-peak window, in failure backoff, or the night's cap already satisfied).
 */
export async function runFundamentalsBackfill(
  now: number = Date.now(),
  options?: FundamentalsBackfillOptions
): Promise<FundamentalsBackfillSummary | null> {
  if (!isFundamentalsBackfillDue(now)) return null;

  const state = readNightState(now);
  if (state.complete) return null;

  const cap = fundamentalsBackfillMaxPerNight();
  const remainingCap = cap - state.attempted;
  if (remainingCap <= 0) {
    setInternalSetting(COMPLETE_SETTING, "1");
    return {
      night: state.night,
      attempted: 0,
      refreshed: 0,
      skippedFresh: 0,
      empty: 0,
      cursor: state.cursor,
      attemptedTonight: state.attempted,
      universe: 0,
      cap,
      completed: true
    };
  }

  const symbols = (
    options?.symbols?.length
      ? options.symbols
      : rankUniverseSymbols()
  )
    .map((s) => normalizeSymbol(s))
    .filter(Boolean)
    .filter((s, i, arr) => arr.indexOf(s) === i);
  let cursor = state.cursor;
  if (cursor >= symbols.length) cursor = 0;

  const perTick = Math.min(fundamentalsBackfillPerTick(), remainingCap);
  const batch = symbols.slice(cursor, cursor + perTick);
  if (batch.length === 0) {
    // Universe exhausted for this night.
    setInternalSetting(COMPLETE_SETTING, "1");
    setInternalSetting(CURSOR_SETTING, 0);
    return {
      night: state.night,
      attempted: 0,
      refreshed: 0,
      skippedFresh: 0,
      empty: 0,
      cursor: 0,
      attemptedTonight: state.attempted,
      universe: symbols.length,
      cap,
      completed: true
    };
  }

  const bySymbol = getSymbolFieldLatestBySymbol(batch);
  const fetchAt = new Date(now).toISOString();
  const fetchSymbol = options?.fetchSymbol ?? enrichYahooFinanceSymbol;
  let refreshed = 0;
  let skippedFresh = 0;
  let empty = 0;
  let fetchAttempts = 0;

  for (const symbol of batch) {
    if (isSymbolFundamentalsFresh(bySymbol[symbol], now)) {
      skippedFresh++;
      continue;
    }
    fetchAttempts++;
    try {
      const enrichment = await fetchSymbol(symbol);
      const fundamentalKeys = Object.keys(enrichment ?? {}).filter((k) =>
        (BACKFILL_CORE_FIELDS as readonly string[]).includes(k)
      );
      if (enrichment && fundamentalKeys.length > 0) {
        const records = recordsFromEnrichmentMap({ [symbol]: enrichment }, fetchAt);
        await upsertSymbolFieldLatestAsync(records);
        refreshed++;
      } else {
        // Empty Yahoo row: never write, never negative-cache (cascade rule).
        empty++;
      }
    } catch (err) {
      // One bad symbol must not stall the rest of the night (sweep convention).
      console.error(`[fundamentals-backfill] ${symbol}:`, err instanceof Error ? err.message : err);
      empty++;
    }
    await delay(fundamentalsBackfillInterSymbolDelayMs());
  }

  cursor += batch.length;
  const attemptedTonight = state.attempted + fetchAttempts;
  setInternalSetting(CURSOR_SETTING, cursor);
  setInternalSetting(ATTEMPTED_SETTING, attemptedTonight);
  const universeExhausted = cursor >= symbols.length;
  const capReached = attemptedTonight >= cap;
  const completed = universeExhausted || capReached;
  if (universeExhausted) setInternalSetting(CURSOR_SETTING, 0);
  if (completed) setInternalSetting(COMPLETE_SETTING, "1");

  const summary: FundamentalsBackfillSummary = {
    night: state.night,
    attempted: batch.length,
    refreshed,
    skippedFresh,
    empty,
    cursor: universeExhausted ? 0 : cursor,
    attemptedTonight,
    universe: symbols.length,
    cap,
    completed
  };
  try {
    audit("fundamentals_backfill", { ...summary });
  } catch {
    // Observability must never break the lane.
  }
  return summary;
}

/** Universe walk order: the same demand-first list the SEC companyfacts sweep uses. */
function rankUniverseSymbols(): string[] {
  try {
    return rankDemandFirstSymbols().map((s) => normalizeSymbol(s)).filter(Boolean);
  } catch {
    return [];
  }
}

let backfillInFlight: Promise<FundamentalsBackfillSummary | null> | null = null;

/** Scheduler hook: single-flight; resumes the rolling backfill across ticks. */
export async function runFundamentalsBackfillIfDue(
  now: number = Date.now()
): Promise<FundamentalsBackfillSummary | null> {
  if (!isFundamentalsBackfillDue(now)) return null;
  if (backfillInFlight) return backfillInFlight;
  backfillInFlight = runFundamentalsBackfill(now)
    .catch((err) => {
      console.error("[fundamentals-backfill] run error:", err);
      noteFundamentalsBackfillFailure(now);
      return null;
    })
    .finally(() => {
      backfillInFlight = null;
    });
  return backfillInFlight;
}

/** Test helper: reset all persisted backfill state. */
export function resetFundamentalsBackfillStateForTests(): void {
  deleteInternalSetting(NIGHT_KEY_SETTING);
  deleteInternalSetting(CURSOR_SETTING);
  deleteInternalSetting(ATTEMPTED_SETTING);
  deleteInternalSetting(COMPLETE_SETTING);
  deleteInternalSetting(FAILURE_MS_SETTING);
  backfillInFlight = null;
}
