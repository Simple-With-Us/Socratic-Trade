// Overnight liquidity gauge + size-cap decision for the overnight session (23/5 schedule).
//
// Why this exists: since the exchanges went 23/5 (Dec 6, 2026), automated runs may place
// orders in the overnight session (21:00–04:00 ET) — but that tape is dramatically thinner
// than the day session.  Observed fleet-wide, overnight volume runs at roughly 1% of average
// daily volume (even Nvidia, the deepest name, reached only about 2% of its daytime average),
// so an order sized sensibly against daily volume (see maxOrderPctOfAdv in policy.ts) can be
// an outsized share of everything that trades overnight in that name.  This module is the
// overnight counterpart of that ADV gauge: the observed overnight liquidity of a symbol, and
// the pure cap decision the policy gate applies to opening orders tagged all_day_hours.
//
// Gauge definition (methodology, deliberately fixed — the TUNABLE is the cap % in policy):
// the mean share volume across the trailing OVERNIGHT_LIQUIDITY_LOOKBACK_SESSIONS completed
// overnight sessions, from Alpaca intraday bars (the app's configured feed, via
// fetchIntradayBars).  A session belongs to its TRADE DATE (21:00 ET rollover, see
// market-hours.ts): the evening leg (21:00–24:00 ET) counts toward the next calendar day,
// the after-midnight leg (00:00–04:00 ET) toward the same day.  Only completed sessions
// count (a session is complete at its 04:00 ET close), sessions with no observed bars count
// as zero volume (the name did not trade overnight — that IS the observation), and a fetch
// that returns no bars at all yields NO gauge (undefined), never a fabricated number.
//
// Missing-data posture (policy gate): the quote-staleness gate's quote_age_unknown precedent —
// when a gate is ON and its observation is missing, the opening is BLOCKED with a named
// reason.  An overnight order is never silently sized off daytime volume.

import { fetchIntradayBars, type IntradayBar } from "./market-realtime";
import { isTradingDay } from "./market-hours";
import { normalizeSymbol } from "./money";
import type { MarketHours } from "./types";

/** Trailing completed overnight sessions averaged into the gauge.  A full trading week:
 *  long enough to smooth a single-session spike, short enough to track a name whose
 *  overnight tape is genuinely building.  Methodology, not a risk knob — the cap % the
 *  owner sets in Guardrails (maxOrderPctOfOvernightVolume) is the tunable. */
export const OVERNIGHT_LIQUIDITY_LOOKBACK_SESSIONS = 5;

/** How far back the bars fetch reaches: comfortably past 5 trading sessions across
 *  weekends and holiday clusters. */
const OVERNIGHT_LIQUIDITY_FETCH_WINDOW_DAYS = 10;

const GAUGE_CACHE_TTL_MS = 15 * 60_000;
const GAUGE_FAILURE_CACHE_TTL_MS = 60_000;

export interface OvernightLiquidityGauge {
  /** Mean share volume per completed overnight session across the lookback window. */
  meanSharesPerSession: number;
  /** Completed overnight sessions in the window (absent sessions counted as zero). */
  sessionsCounted: number;
  /** Trade date (ET, YYYY-MM-DD) of the most recent completed session in the window. */
  lastSessionTradeDate: string;
}

// ── ET calendar helpers (wall-clock via Intl, the market-hours.ts convention) ─────────────

interface EtDateParts {
  year: number;
  month: number;
  day: number;
}

function etParts(ms: number): EtDateParts & { hour: number; minute: number } {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  return {
    year: parseInt(parts.year, 10),
    month: parseInt(parts.month, 10),
    day: parseInt(parts.day, 10),
    hour: parseInt(parts.hour === "24" ? "0" : parts.hour, 10),
    minute: parseInt(parts.minute, 10)
  };
}

