// Market enrichment: fundamentals (P/E) + analyst-consensus sentiment layered on top of
// the NASDAQ screener scan.
//
// Fundamentals come from a COLLECTION of providers (first non-null wins per field), e.g.:
//   Finnhub, Tiingo, ROIC.ai, SEC XBRL, Yahoo Finance, Nasdaq, SimFin, Wisesheets, …
// Congress.Trade fundamentals/analyst read-back is opt-in only (default OFF).
//
// Owner 2026-08-04: FMP, QuiverQuant, and Unusual Whales are NEVER called from this app.
// Congressional disclosures/analytics come from Congress.Trade; fundamentals do not default there.
//
// A quota-scarce RapidAPI-hosted FAILOVER tier (Mboum Finance, YH Finance 15, Alpha Vantage's
// RapidAPI transport) is registered AFTER Yahoo Finance, gated on RAPIDAPI_KEY — see the doc
// comment on SteadyApiEnrichmentProvider / AlphaVantageRapidApiEnrichmentProvider below and
// rapidapi-quota.ts for the persisted daily-budget mechanism that keeps it safe.

import { dataSourceFetch, resolveDataSourceProxy } from "./data-source-fetch";
import { z } from "zod";
import { enrichmentPlanForDeadline } from "./gather-budget";
import { fromAlpacaSymbol, normalizeSymbol, toAlpacaSymbol } from "./money";
import { providerObservationIso, selectObservedQuotePrice } from "./quote-observation";
import {
  ALPACA_PAPER_DELAY_TOLERANCE_SEC,
  ALPACA_PAPER_DELAYED_FEED,
  ALPACA_PAPER_EXPECTED_DELAY_SEC,
  alpacaPaperFeedForAccount,
  alpacaSnapshotCacheIdentity,
  type AlpacaMarketDataFeed
} from "./alpaca-paper-quotes";
import {
  congressFundamentalsEnabled,
  getCongressTradeClient
} from "./api-clients/congress";
import type { FundamentalRow, AnalystRow } from "@jaywedgeworth22/congress-trading-shared";

export type AppAFundamentalRow = FundamentalRow & { source?: string | null };
export type AppAAnalystRow = AnalystRow & { source?: string | null };
import type { EnrichmentSources } from "./types";

import {
  audit,
  getActiveConnectedAccount,
  getConnectedAccount,
  hasDataPoolConsent,
  resolveAlpacaMarketData,
  resolveAlphaVantageKeyPool,
  resolveApiKeyWithSource,
  type ApiKeySource
} from "./db";
import { logApiHealth, getServiceHealthSummaries, HEALTH_REASON_CONSECUTIVE_FAILURES } from "./db-health";
import { apiCircuitBreakerDisabled, apiCircuitBreakerShouldSkip, CircuitOpenError, isPaidQuoteBreakerCooling, isPaidQuoteProvider, observePaidQuoteStatus, quoteRetryAfterCapMs, tripApiCircuitBreakerLane } from "./api-circuit-breaker";
import { isAbortOrTimeoutError, isCallerSignalAborted, isIdempotentRequest, isTransientNetworkError, jitteredBackoffMs, retryAfterDelayMs } from "./network-errors";
import { cancelResponseBody, detachErrorResponse } from "./response-body";
import { expiresAtRespectingMarketClose } from "./market-hours";
import { recordProviderCall } from "./usage-monitor-push";
import { robinhoodMcpDataEnabled } from "./robinhood";
import { RobinhoodOptionsEnrichmentProvider } from "./robinhood-options";
import {
  AlpacaOptionsEnrichmentProvider,
  CboeOptionsEnrichmentProvider,
  TradierOptionsEnrichmentProvider,
  keylessOptionsEnrichmentEnabled,
  resolveTradierOptionsCredential
} from "./keyless-options-enrichment";
import { resolveQuiverApiKey } from "./quiver-provider";
import {
  clearFilingApiKeyRejected,
  isFilingApiAuthStatus,
  isFilingApiKeyRejected,
  markFilingApiKeyRejected,
  shouldUseFilingApiKey
} from "./filingapi-auth";
import { NasdaqCalendarEnrichmentProvider } from "./nasdaq-calendar-provider";
import { WisesheetsEnrichmentProvider, resolveWisesheetsApiKey } from "./wisesheets-provider";
import { SimFinEnrichmentProvider, resolveSimFinApiKey } from "./simfin-provider";
import { MarketauxEnrichmentProvider } from "./marketaux-provider";
import { scoreHeadlineRelevance } from "./news-relevance";
import { resolveSourceBool, resolveSourceNumber } from "./source-settings";
import { getStreamedHeadlines } from "./streams/news-store";
import { BROWSER_UA, politeFetchText, runRateLimited, secUserAgent } from "./web-sources/http";
import { loadTickerCikMap } from "./web-sources/sec8k";
import { readCompanyFactsCache } from "./web-sources/sec-facts";
import { padCik } from "./web-sources/sec-filings";
import { readProviderFieldCacheForSymbol, writeProviderFieldCache } from "./provider-field-cache";
import { withProviderLimit, admitProviderRequests, refundProviderRequests, resetProviderQuotaState, scrubProviderErrorText, scrubProviderErrorTextForPool, appendErrorCause } from "./provider-rate-limit";
import type { YahooSessionCreds } from "./yahoo-session";
import { clearYahooSessionCredsCache, getYahooSessionCreds, YAHOO_SESSION_UA } from "./yahoo-session";
import { AlphaVantageKeyPool, getPoolForKeys, isAlphaVantageDailyCapMessage, millisUntilNextAlphaVantageDailyReset, tryReserveAlphaVantageCalls, refundAlphaVantageCalls, alphaVantageDailyCallBudget } from "./alpha-vantage-key-pool";
import { tryReserveRapidApiCalls, refundRapidApiCalls, type RapidApiProviderKey } from "./rapidapi-quota";
import {
  arbitrateFieldObservation,
  dedupeUpstreamFamilies,
  type FieldObservation,
  type FieldObservationCandidate,
  type ProviderFailureReceipt,
  type UpstreamFamilyCandidate
} from "./evidence-facts";
import {
  AV_RAPIDAPI_OVERVIEW_CORE_FIELDS,
  COVERAGE_OPTIONS_METRICS_FIELDS,
  WAVE_B_GAP_FIELDS,
  paidProviderHasUsefulWaveBGap,
  scarceProviderHasUsefulGap
} from "./enrichment-coverage";

// ── Enrichment cache scoping (mirrors src/lib/history.ts) ─────────────────────
// Data fetched with a user's own stored key is scoped to that user (private) or
// shared into the reciprocal data pool (pool) when they consent.  Data from an
// operator/env key or a free source is globally shared (shared), preserving the
// original behaviour and benefiting all users without consent implications.

type CacheScope = "shared" | "private" | "pool";

function cacheScopeForKeySource(source: ApiKeySource, userId: string | undefined): CacheScope {
  if (source !== "user") return "shared";
  if (shareUserKeyedEnrichment()) return "shared";
  if (hasDataPoolConsent(userId ?? "local")) return "pool";
  return "private";
}

function shareUserKeyedEnrichment(): boolean {
  const value = (process.env.MARKET_DATA_SHARE_USER_KEYED_HISTORY ?? "off").trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

// ── News-relevance gating knobs (source-settings-catalog.ts, group "enrichment") ───────────────
// Shared by every provider below that either carries its own native relevance score (Alpha
// Vantage relevance_score, Marketaux match_score — see marketaux-provider.ts) or falls back to
// news-relevance.ts's headline-text rubric (Finnhub company-news; the Alpaca/Benzinga stream in
// streams/alpaca-news-stream.ts). Default ON — see NEWS_RELEVANCE_FILTER's catalog description
// for the off-switch contract.
function newsRelevanceFilterEnabled(): boolean {
  return resolveSourceBool("NEWS_RELEVANCE_FILTER");
}

function newsRelevanceMinScore(): number {
  return resolveSourceNumber("NEWS_RELEVANCE_MIN_SCORE");
}

function enrichmentCacheKey(prefix: string, symbol: string, scope: CacheScope, userId: string | undefined): string {
  if (scope === "private") return `user:${userId ?? "local"}:${prefix}:${symbol}`;
  if (scope === "pool") return `pool:${prefix}:${symbol}`;
  return `${prefix}:${symbol}`;
}

/** Read a cached enrichment entry respecting private → pool (if consented) → shared order. */
function readEnrichmentCache(
  prefix: string,
  symbol: string,
  userId: string | undefined,
  consented: boolean,
  now: number
): { expiresAt: number; data: SymbolEnrichment } | undefined {
  const privateHit = cache.get(enrichmentCacheKey(prefix, symbol, "private", userId));
  if (privateHit && privateHit.expiresAt > now) return privateHit;
  if (consented) {
    const poolHit = cache.get(enrichmentCacheKey(prefix, symbol, "pool", userId));
    if (poolHit && poolHit.expiresAt > now) return poolHit;
  }
  const sharedHit = cache.get(enrichmentCacheKey(prefix, symbol, "shared", userId));
  if (sharedHit && sharedHit.expiresAt > now) return sharedHit;
  return undefined;
}

/** Write a cached enrichment entry under the correct scope key. */
function writeEnrichmentCache(
  prefix: string,
  symbol: string,
  scope: CacheScope,
  userId: string | undefined,
  data: SymbolEnrichment,
  expiresAt: number
): void {
  cache.set(enrichmentCacheKey(prefix, symbol, scope, userId), { expiresAt, data });
}

// Per-source analyst breakdown so the Rating column can blend across providers and
// the tooltip can show each provider's individual read.
export interface AnalystRatingDetail {
  score: number;   // 0–100 (Strong Buy = 100 … Strong Sell = 0)
  label: string;   // Strong Buy / Buy / Hold / Sell / Strong Sell
  counts?: { strongBuy: number; buy: number; hold: number; sell: number; strongSell: number };
  mean?: number;   // analyst mean (1–5) when the source reports one instead of counts
  /** Canonical upstream source family, so re-published consensus is blended once. */
  upstreamFamily?: string;
}

export interface SymbolEnrichment {
  price?: number;
  bid?: number;
  ask?: number;
  bidSize?: number;
  askSize?: number;
  intradayChangePct?: number;
  netChange?: number;
  prevClose?: number;
  open?: number;
  high?: number;
  low?: number;
  vwap?: number;        // session volume-weighted average price (Alpaca dailyBar.vw)
  asOf?: string;
  /**
   * Set only when this price came from Alpaca's delayed paper tape.
   * A fallback price leaves it unset so the UI does not claim that print
   * is the 15-minute tape.
   */
  priceDelayLabel?: "15-min delayed";
  /**
   * Documented publication delay of the tape this enrichment came from, in
   * seconds (Alpaca PAPER `delayed_sip` ≈ 900s).
   *
   * When set, consumers MUST evaluate the observation with the DELAYED-TAPE
   * rules (`alpaca-paper-quotes.ts`): the expected delay is the venue, not
   * staleness, but lag beyond `expectedDelaySec + delayToleranceSec` is still
   * excess delay and fails closed.  Without this flag a ~900s-old `asOf` is
   * treated as a realtime-stale quote.
   */
  expectedDelaySec?: number;
  /** Tolerance (seconds) on top of `expectedDelaySec` before lag counts as excess. */
  delayToleranceSec?: number;
  /**
   * True when this enrichment came from the ACTIVE execution venue's own tape
   * (the connected Alpaca PAPER account's `delayed_sip` feed).  Consumers age
   * the snapshot by its retrieval time instead of the delayed trade print.
   */
  venuePriceAuthoritative?: boolean;
  /**
   * Wall-clock ISO when this enrichment was RETRIEVED.
   *
   * A delayed tape ages by retrieval time, not by the (expected ~900s old)
   * trade print, so the retrieval stamp has to travel with the enrichment.
   * Undefined for realtime providers — their observation time is the freshness
   * signal and must not be replaced by a fetch clock.
   */
  fetchedAt?: string;
  sentiment?: number;    // 0–100 news tone (50 = neutral). News-derived only.
  peRatio?: number;
  headlines?: string[];
  analystRating?: string;  // blended consensus label
  analystScore?: number;   // blended 0–100 analyst score
  sector?: string;
  industry?: string;
  volume?: number;
  /** Implied cap (e.g. SEC shares × live quote). */
  marketCap?: number;
  dividendYield?: number; // annual dividend yield %
  eps?: number;           // earnings per share (TTM)
  sharesOutstanding?: number;
  companyName?: string;
  pbRatio?: number;
  shortPercentOfFloat?: number;
  // A SECOND source's independent short-interest read (Massive/FINRA: short_interest ÷ free float),
  // carried alongside the primary (Yahoo-first) value ONLY so the cascade can flag a material
  // disagreement. NOT a first-wins sourced field — the winning shortPercentOfFloat is still chosen by
  // registration order via takeScalar. This carrier is deleted after the flag is computed and never
  // leaves the cascade (so it needs no MarketQuote / applyEnrichment wiring).
  shortPercentOfFloatSecondary?: number;
  // Set by the cascade when the primary and the second source's short interest disagree beyond the
  // threshold. Surfaced as an evidence bulletin (applyEnrichment in market.ts) rather than silently
  // trusting one source.
  shortInterestDisagreement?: string;
  beta?: number;
  fiftyTwoWeekHigh?: number;
  fiftyTwoWeekLow?: number;
  insiderSentiment?: number;
  fcfYield?: number;
  debtToEquity?: number;
  epsGrowth?: number;
  senateTrades?: number;
  // Trading days until the next scheduled earnings date (Yahoo calendarEvents). Undefined when
  // the API returns no future earnings date — never fabricated to 0 / a guess.
  daysToEarnings?: number;
  // % of shares held by institutions (Yahoo institutionOwnership / majorHoldersBreakdown), 0–100.
  institutionOwnershipPct?: number;
  // % of shares held by insiders (Yahoo majorHoldersBreakdown.heldPercentInsiders), 0–100. The
  // module rides the SAME quoteSummary call (zero additional API cost); recovered fetched-but-
  // dropped data (Dec 2026 cascade pass).
  insiderOwnershipPct?: number;
  // PEG ratio (Yahoo defaultKeyStatistics.pegRatio — trailing P/E over annual EPS growth).
  // Positive-only, mirroring peRatio/pbRatio: a zero/negative PEG is a "no usable value" sentinel.
  pegRatio?: number;
  // EV / EBITDA multiple (Yahoo defaultKeyStatistics.enterpriseToEbitda). Positive-only: a
  // negative EBITDA makes the multiple meaningless rather than "cheap".
  enterpriseToEbitda?: number;
  // Consensus EPS estimate for the symbol's NEXT scheduled report (Finnhub /calendar/earnings
  // `epsEstimate`; Alpha Vantage EARNINGS_CALENDAR `estimate` column). Both arrive on the
  // market-wide calendar pulls the cascade already makes daily for daysToEarnings — recovered
  // fetched-but-dropped data, zero additional requests.
  epsEstimateThisQ?: number;
  // Consensus revenue estimate for the same upcoming report (Finnhub /calendar/earnings
  // `revenueEstimate`; Alpha Vantage's calendar CSV carries no revenue column).
  revenueEstimateThisQ?: number;
  // EPS surprise for the most recently COMPLETED report inside the fetched calendar window:
  // (epsActual − epsEstimate) / |epsEstimate| × 100, rounded to 1dp. Undefined unless the row
  // carries BOTH values and a non-zero estimate — never fabricated from a partial row.
  epsSurpriseLastQ?: number;
  // Near-the-money implied volatility (%) from the opt-in Robinhood option-chain tier.
  nearTheMoneyIv?: number;
  // Put/call open-interest ratio around the money (opt-in Robinhood option-chain tier).
  putCallRatio?: number;
  // Numeric analyst price targets (from App A or a keyed provider that supplies them).
  targetMean?: number;
  targetHigh?: number;
  targetLow?: number;
  targetMedian?: number;
  returnOnEquity?: number;
  returnOnAssets?: number;
  revenueGrowth?: number;
  freeCashFlowYield?: number;
  grossProfitMargin?: number;
  congressTradesQuiver?: number;
  insiderTradesQuiver?: number;
  govContractsQuiver?: number;
  lobbyingQuiver?: number;
  patentsQuiver?: number;
  // Which provider supplied each scalar field (filled by the cascade).
  sources?: Partial<EnrichmentSources>;
  // Each provider's own analyst read, keyed by provider name (for the Rating tooltip).
  analystBySource?: Record<string, AnalystRatingDetail>;
  /** Per-field evidence receipts; scalar fields above remain the compatibility surface. */
  fieldObservations?: EnrichmentFieldObservations;
  /** Provider failures retained alongside successful fields instead of collapsed to empty output. */
  providerFailures?: Record<string, ProviderFailureReceipt>;
  // Per-field specific 'asOf' dates (e.g. from FMP fundamentals that carry their own 'date').
  fieldDates?: Partial<Record<keyof EnrichmentSources, string>>;
  /** Raw SEC-XBRL point-in-time revision facts behind debtToEquity/revenueGrowth (see
   *  parseCompanyFacts) — meta, never a scalar field. CascadingEnrichmentProvider.enrich's
   *  SEC-XBRL branch persists these via db-fundamentals.recordFundamentalRevision;
   *  recordsFromEnrichmentMap excludes this key from symbol_field_latest (see its META set). */
  revisions?: import("./db-fundamentals").FundamentalRevisionFact[];
}

export type EnrichmentSourcedField =
  | "price"
  | "bid"
  | "ask"
  | "bidSize"
  | "askSize"
  | "prevClose"
  | "open"
  | "high"
  | "low"
  | "netChange"
  | "intradayChangePct"
  | "vwap"
  | "asOf"
  | "sentiment"
  | "peRatio"
  | "analystRating"
  | "sector"
  | "industry"
  | "volume"
  | "marketCap"
  | "dividendYield"
  | "eps"
  | "companyName"
  | "pbRatio"
  | "shortPercentOfFloat"
  | "beta"
  | "fiftyTwoWeekHigh"
  | "fiftyTwoWeekLow"
  | "insiderSentiment"
  | "fcfYield"
  | "debtToEquity"
  | "sharesOutstanding"
  | "epsGrowth"
  | "senateTrades"
  | "daysToEarnings"
  | "institutionOwnershipPct"
  | "insiderOwnershipPct"
  | "pegRatio"
  | "enterpriseToEbitda"
  | "epsEstimateThisQ"
  | "revenueEstimateThisQ"
  | "epsSurpriseLastQ"
  | "nearTheMoneyIv"
  | "putCallRatio"
  | "targetMean"
  | "targetHigh"
  | "targetLow"
  | "targetMedian"
  | "returnOnEquity"
  | "returnOnAssets"
  | "revenueGrowth"
  | "freeCashFlowYield"
  | "grossProfitMargin"
  | "congressTradesQuiver"
  | "insiderTradesQuiver"
  | "govContractsQuiver"
  | "lobbyingQuiver"
  | "patentsQuiver"
  /** First-wins array of headline strings; stamped for store/UI provenance (not score-arbitrated). */
  | "headlines";

export type EnrichmentFieldObservations = Partial<
  Record<EnrichmentSourcedField, FieldObservation<unknown>>
>;

/** Per-run hint the cascade passes to paid providers when the short-circuit is on.
 *  `coveredFields[symbol]` is the set of `SymbolEnrichment` keys a free upstream
 *  (App A / congress.trade) already filled for that symbol. A provider may use it to
 *  skip the redundant SUB-calls that would only re-fetch already-covered fields —
 *  while still fetching everything else it uniquely supplies, so no field is lost. */
export interface EnrichmentContext {
  coveredFields?: Record<string, ReadonlySet<string>>;
  /** Per-symbol upstream provider of App A's analyst row (e.g. "fmp"/"finnhub"/
   *  "yahoo-finance"), so a provider only skips its OWN consensus sub-call when App A's
   *  analyst actually came from it — otherwise its independent vote must still be fetched
   *  and blended. Absent/unknown source → don't skip (treat as a distinct vote). */
  analystSource?: Record<string, string>;
  /** Strategy gather / interactive scan deadline.  Checked between enrichment waves
   *  and on paced paid fetches so an abandoned 8-minute gather stops starting
   *  Finnhub/RapidAPI work instead of finishing the queue behind a failed run. */
  signal?: AbortSignal;
  /** Epoch ms of the outer gather wall.  Cascade skips keyed/scarce waves when
   *  remaining time is below the internal budget (board 06df80cf leftover). */
  deadlineAt?: number;
}

function throwIfEnrichmentAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  throw new Error("Enrichment cancelled.");
}

function combineAbortSignals(local: AbortSignal, parent?: AbortSignal): AbortSignal {
  if (!parent) return local;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([local, parent]);
  if (parent.aborted) return parent;
  if (local.aborted) return local;
  const combined = new AbortController();
  const abort = () => combined.abort(local.aborted ? local.reason : parent.reason);
  local.addEventListener("abort", abort, { once: true });
  parent.addEventListener("abort", abort, { once: true });
  return combined.signal;
}

export interface MarketEnrichmentProvider {
  name: string;
  configured: boolean;
  enrich(symbols: string[], context?: EnrichmentContext): Promise<Record<string, SymbolEnrichment>>;
  /** Registered providers that supplied ≥1 field in the most recent enrich() run (cascade only). */
  activeSources?: string[];
  /** Cost classification for the optional short-circuit (default "free" when unset).
   *  "paid" providers receive a coverage hint so they can skip redundant sub-calls
   *  for symbols a free upstream (App A) already covered. */
  costTier?: "free" | "paid";
  /** Opt-in: this provider's quota is SCARCE enough that dispatching it against symbols a
   *  cheaper source already covered is self-defeating (e.g. YH Finance 15's real cap is 100
   *  requests per MONTH). Setting this — together with a non-empty `suppliesFields` — moves the
   *  provider out of the cascade's single concurrent wave into a SECOND wave that runs only after
   *  the free/cheap providers have resolved, and only over the symbols still missing at least one
   *  of the fields this provider can actually supply. See CascadingEnrichmentProvider.enrich and
   *  `scarceEnrichmentGateEnabled()`. Providers without this flag keep today's behavior exactly
   *  (dispatched concurrently over the full batch). */
  quotaScarce?: boolean;
  /** The `SymbolEnrichment` keys this provider is CAPABLE of supplying. Load-bearing only for a
   *  `quotaScarce` provider: the wave-two gate compares this against what wave one actually filled
   *  per symbol, so a scarce provider is never spent on a symbol where it could not add anything.
   *  Declaring it wider than reality only costs calls; declaring it NARROWER than reality can lose
   *  data (a field it uniquely supplies would never trigger a call) — so keep it in sync with the
   *  provider's parser. A `quotaScarce` provider with this unset/empty is treated as ungated (it
   *  stays in wave one) rather than silently never running. */
  suppliesFields?: readonly (keyof SymbolEnrichment)[];
  /** Credential lane this provider instance actually runs on ("user" | "env").
   *  When set, the circuit breaker only trips this provider when the health lane
   *  matching BOTH its service AND this key source is hard-stopped — so a dead
   *  env-key lane can't disable a healthy user-key provider for the same service
   *  (and vice-versa). Leave unset for keyless providers (Yahoo, etc.), which
   *  fall back to the all-lanes-for-this-service check. */
  healthKeySource?: ApiKeySource | null;
}

function flagEnabled(value: string | undefined): boolean {
  const v = (value ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}
/**
 * Tiingo news-drop mode — DEFAULT ON (Dec 2026 cascade pass, improvement report item 4): the
 * /tiingo/news endpoint 403s on the free key, so every news call burns a third of the 50/hr free
 * budget (up to ~150 req/hr of pure failures on a 30-symbol scan) for zero usable rows. There is
 * no tier detection on Tiingo — the deployment's one key per provider IS the free 50/hr key that
 * RATE_QUOTAS budgets for — so a genuinely-paid Tiingo key must opt back in explicitly with
 * TIINGO_DROP_NEWS=off (the flag keeps its original opt-out semantics). History-cascade Tiingo
 * usage (src/lib/history.ts) is a different endpoint family and is untouched by this mode.
 */
function tiingoDropNewsEnabled(): boolean {
  const raw = process.env.TIINGO_DROP_NEWS;
  if (raw === undefined || raw.trim() === "") return true; // default: drop news (free-key reality)
  return flagEnabled(raw);
}
/** Opt-in: skip a *paid* fundamentals provider's fetch for a symbol that App A
 *  (congress.trade) already FULLY covered (the complete fundamentals + analyst
 *  set), to eliminate the duplicate paid call. Default OFF — when off the cascade
 *  runs every provider as before. */
function enrichmentShortCircuitEnabled(): boolean {
  // Needs the fundamentals tier (it supplies the coverage hint), not just price reads.
  return flagEnabled(process.env.ENRICHMENT_SHORT_CIRCUIT_ENABLED) && congressFundamentalsEnabled();
}

/**
 * Per-symbol coverage gate for `quotaScarce` providers — DEFAULT ON, and scoped strictly to
 * providers that opt in via `quotaScarce` + `suppliesFields`. Today that is only the RapidAPI
 * failover tier (Mboum / YH Finance 15 / Alpha Vantage-RapidAPI / Insiders / TwelveData-RapidAPI),
 * which is new and currently spends a MONTHLY-backed quota on whichever symbols happen to be
 * cache-misses first with no regard for whether the free keyless Yahoo scrape already supplied
 * that exact data. Every pre-existing provider is unaffected (they never set the flag), so
 * defaulting this ON has no regression surface for them. Set
 * `ENRICHMENT_SCARCE_TIER_GATE_ENABLED=0` to restore the old all-providers-in-one-concurrent-wave
 * behavior for the scarce tier too.
 */
export function scarceEnrichmentGateEnabled(): boolean {
  const raw = process.env.ENRICHMENT_SCARCE_TIER_GATE_ENABLED;
  if (raw === undefined || raw.trim() === "") return true;
  return flagEnabled(raw);
}

/**
 * Free-first field-demand planner — DEFAULT ON.
 *
 * Wave A: free/keyless/broker-bundled providers (`costTier !== "paid"`) over the full batch.
 * Wave B: keyed non-scarce providers (`costTier === "paid"` means has an API key, not a
 *         paid Finnhub/All-In-One subscription) only for symbols that still have a coverage
 *         gap, with a `coveredFields` hint so they can skip redundant sub-calls.
 * Wave C: scarce RapidAPI failover (existing `quotaScarce` gate) for remaining field gaps.
 *
 * When a free-wave provider throws, it is retried once before the keyed wave so a transient
 * timeout/429 does not permanently suppress the keyless floor for that scan.
 *
 * Set `ENRICHMENT_FREE_FIRST_ENABLED=0` to restore the prior single concurrent non-scarce wave.
 */
export function freeFirstEnrichmentEnabled(): boolean {
  const raw = process.env.ENRICHMENT_FREE_FIRST_ENABLED;
  if (raw === undefined || raw.trim() === "") return true;
  return flagEnabled(raw);
}

// ── Analyst scoring helpers ───────────────────────────────────────────────────
// Map ratings onto a 0–100 scale so multiple sources can be averaged.

export function labelFromAnalystScore(score: number): string {
  if (score >= 85) return "Strong Buy";
  if (score >= 65) return "Buy";
  if (score >= 45) return "Hold";
  if (score >= 25) return "Sell";
  return "Strong Sell";
}

export function analystScoreFromCounts(c: {
  strongBuy: number;
  buy: number;
  hold: number;
  sell: number;
  strongSell: number;
}): number | undefined {
  const total = c.strongBuy + c.buy + c.hold + c.sell + c.strongSell;
  if (total <= 0) return undefined;
  return (c.strongBuy * 100 + c.buy * 75 + c.hold * 50 + c.sell * 25 + c.strongSell * 0) / total;
}

// Analyst mean: 1 = Strong Buy … 5 = Strong Sell.
export function analystScoreFromMean(mean: number): number {
  return Math.max(0, Math.min(100, ((5 - mean) / 4) * 100));
}

const DEFAULT_TTL_MS = 6 * 60 * 60_000; // fundamentals move slowly; cache 6h
const CONCURRENCY = 5;

/** 502/429/timeout must fail-open the rest of gather.  A 404 is a miss. */
export function isLatchingEnrichmentTransportError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /\b(429|500|502|503|504)\b/.test(msg) || /abort|timeout|fetch failed/i.test(msg);
}
const cache = new Map<string, { expiresAt: number; data: SymbolEnrichment }>();
const originalSet = cache.set.bind(cache);
/** Above this size the expired-entry sweep runs. */
const ENRICHMENT_CACHE_SOFT_LIMIT = 2000;
/**
 * HARD cap on the enrichment cache (ST-4643, audit F6).
 *
 * The expired-entry sweep alone never shrinks a window of LIVE 6h TTLs, so a multi-scope key
 * space (per user, per provider, per symbol) could grow the Map without bound.
 */
const ENRICHMENT_CACHE_HARD_LIMIT = 4000;
cache.set = function (key: string, value: { expiresAt: number; data: SymbolEnrichment }) {
  if (cache.size > ENRICHMENT_CACHE_SOFT_LIMIT) {
    const nowMs = Date.now();
    for (const [k, val] of cache.entries()) {
      if (val.expiresAt <= nowMs) {
        cache.delete(k);
      }
    }
    // Still over the hard cap: drop the LEAST RECENTLY REFRESHED entries.  Map insertion
    // order is NOT LRU — re-setting an existing key keeps its original position, so a hot
    // entry inserted long ago would be evicted while a cold recent one survived.  Every
    // entry carries the same 6h TTL, so the earliest `expiresAt` IS the least recently
    // refreshed entry.
    //
    // The excess is counted AFTER the pending insert: a NEW key grows the map by one, a
    // refresh of an existing key does not.  Counting before the insert left the map
    // settled one entry over the cap, and a refresh while over the cap evicted live
    // entries without the map growing at all.
    //
    // ONE linear pass, no full sort: this runs inside `cache.set` on the enrich hot path,
    // so a copy-and-sort of the whole map per insert is not acceptable.  The victim list
    // holds only the `excess` entries with the earliest expiry (usually ONE, because the map
    // grows by one entry per insert), so the per-entry cost stays O(1) amortized.
    const sizeAfterSet = cache.size + (cache.has(key) ? 0 : 1);
    if (sizeAfterSet > ENRICHMENT_CACHE_HARD_LIMIT) {
      const excess = sizeAfterSet - ENRICHMENT_CACHE_HARD_LIMIT;
      const victims: Array<{ key: string; expiresAt: number }> = [];
      for (const [k, val] of cache.entries()) {
        if (victims.length < excess) {
          victims.push({ key: k, expiresAt: val.expiresAt });
          victims.sort((a, b) => a.expiresAt - b.expiresAt);
          continue;
        }
        const worst = victims[victims.length - 1];
        if (worst && val.expiresAt < worst.expiresAt) {
          victims[victims.length - 1] = { key: k, expiresAt: val.expiresAt };
          victims.sort((a, b) => a.expiresAt - b.expiresAt);
        }
      }
      for (const victim of victims) cache.delete(victim.key);
    }
  }
  return originalSet(key, value);
};

function ttlMs(): number {
  const value = Number(process.env.NEWS_CACHE_TTL_MS ?? DEFAULT_TTL_MS);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_TTL_MS;
}

// Per-data-class TTL for the Alpaca snapshot cache (quote-family: price/bid/ask/volume/vwap) —
// composite review D/high/S: the snapshot used to share the blanket 6h `ttlMs()` fundamentals TTL,
// so real-time prices were pinned to a stale cache entry for up to 6h and `maxQuoteAgeSec` (the
// staleness gate in policy.ts) couldn't see it because `parseAlpacaSnapshot` never stamped `asOf` —
// every scan inside that window silently replayed the same quote. Quote-family data moves in
// seconds, not hours, so this gets its own short, separately-configurable TTL (default ~30s) instead
// of riding the fundamentals cadence. `ALPACA_SNAPSHOT_CACHE_TTL_MS` lets an operator tune it without
// touching the unrelated `NEWS_CACHE_TTL_MS` fundamentals knob.
const DEFAULT_ALPACA_SNAPSHOT_TTL_MS = 30_000; // ~30s — quote-family data, not fundamentals
export function alpacaSnapshotTtlMs(): number {
  const value = Number(process.env.ALPACA_SNAPSHOT_CACHE_TTL_MS ?? DEFAULT_ALPACA_SNAPSHOT_TTL_MS);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_ALPACA_SNAPSHOT_TTL_MS;
}

// Quote-family fields move in seconds and must never ride a 6h fundamentals
// cache or a stale field-cache fallback (ST-4650).
const QUOTE_FAMILY_FIELDS = new Set<string>([
  "price", "bid", "ask", "bidSize", "askSize", "volume", "vwap",
  "prevClose", "open", "high", "low", "netChange", "intradayChangePct", "asOf"
]);

function stripQuoteFamily(data: SymbolEnrichment): SymbolEnrichment {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (!QUOTE_FAMILY_FIELDS.has(k)) out[k] = v;
  }
  return out as SymbolEnrichment;
}

function quoteFamilyOnly(data: SymbolEnrichment): SymbolEnrichment {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (QUOTE_FAMILY_FIELDS.has(k)) out[k] = v;
  }
  return out as SymbolEnrichment;
}

// Finnhub quote fields get their own short cache, split from the 6h fundamentals
// row: a fundamentals hit must neither replay a stale quote for hours nor pin
// the price to missing until the fundamentals TTL lapses.  ~30s mirrors the
// Alpaca snapshot cadence above.
const DEFAULT_FINNHUB_QUOTE_TTL_MS = 30_000;
function finnhubQuoteTtlMs(): number {
  const value = Number(process.env.FINNHUB_QUOTE_CACHE_TTL_MS ?? DEFAULT_FINNHUB_QUOTE_TTL_MS);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_FINNHUB_QUOTE_TTL_MS;
}

function parseFinnhubQuote(raw: unknown): SymbolEnrichment {
  if (!raw || typeof raw !== "object") return {};
  const q = raw as Record<string, unknown>;
  const quote: SymbolEnrichment = {};
  const price = firstNumber(q, ["c"]);
  if (typeof price === "number" && price > 0) quote.price = price;
  const prevClose = firstNumber(q, ["pc"]);
  if (typeof prevClose === "number" && prevClose > 0) quote.prevClose = prevClose;
  const open = firstNumber(q, ["o"]);
  if (typeof open === "number" && open > 0) quote.open = open;
  const high = firstNumber(q, ["h"]);
  if (typeof high === "number" && high > 0) quote.high = high;
  const low = firstNumber(q, ["l"]);
  if (typeof low === "number" && low > 0) quote.low = low;
  const netChange = firstNumber(q, ["d"]);
  if (typeof netChange === "number") quote.netChange = netChange;
  const intradayChangePct = firstNumber(q, ["dp"]);
  if (typeof intradayChangePct === "number") quote.intradayChangePct = intradayChangePct;
  const t = firstNumber(q, ["t"]);
  if (typeof t === "number" && t > 0) quote.asOf = new Date(t * 1000).toISOString();
  if (typeof q.v === "number" && q.v > 0) quote.volume = q.v;
  return quote;
}

// Providers enrich EVERY symbol they're asked for — the scan's candidate list (top-N ranked
// + event outliers + all held positions) IS the budget. A fixed provider-side cap starved
// whatever the scan appended past it (all-dash Fundamentals for the owner's own positions,
// prod 2026-07-09), and any hard ceiling recreates that bug the day the account outgrows it
// (owner ruling 2026-07-09: no hard cap — >50 positions is a supported future).
// FMP_MAX_SYMBOLS stays as an EXPLICIT operator throttle for quota thrift — unclamped,
// because a silently-clamped override is a cage, not a setting. Quota realities live where
// they belong: the per-provider pacers in provider-rate-limit.ts, TwelveData's credit
// window, Alpha Vantage's daily key pool, and the 6h fundamentals cache above.
function maxSymbols(): number {
  const explicit = Number(process.env.FMP_MAX_SYMBOLS);
  if (Number.isFinite(explicit) && explicit > 0) return Math.floor(explicit);
  return Number.POSITIVE_INFINITY;
}

// Collision-resistant, one-way credential lane identity. It is now persisted in the durable
// dispatch ledger, so a 32-bit process-local hash is insufficient: an accidental collision could
// conflate unrelated account quotas. The literal key is never logged or stored.
export async function apiKeyFingerprint(apiKey: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(apiKey)
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Short negative-cache TTL for symbols a rate-limited provider returns no usable data for, so they
// don't sit at the FRONT of `misses` forever starving lower-ranked symbols of a scarce free-tier
// budget. Default 30 min: long enough to rotate a no-data symbol out for several scans, short enough
// that a symbol which later gains coverage isn't suppressed for long.
const DEFAULT_PROVIDER_NEGATIVE_TTL_MS = 30 * 60_000;
function providerNegativeTtlMs(): number {
  const value = Number(process.env.PROVIDER_NEGATIVE_TTL_MS ?? DEFAULT_PROVIDER_NEGATIVE_TTL_MS);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_PROVIDER_NEGATIVE_TTL_MS;
  return value;
}

// How many outbound requests one enriched symbol costs a quota'd provider — passed to the request
// quota (which budgets in REQUESTS, not symbols). Only providers in RATE_QUOTAS need this: tiingo
// fires iex + daily per symbol plus [news] — the news call is DROPPED BY DEFAULT since the Dec
// 2026 cascade pass (report item 4: /tiingo/news 403s on the free key), so the default cost is 2
// req/symbol and only TIINGO_DROP_NEWS=off raises it back to 3. twelvedata costs 1 credit/symbol.
// Non-quota'd providers (finnhub, yahoo, alpha-vantage, nasdaq-quote) are paced instead and never
// consult this (nasdaq-quote's Dec 2026 pruning also made it a flat 1 HTTP call/symbol).
export function callsPerSymbol(
  provider: string,
  opts?: { dropExtra?: boolean }
): number {
  switch (provider) {
    case "tiingo": return opts?.dropExtra ? 2 : 3;  // iex, daily, [news — dropped by default]
    default: return 1;                               // twelvedata (1 credit/symbol)
  }
}

/** Test-only compatibility shim: the unified request quota replaced the old per-provider window
 *  gates, so resetting "the Twelve Data window" now just clears the shared quota state. */
export function __resetTwelveDataWindowForTests(): void {
  resetProviderQuotaState();
}

export interface FetchWithRetryGuard {
  /** Synchronous durable-ownership assertion run at every transport and telemetry boundary. */
  assertActive: () => void;
  /** Optional cancellation signal used to interrupt an internal 429 backoff. */
  signal?: AbortSignal;
}

function assertFetchWithRetryGuard(guard: FetchWithRetryGuard | undefined): void {
  if (!guard) return;
  if (guard.signal?.aborted) {
    throw guard.signal.reason instanceof Error ? guard.signal.reason : new Error("Provider request cancelled.");
  }
  guard.assertActive();
}

async function guardedFetchBackoff(
  delayMs: number,
  guard: FetchWithRetryGuard | undefined,
  callerSignal?: AbortSignal | null
): Promise<void> {
  assertFetchWithRetryGuard(guard);
  if (delayMs <= 0) return;
  const signals = [guard?.signal, callerSignal].filter((signal): signal is AbortSignal => Boolean(signal));
  if (signals.length === 0) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    assertFetchWithRetryGuard(guard);
    return;
  }
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(finish, delayMs);
    function cleanup() {
      for (const signal of signals) signal.removeEventListener("abort", abort);
    }
    function finish() {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    }
    function abort() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      try {
        // Durable-ownership loss outranks an ordinary caller cancellation.
        assertFetchWithRetryGuard(guard);
      } catch (err) {
        reject(err);
        return;
      }
      const aborted = signals.find((signal) => signal.aborted);
      reject(aborted?.reason instanceof Error ? aborted.reason : new Error("Provider request cancelled."));
    }
    for (const signal of signals) signal.addEventListener("abort", abort, { once: true });
    if (signals.some((signal) => signal.aborted)) abort();
  });
  assertFetchWithRetryGuard(guard);
}

// One retry (default) on HTTP 429 and on replayable 5xx, with a short backoff before giving up.
/**
 * Central tracked provider request boundary. Exported for provider-specific modules that live
 * outside this file (for example, earnings-transcript ingestion) so they inherit the same circuit
 * breaker, secret-scrubbed health logging, and usage.jays.services call-volume telemetry.
 *
 * Callers that reserve an exact provider quota should pass `retries: 0` and implement any retry as
 * another invocation of this function. That way every actual upstream attempt is independently
 * reserved and metered instead of hiding an uncounted retry inside one logical call.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  options: {
    retries?: number;
    backoffMs?: number;
    /**
     * Optional health/circuit lane when it must be narrower than the billable provider name.
     * `service` remains the usage-attribution provider; omitting this preserves legacy behavior.
     */
    healthService?: string;
    service?: string;
    keySource?: string;
    /**
     * Paid-quote hold identity. A SHA-256 of the API key, never the key itself.
     * When set, a 429 or 402 parks this credential only.
     */
    credentialId?: string;
    userId?: string;
    deferSuccessLog?: boolean;
    /**
     * Defer successful provider-call telemetry until the caller validates an HTTP-success body.
     * Failure responses and transport errors remain recorded here. The caller must record exactly
     * one success or failure usage event after validating each deferred successful response.
     */
    deferSuccessUsage?: boolean;
    suppressHealthStatuses?: number[];
    /**
     * HTTP statuses that still write an ok=false health row but as soft/expected-limit (do not
     * count toward hard consecutive-failure STOPPED). HTTP 429 is always soft regardless of this
     * list. Use for provider-specific "not entitled / unsubscribed" shapes (e.g. RapidAPI 403).
     */
    softHealthStatuses?: number[];
    /**
     * Optional durable-operation fence. When ownership is lost, the transport result/error is
     * propagated without writing health or provider-call telemetry for the successor's operation.
     */
    guard?: FetchWithRetryGuard;
    /** Lease-independent durable attempt hooks. They run immediately around the actual global
     * fetch call, before any post-response ownership assertion can suppress usage truth. */
    durableAttempt?: {
      onDispatch: () => void;
      onResponse?: (response: Response) => void;
      onTransportError?: (error: unknown) => void;
    };
    // This provider's own API key (if any) — scrubbed out of any errorText logged below so
    // a leaked query-param or echoed-back value never reaches api_health_log verbatim.
    apiKey?: string;
    /**
     * Replay a TRANSPORT failure even though the method is not read-only. Opt-in, and only for a
     * request whose body is a pure query (a search POST): a transport error is indistinguishable
     * from "the far side processed it and the reply was lost", so replaying a real write could
     * duplicate it. Never set this on anything that mutates state.
     */
    retryNonIdempotent?: boolean;
    /**
     * Take the proxy gate's priority lane for this request (queue-jump + one
     * reserved slot above the cap) — the Nasdaq screener's lane, so bulk Yahoo
     * waves cannot starve it.
     */
    proxyPriority?: boolean;
    /**
     * Bypass the residential proxy for this request (direct egress). The
     * screener's final fallback after its proxied attempts fail; refused under
     * fail_closed. Health/circuit/telemetry behavior is unchanged.
     */
    bypassProxy?: boolean;
    /**
     * Called with the milliseconds this request waited for a proxy-gate slot
     * (> 0 only). The screener extends its per-attempt deadline by the reported
     * wait so queue time never counts against its upstream budget.
     */
    onProxyQueueWait?: (waitMs: number) => void;
  } = {}
): Promise<Response> {
  const retries = options.retries ?? 1;
  const backoffMs = options.backoffMs ?? 600;
  const healthService = options.healthService ?? options.service;
  assertFetchWithRetryGuard(options.guard);
  // Per-credential-lane circuit breaker: short-circuit a call whose (service, keySource) lane is
  // currently backed off (recently stopped working). Thrown BEFORE the fetch so no health row is
  // written for the skip (which would self-perpetuate the trip); providers catch the rejection and
  // degrade to the next tier exactly like a real fetch failure.
  const laneCredential = options.credentialId ?? null;
  if (healthService) {
    const breaker = apiCircuitBreakerShouldSkip(healthService, options.keySource ?? null, laneCredential);
    if (breaker.skip) throw new CircuitOpenError(healthService, options.keySource ?? null, breaker.reason);
  }
  const start = Date.now();
  try {
    for (let attempt = 0; ; attempt++) {
      assertFetchWithRetryGuard(options.guard);
      options.durableAttempt?.onDispatch();
      let response: Response;
      try {
        // Data-source egress: per-user proxy -> operator env proxy -> residential
        // default (see src/lib/data-source-fetch.ts). Internal/excluded services and
        // loopback/private targets bypass the proxy inside dataSourceFetch.
        response = await dataSourceFetch(url, init, {
          userId: options.userId,
          service: options.service,
          proxyPriority: options.proxyPriority,
          bypassProxy: options.bypassProxy,
          onProxyQueueWait: options.onProxyQueueWait
        });
      } catch (error) {
        options.durableAttempt?.onTransportError?.(error);
        // Dead keep-alive sockets (`fetch failed` / UND_ERR_SOCKET) are worth one
        // retry.  A caller AbortSignal (quote 6s budget, calendar 8s) is not —
        // retrying after the budget expired only burns more time.
        if (
          attempt < retries &&
          isTransientNetworkError(error) &&
          (isIdempotentRequest(init) || options.retryNonIdempotent === true) &&
          !isCallerSignalAborted(init) &&
          !isAbortOrTimeoutError(error)
        ) {
          // Jittered, so one upstream blip does not put every lane's retry on the same
          // millisecond and turn the recovery into a second burst.
          await guardedFetchBackoff(jitteredBackoffMs(backoffMs, attempt), options.guard, init?.signal);
          continue;
        }
        throw error;
      }
      options.durableAttempt?.onResponse?.(response);
      // A transport may settle after its caller's durable lease has moved. Fence the response before
      // any health/provider ledger and before deciding whether an internal retry should run.
      assertFetchWithRetryGuard(options.guard);
      const laneKeySource = options.keySource ?? null;
      // Health classification stays on the provider. The kill switch only turns
      // trips and skips off, so a 402 is still a soft quota row when it is set.
      const paidQuoteProvider = isPaidQuoteProvider(healthService);
      const paidQuote = paidQuoteProvider && !apiCircuitBreakerDisabled();
      // Plan-gated paid-quote statuses must not park the rest of that provider.
      // The same list on a non-quote lane only suppresses the health row. The
      // older rate-limit hold still opens after retries, when Retry-After is set.
      const suppressedStatus = (options.suppressHealthStatuses ?? []).includes(response.status);
      const quoteStatusSuppressed = suppressedStatus && paidQuoteProvider;
      if (
        response.status >= 500 &&
        response.status <= 599 &&
        attempt < retries &&
        (isIdempotentRequest(init) || options.retryNonIdempotent === true) &&
        !isCallerSignalAborted(init)
      ) {
        // Transient upstream 5xx: retry within the same logical call, like 429 below.
        // Replayable methods only (or the caller's explicit retryNonIdempotent opt-in): a
        // 5xx can mean the far side processed the request, so replaying a write could
        // duplicate it. Exact-quota reservers already pass retries: 0, so this never hides
        // an uncounted attempt inside one reservation. A caller signal that already fired
        // (their timeout timer) is dead -- do not start another attempt on it; fall through
        // and return this response through the normal final path instead. No health row or
        // call telemetry for the intermediate attempt: the final attempt is logged below,
        // exactly like intermediate 429s. When retries are exhausted the last 5xx Response
        // is returned to the caller unchanged (detachErrorResponse below).
        await cancelResponseBody(response);
        const retryAfterMs = retryAfterDelayMs(response);
        const cappedRetryAfter = retryAfterMs != null && retryAfterMs > 0
          ? Math.min(retryAfterMs, quoteRetryAfterCapMs())
          : 0;
        const waitMs = Math.max(jitteredBackoffMs(backoffMs, attempt), cappedRetryAfter);
        await guardedFetchBackoff(waitMs, options.guard, init?.signal);
        continue;
      }
      if (response.status === 429 && attempt < retries) {
        // The body is discarded on retry.  Cancel it before the backoff so a
        // proxied 429 cannot hold a concurrency slot while we wait.
        await response.body?.cancel().catch(() => undefined);
        // Do NOT write a health row for intermediate 429 retries — each retry would otherwise
        // look like a hard failure and five rapid 429s painted the lane red STOPPED even when
        // the eventual attempt (or the next symbol) succeeded. Final 429 is logged below as soft.
        // Do NOT open the lane breaker on this branch.  The condition is `attempt < retries`,
        // so `attempt === retries - 1` is still a retry.  Default one-retry lanes (Finnhub,
        // Nasdaq quote) were opening a 60s hold before that retry, which skipped sibling
        // endpoints already waiting on the same pacer.
        // Cancel before the wait so the proxy gate slot is not held across the backoff.
        await cancelResponseBody(response);
        const retryAfterMs = retryAfterDelayMs(response);
        const cappedRetryAfter = retryAfterMs != null && retryAfterMs > 0
          ? Math.min(retryAfterMs, quoteRetryAfterCapMs())
          : 0;
        const waitMs = Math.max(jitteredBackoffMs(backoffMs, attempt), cappedRetryAfter);
        await guardedFetchBackoff(waitMs, options.guard, init?.signal);
        continue;
      } else if (response.status === 429 && healthService && !quoteStatusSuppressed) {
        const retryAfterMs = retryAfterDelayMs(response);
        // Retries are exhausted.  A positive Retry-After is the lane hold.  A 429 with no
        // Retry-After already waited the in-call backoff; flooring the hold at 60s skipped
        // the rest of a multi-endpoint provider and the immediate cache-bypass refetch.
        if (retryAfterMs != null && retryAfterMs > 0) {
          if (paidQuote) {
            // Same one-hour cap as history. The raw header can be a day.
            observePaidQuoteStatus(healthService, laneKeySource, 429, retryAfterMs, Date.now(), laneCredential);
          } else {
            tripApiCircuitBreakerLane(healthService, laneKeySource, retryAfterMs, Date.now(), {
              reason: "rate-limit",
              status: 429
            });
          }
        }
      }
      if (response.status === 402 && paidQuote && healthService && !suppressedStatus) {
        observePaidQuoteStatus(healthService, laneKeySource, 402, undefined, Date.now(), laneCredential);
      } else if (response.ok && paidQuote && healthService) {
        observePaidQuoteStatus(healthService, laneKeySource, response.status, undefined, Date.now(), laneCredential);
      }
      // When deferSuccessLog is set, skip the auto-success row so the caller can log
      // after validating the response body (e.g. providers that embed errors in HTTP 200).
      // HTTP failure rows are still written here regardless of the flag.
      const suppressHealth = !response.ok && (options.suppressHealthStatuses ?? []).includes(response.status);
      if (healthService && !(response.ok && options.deferSuccessLog) && !suppressHealth) {
        assertFetchWithRetryGuard(options.guard);
        // HTTP 429 (and any status the caller opts into via softHealthStatuses) is an expected
        // limit, not a broken integration — soft so consecutive-failure STOPPED / circuit stay off.
        const softStatuses = new Set([429, ...(options.softHealthStatuses ?? [])]);
        // 402 on a paid quote provider is out of quota, same class as 429: the hours
        // hold above is the backoff. It must not also paint a hard STOPPED streak.
        if (paidQuoteProvider && response.status === 402) softStatuses.add(402);
        const soft = !response.ok && softStatuses.has(response.status);
        logApiHealth({
          service: healthService,
          ok: response.ok,
          latencyMs: Date.now() - start,
          errorText: response.ok ? undefined : scrubProviderErrorText(`HTTP ${response.status}`, options.apiKey),
          keySource: options.keySource,
          userId: options.userId,
          soft,
        });
      }
      // Call-volume telemetry: one logical market-data call per fetchWithRetry invocation
      // (no-op unless the usage monitor is configured; never throws).
      if (options.service && !options.durableAttempt && !(response.ok && options.deferSuccessUsage)) {
        assertFetchWithRetryGuard(options.guard);
        recordProviderCall(options.service, { ok: response.ok, keySource: options.keySource, userId: options.userId });
      }
      if (!response.ok) return detachErrorResponse(response);
      return response;
    }
  } catch (err) {
    // If this was an abort/lost-ownership race, the guard throws here and deliberately bypasses all
    // failure telemetry. This check also catches a transport error that won the Promise race just
    // before the lease signal itself became observable.
    assertFetchWithRetryGuard(options.guard);
    if (healthService) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      // err.cause carries the actual network-layer failure (ECONNREFUSED, DNS, etc.) that
      // "fetch failed" alone omits — append it (truncated) before scrubbing so the health
      // row is diagnosable without also leaking a URL-embedded API key.
      const errorText = scrubProviderErrorText(appendErrorCause(rawMessage, err), options.apiKey);
      assertFetchWithRetryGuard(options.guard);
      logApiHealth({
        service: healthService,
        ok: false,
        latencyMs: Date.now() - start,
        errorText,
        keySource: options.keySource,
        userId: options.userId,
        // Budget aborts are expected (soft).  Surviving socket deaths stay hard
        // so a real outage still trips the consecutive-failure streak.
        ...(isAbortOrTimeoutError(err) ? { soft: true } : {})
      });
    }
    if (options.service && !options.durableAttempt) {
      assertFetchWithRetryGuard(options.guard);
      recordProviderCall(options.service, { ok: false, keySource: options.keySource, userId: options.userId });
    }
    throw err;
  }
}

// Map a consensus label back to a representative 0–100 score, so App A rows that
// carry only a `rating` string (no buy/sell counts) still flow through the
// cascade's analystBySource blend (it builds the displayed rating from scores,
// not from a raw analystRating scalar).
const ANALYST_LABEL_SCORE: Record<string, number> = {
  "strong buy": 90,
  buy: 70,
  outperform: 70,
  overweight: 70,
  accumulate: 70,
  hold: 50,
  neutral: 50,
  "market perform": 50,
  underperform: 30,
  underweight: 30,
  reduce: 30,
  sell: 30,
  "strong sell": 10,
};
function scoreFromAnalystLabel(label: string): number | undefined {
  return ANALYST_LABEL_SCORE[label.trim().toLowerCase()];
}
// Short TTL for a *negative* App A cache entry (a symbol App A had nothing fresh
// for). Long enough to stop re-hitting both endpoints on back-to-back scans, short
// enough that a newly-pushed row is picked up the same day.
const CONGRESS_NEG_TTL_MS = 60 * 60_000; // 1h
// How stale an App A row may be before we treat it as a cache miss and let the
// fresh paid providers win instead. Fundamentals move slowly, but a paused
// cross-app push or an old backfilled-only row should not override current data.
function congressMaxStaleMs(): number {
  const days = Number(process.env.CONGRESS_TRADE_MAX_STALE_DAYS ?? 21);
  return (Number.isFinite(days) && days > 0 ? days : 21) * 86_400_000;
}
function rowIsFresh(row: { date?: string | null; updatedAt?: string | null }, now: number): boolean {
  // Judge freshness by the row's market-data `date`, NOT `updatedAt`: a backfill run
  // today bumps `updatedAt` while the underlying data is months old, and such a stale
  // row must fall through to the live paid providers rather than override them. Fall
  // back to `updatedAt` only when `date` is absent.
  const stamp = row.date || row.updatedAt;
  if (!stamp) return false;
  const t = Date.parse(stamp);
  if (!Number.isFinite(t)) return false;
  const age = now - t;
  // Reject FUTURE-dated rows (clock skew / bad import / accidental future as-of date): a
  // negative age would otherwise sail through the max-stale check and let future-dated
  // fundamentals/analyst data win first-wins ahead of current providers. Allow a small
  // skew so a date-only stamp from a timezone ahead of UTC (parsed as UTC midnight) isn't
  // mistaken for the future; anything beyond that is not real data.
  const FUTURE_SKEW_MS = 2 * 86_400_000;
  if (age < -FUTURE_SKEW_MS) return false;
  return age <= congressMaxStaleMs();
}

// ── Congress.Trade (App A) cross-app read tier ───────────────────────────────
// Reads fundamentals + analyst consensus that App A already stored (it ingests
// the same providers + receives our donated data), so App B doesn't re-derive
// numbers App A has. Default-OFF (CONGRESS_TRADE_READS_ENABLED); fills only
// fundamentals/analyst fields (no price), so it never disturbs real-time quote
// ordering. Seated ahead of the paid fundamentals providers so its free,
// congressional-universe data wins those fields when present. Reads go through
// the same 6h enrichment cache as the other slow-moving providers, and stale App A
// rows fall through so they don't override fresh paid data.
export class CongressTradeEnrichmentProvider implements MarketEnrichmentProvider {
  readonly name = "congress.trade";
  constructor(private readonly userId?: string) {}
  get configured(): boolean {
    return congressFundamentalsEnabled();
  }

  async enrich(symbols: string[]): Promise<Record<string, SymbolEnrichment>> {
    if (!congressFundamentalsEnabled()) return {};
    const normalized = Array.from(new Set(symbols.map(normalizeSymbol))).filter(Boolean).slice(0, maxSymbols());
    if (normalized.length === 0) return {};

    const now = Date.now();
    const result: Record<string, SymbolEnrichment> = {};
    const misses: string[] = [];
    // Cache hits short-circuit before any HTTP — repeated scans don't re-hit App A.
    for (const symbol of normalized) {
      const cached = readEnrichmentCache(this.name, symbol, this.userId, false, now);
      if (cached) result[symbol] = cached.data;
      else misses.push(symbol);
    }
    if (misses.length === 0) return result;

    const client = getCongressTradeClient();
    // Live `9d71dda4`: App A 502'd in the gather window.  Bound concurrency and
    // stop remaining symbol pulls after the first latching 5xx/429/timeout so
    // congress cannot own the event loop or skip Green.  A per-symbol 404 is a
    // miss, not a latch.
    let latchingUpstream = false;
    for (let i = 0; i < misses.length && !latchingUpstream; i += CONCURRENCY) {
      const chunk = misses.slice(i, i + CONCURRENCY);
      await Promise.all(
        chunk.map(async (symbol) => {
        if (latchingUpstream) return;
        // Track whether EITHER read failed at the transport level (timeout/5xx/401 →
        // []). A genuine "App A has nothing" (both reads OK, no fresh rows) is
        // negative-cached; a transport error is NOT, so a fixed outage/token is retried
        // on the next scan instead of being suppressed for the whole negative TTL.
        let transportError = false;
        // Bound the pull to the freshness window: rowIsFresh discards anything older than
        // CONGRESS_TRADE_MAX_STALE_DAYS, so there's no point downloading the full history.
        const fromDate = new Date(now - congressMaxStaleMs()).toISOString().slice(0, 10);
        // Usage-only telemetry (never cost — App A is a cross-app cache, not a billed provider):
        // mirrors the ok/fail split fetchWithRetry records for every other keyed provider, so
        // Congress.Trade shows up in the Usage Monitor's call-volume view instead of staying
        // invisible. Recorded per underlying HTTP call (fundamentals/analyst), not per symbol
        // batch, matching how recordProviderCall is used everywhere else in this file.
        const [fundamentals, analyst] = await Promise.all([
          congressFundamentalsEnabled()
            ? client.getFundamentals(symbol, { from: fromDate })
                .then((r) => { recordProviderCall(this.name, { service: "fundamentals", ok: true, userId: this.userId }); return r; })
                .catch((err: unknown) => {
                  transportError = true;
                  if (isLatchingEnrichmentTransportError(err)) latchingUpstream = true;
                  recordProviderCall(this.name, { service: "fundamentals", ok: false, userId: this.userId });
                  return [] as FundamentalRow[];
                })
            : Promise.resolve([] as FundamentalRow[]),
          congressFundamentalsEnabled()
            ? client.getAnalyst(symbol, { from: fromDate })
                .then((r) => { recordProviderCall(this.name, { service: "analyst", ok: true, userId: this.userId }); return r; })
                .catch((err: unknown) => {
                  transportError = true;
                  if (isLatchingEnrichmentTransportError(err)) latchingUpstream = true;
                  recordProviderCall(this.name, { service: "analyst", ok: false, userId: this.userId });
                  return [] as AnalystRow[];
                })
            : Promise.resolve([] as AnalystRow[]),
        ]);

        // Do NOT log a synthetic health failure here: the shared getCongressTradeClient()
        // fetch wrapper already records a `congress.trade` logApiHealth({ ok: false }) for
        // every failed HTTP/transport call. Adding a per-symbol failure on top would
        // double-count into the last-N health window and trip the enrichment circuit
        // breaker earlier than the real upstream request count warrants. The transportError
        // flag below is retained solely to gate negative-caching.
        // App A may return multiple fresh rows from different sources; merge the LATEST
        // non-null value per field across all of them (rows are date-ascending), so a
        // partial latest row doesn't discard a field an earlier fresh row supplied.
        const freshFunds = fundamentals.filter((r) => rowIsFresh(r, now));
        const freshAnalysts = analyst.filter((r) => rowIsFresh(r, now));
        const latestFund = <K extends keyof FundamentalRow>(
          key: K,
          valid: (v: NonNullable<FundamentalRow[K]>) => boolean = () => true
        ): NonNullable<FundamentalRow[K]> | undefined => {
          for (let i = freshFunds.length - 1; i >= 0; i--) {
            const v = freshFunds[i][key];
            if (v != null && valid(v as NonNullable<FundamentalRow[K]>)) return v as NonNullable<FundamentalRow[K]>;
          }
          return undefined;
        };
        const latestAnalyst = <K extends keyof AnalystRow>(
          key: K,
          valid: (v: NonNullable<AnalystRow[K]>) => boolean = () => true
        ): NonNullable<AnalystRow[K]> | undefined => {
          for (let i = freshAnalysts.length - 1; i >= 0; i--) {
            const v = freshAnalysts[i][key];
            if (v != null && valid(v as NonNullable<AnalystRow[K]>)) return v as NonNullable<AnalystRow[K]>;
          }
          return undefined;
        };
        const e: SymbolEnrichment = {};
        if (freshFunds.length) {
          // Validity filters: a non-positive P/E or 52-week high/low is a sentinel for
          // "no real value", not a usable number — drop so they never win first-wins.
          const pe = latestFund("peRatio", (v) => v > 0); if (pe !== undefined) e.peRatio = pe;
          const eps = latestFund("eps"); if (eps !== undefined) e.eps = eps;
          const beta = latestFund("beta"); if (beta !== undefined) e.beta = beta;
          const dy = latestFund("dividendYield"); if (dy !== undefined) e.dividendYield = dy;
          const hi = latestFund("week52High", (v) => v > 0); if (hi !== undefined) e.fiftyTwoWeekHigh = hi;
          const lo = latestFund("week52Low", (v) => v > 0); if (lo !== undefined) e.fiftyTwoWeekLow = lo;
          const fcf = latestFund("fcfYield"); if (fcf !== undefined) e.fcfYield = fcf;
          const de = latestFund("debtToEquity"); if (de !== undefined) e.debtToEquity = de;
          const eg = latestFund("epsGrowth"); if (eg !== undefined) e.epsGrowth = eg;
        }
        if (freshAnalysts.length) {
          // Targets are independent scalars — fill each from the latest fresh row that has
          // a POSITIVE value (App A can carry a 0/negative sentinel; the direct FMP parser
          // keeps only positives, so a bad App A target must not win first-wins or, under
          // the short-circuit, suppress FMP's valid target call).
          const pos = (v: number) => v > 0;
          const tMean = latestAnalyst("targetMean", pos); if (tMean !== undefined) e.targetMean = tMean;
          const tHigh = latestAnalyst("targetHigh", pos); if (tHigh !== undefined) e.targetHigh = tHigh;
          const tLow = latestAnalyst("targetLow", pos); if (tLow !== undefined) e.targetLow = tLow;
          const tMed = latestAnalyst("targetMedian", pos); if (tMed !== undefined) e.targetMedian = tMed;
          // The rating/counts/source form ONE coherent unit — take them from the latest
          // fresh row that actually yields a score (keeps the source key consistent with
          // the counts it came from), rather than mixing a rating from one source with
          // counts from another.
          for (let i = freshAnalysts.length - 1; i >= 0; i--) {
            const a = freshAnalysts[i] as AppAAnalystRow;
            const counts = {
              strongBuy: a.strongBuy ?? 0,
              buy: a.buy ?? 0,
              hold: a.hold ?? 0,
              sell: a.sell ?? 0,
              strongSell: a.strongSell ?? 0,
            };
            // Prefer counts; fall back to the label so rating-only rows still surface
            // (the cascade derives the rating from analystBySource, not analystRating).
            const score = analystScoreFromCounts(counts) ?? (a.rating ? scoreFromAnalystLabel(a.rating) : undefined);
            if (score === undefined) continue;
            const total = counts.strongBuy + counts.buy + counts.hold + counts.sell + counts.strongSell;
            // Key the analyst entry under the UPSTREAM provider App A got it from (e.g.
            // "fmp"/"finnhub"/"yahoo-finance"), not "congress.trade". The cascade blends
            // analystBySource by key; if that same direct provider also runs, its entry
            // overwrites this one (Object.assign) instead of counting the identical
            // consensus as a second independent vote. Only when App A's source is unknown
            // do we fall back to our own name so it still surfaces as a distinct read.
            const sourceKey = a.source?.trim() ? a.source.trim().toLowerCase() : this.name;
            e.analystRating = a.rating || labelFromAnalystScore(score);
            e.analystScore = Math.round(score);
            e.analystBySource = {
              [sourceKey]: {
                score: Math.round(score),
                label: a.rating || labelFromAnalystScore(score),
                ...(total > 0 ? { counts } : {}),
              },
            };
            break;
          }
        }
        if (Object.keys(e).length > 0) {
          result[symbol] = e;
          // Return e for THIS scan regardless, but only CACHE it when neither read failed:
          // if one endpoint errored, caching the surviving half would suppress retry of the
          // failed side for the whole TTL after the outage/token is fixed.
          if (!transportError) {
            // A PARTIAL hit — one field group actually contributed values and the other did
            // not (e.g. fundamentals landed but the analyst push is minutes behind, OR a fresh
            // row existed but carried only invalid/empty values) — must not be cached as
            // complete under the full TTL, or the late-arriving half can't surface for hours.
            // Judge by CONTRIBUTED fields, not just whether a fresh row existed. Cache a partial
            // briefly (negative TTL); cache a complete both-halves row at the full TTL.
            const FUND_KEYS = ["peRatio", "eps", "beta", "dividendYield", "fiftyTwoWeekHigh", "fiftyTwoWeekLow", "fcfYield", "debtToEquity", "epsGrowth"] as const;
            const ANALYST_KEYS = ["analystBySource", "analystRating", "analystScore", "targetMean", "targetHigh", "targetLow", "targetMedian"] as const;
            const haveFund = FUND_KEYS.some((k) => e[k] !== undefined);
            const haveAnalyst = ANALYST_KEYS.some((k) => e[k] !== undefined);
            const partial = haveFund !== haveAnalyst;
            const expiry = now + (partial ? CONGRESS_NEG_TTL_MS : ttlMs());
            writeEnrichmentCache(this.name, symbol, "shared", this.userId, e, expiry);
          }
        } else if (!transportError) {
          // Negative cache ONLY a genuine "App A had nothing fresh" — never a transport
          // error. Remember the miss briefly so repeated scans don't re-hit both
          // endpoints every time; short TTL so a newly-pushed row is picked up soon.
          writeEnrichmentCache(this.name, symbol, "shared", this.userId, {}, now + CONGRESS_NEG_TTL_MS);
        }
      })
      );
    }
    return result;
  }
}

// ── Provider factory ────────────────────────────────────────────────────────
// Builds a cascade: [Finnhub?, FMP?] → Yahoo Finance.
// Yahoo Finance requires no API key and is always the final real tier.

// Stamp a keyed provider with the credential lane it actually runs on, so the
// circuit breaker only trips it when the health lane matching BOTH its service
// AND this key source is hard-stopped (see applyCircuitBreaker). Keyless
// providers are pushed without this and keep the all-lanes-for-service behavior.
function withHealthLane(provider: MarketEnrichmentProvider, source: ApiKeySource): MarketEnrichmentProvider {
  provider.healthKeySource = source;
  return provider;
}

export function getEnrichmentProvider(
  userId?: string,
  options?: { connectedAccountId?: string }
): MarketEnrichmentProvider {
  const providers: MarketEnrichmentProvider[] = [];
  const finnhub = resolveApiKeyWithSource("finnhub", userId);
  const alphaVantage = resolveAlphaVantageKeyPool(userId);
  // FMP key may still resolve from env/DB, but direct FMP is retired — never register it.
  // Fundamentals come from the multi-provider cascade below (not FMP, not App A by default).
  const roic = resolveApiKeyWithSource("roic", userId);
  const fintech = resolveApiKeyWithSource("fintechstudios", userId);
  const tiingo = resolveApiKeyWithSource("tiingo", userId);
  const twelvedata = resolveApiKeyWithSource("twelvedata", userId);
  const massive = resolveApiKeyWithSource("massive", userId);
  // Single shared operator credential for all three RapidAPI-hosted providers below (Mboum
  // Finance, YH Finance 15, Alpha Vantage RapidAPI transport) — no per-user variant, matching how
  // the owner provisioned it (one RAPIDAPI_KEY env var covers every RapidAPI-hosted product).
  const rapidApiKey = resolveRapidApiKey();
  // Alpaca MARKET DATA: own key (individual) → operator's paper key (shared) for background/tenants.
  // Trading is unaffected (alpaca.ts resolves Alpaca strictly per-user).
  const alpacaData = resolveAlpacaMarketData(userId);
  // ACCOUNT-SCOPED TAPE: when the operating account is the connected Alpaca
  // PAPER account, the snapshot enrichment must read the SAME `delayed_sip`
  // tape the broker gateway uses.  The feed is decided by the connected
  // account row — never by the global `ALPACA_DATA_FEED` env var — and the
  // cache key folds in the account/feed identity so the delayed tape can
  // never contaminate another account's snapshot cache.
  //
  // The account lookup is INSIDE the Alpaca credential guard: without Alpaca
  // snapshot credentials there is no snapshot provider to configure, so no
  // connected-account DB read may run on this path.
  // ── Freshness-tier ordering (first-wins cascade) ──────────────────────────
  // The cascade below is first-wins per field (takeScalar keeps the first non-undefined
  // value). So provider ORDER decides which source wins the price-family fields
  // (price / bid / ask / volume / vwap / intradayChangePct). To make the MOST CURRENT
  // source win those fields, the real-time market-data provider must resolve FIRST —
  // ahead of delayed sources (webull/robinhood/finnhub/etc.).
  //
  // Tier 1 — REAL-TIME market data: Alpaca's IEX snapshot. It supplies ONLY the
  // price-family fields (price/bid/ask/volume/vwap/intradayChangePct) and no
  // fundamentals/analyst/sentiment, so seating it first wins real-time quotes
  // WITHOUT disturbing fundamentals sourcing (still finnhub/fmp/yahoo below). It
  // self-skips when either Alpaca key is absent — then the delayed sources fill these
  // fields in exactly the same order they would today.
  if (alpacaData.apiKey && alpacaData.secretKey) {
    // Connected-account lookup happens ONLY when the Alpaca snapshot provider
    // is actually registered (credentials present).
    const scanAccount =
      (options?.connectedAccountId ? getConnectedAccount(options.connectedAccountId, userId ?? "local") : undefined) ??
      getActiveConnectedAccount(userId ?? "local");
    const scanFeed = alpacaSnapshotFeedForAccount(scanAccount);
    const scanCacheIdentity = alpacaSnapshotCacheIdentity(scanAccount?.id, scanFeed);
    providers.push(withHealthLane(new AlpacaSnapshotEnrichmentProvider(alpacaData.apiKey, alpacaData.secretKey, alpacaData.source, userId, scanFeed ? { feed: scanFeed, cacheIdentity: scanCacheIdentity } : undefined), alpacaData.source));
  }
  // Tier 1.5 — Congress.Trade fundamentals/analyst cache-aside (opt-in, default OFF).
  // Owner: fundamentals should come from the multi-source cascade (Finnhub/ROIC/SEC/Yahoo/…),
  // not App A. Enable CONGRESS_TRADE_FUNDAMENTALS_ENABLED only as an extra peer tier.
  // Separate from price/history CONGRESS_TRADE_READS_ENABLED.
  if (congressFundamentalsEnabled()) providers.push(new CongressTradeEnrichmentProvider(userId));
  // Tier 2 — DELAYED quotes + fundamentals, in availability order (unchanged relative ordering).
  if (webullUnofficialEnabled()) providers.push(new WebullUnofficialEnrichmentProvider());
  // First-party Robinhood fundamentals — on whenever the MCP adapter is live.
  // Sector/industry are still dropped (RH taxonomy is not GICS).  Set
  // ROBINHOOD_ENRICHMENT_ENABLED=off to disable.  Delayed/averaged fields only
  // (PE, 52w, avg volume), so this stays behind the Alpaca snapshot tier.
  if (robinhoodEnrichmentEnabled()) providers.push(new RobinhoodEnrichmentProvider(userId));
  // Keyless Nasdaq quote info — free-wave redundancy beside Yahoo (no crumb handshake).
  // Seated just before Yahoo so both participate in wave A; first-wins still prefers earlier paid
  // tiers when they filled a field. ONE HTTP call per symbol since the Dec 2026 pruning (report
  // item 3): /summary + institutional-holdings duplicated Yahoo modules in the same wave.
  providers.push(new NasdaqQuoteEnrichmentProvider());
  providers.push(new YahooFinanceEnrichmentProvider(userId));
  // Alpaca's free Benzinga news (one batched call covers all scan symbols) — placed ahead of
  // Finnhub/AV so it supplies headlines/sentiment quickly and prevents rate limit exhaustion.
  // Exactly one instance: apiKey-only still registers (secret optional on this news endpoint).
  // Do not also push a second copy later when both key+secret are present.
  if (alpacaData.apiKey) {
    providers.push(withHealthLane(new AlpacaNewsEnrichmentProvider(alpacaData.apiKey, alpacaData.secretKey || undefined, alpacaData.source, userId), alpacaData.source));
  }
  if (tiingo.key) providers.push(withHealthLane(new TiingoEnrichmentProvider(tiingo.key, tiingo.source, userId), tiingo.source));
  if (fintech.key) providers.push(withHealthLane(new FintechStudiosEnrichmentProvider(fintech.key, fintech.source, userId), fintech.source));
  if (finnhub.key) providers.push(withHealthLane(new FinnhubEnrichmentProvider(finnhub.key, finnhub.source, userId), finnhub.source));
  if (twelvedata.key) providers.push(withHealthLane(new TwelveDataEnrichmentProvider(twelvedata.key, twelvedata.source, userId), twelvedata.source));
  // AV supplies NEWS_SENTIMENT (sentiment/headlines) plus a market-wide EARNINGS_CALENDAR
  // fallback for daysToEarnings (see AlphaVantageEnrichmentProvider.enrich), and — since the Dec
  // 2026 cascade pass (report item 5) — its enrich() skips the per-symbol NEWS_SENTIMENT call for
  // any symbol the coveredFields hint shows sentiment+headlines-covered (Alpaca news, the usual
  // Wave A news tier). That makes unconditional registration (whenever a key exists) safe AND
  // useful in the default deployment: with Alpaca news configured, AV becomes CALENDAR-ONLY —
  // one market-wide call/day for daysToEarnings + forward EPS estimates (its CSV `estimate`
  // column feeds epsEstimateThisQ) — instead of the old gate that forfeited the ENTIRE 25/day
  // budget (including the calendar) whenever Alpaca news was configured. Wave B's
  // paidProviderHasUsefulWaveBGap only sends AV symbols still missing a WAVE_B_GAP_FIELD
  // (daysToEarnings for AV), so registration alone costs zero requests when nothing is missing.
  if (alphaVantage.keys.length > 0) {
    providers.push(withHealthLane(new AlphaVantageEnrichmentProvider(alphaVantage.keys, alphaVantage.source, userId), alphaVantage.source));
  }
  // Marketaux: a genuine per-article sentiment model (not a keyword-scored proxy), so it's seated
  // right after AV's own model-based NEWS_SENTIMENT rather than down with the keyword-proxy tiers.
  // Key-gated on a per-user stored key or MARKETAUX_API_KEY env. Declares quotaScarce (free tier 100 req/day)
  // + suppliesFields, so the free-first planner's wave gate only spends it on symbols still
  // missing headlines/sentiment after the free wave resolved.
  const marketaux = resolveApiKeyWithSource("marketaux", userId);
  const marketauxKey = marketaux.key;
  if (marketauxKey) providers.push(withHealthLane(new MarketauxEnrichmentProvider(marketauxKey), marketaux.source === "user" ? "user" : "env"));
  if (roic.key) providers.push(withHealthLane(new RoicAiEnrichmentProvider(roic.key, roic.source, userId), roic.source));
  // Massive REST: REAL second short-interest source (FINRA short interest / free float) for the
  // Yahoo-vs-Massive disagreement cross-check. Supplies ONLY the carrier shortPercentOfFloatSecondary
  // (no price/fundamentals), so ordering doesn't affect first-wins fields. Registered only when a
  // MASSIVE_API_KEY is present AND massiveShortInterestEnabled() (default ON) — inert otherwise.
  if (massive.key && massiveShortInterestEnabled()) providers.push(withHealthLane(new MassiveEnrichmentProvider(massive.key, massive.source, userId), massive.source));
  // SEC EDGAR XBRL: keyless, default-ON. Fills debtToEquity from authoritative SEC filings.
  // Positioned after FMP (paid key wins) but before Yahoo (keyless fallback) so SEC authoritative
  // data supersedes Yahoo's scraped values. Set SEC_XBRL_ENRICHMENT_ENABLED=0 to disable.
  if (secXbrlEnrichmentEnabled()) providers.push(new SecXbrlEnrichmentProvider());
  // FilingAPI.dev is retired (owner 2026-08-17). Earnings/transcripts are ROIC.ai only.
  // Do not register even if a dead FILINGAPI key is still in Infisical.
  // Wisesheets + SimFin: two new (2026-08-02) free/keyed fundamentals "second opinions" layered
  // on top of FMP/roic/SEC-XBRL above, both key-gated on their own env var (process.env only,
  // mirror QuiverEnrichmentProvider) and both self-contained (no shared provider-rate-limit.ts
  // budget — each paces itself). Wisesheets declares quotaScarce (launched 2026-07-24, no track
  // record yet, 5,000 req/mo) so the free-first planner only spends it on genuine coverage gaps;
  // SimFin deliberately stays ungated (docs/market-data-provider-pricing.md) so the wave-B gap
  // filter cannot skip it before it fills its tracked ratios.
  const wisesheetsKey = resolveWisesheetsApiKey();
  if (wisesheetsKey) providers.push(withHealthLane(new WisesheetsEnrichmentProvider(wisesheetsKey), "env"));
  const simFinKey = resolveSimFinApiKey();
  if (simFinKey) providers.push(withHealthLane(new SimFinEnrichmentProvider(simFinKey), "env"));
  // Options metrics.  Cboe delayed JSON is the free-wave primary.  Alpaca indicative and
  // Tradier chains are keyed fallbacks (costTier paid) and run in Wave B only for symbols
  // still missing nearTheMoneyIv or putCallRatio.
  if (keylessOptionsEnrichmentEnabled()) {
    providers.push(new CboeOptionsEnrichmentProvider());
    if (alpacaData.apiKey && alpacaData.secretKey) {
      providers.push(
        withHealthLane(
          new AlpacaOptionsEnrichmentProvider(alpacaData.apiKey, alpacaData.secretKey, alpacaData.source, userId),
          alpacaData.source
        )
      );
    }
    const tradierOptions = resolveTradierOptionsCredential(userId);
    if (tradierOptions.key) {
      providers.push(
        withHealthLane(
          new TradierOptionsEnrichmentProvider(
            tradierOptions.key,
            tradierOptions.baseUrl,
            tradierOptions.source,
            userId
          ),
          tradierOptions.source
        )
      );
    }
  }
  // Opt-in Robinhood option-chain tier (near-the-money IV + put/call ratio). Default OFF and inert
  // unless Robinhood MCP is connected — a long-TTL, low-frequency source with its own cache. Seated
  // late so it only fills the options-specific fields nothing else supplies.
  if (robinhoodOptionsEnrichmentEnabled() && robinhoodMcpDataEnabled()) {
    providers.push(new RobinhoodOptionsEnrichmentProvider(userId));
  }
  // QuiverQuant: RETIRED as a direct ST producer (owner 2026-08-04). Congressional data comes
  // from Congress.Trade (CONGRESS_TRADE_AS_CONGRESS_SOURCE). resolveQuiverApiKey() always
  // returns undefined; keep the check so a future regression re-enabling the key still fails closed.
  const quiverKey = resolveQuiverApiKey();
  if (quiverKey) {
    console.warn("[data-providers] QuiverQuant key present but direct access is retired; not registering quiverquant");
  }
  // Keyless Nasdaq earnings-calendar backfill for daysToEarnings — registered after every paid
  // per-symbol source (Yahoo/FMP/FilingApi/ROIC) that already fills this field cheaper in one call,
  // so it only spends its own (market-wide-per-date, not per-symbol) calls on genuine gaps — the
  // context.coveredFields short-circuit inside NasdaqCalendarEnrichmentProvider.enrich already
  // enforces this at the per-symbol level regardless of registration order. Fully keyless/self-
  // gating (NASDAQ_CALENDAR_ENRICHMENT_ENABLED, default ON) — see nasdaq-calendar-provider.ts.
  providers.push(new NasdaqCalendarEnrichmentProvider());
  // Tier LAST — RapidAPI-hosted FAILOVER redundancy for the free scrape above (see the big doc
  // comment on the provider classes + rapidapi-quota.ts). Dormant unless RAPIDAPI_KEY is set.
  // Scarce providers (Mboum / YH15 / AV-RapidAPI / Insiders / TwelveData-RapidAPI) declare
  // `quotaScarce` + `suppliesFields` so the free-first planner's wave C only spends them on
  // symbols still missing those fields. FMP-RapidAPI is retired with direct FMP (owner 2026-08-04).
  if (rapidApiKey) {
    // Mboum first (owner: prioritize by lowest disclosed RapidAPI-listing latency, 1663ms vs YH
    // Finance 15's 1757ms) — near-identical, so this is a tie-break, not a meaningful difference.
    providers.push(withHealthLane(
      new SteadyApiEnrichmentProvider("mboum-finance", "mboum-finance.p.rapidapi.com", "", "symbol", "symbol", false, rapidApiKey, "env", userId),
      "env"
    ));
    providers.push(withHealthLane(
      new SteadyApiEnrichmentProvider("yahoo-finance15", "yahoo-finance15.p.rapidapi.com", "/api", "ticker", "ticker", true, rapidApiKey, "env", userId),
      "env"
    ));
    providers.push(withHealthLane(new AlphaVantageRapidApiEnrichmentProvider(rapidApiKey, "env", userId), "env"));
    providers.push(withHealthLane(new InsidersRapidApiEnrichmentProvider(rapidApiKey, "env", userId), "env"));
    providers.push(withHealthLane(new TwelveDataRapidApiEnrichmentProvider(rapidApiKey, "env", userId), "env"));
    // Additional RapidAPI free-tier failover lanes. Working Pricing page (verified):
    //   real-time-finance-data: https://rapidapi.com/letscrape-6bRBa3QguO5/api/real-time-finance-data/pricing
    // yh-finance / seeking-alpha hub listings currently return API not found (delisted);
    // RapidAPI listing 403 / API not found — do not register unless explicitly re-enabled.
    if (flagEnabled(process.env.YH_FINANCE_APIDOJO_ENABLED)) {
      providers.push(withHealthLane(new YhFinanceApiDojoEnrichmentProvider(rapidApiKey, "env", userId), "env"));
    }
    providers.push(withHealthLane(new RealTimeFinanceDataEnrichmentProvider(rapidApiKey, "env", userId), "env"));
    if (flagEnabled(process.env.SEEKING_ALPHA_RAPIDAPI_ENABLED)) {
      providers.push(withHealthLane(new SeekingAlphaRapidApiEnrichmentProvider(rapidApiKey, "env", userId), "env"));
    }
  }
  // Opt-in active circuit breaker: skip a lane whose db-health lane is currently `stoppedWorking`,
  // re-probing only after the backoff window. Default OFF so it can't silently black out a
  // currently-working provider. When off, the raw provider list runs exactly as before.
  const effective = enrichmentCircuitBreakerEnabled() ? applyCircuitBreaker(providers) : providers;
  // Always wrap in the cascade — even for a single provider — so per-field source
  // stamping and analyst blending happen uniformly.
  return new CascadingEnrichmentProvider(effective);
}

// A provider that contributes NOTHING (used to no-op a lane the circuit breaker has tripped). It keeps
// the lane's NAME so MarketScan.source attribution and cascade ordering are unaffected structurally,
// but returns empty enrichment so no failing call is issued this scan.
class SkippedEnrichmentProvider implements MarketEnrichmentProvider {
  readonly configured = true;
  constructor(readonly name: string, private readonly reason: string) {}
  async enrich(symbols: string[]): Promise<Record<string, SymbolEnrichment>> {
    const out: Record<string, SymbolEnrichment> = {};
    for (const s of symbols) out[normalizeSymbol(s)] = {};
    return out;
  }
  get skipReason(): string {
    return this.reason;
  }
}

// Consult db-health and replace any lane currently flagged `stoppedWorking` (5 consecutive failures,
// scoped per credential lane) with a no-op — UNLESS the backoff window has elapsed since its last
// failure, in which case we let it re-probe once. Maps provider names to the `service` names used by
// logApiHealth so the two line up (e.g. "robinhood-fundamentals" logs under "robinhood-broker").
export function applyCircuitBreaker(providers: MarketEnrichmentProvider[]): MarketEnrichmentProvider[] {
  let summaries: ReturnType<typeof getServiceHealthSummaries>;
  try {
    summaries = getServiceHealthSummaries();
  } catch {
    return providers; // health read must never break a scan — fail open.
  }
  if (summaries.length === 0) return providers;
  const backoffMs = enrichmentCircuitBreakerBackoffMinutes() * 60_000;
  const now = Date.now();
  return providers.map((p) => {
    const service = healthServiceForProvider(p.name);
    // A provider maps to one or more health lanes (credential lanes). When the provider declares the
    // credential lane it runs on (healthKeySource), only that lane's health can trip it — a dead env-key
    // lane must not black out a healthy user-key provider for the same service (and vice-versa). Keyless
    // providers (healthKeySource unset) keep the all-lanes-for-service check. Trip only when EVERY
    // considered lane is stopped — a working lane means the provider can still serve someone.
    const lane = p.healthKeySource;
    const lanes = summaries.filter((s) => s.service === service && (lane == null || s.keySource === lane));
    if (lanes.length === 0) return p;
    // Only the 5-consecutive-failure condition trips the breaker. `stoppedWorking` is also set by
    // softer heuristics ("active this hour but no success yet") that a SINGLE cold failure on a
    // newly-configured provider satisfies — those must not black out a provider for the whole
    // backoff window. Trip only when EVERY lane for the service is in hard consecutive-failure.
    const laneHardStopped = (s: (typeof lanes)[number]) =>
      s.stoppedWorking && s.stoppedReason === HEALTH_REASON_CONSECUTIVE_FAILURES;
    const allStopped = lanes.every(laneHardStopped);
    if (!allStopped) return p;
    // Re-probe if enough time has passed since the most recent failure across the stopped lanes.
    const lastFailureTs = lanes
      .map((s) => (s.lastFailureTs ? Date.parse(s.lastFailureTs) : 0))
      .reduce((a, b) => Math.max(a, b), 0);
    if (lastFailureTs > 0 && now - lastFailureTs >= backoffMs) return p; // backoff elapsed → let it try.
    const reason = lanes.find((s) => s.stoppedReason)?.stoppedReason ?? "stopped working";
    console.warn(`[data-providers] circuit breaker: skipping "${p.name}" (health service "${service}") — ${reason}`);
    return new SkippedEnrichmentProvider(p.name, reason);
  });
}

// Map an enrichment provider name to the db-health `service` name its calls log under. Most match 1:1;
// the Robinhood fundamentals/options tiers both funnel through the "robinhood-broker" MCP lane.
function healthServiceForProvider(providerName: string): string {
  if (providerName === "robinhood-fundamentals" || providerName === "robinhood-options") return "robinhood-broker";
  return providerName;
}

// ── No-op provider (always configured, never fabricates) ───────────────────
// Formerly returned fabricated MOCK_METRICS / hash-based fallback metrics.
// That violated the never-fabricate rule, so it now returns no enrichment.

export const mockEnrichmentProvider: MarketEnrichmentProvider = {
  name: "mock-enrichment",
  configured: true,
  async enrich(): Promise<Record<string, SymbolEnrichment>> {
    return {};
  }
};

// Keep the old export name for any code that references it.
export const noopProvider = mockEnrichmentProvider;

// ── Cascading provider ──────────────────────────────────────────────────────
// Runs all child providers in parallel. For each scalar field it takes the first
// non-undefined value (Finnhub fills what it can, FMP fills gaps, Yahoo fills the
// rest) and records which provider supplied it. Analyst ratings are NOT first-wins:
// every provider's read is collected and blended into one 0–100 score + label.

export class CascadingEnrichmentProvider implements MarketEnrichmentProvider {
  readonly name: string;
  readonly configured = true;
  // Provider names that supplied ≥1 accepted field during the most recent enrich() run. Reset each run
  // and exposed via activeSources so MarketScan.source names only providers that ACTUALLY contributed —
  // a keyless/default-OFF provider that returns nothing for a scan (budget timeout, no CIK, no aligned
  // fact) must not appear in the source string just because it was registered.
  private contributingNames = new Set<string>();
  /** Most recent coverage report from enrich(); also mirrored via enrichment-coverage module. */
  private lastCoverageReport: import("./enrichment-coverage").EnrichmentCoverageReport | null = null;

  constructor(private readonly providers: MarketEnrichmentProvider[]) {
    this.name = providers.map((p) => p.name).join("+");
  }

  /** Registered providers that contributed ≥1 field in the last enrich(), in registration order. */
  get activeSources(): string[] {
    return this.providers.map((p) => p.name).filter((n) => this.contributingNames.has(n));
  }

  /** Coverage summary from the most recent enrich() call on this instance. */
  get coverageReport(): import("./enrichment-coverage").EnrichmentCoverageReport | null {
    return this.lastCoverageReport;
  }

  async enrich(symbols: string[], context?: EnrichmentContext): Promise<Record<string, SymbolEnrichment>> {
    throwIfEnrichmentAborted(context?.signal);
    this.contributingNames = new Set();
    this.lastCoverageReport = null;
    const normalized = Array.from(new Set(symbols.map(normalizeSymbol))).filter(Boolean);
    // Each provider's result set, paired with its name, kept in REGISTRATION order
    // so the first-wins merge below is unchanged regardless of how we fetched.
    type ProviderRun = { name: string; data: Record<string, SymbolEnrichment>; failure?: ProviderFailureReceipt };
    const run = (p: MarketEnrichmentProvider, syms: string[], runContext: EnrichmentContext | undefined = context): Promise<ProviderRun> => {
      throwIfEnrichmentAborted(runContext?.signal);
      return p
        .enrich(syms, runContext)
        .then((data) => ({ name: p.name, data }))
        .catch((error) => ({
          name: p.name,
          data: {} as Record<string, SymbolEnrichment>,
          failure: {
            source: p.name,
            upstreamFamily: p.name,
            fetchedAt: new Date().toISOString(),
            status: "failed" as const,
            errorKind: error instanceof Error ? error.name : "unknown"
          }
        }));
    };

    // ── Wave split ────────────────────────────────────────────────────────────
    // FREE-FIRST (default ON):
    //   Wave A = free/keyless (`costTier !== "paid"`) over the full batch (+ one retry on throw).
    //   Wave B = paid non-scarce providers only for symbols still missing coverage-gap fields.
    //   Wave C = scarce RapidAPI failover for remaining suppliesFields gaps.
    // LEGACY (ENRICHMENT_FREE_FIRST_ENABLED=0):
    //   Wave one = every non-scarce provider concurrently; wave two = scarce gate only.
    const gateOn = scarceEnrichmentGateEnabled();
    const freeFirstOn = freeFirstEnrichmentEnabled();
    const isGatedScarce = (p: MarketEnrichmentProvider): boolean =>
      gateOn && p.quotaScarce === true && (p.suppliesFields?.length ?? 0) > 0;
    const isFreeTier = (p: MarketEnrichmentProvider): boolean => p.costTier !== "paid";

    const freeIndexes: number[] = [];
    const paidIndexes: number[] = [];
    const scarceIndexes: number[] = [];
    const legacyWaveOneIndexes: number[] = [];
    this.providers.forEach((p, i) => {
      if (isGatedScarce(p)) {
        scarceIndexes.push(i);
        return;
      }
      legacyWaveOneIndexes.push(i);
      if (isFreeTier(p)) freeIndexes.push(i);
      else paidIndexes.push(i);
    });

    // Positional, so the first-wins merge precedence below is registration order regardless of
    // which wave a provider ran in (and regardless of duplicate provider names).
    const results: ProviderRun[] = this.providers.map((p) => ({ name: p.name, data: {} }));

    const {
      collectFilledFields,
      symbolHasCoverageGap,
      buildEnrichmentCoverageReport
    } = await import("./enrichment-coverage");

    const buildFilledBySymbol = (providerIndexes: number[]): Map<string, Set<string>> => {
      const filledBySymbol = new Map<string, Set<string>>();
      for (const symbol of normalized) {
        filledBySymbol.set(symbol, collectFilledFields(results, symbol, providerIndexes));
      }
      return filledBySymbol;
    };

    const coveredFieldsFrom = (filledBySymbol: Map<string, Set<string>>): Record<string, ReadonlySet<string>> => {
      const coveredFields: Record<string, ReadonlySet<string>> = {};
      for (const [symbol, filled] of filledBySymbol) coveredFields[symbol] = filled;
      return coveredFields;
    };

    if (freeFirstOn) {
      // ── Wave A: free / keyless / RapidAPI-free-tier ─────────────────────────
      const freeProviders = freeIndexes.map((i) => this.providers[i]);
      let freeRuns: ProviderRun[];
      if (enrichmentShortCircuitEnabled()) {
        // Coverage hint still comes from App A's result before the keyed wave.
        // Do not await congress.trade alone — a 404/empty App A must not latch
        // gather while Yahoo/Finnhub sit idle (live `9d71dda4` 01:01:53Z).
        const congressProvider = freeProviders.find((p) => p.name === "congress.trade");
        const otherFree = freeProviders.filter((p) => p.name !== "congress.trade");
        const [appAResult, ...otherResults] = await Promise.all([
          congressProvider
            ? run(congressProvider, normalized)
            : Promise.resolve({
                name: "congress.trade",
                data: {} as Record<string, SymbolEnrichment>
              } satisfies ProviderRun),
          ...otherFree.map((p) => run(p, normalized))
        ]);
        const byName = new Map<string, ProviderRun>();
        for (const r of [appAResult, ...otherResults]) byName.set(r.name, r);
        freeRuns = freeProviders.map((p) => byName.get(p.name) ?? { name: p.name, data: {} });
      } else {
        freeRuns = await Promise.all(freeProviders.map((p) => run(p, normalized)));
      }
      freeIndexes.forEach((providerIndex, k) => {
        results[providerIndex] = freeRuns[k];
      });

      // One retry for free providers that threw — transient 429/timeout must not permanently
      // suppress the keyless floor before paid/scarce failover runs.
      const retryIndexes = freeIndexes.filter((providerIndex) => results[providerIndex].failure);
      if (
        retryIndexes.length > 0 &&
        !enrichmentPlanForDeadline(context?.deadlineAt).skipKeyedWave
      ) {
        const retries = await Promise.all(
          retryIndexes.map(async (providerIndex) => ({
            providerIndex,
            run: await run(this.providers[providerIndex], normalized)
          }))
        );
        for (const { providerIndex, run: providerRun } of retries) {
          // Keep the retry only when it recovered; otherwise preserve the original failure receipt.
          if (!providerRun.failure) results[providerIndex] = providerRun;
        }
      }

      // ── Wave B: keyed non-scarce (costTier paid = has a key), gap-only ──────
      // Skip when remaining gather budget cannot finish Finnhub's paced queue
      // before the 8-minute wall (board 06df80cf leftover).
      // Options IV / put-call stay out of WAVE_B_GAP_FIELDS so a missing IV does not
      // wake Finnhub.  Keyed options fallbacks still run here, only for symbols the
      // free wave left blank on nearTheMoneyIv or putCallRatio.
      throwIfEnrichmentAborted(context?.signal);
      if (
        !enrichmentPlanForDeadline(context?.deadlineAt).skipKeyedWave &&
        paidIndexes.length > 0
      ) {
        const filledAfterFree = buildFilledBySymbol(freeIndexes);
        const coreGapSymbols = normalized.filter((symbol) =>
          symbolHasCoverageGap(filledAfterFree.get(symbol) ?? new Set(), WAVE_B_GAP_FIELDS)
        );
        const optionsFieldSet = new Set<string>(COVERAGE_OPTIONS_METRICS_FIELDS);
        const isOptionsMetricsProvider = (fields: readonly string[] | undefined): boolean =>
          !!fields && fields.length > 0 && fields.every((field) => optionsFieldSet.has(field));
        const optionsGapSymbols = normalized.filter((symbol) => {
          const filled = filledAfterFree.get(symbol) ?? new Set<string>();
          return COVERAGE_OPTIONS_METRICS_FIELDS.some((field) => !filled.has(field));
        });
        if (coreGapSymbols.length > 0 || optionsGapSymbols.length > 0) {
          const coveredFields = coveredFieldsFrom(filledAfterFree);
          // Analyst-source hint from App A when present (same semantics as short-circuit).
          const analystSource: Record<string, string> = {};
          const congressIdx = freeIndexes.find((i) => this.providers[i].name === "congress.trade");
          if (congressIdx !== undefined) {
            for (const s of coreGapSymbols) {
              const e = results[congressIdx].data[s];
              const srcKey = e?.analystBySource ? Object.keys(e.analystBySource)[0] : undefined;
              if (srcKey) analystSource[s] = srcKey;
            }
          }
          const paidContext: EnrichmentContext = {
            coveredFields,
            analystSource,
            signal: context?.signal,
            deadlineAt: context?.deadlineAt
          };
          const paidRuns = await Promise.all(
            paidIndexes.map((providerIndex) => {
              const provider = this.providers[providerIndex];
              const fields = provider.suppliesFields;
              const targets = isOptionsMetricsProvider(fields)
                ? optionsGapSymbols.filter((symbol) => {
                    const filled = filledAfterFree.get(symbol) ?? new Set<string>();
                    return (fields ?? []).some((field) => !filled.has(field));
                  })
                : fields && fields.length > 0
                  ? coreGapSymbols.filter((symbol) => {
                      const filled = filledAfterFree.get(symbol) ?? new Set<string>();
                      return paidProviderHasUsefulWaveBGap(fields as readonly string[], filled);
                    })
                  : coreGapSymbols;
              if (targets.length === 0) {
                return Promise.resolve({ name: provider.name, data: {} } as ProviderRun);
              }
              return run(provider, targets, paidContext);
            })
          );
          paidIndexes.forEach((providerIndex, k) => {
            results[providerIndex] = paidRuns[k];
          });
        }
      }
    } else if (enrichmentShortCircuitEnabled()) {
      // Legacy short-circuit: do not await congress.trade alone.  Live `9d71dda4`
      // 502'd App A in the same window as gather; Yahoo/Finnhub must keep
      // running so Green can start.  Paid providers run without an App A hint
      // on this path (free-first, default ON, still uses the two-wave planner).
      const waveOneProviders = legacyWaveOneIndexes.map((i) => this.providers[i]);
      const congressProvider = waveOneProviders.find((p) => p.name === "congress.trade");
      const otherProviders = waveOneProviders.filter((p) => p.name !== "congress.trade");
      const [appAResult, ...otherResults] = await Promise.all([
        congressProvider
          ? run(congressProvider, normalized)
          : Promise.resolve({
              name: "congress.trade",
              data: {} as Record<string, SymbolEnrichment>
            } satisfies ProviderRun),
        ...otherProviders.map((p) => run(p, normalized))
      ]);
      const byName = new Map<string, ProviderRun>();
      for (const r of [appAResult, ...otherResults]) byName.set(r.name, r);
      const waveOneRuns = waveOneProviders.map((p) => byName.get(p.name) ?? { name: p.name, data: {} });
      legacyWaveOneIndexes.forEach((providerIndex, k) => {
        results[providerIndex] = waveOneRuns[k];
      });
    } else {
      // Legacy default: every non-scarce provider over every symbol in parallel.
      const waveOneRuns = await Promise.all(
        legacyWaveOneIndexes.map((i) => run(this.providers[i], normalized))
      );
      legacyWaveOneIndexes.forEach((providerIndex, k) => {
        results[providerIndex] = waveOneRuns[k];
      });
    }

    throwIfEnrichmentAborted(context?.signal);
    if (
      !enrichmentPlanForDeadline(context?.deadlineAt).skipScarceWave &&
      scarceIndexes.length > 0
    ) {
      // Prior waves' actual fills. A provider that threw contributed `{}`, so its fields read as
      // NOT covered and the scarce tier can still step in — failure must never suppress failover.
      const priorIndexes = freeFirstOn
        ? [...freeIndexes, ...paidIndexes]
        : legacyWaveOneIndexes;
      const filledBySymbol = buildFilledBySymbol(priorIndexes);
      const coveredFields = coveredFieldsFrom(filledBySymbol);
      const scarceContext: EnrichmentContext = {
        coveredFields,
        signal: context?.signal,
        deadlineAt: context?.deadlineAt
      };
      const scarceRuns = await Promise.all(
        scarceIndexes.map(async (providerIndex) => {
          const provider = this.providers[providerIndex];
          const fields = provider.suppliesFields ?? [];
          const gaps = normalized.filter((symbol) => {
            const filled = filledBySymbol.get(symbol) ?? new Set<string>();
            if (!fields.some((field) => !filled.has(field as string))) return false;
            return scarceProviderHasUsefulGap(provider.name, fields as readonly string[], filled);
          });
          if (gaps.length === 0) return { providerIndex, run: { name: provider.name, data: {} } as ProviderRun };
          return { providerIndex, run: await run(provider, gaps, scarceContext) };
        })
      );
      for (const { providerIndex, run: providerRun } of scarceRuns) results[providerIndex] = providerRun;
    }
    const merged: Record<string, SymbolEnrichment> = {};

    for (const symbol of normalized) {
      const base: SymbolEnrichment = {};
      const sources: Partial<EnrichmentSources> = {};
      const fieldDates: Partial<Record<keyof EnrichmentSources, string>> = {};
      const fieldObservations: EnrichmentFieldObservations = {};
      const providerFailures: Record<string, ProviderFailureReceipt> = {};
      const scalarCandidates: Partial<Record<EnrichmentSourcedField, FieldObservationCandidate<unknown>[]>> = {};
      const cascadeFetchedAt = new Date().toISOString();
      let currentRecord: SymbolEnrichment | undefined;
      let currentRegistrationOrder = 0;
      const analystBySource: Record<string, AnalystRatingDetail> = {};
      // Which provider supplied the SURVIVING entry for each analyst source-key (last
      // writer wins, mirroring Object.assign). Used to credit contributors only after
      // de-dupe — a provider whose entry is overwritten by a same-source provider
      // supplied no final value and must not appear in MarketScan.source.
      const analystKeyOwner: Record<string, string> = {};
      const analystKeyOrder: Record<string, number> = {};
      let analystRegistrationOrder = 0;

      const takeScalar = <K extends EnrichmentSourcedField>(
        field: K,
        sourceName: string,
        value: SymbolEnrichment[K] | undefined
      ) => {
        const supplied = currentRecord?.fieldObservations?.[field] as FieldObservation<SymbolEnrichment[K]> | undefined;
        // Empty arrays/strings are not real fills — e.g. headlines: [] must not first-win and
        // block a scarce failover that has real headlines (see enrichment-scarce-tier-gate test).
        // Align with enrichment-coverage.isFilledEnrichmentValue.
        const usableValue =
          value !== undefined &&
          value !== null &&
          !(Array.isArray(value) && value.length === 0) &&
          !(typeof value === "string" && value.trim().length === 0);
        if (usableValue || supplied) {
          // Always stamp source + fetchedAt.  asOf is the provider's own claim about when the value was
          // valid (fieldObservations / fieldDates / observedAt / record asOf) and is NEVER fabricated
          // from the cascade clock: with no provider timestamp it stays undefined and fetchedAt records
          // when we retrieved it.  Downstream persistence (db-fundamentals recordsFromEnrichmentMap)
          // falls back to fetchedAt for the NOT NULL as_of column.
          // Capability / preference notes: source-capability-matrix.ts
          const resolvedValue = usableValue ? value : supplied?.value;
          const asOf =
            supplied?.asOf ??
            currentRecord?.fieldDates?.[field] ??
            (field === "asOf" && typeof resolvedValue === "string" ? resolvedValue : undefined) ??
            supplied?.observedAt ??
            (field === "asOf" ? undefined : currentRecord?.asOf);
          const observation: FieldObservation<unknown> = {
            ...supplied,
            value: resolvedValue,
            source: supplied?.source ?? sourceName,
            upstreamFamily: supplied?.upstreamFamily ?? sourceName,
            observedAt: supplied?.observedAt ?? (field === "asOf" ? undefined : currentRecord?.asOf),
            fetchedAt: supplied?.fetchedAt ?? cascadeFetchedAt,
            asOf,
            status: supplied?.status ?? "ok"
          };
          const candidates: FieldObservationCandidate<unknown>[] = scalarCandidates[field] ?? [];
          candidates.push({
            observation,
            providerName: sourceName,
            registrationOrder: currentRegistrationOrder
          });
          scalarCandidates[field] = candidates;
        }
        if (base[field] === undefined && usableValue) {
          base[field] = value;
          sources[field] = sourceName;
          writeProviderFieldCache(sourceName, symbol, field, value);
        }
      };

      for (const [registrationOrder, { name, data, failure }] of results.entries()) {
        currentRegistrationOrder = registrationOrder;
        if (failure) providerFailures[name] = failure;
        const r = data[symbol];
        if (!r) continue;
        currentRecord = r;
        // DELAYED-TAPE METADATA (not a sourced scalar): the Alpaca snapshot
        // provider is seated FIRST (tier 1) and is the only provider that
        // carries tape metadata, so the first writer wins — exactly like the
        // price-family scalars above.  These fields are the contract that lets
        // `applyEnrichment` age a ~900s-old `delayed_sip` print with the
        // delayed-tape rules instead of the realtime-stale bar.
        if (base.expectedDelaySec === undefined && typeof r.expectedDelaySec === "number") {
          base.expectedDelaySec = r.expectedDelaySec;
          base.delayToleranceSec = r.delayToleranceSec;
          if (r.venuePriceAuthoritative !== undefined) {
            base.venuePriceAuthoritative = r.venuePriceAuthoritative;
          }
        }
        if (base.fetchedAt === undefined && r.fetchedAt !== undefined) {
          base.fetchedAt = r.fetchedAt;
        }
        if (base.priceDelayLabel === undefined && r.priceDelayLabel !== undefined) {
          base.priceDelayLabel = r.priceDelayLabel;
        }
        takeScalar("price", name, r.price);
        takeScalar("bid", name, r.bid);
        takeScalar("ask", name, r.ask);
        takeScalar("bidSize", name, r.bidSize);
        takeScalar("askSize", name, r.askSize);
        takeScalar("prevClose", name, r.prevClose);
        takeScalar("open", name, r.open);
        takeScalar("high", name, r.high);
        takeScalar("low", name, r.low);
        takeScalar("netChange", name, r.netChange);
        takeScalar("intradayChangePct", name, r.intradayChangePct);
        takeScalar("vwap", name, r.vwap);
        takeScalar("asOf", name, r.asOf);
        takeScalar("sentiment", name, r.sentiment);
        takeScalar("peRatio", name, r.peRatio);
        takeScalar("sector", name, r.sector);
        takeScalar("industry", name, r.industry);
        takeScalar("volume", name, r.volume);
        takeScalar("marketCap", name, r.marketCap);
        takeScalar("dividendYield", name, r.dividendYield);
        takeScalar("eps", name, r.eps);
        takeScalar("companyName", name, r.companyName);
        takeScalar("pbRatio", name, r.pbRatio);
        takeScalar("shortPercentOfFloat", name, r.shortPercentOfFloat);
        // The second source's short read is CARRIED (not first-wins) so the disagreement check below
        // can compare it against the primary. Keep the first non-undefined one.
        if (base.shortPercentOfFloatSecondary === undefined && r.shortPercentOfFloatSecondary !== undefined) {
          base.shortPercentOfFloatSecondary = r.shortPercentOfFloatSecondary;
        }
        takeScalar("beta", name, r.beta);
        takeScalar("fiftyTwoWeekHigh", name, r.fiftyTwoWeekHigh);
        takeScalar("fiftyTwoWeekLow", name, r.fiftyTwoWeekLow);
        takeScalar("insiderSentiment", name, r.insiderSentiment);
        takeScalar("fcfYield", name, r.fcfYield);
        takeScalar("debtToEquity", name, r.debtToEquity);
        takeScalar("epsGrowth", name, r.epsGrowth);
        takeScalar("senateTrades", name, r.senateTrades);
        takeScalar("daysToEarnings", name, r.daysToEarnings);
        takeScalar("institutionOwnershipPct", name, r.institutionOwnershipPct);
        takeScalar("insiderOwnershipPct", name, r.insiderOwnershipPct);
        takeScalar("pegRatio", name, r.pegRatio);
        takeScalar("enterpriseToEbitda", name, r.enterpriseToEbitda);
        takeScalar("epsEstimateThisQ", name, r.epsEstimateThisQ);
        takeScalar("revenueEstimateThisQ", name, r.revenueEstimateThisQ);
        takeScalar("epsSurpriseLastQ", name, r.epsSurpriseLastQ);
        takeScalar("nearTheMoneyIv", name, r.nearTheMoneyIv);
        takeScalar("putCallRatio", name, r.putCallRatio);
        takeScalar("targetMean", name, r.targetMean);
        takeScalar("targetHigh", name, r.targetHigh);
        takeScalar("targetLow", name, r.targetLow);
        takeScalar("targetMedian", name, r.targetMedian);
        takeScalar("returnOnEquity", name, r.returnOnEquity);
        takeScalar("returnOnAssets", name, r.returnOnAssets);
        takeScalar("revenueGrowth", name, r.revenueGrowth);
        takeScalar("freeCashFlowYield", name, r.freeCashFlowYield);
        takeScalar("grossProfitMargin", name, r.grossProfitMargin);
        takeScalar("congressTradesQuiver", name, r.congressTradesQuiver);
        takeScalar("insiderTradesQuiver", name, r.insiderTradesQuiver);
        takeScalar("govContractsQuiver", name, r.govContractsQuiver);
        takeScalar("lobbyingQuiver", name, r.lobbyingQuiver);
        takeScalar("patentsQuiver", name, r.patentsQuiver);
        // sharesOutstanding was in EMPTY_SOURCED / EnrichmentSourcedField but never takeScalar'd —
        // providers (e.g. SEC XBRL, Wisesheets) returned it and applyEnrichment could carry it, yet
        // cascade merge dropped it and never wrote source/asOf into symbol_field_latest.
        takeScalar("sharesOutstanding", name, r.sharesOutstanding);
        // Headlines: first-wins array (takeScalar also first-wins on base[field] === undefined).
        // Stamping source + observation time so the durable store never records source=unknown.
        // See source-capability-matrix.ts data point "headlines" for provider preference notes.
        takeScalar("headlines", name, r.headlines);
        // Collect every provider's analyst read. Defer crediting it as a contributor:
        // if its entry is overwritten by a same-source provider that runs later (same
        // analystBySource key), it supplied no FINAL value. Track the last writer per key.
        if (r.analystBySource && Object.keys(r.analystBySource).length > 0) {
          for (const [k, v] of Object.entries(r.analystBySource)) {
            analystBySource[k] = v;
            analystKeyOwner[k] = name;
            analystKeyOrder[k] = analystRegistrationOrder++;
          }
        }
      }

      // Preserve legacy first-wins behavior when no provider exposes metadata (the
      // deterministic tie-breaker is registration order), while allowing explicit
      // field receipts to prefer a fresher, more reliable, or more direct fact.
      for (const field of Object.keys(EMPTY_SOURCED) as EnrichmentSourcedField[]) {
        const candidates = scalarCandidates[field] ?? [];
        const selected = arbitrateFieldObservation(field, candidates);
        if (selected) {
          (base as Record<string, unknown>)[field] = selected.observation.value;
          sources[field] = selected.providerName;
          fieldObservations[field] = selected.observation;
          this.contributingNames.add(selected.providerName);
          continue;
        }
        const cachedField = QUOTE_FAMILY_FIELDS.has(field)
          ? undefined
          : readProviderFieldCacheForSymbol(symbol, field);
        if (cachedField) {
          (base as Record<string, unknown>)[field] = cachedField.value;
          sources[field] = cachedField.provider;
          fieldObservations[field] = {
            value: cachedField.value,
            source: cachedField.provider,
            upstreamFamily: cachedField.provider,
            fetchedAt: cascadeFetchedAt,
            status: "stale"
          };
          this.contributingNames.add(cachedField.provider);
          continue;
        }
        const unavailable = candidates.find((candidate) => candidate.observation.status !== "ok" && candidate.observation.status !== "stale");
        fieldObservations[field] = unavailable?.observation ?? {
          source: "enrichment-cascade",
          upstreamFamily: "enrichment-cascade",
          fetchedAt: cascadeFetchedAt,
          status: Object.keys(providerFailures).length === results.length ? "failed" : "no_match"
        };
      }

      // A source can republish the same upstream analyst consensus under a different
      // display key. Keep one deterministic (last registered) read per upstream family
      // before blending, so a redistribution cannot count as a second analyst vote.
      const analystFamilyCandidates: UpstreamFamilyCandidate<{ detail: AnalystRatingDetail; owner: string }>[] =
        Object.entries(analystBySource).map(([key, detail]) => ({
          key,
          upstreamFamily: detail.upstreamFamily ?? key,
          value: { detail, owner: analystKeyOwner[key] },
          registrationOrder: analystKeyOrder[key] ?? 0
        }));
      const dedupedAnalysts = dedupeUpstreamFamilies(analystFamilyCandidates);
      for (const key of Object.keys(analystBySource)) {
        delete analystBySource[key];
        delete analystKeyOwner[key];
      }
      for (const candidate of dedupedAnalysts) {
        analystBySource[candidate.key] = candidate.value.detail;
        analystKeyOwner[candidate.key] = candidate.value.owner;
      }

      // A "congress.trade"-keyed entry is a SOURCE-UNKNOWN blended aggregate (App A's
      // donated analyst[] rows carry no per-provider source). When granular per-source
      // votes exist alongside it, those supersede it — counting the aggregate too would
      // double-count the same upstream FMP/Finnhub/Yahoo consensus. Drop it in that case;
      // keep it only when it's the lone analyst signal.
      if (analystBySource["congress.trade"] && Object.keys(analystBySource).length > 1) {
        delete analystBySource["congress.trade"];
        delete analystKeyOwner["congress.trade"];
      }

      // Blend analyst scores across all sources that reported one.
      const detail = Object.values(analystBySource);
      if (detail.length > 0) {
        const blended = detail.reduce((sum, d) => sum + d.score, 0) / detail.length;
        base.analystScore = Math.round(blended);
        base.analystRating = labelFromAnalystScore(blended);
        base.analystBySource = analystBySource;
        sources.analystRating = Object.keys(analystBySource).length > 1 ? "blended" : Object.keys(analystBySource)[0];
        fieldObservations.analystRating = {
          value: base.analystRating,
          source: sources.analystRating,
          upstreamFamily: "analyst-consensus",
          fetchedAt: cascadeFetchedAt,
          status: "ok"
        };
        // Credit only the providers whose analyst entry SURVIVED the de-dupe.
        for (const owner of new Set(Object.values(analystKeyOwner))) this.contributingNames.add(owner);
      }

      // Prefer a REAL model sentiment (Alpha Vantage NEWS_SENTIMENT) over the keyword-proxy
      // sentiment that Finnhub/Alpaca synthesize via scoreHeadlines. The first-wins takeScalar
      // above lets the proxy win because Finnhub runs earlier; override here when AV returned a
      // numeric model score for this symbol (falls back to the proxy when AV has none).
      const avSentiment = results.find((res) => res.name === "alpha-vantage")?.data[symbol]?.sentiment;
      if (typeof avSentiment === "number") {
        base.sentiment = avSentiment;
        sources.sentiment = "alpha-vantage";
        const avReceipt = results.find((res) => res.name === "alpha-vantage")?.data[symbol]?.fieldObservations?.sentiment;
        fieldObservations.sentiment = {
          ...avReceipt,
          value: avSentiment,
          source: avReceipt?.source ?? "alpha-vantage",
          upstreamFamily: avReceipt?.upstreamFamily ?? "alpha-vantage",
          observedAt: avReceipt?.observedAt,
          fetchedAt: avReceipt?.fetchedAt ?? cascadeFetchedAt,
          status: avReceipt?.status ?? "ok"
        };
        this.contributingNames.add("alpha-vantage");
      }

      // Short-interest cross-check: when the primary (Yahoo-first) shortPercentOfFloat and the SECOND
      // source's independent read (Massive/FINRA) disagree by more than SHORT_INTEREST_DISAGREEMENT_PCT_PT
      // percentage points, record a disagreement note surfaced as an evidence bulletin — rather than
      // silently trusting one source. We keep the first-wins primary value; only the flag is added. Both
      // must be present, and the primary must not itself be the second source (defensive; Massive only
      // supplies the carrier, never the first-wins shortPercentOfFloat).
      if (
        typeof base.shortPercentOfFloat === "number" &&
        typeof base.shortPercentOfFloatSecondary === "number" &&
        sources.shortPercentOfFloat !== "massive"
      ) {
        const delta = Math.abs(base.shortPercentOfFloat - base.shortPercentOfFloatSecondary);
        if (delta >= shortInterestDisagreementThresholdPct()) {
          const primarySrc = sources.shortPercentOfFloat ?? "primary";
          base.shortInterestDisagreement =
            `Short interest disagreement: ${primarySrc} ${base.shortPercentOfFloat.toFixed(1)}% vs ` +
            `massive ${base.shortPercentOfFloatSecondary.toFixed(1)}% (${delta.toFixed(1)}pp apart).`;
          if (fieldObservations.shortPercentOfFloat) {
            fieldObservations.shortPercentOfFloat = {
              ...fieldObservations.shortPercentOfFloat,
              conflict: {
                kind: "value_disagreement",
                summary: base.shortInterestDisagreement,
                competingSources: [primarySrc, "massive"]
              }
            };
          }
          this.contributingNames.add("massive");
        }
      }
      // The carrier never leaves the cascade — it exists only to compute the flag above.
      delete base.shortPercentOfFloatSecondary;

      // SEC XBRL shares × enrichment price when no enrichment provider supplied marketCap.
      // This cannot see the Nasdaq screener cap.  applyEnrichment keeps a positive screener
      // cap and only adopts this derived value when the quote's marketCap is missing or <= 0.
      if (
        (base.marketCap === undefined || base.marketCap <= 0) &&
        typeof base.price === "number" &&
        base.price > 0 &&
        typeof base.sharesOutstanding === "number" &&
        base.sharesOutstanding > 0 &&
        sources.sharesOutstanding === "sec-xbrl"
      ) {
        base.marketCap = Math.round(base.sharesOutstanding * base.price);
        sources.marketCap = "sec-xbrl";
        fieldObservations.marketCap = {
          value: base.marketCap,
          source: "sec-xbrl",
          upstreamFamily: "sec-xbrl",
          fetchedAt: cascadeFetchedAt,
          status: "ok"
        };
        this.contributingNames.add("sec-xbrl");
      }

      base.sources = sources;
      base.fieldObservations = fieldObservations;
      if (Object.keys(providerFailures).length > 0) base.providerFailures = providerFailures;
      merged[symbol] = base;
    }

    const fetchedAtNow = new Date().toISOString();
    const recordsToSave: import("./db-fundamentals").HistoricalFundamentalRecord[] = [];
    for (const [symbol, enrichment] of Object.entries(merged)) {
      if (!enrichment.fieldObservations) continue;
      for (const [field, obs] of Object.entries(enrichment.fieldObservations)) {
        if (typeof obs.value === "number") {
          const effectiveTs = obs.asOf ?? obs.observedAt ?? obs.effectiveAt ?? obs.fetchedAt;
          if (effectiveTs) {
            recordsToSave.push({
              symbol,
              field,
              value: obs.value,
              provider: obs.source,
              effectiveAt: effectiveTs,
              fetchedAt: obs.fetchedAt ?? fetchedAtNow
            });
          }
        }
      }
    }

    // SEC-XBRL branch: point-in-time revision facts (debtToEquity/revenueGrowth) carry their own
    // fiscal_period_end/filed_at/form — richer than the generic fieldObservations loop above,
    // which has no filed date for this provider (sec-xbrl never sets fieldObservations, so
    // `takeScalar` stamps its asOf with the cascade clock, not the SEC filing date). Read the raw
    // per-symbol result straight off `results` (BEFORE the merge above collapsed it into scalars)
    // so the revision chain survives regardless of whether sec-xbrl won the cascade for this field.
    const secXbrlRun = results.find((r) => r.name === "sec-xbrl");
    const revisionsToSave: import("./db-fundamentals").FundamentalRevisionRecord[] = [];
    if (secXbrlRun) {
      for (const [symbol, enrichment] of Object.entries(secXbrlRun.data)) {
        for (const rev of enrichment.revisions ?? []) {
          revisionsToSave.push({ ...rev, symbol, provider: "sec-xbrl" });
        }
      }
    }

    // Dynamic import (not require) so eslint no-require-imports stays clean and unit
    // tests that only partially mock db modules can still no-op when the module is absent.
    // Persist BOTH: append-only numeric history AND shared per-field latest (with its own
    // as_of + fetched_at on every field). The latest store is what interactive scans and
    // other users read when strategy_run audits omit the full MarketScan.
    void import("./db-fundamentals")
      .then((mod) => {
        if (typeof mod.recordHistoricalFundamentals === "function" && recordsToSave.length > 0) {
          mod.recordHistoricalFundamentals(recordsToSave);
        }
        if (typeof mod.recordFundamentalRevision === "function") {
          for (const rev of revisionsToSave) mod.recordFundamentalRevision(rev);
        }
        if (typeof mod.recordsFromEnrichmentMap === "function" && typeof mod.upsertSymbolFieldLatest === "function") {
          const latest = mod.recordsFromEnrichmentMap(merged, fetchedAtNow);
          if (latest.length > 0) mod.upsertSymbolFieldLatest(latest);
        }
      })
      .catch(() => {
        // Silently ignored when db modules are partially mocked in unit tests
      });

    // Persist a field-by-field coverage report for admin/ops (filled / winning source /
    // missing). buildEnrichmentCoverageReport also mirrors into the module-level last-report slot.
    try {
      this.lastCoverageReport = buildEnrichmentCoverageReport(merged, this.activeSources);
    } catch {
      this.lastCoverageReport = null;
    }

    return merged;
  }
}

// Marker set so takeScalar / arbitration covers every EnrichmentSourcedField.
// analystRating is blended after the loop (not first-wins); still listed so arbitration can
// surface no_match when no provider contributed. Prefer source ranks: source-capability-matrix.ts.
const EMPTY_SOURCED: Record<EnrichmentSourcedField, true> = {
  price: true,
  bid: true,
  ask: true,
  bidSize: true,
  askSize: true,
  prevClose: true,
  open: true,
  high: true,
  low: true,
  netChange: true,
  intradayChangePct: true,
  vwap: true,
  asOf: true,
  sentiment: true,
  peRatio: true,
  analystRating: true,
  sector: true,
  industry: true,
  volume: true,
  marketCap: true,
  dividendYield: true,
  eps: true,
  companyName: true,
  pbRatio: true,
  shortPercentOfFloat: true,
  beta: true,
  fiftyTwoWeekHigh: true,
  fiftyTwoWeekLow: true,
  insiderSentiment: true,
  fcfYield: true,
  debtToEquity: true,
  epsGrowth: true,
  senateTrades: true,
  daysToEarnings: true,
  institutionOwnershipPct: true,
  insiderOwnershipPct: true,
  pegRatio: true,
  enterpriseToEbitda: true,
  epsEstimateThisQ: true,
  revenueEstimateThisQ: true,
  epsSurpriseLastQ: true,
  nearTheMoneyIv: true,
  putCallRatio: true,
  targetMean: true,
  targetHigh: true,
  targetLow: true,
  targetMedian: true,
  returnOnEquity: true,
  returnOnAssets: true,
  revenueGrowth: true,
  sharesOutstanding: true,
  freeCashFlowYield: true,
  grossProfitMargin: true,
  congressTradesQuiver: true,
  insiderTradesQuiver: true,
  govContractsQuiver: true,
  lobbyingQuiver: true,
  patentsQuiver: true,
  headlines: true
};

// ── Webull unofficial quote bridge (opt-in, market-data only) ────────────────
// This shells out to scripts/webull_unofficial_quote.py, which uses the community
// tedchou12/webull package without logging in. It is disabled by default and never
// implements broker orders or learning fills.

const WEBULL_UNOFFICIAL_SOURCE = "webull-unofficial";
const DEFAULT_WEBULL_UNOFFICIAL_MAX = 20;

export function webullUnofficialEnabled(): boolean {
  return ["1", "true", "on", "yes"].includes(String(process.env.WEBULL_UNOFFICIAL_ENABLED ?? "").trim().toLowerCase());
}

/** SEC EDGAR XBRL debt/equity enrichment — DEFAULT ON (keyless). Set
 *  `SEC_XBRL_ENRICHMENT_ENABLED=0` to disable. */
export function secXbrlEnrichmentEnabled(): boolean {
  const raw = process.env.SEC_XBRL_ENRICHMENT_ENABLED;
  if (raw === undefined || raw.trim() === "") return true;
  return flagEnabled(raw);
}

/**
 * Percentage-point gap between the primary and the second short-interest source above which the cascade
 * emits a `shortInterestDisagreement` bulletin. Env `SHORT_INTEREST_DISAGREEMENT_PCT_PT`, default 5pp.
 */
export function shortInterestDisagreementThresholdPct(): number {
  const value = Number(process.env.SHORT_INTEREST_DISAGREEMENT_PCT_PT);
  return Number.isFinite(value) && value > 0 ? value : 5;
}

/**
 * Whether the Massive REST second short-interest source runs (the disagreement cross-check). Gated on a
 * MASSIVE_API_KEY being present too (see getEnrichmentProvider) — this flag is the operator OFF-switch
 * for the extra 2 calls/symbol, default ON so a configured Massive key is actually used. Massive is a
 * REAL source (FINRA short interest ÷ free float), unlike the removed dead FMP `/v4/short_interest`.
 */
export function massiveShortInterestEnabled(): boolean {
  const raw = (process.env.MASSIVE_SHORT_INTEREST_ENABLED ?? "").trim().toLowerCase();
  if (raw === "") return true; // default ON when a key is present
  return raw === "1" || raw === "true" || raw === "on" || raw === "yes";
}

/** TTL for a cached Massive short-interest row. FINRA reports on a ~2-week cadence, so a long TTL avoids
 *  needless calls. Env `MASSIVE_SHORT_INTEREST_TTL_MS`, default 12h. */
export function massiveShortInterestTtlMs(): number {
  const value = Number(process.env.MASSIVE_SHORT_INTEREST_TTL_MS);
  return Number.isFinite(value) && value > 0 ? value : 12 * 60 * 60 * 1000;
}

/** Base URL for the Massive REST API. Env `MASSIVE_REST_BASE_URL`, default the verified public host. */
export function massiveRestBaseUrl(): string {
  const raw = (process.env.MASSIVE_REST_BASE_URL ?? "").trim().replace(/\/+$/, "");
  return raw || "https://api.massive.com";
}

// Opt-in Robinhood option-chain enrichment tier (near-the-money IV + put/call ratio). Default OFF —
// Robinhood MCP calls are rate/session sensitive, so this is only wired in on explicit opt-in AND
// when Robinhood is connected (ROBINHOOD_ADAPTER=mcp). Long-TTL, low-frequency by design.
export function robinhoodOptionsEnrichmentEnabled(): boolean {
  return flagEnabled(process.env.ROBINHOOD_OPTIONS_ENRICHMENT_ENABLED);
}

// Opt-in active per-provider circuit breaker: skip an enrichment lane whose db-health status is
// `stoppedWorking`, re-probing only after a backoff window. Default OFF so a bad interaction with a
// currently-working provider can't silently black out data.
export function enrichmentCircuitBreakerEnabled(): boolean {
  return flagEnabled(process.env.ENRICHMENT_CIRCUIT_BREAKER_ENABLED);
}

/** Minutes between re-probe attempts for a lane the circuit breaker has tripped. */
export function enrichmentCircuitBreakerBackoffMinutes(): number {
  const value = Number(process.env.ENRICHMENT_CIRCUIT_BREAKER_BACKOFF_MIN ?? 15);
  return Number.isFinite(value) && value > 0 ? value : 15;
}

// Opt-in: drop Finnhub's per-symbol `stock/recommendation` REST call (5 sub-calls → 4). Analyst ratings
// are already backstopped elsewhere in the cascade (Yahoo `recommendationMean` on the keyless floor, plus
// FMP grades-consensus / Alpha Vantage), so with this on a symbol still gets a blended analyst score from
// other tiers — never a fabricated one. Default OFF so existing scans stay byte-identical (5 calls/symbol).
export function finnhubDropRecommendationEnabled(): boolean {
  return flagEnabled(process.env.FINNHUB_DROP_RECOMMENDATION);
}

// Default 20 is deliberate (unofficial scraping endpoint; burst-sensitive), but the env
// override is unclamped — an operator raising it is making an explicit decision.
function webullUnofficialMaxSymbols(): number {
  const value = Number(process.env.WEBULL_UNOFFICIAL_MAX_SYMBOLS ?? DEFAULT_WEBULL_UNOFFICIAL_MAX);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_WEBULL_UNOFFICIAL_MAX;
  return Math.floor(value);
}

function webullUnofficialTimeoutMs(): number {
  const value = Number(process.env.WEBULL_UNOFFICIAL_TIMEOUT_MS ?? 8000);
  return Number.isFinite(value) && value >= 1000 ? value : 8000;
}

export function parseWebullUnofficialQuote(payload: unknown): SymbolEnrichment {
  if (!payload || typeof payload !== "object" || "_error" in payload) return {};
  const row = payload as Record<string, unknown>;
  // Webull unofficial `close` is the current print.  `preClose` is the prior close and is not a price.
  const last = firstNumber(row, ["pPrice", "price", "lastPrice", "latestPrice", "last", "close"]);
  const bid = firstNumber(row, ["bid", "bidPrice", "bid_price"]);
  const ask = firstNumber(row, ["ask", "askPrice", "ask_price"]);
  const selected = selectObservedQuotePrice({ last, bid, ask });
  const price = selected.price;
  const prevClose = firstNumber(row, ["preClose", "prevClose", "previousClose", "priorClose"]);
  const rawChangePct = firstNumber(row, ["changeRatio", "changePercent", "pctChange", "changePct"]);
  const volume = firstNumber(row, ["volume", "vol", "tradeVolume"]);
  const peRatio = firstNumber(row, ["peTtm", "pe", "peRatio"]);
  const eps = firstNumber(row, ["epsTtm", "eps"]);
  const pbRatio = firstNumber(row, ["pb", "pbRatio", "priceToBook"]);
  const rawDividendYield = firstNumber(row, ["yield", "dividendYield"]);
  const fiftyTwoWeekHigh = firstNumber(row, ["fiftyTwoWkHigh", "high52w", "high52wk", "week52High", "fiftyTwoWeekHigh"]);
  const fiftyTwoWeekLow = firstNumber(row, ["fiftyTwoWkLow", "low52w", "low52wk", "week52Low", "fiftyTwoWeekLow"]);
  const companyName = firstString(row, ["name", "companyName", "disSymbolName"]);
  const asOf = providerObservationIso(
    selected.basis === "last"
      ? firstString(row, ["tradeTime", "timestamp", "time", "updateTime"])
      : selected.basis === "mid"
        ? firstString(row, ["quoteTime", "timestamp", "time", "updateTime"])
        : undefined
  );
  const dividendYield =
    rawDividendYield !== undefined && rawDividendYield >= 0
      ? Math.round((rawDividendYield <= 1 ? rawDividendYield * 100 : rawDividendYield) * 100) / 100
      : undefined;
  const intradayChangePct =
    rawChangePct !== undefined
      ? normalizePercent(rawChangePct)
      : price !== undefined && prevClose !== undefined && prevClose > 0
        ? Math.round(((price - prevClose) / prevClose) * 10000) / 100
        : undefined;

  return {
    ...(price !== undefined && { price }),
    ...(bid !== undefined && { bid }),
    ...(ask !== undefined && { ask }),
    ...(intradayChangePct !== undefined && { intradayChangePct }),
    ...(volume !== undefined && volume > 0 && { volume }),
    ...(peRatio !== undefined && peRatio > 0 && { peRatio }),
    ...(eps !== undefined && { eps }),
    ...(pbRatio !== undefined && pbRatio > 0 && { pbRatio }),
    ...(dividendYield !== undefined && { dividendYield }),
    ...(fiftyTwoWeekHigh !== undefined && fiftyTwoWeekHigh > 0 && { fiftyTwoWeekHigh }),
    ...(fiftyTwoWeekLow !== undefined && fiftyTwoWeekLow > 0 && { fiftyTwoWeekLow }),
    ...(companyName !== undefined && { companyName }),
    ...(asOf !== undefined && { asOf })
  };
}

export class WebullUnofficialEnrichmentProvider implements MarketEnrichmentProvider {
  readonly name = WEBULL_UNOFFICIAL_SOURCE;
  readonly configured = true;

  async enrich(symbols: string[]): Promise<Record<string, SymbolEnrichment>> {
    const normalized = Array.from(new Set(symbols.map(normalizeSymbol))).filter(Boolean).slice(0, webullUnofficialMaxSymbols());
    if (normalized.length === 0) return {};

    const now = Date.now();
    const result: Record<string, SymbolEnrichment> = {};
    const misses: string[] = [];
    for (const symbol of normalized) {
      // Webull unofficial uses no user-stored API key — always shared scope.
      const cached = cache.get(`${this.name}:${symbol}`);
      if (cached && cached.expiresAt > now) result[symbol] = cached.data;
      else misses.push(symbol);
    }
    if (misses.length === 0) return result;

    const python = process.env.WEBULL_UNOFFICIAL_PYTHON || "python3";
    const script = process.env.WEBULL_UNOFFICIAL_SCRIPT || `${process.cwd()}/scripts/webull_unofficial_quote.py`;
    // Usage-only telemetry (never cost — no billed API key, just an unofficial local script): one
    // call per enrich() invocation, matching the single execFile dispatch below (not per symbol).
    try {
      const stdout = await runWebullUnofficialScript(python, script, misses, webullUnofficialTimeoutMs());
      const payload = JSON.parse(stdout || "{}") as Record<string, unknown>;
      for (const symbol of misses) {
        const data = parseWebullUnofficialQuote(payload[symbol]);
        cache.set(`${this.name}:${symbol}`, { expiresAt: expiresAtRespectingMarketClose(new Date(now), ttlMs()), data });
        result[symbol] = data;
      }
      recordProviderCall(this.name, { service: "quote", ok: true });
    } catch {
      recordProviderCall(this.name, { service: "quote", ok: false });
      for (const symbol of misses) result[symbol] = {};
    }
    return result;
  }
}

function runWebullUnofficialScript(
  python: string,
  script: string,
  symbols: string[],
  timeout: number
): Promise<string> {
  return new Promise((resolve, reject) => {
    const requireFn = eval("require") as (id: string) => unknown;
    const childProcess = requireFn("child_process") as {
      execFile: (
        file: string,
        args: string[],
        options: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv },
        callback: (error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => void
      ) => void;
    };
    childProcess.execFile(
      python,
      [script, ...symbols],
      {
        timeout,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, PYTHONUNBUFFERED: "1" }
      },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(String(stdout ?? ""));
      }
    );
  });
}

// ── Robinhood first-party fundamentals (opt-in) ──────────────────────────────
// Sources fundamentals from the authenticated Robinhood MCP `get_equity_fundamentals`
// tool. Only high-confidence fields are mapped (P/E, sector/industry, 52-week range,
// average volume) to avoid unit-ambiguity surprises; verify the raw shape via
// /api/admin/robinhood-probe before relying on it. Inert unless explicitly enabled.

export function robinhoodEnrichmentEnabled(): boolean {
  if (process.env.ROBINHOOD_ADAPTER !== "mcp") return false;
  const flag = String(process.env.ROBINHOOD_ENRICHMENT_ENABLED ?? "on").trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(flag);
}

export function parseRobinhoodFundamentals(row: Record<string, unknown>): SymbolEnrichment {
  const peRatio = firstNumber(row, ["pe_ratio", "peRatio"]);
  const fiftyTwoWeekHigh = firstNumber(row, ["high_52_weeks", "fiftyTwoWeekHigh", "high52Weeks"]);
  const fiftyTwoWeekLow = firstNumber(row, ["low_52_weeks", "fiftyTwoWeekLow", "low52Weeks"]);
  const volume = firstNumber(row, ["average_volume", "average_volume_2_weeks", "volume"]);
  // Deliberately NOT mapping sector/industry: verified live against get_equity_fundamentals
  // (2026-07-01) that Robinhood returns its own idiosyncratic taxonomy (e.g. "Electronic
  // Technology" / "Telecommunications Equipment" for AAPL), not the GICS-style taxonomy the
  // rest of this app uses (Yahoo/Finnhub, and whatever a user configures in
  // policy.sectorCaps). SymbolEnrichment.sector feeds real sector-cap risk enforcement
  // (market.ts merges it into MarketQuote.sector, which policy.ts's sectorForSymbol/
  // sectorCapFor read) — passing Robinhood's raw value through would let it silently win the
  // cascade for a symbol and make that symbol's sector cap stop matching, with no error.
  // Numeric fields (PE, 52-week range, volume) were verified to parse correctly and carry no
  // such taxonomy risk, so only those are mapped.
  return {
    ...(peRatio !== undefined && peRatio > 0 && { peRatio }),
    ...(fiftyTwoWeekHigh !== undefined && fiftyTwoWeekHigh > 0 && { fiftyTwoWeekHigh }),
    ...(fiftyTwoWeekLow !== undefined && fiftyTwoWeekLow > 0 && { fiftyTwoWeekLow }),
    ...(volume !== undefined && volume > 0 && { volume })
  };
}

export class RobinhoodEnrichmentProvider implements MarketEnrichmentProvider {
  readonly name = "robinhood-fundamentals";
  readonly configured = true;
  private readonly scope: CacheScope;

  // SECURITY: the Robinhood OAuth token is per-user. This provider is constructed with the
  // request-scoped userId (see getEnrichmentProvider) and threads it into the fundamentals
  // fetch so user B never resolves user A's ('local') broker token. A pass with no user in
  // scope (undefined) fails closed — it returns empty enrichment rather than borrowing the
  // operator's token for a shared/background scan.
  //
  // The fundamentals themselves (pe_ratio, 52-wk hi/lo, avg volume, sector, industry) are PUBLIC
  // market data — not the user's private account. So, exactly like every other user-keyed source,
  // they are cached consent-pooled: pool tier when the user opted into the reciprocal data pool,
  // otherwise kept private to that user (a `user` keySource is never force-shared without consent).
  constructor(private readonly userId?: string) {
    this.scope = cacheScopeForKeySource("user", userId);
  }

  async enrich(symbols: string[]): Promise<Record<string, SymbolEnrichment>> {
    const normalized = Array.from(new Set(symbols.map(normalizeSymbol))).filter(Boolean).slice(0, maxSymbols());
    if (normalized.length === 0) return {};
    const result: Record<string, SymbolEnrichment> = {};
    // Fail closed when there is no user in scope: a private per-user broker credential must
    // never be sourced from the dev/operator 'local' identity for an anonymous enrichment pass.
    if (!this.userId) {
      for (const symbol of normalized) result[symbol] = {};
      return result;
    }

    const now = Date.now();
    const consented = hasDataPoolConsent(this.userId);
    const misses: string[] = [];
    // Serve from the consent-aware cache first (private → pool-if-consented → shared). A consenting
    // user reads bars/fundamentals another consenting user already fetched, without spending a call.
    for (const symbol of normalized) {
      const cached = readEnrichmentCache("robinhood-fundamentals", symbol, this.userId, consented, now);
      if (cached) result[symbol] = cached.data;
      else misses.push(symbol);
    }
    if (misses.length === 0) return result;

    try {
      const { fetchRobinhoodFundamentals } = await import("./robinhood");
      const raw = await fetchRobinhoodFundamentals(misses, this.userId);
      for (const symbol of misses) {
        const row = raw[symbol];
        const data = row ? parseRobinhoodFundamentals(row) : {};
        if (Object.keys(data).length > 0) {
          writeEnrichmentCache("robinhood-fundamentals", symbol, this.scope, this.userId, data, now + ttlMs());
        }
        result[symbol] = data;
      }
    } catch {
      for (const symbol of misses) result[symbol] = {};
    }
    return result;
  }
}

// ── Alpaca news provider (free Benzinga feed) ────────────────────────────────
// Keyed by Alpaca paper API key+secret (no IP-reputation issues, reliable from servers).
// One batched call returns recent articles tagged with their symbols; we group headlines
// per symbol and derive a sentiment proxy via scoreHeadlines. Supplies headlines + sentiment.

export class AlpacaNewsEnrichmentProvider implements MarketEnrichmentProvider {
  readonly name = "alpaca-news";
  readonly configured = true;
  private readonly base = "https://data.alpaca.markets/v1beta1/news";
  private readonly scope: CacheScope;
  private readonly keySource: ApiKeySource;

  constructor(
    private readonly apiKey: string,
    private readonly apiSecret?: string,
    keySource: ApiKeySource = "env",
    private readonly userId?: string
  ) {
    this.scope = cacheScopeForKeySource(keySource, userId);
    this.keySource = keySource;
  }

  async enrich(symbols: string[]): Promise<Record<string, SymbolEnrichment>> {
    const aliasesByCanonical = new Map<string, Set<string>>();
    for (const rawSymbol of symbols) {
      const requested = normalizeSymbol(rawSymbol);
      const canonical = fromAlpacaSymbol(toAlpacaSymbol(requested));
      if (!canonical) continue;
      const aliases = aliasesByCanonical.get(canonical) ?? new Set<string>();
      aliases.add(canonical);
      if (requested) aliases.add(requested);
      aliasesByCanonical.set(canonical, aliases);
    }
    const normalized = Array.from(aliasesByCanonical.keys()).slice(0, maxSymbols());
    if (normalized.length === 0) return {};

    const now = Date.now();
    const consented = hasDataPoolConsent(this.userId ?? "local");
    const result: Record<string, SymbolEnrichment> = {};
    const misses: string[] = [];
    const addRequestedAliases = () => {
      for (const [canonical, aliases] of aliasesByCanonical) {
        const data = result[canonical];
        if (!data) continue;
        for (const alias of aliases) {
          if (!result[alias]) result[alias] = data;
        }
      }
      return result;
    };
    for (const symbol of normalized) {
      const cached = readEnrichmentCache("alpaca-news", symbol, this.userId, consented, now);
      if (cached) {
        result[symbol] = cached.data;
        continue;
      }
      // Push-first: if the WebSocket worker has fresh streamed headlines for this symbol, use
      // them and skip the REST call. Falls back to REST when the stream is off/has nothing.
      const streamed = getStreamedHeadlines(symbol, ttlMs());
      if (streamed && streamed.length > 0) {
        const data: SymbolEnrichment = { headlines: streamed, sentiment: scoreHeadlines(streamed) };
        // Streamed headlines come from a shared websocket feed — always shared scope.
        writeEnrichmentCache("alpaca-news", symbol, "shared", this.userId, data, now + ttlMs());
        result[symbol] = data;
        continue;
      }
      misses.push(symbol);
    }
    if (misses.length === 0) return addRequestedAliases();

    try {
      // Single batched request: Alpaca tags every article with the symbols it mentions. Alpaca
      // requires dot notation for share classes (BRK.B, not our internal BRK-B) in the filter.
      const url = `${this.base}?symbols=${encodeURIComponent(misses.map(toAlpacaSymbol).join(","))}&limit=50&sort=desc`;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      let articles: Array<{ headline?: string; symbols?: string[] }> = [];
      try {
        const headers: Record<string, string> = {
          accept: "application/json"
        };
        if (this.apiSecret) {
          headers["APCA-API-KEY-ID"] = this.apiKey;
          headers["APCA-API-SECRET-KEY"] = this.apiSecret;
        } else {
          headers["Authorization"] = `Bearer ${this.apiKey}`;
        }
        const response = await fetchWithRetry(url, {
          headers,
          cache: "no-store",
          signal: controller.signal
        }, { service: this.name, keySource: this.keySource, userId: this.userId });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const json = (await response.json()) as { news?: Array<{ headline?: string; symbols?: string[] }> };
        articles = Array.isArray(json.news) ? json.news : [];
      } finally {
        clearTimeout(timeout);
      }

      const headlinesBySymbol = new Map<string, string[]>();
      for (const article of articles) {
        const headline = typeof article.headline === "string" ? article.headline.trim() : "";
        if (!headline) continue;
        for (const raw of article.symbols ?? []) {
          // Alpaca tags articles with its own dot notation (BRK.B) — convert back to our
          // hyphenated internal format before matching against `misses`.
          const symbol = fromAlpacaSymbol(raw);
          if (!symbol || !misses.includes(symbol)) continue;
          const list = headlinesBySymbol.get(symbol) ?? [];
          if (list.length < 5 && !list.includes(headline)) list.push(headline);
          headlinesBySymbol.set(symbol, list);
        }
      }

      for (const symbol of misses) {
        const headlines = headlinesBySymbol.get(symbol) ?? [];
        const data: SymbolEnrichment = headlines.length > 0 ? { headlines, sentiment: scoreHeadlines(headlines) } : {};
        if (headlines.length > 0) {
          writeEnrichmentCache("alpaca-news", symbol, this.scope, this.userId, data, now + ttlMs());
        }
        result[symbol] = data;
      }
    } catch {
      for (const symbol of misses) result[symbol] = {};
    }
    return addRequestedAliases();
  }
}

// ── Alpaca snapshot provider (real bid/ask, price, volume, vwap, intraday change) ──
// Uses Alpaca's batch /v2/stocks/snapshots endpoint. The data feed defaults to
// IEX (free tier) and is configurable via ALPACA_DATA_FEED (iex|sip|otc).
// One request covers all scan symbols (chunked at 100 per call).
// Maps: price = latestTrade.p ?? dailyBar.c, bid = latestQuote.bp,
//       ask = latestQuote.ap, volume = dailyBar.v, vwap = dailyBar.vw,
//       intradayChangePct = (dailyBar.c − prevDailyBar.c) / prevDailyBar.c * 100.
// Only sets a field when the source value is present and > 0 — never fabricates.
// This is the fix for fabricated ±0.1% bid/ask spreads in the Market Scan panel.

const ALPACA_SNAPSHOT_CHUNK = 100; // Alpaca batch limit per request

// Data feed for the snapshot endpoint. The free plan only has IEX; SIP returns
// HTTP 403 ("subscription does not permit querying recent SIP data") unless the
// account has a paid SIP subscription. Configurable via ALPACA_DATA_FEED; any
// value outside the allowed set falls back to "iex".
//
// `delayed_sip` is deliberately NOT selectable through this global env var:
// the delayed tape is an ACCOUNT decision (Alpaca PAPER), and a process-wide
// switch would silently repoint every other account's tape.  Use
// `alpacaSnapshotFeedForAccount` / the provider's `feed` option instead.
const ALPACA_ALLOWED_FEEDS = ["iex", "sip", "otc"] as const;
export function alpacaDataFeed(): (typeof ALPACA_ALLOWED_FEEDS)[number] {
  const raw = String(process.env.ALPACA_DATA_FEED ?? "").trim().toLowerCase();
  return (ALPACA_ALLOWED_FEEDS as readonly string[]).includes(raw)
    ? (raw as (typeof ALPACA_ALLOWED_FEEDS)[number])
    : "iex";
}

/**
 * Account-scoped feed override for the Alpaca snapshot endpoint.
 *
 * Returns `delayed_sip` for the connected Alpaca PAPER account and `undefined`
 * for every other account (which then uses the global `ALPACA_DATA_FEED`).
 */
export function alpacaSnapshotFeedForAccount(
  account: { broker?: string; environment?: string } | null | undefined
): AlpacaMarketDataFeed | undefined {
  return alpacaPaperFeedForAccount(account);
}

export class AlpacaSnapshotEnrichmentProvider implements MarketEnrichmentProvider {
  readonly name = "alpaca-snapshot";
  readonly configured = true;
  private readonly base = "https://data.alpaca.markets/v2/stocks/snapshots";
  private readonly scope: CacheScope;
  private readonly keySource: ApiKeySource;
  /** Account-scoped feed override (e.g. `delayed_sip` for Alpaca PAPER). */
  private readonly feed?: AlpacaMarketDataFeed;
  /**
   * Cache prefix.  Folded with the account/feed identity when an account-scoped
   * feed is in play so a `delayed_sip` snapshot can never be served to — or
   * overwrite — an `iex` snapshot of the same symbol.
   */
  private readonly cachePrefix: string;

  constructor(
    private readonly apiKey: string,
    private readonly apiSecret: string,
    keySource: ApiKeySource = "env",
    private readonly userId?: string,
    options?: { feed?: AlpacaMarketDataFeed; cacheIdentity?: string }
  ) {
    this.scope = cacheScopeForKeySource(keySource, userId);
    this.keySource = keySource;
    this.feed = options?.feed;
    this.cachePrefix = options?.cacheIdentity
      ? `alpaca-snapshot:${options.cacheIdentity}`
      : "alpaca-snapshot";
  }

  /** The feed this provider actually requests. */
  effectiveFeed(): AlpacaMarketDataFeed {
    return this.feed ?? alpacaDataFeed();
  }

  /**
   * Delayed-tape metadata for the ACCOUNT-SCOPED `delayed_sip` tape.
   *
   * Only the Alpaca PAPER tape carries it.  `effectiveFeed()` can only be
   * `delayed_sip` when the account-scoped override set it — the global
   * `ALPACA_DATA_FEED` allowlist (`iex|sip|otc`) rejects it — so this never
   * leaks onto another account's snapshot.
   *
   * `venuePriceAuthoritative` is APPLICABLE here: for the connected Alpaca
   * PAPER account this tape IS the execution venue's tape, so consumers age
   * the snapshot by its retrieval time instead of by the ~900s-old print.
   */
  tapeMetadata(fetchedAt?: string): AlpacaSnapshotTapeMetadata {
    if (this.effectiveFeed() !== ALPACA_PAPER_DELAYED_FEED) return {};
    return {
      expectedDelaySec: ALPACA_PAPER_EXPECTED_DELAY_SEC,
      delayToleranceSec: ALPACA_PAPER_DELAY_TOLERANCE_SEC,
      venuePriceAuthoritative: true,
      ...(fetchedAt !== undefined && { fetchedAt })
    };
  }

  async enrich(symbols: string[]): Promise<Record<string, SymbolEnrichment>> {
    const normalized = Array.from(new Set(symbols.map(normalizeSymbol))).filter(Boolean).slice(0, maxSymbols());
    if (normalized.length === 0) return {};

    const now = Date.now();
    const consented = hasDataPoolConsent(this.userId ?? "local");
    const result: Record<string, SymbolEnrichment> = {};
    const misses: string[] = [];

    for (const symbol of normalized) {
      const cached = readEnrichmentCache(this.cachePrefix, symbol, this.userId, consented, now);
      if (cached) result[symbol] = cached.data;
      else misses.push(symbol);
    }
    if (misses.length === 0) return result;

    // Chunk into batches of up to ALPACA_SNAPSHOT_CHUNK symbols.
    for (let i = 0; i < misses.length; i += ALPACA_SNAPSHOT_CHUNK) {
      const chunk = misses.slice(i, i + ALPACA_SNAPSHOT_CHUNK);
      try {
        // Alpaca requires dot notation for share classes (BRK.B, not our internal BRK-B) — a
        // single unconverted hyphenated symbol in the batch gets the whole chunk rejected with
        // HTTP 400 (confirmed in prod: this was silently failing ~97% of snapshot calls whenever
        // the batch included a symbol like BRK-B from the S&P 500 scan universe).
        const url = `${this.base}?symbols=${encodeURIComponent(chunk.map(toAlpacaSymbol).join(","))}&feed=${this.effectiveFeed()}`;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 8000);
        let snapshots: Record<string, AlpacaSnapshot>;
        try {
          const response = await fetchWithRetry(url, {
            headers: {
              "accept": "application/json",
              "APCA-API-KEY-ID": this.apiKey,
              "APCA-API-SECRET-KEY": this.apiSecret
            },
            cache: "no-store",
            signal: controller.signal
          }, { service: this.name, keySource: this.keySource, userId: this.userId });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          snapshots = (await response.json()) as Record<string, AlpacaSnapshot>;
        } finally {
          clearTimeout(timeout);
        }
        // RETRIEVAL STAMP: when this snapshot was actually pulled.  A delayed
        // tape ages by this stamp, not by its (expected ~900s old) print.
        const fetchedAt = new Date().toISOString();

        for (const symbol of chunk) {
          const snap = snapshots[toAlpacaSymbol(symbol)];
          const data = parseAlpacaSnapshot(snap, this.tapeMetadata(fetchedAt));
          const hasData = Object.keys(data).length > 0;
          if (hasData) {
            // Quote-family TTL (~30s default), NOT the blanket 6h fundamentals ttlMs() — see
            // alpacaSnapshotTtlMs() for why real-time price/bid/ask/volume can't share that cadence.
            writeEnrichmentCache(this.cachePrefix, symbol, this.scope, this.userId, data, now + alpacaSnapshotTtlMs());
          }
          result[symbol] = data;
        }
      } catch (error) {
        console.warn(`[${this.name}] Failed to fetch quotes for ${chunk.join(",")}:`, error);
        for (const symbol of chunk) result[symbol] = {};
      }
    }
    return result;
  }
}

interface AlpacaSnapshot {
  latestTrade?: { p?: number; t?: string };
  latestQuote?: { bp?: number; ap?: number; bs?: number; as?: number; t?: string };
  dailyBar?: { o?: number; h?: number; l?: number; c?: number; v?: number; vw?: number; t?: string };
  prevDailyBar?: { c?: number };
}

/**
 * Tape metadata stamped onto a parsed Alpaca snapshot.
 *
 * Only the ACCOUNT-SCOPED `delayed_sip` tape carries these.  Every other feed
 * (iex / sip / otc) leaves them undefined, so realtime snapshots keep their
 * ordinary semantics.
 */
export interface AlpacaSnapshotTapeMetadata {
  /** Documented publication delay of the tape (Alpaca PAPER `delayed_sip` ≈ 900s). */
  expectedDelaySec?: number;
  /** Tolerance on top of `expectedDelaySec` before lag counts as excess delay. */
  delayToleranceSec?: number;
  /** True when the tape is the ACTIVE execution venue's own tape. */
  venuePriceAuthoritative?: boolean;
  /** Wall-clock ISO when the snapshot was pulled (retrieval stamp). */
  fetchedAt?: string;
}

export function parseAlpacaSnapshot(
  snap: AlpacaSnapshot | undefined | null,
  tape?: AlpacaSnapshotTapeMetadata
): SymbolEnrichment {
  if (!snap) return {};

  const tradePrice = typeof snap.latestTrade?.p === "number" && snap.latestTrade.p > 0 ? snap.latestTrade.p : undefined;
  const barClose = typeof snap.dailyBar?.c === "number" && snap.dailyBar.c > 0 ? snap.dailyBar.c : undefined;

  const bid = typeof snap.latestQuote?.bp === "number" && snap.latestQuote.bp > 0 ? snap.latestQuote.bp : undefined;
  const ask = typeof snap.latestQuote?.ap === "number" && snap.latestQuote.ap > 0 ? snap.latestQuote.ap : undefined;
  const bidSize = typeof snap.latestQuote?.bs === "number" && snap.latestQuote.bs > 0 ? snap.latestQuote.bs : undefined;
  const askSize = typeof snap.latestQuote?.as === "number" && snap.latestQuote.as > 0 ? snap.latestQuote.as : undefined;
  // Last print, then the two-sided mid.  Daily-bar close and the previous
  // close are not the quote, and bid/ask size is not a price.
  const selected = selectObservedQuotePrice({ last: tradePrice, bid, ask });
  const price = selected.price;

  const volume = typeof snap.dailyBar?.v === "number" && snap.dailyBar.v > 0 ? snap.dailyBar.v : undefined;

  // Session VWAP comes free on every snapshot via dailyBar.vw. Only map it when
  // it is a real positive number — never fabricate.
  const vwap = typeof snap.dailyBar?.vw === "number" && snap.dailyBar.vw > 0 ? snap.dailyBar.vw : undefined;

  const open = typeof snap.dailyBar?.o === "number" && snap.dailyBar.o > 0 ? snap.dailyBar.o : undefined;
  const high = typeof snap.dailyBar?.h === "number" && snap.dailyBar.h > 0 ? snap.dailyBar.h : undefined;
  const low = typeof snap.dailyBar?.l === "number" && snap.dailyBar.l > 0 ? snap.dailyBar.l : undefined;

  let intradayChangePct: number | undefined;
  let netChange: number | undefined;
  const prevClose = typeof snap.prevDailyBar?.c === "number" && snap.prevDailyBar.c > 0 ? snap.prevDailyBar.c : undefined;
  const refPrice = barClose ?? price;
  if (refPrice !== undefined && prevClose !== undefined && prevClose > 0) {
    intradayChangePct = Math.round(((refPrice - prevClose) / prevClose) * 10000) / 100;
    netChange = Math.round((refPrice - prevClose) * 100) / 100;
  }

  // The timestamp belongs to the field that won.  A missing observation stays
  // undefined so the staleness gate does not read the fetch clock.
  const asOf = providerObservationIso(
    selected.basis === "last" ? snap.latestTrade?.t : selected.basis === "mid" ? snap.latestQuote?.t : undefined
  );

  return {
    ...(price !== undefined && { price }),
    ...(bid !== undefined && { bid }),
    ...(ask !== undefined && { ask }),
    ...(bidSize !== undefined && { bidSize }),
    ...(askSize !== undefined && { askSize }),
    ...(volume !== undefined && { volume }),
    ...(vwap !== undefined && { vwap }),
    ...(prevClose !== undefined && { prevClose }),
    ...(open !== undefined && { open }),
    ...(high !== undefined && { high }),
    ...(low !== undefined && { low }),
    ...(netChange !== undefined && { netChange }),
    ...(intradayChangePct !== undefined && { intradayChangePct }),
    ...(asOf !== undefined && { asOf }),
    // DELAYED-TAPE METADATA: carried through to `applyEnrichment` so the scan
    // quote is aged by the delayed-tape rules instead of being treated as a
    // realtime-stale observation.
    ...(tape?.expectedDelaySec !== undefined && { expectedDelaySec: tape.expectedDelaySec }),
    ...(tape?.delayToleranceSec !== undefined && { delayToleranceSec: tape.delayToleranceSec }),
    ...(tape?.venuePriceAuthoritative !== undefined && {
      venuePriceAuthoritative: tape.venuePriceAuthoritative
    }),
    // The RETRIEVAL stamp travels with a delayed tape so consumers age it by
    // when it was pulled, never by the (expected ~900s old) trade print.
    ...(tape?.fetchedAt !== undefined && { fetchedAt: tape.fetchedAt })
  };
}

// ── Nasdaq.com public quote info (no API key) ────────────────────────────────
// Keyless JSON endpoint used by nasdaq.com (same family as the delayed screener in
// market.ts). Complements Yahoo when the crumb handshake fails or Yahoo rate-limits.
//
// ONE HTTP call per symbol since the Dec 2026 cascade pass (improvement report item 3): the
// /summary and institutional-holdings sub-calls duplicated Yahoo quoteSummary modules sitting in
// the SAME wave (sector/industry/yield/target/52w, institutionOwnershipPct), tripling this
// provider's request volume (~1,500 keyless calls per full scan, 3+ minutes of pacer latency)
// for fields a free upstream already fills. If a real gap ever justifies restoring them, restore
// the parsers WITH tests and a gap-gate — never as unconditional fanout.
//
// UA must look like a real browser: live-verified 2026-08-05 that the prior contactable
// "compatible; SocraticTrade/1.0" bot UA hangs/times out against api.nasdaq.com while a
// Chrome desktop UA returns 200 on the same host+path. BROWSER_UA is shared with macro/VIX
// and the web-sources scrapers for the same reason.
const NASDAQ_QUOTE_UA = BROWSER_UA;

/** Parse `/api/quote/{sym}/info` — nasdaq-quote's only sub-call since the Dec 2026 pruning. */
export function parseNasdaqQuoteInfo(payload: unknown): SymbolEnrichment {
  const data = (payload as { data?: Record<string, unknown> } | undefined)?.data;
  if (!data) return {};
  const companyName = typeof data.companyName === "string" && data.companyName.trim()
    ? data.companyName.replace(/\s+Common Stock\s*$/i, "").trim()
    : undefined;
  const pd = (data.primaryData ?? {}) as Record<string, unknown>;
  const price = parseRapidApiNumberString(pd.lastSalePrice);
  const intradayChangePct = parseRapidApiNumberString(pd.percentageChange);
  const volume = parseRapidApiNumberString(pd.volume);
  let fiftyTwoWeekHigh: number | undefined;
  let fiftyTwoWeekLow: number | undefined;
  const range = ((data.keyStats as Record<string, unknown> | undefined)?.fiftyTwoWeekHighLow as
    | { value?: string }
    | undefined)?.value;
  if (typeof range === "string" && range.includes("-")) {
    const parts = range.split(/\s*-\s*/).map((part) => parseRapidApiNumberString(part.trim()));
    if (typeof parts[0] === "number") fiftyTwoWeekLow = parts[0];
    if (typeof parts[1] === "number") fiftyTwoWeekHigh = parts[1];
  }
  return {
    ...(companyName !== undefined && companyName && { companyName }),
    ...(price !== undefined && price > 0 && { price }),
    ...(intradayChangePct !== undefined && { intradayChangePct }),
    ...(volume !== undefined && volume >= 0 && { volume }),
    ...(fiftyTwoWeekHigh !== undefined && { fiftyTwoWeekHigh }),
    ...(fiftyTwoWeekLow !== undefined && { fiftyTwoWeekLow })
  };
}

export class NasdaqQuoteEnrichmentProvider implements MarketEnrichmentProvider {
  readonly name = "nasdaq-quote";
  readonly costTier = "free" as const;
  readonly configured = true;

  async enrich(symbols: string[]): Promise<Record<string, SymbolEnrichment>> {
    const normalized = Array.from(new Set(symbols.map(normalizeSymbol))).filter(Boolean).slice(0, maxSymbols());
    if (normalized.length === 0) return {};

    const now = Date.now();
    const result: Record<string, SymbolEnrichment> = {};
    const misses: string[] = [];
    for (const symbol of normalized) {
      const cached = cache.get(`nasdaq-quote:${symbol}`);
      if (cached && cached.expiresAt > now) result[symbol] = cached.data;
      else misses.push(symbol);
    }
    if (misses.length === 0) return result;

    for (let i = 0; i < misses.length; i += CONCURRENCY) {
      const chunk = misses.slice(i, i + CONCURRENCY);
      await Promise.all(
        chunk.map(async (symbol) => {
          try {
            const data = await this.fetchSymbol(symbol);
            if (Object.keys(data).length > 0) {
              cache.set(`nasdaq-quote:${symbol}`, { expiresAt: now + ttlMs(), data });
            }
            result[symbol] = data;
          } catch (error) {
            console.warn(`[${this.name}] Failed to fetch quote for ${symbol}:`, error);
            result[symbol] = {};
          }
        })
      );
    }
    return result;
  }

  private async getJson(path: string): Promise<unknown> {
    return withProviderLimit(this.name, async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      try {
        const res = await fetchWithRetry(
          `https://api.nasdaq.com${path}`,
          {
            cache: "no-store",
            signal: controller.signal,
            headers: {
              Accept: "application/json,text/plain,*/*",
              "User-Agent": NASDAQ_QUOTE_UA,
              Origin: "https://www.nasdaq.com",
              Referer: "https://www.nasdaq.com/"
            }
          },
          { service: this.name, retries: 1 }
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
      } finally {
        clearTimeout(timeout);
      }
    });
  }

  private async fetchSymbol(symbol: string): Promise<SymbolEnrichment> {
    // ONE HTTP call per symbol (improvement report item 3): /info only. The /summary and
    // institutional-holdings sub-calls duplicated Yahoo modules in the same wave and were
    // removed with their parsers — see the provider header comment for the receipts.
    // BRK.B works on Nasdaq's API; BRK-B does not — keep dots.
    const enc = encodeURIComponent(symbol);
    return parseNasdaqQuoteInfo(await this.getJson(`/api/quote/${enc}/info?assetclass=stocks`));
  }
}

// ── Yahoo Finance provider (no API key required) ─────────────────────────────
// Uses Yahoo Finance session-crumb auth to call v10/finance/quoteSummary.
// Provides: sector, industry, P/E, EPS, dividend yield, and analyst rating.

type YfCreds = YahooSessionCreds;

class YahooFinanceEnrichmentProvider implements MarketEnrichmentProvider {
  constructor(private readonly userId?: string) {}
  readonly name = "yahoo-finance";
  /** Keyless floor — always free-wave under the free-first planner. */
  readonly costTier = "free" as const;
  readonly configured = true;

  async enrich(symbols: string[]): Promise<Record<string, SymbolEnrichment>> {
    const normalized = Array.from(new Set(symbols.map(normalizeSymbol))).filter(Boolean).slice(0, maxSymbols());
    if (normalized.length === 0) return {};

    const now = Date.now();
    const result: Record<string, SymbolEnrichment> = {};
    const misses: string[] = [];
    for (const symbol of normalized) {
      // Yahoo Finance uses no user-stored API key — always shared scope.
      const cached = cache.get(`yf:${symbol}`);
      if (cached && cached.expiresAt > now) result[symbol] = cached.data;
      else misses.push(symbol);
    }
    if (misses.length === 0) return result;

    let creds: YfCreds;
    try {
      const resolved = await getYahooSessionCreds(this.userId);
      if (!resolved) {
        logApiHealth({ service: this.name, ok: false, errorText: "Yahoo session cancelled" });
        return result;
      }
      creds = resolved;
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      logApiHealth({ service: this.name, ok: false, errorText: scrubProviderErrorText(appendErrorCause(rawMessage, err)) });
      return result;
    }

    for (let i = 0; i < misses.length; i += CONCURRENCY) {
      const chunk = misses.slice(i, i + CONCURRENCY);
      await Promise.all(
        chunk.map(async (symbol) => {
          try {
            const data = await this.fetchSymbol(symbol, creds);
            // Never negative-cache an empty Yahoo row for 6h: a transient
            // empty response must not suppress a later populated one.
            if (Object.keys(data).length > 0) {
              cache.set(`yf:${symbol}`, { expiresAt: now + ttlMs(), data });
            }
            result[symbol] = data;
          } catch {
            result[symbol] = {};
          }
        })
      );
    }
    return result;
  }

  private async fetchSymbol(symbol: string, creds: YfCreds): Promise<SymbolEnrichment> {
    // calendarEvents → next earnings date (daysToEarnings); institutionOwnership +
    // majorHoldersBreakdown → institutional ownership %. Both ride the SAME authenticated
    // quoteSummary call (zero additional API cost) and degrade to undefined when Yahoo omits them.
    const modules =
      "summaryDetail,defaultKeyStatistics,financialData,assetProfile,calendarEvents,institutionOwnership,majorHoldersBreakdown";
    const url = `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${symbol}?modules=${modules}&crumb=${encodeURIComponent(creds.crumb)}`;
    // The new prod egress IP gets HTTP 429 from Yahoo on a cold/parallel burst; gate through
    // the shared per-provider pacer (provider-rate-limit.ts) so requests stay gently paced
    // instead of firing CONCURRENCY-wide. The AbortController/timeout is armed INSIDE the
    // pacer callback so the 8s HTTP timeout starts counting at actual dispatch time, not
    // when this call joins the queue — otherwise queue wait eats into the timeout.
    const res = await withProviderLimit(this.name, async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      try {
        return await fetchWithRetry(url, {
          headers: { "user-agent": YAHOO_SESSION_UA, Cookie: creds.cookie, accept: "application/json" },
          cache: "no-store",
          signal: controller.signal
        }, { service: this.name });
      } finally {
        clearTimeout(timeout);
      }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json() as { quoteSummary?: { result?: Array<Record<string, unknown>> } };
    const r = json?.quoteSummary?.result?.[0] as Record<string, unknown> | undefined;
    if (!r) return {};

    const sd = (r.summaryDetail ?? {}) as Record<string, { raw?: number }>;
    const ks = (r.defaultKeyStatistics ?? {}) as Record<string, { raw?: number }>;
    const fd = (r.financialData ?? {}) as Record<string, { raw?: number } | string>;
    const ap = (r.assetProfile ?? {}) as Record<string, unknown>;
    const ce = (r.calendarEvents ?? {}) as Record<string, unknown>;
    const io = (r.institutionOwnership ?? {}) as Record<string, unknown>;
    const mh = (r.majorHoldersBreakdown ?? {}) as Record<string, { raw?: number }>;

    const rawPe = (sd.trailingPE as { raw?: number })?.raw;
    const rawDiv = (sd.trailingAnnualDividendYield as { raw?: number })?.raw;
    const rawEps = (ks.trailingEps as { raw?: number })?.raw;
    const rawRecMean = (fd.recommendationMean as { raw?: number })?.raw;
    const rawPb = (ks.priceToBook as { raw?: number })?.raw;
    const rawShortFloat = (ks.shortPercentOfFloat as { raw?: number })?.raw;
    const rawBeta = (ks.beta as { raw?: number })?.raw;
    const raw52High = (sd.fiftyTwoWeekHigh as { raw?: number })?.raw;
    const raw52Low = (sd.fiftyTwoWeekLow as { raw?: number })?.raw;
    const rawDebtToEquity = (fd.debtToEquity as { raw?: number })?.raw;
    const rawEarningsGrowth = (fd.earningsGrowth as { raw?: number })?.raw;
    const rawFcf = (fd.freeCashflow as { raw?: number })?.raw;
    const rawMarketCap = (sd.marketCap as { raw?: number })?.raw;
    // Fetched-but-dropped recovery (Dec 2026 cascade pass): these three ride the SAME
    // quoteSummary call's already-listed modules (zero additional requests) — previously
    // fetched by Yahoo and discarded by this mapper.
    const rawPeg = (ks.pegRatio as { raw?: number })?.raw;
    const rawEvEbitda = (ks.enterpriseToEbitda as { raw?: number })?.raw;
    const rawInsiderPct = (mh.heldPercentInsiders as { raw?: number })?.raw;
    // FREE tier gap-fills (owner directive 2026-08-01): the financialData module is already
    // fetched — map the analyst price-target block and revenue growth so these fields
    // populate without FMP/congress.trade (both were the only prior sources; FMP's key is
    // suspended and targets are otherwise paid-only).
    const rawTargetMean = (fd.targetMeanPrice as { raw?: number })?.raw;
    const rawTargetHigh = (fd.targetHighPrice as { raw?: number })?.raw;
    const rawTargetLow = (fd.targetLowPrice as { raw?: number })?.raw;
    const rawTargetMedian = (fd.targetMedianPrice as { raw?: number })?.raw;
    const rawRevenueGrowth = (fd.revenueGrowth as { raw?: number })?.raw;

    const peRatio = typeof rawPe === "number" && rawPe > 0 ? rawPe : undefined;
    // Yahoo returns yield as decimal fraction (0.0036 = 0.36%); store as percentage points.
    const dividendYield = typeof rawDiv === "number" && rawDiv >= 0 ? Math.round(rawDiv * 10000) / 100 : undefined;
    const eps = typeof rawEps === "number" ? rawEps : undefined;
    const pbRatio = typeof rawPb === "number" && rawPb > 0 ? rawPb : undefined;
    const shortPercentOfFloat = typeof rawShortFloat === "number" && rawShortFloat >= 0 ? Math.round(rawShortFloat * 10000) / 100 : undefined;
    const beta = typeof rawBeta === "number" ? rawBeta : undefined;
    const fiftyTwoWeekHigh = typeof raw52High === "number" ? raw52High : undefined;
    const fiftyTwoWeekLow = typeof raw52Low === "number" ? raw52Low : undefined;
    const debtToEquity = typeof rawDebtToEquity === "number" ? rawDebtToEquity : undefined;
    const epsGrowth = typeof rawEarningsGrowth === "number" ? rawEarningsGrowth : undefined;
    let fcfYield: number | undefined;
    if (typeof rawFcf === "number" && typeof rawMarketCap === "number" && rawMarketCap > 0) {
      fcfYield = Math.round((rawFcf / rawMarketCap) * 10000) / 100;
    }
    // Positive-only targets (a 0/negative is a "no value" sentinel, matching the congress.trade
    // and FMP parsers — never let a bad target win first-wins).
    const targetMean = typeof rawTargetMean === "number" && rawTargetMean > 0 ? rawTargetMean : undefined;
    const targetHigh = typeof rawTargetHigh === "number" && rawTargetHigh > 0 ? rawTargetHigh : undefined;
    const targetLow = typeof rawTargetLow === "number" && rawTargetLow > 0 ? rawTargetLow : undefined;
    const targetMedian = typeof rawTargetMedian === "number" && rawTargetMedian > 0 ? rawTargetMedian : undefined;
    // Yahoo returns revenue growth as a decimal fraction (0.094 = 9.4%); store percentage
    // points like dividendYield.
    const revenueGrowth = typeof rawRevenueGrowth === "number" ? normalizePercent(rawRevenueGrowth) : undefined;
    const sector = typeof ap.sector === "string" && ap.sector ? ap.sector : undefined;
    const industry = typeof ap.industry === "string" && ap.industry ? ap.industry : undefined;
    // PEG / EV-EBITDA positive-only, mirroring peRatio/pbRatio (a zero/negative is a "no usable
    // value" sentinel, never a real multiple). Insider % is a 0–1 fraction → 0–100 percentage,
    // clamped exactly like parseInstitutionOwnershipPct.
    const pegRatio = typeof rawPeg === "number" && Number.isFinite(rawPeg) && rawPeg > 0 ? rawPeg : undefined;
    const enterpriseToEbitda = typeof rawEvEbitda === "number" && Number.isFinite(rawEvEbitda) && rawEvEbitda > 0 ? rawEvEbitda : undefined;
    const insiderOwnershipPct =
      typeof rawInsiderPct === "number" && Number.isFinite(rawInsiderPct) && rawInsiderPct >= 0
        ? Math.round(Math.min(rawInsiderPct, 1) * 10000) / 100
        : undefined;

    // Next-earnings signal: calendarEvents.earnings.earningsDate is an array of {raw:<unix seconds>}
    // ranges (sometimes a single point, sometimes a lo/hi window). Take the EARLIEST future date
    // and convert to whole calendar days out. Undefined when there is no future date — never 0/guess.
    const daysToEarnings = parseDaysToEarnings(ce);

    // Institutional ownership %: prefer majorHoldersBreakdown.institutionsPercentHeld (0–1 fraction);
    // fall back to summing institutionOwnership.ownershipList[].pctHeld. Stored as 0–100 percentage.
    const institutionOwnershipPct = parseInstitutionOwnershipPct(mh, io);

    // Analyst rating comes from the 1–5 recommendation mean → blended by the cascade.
    let analystBySource: Record<string, AnalystRatingDetail> | undefined;
    if (typeof rawRecMean === "number" && rawRecMean > 0) {
      const score = analystScoreFromMean(rawRecMean);
      analystBySource = {
        [this.name]: { score: Math.round(score), label: labelFromAnalystScore(score), mean: Math.round(rawRecMean * 100) / 100 }
      };
    }

    return {
      ...(peRatio !== undefined && { peRatio }),
      ...(dividendYield !== undefined && { dividendYield }),
      ...(eps !== undefined && { eps }),
      ...(sector !== undefined && { sector }),
      ...(industry !== undefined && { industry }),
      ...(pbRatio !== undefined && { pbRatio }),
      ...(shortPercentOfFloat !== undefined && { shortPercentOfFloat }),
      ...(beta !== undefined && { beta }),
      ...(fiftyTwoWeekHigh !== undefined && { fiftyTwoWeekHigh }),
      ...(fiftyTwoWeekLow !== undefined && { fiftyTwoWeekLow }),
      ...(debtToEquity !== undefined && { debtToEquity }),
      ...(epsGrowth !== undefined && { epsGrowth }),
      ...(fcfYield !== undefined && { fcfYield }),
      // market.ts treats fcfYield and freeCashFlowYield as aliases downstream; emit both so
      // the coverage report and any direct freeCashFlowYield consumer see the free value too.
      ...(fcfYield !== undefined && { freeCashFlowYield: fcfYield }),
      ...(targetMean !== undefined && { targetMean }),
      ...(targetHigh !== undefined && { targetHigh }),
      ...(targetLow !== undefined && { targetLow }),
      ...(targetMedian !== undefined && { targetMedian }),
      ...(revenueGrowth !== undefined && { revenueGrowth }),
      ...(daysToEarnings !== undefined && { daysToEarnings }),
      ...(institutionOwnershipPct !== undefined && { institutionOwnershipPct }),
      ...(insiderOwnershipPct !== undefined && { insiderOwnershipPct }),
      ...(pegRatio !== undefined && { pegRatio }),
      ...(enterpriseToEbitda !== undefined && { enterpriseToEbitda }),
      ...(analystBySource !== undefined && { analystBySource })
    };
  }
}

/**
 * Single-symbol Yahoo quoteSummary (crumb-authed). Used by `/api/quote` so
 * PE/EPS/div/beta do not wait for the rest of the multi-provider cascade —
 * wave A Yahoo can finish in 1–3s, then the cascade still waits for paid /
 * scarce providers and the 6s budget discards the already-fetched fields.
 */
export async function enrichYahooFinanceSymbol(symbol: string): Promise<SymbolEnrichment> {
  const normalized = normalizeSymbol(symbol);
  if (!normalized) return {};
  const provider = new YahooFinanceEnrichmentProvider();
  const data = (await provider.enrich([normalized]))[normalized] ?? {};
  const sourced = Object.fromEntries(
    Object.entries(data)
      .filter(([key, value]) => key !== "sources" && key !== "fieldObservations" && key !== "fieldDates" && value !== undefined)
      .map(([key]) => [key, "yahoo-finance"])
  ) as SymbolEnrichment["sources"];
  return { ...data, sources: { ...sourced, ...data.sources } };
}

// ── Yahoo quoteSummary parsers (calendarEvents / institution ownership) ──────
// Kept as pure functions so tests can exercise the shape-tolerance without a live call.

/** Earliest FUTURE earnings date from Yahoo calendarEvents → whole days out. Undefined when
 *  no future date is present (never fabricated to 0). Accepts both the single-date and the
 *  lo/hi window shapes Yahoo returns. */
export function parseDaysToEarnings(calendarEvents: Record<string, unknown>, now: number = Date.now()): number | undefined {
  const earnings = (calendarEvents?.earnings ?? {}) as Record<string, unknown>;
  const rawDates = earnings?.earningsDate;
  if (!Array.isArray(rawDates)) return undefined;
  const futureSeconds: number[] = [];
  for (const entry of rawDates) {
    const raw = (entry as { raw?: number } | undefined)?.raw ?? (typeof entry === "number" ? entry : undefined);
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) futureSeconds.push(raw);
  }
  if (futureSeconds.length === 0) return undefined;
  const nowSec = now / 1000;
  // Keep today + future dates (1-day grace so a midnight-UTC "today" timestamp or a lo/hi window
  // whose low edge just passed still counts); drop only genuinely-stale (>1 day) past earnings.
  const withinWindow = futureSeconds.filter((s) => s >= nowSec - 86_400);
  if (withinWindow.length === 0) return undefined;
  // Prefer the earliest STRICTLY-upcoming date; fall back to the grace window only when every date is
  // already (just) past — so `Math.min` can't pick a past window edge and shadow a real future date.
  const upcoming = withinWindow.filter((s) => s >= nowSec);
  const earliest = Math.min(...(upcoming.length > 0 ? upcoming : withinWindow));
  const days = Math.round((earliest - nowSec) / 86_400);
  // Clamp the grace window to 0 rather than returning undefined, so the signal stays visible on
  // earnings day / during a straddling window instead of silently disappearing.
  return Math.max(0, days);
}

/** Institutional ownership % (0–100) from majorHoldersBreakdown (preferred) or a summed
 *  institutionOwnership list. Undefined when neither is present. */
export function parseInstitutionOwnershipPct(
  majorHolders: Record<string, { raw?: number }>,
  institutionOwnership: Record<string, unknown>
): number | undefined {
  const pctHeld = majorHolders?.institutionsPercentHeld?.raw;
  if (typeof pctHeld === "number" && Number.isFinite(pctHeld) && pctHeld >= 0) {
    // Yahoo returns a 0–1 fraction; clamp to a sane 0–100 range.
    return Math.round(Math.min(pctHeld, 1) * 10000) / 100;
  }
  const list = (institutionOwnership?.ownershipList ?? []) as Array<{ pctHeld?: { raw?: number } }>;
  if (Array.isArray(list) && list.length > 0) {
    let sum = 0;
    let any = false;
    for (const row of list) {
      const v = row?.pctHeld?.raw;
      if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
        sum += v;
        any = true;
      }
    }
    if (any) return Math.round(Math.min(sum, 1) * 10000) / 100;
  }
  return undefined;
}

// ── Finnhub provider ─────────────────────────────────────────────────────────

// ── /calendar/earnings fallback for `daysToEarnings` (2026-08-02) ────────────────────────────
// Live-verified against Finnhub's own docs (finnhub.io/docs/api/earnings-calendar, pulled
// 2026-08-02 via the embedded `window.docSchema` OpenAPI-shaped blob the docs page ships — no key
// needed to read the schema itself). A bare unauthenticated GET to the real endpoint confirmed it's
// live: `curl https://finnhub.io/api/v1/calendar/earnings?...` → HTTP 401
// `{"error":"Please use an API key."}`, i.e. the path is real and not a docs typo. The endpoint
// takes a `from`/`to` date range and an OPTIONAL `symbol` filter — the docs show BOTH an example
// without `symbol` (`/calendar/earnings?from=2025-08-01&to=2025-08-10`, the whole market's
// releases in that window) and one with it (`&symbol=AAPL`, a multi-year per-company history).
// Same reasoning as the AV EARNINGS_CALENDAR fallback above: ONE market-wide call (omit `symbol`)
// covers every symbol the cascade could ever ask about this TTL window, instead of spending one of
// Finnhub's per-symbol sub-calls per miss the way company-news/quote/etc. do below.
//
// Finnhub's docs schema tags this endpoint `"freeTier": "1 month of historical earnings and new
// updates"` — read conservatively as: a market-wide (no `symbol`) pull on the free plan is good for
// roughly a 30-day window, not the multi-year span the `symbol=`-filtered example implies. This
// fetches exactly that ~30-day FORWARD window (refreshed daily, so it keeps rolling ahead) rather
// than a longer horizon that might silently come back truncated/empty on the free tier — unlike AV
// (paid-adjacent, scarce 25/day budget, wider 3-month horizon), Finnhub's free tier is generous
// (60/min) so this is a genuinely useful ADDITIONAL near-term source, not a scarce-budget fallback.
//
// Response shape (EarningsCalendar/EarningRelease definitions, live-verified from the same schema
// pull): `{ "earningsCalendar": [ { "date": "2020-01-28", "symbol": "AAPL", "hour": "amc",
// "quarter": 1, "year": 2020, "epsActual": 4.99, "epsEstimate": 4.5474, "revenueActual": ...,
// "revenueEstimate": ... }, ... ] }`.
const FINNHUB_EARNINGS_CALENDAR_TTL_MS = 24 * 60 * 60_000; // one authoritative market-wide pull/day is plenty
const FINNHUB_EARNINGS_CALENDAR_WINDOW_DAYS = 30; // matches Finnhub's documented free-tier window

// One normalized earnings-calendar row, shared by the Finnhub (JSON) and Alpha Vantage (CSV)
// parsers. Beyond the report date (which feeds daysToEarnings exactly as before), the row keeps
// the estimate/actual values BOTH endpoints already ship — previously dropped on the floor by the
// parsers (Dec 2026 cascade pass: forward EPS estimates are the one free source for that field).
interface EarningsCalendarRow {
  /** Report date, epoch ms at UTC midnight (same convention as the old Map<string, number>). */
  reportDateMs: number;
  epsEstimate?: number;
  epsActual?: number;
  revenueEstimate?: number;
  revenueActual?: number;
  /** Finnhub's fiscal quarter/year when present (AV's calendar CSV has no quarter column). */
  quarter?: number;
  year?: number;
}

/** Per-symbol calendar entry: the earliest (next) report — the date daysToEarnings has always
 *  used — plus the earliest row still in the FUTURE (estimates come only from an upcoming row; a
 *  completed row's estimate belongs to the finished quarter, not "this Q"), and the most recent
 *  row inside the fetched window whose report date has PASSED and which carries actuals — the
 *  only rows that can yield a real last-quarter EPS surprise. */
interface EarningsCalendarEntry {
  next: EarningsCalendarRow;
  upcoming?: EarningsCalendarRow;
  lastCompleted?: EarningsCalendarRow;
}

/** True when the row's report date has passed (or it is dated today and already carries an
 *  actual), using the same UTC-midnight day convention as alphaVantageDaysToEarnings. */
function isCompletedEarningsRow(row: EarningsCalendarRow, now: number): boolean {
  const todayMidnightUtc = Math.floor(now / 86_400_000) * 86_400_000;
  if (row.reportDateMs < todayMidnightUtc) return true;
  return row.reportDateMs === todayMidnightUtc && typeof row.epsActual === "number";
}

/**
 * Trust-boundary schema for one Finnhub `/calendar/earnings` row: every untrusted input is
 * validated with a Zod schema at the trust boundary.  The numeric fields are nullish — a
 * not-yet-reported row legitimately carries null actuals — and are read back through
 * calendarNumber, so a null stays undefined exactly as before.
 */
const finnhubEarningsCalendarRowSchema = z.object({
  symbol: z.string(),
  date: z.string(),
  epsEstimate: z.number().finite().nullish(),
  epsActual: z.number().finite().nullish(),
  revenueEstimate: z.number().finite().nullish(),
  revenueActual: z.number().finite().nullish(),
  quarter: z.number().finite().nullish(),
  year: z.number().finite().nullish()
});

/** Extracts a finite number from an unknown wire value; anything else stays undefined. */
function calendarNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Builds the per-symbol entry for the FIRST row seen for a symbol (merge paths update the
 *  three slots in place — see the parsers). */
function entryFromEarningsRow(row: EarningsCalendarRow, now: number): EarningsCalendarEntry {
  const completed = isCompletedEarningsRow(row, now);
  return {
    next: row,
    ...(completed ? {} : { upcoming: row }),
    ...(completed && row.epsActual !== undefined ? { lastCompleted: row } : {})
  };
}

/**
 * Fills `epsEstimateThisQ` / `revenueEstimateThisQ` / `epsSurpriseLastQ` from a shared market-wide
 * calendar cache for every symbol in `symbols` still missing them, without disturbing any other
 * field already present on `result[symbol]`. Shared by the Finnhub and Alpha Vantage providers —
 * both already fetch these rows daily for daysToEarnings, so the values surface at zero marginal
 * requests. Estimates come only from the UPCOMING row (`entry.upcoming` — a completed row's
 * estimate belongs to the finished quarter, not "this Q"); the surprise comes from `lastCompleted`
 * and needs BOTH values with a non-zero estimate — never fabricated from a partial row.
 */
function applyEarningsEstimates(
  symbols: string[],
  bySymbol: Map<string, EarningsCalendarEntry> | undefined,
  result: Record<string, SymbolEnrichment>
): void {
  if (!bySymbol || bySymbol.size === 0) return;
  for (const symbol of symbols) {
    const entry = bySymbol.get(symbol);
    if (!entry) continue;
    const cur = result[symbol] ?? {};
    const patch: SymbolEnrichment = {};
    const upcoming = entry.upcoming;
    if (upcoming && cur.epsEstimateThisQ === undefined && typeof upcoming.epsEstimate === "number") {
      patch.epsEstimateThisQ = upcoming.epsEstimate;
    }
    if (upcoming && cur.revenueEstimateThisQ === undefined && typeof upcoming.revenueEstimate === "number") {
      patch.revenueEstimateThisQ = upcoming.revenueEstimate;
    }
    const done = entry.lastCompleted;
    if (
      cur.epsSurpriseLastQ === undefined &&
      done &&
      typeof done.epsActual === "number" &&
      typeof done.epsEstimate === "number" &&
      done.epsEstimate !== 0
    ) {
      patch.epsSurpriseLastQ = Math.round(((done.epsActual - done.epsEstimate) / Math.abs(done.epsEstimate)) * 1000) / 10;
    }
    if (Object.keys(patch).length > 0) result[symbol] = { ...cur, ...patch };
  }
}

interface FinnhubEarningsCalendarCache {
  expiresAt: number;
  bySymbol: Map<string, EarningsCalendarEntry>;
}
let finnhubEarningsCalendarCache: FinnhubEarningsCalendarCache | null = null;

/** True when `json` has the documented `{ earningsCalendar: [...] }` shape — the cheap way to tell
 *  a real data pull apart from an error page/HTML/unexpected format change. Never guess-parse
 *  anything else (an empty `earningsCalendar` array still passes this check — a quiet reporting
 *  window is a valid, non-error response and must cache normally, not as a failure). */
export function looksLikeFinnhubEarningsCalendar(json: unknown): json is { earningsCalendar: unknown[] } {
  return !!json && typeof json === "object" && Array.isArray((json as Record<string, unknown>).earningsCalendar);
}

/**
 * Parses Finnhub's `/calendar/earnings` response into symbol -> calendar entry. The entry's
 * `next` row keeps the EARLIEST report date (epoch ms, UTC midnight) when a symbol appears more
 * than once (e.g. the window spans two reports for the same company, or a duplicate row) — the
 * same date the parser has always returned — and additionally keeps that row's
 * epsEstimate/epsActual/revenueEstimate/revenueActual/quarter/year, which previous versions of
 * this parser threw away. `upcoming` holds the EARLIEST row still in the future relative to
 * `now` (the common case where the 30-day window spans a just-completed report AND the next
 * scheduled one: `next` alone would be the completed row, whose estimate is last quarter's, not
 * "this Q"); `lastCompleted` holds the LATEST row whose report date has passed that carries an
 * epsActual, so a completed report inside the window can surface a real last-quarter surprise.
 * Returns an EMPTY map (never throws, never fabricates) for anything that doesn't match the
 * documented shape.
 */
export function parseFinnhubEarningsCalendar(json: unknown, now: number = Date.now()): Map<string, EarningsCalendarEntry> {
  const bySymbol = new Map<string, EarningsCalendarEntry>();
  if (!looksLikeFinnhubEarningsCalendar(json)) return bySymbol;
  for (const row of json.earningsCalendar) {
    const rowParse = finnhubEarningsCalendarRowSchema.safeParse(row);
    if (!rowParse.success) continue;
    const r = rowParse.data;
    const symbol = normalizeSymbol(r.symbol);
    const dateStr = r.date;
    if (!symbol || !dateStr) continue;
    const ts = Date.parse(`${dateStr}T00:00:00Z`);
    if (!Number.isFinite(ts)) continue;
    const parsed: EarningsCalendarRow = {
      reportDateMs: ts,
      ...(calendarNumber(r.epsEstimate) !== undefined && { epsEstimate: calendarNumber(r.epsEstimate) }),
      ...(calendarNumber(r.epsActual) !== undefined && { epsActual: calendarNumber(r.epsActual) }),
      ...(calendarNumber(r.revenueEstimate) !== undefined && { revenueEstimate: calendarNumber(r.revenueEstimate) }),
      ...(calendarNumber(r.revenueActual) !== undefined && { revenueActual: calendarNumber(r.revenueActual) }),
      ...(calendarNumber(r.quarter) !== undefined && { quarter: calendarNumber(r.quarter) }),
      ...(calendarNumber(r.year) !== undefined && { year: calendarNumber(r.year) })
    };
    const existing = bySymbol.get(symbol);
    if (!existing) {
      bySymbol.set(symbol, entryFromEarningsRow(parsed, now));
      continue;
    }
    if (ts < existing.next.reportDateMs) existing.next = parsed;
    if (
      !isCompletedEarningsRow(parsed, now) &&
      (!existing.upcoming || ts < existing.upcoming.reportDateMs)
    ) {
      existing.upcoming = parsed;
    }
    if (
      parsed.epsActual !== undefined &&
      isCompletedEarningsRow(parsed, now) &&
      (!existing.lastCompleted || parsed.reportDateMs > existing.lastCompleted.reportDateMs)
    ) {
      existing.lastCompleted = parsed;
    }
  }
  return bySymbol;
}

export function isTransientError(error: unknown): boolean {
  if (!error) return false;
  const message = error instanceof Error ? error.message : String(error);
  if (/\b429\b|rate limit|too many requests|quota|reservation|denied/i.test(message)) return true;
  if (/\btimeout\b|abort|network|fetch|conn|socket|eai_again|dns|504|502|503/i.test(message)) return true;
  return false;
}

export class FinnhubEnrichmentProvider implements MarketEnrichmentProvider {
  readonly name = "finnhub";
  readonly costTier = "paid" as const;
  readonly configured = true;
  readonly suppliesFields = ["sentiment", "headlines", "peRatio", "analystBySource", "sector", "industry", "companyName", "volume", "dividendYield", "eps", "epsEstimateThisQ", "revenueEstimateThisQ", "epsSurpriseLastQ"] as const;
  private readonly base = "https://finnhub.io/api/v1";
  private readonly scope: CacheScope;
  private readonly keySource: ApiKeySource;

  constructor(
    private readonly apiKey: string,
    keySource: ApiKeySource = "env",
    private readonly userId?: string
  ) {
    this.scope = cacheScopeForKeySource(keySource, userId);
    this.keySource = keySource;
  }

  async enrich(symbols: string[], context?: EnrichmentContext): Promise<Record<string, SymbolEnrichment>> {
    const normalized = Array.from(new Set(symbols.map(normalizeSymbol))).filter(Boolean).slice(0, maxSymbols());
    if (normalized.length === 0) return {};

    const now = Date.now();
    const consented = hasDataPoolConsent(this.userId ?? "local");
    const dropRecommendation = finnhubDropRecommendationEnabled();
    // Dec 2026 cascade pass (improvement report item 9): the Alpaca snapshot tier (wave A) fills
    // price/volume/bid/ask fresh EVERY scan. When coveredFields shows price already filled THIS
    // RUN, the per-symbol /quote sub-call is pure redundancy — skip it (4 sub-calls instead of 5;
    // the report puts Finnhub's per-symbol fanout near 40% of its free volume). coveredFields
    // reflects only what earlier waves actually filled this run, so the skip self-disables when
    // the snapshot tier is absent or failed — then Finnhub's own quote fills the gap exactly as
    // before. No cache-key change: quote-family fields live in the SPLIT quote cache and a
    // skipped quote simply writes no quote row (see the write below), so a later run without that
    // coverage still fetches its own quote; the fundamentals row's content is unaffected
    // (stripQuoteFamily). The legacy (non-free-first) path passes no coverage hint and never skips.
    const priceCoveredByUpstream = (symbol: string): boolean =>
      context?.coveredFields?.[symbol]?.has("price") ?? false;
    // Key the cache by the flag: a row fetched with the recommendation DROPPED is missing Finnhub's
    // analyst vote, so if the operator later turns the flag off we must not keep serving that partial
    // row until TTL. A distinct namespace makes flipping the flag a natural cache miss (→ refetch),
    // while still caching normally within each flag state.
    const cacheKey = dropRecommendation ? "finnhub-norec" : "finnhub";
    const result: Record<string, SymbolEnrichment> = {};
    const misses: string[] = [];
    const quoteMisses: string[] = [];
    const quoteCacheKey = `${cacheKey}-quote`;
    for (const symbol of normalized) {
      const cached = readEnrichmentCache(cacheKey, symbol, this.userId, consented, now);
      if (!cached) {
        misses.push(symbol);
        continue;
      }
      // Strip defensively: rows written before the split cache can still carry
      // quote fields, and those must never be replayed at the fundamentals TTL.
      const fundamentals = stripQuoteFamily(cached.data);
      const cachedQuote = readEnrichmentCache(quoteCacheKey, symbol, this.userId, consented, now);
      if (cachedQuote) {
        result[symbol] = { ...fundamentals, ...quoteFamilyOnly(cachedQuote.data) };
      } else {
        result[symbol] = fundamentals;
        quoteMisses.push(symbol);
      }
    }

    const toDate = new Date(now).toISOString().split("T")[0];
    const fromDate = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];

    // Finnhub carries no native per-headline relevance score (unlike Alpha Vantage/Marketaux) —
    // resolved ONCE for the whole call, and accumulated into a single bounded audit row below
    // rather than logged per symbol/headline.
    const relevanceFilterEnabled = newsRelevanceFilterEnabled();
    const relevanceMinScore = newsRelevanceMinScore();
    let relevanceDroppedCount = 0;

    // Finnhub (60/min free) is NOT quota-capped here: each symbol fires separate per-symbol calls, so the
    // PACER (withProviderLimit minIntervalMs, provider-rate-limit.ts) spaces them under the per-minute cap
    // while still covering EVERY symbol over time — scan-size-agnostic without dropping coverage. Only
    // providers with a hard windowed cap you can't space around (twelvedata batch credits, tiingo 50/hour)
    // go through admitProviderRequests(). See RATE_QUOTAS for the pacer-vs-quota rationale.
    if (misses.length > 0) {
      for (let i = 0; i < misses.length; i += CONCURRENCY) {
        const chunk = misses.slice(i, i + CONCURRENCY);
        throwIfEnrichmentAborted(context?.signal);
        await Promise.all(
          chunk.map(async (symbol) => {
            throwIfEnrichmentAborted(context?.signal);
            try {
              // Run all Finnhub calls in parallel per symbol. When FINNHUB_DROP_RECOMMENDATION is on we skip
              // issuing the `stock/recommendation` HTTP call entirely (4 calls/symbol instead of 5); recRaw
              // resolves to null so no analyst rating is derived from Finnhub and the cascade backstops it.
              const recCall = dropRecommendation
                ? Promise.resolve(null)
                : this.getJson(`${this.base}/stock/recommendation?symbol=${symbol}&token=${this.apiKey}`, context?.signal);
              // Same shape for /quote: when an upstream (Alpaca snapshot) already supplied fresh
              // price data THIS RUN, quoteRaw resolves to null and no /quote HTTP call is issued
              // (improvement report item 9 — see priceCoveredByUpstream above).
              const quoteSkipped = priceCoveredByUpstream(symbol);
              const quoteCall = quoteSkipped
                ? Promise.resolve(null)
                : this.getJson(`${this.base}/quote?symbol=${symbol}&token=${this.apiKey}`, context?.signal);
              const [newsRaw, quoteRaw, recRaw, profileRaw, metricRaw] = await Promise.allSettled([
                this.getJson(`${this.base}/company-news?symbol=${symbol}&from=${fromDate}&to=${toDate}&token=${this.apiKey}`, context?.signal),
                quoteCall,
                recCall,
                this.getJson(`${this.base}/stock/profile2?symbol=${symbol}&token=${this.apiKey}`, context?.signal),
                this.getJson(`${this.base}/stock/metric?symbol=${symbol}&metric=all&token=${this.apiKey}`, context?.signal)
              ]);

              // Company profile → sector + industry + company name. Computed BEFORE the news
              // block below (moved up from its original position after it) so the relevance
              // filter can use companyName as a corroborating signal alongside the ticker.
              let sector: string | undefined;
              let industry: string | undefined;
              let companyName: string | undefined;
              if (profileRaw.status === "fulfilled") {
                const profile = profileRaw.value as Record<string, unknown>;
                if (profile?.finnhubIndustry) { sector = String(profile.finnhubIndustry); industry = String(profile.finnhubIndustry); }
                if (profile?.sector) sector = String(profile.sector);
                if (typeof profile?.name === "string" && profile.name.trim()) companyName = profile.name.trim();
              }

              // News → headlines + fallback sentiment. Finnhub's /company-news is already scoped
              // to this symbol server-side, but carries no native per-headline relevance score —
              // when the filter is on, this app's own text rubric (news-relevance.ts) decides
              // which of the returned headlines actually name the symbol/company, scanning the
              // full window Finnhub returned (not just the first 5) so a relevant headline
              // further down the list isn't crowded out by irrelevant early ones. Disabled ->
              // the exact original first-5 slice, byte-identical.
              let headlines: string[] = [];
              let sentiment: number | undefined;
              if (newsRaw.status === "fulfilled" && Array.isArray(newsRaw.value)) {
                const articles = newsRaw.value as Array<{ headline?: unknown }>;
                if (relevanceFilterEnabled) {
                  for (const article of articles) {
                    const headline = typeof article.headline === "string" ? article.headline : "";
                    if (!headline) continue;
                    if (headlines.length >= 5) break;
                    if (scoreHeadlineRelevance(headline, symbol, companyName).score >= relevanceMinScore) {
                      headlines.push(headline);
                    } else {
                      relevanceDroppedCount++;
                    }
                  }
                } else {
                  headlines = articles.slice(0, 5).map((n) => (typeof n.headline === "string" ? n.headline : "")).filter(Boolean);
                }
                if (headlines.length > 0) sentiment = scoreHeadlines(headlines);
              }

              // Quote → volume and intraday price metrics. quoteRaw.value is null when the call
              // was coverage-skipped — parse nothing rather than feeding null to the parser.
              const liveQuote = quoteRaw.status === "fulfilled" && quoteRaw.value ? parseFinnhubQuote(quoteRaw.value) : {};
              const volume = liveQuote.volume;
              const quotePrice = liveQuote.price;
              const prevClose = liveQuote.prevClose;
              const open = liveQuote.open;
              const high = liveQuote.high;
              const low = liveQuote.low;
              const intradayChangePct = liveQuote.intradayChangePct;
              const netChange = liveQuote.netChange;
              const quoteAsOf = liveQuote.asOf;

              // Analyst recommendations → 0–100 score + label + counts (blended by the cascade)
              let analystBySource: Record<string, AnalystRatingDetail> | undefined;
              if (recRaw.status === "fulfilled" && Array.isArray(recRaw.value) && (recRaw.value as Record<string, unknown>[]).length > 0) {
                const latest = (recRaw.value as Record<string, unknown>[])[0];
                const counts = {
                  strongBuy: num(latest.strongBuy),
                  buy: num(latest.buy),
                  hold: num(latest.hold),
                  sell: num(latest.sell),
                  strongSell: num(latest.strongSell)
                };
                const score = analystScoreFromCounts(counts);
                if (score !== undefined) {
                  analystBySource = { [this.name]: { score: Math.round(score), label: labelFromAnalystScore(score), counts } };
                }
              }

              // Basic financials → P/E, dividend yield, EPS, average volume
              let peRatio: number | undefined;
              let dividendYield: number | undefined;
              let eps: number | undefined;
              let volumeFromMetric: number | undefined;
              if (metricRaw.status === "fulfilled") {
                const metric = (metricRaw.value as { metric?: Record<string, unknown> })?.metric ?? {};
                const pe = metric.peBasicExclExtraTTM ?? metric.peTTM;
                if (typeof pe === "number" && pe > 0) peRatio = pe;
                const dy = metric.dividendYieldIndicatedAnnual ?? metric.dividendYieldAnnual;
                if (typeof dy === "number" && dy >= 0) dividendYield = dy;
                const epsVal = metric.epsBasicExclExtraItemsTTM ?? metric.epsAnnual;
                if (typeof epsVal === "number") eps = epsVal;
                // Average trading volume in millions (10-day avg preferred, fall back to 3-month).
                const avgVolM = metric["10DayAverageTradingVolume"] ?? metric["3MonthAverageTradingVolume"];
                if (typeof avgVolM === "number" && avgVolM > 0) volumeFromMetric = Math.round(avgVolM * 1_000_000);
              }

              // Prefer the current session volume; fall back to metric average when session volume is 0 (e.g. after hours).
              const resolvedVolume = (volume && volume > 0 ? volume : undefined) ?? volumeFromMetric;
              const data: SymbolEnrichment = {
                ...(quotePrice !== undefined && { price: quotePrice }),
                ...(prevClose !== undefined && { prevClose }),
                ...(open !== undefined && { open }),
                ...(high !== undefined && { high }),
                ...(low !== undefined && { low }),
                ...(netChange !== undefined && { netChange }),
                ...(intradayChangePct !== undefined && { intradayChangePct }),
                ...(quoteAsOf !== undefined && { asOf: quoteAsOf }),
                ...(sentiment !== undefined && { sentiment }),
                ...(headlines.length > 0 && { headlines }),
                ...(peRatio !== undefined && { peRatio }),
                ...(analystBySource !== undefined && { analystBySource }),
                ...(sector !== undefined && { sector }),
                ...(industry !== undefined && { industry }),
                ...(companyName !== undefined && { companyName }),
                ...(resolvedVolume !== undefined && { volume: resolvedVolume }),
                ...(dividendYield !== undefined && { dividendYield }),
                ...(eps !== undefined && { eps })
              };

              const promises = [newsRaw, quoteRaw, recRaw, profileRaw, metricRaw];
              const allRejected = promises.every((p) => p.status === "rejected");
              const hasTransientError = promises.some(
                (p) => p.status === "rejected" && isTransientError(p.reason)
              );
              const isEmpty = Object.keys(data).length === 0;

              if (allRejected || hasTransientError || isEmpty) {
                console.warn(
                  `[data-providers] Finnhub enrichment for ${symbol} skipped caching: ` +
                  `(allRejected=${allRejected}, hasTransientError=${hasTransientError}, isEmpty=${isEmpty})`
                );
              } else {
                // Split cache: fundamentals persist at the 6h TTL (or, when Finnhub has none for
                // this symbol, an empty negative row at the short negative TTL so scans do not
                // re-fire all 5 sub-calls), while quote-family fields persist only in the
                // separate ~30s quote cache.  The negative row therefore suppresses only the
                // fundamentals fanout — the quote still refetches on the quote cadence below.
                const cacheData = stripQuoteFamily(data);
                if (Object.keys(cacheData).length > 0) {
                  writeEnrichmentCache(cacheKey, symbol, this.scope, this.userId, cacheData, now + ttlMs());
                } else {
                  writeEnrichmentCache(cacheKey, symbol, this.scope, this.userId, cacheData, now + providerNegativeTtlMs());
                }
                // Cache even an empty quote parse as the short-lived quote marker:
                // the quote was just fetched live, so a fundamentals hit inside
                // the quote TTL owes no second /quote call. When /quote was
                // coverage-skipped (an upstream owns price this run), write NO
                // quote row — a later run without that coverage must still be
                // able to fetch the quote on its own cadence.
                if (!quoteSkipped) {
                  const quoteData = quoteFamilyOnly(data);
                  writeEnrichmentCache(quoteCacheKey, symbol, this.scope, this.userId, quoteData, Date.now() + finnhubQuoteTtlMs());
                }
              }
              result[symbol] = data;
            } catch {
              result[symbol] = {}; // empty; later cascade tiers can still fill gaps.
            }
          })
        );
      }
    }

    // Fundamentals cache hits still owe a live quote: fetch ONLY /quote for those
    // symbols (never the other 4 sub-calls) and merge it over the cached
    // fundamentals, so a fundamentals hit neither replays a stale quote nor
    // loses the quote until the long fundamentals TTL lapses.
    if (quoteMisses.length > 0) {
      for (let i = 0; i < quoteMisses.length; i += CONCURRENCY) {
        const chunk = quoteMisses.slice(i, i + CONCURRENCY);
        throwIfEnrichmentAborted(context?.signal);
        await Promise.all(
          chunk.map(async (symbol) => {
            throwIfEnrichmentAborted(context?.signal);
            // Coverage skip (improvement report item 9): same rule as the main loop — an upstream
            // quote THIS RUN makes Finnhub's /quote-only refetch redundant. No quote row is
            // written, so a later run without that coverage still fetches normally.
            if (priceCoveredByUpstream(symbol)) return;
            try {
              const quote = parseFinnhubQuote(
                await this.getJson(`${this.base}/quote?symbol=${symbol}&token=${this.apiKey}`, context?.signal)
              );
              writeEnrichmentCache(quoteCacheKey, symbol, this.scope, this.userId, quote, Date.now() + finnhubQuoteTtlMs());
              if (Object.keys(quote).length > 0) {
                result[symbol] = { ...result[symbol], ...quote };
              }
            } catch {
              // Cached fundamentals remain usable; later cascade tiers can fill the quote gap.
            }
          })
        );
      }
    }

    // Single bounded audit row for the whole enrich() call, never per-headline — see the
    // matching comment on MarketauxEnrichmentProvider.enrich() (marketaux-provider.ts).
    if (relevanceDroppedCount > 0) {
      audit("news_relevance.dropped", { provider: this.name, droppedCount: relevanceDroppedCount, minScore: relevanceMinScore }, this.userId ?? "local");
    }

    // ── /calendar/earnings fallback for daysToEarnings ──────────────────────────────────────
    // Independent of the per-symbol loop above and of any per-symbol cache hit/miss for the REST
    // of the Finnhub row: ONE market-wide call backed by a shared module-level cache (see the
    // module doc comment above), applied to EVERY symbol in this batch still missing
    // daysToEarnings — including a symbol just served from this provider's OWN per-symbol row
    // cache, since that row predates this field and never had it written into it (mirrors the
    // Alpha Vantage EARNINGS_CALENDAR fallback's same deliberate decoupling from its own row cache).
    if (this.needsEarningsCalendar(normalized, context, result)) {
      throwIfEnrichmentAborted(context?.signal);
      await this.ensureEarningsCalendar(now, context?.signal);
      this.applyEarningsCalendar(normalized, context, now, result);
    }
    // Fetched-but-dropped recovery (Dec 2026 cascade pass): the calendar rows this provider (or a
    // sibling call within the TTL) already pulled carry epsEstimate/revenueEstimate/actuals.
    // Surface them at zero marginal requests — including for symbols whose daysToEarnings need is
    // already satisfied (e.g. by Yahoo), which is why this sits OUTSIDE the needsEarningsCalendar gate.
    applyEarningsEstimates(normalized, finnhubEarningsCalendarCache?.bySymbol, result);

    return result;
  }

  /** True when at least one symbol in `symbols` is missing `daysToEarnings` AND a free upstream
   *  hasn't already covered it (context.coveredFields) — the gate for whether it's worth even
   *  checking/refreshing the shared calendar cache this call. */
  private needsEarningsCalendar(
    symbols: string[],
    context: EnrichmentContext | undefined,
    result: Record<string, SymbolEnrichment>
  ): boolean {
    return symbols.some((symbol) => this.symbolNeedsDaysToEarnings(symbol, context, result));
  }

  private symbolNeedsDaysToEarnings(
    symbol: string,
    context: EnrichmentContext | undefined,
    result: Record<string, SymbolEnrichment>
  ): boolean {
    if (result[symbol]?.daysToEarnings !== undefined) return false;
    if (context?.coveredFields?.[symbol]?.has("daysToEarnings")) return false;
    return true;
  }

  /** Fills `daysToEarnings` from the shared market-wide calendar cache (never re-fetches — see
   *  ensureEarningsCalendar) for every symbol that still needs it, without disturbing any other
   *  field already present on `result[symbol]` (e.g. a per-symbol cache hit's companyName). */
  private applyEarningsCalendar(
    symbols: string[],
    context: EnrichmentContext | undefined,
    now: number,
    result: Record<string, SymbolEnrichment>
  ): void {
    const bySymbol = finnhubEarningsCalendarCache?.bySymbol;
    if (!bySymbol || bySymbol.size === 0) return;
    for (const symbol of symbols) {
      if (!this.symbolNeedsDaysToEarnings(symbol, context, result)) continue;
      const entry = bySymbol.get(symbol);
      if (!entry) continue;
      // Reuses alphaVantageDaysToEarnings's day-math (whole UTC calendar days, clamped, never
      // fabricated for a past date) rather than re-implementing an equivalent — three sources now
      // feed this SAME field (Yahoo/AV/Finnhub) and a subtly different rounding rule between them
      // would make the countdown disagree depending on which one wins first-wins on a given day.
      const daysToEarnings = alphaVantageDaysToEarnings(entry.next.reportDateMs, now);
      if (daysToEarnings === undefined) continue; // stale/past calendar entry — never fabricated
      result[symbol] = { ...(result[symbol] ?? {}), daysToEarnings };
    }
  }

  /**
   * Refreshes the shared market-wide earnings calendar at most once per
   * FINNHUB_EARNINGS_CALENDAR_TTL_MS on success, or providerNegativeTtlMs() after a failed/
   * unusable attempt, so a scan that calls enrich() many times per minute never dispatches more
   * than ~1 of these per day. Unlike the AV fallback, there's no shared daily budget/key-pool to
   * reserve from here — Finnhub's free tier is a generous 60/min (see the module doc comment
   * above), so this instance's own apiKey/pacer (this.getJson) is all that's needed.
   */
  private async ensureEarningsCalendar(now: number, signal?: AbortSignal): Promise<void> {
    if (finnhubEarningsCalendarCache && finnhubEarningsCalendarCache.expiresAt > now) return;
    throwIfEnrichmentAborted(signal);
    try {
      const from = new Date(now).toISOString().split("T")[0];
      const to = new Date(now + FINNHUB_EARNINGS_CALENDAR_WINDOW_DAYS * 24 * 60 * 60 * 1000)
        .toISOString()
        .split("T")[0];
      // No `symbol=` param — the market-wide mode (see the module doc comment above) so this ONE
      // call covers every symbol the cascade could ever ask about this TTL window, not just this batch.
      const json = await this.getJson(`${this.base}/calendar/earnings?from=${from}&to=${to}&token=${this.apiKey}`, signal);
      if (looksLikeFinnhubEarningsCalendar(json)) {
        finnhubEarningsCalendarCache = {
          expiresAt: now + FINNHUB_EARNINGS_CALENDAR_TTL_MS,
          bySymbol: parseFinnhubEarningsCalendar(json, now)
        };
      } else {
        // Not the documented shape — an error page/HTML/unrecognized format change. Never
        // guess-parse it. Keep whatever calendar we already had (a transient rejection shouldn't
        // discard a still-useful snapshot) and back off before retrying sooner than the full TTL.
        finnhubEarningsCalendarCache = {
          expiresAt: now + providerNegativeTtlMs(),
          bySymbol: finnhubEarningsCalendarCache?.bySymbol ?? new Map()
        };
      }
    } catch {
      finnhubEarningsCalendarCache = {
        expiresAt: now + providerNegativeTtlMs(),
        bySymbol: finnhubEarningsCalendarCache?.bySymbol ?? new Map()
      };
    }
  }

  private async getJson(url: string, signal?: AbortSignal): Promise<unknown> {
    // Finnhub's free tier is 60 req/min; the 5-wide symbol chunking above fires 5
    // endpoints/symbol, so gate actual dispatch through the shared per-provider pacer
    // (see provider-rate-limit.ts) instead of bursting 25-wide per chunk. The
    // AbortController/timeout is armed INSIDE the pacer callback so the 6s HTTP timeout
    // starts counting at actual dispatch time, not when this call joins the queue —
    // otherwise queue wait eats into the timeout and every request dispatched after ~6s
    // arrives already aborted.
    throwIfEnrichmentAborted(signal);
    const response = await withProviderLimit(this.name, async () => {
      throwIfEnrichmentAborted(signal);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 6000);
      try {
        return await fetchWithRetry(url, { cache: "no-store", signal: combineAbortSignals(controller.signal, signal) }, { service: this.name, keySource: this.keySource, userId: this.userId, apiKey: this.apiKey });
      } finally {
        clearTimeout(timeout);
      }
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  }
}

// ── Massive REST provider (second short-interest source) ─────────────────────
//
// A REAL second short-interest read for the primary-vs-secondary disagreement cross-check. Massive
// exposes FINRA-reported short interest (shares short, ~2-week cadence) and free float (shares) as
// separate REST endpoints; short % of float = short_interest / free_float * 100 — apples-to-apples
// with Yahoo's shortPercentOfFloat. Auth is `Authorization: Bearer <MASSIVE_API_KEY>` against
// https://api.massive.com (base + auth verified against Massive's official REST docs + MCP server,
// 2026-07). Populates ONLY the carrier field shortPercentOfFloatSecondary; the cascade computes the
// disagreement flag and then drops the carrier. Registered only when a MASSIVE_API_KEY is present AND
// massiveShortInterestEnabled(), so it is inert (no calls) in the default keyless setup.
export class MassiveEnrichmentProvider implements MarketEnrichmentProvider {
  readonly name = "massive";
  readonly costTier = "paid" as const;
  readonly configured = true;
  private readonly base = massiveRestBaseUrl();
  private readonly scope: CacheScope;
  private readonly keySource: ApiKeySource;

  constructor(
    private readonly apiKey: string,
    keySource: ApiKeySource = "env",
    private readonly userId?: string
  ) {
    this.scope = cacheScopeForKeySource(keySource, userId);
    this.keySource = keySource;
  }

  async enrich(symbols: string[]): Promise<Record<string, SymbolEnrichment>> {
    const normalized = Array.from(new Set(symbols.map(normalizeSymbol))).filter(Boolean).slice(0, maxSymbols());
    if (normalized.length === 0) return {};

    const now = Date.now();
    const consented = hasDataPoolConsent(this.userId ?? "local");
    const result: Record<string, SymbolEnrichment> = {};
    const misses: string[] = [];
    for (const symbol of normalized) {
      const cached = readEnrichmentCache("massive", symbol, this.userId, consented, now);
      if (cached) result[symbol] = cached.data;
      else misses.push(symbol);
    }

    const rateLimit = { tripped: false };
    for (let i = 0; i < misses.length && !rateLimit.tripped; i += CONCURRENCY) {
      const chunk = misses.slice(i, i + CONCURRENCY);
      await Promise.all(
        chunk.map(async (symbol) => {
          if (rateLimit.tripped) {
            result[symbol] = {};
            return;
          }
          try {
            // Two independent reads: FINRA short interest (shares) + free float (shares). Both are
            // needed to compute short % of float — Massive returns neither as a ready-made percentage.
            const [shortRaw, floatRaw] = await Promise.allSettled([
              this.getJson(`${this.base}/stocks/v1/short-interest?ticker=${encodeURIComponent(symbol)}&limit=1&sort=settlement_date.desc`, rateLimit),
              this.getJson(`${this.base}/stocks/vX/float?ticker=${encodeURIComponent(symbol)}&limit=1`, rateLimit)
            ]);

            const shortInterest = shortRaw.status === "fulfilled" ? massiveFirstResult(shortRaw.value)?.short_interest : undefined;
            const freeFloat = floatRaw.status === "fulfilled" ? massiveFirstResult(floatRaw.value)?.free_float : undefined;

            let shortPercentOfFloatSecondary: number | undefined;
            const si = Number(shortInterest);
            const ff = Number(freeFloat);
            if (Number.isFinite(si) && si >= 0 && Number.isFinite(ff) && ff > 0) {
              shortPercentOfFloatSecondary = Math.round((si / ff) * 100 * 100) / 100; // % of float, 2dp
            }

            const data: SymbolEnrichment =
              shortPercentOfFloatSecondary !== undefined ? { shortPercentOfFloatSecondary } : {};

            // Only cache when BOTH calls succeeded — a transient failure on either shouldn't freeze an
            // empty row for the full TTL and suppress the cross-check until expiry. A 404 (no row for
            // this ticker) is a "fulfilled" empty result and DOES cache (a real, stable "no data").
            if (shortRaw.status === "fulfilled" && floatRaw.status === "fulfilled") {
              writeEnrichmentCache("massive", symbol, this.scope, this.userId, data, expiresAtRespectingMarketClose(new Date(now), massiveShortInterestTtlMs()));
            }
            result[symbol] = data;
          } catch {
            result[symbol] = {};
          }
        })
      );
    }
    if (rateLimit.tripped) {
      for (const symbol of misses) {
        if (result[symbol] === undefined) result[symbol] = {};
      }
    }
    return result;
  }

  private async getJson(url: string, rateLimit?: { tripped: boolean }): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    try {
      const response = await fetchWithRetry(
        url,
        { cache: "no-store", signal: controller.signal, headers: { Authorization: `Bearer ${this.apiKey}` } },
        {
          service: this.name,
          keySource: this.keySource,
          userId: this.userId,
          // Live `9d71dda4`: a Massive 429 must fail-open, not retry-storm the
          // rest of gather.  No built-in 429 retry (retries: 0).  404 stays a miss.
          retries: 0,
          suppressHealthStatuses: [404, 429]
        }
      );
      if (response.status === 404) return { results: [] };
      if (response.status === 429) {
        if (rateLimit) rateLimit.tripped = true;
        return { results: [] };
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } finally {
      clearTimeout(timeout);
    }
  }
}

// ── ROIC.ai provider ──────────────────────────────────────────────────────────

/** Maps a ROIC.ai `/v2/company/profile/{sym}` row (snake_case) into SymbolEnrichment.
 *  Ratios endpoint paths historically 404'd on free keys — profile alone still fills
 *  company/sector/industry/dividend/short-interest/price when present. */
export function parseRoicProfile(profile: unknown, now: number = Date.now()): SymbolEnrichment {
  const p = (Array.isArray(profile) ? profile[0] : profile) as Record<string, unknown> | undefined;
  if (!p || typeof p !== "object") return {};

  const companyName = firstString(p, ["company_name", "companyName", "name"]);
  const sector = firstString(p, ["sector"]);
  const industry = firstString(p, ["industry"]);
  const price = firstNumber(p, ["price"]);
  const dividendYield = firstNumber(p, ["dividend_yield", "dividendYield"]);
  const shortPercentOfFloat = firstNumber(p, [
    "short_shares_outstanding_percentage",
    "shortPercentOfFloat",
    "short_percent_of_float"
  ]);
  const institutionOwnershipPct = firstNumber(p, [
    "percentage_held_by_institutions",
    "institutionOwnershipPct"
  ]);

  let daysToEarnings: number | undefined;
  const earningsRaw = firstString(p, ["earnings_date", "earningsDate"]);
  if (earningsRaw) {
    const ts = Date.parse(earningsRaw);
    if (Number.isFinite(ts) && ts > now) {
      daysToEarnings = Math.max(0, Math.ceil((ts - now) / 86_400_000));
    }
  }

  return {
    ...(companyName !== undefined && { companyName }),
    ...(sector !== undefined && { sector }),
    ...(industry !== undefined && { industry }),
    ...(price !== undefined && price > 0 && { price }),
    ...(dividendYield !== undefined && dividendYield >= 0 && { dividendYield: normalizePercent(dividendYield) }),
    ...(shortPercentOfFloat !== undefined && shortPercentOfFloat >= 0 && { shortPercentOfFloat: normalizePercent(shortPercentOfFloat) }),
    ...(institutionOwnershipPct !== undefined && institutionOwnershipPct >= 0 && {
      institutionOwnershipPct: normalizePercent(institutionOwnershipPct)
    }),
    ...(daysToEarnings !== undefined && { daysToEarnings })
  };
}

export function parseRoicRatios(ratios: unknown): SymbolEnrichment {
  const r = (Array.isArray(ratios) ? ratios[0] : ratios) as Record<string, unknown> | undefined;
  if (!r || typeof r !== "object") return {};
  const peRatio = firstNumber(r, ["peRatio", "pe", "pe_ratio"]);
  const pbRatio = firstNumber(r, ["pbRatio", "pb", "pb_ratio", "priceToBook"]);
  const eps = firstNumber(r, ["eps"]);
  const returnOnEquity = firstNumber(r, ["roe", "returnOnEquity", "return_on_equity"]);
  const debtToEquity = firstNumber(r, ["debtToEquity", "debt_to_equity"]);
  return {
    ...(peRatio !== undefined && peRatio > 0 && { peRatio }),
    ...(pbRatio !== undefined && pbRatio > 0 && { pbRatio }),
    ...(eps !== undefined && { eps }),
    ...(returnOnEquity !== undefined && { returnOnEquity: normalizePercent(returnOnEquity) }),
    ...(debtToEquity !== undefined && debtToEquity >= 0 && { debtToEquity })
  };
}

export class RoicAiEnrichmentProvider implements MarketEnrichmentProvider {
  readonly name = "roic";
  readonly costTier = "paid" as const;
  readonly configured = true;
  readonly suppliesFields = [
    "companyName",
    "sector",
    "industry",
    "price",
    "dividendYield",
    "shortPercentOfFloat",
    "institutionOwnershipPct",
    "daysToEarnings",
    "peRatio",
    "pbRatio",
    "eps",
    "returnOnEquity",
    "debtToEquity"
  ] as const;
  private readonly base = "https://api.roic.ai/v2";
  private readonly scope: CacheScope;
  private readonly keySource: ApiKeySource;

  constructor(
    private readonly apiKey: string,
    keySource: ApiKeySource = "env",
    private readonly userId?: string
  ) {
    this.scope = cacheScopeForKeySource(keySource, userId);
    this.keySource = keySource;
  }

  async enrich(symbols: string[], context?: EnrichmentContext): Promise<Record<string, SymbolEnrichment>> {
    const normalized = Array.from(new Set(symbols.map(normalizeSymbol))).filter(Boolean).slice(0, maxSymbols());
    if (normalized.length === 0) return {};

    const now = Date.now();
    const consented = hasDataPoolConsent(this.userId ?? "local");
    const result: Record<string, SymbolEnrichment> = {};
    const misses: string[] = [];

    for (const symbol of normalized) {
      const cached = readEnrichmentCache("roic", symbol, this.userId, consented, now);
      if (cached) {
        result[symbol] = cached.data;
      } else {
        misses.push(symbol);
      }
    }

    if (misses.length === 0) return result;

    const credKey = `${this.keySource}:${this.userId ?? ""}`;
    const breakerKey = await apiKeyFingerprint(this.apiKey);
    // An open 429/402 hold skips the whole batch before any credit is reserved.
    // fetchWithRetry still owns the half-open probe once the hold has elapsed.
    if (isPaidQuoteBreakerCooling("roic", this.keySource, Date.now(), breakerKey)) return result;
    // Profile is the reliable free-tier endpoint; ratios paths currently 404 — reserve 1/symbol
    // for the profile call (ratios are best-effort and do not block admission).
    const allowed = admitProviderRequests("roic", credKey, misses.length);
    if (!allowed) return result;

    for (let i = 0; i < misses.length; i += CONCURRENCY) {
      const chunk = misses.slice(i, i + CONCURRENCY);
      await Promise.all(
        chunk.map(async (symbol) => {
          try {
            const covered = context?.coveredFields?.[symbol];
            const needProfile =
              !covered ||
              !covered.has("companyName") ||
              !covered.has("sector") ||
              !covered.has("industry") ||
              !covered.has("dividendYield") ||
              !covered.has("shortPercentOfFloat") ||
              !covered.has("price");
            const needRatios =
              !covered ||
              !covered.has("peRatio") ||
              !covered.has("pbRatio") ||
              !covered.has("eps") ||
              !covered.has("returnOnEquity") ||
              !covered.has("debtToEquity");

            const [profileRes, ratiosRes] = await Promise.allSettled([
              needProfile
                ? fetchWithRetry(
                    `${this.base}/company/profile/${encodeURIComponent(symbol)}?apikey=${encodeURIComponent(this.apiKey)}`,
                    {},
                    { service: "roic", keySource: this.keySource, credentialId: breakerKey, userId: this.userId, retries: 0, suppressHealthStatuses: [404] }
                  )
                : Promise.resolve(undefined),
              needRatios
                ? fetchWithRetry(
                    `${this.base}/financial-ratios/${encodeURIComponent(symbol)}?apikey=${encodeURIComponent(this.apiKey)}`,
                    {},
                    { service: "roic", keySource: this.keySource, credentialId: breakerKey, userId: this.userId, retries: 0, suppressHealthStatuses: [402, 404, 429] }
                  )
                : Promise.resolve(undefined),
            ]);

            const profile =
              profileRes.status === "fulfilled" && profileRes.value?.ok
                ? await profileRes.value.json()
                : undefined;
            const ratios =
              ratiosRes.status === "fulfilled" && ratiosRes.value?.ok
                ? await ratiosRes.value.json()
                : undefined;

            const item: SymbolEnrichment = {
              ...parseRoicProfile(profile, now),
              ...parseRoicRatios(ratios)
            };

            if (Object.keys(item).length > 0) {
              result[symbol] = item;
              // Raised from a 30-min TTL to the fundamentals-tier 6h norm (matches ttlMs() used by
              // the other providers on this file) — ROIC profile/ratio data moves as slowly as any
              // other fundamentals source, so the tighter TTL was just needless quota burn.
              writeEnrichmentCache("roic", symbol, this.scope, this.userId, item, expiresAtRespectingMarketClose(new Date(now), ttlMs()));
            }
          } catch (err) {
            console.warn(`[roic] failed enrichment for ${symbol}:`, err);
          }
        })
      );
    }

    return result;
  }
}

// ── Alpha Vantage provider ───────────────────────────────────────────────────

// ── EARNINGS_CALENDAR fallback for `daysToEarnings` (corp-actions reallocation, 2026-08-02) ──
// Live-verified against https://www.alphavantage.co/documentation/#earnings-calendar AND a real
// call (`apikey=demo`) to the actual endpoint the same day: EARNINGS_CALENDAR is NOT premium (no
// premium-label on its doc heading — unlike TIME_SERIES_DAILY_ADJUSTED/TIME_SERIES_INTRADAY,
// which ARE premium-gated and stay out of scope; see docs/market-data-provider-pricing.md). It
// returns CSV (never JSON) with header `symbol,name,reportDate,fiscalDateEnding,estimate,
// currency,timeOfTheDay`. Critically, calling it WITHOUT a `symbol` param (AV's documented
// default) returns the ENTIRE market's upcoming-earnings list in ONE call — a real 2026-08-02
// pull with `horizon=3month` returned ~290KB / thousands of rows for a bare `demo` key — so this
// fetches the whole market ONCE and matches symbols against it client-side, instead of spending
// one of AV's ~23-25/day budget PER SYMBOL the way NEWS_SENTIMENT does. That keeps this feature's
// incremental cost at ~1 call/day (see EARNINGS_CALENDAR_TTL_MS below), reserved out of the SAME
// daily budget/key pool as NEWS_SENTIMENT via tryReserveAlphaVantageCalls/the pool (never a
// second, uncounted quota).
const EARNINGS_CALENDAR_TTL_MS = 24 * 60 * 60_000; // one authoritative market-wide pull/day is plenty
interface AlphaVantageEarningsCalendarCache {
  expiresAt: number;
  bySymbol: Map<string, EarningsCalendarEntry>;
}
let avEarningsCalendarCache: AlphaVantageEarningsCalendarCache | null = null;

/** True when `text` starts with the documented EARNINGS_CALENDAR CSV header — the cheap way to
 *  tell a real data pull apart from AV's quota/error text, which is NOT valid CSV in this shape
 *  (confirmed live 2026-08-02: a demo-key call throttled by AV's own anti-abuse behavior returned
 *  a non-CSV body for this same endpoint). Never guess-parse an unrecognized body. */
export function looksLikeAlphaVantageEarningsCalendarCsv(text: string): boolean {
  const firstLine = text.split(/\r?\n/, 1)[0]?.trim().toLowerCase() ?? "";
  return firstLine.startsWith("symbol,name,reportdate");
}

/**
 * Minimal CSV line splitter handling double-quoted fields with embedded commas — AV's company
 * names sometimes have them (e.g. `"BOISE CASCADE, L.L.C."`, confirmed in a live 2026-08-02 pull)
 * — and doubled-quote escapes (`""`). AV's calendar rows are always single physical lines; no
 * embedded newlines inside a quoted field were observed.
 */
function splitAlphaVantageCsvLine(line: string): string[] {
  const fields: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } else inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

/**
 * Parses AV's market-wide EARNINGS_CALENDAR CSV into symbol -> calendar entry. The entry's
 * `next` row keeps the EARLIEST reportDate (epoch ms, UTC midnight) — the same date this parser
 * has always returned — plus the documented `estimate` column as `epsEstimate`, which previous
 * versions threw away (the forward EPS estimate is the one field the in-repo research notes call
 * unobtainable free elsewhere). `upcoming` tracks the earliest row still in the future relative
 * to `now` (same rationale as the Finnhub parser: the 3-month horizon routinely spans a
 * just-completed report AND the next scheduled one). AV's calendar CSV carries no actuals, no
 * revenue and no quarter column, so `lastCompleted` is never set and the revenue/quarter fields
 * stay undefined. Returns an EMPTY map (never throws, never fabricates) for anything that doesn't
 * match the documented header shape.
 */
export function parseAlphaVantageEarningsCalendar(csvText: string, now: number = Date.now()): Map<string, EarningsCalendarEntry> {
  const bySymbol = new Map<string, EarningsCalendarEntry>();
  if (!csvText || !looksLikeAlphaVantageEarningsCalendarCsv(csvText)) return bySymbol;
  const lines = csvText.split(/\r?\n/).filter((l) => l.length > 0);
  if (lines.length < 2) return bySymbol; // header only / empty
  const header = splitAlphaVantageCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
  const symbolIdx = header.indexOf("symbol");
  const dateIdx = header.indexOf("reportdate");
  const estimateIdx = header.indexOf("estimate");
  if (symbolIdx === -1 || dateIdx === -1) return bySymbol; // unexpected shape — never guess
  for (let i = 1; i < lines.length; i++) {
    const cols = splitAlphaVantageCsvLine(lines[i]);
    const symbol = cols[symbolIdx]?.trim().toUpperCase();
    const dateStr = cols[dateIdx]?.trim();
    if (!symbol || !dateStr) continue;
    const ts = Date.parse(`${dateStr}T00:00:00Z`);
    if (!Number.isFinite(ts)) continue;
    // An EMPTY estimate cell is a missing value, not a zero — Number("") would fabricate 0.00 and
    // a non-numeric cell has no estimate either. Never fabricate (caught by the ABTC fixture).
    const estimateCell = estimateIdx >= 0 ? (cols[estimateIdx] ?? "").trim() : "";
    const estimateRaw = estimateCell !== "" && Number.isFinite(Number(estimateCell)) ? Number(estimateCell) : NaN;
    const parsed: EarningsCalendarRow = {
      reportDateMs: ts,
      ...(Number.isFinite(estimateRaw) ? { epsEstimate: estimateRaw } : {})
    };
    const existing = bySymbol.get(symbol);
    if (!existing) {
      bySymbol.set(symbol, entryFromEarningsRow(parsed, now));
      continue;
    }
    // Keep the EARLIEST reportDate (AV never sets lastCompleted — its CSV has no actuals), and
    // the earliest still-upcoming row for the estimate pass.
    if (ts < existing.next.reportDateMs) existing.next = parsed;
    if (!isCompletedEarningsRow(parsed, now) && (!existing.upcoming || ts < existing.upcoming.reportDateMs)) {
      existing.upcoming = parsed;
    }
  }
  return bySymbol;
}

/** Whole calendar days from `now` to `reportDateMs` (UTC midnight-to-midnight), clamped so a
 *  same-day report reads as 0 and a genuinely past date (stale calendar entry) returns undefined
 *  — never a fabricated/placeholder value. Mirrors parseDaysToEarnings' day-granularity
 *  convention (see its doc comment above) so the two sources feeding this SAME SymbolEnrichment
 *  field can't disagree by an off-by-one rounding rule depending on which one wins first-wins. */
export function alphaVantageDaysToEarnings(reportDateMs: number, now: number = Date.now()): number | undefined {
  const nowMidnightUtc = Math.floor(now / 86_400_000) * 86_400_000;
  const days = Math.round((reportDateMs - nowMidnightUtc) / 86_400_000);
  return days >= 0 ? days : undefined;
}

// ── NEWS_SENTIMENT relevance gating (NEWS_RELEVANCE_FILTER / NEWS_RELEVANCE_MIN_SCORE) ─────────
// AV's NEWS_SENTIMENT is queried with `tickers=SYMBOL` but that param does a loose association
// match — articles that barely mention the symbol still come back, each carrying its OWN
// per-ticker `relevance_score` (0..1 string, AV-documented) that both NEWS_SENTIMENT parse sites
// below (the native provider's own inline parse, and the shared parseAlphaVantageNewsSentiment
// used by the RapidAPI failover lane) used to throw away entirely. An item with no
// ticker_sentiment entry for the symbol, or an unparseable/absent relevance_score, is data AV
// never scored for this symbol — never treated as irrelevant, only ever filtered on an EXPLICIT
// low score (mirrors marketaux-provider.ts's match_score contract). Disabled
// (NEWS_RELEVANCE_FILTER=false) reproduces the exact pre-filter behavior byte-for-byte.
interface AlphaVantageTickerSentimentEntry {
  ticker?: string;
  ticker_sentiment_score?: string;
  relevance_score?: string;
}

function alphaVantageTargetTicker(
  item: Record<string, unknown>,
  symbol: string
): AlphaVantageTickerSentimentEntry | undefined {
  const arr = Array.isArray(item.ticker_sentiment) ? (item.ticker_sentiment as AlphaVantageTickerSentimentEntry[]) : [];
  return arr.find((t) => t.ticker === symbol);
}

/** True unless the filter is on AND AV scored this item's relevance to `symbol` below `minScore`
 *  — see the section comment above for the never-drop-unscored-data contract. */
function alphaVantageItemIsRelevant(
  item: Record<string, unknown>,
  symbol: string,
  filterEnabled: boolean,
  minScore: number
): boolean {
  if (!filterEnabled) return true;
  const target = alphaVantageTargetTicker(item, symbol);
  if (!target || typeof target.relevance_score !== "string") return true;
  const relevance = Number(target.relevance_score);
  if (!Number.isFinite(relevance)) return true;
  return relevance >= minScore;
}

export class AlphaVantageEnrichmentProvider implements MarketEnrichmentProvider {
  readonly name = "alpha-vantage";
  readonly costTier = "paid" as const;
  readonly configured = true;
  // NEWS_SENTIMENT (sentiment/headlines) plus a market-wide EARNINGS_CALENDAR fallback for
  // daysToEarnings (see enrich()/ensureEarningsCalendar below). Declaring this lets the cascade's
  // paid (Wave B) coverage-gap targeting dispatch this scarce provider only for symbols still
  // missing at least one of these three fields after the free wave runs (CascadingEnrichmentProvider.
  // enrich's paidIndexes.map — see EnrichmentContext's doc comment) — the same mechanism the
  // RapidAPI failover tier (AlphaVantageRapidApiEnrichmentProvider below) already relies on,
  // reused here rather than inventing a second gating path.
  readonly suppliesFields = ["sentiment", "headlines", "daysToEarnings", "epsEstimateThisQ"] as const;
  private readonly base = "https://www.alphavantage.co/query";
  private readonly scope: CacheScope;
  private readonly keySource: ApiKeySource;
  private readonly pool: AlphaVantageKeyPool;
  // Guards the all-exhausted health-log row so ONE enrich() call across many symbol chunks
  // logs at most once, not once per chunk/symbol. Reset at the top of every enrich() call.
  private allExhaustedLogged = false;

  /**
   * `apiKeyOrKeys` accepts either a single key — kept for backward compatibility with existing
   * single-key call sites/tests (e.g. `new AlphaVantageEnrichmentProvider("test-key")`) — or the
   * full key list from `resolveAlphaVantageKeyPool`. `pool` is injectable for tests (each test
   * constructs and passes its own instance so exhaustion state never leaks between tests). When
   * omitted (the production path, e.g. `getEnrichmentProvider()`), the pool is resolved via
   * `getPoolForKeys(keys)` (alpha-vantage-key-pool.ts): a registry keyed by the exact SET of keys,
   * so a per-user stored key and the scheduler's env-key pool get DISTINCT, coexisting pool
   * instances instead of one construction's key set wholesale-replacing another's rotation/
   * exhaustion state on a single shared singleton (see `getPoolForKeys`'s doc comment for the
   * incident this replaces). Two constructions with the SAME key set still share one pool
   * instance, so `AlphaVantageKeyPool.configure`'s idempotent value-diff (see its own doc comment)
   * keeps exhaustion memory intact across the per-scan provider reconstruction.
   */
  constructor(
    apiKeyOrKeys: string | string[],
    keySource: ApiKeySource = "env",
    private readonly userId?: string,
    pool?: AlphaVantageKeyPool
  ) {
    this.scope = cacheScopeForKeySource(keySource, userId);
    this.keySource = keySource;
    const keys = Array.isArray(apiKeyOrKeys) ? apiKeyOrKeys : [apiKeyOrKeys];
    if (pool) {
      this.pool = pool;
      this.pool.configure(keys);
    } else {
      this.pool = getPoolForKeys(keys);
    }
  }

  /** Logs the "entire key pool exhausted" health row AT MOST ONCE per `enrich()` call — shared by
   *  both the once-per-chunk gate and the per-symbol dispatch-time gate below (see their call
   *  sites for why exhaustion can newly appear at either checkpoint). */
  private logAllExhaustedOnce(): void {
    if (this.allExhaustedLogged) return;
    this.allExhaustedLogged = true;
    const total = this.pool.size();
    const now = Date.now();
    // This is a daily-quota exhaustion, not a transient connection failure — it cannot clear
    // before Alpha Vantage's own daily reset, so tell logApiHealth exactly when that is instead
    // of letting the generic 6h cooldown re-alert the operator every 6h for one still-ongoing
    // outage (confirmed prod pattern: 1:31 AM and 8:02 AM alerts for the same exhausted key pool).
    const quotaResetAt = new Date(now + millisUntilNextAlphaVantageDailyReset(now)).toISOString();
    logApiHealth({
      service: this.name,
      ok: false,
      // Expected free-tier daily cap — soft so the lane is DEGRADED yellow, not red STOPPED.
      soft: true,
      errorText: `Alpha Vantage: entire key pool exhausted for today (${total}/${total} keys hit the 25/day cap)`,
      keySource: this.keySource,
      userId: this.userId,
      quotaResetAt
    });
  }

  /**
   * Same alert semantics/plumbing as `logAllExhaustedOnce` (quotaResetAt, api_health_log row) —
   * and shares its `allExhaustedLogged` once-per-`enrich()`-call guard, so whichever exhaustion
   * signal fires first this call (this proactive self-imposed budget, or AV's own reactive
   * daily-cap message) wins and the other never double-alerts the operator for one ongoing
   * outage. Fired when `tryReserveAlphaVantageCalls` admits 0 while misses remain — i.e. this
   * app's own persisted daily ceiling ran out, distinct from AV itself having rejected a key.
   */
  private logBudgetExhaustedOnce(): void {
    if (this.allExhaustedLogged) return;
    this.allExhaustedLogged = true;
    const now = Date.now();
    const quotaResetAt = new Date(now + millisUntilNextAlphaVantageDailyReset(now)).toISOString();
    const budget = alphaVantageDailyCallBudget();
    logApiHealth({
      service: this.name,
      ok: false,
      soft: true,
      errorText: `Alpha Vantage: proactive daily call budget exhausted (self-limited to ${budget}/day, PROVIDER_QUOTA_ALPHA_VANTAGE_PER_DAY)`,
      keySource: this.keySource,
      userId: this.userId,
      quotaResetAt
    });
  }

  async enrich(symbols: string[], context?: EnrichmentContext): Promise<Record<string, SymbolEnrichment>> {
    const normalized = Array.from(new Set(symbols.map(normalizeSymbol))).filter(Boolean).slice(0, maxSymbols());
    if (normalized.length === 0) return {};

    const now = Date.now();
    const consented = hasDataPoolConsent(this.userId ?? "local");
    const result: Record<string, SymbolEnrichment> = {};
    const misses: string[] = [];
    // Dec 2026 cascade pass (improvement report item 5): when a free upstream already filled
    // sentiment AND headlines for a symbol THIS RUN (Alpaca news — the usual Wave A news tier),
    // AV's per-symbol NEWS_SENTIMENT call is pure waste against the 25/day budget. Skip it and
    // leave the symbol to the shared EARNINGS_CALENDAR fallback + estimate pass below, which run
    // for the whole batch regardless. The gate reads only THIS RUN's actual fills, so it
    // self-disables when the news tier is absent or returned nothing usable — then AV's own
    // sentiment fills the gap exactly as before. Skipped symbols write no cache row (nothing was
    // fetched), so every scan re-evaluates the hint at zero request cost.
    const sentimentCoveredUpstream = (symbol: string): boolean => {
      const covered = context?.coveredFields?.[symbol];
      return !!covered?.has("sentiment") && !!covered?.has("headlines");
    };
    for (const symbol of normalized) {
      const cached = readEnrichmentCache("alphavantage", symbol, this.userId, consented, now);
      if (cached) {
        result[symbol] = cached.data;
        continue;
      }
      if (sentimentCoveredUpstream(symbol)) {
        result[symbol] = {}; // NEWS_SENTIMENT skipped — calendar/estimates still apply below
        continue;
      }
      misses.push(symbol);
    }

    this.allExhaustedLogged = false;

    // Relevance-filter knobs resolved ONCE for the whole call; drop counts accumulate across
    // every symbol/chunk below into a single bounded audit row (never per-headline) — see the
    // audit() call after the loop.
    const relevanceFilterEnabled = newsRelevanceFilterEnabled();
    const relevanceMinScore = newsRelevanceMinScore();
    let relevanceDroppedHeadlines = 0;
    let relevanceDroppedSentimentSamples = 0;

    for (let i = 0; i < misses.length; i += CONCURRENCY) {
      // All-exhausted fast-fail, checked once per CONCURRENCY-sized chunk BEFORE dispatching any
      // network call: a scan that finds every pool key already capped skips the remaining
      // per-symbol fetch loop entirely instead of paying N x 1.1s of guaranteed-fail serial-paced
      // latency and writing N near-identical api_health_log rows per scan cycle — the exact prod
      // pattern this pool is meant to fix (2026-07-09 grounding: 9-19 wasted failures/minute).
      if (this.pool.allExhausted(now)) {
        this.logAllExhaustedOnce();
        for (let j = i; j < misses.length; j++) result[misses[j]] = {};
        break;
      }

      const chunk = misses.slice(i, i + CONCURRENCY);

      // Proactive, self-imposed daily budget (default 23/day — see alpha-vantage-key-pool.ts),
      // checked BEFORE dispatching any call in this chunk, same spot/shape as the reactive
      // allExhausted() fast-fail above. AV's real 25/day cap is enforced per source IP, not per
      // key, so this app self-limits below it instead of relying purely on AV's own rejection —
      // see the module doc comment on tryReserveAlphaVantageCalls for why this must be persisted
      // rather than an in-memory window. Symbols beyond the admitted count are left unenriched
      // exactly like the allExhausted() skip path above (result[symbol] = {}).
      const admitted = tryReserveAlphaVantageCalls(chunk.length, now);
      if (admitted < chunk.length) {
        for (let j = admitted; j < chunk.length; j++) result[chunk[j]] = {};
        if (admitted === 0) {
          this.logBudgetExhaustedOnce();
          for (let j = i + chunk.length; j < misses.length; j++) result[misses[j]] = {};
          break;
        }
      }
      const dispatchable = chunk.slice(0, admitted);

      await Promise.all(
        dispatchable.map(async (symbol) => {
          let dispatchKey: string | undefined;
          let keyIndex = 0;
          let dispatchedToNetwork = false;
          try {
            // deferSuccessLog: true — don't mark 200 healthy until body validates;
            // Alpha Vantage embeds quota/error messages in HTTP 200 responses. Free tier is
            // ~1 req/sec — gate through the shared per-provider pacer (provider-rate-limit.ts)
            // so this stays strictly serial instead of bursting CONCURRENCY-wide. The pool's
            // CURRENT key is read INSIDE the pacer callback (as close to actual dispatch time
            // as possible, not captured once at construction) so a rotation triggered by an
            // earlier symbol in the same chunk/batch is honored by later symbols once the
            // strictly-serial pacer gets to them. The AbortController/timeout is armed in the
            // same callback so the 6s HTTP timeout starts counting at actual dispatch time, not
            // when this call joins the (strictly-serial, so potentially long) queue.
            const response = await withProviderLimit(this.name, async () => {
              // Per-symbol re-check AT DISPATCH TIME (in addition to the once-per-chunk gate
              // above): every symbol in this CONCURRENCY-sized chunk starts together, but the
              // alpha-vantage pacer forces effectively serial dispatch (concurrency: 1 in
              // provider-rate-limit.ts's HARD_DEFAULTS) — so by the time THIS symbol's turn to
              // actually reach the network arrives, an earlier symbol in the SAME chunk may have
              // just exhausted the last live key. Without this check, `currentKey()` below would
              // still happily hand back the earliest-to-recover (but still dead) key — it only
              // returns undefined for an empty pool, never for an all-exhausted one — so every
              // remaining queued symbol in the chunk would dispatch one more guaranteed-fail call.
              if (this.pool.allExhausted(Date.now())) {
                this.logAllExhaustedOnce();
                throw new Error("Alpha Vantage: key pool exhausted");
              }
              const current = this.pool.currentKey(Date.now());
              // Shouldn't happen — the allExhausted() gate above already skips this chunk when
              // every key is capped — but never dispatch a request with no key to attach.
              if (!current) throw new Error("Alpha Vantage: key pool exhausted");
              dispatchKey = current.key;
              keyIndex = current.index;
              const url = `${this.base}?function=NEWS_SENTIMENT&tickers=${symbol}&apikey=${dispatchKey}`;
              const controller = new AbortController();
              const timeout = setTimeout(() => controller.abort(), 6000);
              try {
                return await fetchWithRetry(url, { cache: "no-store", signal: controller.signal }, {
                  service: this.name,
                  keySource: this.keySource,
                  userId: this.userId,
                  deferSuccessLog: true,
                  apiKey: dispatchKey,
                  // Exact-quota reserver (fetchWithRetry's own contract): a built-in 429 retry
                  // would re-dispatch under the SAME daily-budget reservation — one reserved
                  // call must never cost two real AV calls when the headroom is only 25-23=2.
                  retries: 0,
                  // Marks the reserved proactive-budget call (see tryReserveAlphaVantageCalls
                  // above) as actually spent the instant it reaches the real network — fires
                  // right before fetchWithRetry's own `fetch()` call, i.e. AFTER the per-
                  // credential circuit breaker and the allExhausted()/no-key throws above have
                  // already had their chance to skip this call without ever touching AV. The
                  // catch block below refunds the reservation when this never flips true.
                  // Passing durableAttempt makes this call self-recording: fetchWithRetry
                  // suppresses its default recordProviderCall on both paths for durable
                  // callers, so the usage-monitor call-volume row is written here instead
                  // (exactly one per invocation, matching the pre-budget telemetry).
                  durableAttempt: {
                    onDispatch: () => { dispatchedToNetwork = true; },
                    onResponse: (r) => {
                      recordProviderCall(this.name, { ok: r.ok, keySource: this.keySource, userId: this.userId });
                    },
                    onTransportError: () => {
                      recordProviderCall(this.name, { ok: false, keySource: this.keySource, userId: this.userId });
                    },
                  }
                });
              } finally {
                clearTimeout(timeout);
              }
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const payload = await response.json() as Record<string, unknown>;
            // Non-secret key-index tag for health-log visibility (see connections-health / the
            // ops snapshot) — only shown once the pool actually has >1 key, so a single-key
            // deployment's log text is byte-identical to before this feature existed.
            const keyTag = this.pool.size() > 1 ? ` [key ${keyIndex + 1}/${this.pool.size()}]` : "";

            if (payload && (payload.Note || payload.Information || payload["Error Message"])) {
              const rawMsg = String(payload.Note || payload.Information || payload["Error Message"]);
              // Alpha Vantage's own quota/error text has been observed echoing the caller's
              // API key (e.g. referencing the request URL) — scrub every pool key (not just the
              // one that dispatched this call) before it ever reaches api_health_log / the ops
              // snapshot.
              const msg = scrubProviderErrorTextForPool(rawMsg, this.pool.allKeys());
              // Discriminator: ONLY the genuine daily-cap message ("detected your api key")
              // means this key is dead until the next reset. The transient per-second burst
              // warning shares the same "25 requests per day" upsell text but never contains
              // that phrase — leave the sticky key in place for it; the existing 1.1s pacer is
              // what actually addresses that case.
              const isDailyCap = isAlphaVantageDailyCapMessage(rawMsg);
              if (dispatchKey && isDailyCap) {
                this.pool.markExhausted(dispatchKey);
              }
              // Daily-cap and rate-limit-shaped AV body errors are expected free-tier behavior,
              // not a broken key — soft so five of them cannot paint the lane red STOPPED.
              logApiHealth({
                service: this.name,
                ok: false,
                soft: isDailyCap || /\b25 requests per day\b|rate limit|Thank you for using Alpha Vantage/i.test(rawMsg),
                errorText: `Alpha Vantage API warning/error${keyTag}: ${msg}`,
                keySource: this.keySource,
                userId: this.userId,
                ...(isDailyCap
                  ? { quotaResetAt: new Date(Date.now() + millisUntilNextAlphaVantageDailyReset(Date.now())).toISOString() }
                  : {})
              });
              throw new Error(`Alpha Vantage API warning/error: ${msg}`);
            }
            // Same [key i/N] tag on the success row too (stored in errorText, the only free-form
            // field logApiHealth offers) — for symmetry when diagnosing which key served a given
            // request. logApiHealth only feeds api_health_error_patterns when !ok, so this never
            // creates a spurious error-pattern row.
            logApiHealth({ service: this.name, ok: true, errorText: keyTag ? `key ${keyIndex + 1}/${this.pool.size()}` : undefined, keySource: this.keySource, userId: this.userId });

            let sentiment: number | undefined;
            let headlines: string[] = [];

            if (payload && Array.isArray(payload.feed)) {
              const feed = payload.feed as Array<Record<string, unknown>>;

              // Extract headlines — relevance-gated within the SAME top-5 candidate window as the
              // pre-filter behavior (never a wider scan), so a low-relevance item in that window
              // is dropped rather than replaced by a later feed item.
              const headlineCandidates = feed.slice(0, 5);
              headlines = headlineCandidates
                .filter((item) => {
                  const relevant = alphaVantageItemIsRelevant(item, symbol, relevanceFilterEnabled, relevanceMinScore);
                  if (!relevant) relevanceDroppedHeadlines++;
                  return relevant;
                })
                .map(item => typeof item.title === "string" ? item.title.trim() : "")
                .filter(Boolean);

              // Calculate average sentiment score from ticker_sentiment
              let scoreSum = 0;
              let scoreCount = 0;

              for (const item of feed.slice(0, 20)) { // look at top 20 news items
                if (!alphaVantageItemIsRelevant(item, symbol, relevanceFilterEnabled, relevanceMinScore)) {
                  relevanceDroppedSentimentSamples++;
                  continue;
                }
                const targetTicker = alphaVantageTargetTicker(item, symbol);
                if (targetTicker && typeof targetTicker.ticker_sentiment_score === "string") {
                  const score = Number(targetTicker.ticker_sentiment_score);
                  if (Number.isFinite(score)) {
                    scoreSum += score;
                    scoreCount++;
                  }
                }
              }

              if (scoreCount > 0) {
                const avgScore = scoreSum / scoreCount;
                // Alpha vantage sentiment ranges roughly [-0.35, 0.35]. Map it to 0-100.
                sentiment = Math.max(0, Math.min(100, Math.round(50 + (avgScore * 100))));
              }
            }

            const data: SymbolEnrichment = {
              ...(sentiment !== undefined && { sentiment }),
              ...(headlines.length > 0 && { headlines })
            };

            // AV only writes to cache on a valid feed (warning/error detection above throws).
            writeEnrichmentCache("alphavantage", symbol, this.scope, this.userId, data, now + ttlMs());
            result[symbol] = data;
          } catch {
            // This symbol's reserved proactive-budget call never reached the real network
            // (reactive key-pool exhaustion discovered mid-chunk, a per-credential circuit-
            // breaker skip, or any other throw before dispatch) — give the budget back so a
            // genuinely-skipped call doesn't silently shrink today's remaining quota. A call
            // that DID reach the network (dispatchedToNetwork === true) is never refunded here,
            // even though it went on to fail/error — it already spent AV's real quota.
            if (!dispatchedToNetwork) refundAlphaVantageCalls(1);
            result[symbol] = {};
          }
        })
      );
    }

    // Single bounded audit row for the whole enrich() call, never per-headline — see the
    // matching comment on MarketauxEnrichmentProvider.enrich() (marketaux-provider.ts).
    if (relevanceDroppedHeadlines > 0 || relevanceDroppedSentimentSamples > 0) {
      audit(
        "news_relevance.dropped",
        { provider: this.name, droppedHeadlines: relevanceDroppedHeadlines, droppedSentimentSamples: relevanceDroppedSentimentSamples, minScore: relevanceMinScore },
        this.userId ?? "local"
      );
    }

    // ── EARNINGS_CALENDAR fallback for daysToEarnings ───────────────────────────────────────
    // Independent of the per-symbol NEWS_SENTIMENT loop above: this is ONE market-wide call (not
    // one per miss), backed by a shared module-level cache, and only attempted when at least one
    // symbol in THIS batch still lacks daysToEarnings after everything above (a free upstream's
    // coverage hint, or this run's own cache/sentiment fetch, which never sets it) — see
    // ensureEarningsCalendar's own TTL/budget gate for why repeated enrich() calls don't
    // re-dispatch it every time.
    if (this.needsEarningsCalendar(normalized, context, result)) {
      await this.ensureEarningsCalendar(now);
      this.applyEarningsCalendar(normalized, context, now, result);
    }
    // Fetched-but-dropped recovery (Dec 2026 cascade pass): the calendar CSV this provider (or a
    // sibling call within the TTL) already pulled carries the documented `estimate` column — the
    // forward EPS estimate. Surface it at zero marginal requests — including for symbols whose
    // daysToEarnings need is already satisfied (e.g. by Yahoo), which is why this sits OUTSIDE
    // the needsEarningsCalendar gate. AV's CSV has no actuals/revenue, so only
    // epsEstimateThisQ can ever be filled here.
    applyEarningsEstimates(normalized, avEarningsCalendarCache?.bySymbol, result);

    return result;
  }

  /** True when at least one symbol in `symbols` is missing `daysToEarnings` AND a free upstream
   *  hasn't already covered it (context.coveredFields) — the gate for whether it's worth even
   *  checking/refreshing the shared calendar cache this call. */
  private needsEarningsCalendar(
    symbols: string[],
    context: EnrichmentContext | undefined,
    result: Record<string, SymbolEnrichment>
  ): boolean {
    return symbols.some((symbol) => this.symbolNeedsDaysToEarnings(symbol, context, result));
  }

  private symbolNeedsDaysToEarnings(
    symbol: string,
    context: EnrichmentContext | undefined,
    result: Record<string, SymbolEnrichment>
  ): boolean {
    if (result[symbol]?.daysToEarnings !== undefined) return false;
    if (context?.coveredFields?.[symbol]?.has("daysToEarnings")) return false;
    return true;
  }

  /** Fills `daysToEarnings` from the shared market-wide calendar cache (never re-fetches — see
   *  ensureEarningsCalendar) for every symbol that still needs it, without disturbing any other
   *  field already present on `result[symbol]` (e.g. a NEWS_SENTIMENT cache hit's headlines). */
  private applyEarningsCalendar(
    symbols: string[],
    context: EnrichmentContext | undefined,
    now: number,
    result: Record<string, SymbolEnrichment>
  ): void {
    const bySymbol = avEarningsCalendarCache?.bySymbol;
    if (!bySymbol || bySymbol.size === 0) return;
    for (const symbol of symbols) {
      if (!this.symbolNeedsDaysToEarnings(symbol, context, result)) continue;
      const entry = bySymbol.get(symbol);
      if (!entry) continue;
      const daysToEarnings = alphaVantageDaysToEarnings(entry.next.reportDateMs, now);
      if (daysToEarnings === undefined) continue; // stale/past calendar entry — never fabricated
      result[symbol] = { ...(result[symbol] ?? {}), daysToEarnings };
    }
  }

  /**
   * Refreshes the shared market-wide earnings calendar at most once per EARNINGS_CALENDAR_TTL_MS
   * on success, or providerNegativeTtlMs() after a failed/unusable attempt (see the module doc
   * comment above the cache declaration) — so a scan that calls enrich() many times per minute
   * never dispatches more than ~1 of these per day. Reserves exactly 1 call from the SAME daily
   * budget/key pool NEWS_SENTIMENT draws from (tryReserveAlphaVantageCalls/this.pool — never a
   * second, uncounted quota), and shares the same genuine-daily-cap detection/rotation and
   * secret-scrub-before-logging behavior as the NEWS_SENTIMENT path above, since both dispatch
   * against the same AV key(s).
   */
  private async ensureEarningsCalendar(now: number): Promise<void> {
    if (avEarningsCalendarCache && avEarningsCalendarCache.expiresAt > now) return;

    if (this.pool.allExhausted(now)) {
      this.logAllExhaustedOnce();
      return;
    }
    const admitted = tryReserveAlphaVantageCalls(1, now);
    if (admitted <= 0) {
      this.logBudgetExhaustedOnce();
      return;
    }

    let dispatchedToNetwork = false;
    let dispatchKey: string | undefined;
    let keyIndex = 0;
    try {
      const body = await withProviderLimit(this.name, async () => {
        if (this.pool.allExhausted(Date.now())) {
          this.logAllExhaustedOnce();
          throw new Error("Alpha Vantage: key pool exhausted");
        }
        const current = this.pool.currentKey(Date.now());
        if (!current) throw new Error("Alpha Vantage: key pool exhausted");
        dispatchKey = current.key;
        keyIndex = current.index;
        // No `symbol=` param — the market-wide default (see the module doc comment above) so
        // this ONE call covers every symbol the cascade could ever ask about, not just this batch.
        const url = `${this.base}?function=EARNINGS_CALENDAR&horizon=3month&apikey=${dispatchKey}`;
        const controller = new AbortController();
        // Larger timeout than the per-symbol NEWS_SENTIMENT call (6s) — this is a market-wide
        // pull (~hundreds of KB, live-verified 2026-08-02), not a single-symbol news feed.
        const timeout = setTimeout(() => controller.abort(), 12_000);
        try {
          const response = await fetchWithRetry(url, { cache: "no-store", signal: controller.signal }, {
            service: this.name,
            keySource: this.keySource,
            userId: this.userId,
            deferSuccessLog: true,
            apiKey: dispatchKey,
            retries: 0,
            durableAttempt: {
              onDispatch: () => { dispatchedToNetwork = true; },
              onResponse: (r) => {
                recordProviderCall(this.name, { ok: r.ok, keySource: this.keySource, userId: this.userId });
              },
              onTransportError: () => {
                recordProviderCall(this.name, { ok: false, keySource: this.keySource, userId: this.userId });
              },
            }
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return await response.text();
        } finally {
          clearTimeout(timeout);
        }
      });

      if (looksLikeAlphaVantageEarningsCalendarCsv(body)) {
        avEarningsCalendarCache = { expiresAt: now + EARNINGS_CALENDAR_TTL_MS, bySymbol: parseAlphaVantageEarningsCalendar(body, now) };
        logApiHealth({ service: this.name, ok: true, errorText: "EARNINGS_CALENDAR refresh", keySource: this.keySource, userId: this.userId });
      } else {
        // Not the documented CSV shape — a quota/warning message or an unrecognized format
        // change. Never guess-parse it. Keep whatever calendar data we already had (a transient
        // rejection shouldn't discard yesterday's still-useful snapshot) and back off before
        // retrying.
        const msg = scrubProviderErrorTextForPool(body.slice(0, 500), this.pool.allKeys());
        if (dispatchKey && isAlphaVantageDailyCapMessage(body)) {
          this.pool.markExhausted(dispatchKey);
        }
        const keyTag = this.pool.size() > 1 ? ` [key ${keyIndex + 1}/${this.pool.size()}]` : "";
        logApiHealth({
          service: this.name,
          ok: false,
          errorText: `Alpha Vantage EARNINGS_CALENDAR warning/error${keyTag}: ${msg}`,
          keySource: this.keySource,
          userId: this.userId
        });
        avEarningsCalendarCache = { expiresAt: now + providerNegativeTtlMs(), bySymbol: avEarningsCalendarCache?.bySymbol ?? new Map() };
      }
    } catch {
      // Same refund contract as the NEWS_SENTIMENT loop above: only give the reservation back
      // when the call never actually reached the network.
      if (!dispatchedToNetwork) refundAlphaVantageCalls(1);
      avEarningsCalendarCache = { expiresAt: now + providerNegativeTtlMs(), bySymbol: avEarningsCalendarCache?.bySymbol ?? new Map() };
    }
  }
}

// ── RapidAPI-hosted enrichment providers (Mboum Finance, YH Finance 15, Alpha Vantage OVERVIEW) ──
// Three additional REDUNDANT/FAILOVER sources for the SAME fundamentals fields the free keyless
// Yahoo scrape (registered last, unconditionally, above) already fills reasonably well — added for
// extra throughput against a single shared RapidAPI subscription (owner: "request as often as we
// want almost" for data this app already gets elsewhere; NOT new fields — see the 2026-07-19
// rollout note's MVP SCOPE). All three are dormant unless RAPIDAPI_KEY is set (resolveRapidApiKey /
// getEnrichmentProvider), and each self-limits to a tiny persisted daily call budget
// (rapidapi-quota.ts) far below its real plan cap: Mboum's and YH Finance 15's real limits are
// MONTHLY (500/mo and 100/mo respectively, NOT daily), so a naive per-scan dispatch against a
// normal watchlist could exhaust an entire MONTH's quota in one run — the persisted budget divides
// that monthly cap into a small daily allowance instead. See rapidapi-quota.ts's module doc comment
// for the exact numbers/provenance and the combined 900/day safety ceiling across all three.
//
// Ordering (see getEnrichmentProvider): all three are registered AFTER YahooFinanceEnrichmentProvider
// — first-wins per field (takeScalar) means they only actually WIN a field the free scrape (and
// every earlier paid tier) left empty for that symbol. This deliberately makes them a deep failover
// tier rather than competing with the free source for fields it already covers well.

export function resolveRapidApiKey(): string | undefined {
  const key = (process.env.RAPIDAPI_KEY ?? "").trim();
  return key || undefined;
}

/** Mboum Finance and YH Finance 15 (RapidAPI's own listing describes both as fronting the same
 *  "steadyapi.com" backend) return every numeric quote field as a FORMATTED STRING ("$333.74",
 *  "+0.48", "+0.14%", "63,407,283") rather than a JSON number. Strips "$", ",", "%", and a leading
 *  "+" before parsing. Returns undefined for anything that doesn't parse to a finite number (never
 *  fabricates 0). */
export function parseRapidApiNumberString(raw: unknown): number | undefined {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(/[$,%\s]/g, "").replace(/^\+/, "");
  if (!cleaned) return undefined;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Shared RapidAPI HTTP helper: attaches the `x-rapidapi-host`/`x-rapidapi-key` headers every
 * RapidAPI-hosted product requires (auth via HEADERS, never a query param — see SECRET HANDLING in
 * the 2026-07-19 rollout note), goes through the same fetchWithRetry telemetry/circuit-breaker/
 * health-log boundary every other provider in this file uses, and scrubs the key out of any error
 * text via fetchWithRetry's own `apiKey` scrub param.
 *
 * `dispatchTracker`, when passed, is flipped true the instant the real network `fetch()` is about
 * to fire (fetchWithRetry's `durableAttempt.onDispatch`) — mirroring AlphaVantageEnrichmentProvider's
 * `dispatchedToNetwork` pattern above, so a caller's persisted-budget reservation is refunded ONLY
 * when the call never actually reached the network (a circuit-breaker skip, etc.), never when it
 * reached the network and merely failed/errored (that already spent real RapidAPI quota). Passing a
 * tracker switches usage-monitor call-volume telemetry to durable self-recording (matching AV's
 * `durableAttempt` contract — fetchWithRetry suppresses its own default `recordProviderCall` for any
 * durable caller), so it is recorded explicitly in `onResponse`/`onTransportError` below instead.
 */
async function rapidApiGetJson(
  host: string,
  path: string,
  apiKey: string,
  options: { service: string; keySource: ApiKeySource; userId?: string; timeoutMs?: number },
  dispatchTracker?: { dispatched: boolean }
): Promise<unknown> {
  // Gated through the shared per-provider pacer (provider-rate-limit.ts — see the
  // mboum-finance/yahoo-finance15/alpha-vantage-rapidapi HARD_DEFAULTS entries) so requests stay
  // within each host's real Basic-tier rate limit (1 req/sec for the steadyapi hosts, 5 req/min for
  // Alpha Vantage's RapidAPI plan) instead of bursting CONCURRENCY-wide. The AbortController/timeout
  // is armed INSIDE the pacer callback, same as YahooFinanceEnrichmentProvider/
  // AlphaVantageEnrichmentProvider above, so the timeout starts counting at actual dispatch time,
  // not when this call joins the (potentially long, strictly-serial) pacer queue.
  const requestUrl = `https://${host}${path}`;
  const response = await withProviderLimit(options.service, async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 8000);
    try {
      return await fetchWithRetry(
        requestUrl,
        {
          cache: "no-store",
          signal: controller.signal,
          headers: { "x-rapidapi-host": host, "x-rapidapi-key": apiKey }
        },
        {
          service: options.service,
          keySource: options.keySource,
          userId: options.userId,
          apiKey,
          // retries: 0 — every caller here reserves exactly one unit via tryReserveRapidApiCalls
          // before invoking this helper (see fetchWithRetry's own doc comment on this convention,
          // and the AlphaVantageEnrichmentProvider call sites above). A built-in 429 retry would
          // fire a second real fetch() against the RapidAPI host while the persisted daily budget
          // only ever gets decremented by 1, silently letting a single admitted reservation spend
          // two real upstream calls right when the scarce monthly-backed quota is closest to empty.
          retries: 0,
          // 403 = typically unsubscribed/not-entitled on RapidAPI hub (seeking-alpha delisted,
          // plan gap). Soft so it degrades yellow instead of hard STOPPED; 401 stays hard (bad key).
          softHealthStatuses: [403],
          durableAttempt: {
            onDispatch: () => { if (dispatchTracker) dispatchTracker.dispatched = true; },
            onResponse: (r) => recordProviderCall(options.service, { ok: r.ok, keySource: options.keySource, userId: options.userId }),
            onTransportError: () => recordProviderCall(options.service, { ok: false, keySource: options.keySource, userId: options.userId })
          }
        }
      );
    } finally {
      clearTimeout(timeout);
    }
  }, requestUrl);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return await response.json();
}

interface SteadyApiQuoteBody {
  symbol?: string;
  companyName?: string;
  primaryData?: { lastSalePrice?: string; netChange?: string; percentageChange?: string; volume?: string };
  keyStats?: { fiftyTwoWeekHighLow?: { value?: string } };
}

/** Parses the shared Mboum/YH-Finance-15 quote response shape into the price-family + companyName
 *  + 52-week-range fields. Every numeric leaf is a formatted string — see parseRapidApiNumberString.
 *  Tolerant of a missing/malformed body: returns {} rather than throwing, so one odd response never
 *  takes down the whole symbol's enrichment. */
export function parseSteadyApiQuote(payload: unknown): SymbolEnrichment {
  const body = (payload as { body?: SteadyApiQuoteBody } | undefined)?.body;
  if (!body) return {};
  const pd = body.primaryData ?? {};
  const price = parseRapidApiNumberString(pd.lastSalePrice);
  const intradayChangePct = parseRapidApiNumberString(pd.percentageChange);
  const volume = parseRapidApiNumberString(pd.volume);
  const companyName = typeof body.companyName === "string" && body.companyName ? body.companyName : undefined;

  let fiftyTwoWeekHigh: number | undefined;
  let fiftyTwoWeekLow: number | undefined;
  const range = body.keyStats?.fiftyTwoWeekHighLow?.value;
  if (typeof range === "string" && range.includes("-")) {
    // Split only on a "-" with whitespace on both sides (the observed separator, e.g.
    // "201.50 - 334.68"), not on a bare "-" — a naive `split("-")` would mis-tokenize a
    // negative bound (e.g. "-5.00 - 10.00") into 3 parts and silently misassign lo/hi.
    const parts = range.split(/\s+-\s+/).map((part) => parseRapidApiNumberString(part.trim()));
    const [lo, hi] = parts;
    if (typeof lo === "number") fiftyTwoWeekLow = lo;
    if (typeof hi === "number") fiftyTwoWeekHigh = hi;
  }

  return {
    ...(price !== undefined && price > 0 && { price }),
    ...(intradayChangePct !== undefined && { intradayChangePct }),
    ...(volume !== undefined && volume >= 0 && { volume }),
    ...(companyName !== undefined && { companyName }),
    ...(fiftyTwoWeekHigh !== undefined && { fiftyTwoWeekHigh }),
    ...(fiftyTwoWeekLow !== undefined && { fiftyTwoWeekLow })
  };
}

/** Tolerant extraction of sector/industry from the "asset-profile" module response — the ONLY
 *  module name confirmed live against either host (multi-module and other module names are
 *  explicitly UNCONFIRMED — see the 2026-07-19 rollout note). The exact wrapper shape around
 *  `{sector, industry}` was only directly observed on the YH Finance 15 host; this scans several
 *  plausible nesting levels (bare, `.body`, `.assetProfile`, `.body.assetProfile`) rather than
 *  assuming one, so a shape difference on the Mboum host degrades to {} instead of throwing. */
export function parseSteadyApiAssetProfile(payload: unknown): SymbolEnrichment {
  const root = payload as Record<string, unknown> | undefined;
  if (!root) return {};
  const bodyRec = root.body as Record<string, unknown> | undefined;
  const candidates: Array<Record<string, unknown> | undefined> = [
    root,
    bodyRec,
    root.assetProfile as Record<string, unknown> | undefined,
    bodyRec?.assetProfile as Record<string, unknown> | undefined
  ];
  for (const candidate of candidates) {
    const sector = typeof candidate?.sector === "string" && candidate.sector ? candidate.sector : undefined;
    const industry = typeof candidate?.industry === "string" && candidate.industry ? candidate.industry : undefined;
    if (sector || industry) {
      return { ...(sector !== undefined && { sector }), ...(industry !== undefined && { industry }) };
    }
  }
  return {};
}

/**
 * Shared implementation for Mboum Finance and YH Finance 15 — RapidAPI's own listing describes both
 * as fronting the same "steadyapi.com" backend, and their confirmed response shapes are byte-
 * identical (2026-07-19 ground truth). Only the host, the "/api" path prefix (YH Finance 15 only),
 * and the quote endpoint's symbol query-param name (`symbol` vs `ticker`) differ between the two.
 *
 * MVP-narrow by design: only the confirmed "quote" (price-family + companyName + 52-week range)
 * and "asset-profile" (sector/industry) calls are made — up to 2 requests/symbol, EACH gated by
 * this provider's own tiny persisted daily budget (rapidapi-quota.ts) before it dispatches. A
 * symbol that doesn't clear the budget gate is simply left unenriched by this provider this run and
 * falls through to whatever else in the cascade can fill it (the free Yahoo scrape, in practice).
 */
export class SteadyApiEnrichmentProvider implements MarketEnrichmentProvider {
  readonly configured = true;
  readonly costTier = "paid" as const;
  // Quota-scarce: YH Finance 15's Basic tier is 100 requests per MONTH (Mboum ~500/month), so this
  // lane must only ever be spent on symbols the free keyless Yahoo scrape (and every earlier tier)
  // left with a real gap. See the cascade's wave-two gate in CascadingEnrichmentProvider.enrich.
  readonly quotaScarce = true;
  // Exactly the keys parseSteadyApiQuote + parseSteadyApiAssetProfile can produce — keep in sync
  // with those two parsers (a field omitted here would never trigger a call and would be lost).
  readonly suppliesFields = [
    "price",
    "intradayChangePct",
    "volume",
    "companyName",
    "fiftyTwoWeekHigh",
    "fiftyTwoWeekLow",
    "sector",
    "industry"
  ] as const;
  private readonly scope: CacheScope;
  private readonly keySource: ApiKeySource;
  // Mboum's modules-endpoint param name is UNCONFIRMED (only Mboum's OWN quote endpoint —
  // `symbol=` — and the sibling YH Finance host's modules endpoint — `ticker=` — were directly
  // tested; see the rollout note). Rather than hardcode a guess, the first modules call this
  // process makes tries `initialModuleParam`; if that response yields neither sector nor industry,
  // it retries ONCE with the other param name and remembers whichever one worked for the rest of
  // this process's lifetime (cheap to re-learn after a restart — this is a low-volume failover
  // source, and `moduleParamConfirmed` skips the guesswork entirely on the host where it's known).
  private resolvedModuleParam: string | undefined;

  constructor(
    readonly name: RapidApiProviderKey,
    private readonly host: string,
    private readonly apiPathPrefix: string,
    private readonly quoteSymbolParam: string,
    private readonly initialModuleParam: string,
    private readonly moduleParamConfirmed: boolean,
    private readonly apiKey: string,
    keySource: ApiKeySource,
    private readonly userId?: string
  ) {
    this.scope = cacheScopeForKeySource(keySource, userId);
    this.keySource = keySource;
  }

  async enrich(symbols: string[], context?: EnrichmentContext): Promise<Record<string, SymbolEnrichment>> {
    const normalized = Array.from(new Set(symbols.map(normalizeSymbol))).filter(Boolean).slice(0, maxSymbols());
    if (normalized.length === 0) return {};

    const now = Date.now();
    const consented = hasDataPoolConsent(this.userId ?? "local");
    const result: Record<string, SymbolEnrichment> = {};
    const misses: string[] = [];
    for (const symbol of normalized) {
      const cached = readEnrichmentCache(this.name, symbol, this.userId, consented, now);
      if (cached) result[symbol] = cached.data;
      else misses.push(symbol);
    }
    if (misses.length === 0) return result;

    for (let i = 0; i < misses.length; i += CONCURRENCY) {
      const chunk = misses.slice(i, i + CONCURRENCY);
      await Promise.all(chunk.map((symbol) => this.enrichOne(symbol, context, now, result)));
    }
    return result;
  }

  private async enrichOne(
    symbol: string,
    context: EnrichmentContext | undefined,
    now: number,
    result: Record<string, SymbolEnrichment>
  ): Promise<void> {
    // Skip the quote call when a prior wave already filled price (volume is optional extra).
    // Wave C often arrives only because sector/industry is missing — modules can fill that
    // without burning a RapidAPI quote reservation.  Do not reserve a quote unit when skipping.
    const covered = context?.coveredFields?.[symbol];
    const wantModules = !covered || !covered.has("sector") || !covered.has("industry");
    const wantQuote = !covered || !covered.has("price");

    let quoteData: SymbolEnrichment = {};
    if (wantQuote) {
      const quoteAdmitted = tryReserveRapidApiCalls(this.name, 1, now) > 0;
      if (quoteAdmitted) {
        const tracker = { dispatched: false };
        try {
          const payload = await rapidApiGetJson(
            this.host,
            `${this.apiPathPrefix}/v1/markets/quote?${this.quoteSymbolParam}=${encodeURIComponent(symbol)}&type=STOCKS`,
            this.apiKey,
            { service: this.name, keySource: this.keySource, userId: this.userId },
            tracker
          );
          quoteData = parseSteadyApiQuote(payload);
        } catch {
          if (!tracker.dispatched) refundRapidApiCalls(this.name, 1, now);
        }
      }
    }

    const moduleData = wantModules ? await this.fetchAssetProfile(symbol, now) : {};

    const merged: SymbolEnrichment = { ...quoteData, ...moduleData };
    if (Object.keys(merged).length > 0) {
      writeEnrichmentCache(this.name, symbol, this.scope, this.userId, merged, now + ttlMs());
    }
    result[symbol] = merged;
  }

  private async fetchAssetProfile(symbol: string, now: number): Promise<SymbolEnrichment> {
    const firstParam = this.resolvedModuleParam ?? this.initialModuleParam;
    const params = this.moduleParamConfirmed || this.resolvedModuleParam
      ? [firstParam]
      : [firstParam, this.otherParam(firstParam)];

    for (const param of params) {
      const admitted = tryReserveRapidApiCalls(this.name, 1, now) > 0;
      if (!admitted) return {};
      const tracker = { dispatched: false };
      try {
        const payload = await rapidApiGetJson(
          this.host,
          `${this.apiPathPrefix}/v1/markets/stock/modules?${param}=${encodeURIComponent(symbol)}&module=asset-profile`,
          this.apiKey,
          { service: this.name, keySource: this.keySource, userId: this.userId },
          tracker
        );
        const parsed = parseSteadyApiAssetProfile(payload);
        if (Object.keys(parsed).length > 0) {
          this.resolvedModuleParam = param; // remember what worked — skip the guesswork next time
          return parsed;
        }
        // Reached the network and got a response, but neither sector nor industry was present —
        // worth trying the other param name once on an unconfirmed host before giving up.
      } catch {
        if (!tracker.dispatched) refundRapidApiCalls(this.name, 1, now);
      }
    }
    return {};
  }

  private otherParam(param: string): string {
    return param === "symbol" ? "ticker" : "symbol";
  }
}

function alphaVantageOverviewErrorMessage(payload: unknown): string | undefined {
  const p = payload as Record<string, unknown> | undefined;
  if (!p) return undefined;
  const raw = p.Note || p.Information || p["Error Message"];
  return typeof raw === "string" && raw ? raw : undefined;
}

function avOverviewNumber(raw: unknown): number | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "None" || trimmed === "-") return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function avOverviewString(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed && trimmed !== "None" ? trimmed : undefined;
}

/**
 * Maps Alpha Vantage's OVERVIEW response into EXISTING SymbolEnrichment fundamentals fields ONLY
 * (owner instruction: no new schema fields this pass) — restricted to fields whose scale AV's
 * documented schema makes unambiguous, cross-checked against how YahooFinanceEnrichmentProvider
 * already stores the SAME field so the two sources stay unit-consistent under first-wins merging:
 *   - dividendYield: AV's `DividendYield` is a decimal fraction (e.g. "0.0068"), same convention as
 *     Yahoo's `trailingAnnualDividendYield` — converted to percentage points (*100), matching Yahoo.
 *   - epsGrowth: AV's `QuarterlyEarningsGrowthYOY` is also a decimal fraction, but
 *     YahooFinanceEnrichmentProvider stores its `epsGrowth` as the RAW fraction with NO *100
 *     conversion (see `fetchSymbol` above) — mirrored here unconverted so the two sources can't
 *     disagree by a factor of 100 depending on which one wins first-wins for a given symbol.
 * Deliberately SKIPS a few OVERVIEW fields that would otherwise map onto existing SymbolEnrichment
 * properties:
 *   - PercentInstitutions → institutionOwnershipPct: AV's documented scale for this field could not
 *     be confirmed (unlike Yahoo's institutionOwnership, an unambiguous 0-1 fraction) — mapping it
 *     on an unverified assumption risks silently reporting institutional ownership off by 100x.
 *     Left unmapped until confirmed against a real response.
 *   - ReturnOnEquityTTM/ReturnOnAssetsTTM/AnalystTargetPrice: OVERVIEW does supply these, but they're
 *     outside the MVP field list this pass targets — kept out to hold the surface area to what was
 *     actually scoped, not because AV lacks them.
 *   - shortPercentOfFloat/debtToEquity/fcfYield/daysToEarnings: OVERVIEW has no equivalent field at
 *     all (no short-interest, no leverage ratio, no FCF, no calendar) — never fabricated.
 */
export function parseAlphaVantageOverview(payload: Record<string, unknown>): SymbolEnrichment {
  const peRatio = avOverviewNumber(payload.PERatio);
  const dividendYieldRaw = avOverviewNumber(payload.DividendYield);
  const eps = avOverviewNumber(payload.EPS);
  const sector = avOverviewString(payload.Sector);
  const industry = avOverviewString(payload.Industry);
  const pbRatio = avOverviewNumber(payload.PriceToBookRatio);
  const beta = avOverviewNumber(payload.Beta);
  const fiftyTwoWeekHigh = avOverviewNumber(payload["52WeekHigh"]);
  const fiftyTwoWeekLow = avOverviewNumber(payload["52WeekLow"]);
  const epsGrowthRaw = avOverviewNumber(payload.QuarterlyEarningsGrowthYOY);

  const strongBuy = avOverviewNumber(payload.AnalystRatingStrongBuy);
  const buy = avOverviewNumber(payload.AnalystRatingBuy);
  const hold = avOverviewNumber(payload.AnalystRatingHold);
  const sell = avOverviewNumber(payload.AnalystRatingSell);
  const strongSell = avOverviewNumber(payload.AnalystRatingStrongSell);
  let analystBySource: Record<string, AnalystRatingDetail> | undefined;
  if ([strongBuy, buy, hold, sell, strongSell].some((v) => typeof v === "number")) {
    const counts = { strongBuy: strongBuy ?? 0, buy: buy ?? 0, hold: hold ?? 0, sell: sell ?? 0, strongSell: strongSell ?? 0 };
    const score = analystScoreFromCounts(counts);
    if (score !== undefined) {
      analystBySource = { "alpha-vantage-rapidapi": { score: Math.round(score), label: labelFromAnalystScore(score), counts } };
    }
  }

  return {
    ...(peRatio !== undefined && peRatio > 0 && { peRatio }),
    ...(dividendYieldRaw !== undefined && dividendYieldRaw >= 0 && { dividendYield: Math.round(dividendYieldRaw * 10000) / 100 }),
    ...(eps !== undefined && { eps }),
    ...(sector !== undefined && { sector }),
    ...(industry !== undefined && { industry }),
    ...(pbRatio !== undefined && pbRatio > 0 && { pbRatio }),
    ...(beta !== undefined && { beta }),
    ...(fiftyTwoWeekHigh !== undefined && { fiftyTwoWeekHigh }),
    ...(fiftyTwoWeekLow !== undefined && { fiftyTwoWeekLow }),
    ...(epsGrowthRaw !== undefined && { epsGrowth: epsGrowthRaw }),
    ...(analystBySource !== undefined && { analystBySource })
  };
}

/**
 * Parse Alpha Vantage NEWS_SENTIMENT feed (native or RapidAPI — byte-identical shape) into
 * sentiment 0–100 + up to 5 headlines. Shared by the RapidAPI failover lane. Relevance-gated by
 * the same alphaVantageItemIsRelevant contract as the native provider's own inline parse above —
 * see that section's comment for the never-drop-unscored-data rule and the disabled-knob
 * byte-identical guarantee.
 */
export function parseAlphaVantageNewsSentiment(
  payload: Record<string, unknown>,
  symbol: string
): Pick<SymbolEnrichment, "sentiment" | "headlines"> {
  if (!payload || !Array.isArray(payload.feed)) return {};
  const feed = payload.feed as Array<Record<string, unknown>>;
  const filterEnabled = newsRelevanceFilterEnabled();
  const minScore = newsRelevanceMinScore();

  const headlines = feed
    .slice(0, 5)
    .filter((item) => alphaVantageItemIsRelevant(item, symbol, filterEnabled, minScore))
    .map((item) => (typeof item.title === "string" ? item.title.trim() : ""))
    .filter(Boolean);

  let scoreSum = 0;
  let scoreCount = 0;
  for (const item of feed.slice(0, 20)) {
    if (!alphaVantageItemIsRelevant(item, symbol, filterEnabled, minScore)) continue;
    const targetTicker = alphaVantageTargetTicker(item, symbol);
    if (targetTicker && typeof targetTicker.ticker_sentiment_score === "string") {
      const score = Number(targetTicker.ticker_sentiment_score);
      if (Number.isFinite(score)) {
        scoreSum += score;
        scoreCount++;
      }
    } else if (typeof item.overall_sentiment_score === "number" && Number.isFinite(item.overall_sentiment_score)) {
      // Fallback when ticker_sentiment is absent (some RapidAPI responses only carry overall).
      scoreSum += item.overall_sentiment_score;
      scoreCount++;
    }
  }

  const sentiment =
    scoreCount > 0
      ? Math.max(0, Math.min(100, Math.round(50 + (scoreSum / scoreCount) * 100)))
      : undefined;

  return {
    ...(sentiment !== undefined && { sentiment }),
    ...(headlines.length > 0 && { headlines })
  };
}

/**
 * Alpha Vantage via RapidAPI (host alpha-vantage.p.rapidapi.com) — a DIFFERENT credential/transport
 * from the native AlphaVantageEnrichmentProvider above (query-param `apikey=`, own key pool, 25/day
 * native per-source-IP cap). This lane authenticates via the x-rapidapi-host/x-rapidapi-key headers
 * instead, and its real quota shape is a flat 500/day (RapidAPI dashboard, owner-confirmed) + 5
 * req/min — nothing like the native key-pool's daily cap, so it gets its OWN persisted budget
 * (rapidapi-quota.ts) rather than sharing tryReserveAlphaVantageCalls. Confirmed byte-identical JSON
 * shape to native (2026-07-19 ground truth). Wires OVERVIEW (fundamentals) plus NEWS_SENTIMENT
 * (headlines/sentiment) when the coveredFields hint still shows those gaps — so Alpaca/Yahoo news
 * winners do not burn this quota.
 */
export class AlphaVantageRapidApiEnrichmentProvider implements MarketEnrichmentProvider {
  readonly name = "alpha-vantage-rapidapi";
  readonly costTier = "paid" as const;
  readonly configured = true;
  // Quota-scarce (500/day shared against the 900/day combined ceiling) — gated into the cascade's
  // second wave so it is never spent on a symbol every field it supplies is already filled for.
  readonly quotaScarce = true;
  // Keep in sync with parseAlphaVantageOverview + parseAlphaVantageNewsSentiment.
  readonly suppliesFields = [
    "peRatio",
    "dividendYield",
    "eps",
    "sector",
    "industry",
    "pbRatio",
    "beta",
    "fiftyTwoWeekHigh",
    "fiftyTwoWeekLow",
    "epsGrowth",
    "analystBySource",
    "sentiment",
    "headlines"
  ] as const;
  private readonly host = "alpha-vantage.p.rapidapi.com";
  private readonly scope: CacheScope;
  private readonly keySource: ApiKeySource;

  constructor(private readonly apiKey: string, keySource: ApiKeySource = "env", private readonly userId?: string) {
    this.scope = cacheScopeForKeySource(keySource, userId);
    this.keySource = keySource;
  }

  async enrich(symbols: string[], context?: EnrichmentContext): Promise<Record<string, SymbolEnrichment>> {
    const normalized = Array.from(new Set(symbols.map(normalizeSymbol))).filter(Boolean).slice(0, maxSymbols());
    if (normalized.length === 0) return {};

    const now = Date.now();
    const consented = hasDataPoolConsent(this.userId ?? "local");
    const result: Record<string, SymbolEnrichment> = {};
    const misses: string[] = [];
    for (const symbol of normalized) {
      const cached = readEnrichmentCache(this.name, symbol, this.userId, consented, now);
      if (cached) result[symbol] = cached.data;
      else misses.push(symbol);
    }
    if (misses.length === 0) return result;

    for (let i = 0; i < misses.length; i += CONCURRENCY) {
      const chunk = misses.slice(i, i + CONCURRENCY);
      await Promise.all(
        chunk.map(async (symbol) => {
          const covered = context?.coveredFields?.[symbol];
          // epsGrowth / analystBySource alone must not burn an OVERVIEW reservation.
          const needOverview = !covered || AV_RAPIDAPI_OVERVIEW_CORE_FIELDS.some((f) => !covered.has(f));
          const needNews = !covered || !covered.has("sentiment") || !covered.has("headlines");
          if (!needOverview && !needNews) {
            result[symbol] = {};
            return;
          }

          const merged: SymbolEnrichment = {};

          if (needOverview) {
            const admitted = tryReserveRapidApiCalls("alpha-vantage-rapidapi", 1, now) > 0;
            if (admitted) {
              const tracker = { dispatched: false };
              try {
                const payload = await rapidApiGetJson(
                  this.host,
                  `/query?function=OVERVIEW&symbol=${encodeURIComponent(symbol)}`,
                  this.apiKey,
                  { service: this.name, keySource: this.keySource, userId: this.userId },
                  tracker
                );
                const errorMessage = alphaVantageOverviewErrorMessage(payload);
                if (errorMessage) {
                  logApiHealth({
                    service: this.name,
                    ok: false,
                    errorText: scrubProviderErrorText(`Alpha Vantage (RapidAPI) API warning/error: ${errorMessage}`, this.apiKey),
                    keySource: this.keySource,
                    userId: this.userId
                  });
                  throw new Error("Alpha Vantage (RapidAPI) API warning/error");
                }
                Object.assign(merged, parseAlphaVantageOverview(payload as Record<string, unknown>));
              } catch {
                if (!tracker.dispatched) refundRapidApiCalls("alpha-vantage-rapidapi", 1, now);
              }
            }
          }

          if (needNews) {
            const admitted = tryReserveRapidApiCalls("alpha-vantage-rapidapi", 1, now) > 0;
            if (admitted) {
              const tracker = { dispatched: false };
              try {
                const payload = await rapidApiGetJson(
                  this.host,
                  `/query?function=NEWS_SENTIMENT&tickers=${encodeURIComponent(symbol)}&limit=50`,
                  this.apiKey,
                  { service: this.name, keySource: this.keySource, userId: this.userId },
                  tracker
                );
                if (payload && typeof payload === "object") {
                  const errMsg = alphaVantageOverviewErrorMessage(payload);
                  if (errMsg) throw new Error(errMsg);
                  Object.assign(merged, parseAlphaVantageNewsSentiment(payload as Record<string, unknown>, symbol));
                }
              } catch {
                if (!tracker.dispatched) refundRapidApiCalls("alpha-vantage-rapidapi", 1, now);
              }
            }
          }

          if (Object.keys(merged).length > 0) {
            writeEnrichmentCache(this.name, symbol, this.scope, this.userId, merged, now + ttlMs());
          }
          result[symbol] = merged;
        })
      );
    }
    return result;
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function num(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

// Massive REST responses wrap rows in `{ status, request_id, results: [...] }`. Return the first row.
function massiveFirstResult(value: unknown): Record<string, unknown> | undefined {
  const results = (value as { results?: unknown } | null)?.results;
  if (Array.isArray(results) && results.length > 0 && typeof results[0] === "object" && results[0] !== null) {
    return results[0] as Record<string, unknown>;
  }
  return undefined;
}

/** Twelve Data's current quote is `last`, then `close`.  `previous_close` and volume are not the price. */
export function twelveDataObservedPrice(q: Record<string, unknown>): number | undefined {
  const last = firstNumber(q, ["last"]);
  if (typeof last === "number" && last > 0) return last;
  const close = firstNumber(q, ["close"]);
  if (typeof close === "number" && close > 0) return close;
  return undefined;
}

function firstNumber(row: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = row[key];
    if (value === null || value === undefined || value === "") continue;
    const parsed = typeof value === "number" ? value : Number(String(value).replace(/[$,%\s,]/g, ""));
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function firstString(row: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return undefined;
}

function normalizePercent(value: number): number {
  const pct = Math.abs(value) <= 1 ? value * 100 : value;
  return Math.round(pct * 100) / 100;
}

// Lightweight headline sentiment proxy: counts positive vs negative finance keywords.
const POSITIVE_WORDS = ["beat", "beats", "surge", "surges", "soar", "soars", "rally", "rallies", "upgrade", "upgraded", "record", "growth", "gains", "jumps", "outperform", "buy", "bullish", "strong", "raises", "profit", "wins"];
const NEGATIVE_WORDS = ["miss", "misses", "plunge", "plunges", "drop", "drops", "fall", "falls", "downgrade", "downgraded", "cut", "cuts", "loss", "losses", "warning", "warns", "lawsuit", "probe", "bearish", "weak", "slump", "decline", "fraud", "recall"];

export function scoreHeadlines(headlines: string[]): number {
  let positive = 0;
  let negative = 0;
  for (const headline of headlines) {
    for (const word of headline.toLowerCase().split(/[^a-z]+/)) {
      if (POSITIVE_WORDS.includes(word)) positive += 1;
      if (NEGATIVE_WORDS.includes(word)) negative += 1;
    }
  }
  if (positive + negative === 0) return 50;
  // Damped tanh on the NET signal so a few positive words no longer peg the score at 100.
  // net 1→66, 2→74, 3→81, 5→91 … and it never reaches a hard 0/100 (clamped to 5–95).
  const net = positive - negative;
  const raw = 50 + 50 * Math.tanh(net / 3.5);
  return Math.max(5, Math.min(95, Math.round(raw)));
}

export function clearEnrichmentCache(): void {
  cache.clear();
  clearYahooSessionCredsCache();
  avEarningsCalendarCache = null;
  finnhubEarningsCalendarCache = null;
}

export class FintechStudiosEnrichmentProvider implements MarketEnrichmentProvider {
  readonly name = "fintechstudios";
  readonly costTier = "paid" as const;
  readonly configured = true;
  private readonly base: string;
  private readonly scope: CacheScope;
  private readonly keySource: ApiKeySource;

  constructor(
    private readonly apiKey: string,
    keySource: ApiKeySource = "env",
    private readonly userId?: string
  ) {
    this.base = process.env.FINTECH_STUDIOS_BASE_URL ?? "https://studio.fintechstudios.com/api/v1";
    this.scope = cacheScopeForKeySource(keySource, userId);
    this.keySource = keySource;
  }

  async enrich(symbols: string[]): Promise<Record<string, SymbolEnrichment>> {
    const normalized = Array.from(new Set(symbols.map(normalizeSymbol))).filter(Boolean).slice(0, maxSymbols());
    if (normalized.length === 0) return {};

    const now = Date.now();
    const consented = hasDataPoolConsent(this.userId ?? "local");
    const result: Record<string, SymbolEnrichment> = {};
    const misses: string[] = [];
    for (const symbol of normalized) {
      const cached = readEnrichmentCache("fintechstudios", symbol, this.userId, consented, now);
      if (cached) {
        result[symbol] = cached.data;
      } else {
        misses.push(symbol);
      }
    }

    if (misses.length === 0) return result;

    for (let i = 0; i < misses.length; i += CONCURRENCY) {
      const chunk = misses.slice(i, i + CONCURRENCY);
      await Promise.all(
        chunk.map(async (symbol) => {
          try {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 8000);
            let headlines: string[] = [];
            let sentiment: number | undefined;

            try {
              const url = `${this.base.replace(/\/$/, "")}/search`;
              const response = await fetchWithRetry(url, {
                method: "POST",
                headers: {
                  "Authorization": `Bearer ${this.apiKey}`,
                  "Content-Type": "application/json",
                },
                body: JSON.stringify({
                  query: `${symbol} stock`,
                  limit: 5,
                }),
                cache: "no-store",
                signal: controller.signal,
              }, {
                service: this.name,
                keySource: this.keySource,
                userId: this.userId,
                // Read-only search expressed as a POST body — replaying it cannot duplicate a
                // write, so it keeps the transport retry it had before the idempotency gate.
                retryNonIdempotent: true
              });

              if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
              }

              const json = (await response.json()) as {
                data?: {
                  articles?: Array<{ title?: string }>;
                };
              };

              const articles = json.data?.articles || [];
              headlines = articles
                .map((a) => (typeof a.title === "string" ? a.title.trim() : ""))
                .filter(Boolean)
                .slice(0, 5);

              if (headlines.length > 0) {
                sentiment = scoreHeadlines(headlines);
              }
            } finally {
              clearTimeout(timeout);
            }

            const data: SymbolEnrichment = {
              ...(headlines.length > 0 && { headlines }),
              ...(sentiment !== undefined && { sentiment }),
            };

            if (headlines.length > 0) {
              writeEnrichmentCache("fintechstudios", symbol, this.scope, this.userId, data, now + ttlMs());
            }
            result[symbol] = data;
          } catch (err) {
            console.error(`[data-providers] Fintech Studios error for ${symbol}:`, err);
            result[symbol] = {};
          }
        })
      );
    }

    return result;
  }
}

// ── Tiingo provider ───────────────────────────────────────────────────────────
// Free plan: IEX real-time quotes, ticker meta (company name), and news.

export class TiingoEnrichmentProvider implements MarketEnrichmentProvider {
  readonly name = "tiingo";
  readonly costTier = "paid" as const;
  readonly configured = true;
  private readonly scope: CacheScope;
  private readonly keySource: ApiKeySource;

  constructor(
    private readonly apiKey: string,
    keySource: ApiKeySource = "env",
    private readonly userId?: string
  ) {
    this.scope = cacheScopeForKeySource(keySource, userId);
    this.keySource = keySource;
  }

  async enrich(symbols: string[]): Promise<Record<string, SymbolEnrichment>> {
    const normalized = Array.from(new Set(symbols.map(normalizeSymbol))).filter(Boolean).slice(0, maxSymbols());
    if (normalized.length === 0) return {};

    const now = Date.now();
    const consented = hasDataPoolConsent(this.userId ?? "local");
    const result: Record<string, SymbolEnrichment> = {};
    const misses: string[] = [];

    // Namespace the cache by news-drop mode: a news-dropped row has no headlines/sentiment, so it
    // must NOT be served once the mode is turned back off (mirrors finnhub's "finnhub-norec"
    // keying). Default ON since the Dec 2026 cascade pass (report item 4): /tiingo/news 403s on
    // the free key and burns a third of the 50/hr budget — see tiingoDropNewsEnabled().
    const dropNews = tiingoDropNewsEnabled();
    const cacheKey = dropNews ? "tiingo-nonews" : "tiingo";

    for (const symbol of normalized) {
      const cached = readEnrichmentCache(cacheKey, symbol, this.userId, consented, now);
      if (cached) result[symbol] = cached.data;
      else misses.push(symbol);
    }

    const headers = { "Authorization": `Token ${this.apiKey}`, "Accept": "application/json" };
    if (misses.length === 0) return result;

    // UNIFORM request quota (provider-rate-limit.ts RATE_QUOTAS): tiingo = 50/hour + 1000/day, and each
    // symbol costs `perSymbol` requests (iex + daily [+ news]). admit() returns how many REQUESTS fit
    // right now; we query floor(that / perSymbol) best-first symbols and defer the rest best-effort.
    // Scan-size-agnostic + per-credential; never stalls. (Owner's Tiingo dashboard showed hourly at
    // -10/50 — an unpaced 30-symbol scan fires ~90 requests and 403s.)
    const perSymbol = callsPerSymbol("tiingo", { dropExtra: dropNews });
    const credKey = await apiKeyFingerprint(this.apiKey);
    if (isPaidQuoteBreakerCooling("tiingo", this.keySource, Date.now(), credKey)) {
      for (const symbol of misses) result[symbol] = {};
      return result;
    }
    const allowedRequests = admitProviderRequests("tiingo", credKey, misses.length * perSymbol);
    const symbolsAllowed = Math.floor(allowedRequests / perSymbol);
    // admit() budgets in REQUESTS but we only dispatch whole symbols — hand back the partial remainder
    // (e.g. 50/hour leaves 2 after 16×3) so those phantom reservations don't drain the daily window or
    // block the last symbols of a later scan.
    refundProviderRequests("tiingo", credKey, allowedRequests - symbolsAllowed * perSymbol);
    const toQuery = misses.slice(0, symbolsAllowed);
    for (const symbol of misses.slice(symbolsAllowed)) result[symbol] = {}; // deferred; not queried this run
    if (toQuery.length === 0) return result; // no hourly budget left — best-effort only
    const negativeCache = (symbol: string) => {
      writeEnrichmentCache(cacheKey, symbol, this.scope, this.userId, {}, now + providerNegativeTtlMs());
      result[symbol] = {};
    };

    for (let i = 0; i < toQuery.length; i += CONCURRENCY) {
      const chunk = toQuery.slice(i, i + CONCURRENCY);
      await Promise.all(
        chunk.map(async (symbol) => {
          try {
            const ticker = symbol.toLowerCase();
            const tiingoCalls = [
              this.getJson(`https://api.tiingo.com/iex/${ticker}?token=${this.apiKey}`, headers, credKey),
              this.getJson(`https://api.tiingo.com/tiingo/daily/${ticker}?token=${this.apiKey}`, headers, credKey)
            ];
            if (!dropNews) tiingoCalls.push(this.getJson(`https://api.tiingo.com/tiingo/news?tickers=${ticker}&limit=5&token=${this.apiKey}`, headers, credKey));
            const [iexRaw, metaRaw, newsRaw = { status: "rejected" as const, reason: new Error("news skipped") }] = await Promise.allSettled(tiingoCalls);

            let price: number | undefined;
            let bid: number | undefined;
            let ask: number | undefined;
            let bidSize: number | undefined;
            let askSize: number | undefined;
            let volume: number | undefined;
            let prevClose: number | undefined;
            let open: number | undefined;
            let high: number | undefined;
            let low: number | undefined;
            let intradayChangePct: number | undefined;
            let netChange: number | undefined;
            let asOf: string | undefined;

            if (iexRaw.status === "fulfilled") {
              const arr = Array.isArray(iexRaw.value) ? iexRaw.value : [iexRaw.value];
              if (arr.length > 0 && arr[0] && typeof arr[0] === "object") {
                const q = arr[0] as Record<string, unknown>;
                const last = firstNumber(q, ["tngoLast", "mid", "lastPrice", "last"]);
                if (last && last > 0) price = last;
                const b = firstNumber(q, ["bidPrice"]);
                if (b && b > 0) bid = b;
                const a = firstNumber(q, ["askPrice"]);
                if (a && a > 0) ask = a;
                const bs = firstNumber(q, ["bidSize"]);
                if (bs && bs > 0) bidSize = bs;
                const as_ = firstNumber(q, ["askSize"]);
                if (as_ && as_ > 0) askSize = as_;
                const v = firstNumber(q, ["volume"]);
                if (v && v > 0) volume = v;
                const pc = firstNumber(q, ["prevClose"]);
                if (pc && pc > 0) prevClose = pc;
                const o = firstNumber(q, ["open"]);
                if (o && o > 0) open = o;
                const h = firstNumber(q, ["high"]);
                if (h && h > 0) high = h;
                const l = firstNumber(q, ["low"]);
                if (l && l > 0) low = l;

                if (price && prevClose && prevClose > 0) {
                  intradayChangePct = Math.round(((price - prevClose) / prevClose) * 10000) / 100;
                  netChange = Math.round((price - prevClose) * 100) / 100;
                }
                const stamp = typeof q.timestamp === "string" ? q.timestamp :
                  typeof q.lastSaleTimestamp === "string" ? q.lastSaleTimestamp :
                  typeof q.quoteTimestamp === "string" ? q.quoteTimestamp : undefined;
                if (stamp && !Number.isNaN(new Date(stamp).getTime())) asOf = stamp;
              }
            }

            let companyName: string | undefined;
            if (metaRaw.status === "fulfilled" && metaRaw.value && typeof metaRaw.value === "object") {
              companyName = firstString(metaRaw.value as Record<string, unknown>, ["name"]);
            }

            let headlines: string[] | undefined;
            let sentiment: number | undefined;
            if (newsRaw.status === "fulfilled" && Array.isArray(newsRaw.value)) {
              const items = newsRaw.value as Array<Record<string, unknown>>;
              const titles = items.slice(0, 5).map((n) => firstString(n, ["title"])).filter((t): t is string => Boolean(t));
              if (titles.length > 0) {
                headlines = titles;
                sentiment = scoreHeadlines(titles);
              }
            }

            const data: SymbolEnrichment = {
              ...(price !== undefined && { price }),
              ...(bid !== undefined && { bid }),
              ...(ask !== undefined && { ask }),
              ...(bidSize !== undefined && { bidSize }),
              ...(askSize !== undefined && { askSize }),
              ...(volume !== undefined && { volume }),
              ...(prevClose !== undefined && { prevClose }),
              ...(open !== undefined && { open }),
              ...(high !== undefined && { high }),
              ...(low !== undefined && { low }),
              ...(netChange !== undefined && { netChange }),
              ...(intradayChangePct !== undefined && { intradayChangePct }),
              ...(asOf !== undefined && { asOf }),
              ...(companyName !== undefined && { companyName }),
              ...(headlines !== undefined && { headlines }),
              ...(sentiment !== undefined && { sentiment })
            };

            // Only the calls we actually made count (news is a synthetic "rejected" when dropped).
            const madeCalls = dropNews ? [iexRaw, metaRaw] : [iexRaw, metaRaw, newsRaw];
            const allRejected = madeCalls.every((p) => p.status === "rejected");
            const hasTransientErr = madeCalls.some(
              (p) => p.status === "rejected" && isTransientError(p.reason)
            );
            // The circuit breaker throws BEFORE any request is sent, so a breaker-skipped symbol never
            // touched the upstream — refund its quota reservation and never negative-cache it.
            const breakerSkipped = allRejected && madeCalls.some(
              (p) => p.status === "rejected" && p.reason instanceof CircuitOpenError
            );

            if (!allRejected && !hasTransientErr && Object.keys(data).length > 0) {
              writeEnrichmentCache(cacheKey, symbol, this.scope, this.userId, data, now + ttlMs());
              result[symbol] = data;
            } else if (!allRejected && !hasTransientErr) {
              negativeCache(symbol); // provider RESPONDED with no usable data — rotate out; don't burn budget
            } else {
              // All sub-calls FAILED (transient 429/5xx, a 401/403 credential/plan error, or a breaker
              // skip). Don't poison the cache — leave the symbol a miss to retry once the issue clears.
              if (breakerSkipped) refundProviderRequests("tiingo", credKey, perSymbol);
              result[symbol] = data;
            }
          } catch {
            result[symbol] = {};
          }
        })
      );
    }
    return result;
  }

  private async getJson(url: string, headers: Record<string, string>, credentialId?: string): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      // retries: 0 — the quota reserves exactly one request per endpoint, so a built-in 429 retry
      // would emit a second uncounted call and re-break the 50/hour cap this gate enforces.
      const response = await fetchWithRetry(url, { cache: "no-store", signal: controller.signal, headers }, { service: this.name, keySource: this.keySource, credentialId, userId: this.userId, retries: 0, suppressHealthStatuses: [404] });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } finally {
      clearTimeout(timeout);
    }
  }
}

// ── Twelve Data provider ──────────────────────────────────────────────────────
// Rich /quote endpoint: price, % change, volume, company name, sector, industry,
// P/E, EPS, beta, 52-week range — one batched call for all scan symbols.

const TWELVE_DATA_MINUTE_WINDOW = /\b(?:current|per|this)\s+minutes?\b/i;

/** Credit or quota exhaustion. This opens the six-hour hold. A minute window is a rate limit. */
export function isTwelveDataCreditExhausted(message: string): boolean {
  if (TWELVE_DATA_MINUTE_WINDOW.test(message)) return false;
  return /\b(quota|credits?)\b/i.test(message);
}

/** A per-minute limit or a rate-limit phrase. The body does not open a 429 hold. */
export function isTwelveDataRateLimitSignal(message: string): boolean {
  if (TWELVE_DATA_MINUTE_WINDOW.test(message) && /\b(quota|credits?|limits?|requests?)\b/i.test(message)) {
    return true;
  }
  return /\b(rate limit|too many requests|api limit)\b/i.test(message);
}

/** Map a Twelve Data error body. Only a 402 credit hold may open the lane. A 429 here is a signal, not a header. */
export function twelveDataBodyHold(message: string): { status: 402 | 429; retryAfterMs?: number } | null {
  if (isTwelveDataCreditExhausted(message)) return { status: 402 };
  if (isTwelveDataRateLimitSignal(message)) return { status: 429, retryAfterMs: 60_000 };
  return null;
}

/** Twelve Data reports quota exhaustion as HTTP 200 with status "error". */
export function isTwelveDataQuotaSignal(message: string): boolean {
  return isTwelveDataCreditExhausted(message) || isTwelveDataRateLimitSignal(message);
}

export class TwelveDataEnrichmentProvider implements MarketEnrichmentProvider {
  readonly name = "twelvedata";
  readonly costTier = "paid" as const;
  readonly configured = true;
  private readonly scope: CacheScope;
  private readonly keySource: ApiKeySource;

  constructor(
    private readonly apiKey: string,
    keySource: ApiKeySource = "env",
    private readonly userId?: string
  ) {
    this.scope = cacheScopeForKeySource(keySource, userId);
    this.keySource = keySource;
  }

  async enrich(symbols: string[]): Promise<Record<string, SymbolEnrichment>> {
    const normalized = Array.from(new Set(symbols.map(normalizeSymbol))).filter(Boolean).slice(0, maxSymbols());
    if (normalized.length === 0) return {};

    const now = Date.now();
    const consented = hasDataPoolConsent(this.userId ?? "local");
    const result: Record<string, SymbolEnrichment> = {};
    const misses: string[] = [];

    for (const symbol of normalized) {
      const cached = readEnrichmentCache("twelvedata", symbol, this.userId, consented, now);
      if (cached) result[symbol] = cached.data;
      else misses.push(symbol);
    }

    if (misses.length === 0) return result;

    // Free-tier CREDIT budget, not symbol count, is the real ceiling: Twelve Data's /quote endpoint
    // charges ONE credit PER SYMBOL in a comma-separated batch, and the free Basic tier allows only
    // ~8 credits/minute. The old code sent up to 120 symbols in a single call = 120 credits at once,
    // which instantly 429s the whole call (observed: 100% failure in prod). So cap a call to at most
    // `creditsPerMin` symbols (default 8) and make exactly ONE call per enrich() covering the
    // highest-priority misses (the scan passes candidates best-first). The per-provider pacer
    // (provider-rate-limit.ts, twelvedata default now 1 call / 60s) then keeps concurrent-account
    // scans from stacking past the per-minute credit budget. Symbols beyond the budget are left
    // best-effort — the enrichment cascade fills them from other providers and the shared cache
    // covers repeats, so coverage accretes across the hourly scans instead of failing outright.
    // UNIFORM request quota (provider-rate-limit.ts RATE_QUOTAS): twelvedata = 8 credits/min + 800/day,
    // 1 credit per symbol. admit() returns how many fit RIGHT NOW under both windows — scan-size-agnostic
    // (works for any number of tickers) and per-credential — and the rest defer best-effort (the cascade
    // + shared cache cover them; coverage accretes across scans). Never blocks/stalls the scan.
    const credKey = await apiKeyFingerprint(this.apiKey);
    if (isPaidQuoteBreakerCooling(this.name, this.keySource, Date.now(), credKey)) {
      for (const symbol of misses) result[symbol] = {};
      return result;
    }
    const symbolsAllowed = admitProviderRequests(this.name, credKey, misses.length);
    const toQuery = misses.slice(0, symbolsAllowed);
    const skipped = misses.length - toQuery.length;
    for (const symbol of misses.slice(symbolsAllowed)) result[symbol] = {}; // deferred; not queried this run
    if (toQuery.length === 0) return result; // no budget left this window — best-effort only
    if (skipped > 0) {
      // Deliberately NOT a logApiHealth(ok:true) row: that would inflate the success ratio and keep
      // the circuit breaker from ever seeing a genuinely dead Twelve Data lane. Debug-only; the real
      // call's ok/fail is logged below.
      console.debug(`[data-providers] TwelveData quota: queried ${toQuery.length}/${misses.length} symbols (${skipped} deferred this scan)`);
    }
    for (const batch of [toQuery]) {
      try {
        const url = `https://api.twelvedata.com/quote?symbol=${batch.join(",")}&apikey=${this.apiKey}&country=US`;
        // `batch` is already capped to the per-minute credit budget above, so this single request
        // costs at most that many credits. The pacer (provider-rate-limit.ts, twelvedata = 60s
        // serial) spaces successive calls a full minute apart so concurrent-account scans can't sum
        // past the budget. The AbortController/timeout is armed INSIDE the pacer callback so the 10s
        // HTTP timeout starts counting at actual dispatch time, not when this call joins the
        // (strictly-serial) queue — otherwise queue wait eats into the timeout.
        const response = await withProviderLimit(this.name, async () => {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 10000);
          try {
            // deferSuccessLog: true — Twelve Data embeds errors in HTTP 200 responses
            // (e.g. {"status":"error","message":"Invalid API key"}); log only after body validates.
            // retries: 0 — the quota reserved exactly one batch call; a 429 retry would spend a second,
            // uncounted round of credits and re-break the per-minute budget this gate enforces.
            return await fetchWithRetry(url, { cache: "no-store", signal: controller.signal }, { service: this.name, keySource: this.keySource, credentialId: credKey, userId: this.userId, deferSuccessLog: true, retries: 0 });
          } finally {
            clearTimeout(timeout);
          }
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const raw: unknown = await response.json();

        if (!raw || typeof raw !== "object") continue;

        // Normalise to a map symbol → quote object.
        // Single symbol → { symbol: "AAPL", close: "..." }
        // Multiple symbols → { AAPL: { symbol: "AAPL", ... }, MSFT: { ... } }
        const quoteMap: Record<string, Record<string, unknown>> = {};
        const rawObj = raw as Record<string, unknown>;

        // Check for a top-level API error (invalid key, quota exhausted, etc.)
        if (rawObj.status === "error" || (rawObj.message && !rawObj.symbol && !rawObj.data)) {
          const msg = typeof rawObj.message === "string" ? rawObj.message : "TwelveData API error";
          const hold = twelveDataBodyHold(msg);
          if (hold?.status === 402) {
            observePaidQuoteStatus(this.name, this.keySource, 402, undefined, Date.now(), credKey);
          }
          logApiHealth({
            service: this.name,
            ok: false,
            errorText: `TwelveData API error: ${msg}`,
            keySource: this.keySource,
            userId: this.userId,
            soft: hold != null
          });
          continue;
        }
        if (typeof rawObj.symbol === "string") {
          // Single-symbol response
          quoteMap[rawObj.symbol as string] = rawObj;
        } else {
          for (const [key, val] of Object.entries(rawObj)) {
            if (val && typeof val === "object" && !Array.isArray(val)) {
              quoteMap[key] = val as Record<string, unknown>;
            }
          }
        }

        // Short negative-cache for a symbol Twelve Data returned NO usable data for (not in the
        // response, an error row, or all-empty fields). Without this it would stay at the FRONT of
        // `misses` every scan and permanently starve lower-ranked symbols of the tiny credit budget
        // (they'd be deferred forever). A short TTL rotates it out for a few scans so others get a
        // turn; it's per-provider so other providers still enrich the symbol.
        const negativeCache = (symbol: string) => {
          writeEnrichmentCache("twelvedata", symbol, this.scope, this.userId, {}, now + providerNegativeTtlMs());
          result[symbol] = {};
        };
        // Tracked across the batch so an ALL-transient batch (mis-sized credit budget, upstream
        // outage) can be flagged below — the ok:true logged above only reflects the outer HTTP
        // 200/JSON-parse success, not whether any embedded per-symbol data was actually usable.
        let anyUsableSymbolData = false;
        let anyEmbeddedTransientError = false;
        for (const symbol of batch) {
          const q = quoteMap[symbol];
          if (!q) {
            negativeCache(symbol); // Twelve Data didn't return this symbol at all
            continue;
          }
          // Skip error responses. A per-symbol code of 429 (rate limit) or 5xx (upstream hiccup) is
          // TRANSIENT, not "this symbol has no data" — same convention as the whole-request error path
          // above (continues without caching) and the App A provider's transportError flag. Negative-
          // caching it would suppress a high-priority symbol for the full negative TTL over a condition
          // that clears on its own. Permanent rows (400/403 plan-restricted/404 not-found, or an error
          // with no code) still rotate out via the negative cache so they don't starve the credit budget.
          if (q.code || q.status === "error" || q.message) {
            const code = Number(q.code);
            const embedded = typeof q.message === "string" ? q.message : "";
            const hold = twelveDataBodyHold(embedded);
            if (hold?.status === 402) {
              observePaidQuoteStatus(this.name, this.keySource, 402, undefined, Date.now(), credKey);
            }
            if (code === 429 || code >= 500) {
              result[symbol] = {}; // transient — retry next scan, no cache write
              anyEmbeddedTransientError = true;
            } else {
              negativeCache(symbol);
            }
            continue;
          }

          const price = twelveDataObservedPrice(q);
          const volume = firstNumber(q, ["volume"]);
          const companyName = firstString(q, ["name"]);
          const sector = firstString(q, ["sector"]);
          const industry = firstString(q, ["industry"]);
          const peRatio = firstNumber(q, ["pe"]);
          const eps = firstNumber(q, ["eps"]);
          const beta = firstNumber(q, ["beta"]);

          const pctChange = q.percent_change !== undefined ? firstNumber(q, ["percent_change"]) : undefined;

          const fw = q.fifty_two_week && typeof q.fifty_two_week === "object"
            ? q.fifty_two_week as Record<string, unknown>
            : null;
          const fiftyTwoWeekHigh = fw ? firstNumber(fw, ["high"]) : undefined;
          const fiftyTwoWeekLow = fw ? firstNumber(fw, ["low"]) : undefined;

          const data: SymbolEnrichment = {
            ...(price !== undefined && price > 0 && { price }),
            ...(volume !== undefined && volume > 0 && { volume }),
            ...(pctChange !== undefined && { intradayChangePct: pctChange }),
            ...(companyName && { companyName }),
            ...(sector && { sector }),
            ...(industry && { industry }),
            ...(peRatio !== undefined && peRatio > 0 && { peRatio }),
            ...(eps !== undefined && { eps }),
            ...(beta !== undefined && { beta }),
            ...(fiftyTwoWeekHigh !== undefined && fiftyTwoWeekHigh > 0 && { fiftyTwoWeekHigh }),
            ...(fiftyTwoWeekLow !== undefined && fiftyTwoWeekLow > 0 && { fiftyTwoWeekLow })
          };

          if (Object.keys(data).length > 0) {
            writeEnrichmentCache("twelvedata", symbol, this.scope, this.userId, data, now + ttlMs());
            result[symbol] = data;
            anyUsableSymbolData = true;
          } else {
            negativeCache(symbol); // returned a row but no usable fields — rotate it out briefly
          }
        }

        // Log exactly ONE health row for this batch, deferred until after per-symbol validation. If the
        // whole batch surfaced embedded transient errors (429/5xx inside the HTTP 200 body) and produced
        // NO usable symbol data, log only the failure — logging ok:true here (reflecting only the outer
        // HTTP/JSON success) AND ok:false below for the same batch would pair them up, and getLaneHealth's
        // circuit breaker trips only when the LAST 5 rows are all failures: alternating success/failure
        // rows for repeated all-transient batches would never reach that state, defeating the point of
        // this health signal. A partial batch (at least one usable symbol) still logs ok:true.
        if (!anyUsableSymbolData && anyEmbeddedTransientError) {
          logApiHealth({
            service: this.name,
            ok: false,
            errorText: "TwelveData batch: no usable symbol data, embedded transient error(s) (429/5xx) in HTTP 200 body",
            keySource: this.keySource,
            userId: this.userId
          });
        } else {
          logApiHealth({ service: this.name, ok: true, keySource: this.keySource, userId: this.userId });
        }
      } catch (err) {
        // A tripped circuit breaker throws before any request is sent, so the batch's admitted credits
        // never reached Twelve Data — hand them back so the breaker cooldown doesn't also drain the
        // local per-minute/day budget and keep the lane deferred after it half-opens.
        if (err instanceof CircuitOpenError) refundProviderRequests(this.name, credKey, batch.length);
        else if (isTransientError(err)) {
          console.warn("[data-providers] TwelveData transient error:", err instanceof Error ? err.message : err);
        }
        for (const symbol of batch) {
          if (!result[symbol]) result[symbol] = {};
        }
      }
    }

    return result;
  }
}

// ── SEC EDGAR XBRL company-facts provider (keyless, DEFAULT ON) ──────────────
// Fills fundamentals from authoritative SEC filings via companyfacts JSON cached in
// `sec_facts` by the nightly sweep (`sec-companyfacts-sweep.ts`). Scan-path enrich()
// never hits EDGAR — it reads the SQLite cache only. Disable with SEC_XBRL_ENRICHMENT_ENABLED=0.

const SEC_XBRL_TTL_MS = 24 * 60 * 60_000; // 24h — parsed enrichment snapshot

// Only audited PERIODIC reports carry the balance-sheet facts we want. companyfacts also includes
// facts from non-periodic filings (earnings-release 8-K, S-1, pro-forma); a newer 8-K equity fact with
// no aligned debt fact would otherwise win the latest-period reducer and either null out enrichment or
// publish non-periodic leverage. Restrict to 10-K/10-Q and their amendments.
const SEC_XBRL_PERIODIC_FORMS = new Set(["10-K", "10-K/A", "10-Q", "10-Q/A"]);

/** Parse a SEC EDGAR companyfacts JSON blob into debtToEquity (from debt-specific concepts).
 *  EPS is intentionally NOT returned — see the note below (annual SEC EPS ≠ TTM). `revisions`
 *  carries the raw per-filing point-in-time facts behind each winning scalar (see
 *  FundamentalRevisionFact) — omitted entirely when empty so callers keeping the historical
 *  `{ debtToEquity?, revenueGrowth? }`-only shape (e.g. `toEqual({})` in existing tests) are
 *  unaffected. Pure function — no I/O. Safe to call with any unknown input; never throws. */
export function parseCompanyFacts(json: unknown): {
  debtToEquity?: number;
  revenueGrowth?: number;
  returnOnEquity?: number;
  returnOnAssets?: number;
  grossProfitMargin?: number;
  sharesOutstanding?: number;
  revisions?: import("./db-fundamentals").FundamentalRevisionFact[];
} {
  try {
    if (!json || typeof json !== "object") return {};
    const root = json as Record<string, unknown>;
    const facts = root.facts;
    if (!facts || typeof facts !== "object") return {};
    const gaap = (facts as Record<string, unknown>)["us-gaap"];
    if (!gaap || typeof gaap !== "object") return {};
    const concepts = gaap as Record<string, unknown>;
    const deiRoot = (facts as Record<string, unknown>)["dei"];
    const deiConcepts =
      deiRoot && typeof deiRoot === "object" ? (deiRoot as Record<string, unknown>) : undefined;

    type Fact = { start?: string; end: string; val: number; form?: string; filed?: string };

    // Helper: extract entries array for a concept + unit (keeping form + filed date).
    function getEntries(concept: string, unit: string): Fact[] {
      const c = concepts[concept];
      if (!c || typeof c !== "object") return [];
      const units = (c as Record<string, unknown>).units;
      if (!units || typeof units !== "object") return [];
      const arr = (units as Record<string, unknown>)[unit];
      if (!Array.isArray(arr)) return [];
      const out: Fact[] = [];
      for (const e of arr) {
        if (e === null || typeof e !== "object") continue;
        const r = e as Record<string, unknown>;
        if (typeof r.end !== "string" || typeof r.val !== "number" || !Number.isFinite(r.val)) continue;
        // Keep only PERIODIC reports — drop 8-K/S-1/pro-forma so a non-periodic fact can't win the
        // latest-period reducer (which would null out enrichment or publish non-periodic leverage).
        const form = typeof r.form === "string" ? r.form : undefined;
        if (!form || !SEC_XBRL_PERIODIC_FORMS.has(form)) continue;
        out.push({
          start: typeof r.start === "string" ? r.start : undefined,
          end: r.end,
          val: r.val,
          form,
          filed: typeof r.filed === "string" ? r.filed : undefined
        });
      }
      return out;
    }

    // Helper: pick the entry for the latest reporting PERIOD across ALL forms (10-K, 10-K/A, AND 10-Q).
    // debtToEquity is a point-in-time balance-sheet ratio, so a newer 10-Q balance sheet supersedes the
    // prior fiscal-year 10-K — preferring the annual filing would publish last year's leverage for most of
    // the year after Q1/Q2/Q3. Tie-break a shared period end by the latest `filed` (an amendment beats the
    // original) so a 10-K/A restatement supersedes the superseded 10-K.
    function latestEntry(entries: Fact[]): Fact | undefined {
      if (entries.length === 0) return undefined;
      return entries.reduce((best, e) => {
        if (e.end > best.end) return e;
        if (e.end === best.end && (e.filed ?? "") > (best.filed ?? "")) return e;
        return best;
      }, entries[0]);
    }

    // Helper: the value of a concept AT a specific reporting-period end date — the latest `filed` at that
    // end wins (an amendment supersedes the original) — so debt + equity facts stay aligned on the SAME
    // period regardless of form (the equity anchor may be a 10-Q quarter). Optional `asOfFiledAt` bounds
    // the candidate set to facts filed AT/BEFORE that date — used by the PIT revisions block below so a
    // synthesized revision row only ever draws on facts that filing itself could have seen; omitted
    // (undefined) for the live winning-scalar computation, which is intentionally unbounded (latest known).
    function valueAtEnd(entries: Fact[], end: string, asOfFiledAt?: string): number | undefined {
      const atEnd = entries.filter(
        (e) => e.end === end && (asOfFiledAt === undefined || (e.filed ?? "") <= asOfFiledAt)
      );
      if (atEnd.length === 0) return undefined;
      return atEnd.reduce((best, e) => ((e.filed ?? "") > (best.filed ?? "") ? e : best), atEnd[0]).val;
    }

    // Total DEBT at a period end from debt-specific concepts (never total Liabilities). Returns undefined
    // when no debt concept is present (so we omit debtToEquity rather than fabricate it). `asOfFiledAt`
    // (see valueAtEnd) bounds every underlying concept lookup the same way, for the PIT revisions block.
    function debtAtEnd(end: string, asOfFiledAt?: string): number | undefined {
      // Long-term debt, NONCURRENT portion — prefer the pure concept, fall back to the combined
      // debt+finance-lease concept some filers tag instead.
      const noncurrent =
        valueAtEnd(getEntries("LongTermDebtNoncurrent", "USD"), end, asOfFiledAt) ??
        valueAtEnd(getEntries("LongTermDebtAndFinanceLeaseObligationsNoncurrent", "USD"), end, asOfFiledAt);
      // The COMPLETE long-term total (incl. current maturities) — pure concept then combined-lease variant.
      const ltdTotal =
        valueAtEnd(getEntries("LongTermDebt", "USD"), end, asOfFiledAt) ??
        valueAtEnd(getEntries("LongTermDebtAndCapitalLeaseObligations", "USD"), end, asOfFiledAt);
      const debtCurrentAgg = valueAtEnd(getEntries("DebtCurrent", "USD"), end, asOfFiledAt);
      // Current maturities of LT debt — pure concept then combined-lease variant.
      const ltdCurrent =
        valueAtEnd(getEntries("LongTermDebtCurrent", "USD"), end, asOfFiledAt) ??
        valueAtEnd(getEntries("LongTermDebtAndFinanceLeaseObligationsCurrent", "USD"), end, asOfFiledAt);
      // Short-term borrowings OUTSIDE long-term debt (revolver / commercial paper).
      const shortTerm =
        valueAtEnd(getEntries("ShortTermBorrowings", "USD"), end, asOfFiledAt) ??
        valueAtEnd(getEntries("CommercialPaper", "USD"), end, asOfFiledAt);

      // Current-debt portion: prefer the aggregate DebtCurrent; otherwise SUM the separate components
      // (current maturities of LT debt + short-term borrowings) so neither is dropped.
      let current: number | undefined;
      if (debtCurrentAgg !== undefined) current = debtCurrentAgg;
      else if (ltdCurrent !== undefined || shortTerm !== undefined) current = (ltdCurrent ?? 0) + (shortTerm ?? 0);

      if (noncurrent !== undefined) {
        // When NO separate current maturity of LT debt is tagged (LongTermDebtCurrent / aggregate
        // DebtCurrent) but the complete LongTermDebt total is larger, use that total — it bundles the
        // current maturities the noncurrent concept omits — so leverage isn't understated. This gates on
        // the LT-current concepts ONLY, not on `shortTerm`: a separate ShortTermBorrowings/CommercialPaper
        // fact is orthogonal (revolver/CP outside LT debt) and is added on top either way, so its presence
        // must not suppress the ltdTotal-bundles-current-maturities fallback.
        const hasSeparateLtCurrent = debtCurrentAgg !== undefined || ltdCurrent !== undefined;
        if (!hasSeparateLtCurrent && ltdTotal !== undefined && ltdTotal > noncurrent) return ltdTotal + (shortTerm ?? 0);
        return noncurrent + (current ?? 0); // noncurrent-only LT debt + current portion
      }
      // LongTermDebt is the COMPLETE long-term total (don't re-add its current maturities), but add any
      // genuinely-separate ShortTermBorrowings (commercial paper / revolver) — not part of long-term debt.
      if (ltdTotal !== undefined) return ltdTotal + (shortTerm ?? 0);
      if (current !== undefined) return current; // only current-debt concepts present
      return undefined;
    }

    // ── debtToEquity: DEBT-specific concepts ÷ StockholdersEquity, aligned on equity's latest period ──
    // The app treats `debtToEquity` as debt/equity for quality scoring + the bear-veto, so total
    // Liabilities (which includes operating payables/leases/deferred revenue) would over-state leverage.
    // Compute from debt concepts at the SAME period as equity; omit when no debt concept exists there.
    //
    // NOTE: this provider intentionally does NOT publish `eps`. SymbolEnrichment.eps is documented as
    // TRAILING-TWELVE-MONTHS, but SEC companyfacts EPS facts are per-period (annual 10-K / quarterly
    // 10-Q) — the latest annual 10-K EPS is last fiscal year's figure, not current TTM. Since this
    // provider sits ahead of Yahoo in the cascade, publishing annual EPS would override Yahoo's real
    // TTM EPS mid-year with a stale value. debtToEquity is a point-in-time balance-sheet ratio, so the
    // latest reporting PERIOD (annual OR quarterly) is correct for it — see latestEntry above. (A true
    // trailing EPS from quarterly facts could be added later if a TTM-correct computation is wired.)
    let debtToEquity: number | undefined;
    // Anchor on the latest equity PERIOD available under EITHER standard equity concept. Some filers tag
    // the current balance-sheet period only under StockholdersEquityIncludingPortionAttributableToNon-
    // controllingInterest (total equity incl. minority interest), not the parent-only StockholdersEquity;
    // anchoring on the pure concept alone would publish a stale older period (or omit SEC leverage) despite
    // aligned current debt. At the anchored period, PREFER the parent-only value (the conventional D/E
    // denominator), falling back to the inclusive total when only it is tagged there.
    const equityPure = getEntries("StockholdersEquity", "USD");
    const equityIncl = getEntries("StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest", "USD");
    const equityAnchor = latestEntry([...equityPure, ...equityIncl]);
    const equityVal = equityAnchor && (valueAtEnd(equityPure, equityAnchor.end) ?? valueAtEnd(equityIncl, equityAnchor.end));
    // Hoisted (not `const` inside the `if` below) so the revisions block after revenueGrowth can
    // reuse the SAME debt total instead of recomputing debtAtEnd a second time.
    let totalDebtAtAnchor: number | undefined;
    if (equityAnchor !== undefined && equityVal !== undefined && equityVal > 0) {
      totalDebtAtAnchor = debtAtEnd(equityAnchor.end);
      if (totalDebtAtAnchor !== undefined && Number.isFinite(totalDebtAtAnchor) && totalDebtAtAnchor >= 0) {
        const ratio = Math.round((totalDebtAtAnchor / equityVal) * 100) / 100;
        // Publish the RAW true ratio (e.g. 1.5, or 12 for a genuinely 12x-levered name). The bear-veto
        // (strategy.ts) and analytics/exports compare this value directly, so it must NOT be capped or
        // pre-normalized — a cap would let a >ceiling name escape a strict `> ceiling` veto and would
        // understate leverage in exports. Display + quality (market.ts, dashboard-client.tsx) apply a
        // `>10 → ÷100` percentage heuristic for providers that report D/E as a percentage; those call
        // sites are SOURCE-AWARE and skip the heuristic for sec-xbrl (which always emits a true ratio),
        // so a raw 12 is no longer misread as 0.12 there. See market.ts qualityScore / the D/E column.
        debtToEquity = ratio;
      }
    }

    // ── revenueGrowth: fiscal-year-over-fiscal-year % change from full-year 10-K revenue facts ──
    // Restricted to true ANNUAL-duration entries (350–380 day span) tagged on a 10-K/10-K/A so a
    // same-concept quarterly or YTD-cumulative duration (XBRL tags both under the identical concept
    // name, distinguished only by start/end) can never be mistaken for the full fiscal year — that
    // ambiguity is why this stays annual-only rather than attempting a TTM figure from quarterly facts.
    // Free-tier best-effort: SEC-XBRL sits after FMP/roic in the cascade, so this only matters for
    // symbols neither paid provider covered; one fiscal year's growth is a reasonable free stand-in for
    // the TTM figure a paid provider would supply.
    function annualEntries(concept: string): Fact[] {
      return getEntries(concept, "USD").filter((e) => {
        if (e.form !== "10-K" && e.form !== "10-K/A") return false;
        if (!e.start) return false;
        const days = (Date.parse(e.end) - Date.parse(e.start)) / 86_400_000;
        return Number.isFinite(days) && days >= 350 && days <= 380;
      });
    }

    function shareEntries(namespace: Record<string, unknown> | undefined, concept: string): Fact[] {
      if (!namespace) return [];
      const c = namespace[concept];
      if (!c || typeof c !== "object") return [];
      const units = (c as Record<string, unknown>).units;
      if (!units || typeof units !== "object") return [];
      const out: Fact[] = [];
      for (const arr of Object.values(units as Record<string, unknown>)) {
        if (!Array.isArray(arr)) continue;
        for (const e of arr) {
          if (e === null || typeof e !== "object") continue;
          const r = e as Record<string, unknown>;
          if (typeof r.end !== "string" || typeof r.val !== "number" || !Number.isFinite(r.val)) continue;
          const form = typeof r.form === "string" ? r.form : undefined;
          if (!form || !SEC_XBRL_PERIODIC_FORMS.has(form)) continue;
          out.push({
            start: typeof r.start === "string" ? r.start : undefined,
            end: r.end,
            val: r.val,
            form,
            filed: typeof r.filed === "string" ? r.filed : undefined
          });
        }
      }
      return out;
    }

    const roundPct = (n: number) => Math.round(n * 100) / 100;
    let revenueGrowth: number | undefined;
    // Hoisted so the revisions block below can reuse the SAME prior-year denominator.
    let prior: Fact | undefined;
    const revenueEntries = (() => {
      // Prefer the pure Revenues concept; fall back to the post-ASC-606 concept some filers tag instead.
      const primary = annualEntries("Revenues");
      return primary.length > 0 ? primary : annualEntries("RevenueFromContractWithCustomerExcludingAssessedTax");
    })();
    const latestRevenue = latestEntry(revenueEntries);
    if (latestRevenue !== undefined) {
      // Prior fiscal year: the annual entry ending 340–390 days before the latest one (tolerates fiscal
      // calendars that don't fall on exact 365-day boundaries).
      const priorCandidates = revenueEntries.filter((e) => {
        if (e.end >= latestRevenue.end) return false;
        const gapDays = (Date.parse(latestRevenue.end) - Date.parse(e.end)) / 86_400_000;
        return Number.isFinite(gapDays) && gapDays >= 340 && gapDays <= 390;
      });
      prior = latestEntry(priorCandidates);
      if (prior !== undefined && prior.val > 0) {
        revenueGrowth = Math.round(((latestRevenue.val - prior.val) / prior.val) * 100 * 100) / 100;
      }
    }

    // ── returnOnEquity / returnOnAssets / grossProfitMargin / sharesOutstanding ─────────────────
    let returnOnEquity: number | undefined;
    let returnOnAssets: number | undefined;
    let grossProfitMargin: number | undefined;
    let sharesOutstanding: number | undefined;

    const latestTtmNi = latestEntry(annualEntries("NetIncomeLoss"));
    if (latestTtmNi !== undefined) {
      const equityAtNiEnd =
        valueAtEnd(equityPure, latestTtmNi.end) ?? valueAtEnd(equityIncl, latestTtmNi.end);
      const priorEquityCandidates = [...equityPure, ...equityIncl].filter((e) => {
        if (e.end >= latestTtmNi.end) return false;
        const gapDays = (Date.parse(latestTtmNi.end) - Date.parse(e.end)) / 86_400_000;
        return Number.isFinite(gapDays) && gapDays >= 340 && gapDays <= 390;
      });
      const priorEquity = latestEntry(priorEquityCandidates);
      if (equityAtNiEnd !== undefined && priorEquity !== undefined && priorEquity.val > 0) {
        const avgEquity = (equityAtNiEnd + priorEquity.val) / 2;
        if (avgEquity > 0) {
          returnOnEquity = roundPct((latestTtmNi.val / avgEquity) * 100);
        }
      }
      const assetsAtNi = valueAtEnd(getEntries("Assets", "USD"), latestTtmNi.end);
      if (assetsAtNi !== undefined && assetsAtNi > 0) {
        returnOnAssets = roundPct((latestTtmNi.val / assetsAtNi) * 100);
      }
    }

    const revenueForMargin = (() => {
      const primary = annualEntries("Revenues");
      return primary.length > 0 ? primary : annualEntries("RevenueFromContractWithCustomerExcludingAssessedTax");
    })();
    const latestRevMargin = latestEntry(revenueForMargin);
    if (latestRevMargin !== undefined && latestRevMargin.val > 0) {
      const gpDirect = valueAtEnd(getEntries("GrossProfit", "USD"), latestRevMargin.end);
      const gpDerived =
        gpDirect === undefined
          ? (() => {
              const cor = valueAtEnd(getEntries("CostOfRevenue", "USD"), latestRevMargin.end);
              if (cor === undefined) return undefined;
              return latestRevMargin.val - cor;
            })()
          : undefined;
      const grossProfit = gpDirect ?? gpDerived;
      if (grossProfit !== undefined) {
        grossProfitMargin = roundPct((grossProfit / latestRevMargin.val) * 100);
      }
    }

    const shareAnchor =
      latestEntry(shareEntries(deiConcepts, "EntityCommonStockSharesOutstanding")) ??
      latestEntry(shareEntries(concepts, "CommonStockSharesOutstanding"));
    if (shareAnchor !== undefined && shareAnchor.val > 0) {
      sharesOutstanding = shareAnchor.val;
    }

    // ── Point-in-time revision facts (PIT chain — fix-1792 continuation) ────────────────────────
    // One row per DISTINCT filing that reported the winning fiscal_period_end for each derived
    // field, threaded through so CascadingEnrichmentProvider.enrich's SEC-XBRL branch can persist
    // the raw revision chain (fundamental_revisions), not just the winning scalar above. Scoped to
    // the fact that anchors EACH ratio's own numerator/denominator half: debtToEquity tracks the
    // EQUITY fact's filed dates; revenueGrowth tracks the CURRENT fiscal year revenue fact's filed
    // dates. The PAIRED half (debt total for debtToEquity; prior-year revenue for revenueGrowth) is
    // bounded to facts filed AT/BEFORE that row's own filedAt (`asOfFiledAt` on valueAtEnd/
    // debtAtEnd) — never the single latest-known figure — so a row synthesized when a symbol is
    // first observed after an amendment can never embed a value that filing could not actually have
    // seen (backfill contamination). When no paired fact was filed by then, the row is honestly
    // omitted rather than guessed. A same-period debt-only or prior-year-only restatement whose
    // OWN filed date is after every equity/revenue filed date is a deliberate scope limit here (it
    // has no equity/revenue filed date to anchor a row on) — see the doc comment on
    // FundamentalRevisionFact.
    const revisions: import("./db-fundamentals").FundamentalRevisionFact[] = [];
    if (debtToEquity !== undefined && equityAnchor !== undefined) {
      // Same concept family the winning scalar resolved at the anchor end (pure StockholdersEquity
      // if it has an entry there, else the including-noncontrolling-interest variant) — mixing both
      // families into one chain would let a same-period, differently-filed incl-only tag masquerade
      // as a restatement of the pure concept (or vice versa).
      const equityConceptEntries = equityPure.some((e) => e.end === equityAnchor.end) ? equityPure : equityIncl;
      const seenFiled = new Map<string, Fact>();
      for (const e of equityConceptEntries) {
        if (e.end === equityAnchor.end && e.form && e.filed && !seenFiled.has(e.filed)) seenFiled.set(e.filed, e);
      }
      for (const [filedAt, e] of seenFiled) {
        if (e.val <= 0) continue; // matches the >0 equity guard on the winning computation
        const debtAsOfFiling = debtAtEnd(equityAnchor.end, filedAt);
        if (debtAsOfFiling === undefined || !Number.isFinite(debtAsOfFiling) || debtAsOfFiling < 0) continue;
        revisions.push({
          field: "debtToEquity",
          fiscalPeriodEnd: equityAnchor.end,
          value: Math.round((debtAsOfFiling / e.val) * 100) / 100,
          form: e.form ?? "",
          filedAt
        });
      }
    }
    if (revenueGrowth !== undefined && latestRevenue !== undefined && prior !== undefined) {
      const seenFiled = new Map<string, Fact>();
      for (const e of revenueEntries) {
        if (e.end === latestRevenue.end && e.form && e.filed && !seenFiled.has(e.filed)) seenFiled.set(e.filed, e);
      }
      for (const [filedAt, e] of seenFiled) {
        const priorCandidatesAsOf = revenueEntries.filter((c) => {
          if (c.end >= latestRevenue.end) return false;
          const gapDays = (Date.parse(latestRevenue.end) - Date.parse(c.end)) / 86_400_000;
          if (!Number.isFinite(gapDays) || gapDays < 340 || gapDays > 390) return false;
          return (c.filed ?? "") <= filedAt;
        });
        const priorAsOf = latestEntry(priorCandidatesAsOf);
        if (priorAsOf === undefined || priorAsOf.val <= 0) continue;
        revisions.push({
          field: "revenueGrowth",
          fiscalPeriodEnd: latestRevenue.end,
          value: Math.round(((e.val - priorAsOf.val) / priorAsOf.val) * 100 * 100) / 100,
          form: e.form ?? "",
          filedAt
        });
      }
    }

    const out: {
      debtToEquity?: number;
      revenueGrowth?: number;
      returnOnEquity?: number;
      returnOnAssets?: number;
      grossProfitMargin?: number;
      sharesOutstanding?: number;
      revisions?: import("./db-fundamentals").FundamentalRevisionFact[];
    } = {};
    if (debtToEquity !== undefined) out.debtToEquity = debtToEquity;
    if (revenueGrowth !== undefined) out.revenueGrowth = revenueGrowth;
    if (returnOnEquity !== undefined) out.returnOnEquity = returnOnEquity;
    if (returnOnAssets !== undefined) out.returnOnAssets = returnOnAssets;
    if (grossProfitMargin !== undefined) out.grossProfitMargin = grossProfitMargin;
    if (sharesOutstanding !== undefined) out.sharesOutstanding = sharesOutstanding;
    if (revisions.length > 0) out.revisions = revisions;
    return out;
  } catch {
    return {};
  }
}

export class SecXbrlEnrichmentProvider implements MarketEnrichmentProvider {
  readonly name = "sec-xbrl";
  readonly costTier = "free" as const;
  readonly configured = true;
  readonly suppliesFields = [
    "debtToEquity",
    "revenueGrowth",
    "returnOnEquity",
    "returnOnAssets",
    "grossProfitMargin",
    "sharesOutstanding"
  ] as const;

  async enrich(symbols: string[]): Promise<Record<string, SymbolEnrichment>> {
    const normalized = Array.from(new Set(symbols.map(normalizeSymbol))).filter(Boolean).slice(0, maxSymbols());
    if (normalized.length === 0) return {};

    const now = Date.now();
    const result: Record<string, SymbolEnrichment> = {};
    const misses: string[] = [];

    for (const symbol of normalized) {
      const cached = cache.get(`sec-xbrl:${symbol}`);
      if (cached && cached.expiresAt > now) {
        result[symbol] = cached.data;
      } else {
        misses.push(symbol);
      }
    }
    if (misses.length === 0) return result;

    let tickerToCik: Record<string, string>;
    try {
      tickerToCik = await loadTickerCikMap(now);
    } catch {
      return result;
    }

    for (const symbol of misses) {
      const cik = tickerToCik[symbol];
      if (!cik) continue;
      const payload = readCompanyFactsCache(padCik(cik));
      if (!payload) continue;
      try {
        const json = JSON.parse(payload.json) as unknown;
        const data = parseCompanyFacts(json);
        cache.set(`sec-xbrl:${symbol}`, { expiresAt: now + SEC_XBRL_TTL_MS, data });
        result[symbol] = data;
        recordProviderCall(this.name, { service: "companyfacts-cache", ok: true });
      } catch {
        recordProviderCall(this.name, { service: "companyfacts-cache", ok: false });
      }
    }

    return result;
  }
}

// ── RapidAPI: Insiders ───────────────────────────────────────────────────────

export class InsidersRapidApiEnrichmentProvider implements MarketEnrichmentProvider {
  readonly name = "insiders-rapidapi";
  readonly costTier = "free" as const;
  readonly configured = true;
  readonly quotaScarce = true; // Use sparingly — wave-two only when insiderSentiment is still empty.
  readonly suppliesFields = ["insiderSentiment"] as const;
  private readonly base = "https://insiders.p.rapidapi.com";
  private readonly scope: CacheScope;
  private readonly keySource: ApiKeySource;

  constructor(
    private readonly apiKey: string,
    keySource: ApiKeySource = "env",
    private readonly userId?: string
  ) {
    this.scope = cacheScopeForKeySource(keySource, userId);
    this.keySource = keySource;
  }

  async enrich(symbols: string[]): Promise<Record<string, SymbolEnrichment>> {
    const normalized = Array.from(new Set(symbols.map(normalizeSymbol))).filter(Boolean).slice(0, maxSymbols());
    if (normalized.length === 0) return {};

    const now = Date.now();
    const consented = hasDataPoolConsent(this.userId ?? "local");
    const result: Record<string, SymbolEnrichment> = {};
    const misses: string[] = [];

    for (const symbol of normalized) {
      const cached = readEnrichmentCache("insiders-rapidapi", symbol, this.userId, consented, now);
      if (cached) result[symbol] = cached.data;
      else misses.push(symbol);
    }

    const CONCURRENCY = 3;
    for (let i = 0; i < misses.length; i += CONCURRENCY) {
      const chunk = misses.slice(i, i + CONCURRENCY);
      await Promise.all(
        chunk.map(async (symbol) => {
          const admitted = tryReserveRapidApiCalls("insiders-rapidapi", 1, now) > 0;
          if (!admitted) { result[symbol] = {}; return; }
          try {
            const raw = await this.getJson(`${this.base}/gedetailedtinsiders/${encodeURIComponent(symbol)}?timeframe=1y`);
            
            let insiderSentiment: number | undefined;
            if (raw && typeof raw === "object" && Array.isArray((raw as any).transactions)) {
              let buys = 0;
              let sells = 0;
              
              const txns = (raw as any).transactions;
              for (const group of txns) {
                if (Array.isArray(group.transactions)) {
                  for (const trade of group.transactions) {
                    const type = String(trade.transactionLabel || "").toLowerCase();
                    const code = String(trade.transactionAcquiredDisposedCode || "").toLowerCase();
                    if (type.includes("buy") || type.includes("purchase") || code === "a") buys++;
                    else if (type.includes("sell") || type.includes("sale") || code === "d") sells++;
                  }
                }
              }
              const total = buys + sells;
              if (total > 0) {
                insiderSentiment = Math.round((buys / total) * 100);
              }
            }

            const data: SymbolEnrichment = {
              ...(insiderSentiment !== undefined && { insiderSentiment })
            };

            writeEnrichmentCache("insiders-rapidapi", symbol, this.scope, this.userId, data, now + ttlMs());
            result[symbol] = data;
          } catch (err) {
            result[symbol] = {};
          }
        })
      );
    }
    return result;
  }

  private async getJson(url: string): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    try {
      const response = await fetchWithRetry(
        url,
        {
          cache: "no-store",
          signal: controller.signal,
          headers: {
            "x-rapidapi-host": "insiders.p.rapidapi.com",
            "x-rapidapi-key": this.apiKey
          }
        },
        {
          service: this.name,
          keySource: this.keySource,
          userId: this.userId,
          // The caller reserved exactly one quota unit for this request.
          retries: 0,
          softHealthStatuses: [403],
        }
      );
      if (response.status === 404) return { transactions: [] };
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } finally {
      clearTimeout(timeout);
    }
  }
}

// ── RapidAPI: Twelve Data ────────────────────────────────────────────────────

export class TwelveDataRapidApiEnrichmentProvider implements MarketEnrichmentProvider {
  readonly name = "twelvedata-rapidapi";
  readonly costTier = "free" as const;
  readonly configured = true;
  readonly quotaScarce = true; // Use sparingly — wave-two only when 52w range is still empty.
  readonly suppliesFields = ["fiftyTwoWeekHigh", "fiftyTwoWeekLow"] as const;
  private readonly base = "https://twelve-data1.p.rapidapi.com";
  private readonly scope: CacheScope;
  private readonly keySource: ApiKeySource;

  constructor(
    private readonly apiKey: string,
    keySource: ApiKeySource = "env",
    private readonly userId?: string
  ) {
    this.scope = cacheScopeForKeySource(keySource, userId);
    this.keySource = keySource;
  }

  async enrich(symbols: string[]): Promise<Record<string, SymbolEnrichment>> {
    const normalized = Array.from(new Set(symbols.map(normalizeSymbol))).filter(Boolean).slice(0, maxSymbols());
    if (normalized.length === 0) return {};

    const now = Date.now();
    const consented = hasDataPoolConsent(this.userId ?? "local");
    const result: Record<string, SymbolEnrichment> = {};
    const misses: string[] = [];

    for (const symbol of normalized) {
      const cached = readEnrichmentCache("twelvedata-rapidapi", symbol, this.userId, consented, now);
      if (cached) result[symbol] = cached.data;
      else misses.push(symbol);
    }

    const CONCURRENCY = 3;
    for (let i = 0; i < misses.length; i += CONCURRENCY) {
      const chunk = misses.slice(i, i + CONCURRENCY);
      await Promise.all(
        chunk.map(async (symbol) => {
          const admitted = tryReserveRapidApiCalls("twelvedata-rapidapi", 1, now) > 0;
          if (!admitted) { result[symbol] = {}; return; }
          try {
            const raw = await this.getJson(`${this.base}/quote?symbol=${encodeURIComponent(symbol)}&interval=1day`);
            
            let fiftyTwoWeekHigh: number | undefined;
            let fiftyTwoWeekLow: number | undefined;
            
            if (raw && typeof raw === "object") {
              const fiftyTwo = (raw as any).fifty_two_week;
              if (fiftyTwo) {
                const high = Number(fiftyTwo.high);
                const low = Number(fiftyTwo.low);
                if (Number.isFinite(high) && high > 0) fiftyTwoWeekHigh = high;
                if (Number.isFinite(low) && low > 0) fiftyTwoWeekLow = low;
              }
            }

            const data: SymbolEnrichment = {
              ...(fiftyTwoWeekHigh !== undefined && { fiftyTwoWeekHigh }),
              ...(fiftyTwoWeekLow !== undefined && { fiftyTwoWeekLow })
            };

            writeEnrichmentCache("twelvedata-rapidapi", symbol, this.scope, this.userId, data, now + ttlMs());
            result[symbol] = data;
          } catch (err) {
            result[symbol] = {};
          }
        })
      );
    }
    return result;
  }

  private async getJson(url: string): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    try {
      const response = await fetchWithRetry(
        url,
        {
          cache: "no-store",
          signal: controller.signal,
          headers: {
            "x-rapidapi-host": "twelve-data1.p.rapidapi.com",
            "x-rapidapi-key": this.apiKey
          }
        },
        {
          service: this.name,
          keySource: this.keySource,
          userId: this.userId,
          // The caller reserved exactly one quota unit for this request.
          retries: 0,
          softHealthStatuses: [403],
        }
      );
      if (response.status === 404) return {};
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } finally {
      clearTimeout(timeout);
    }
  }
}

// ── FilingAPI.dev (FILINGAPI) ────────────────────────────────────────────────
// https://filingapi.dev — X-API-Key header (company/calendar); some routes also
// accept ?api_key=. Free tier ~50 req/day → scarce wave-C only.

export function parseFilingApiCompany(payload: unknown): SymbolEnrichment {
  const row = payload as Record<string, unknown> | undefined;
  if (!row || typeof row !== "object") return {};
  const ticker = firstString(row, ["ticker", "symbol"]);
  const sector = firstString(row, ["sector"]);
  const industry = firstString(row, ["industry"]);
  const companyName = firstString(row, ["company_name", "companyName", "name"]) ?? ticker;
  return {
    ...(companyName !== undefined && { companyName }),
    ...(sector !== undefined && { sector }),
    ...(industry !== undefined && { industry })
  };
}

export function parseFilingApiEarningsCalendar(
  payload: unknown,
  symbol: string,
  now: number = Date.now()
): Pick<SymbolEnrichment, "daysToEarnings"> {
  const earnings = (payload as { earnings?: Array<Record<string, unknown>> } | undefined)?.earnings;
  if (!Array.isArray(earnings) || earnings.length === 0) return {};
  const upper = symbol.toUpperCase();
  const future = earnings
    .filter((e) => String(e.symbol ?? "").toUpperCase() === upper && typeof e.date === "string")
    .map((e) => Date.parse(String(e.date)))
    .filter((ts) => Number.isFinite(ts) && ts >= now - 12 * 3_600_000)
    .sort((a, b) => a - b);
  if (future.length === 0) return {};
  const days = Math.max(0, Math.ceil((future[0] - now) / 86_400_000));
  return { daysToEarnings: days };
}

/** Map FilingAPI insider summary → 0–100 insiderSentiment (50 = neutral). */
export function parseFilingApiInsiderSummary(payload: unknown): Pick<SymbolEnrichment, "insiderSentiment"> {
  const row = payload as Record<string, unknown> | undefined;
  if (!row || typeof row !== "object") return {};
  const sellRatio = firstNumber(row, ["sell_ratio", "sellRatio"]);
  const signal = firstString(row, ["signal"]);
  let score: number | undefined;
  if (sellRatio !== undefined) {
    score = Math.max(5, Math.min(95, Math.round(50 - (sellRatio - 0.5) * 80)));
  } else if (signal === "net_selling") {
    score = 30;
  } else if (signal === "net_buying") {
    score = 70;
  }
  return score !== undefined ? { insiderSentiment: score } : {};
}

export class FilingApiEnrichmentProvider implements MarketEnrichmentProvider {
  readonly name = "filingapi";
  readonly costTier = "paid" as const;
  readonly configured = true;
  readonly quotaScarce = true;
  readonly suppliesFields = ["companyName", "sector", "industry", "daysToEarnings", "insiderSentiment"] as const;
  private readonly base = "https://filingapi.dev";
  private readonly scope: CacheScope;
  private readonly keySource: ApiKeySource;

  constructor(
    private readonly apiKey: string,
    keySource: ApiKeySource = "env",
    private readonly userId?: string
  ) {
    this.scope = cacheScopeForKeySource(keySource, userId);
    this.keySource = keySource;
  }

  async enrich(symbols: string[], context?: EnrichmentContext): Promise<Record<string, SymbolEnrichment>> {
    const normalized = Array.from(new Set(symbols.map(normalizeSymbol))).filter(Boolean).slice(0, maxSymbols());
    if (normalized.length === 0) return {};
    if (isFilingApiKeyRejected(this.apiKey)) {
      return Object.fromEntries(normalized.map((symbol) => [symbol, {}]));
    }
    const now = Date.now();
    const consented = hasDataPoolConsent(this.userId ?? "local");
    const result: Record<string, SymbolEnrichment> = {};
    const misses: string[] = [];
    for (const symbol of normalized) {
      const cached = readEnrichmentCache(this.name, symbol, this.userId, consented, now);
      if (cached) result[symbol] = cached.data;
      else misses.push(symbol);
    }
    if (misses.length === 0) return result;

    const credKey = `${this.keySource}:${this.userId ?? ""}`;
    // ~50/day free tier — admit at most one symbol-bundle per reservation unit.
    const allowed = admitProviderRequests(this.name, credKey, misses.length);
    if (!allowed) return result;
    const work = misses.slice(0, allowed);

    for (let i = 0; i < work.length; i += CONCURRENCY) {
      const chunk = work.slice(i, i + CONCURRENCY);
      await Promise.all(
        chunk.map(async (symbol) => {
          try {
            const covered = context?.coveredFields?.[symbol];
            const needCompany =
              !covered || !covered.has("companyName") || !covered.has("sector") || !covered.has("industry");
            const needEarnings = !covered || !covered.has("daysToEarnings");
            const needInsiders = !covered || !covered.has("insiderSentiment");
            if (isFilingApiKeyRejected(this.apiKey)) {
              result[symbol] = {};
              return;
            }
            const [companyRes, earningsRes, insiderRes] = await Promise.allSettled([
              needCompany ? this.getJson(`/v1/company/${encodeURIComponent(symbol)}`) : Promise.resolve(undefined),
              needEarnings
                ? this.getJson(`/v1/calendar/earnings?ticker=${encodeURIComponent(symbol)}`)
                : Promise.resolve(undefined),
              needInsiders
                ? this.getJson(`/v1/insiders/${encodeURIComponent(symbol)}/summary?api_key=${encodeURIComponent(this.apiKey)}`)
                : Promise.resolve(undefined)
            ]);
            const merged: SymbolEnrichment = {
              ...(companyRes.status === "fulfilled" ? parseFilingApiCompany(companyRes.value) : {}),
              ...(earningsRes.status === "fulfilled"
                ? parseFilingApiEarningsCalendar(earningsRes.value, symbol, now)
                : {}),
              ...(insiderRes.status === "fulfilled" ? parseFilingApiInsiderSummary(insiderRes.value) : {})
            };
            if (Object.keys(merged).length > 0) {
              writeEnrichmentCache(this.name, symbol, this.scope, this.userId, merged, now + 6 * 60 * 60_000);
            }
            result[symbol] = merged;
          } catch {
            result[symbol] = {};
          }
        })
      );
    }
    return result;
  }

  private async getJson(path: string): Promise<unknown> {
    if (isFilingApiKeyRejected(this.apiKey)) {
      throw new Error("HTTP 401 skip");
    }
    return withProviderLimit(this.name, async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      try {
        const res = await fetchWithRetry(
          `${this.base}${path}`,
          {
            cache: "no-store",
            signal: controller.signal,
            headers: {
              Accept: "application/json",
              "X-API-Key": this.apiKey
            }
          },
          {
            service: this.name,
            keySource: this.keySource,
            userId: this.userId,
            apiKey: this.apiKey,
            retries: 0,
            softHealthStatuses: [401, 403]
          }
        );
        if (isFilingApiAuthStatus(res.status)) {
          markFilingApiKeyRejected(this.apiKey);
          throw new Error(`HTTP ${res.status}`);
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        clearFilingApiKeyRejected(this.apiKey);
        return await res.json();
      } finally {
        clearTimeout(timeout);
      }
    });
  }
}

// ── RapidAPI: Yahoo Finance (API Dojo) ───────────────────────────────────────
// Hub listing currently API-not-found (delisted); host still answers 403 if unsubscribed.
// Host: yh-finance.p.rapidapi.com

function yahooChartRaw(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value && typeof value === "object" && "raw" in (value as object)) {
    const raw = (value as { raw?: unknown }).raw;
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  }
  return undefined;
}

export function parseYhFinanceApiDojoSummary(payload: unknown): SymbolEnrichment {
  const root = payload as Record<string, unknown> | undefined;
  if (!root) return {};
  const quoteType = (root.quoteType ?? {}) as Record<string, unknown>;
  const summaryProfile = (root.summaryProfile ?? {}) as Record<string, unknown>;
  const summaryDetail = (root.summaryDetail ?? {}) as Record<string, unknown>;
  const defaultKeyStatistics = (root.defaultKeyStatistics ?? {}) as Record<string, unknown>;
  const financialData = (root.financialData ?? {}) as Record<string, unknown>;
  const priceNode = (root.price ?? {}) as Record<string, unknown>;

  const companyName =
    firstString(quoteType, ["longName", "shortName"]) ??
    firstString(priceNode, ["longName", "shortName"]);
  const sector = firstString(summaryProfile, ["sector"]);
  const industry = firstString(summaryProfile, ["industry"]);
  const price = yahooChartRaw(priceNode.regularMarketPrice) ?? yahooChartRaw(financialData.currentPrice);
  const changePct = yahooChartRaw(priceNode.regularMarketChangePercent);
  const volume = yahooChartRaw(priceNode.regularMarketVolume);
  const peRatio = yahooChartRaw(summaryDetail.trailingPE) ?? yahooChartRaw(defaultKeyStatistics.trailingPE);
  const dividendYieldRaw = yahooChartRaw(summaryDetail.dividendYield);
  const beta = yahooChartRaw(summaryDetail.beta) ?? yahooChartRaw(defaultKeyStatistics.beta);
  const fiftyTwoWeekHigh = yahooChartRaw(summaryDetail.fiftyTwoWeekHigh);
  const fiftyTwoWeekLow = yahooChartRaw(summaryDetail.fiftyTwoWeekLow);
  const shortPct = yahooChartRaw(defaultKeyStatistics.shortPercentOfFloat);
  const targetMean = yahooChartRaw(financialData.targetMeanPrice);
  const eps = yahooChartRaw(defaultKeyStatistics.trailingEps);
  const pbRatio = yahooChartRaw(defaultKeyStatistics.priceToBook);
  const roe = yahooChartRaw(financialData.returnOnEquity);

  let analystBySource: Record<string, AnalystRatingDetail> | undefined;
  const recMean = yahooChartRaw(financialData.recommendationMean);
  if (recMean !== undefined && recMean > 0) {
    const score = analystScoreFromMean(recMean);
    analystBySource = {
      "yh-finance-apidojo": {
        score: Math.round(score),
        label: labelFromAnalystScore(score),
        mean: Math.round(recMean * 100) / 100
      }
    };
  }

  return {
    ...(companyName !== undefined && { companyName }),
    ...(sector !== undefined && { sector }),
    ...(industry !== undefined && { industry }),
    ...(price !== undefined && price > 0 && { price }),
    ...(changePct !== undefined && { intradayChangePct: Math.abs(changePct) <= 1 ? changePct * 100 : changePct }),
    ...(volume !== undefined && volume >= 0 && { volume }),
    ...(peRatio !== undefined && peRatio > 0 && { peRatio }),
    ...(dividendYieldRaw !== undefined && dividendYieldRaw >= 0 && { dividendYield: normalizePercent(dividendYieldRaw) }),
    ...(beta !== undefined && { beta }),
    ...(fiftyTwoWeekHigh !== undefined && { fiftyTwoWeekHigh }),
    ...(fiftyTwoWeekLow !== undefined && { fiftyTwoWeekLow }),
    ...(shortPct !== undefined && shortPct >= 0 && { shortPercentOfFloat: normalizePercent(shortPct) }),
    ...(targetMean !== undefined && targetMean > 0 && { targetMean }),
    ...(eps !== undefined && { eps }),
    ...(pbRatio !== undefined && pbRatio > 0 && { pbRatio }),
    ...(roe !== undefined && { returnOnEquity: normalizePercent(roe) }),
    ...(analystBySource !== undefined && { analystBySource })
  };
}

export class YhFinanceApiDojoEnrichmentProvider implements MarketEnrichmentProvider {
  readonly name = "yh-finance-apidojo";
  readonly costTier = "paid" as const;
  readonly configured = true;
  readonly quotaScarce = true;
  readonly suppliesFields = [
    "companyName", "sector", "industry", "price", "intradayChangePct", "volume",
    "peRatio", "dividendYield", "beta", "fiftyTwoWeekHigh", "fiftyTwoWeekLow",
    "shortPercentOfFloat", "targetMean", "eps", "pbRatio", "returnOnEquity", "analystBySource"
  ] as const;
  private readonly host = "yh-finance.p.rapidapi.com";
  private readonly scope: CacheScope;
  private readonly keySource: ApiKeySource;

  constructor(private readonly apiKey: string, keySource: ApiKeySource = "env", private readonly userId?: string) {
    this.scope = cacheScopeForKeySource(keySource, userId);
    this.keySource = keySource;
  }

  async enrich(symbols: string[], context?: EnrichmentContext): Promise<Record<string, SymbolEnrichment>> {
    const normalized = Array.from(new Set(symbols.map(normalizeSymbol))).filter(Boolean).slice(0, maxSymbols());
    if (normalized.length === 0) return {};
    const now = Date.now();
    const consented = hasDataPoolConsent(this.userId ?? "local");
    const result: Record<string, SymbolEnrichment> = {};
    const misses: string[] = [];
    for (const symbol of normalized) {
      const cached = readEnrichmentCache(this.name, symbol, this.userId, consented, now);
      if (cached) result[symbol] = cached.data;
      else misses.push(symbol);
    }
    for (let i = 0; i < misses.length; i += CONCURRENCY) {
      const chunk = misses.slice(i, i + CONCURRENCY);
      await Promise.all(
        chunk.map(async (symbol) => {
          const covered = context?.coveredFields?.[symbol];
          if (
            covered &&
            covered.has("price") &&
            covered.has("volume") &&
            covered.has("sector") &&
            covered.has("industry")
          ) {
            result[symbol] = {};
            return;
          }
          const admitted = tryReserveRapidApiCalls("yh-finance-apidojo", 1, now) > 0;
          if (!admitted) { result[symbol] = {}; return; }
          const tracker = { dispatched: false };
          try {
            const payload = await rapidApiGetJson(
              this.host,
              `/stock/v2/get-summary?symbol=${encodeURIComponent(symbol)}&region=US`,
              this.apiKey,
              { service: this.name, keySource: this.keySource, userId: this.userId },
              tracker
            );
            const data = parseYhFinanceApiDojoSummary(payload);
            if (Object.keys(data).length > 0) {
              writeEnrichmentCache(this.name, symbol, this.scope, this.userId, data, now + ttlMs());
            }
            result[symbol] = data;
          } catch {
            if (!tracker.dispatched) refundRapidApiCalls("yh-finance-apidojo", 1, now);
            result[symbol] = {};
          }
        })
      );
    }
    return result;
  }
}

// ── RapidAPI: Real-Time Finance Data ─────────────────────────────────────────
// Pricing: https://rapidapi.com/letscrape-6bRBa3QguO5/api/real-time-finance-data/pricing
// Host: real-time-finance-data.p.rapidapi.com (confirmed 200 with stock-quote + stock-news)

export function parseRealTimeFinanceQuote(payload: unknown): SymbolEnrichment {
  const data = (payload as { data?: Record<string, unknown> } | undefined)?.data;
  if (!data) return {};
  const companyName = firstString(data, ["name"]);
  const price = firstNumber(data, ["price"]);
  const changePct = firstNumber(data, ["change_percent", "changePercent"]);
  const volume = firstNumber(data, ["volume"]);
  return {
    ...(companyName !== undefined && { companyName }),
    ...(price !== undefined && price > 0 && { price }),
    ...(changePct !== undefined && { intradayChangePct: changePct }),
    ...(volume !== undefined && volume >= 0 && { volume })
  };
}

export function parseRealTimeFinanceNews(payload: unknown): Pick<SymbolEnrichment, "headlines" | "sentiment"> {
  const news = (payload as { data?: { news?: Array<Record<string, unknown>> } } | undefined)?.data?.news;
  if (!Array.isArray(news) || news.length === 0) return {};
  const headlines = news
    .slice(0, 5)
    .map((n) => firstString(n, ["article_title", "title"]) ?? "")
    .filter(Boolean);
  if (headlines.length === 0) return {};
  return { headlines, sentiment: scoreHeadlines(headlines) };
}

export class RealTimeFinanceDataEnrichmentProvider implements MarketEnrichmentProvider {
  readonly name = "real-time-finance-data";
  readonly costTier = "paid" as const;
  readonly configured = true;
  readonly quotaScarce = true;
  readonly suppliesFields = ["companyName", "price", "intradayChangePct", "volume", "headlines", "sentiment"] as const;
  private readonly host = "real-time-finance-data.p.rapidapi.com";
  private readonly scope: CacheScope;
  private readonly keySource: ApiKeySource;

  constructor(private readonly apiKey: string, keySource: ApiKeySource = "env", private readonly userId?: string) {
    this.scope = cacheScopeForKeySource(keySource, userId);
    this.keySource = keySource;
  }

  async enrich(symbols: string[], context?: EnrichmentContext): Promise<Record<string, SymbolEnrichment>> {
    const normalized = Array.from(new Set(symbols.map(normalizeSymbol))).filter(Boolean).slice(0, maxSymbols());
    if (normalized.length === 0) return {};
    const now = Date.now();
    const consented = hasDataPoolConsent(this.userId ?? "local");
    const result: Record<string, SymbolEnrichment> = {};
    const misses: string[] = [];
    for (const symbol of normalized) {
      const cached = readEnrichmentCache(this.name, symbol, this.userId, consented, now);
      if (cached) result[symbol] = cached.data;
      else misses.push(symbol);
    }
    for (let i = 0; i < misses.length; i += CONCURRENCY) {
      const chunk = misses.slice(i, i + CONCURRENCY);
      await Promise.all(
        chunk.map(async (symbol) => {
          const covered = context?.coveredFields?.[symbol];
          const needQuote =
            !covered ||
            !covered.has("price") ||
            !covered.has("companyName") ||
            !covered.has("intradayChangePct") ||
            !covered.has("volume");
          const needNews = !covered || !covered.has("headlines") || !covered.has("sentiment");
          const merged: SymbolEnrichment = {};

          if (needQuote) {
            const admitted = tryReserveRapidApiCalls("real-time-finance-data", 1, now) > 0;
            if (admitted) {
              const tracker = { dispatched: false };
              try {
                const payload = await rapidApiGetJson(
                  this.host,
                  `/stock-quote?symbol=${encodeURIComponent(symbol)}`,
                  this.apiKey,
                  { service: this.name, keySource: this.keySource, userId: this.userId },
                  tracker
                );
                Object.assign(merged, parseRealTimeFinanceQuote(payload));
              } catch {
                if (!tracker.dispatched) refundRapidApiCalls("real-time-finance-data", 1, now);
              }
            }
          }

          if (needNews) {
            const admitted = tryReserveRapidApiCalls("real-time-finance-data", 1, now) > 0;
            if (admitted) {
              const tracker = { dispatched: false };
              try {
                const payload = await rapidApiGetJson(
                  this.host,
                  `/stock-news?symbol=${encodeURIComponent(symbol)}`,
                  this.apiKey,
                  { service: this.name, keySource: this.keySource, userId: this.userId },
                  tracker
                );
                Object.assign(merged, parseRealTimeFinanceNews(payload));
              } catch {
                if (!tracker.dispatched) refundRapidApiCalls("real-time-finance-data", 1, now);
              }
            }
          }

          if (Object.keys(merged).length > 0) {
            writeEnrichmentCache(this.name, symbol, this.scope, this.userId, merged, now + ttlMs());
          }
          result[symbol] = merged;
        })
      );
    }
    return result;
  }
}

// ── RapidAPI: Seeking Alpha (API Dojo) ───────────────────────────────────────
// Hub listing currently API-not-found (delisted); host still answers 403 if unsubscribed.
// Host: seeking-alpha.p.rapidapi.com

export function parseSeekingAlphaKeyStats(payload: unknown): SymbolEnrichment {
  const root = payload as Record<string, unknown> | undefined;
  if (!root) return {};
  // Tolerate several nesting shapes RapidAPI SA products have used over time.
  const candidates: Array<Record<string, unknown> | undefined> = [
    root,
    root.data as Record<string, unknown> | undefined,
    (root.data as { attributes?: Record<string, unknown> } | undefined)?.attributes,
    Array.isArray(root.data) ? (root.data[0] as Record<string, unknown>) : undefined
  ];
  for (const row of candidates) {
    if (!row) continue;
    const peRatio = firstNumber(row, ["peRatio", "pe_ratio", "priceEarningsRatio", "pe"]);
    const eps = firstNumber(row, ["eps", "earningsPerShare", "diluted_eps"]);
    const dividendYield = firstNumber(row, ["dividendYield", "div_yield", "yield"]);
    const beta = firstNumber(row, ["beta"]);
    const companyName = firstString(row, ["companyName", "name", "company"]);
    const sector = firstString(row, ["sector"]);
    const industry = firstString(row, ["industry"]);
    if (
      peRatio !== undefined ||
      eps !== undefined ||
      dividendYield !== undefined ||
      beta !== undefined ||
      companyName ||
      sector ||
      industry
    ) {
      return {
        ...(companyName !== undefined && { companyName }),
        ...(sector !== undefined && { sector }),
        ...(industry !== undefined && { industry }),
        ...(peRatio !== undefined && peRatio > 0 && { peRatio }),
        ...(eps !== undefined && { eps }),
        ...(dividendYield !== undefined && dividendYield >= 0 && { dividendYield: normalizePercent(dividendYield) }),
        ...(beta !== undefined && { beta })
      };
    }
  }
  return {};
}

export function parseSeekingAlphaArticles(payload: unknown): Pick<SymbolEnrichment, "headlines" | "sentiment"> {
  const root = payload as Record<string, unknown> | undefined;
  if (!root) return {};
  const list =
    (Array.isArray(root.data) ? root.data : undefined) ??
    (Array.isArray(root.articles) ? root.articles : undefined) ??
    ((root.data as { articles?: unknown } | undefined)?.articles as unknown[] | undefined) ??
    [];
  if (!Array.isArray(list) || list.length === 0) return {};
  const headlines = list
    .slice(0, 5)
    .map((item) => {
      const row = item as Record<string, unknown>;
      const attrs = (row.attributes ?? row) as Record<string, unknown>;
      return firstString(attrs, ["title", "article_title"]) ?? "";
    })
    .filter(Boolean);
  if (headlines.length === 0) return {};
  return { headlines, sentiment: scoreHeadlines(headlines) };
}

export class SeekingAlphaRapidApiEnrichmentProvider implements MarketEnrichmentProvider {
  readonly name = "seeking-alpha-rapidapi";
  readonly costTier = "paid" as const;
  readonly configured = true;
  readonly quotaScarce = true;
  readonly suppliesFields = [
    "companyName", "sector", "industry", "peRatio", "eps", "dividendYield", "beta", "headlines", "sentiment"
  ] as const;
  private readonly host = "seeking-alpha.p.rapidapi.com";
  private readonly scope: CacheScope;
  private readonly keySource: ApiKeySource;

  constructor(private readonly apiKey: string, keySource: ApiKeySource = "env", private readonly userId?: string) {
    this.scope = cacheScopeForKeySource(keySource, userId);
    this.keySource = keySource;
  }

  async enrich(symbols: string[], context?: EnrichmentContext): Promise<Record<string, SymbolEnrichment>> {
    const normalized = Array.from(new Set(symbols.map(normalizeSymbol))).filter(Boolean).slice(0, maxSymbols());
    if (normalized.length === 0) return {};
    const now = Date.now();
    const consented = hasDataPoolConsent(this.userId ?? "local");
    const result: Record<string, SymbolEnrichment> = {};
    const misses: string[] = [];
    for (const symbol of normalized) {
      const cached = readEnrichmentCache(this.name, symbol, this.userId, consented, now);
      if (cached) result[symbol] = cached.data;
      else misses.push(symbol);
    }
    for (let i = 0; i < misses.length; i += CONCURRENCY) {
      const chunk = misses.slice(i, i + CONCURRENCY);
      await Promise.all(
        chunk.map(async (symbol) => {
          const covered = context?.coveredFields?.[symbol];
          const needStats =
            !covered ||
            !covered.has("peRatio") ||
            !covered.has("eps") ||
            !covered.has("sector") ||
            !covered.has("companyName");
          const needNews = !covered || !covered.has("headlines") || !covered.has("sentiment");
          const merged: SymbolEnrichment = {};

          if (needStats) {
            const admitted = tryReserveRapidApiCalls("seeking-alpha-rapidapi", 1, now) > 0;
            if (admitted) {
              const tracker = { dispatched: false };
              try {
                const payload = await rapidApiGetJson(
                  this.host,
                  `/symbols/get-key-stats?symbol=${encodeURIComponent(symbol)}`,
                  this.apiKey,
                  { service: this.name, keySource: this.keySource, userId: this.userId },
                  tracker
                );
                Object.assign(merged, parseSeekingAlphaKeyStats(payload));
              } catch {
                if (!tracker.dispatched) refundRapidApiCalls("seeking-alpha-rapidapi", 1, now);
              }
            }
          }

          if (needNews) {
            const admitted = tryReserveRapidApiCalls("seeking-alpha-rapidapi", 1, now) > 0;
            if (admitted) {
              const tracker = { dispatched: false };
              try {
                const payload = await rapidApiGetJson(
                  this.host,
                  `/articles/list?symbol=${encodeURIComponent(symbol)}&size=5`,
                  this.apiKey,
                  { service: this.name, keySource: this.keySource, userId: this.userId },
                  tracker
                );
                Object.assign(merged, parseSeekingAlphaArticles(payload));
              } catch {
                if (!tracker.dispatched) refundRapidApiCalls("seeking-alpha-rapidapi", 1, now);
              }
            }
          }

          if (Object.keys(merged).length > 0) {
            writeEnrichmentCache(this.name, symbol, this.scope, this.userId, merged, now + ttlMs());
          }
          result[symbol] = merged;
        })
      );
    }
    return result;
  }
}