function addEtCalendarDays(parts: EtDateParts, days: number): EtDateParts {
  const d = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function etDateKey(parts: EtDateParts): string {
  return `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

/** UTC offset (ms) of America/New_York at instant `ms`: ET wall time reinterpreted as UTC, minus the instant. */
function etOffsetMs(ms: number): number {
  const p = etParts(ms);
  const wallAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return wallAsUtc - Math.floor(ms / 60_000) * 60_000;
}

/** The UTC instant of an ET wall-clock time (04:00 ET session close is the only use). */
function etWallClockToUtcMs(parts: EtDateParts, hour: number, minute: number): number {
  const guess = Date.UTC(parts.year, parts.month - 1, parts.day, hour, minute);
  let utc = guess - etOffsetMs(guess);
  const refined = guess - etOffsetMs(utc);
  if (refined !== utc) utc = refined;
  return utc;
}

/** The overnight session TRADE DATE a bar timestamp belongs to, or null when the bar is
 *  outside the overnight window (21:00–04:00 ET).  Mirrors currentMarketSession's legs:
 *  21:00–24:00 ET belongs to the NEXT calendar day's trade date; 00:00–04:00 ET to the
 *  same calendar day's. */
export function overnightSessionTradeDate(barMs: number): string | null {
  const p = etParts(barMs);
  if (p.hour >= 21) return etDateKey(addEtCalendarDays(p, 1));
  if (p.hour < 4) return etDateKey(p);
  return null;
}

/** The most recent `count` overnight sessions that have fully completed by `nowMs`:
 *  trade dates that are trading days whose 04:00 ET close has passed, newest first. */
function completedOvernightSessions(nowMs: number, count: number): EtDateParts[] {
  const nowParts = etParts(nowMs);
  // Trade date of the session `now` falls in (or the day session now belongs to): the
  // 21:00 ET rollover means an evening `now` already belongs to tomorrow's trade date.
  let cursor: EtDateParts = nowParts.hour >= 21 ? addEtCalendarDays(nowParts, 1) : nowParts;
  const sessions: EtDateParts[] = [];
  for (let walked = 0; walked < 14 && sessions.length < count; walked++) {
    const closeMs = etWallClockToUtcMs(cursor, 4, 0);
    const noonMs = etWallClockToUtcMs(cursor, 12, 0);
    if (closeMs <= nowMs && isTradingDay(new Date(noonMs))) {
      sessions.push(cursor);
    }
    cursor = addEtCalendarDays(cursor, -1);
  }
  return sessions;
}

/**
 * Summarize observed overnight liquidity from intraday bars.  Pure and total.
 * Returns undefined when the bars carry no observation at all (empty series) — the caller
 * treats that as missing data.  A name whose bars exist but never print overnight returns a
 * real gauge of zero: observed overnight volume is zero, which is information, not absence.
 */
export function summarizeObservedOvernightVolume(
  bars: Array<Pick<IntradayBar, "t" | "v">>,
  now: Date,
  lookbackSessions: number = OVERNIGHT_LIQUIDITY_LOOKBACK_SESSIONS
): OvernightLiquidityGauge | undefined {
  if (!Array.isArray(bars) || bars.length === 0) return undefined;
  const sessions = completedOvernightSessions(now.getTime(), lookbackSessions);
  if (sessions.length === 0) return undefined;
  const wanted = new Set(sessions.map(etDateKey));
  const perSession = new Map<string, number>();
  for (const bar of bars) {
    if (typeof bar?.v !== "number" || !Number.isFinite(bar.v) || bar.v < 0) continue;
    const t = Date.parse(bar.t);
    if (!Number.isFinite(t)) continue;
    const tradeDate = overnightSessionTradeDate(t);
    if (tradeDate === null || !wanted.has(tradeDate)) continue;
    perSession.set(tradeDate, (perSession.get(tradeDate) ?? 0) + bar.v);
  }
  const total = sessions.reduce((sum, s) => sum + (perSession.get(etDateKey(s)) ?? 0), 0);
  return {
    meanSharesPerSession: total / sessions.length,
    sessionsCounted: sessions.length,
    lastSessionTradeDate: etDateKey(sessions[0])
  };
}

// ── Cap decision (pure — the policy gate's overnight block is a thin shell over this) ────

export interface OvernightLiquidityCapInput {
  /** The account's overnightLiquidityCapEnabled policy toggle. */
  enabled: boolean;
  /** The account's maxOrderPctOfOvernightVolume policy value (% of observed overnight $-volume).
   *  Null/absent = no value in force (never set, or explicitly cleared) — blocks below. */
  pct?: number | null;
  isOpening: boolean;
  marketHours: MarketHours;
  estimatedNotional: number;
  /** Observed overnight $-volume for the symbol: gauge mean shares × current price.
   *  Undefined when no gauge or no usable price exists — missing data, handled below. */
  gaugeDollarVolume?: number;
  symbol: string;
}

export type OvernightLiquidityCapVerdict =
  | { verdict: "not_applicable" }
  | { verdict: "pass"; capNotional: number; gaugeDollarVolume: number }
  | { verdict: "block"; reason: string; capNotional?: number; gaugeDollarVolume?: number };

/**
 * The overnight size-cap decision.  Applicability is deliberately narrow and checked first,
 * in this order, so every other lane stays byte-identical:
 *   1. toggle off → not applicable (the shipped state; overnight sizing behaves as today);
 *   2. order not tagged all_day_hours → not applicable (core/pre/post orders never capped here);
 *   3. not an opening → not applicable (risk-reducing exits are never capped, like every
 *      sibling exposure cap);
 * then, with the guardrail live: an unset cap value blocks (named misconfiguration), a
 * missing gauge blocks (quote_age_unknown precedent — never sized off daytime volume), an
 * order above pct% of the observed overnight $-volume blocks with the numbers named, and
 * anything at or under the cap passes.
 */
export function evaluateOvernightLiquidityCap(input: OvernightLiquidityCapInput): OvernightLiquidityCapVerdict {
  if (!input.enabled) return { verdict: "not_applicable" };
  if (input.marketHours !== "all_day_hours") return { verdict: "not_applicable" };
  if (!input.isOpening) return { verdict: "not_applicable" };

  const pct = input.pct;
  if (pct == null || !Number.isFinite(pct) || pct <= 0) {
    return {
      verdict: "block",
      reason:
        `overnight_liquidity_cap_unset: the overnight liquidity cap is on for this account but no cap value is set ` +
        `(Guardrails → Max overnight order vs overnight volume).  Overnight opening orders are blocked until a value is set.`
    };
  }
  if (input.gaugeDollarVolume == null || !Number.isFinite(input.gaugeDollarVolume)) {
    return {
      verdict: "block",
      reason:
        `overnight_liquidity_unknown: ${input.symbol} has no observed overnight liquidity reading, so an overnight ` +
        `order cannot be checked against the ${pct}% cap.  The overnight liquidity gate is blocking this opening — ` +
        `an overnight order is never sized off daytime volume.`
    };
  }
  const capNotional = (pct / 100) * input.gaugeDollarVolume;
  if (input.estimatedNotional > capNotional) {
    return {
      verdict: "block",
      reason:
        `Order of $${input.estimatedNotional.toFixed(2)} exceeds ${pct}% of ${input.symbol}'s ~$${Math.round(input.gaugeDollarVolume).toLocaleString("en-US")} ` +
        `observed overnight $-volume (overnight liquidity cap $${capNotional.toFixed(2)}) — the overnight session runs far thinner than the day session.`,
      capNotional,
      gaugeDollarVolume: input.gaugeDollarVolume
    };
  }
  return { verdict: "pass", capNotional, gaugeDollarVolume: input.gaugeDollarVolume };
}

// ── Loader (bars fetch + short cache) ─────────────────────────────────────────────────────

interface GaugeCacheEntry {
  gauge: OvernightLiquidityGauge | undefined;
  expiresAt: number;
}

// Pinned on globalThis so separate Next.js bundle copies share one cache and cannot
// each re-derive the gauge from bars on their own schedule.
declare global {
  var __stOvernightLiquidityGaugeCache: Map<string, GaugeCacheEntry> | undefined;
}
const gaugeCache = (globalThis.__stOvernightLiquidityGaugeCache ??= new Map<string, GaugeCacheEntry>());

/** Test seam: drop the loader cache between cases. */
export function clearOvernightLiquidityCache(): void {
  gaugeCache.clear();
}

/**
 * Load the observed overnight liquidity gauge for a symbol from Alpaca intraday bars
 * (hourly bars across the trailing fetch window, the app's configured feed).  Cached for
 * 15 minutes per symbol and user scope so a run evaluating many proposals fetches once; a failed fetch is
 * cached only briefly and yields undefined (missing data — the gate decides what that means;
 * this loader never fabricates a gauge).
 */
export async function loadOvernightLiquidityGauge(
  symbol: string,
  userId?: string,
  now: Date = new Date()
): Promise<OvernightLiquidityGauge | undefined> {
  const normalized = normalizeSymbol(symbol);
  if (!normalized) return undefined;
  // The bars fetch is credential-scoped by userId, and different users can hold different
  // Alpaca data subscriptions (iex vs sip observe different overnight volume), so the cache
  // key carries the user scope: one user's gauge — or cached failure — is never served to another.
  const cacheKey = `${userId ?? "default"}:${normalized}`;
  // Prune expired entries in a bounded rotating batch per load, so the
  // process-global cache cannot accumulate stale gauges and failures
  // indefinitely in long-running workers, without scanning the whole cache
  // on every lookup.
  const nowMs = now.getTime();
  const entriesToCheck = Math.min(gaugeCache.size, 16);
  const cacheIterator = gaugeCache.entries();
  for (let i = 0; i < entriesToCheck; i++) {
    const next = cacheIterator.next();
    if (next.done) break;
    const [key, entry] = next.value;
    gaugeCache.delete(key);
    if (entry.expiresAt > nowMs) gaugeCache.set(key, entry);
  }
  const cached = gaugeCache.get(cacheKey);
  if (cached && cached.expiresAt > now.getTime()) return cached.gauge;

  const start = new Date(now.getTime() - OVERNIGHT_LIQUIDITY_FETCH_WINDOW_DAYS * 24 * 60 * 60_000);
  const result = await fetchIntradayBars(normalized, start.toISOString(), now.toISOString(), "1Hour", userId);
  if (result.kind !== "ok") {
    gaugeCache.set(cacheKey, { gauge: undefined, expiresAt: now.getTime() + GAUGE_FAILURE_CACHE_TTL_MS });
    return undefined;
  }
  const gauge = summarizeObservedOvernightVolume(result.bars, now);
  gaugeCache.set(cacheKey, { gauge, expiresAt: now.getTime() + GAUGE_CACHE_TTL_MS });
  return gauge;
}

/**
 * Build the PolicyContext.overnightLiquidity value for one proposal.  Returns undefined —
 * and performs NO fetch — while the account's guardrail toggle is off, so wiring this into
 * every gate call site is behavior-identical until an owner turns the cap on.  With the
 * toggle on, returns a record whose symbol entry is present only when a gauge was actually
 * observed; a missing entry is the gate's missing-data case, never a silent pass.
 */
export async function overnightLiquidityContextFor(
  policy: { overnightLiquidityCapEnabled?: boolean },
  symbol: string,
  userId?: string,
  now: Date = new Date()
): Promise<Record<string, OvernightLiquidityGauge> | undefined> {
  if (!policy.overnightLiquidityCapEnabled) return undefined;
  const normalized = normalizeSymbol(symbol);
  if (!normalized) return {};
  const gauge = await loadOvernightLiquidityGauge(normalized, userId, now);
  return gauge ? { [normalized]: gauge } : {};
}
