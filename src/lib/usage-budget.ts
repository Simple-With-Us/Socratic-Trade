// Cost-aware feedback loop: read budget status from the API Usage Monitor and (Phase 1) alert on
// over-budget providers.
//
// PHASE 2 (force cheaper models / skip a cycle when over budget) is wired into `runStrategyOnce`
// (see strategy.ts's "Cost-aware budget feedback loop" + "Per-user/day LLM budget ceiling"
// comments) as of 2026-07-05:
//   - ADVISORY (always on when the monitor is configured, independent of the enforce flag): every
//     run stamps a `usage_budget_status` audit receipt and, when a provider is at warning/exceeded,
//     injects a `formatBudgetAdvisory` line into the Bull userContent next to `drawdownAdvisory` —
//     DATA for the agent, never a command.
//   - ENFORCEMENT (opt-in via USAGE_BUDGET_ENFORCE, default off): `evaluateBudgetForRun`'s decision
//     is applied at the per-user/day LLM budget choke point, BEFORE any LLM call and AFTER the
//     risk-reducing breakers — skip ends the run gracefully (audit + notifyBudgetSkip), downgrade
//     swaps `policy.llmModel`/`policy.redTeamLlmModel` on the in-memory run policy ONLY (never
//     persisted via setPolicy, so the next run reads the owner's configured model again).
//
// SAFETY / SELF-SUFFICIENCY:
//   - Reads are gated on the same config as the push (USAGE_MONITOR_BASE_URL + USAGE_INGEST_TOKEN);
//     when unset the monitor isn't consulted at all and App B behaves exactly as before.
//   - Enforcement (model downgrade / cycle skip) is additionally gated behind USAGE_BUDGET_ENFORCE
//     (default off) — Phase 1 (alerts + advisory) is the default when the monitor is configured.
//   - FAIL-OPEN: if the monitor is unreachable or returns an error, budget status is treated as
//     unknown and NO enforcement happens (App B keeps trading normally). The only visible effect of
//     an outage is the "usage-monitor" row on the admin connections-health page.
//   - Status is TTL-cached so a run never hammers the monitor.

import { logApiHealth } from "./db-health";
import { sendNotification } from "./notifications";
import { audit } from "./db";
import { createDurableMap } from "./durable-state";
import type { TradingPolicy } from "./types";
import { resolveOpenAiModel } from "./llm-request";
import { modelCredentialService, resolveLlmEndpoint } from "./llm-provider";
import { catalogEntryFor } from "./llm-model-catalog";
import { isSameModelLine } from "./model-identity";
import { isModelRotationSentinel } from "./llm-reasoning";
import { isModelIdText } from "./model-rotation-selection";
import { usageMonitorBaseUrl, usageMonitorToken, usageMonitorEnabled } from "./usage-monitor-push";
import { alertUsageLimitHit } from "./usage-limit-alerts";
import {
  PEER_LANE_USAGE_MONITOR,
  recordPeerLaneSample,
  shouldDeferPeerRefresh,
} from "./peer-lane-backoff";

// ── Contract (subset of the monitor's GET /api/budget-status response) ──────────

export type BudgetLevel = "ok" | "warning" | "exceeded" | "unconfigured";

export interface ProviderBudget {
  name: string;
  status: BudgetLevel;
  monthlyBudgetUsd: number | null;
  spentUsd: number;
  remainingUsd: number | null;
  percentUsed: number | null;
  /**
   * Forecast-aware fields (the monitor's forecasting.ts / budget-status.ts "S9" projection) — end-
   * of-month spend at current burn and the date the projection crosses the budget. Optional: older
   * monitor responses (or a provider the monitor never forecasted, e.g. `unconfigured`) omit them,
   * in which case parseBudgetStatus leaves them `null` rather than treating the response as
   * malformed.
   */
  projectedEomUsd: number | null;
  projectedRunoutDate: string | null;
  /** CostCoverage on the monitor side ("complete" | "partial" | "unknown" | "legacy_unknown") — kept
   *  as a loose string here (not a closed union) so a new coverage label the monitor adds doesn't
   *  need a lockstep type change on this side; `null` when the response doesn't carry it. */
  spendCoverage: string | null;
}

export interface BudgetStatus {
  generatedAt: string;
  month: string;
  providers: ProviderBudget[];
  summary: {
    totalBudgetUsd: number;
    totalSpentUsd: number;
    remainingUsd: number;
    percentUsed: number | null;
    overBudget: boolean;
    warning: boolean;
  };
}

// ── Config ──────────────────────────────────────────────────────────────────────

function flagOn(value: string | undefined): boolean {
  const v = (value ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function numEnv(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

/** Phase 2 enforcement (model downgrade / cycle skip). Default OFF. */
export function usageBudgetEnforceEnabled(): boolean {
  return flagOn(process.env.USAGE_BUDGET_ENFORCE);
}

/**
 * Token for the budget-status GET. The monitor accepts a dedicated `USAGE_READ_TOKEN` when set,
 * else the ingest token — mirror that here so a separate read token doesn't 401 every budget read.
 */
function budgetReadToken(): string | undefined {
  const read = (process.env.USAGE_READ_TOKEN ?? "").trim();
  return read.length > 0 ? read : usageMonitorToken();
}

function ttlMs(): number {
  return numEnv("USAGE_BUDGET_TTL_MS", 5 * 60_000);
}

function timeoutMs(): number {
  // Bounded: the enforce path awaits this at run entry, so a hung monitor must not stall a
  // scheduled cycle for long. Fail-open returns null after the timeout (no enforcement).
  //
  // 8000, not the original 2500 (2026-08-12): this is a cross-internet call to usage.jays.services
  // and 2.5s aborted healthy-but-slow responses often enough to be a top "usage-monitor connection
  // failed" source. The health-lane re-probe for this exact host already uses 8000
  // (health-lane-reprobe.ts), so the two agree now instead of the probe passing while the real
  // read times out. Overridable via USAGE_BUDGET_TIMEOUT_MS.
  return numEnv("USAGE_BUDGET_TIMEOUT_MS", 8000);
}

function alertCooldownMs(): number {
  return numEnv("USAGE_BUDGET_ALERT_COOLDOWN_MS", 6 * 60 * 60_000);
}

// ── Fetch + TTL cache (globalThis-pinned so HMR can't split it) ─────────────────

interface BudgetCacheHost {
  __usageBudgetCache?: { status: BudgetStatus; fetchedAt: number };
}
const cacheHost = globalThis as unknown as BudgetCacheHost;

// Durable (survives a process restart): every OTHER alert-cooldown in this codebase (db-health.ts,
// usage-limit-alerts.ts, broker-minimum-guard.ts, vector-db.ts) is backed by getInternalSetting/
// setInternalSetting (durable); this one alone used a bare in-memory Map — an inconsistency, not a
// deliberate choice. Without persistence, a redeploy resets the cooldown clock and a user/provider
// already alerted minutes earlier gets re-alerted immediately after — the exact duplicate-alert spam
// this cooldown exists to prevent.
// Lazily created (not at module top level) — see provider-rate-limit.ts's quotaStore() for why
// eagerly calling createDurableMap() at import time risks a circular-import TDZ crash.
let alertSentAtInstance: ReturnType<typeof createDurableMap<number>> | undefined;
function alertSentAt(): ReturnType<typeof createDurableMap<number>> {
  return alertSentAtInstance ?? (alertSentAtInstance = createDurableMap<number>("usage-budget-alert-cooldown"));
}

function isBudgetLevel(v: unknown): v is BudgetLevel {
  return v === "ok" || v === "warning" || v === "exceeded" || v === "unconfigured";
}

function numOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function strOrNull(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** Defensive parse of the monitor response — tolerant of extra/missing fields. */
function parseBudgetStatus(json: unknown): BudgetStatus | null {
  if (!json || typeof json !== "object") return null;
  const obj = json as Record<string, unknown>;
  const rawProviders = Array.isArray(obj.providers) ? obj.providers : [];
  const providers: ProviderBudget[] = [];
  for (const raw of rawProviders) {
    if (!raw || typeof raw !== "object") continue;
    const p = raw as Record<string, unknown>;
    if (typeof p.name !== "string") continue;
    providers.push({
      name: p.name,
      status: isBudgetLevel(p.status) ? p.status : "unconfigured",
      monthlyBudgetUsd: numOrNull(p.monthlyBudgetUsd),
      spentUsd: numOrNull(p.spentUsd) ?? 0,
      remainingUsd: numOrNull(p.remainingUsd),
      percentUsed: numOrNull(p.percentUsed),
      projectedEomUsd: numOrNull(p.projectedEomUsd),
      projectedRunoutDate: strOrNull(p.projectedRunoutDate),
      spendCoverage: strOrNull(p.spendCoverage),
    });
  }
  const summaryRaw = (obj.summary && typeof obj.summary === "object" ? obj.summary : {}) as Record<string, unknown>;
  return {
    generatedAt: typeof obj.generatedAt === "string" ? obj.generatedAt : new Date().toISOString(),
    month: typeof obj.month === "string" ? obj.month : "",
    providers,
    summary: {
      totalBudgetUsd: numOrNull(summaryRaw.totalBudgetUsd) ?? 0,
      totalSpentUsd: numOrNull(summaryRaw.totalSpentUsd) ?? 0,
      remainingUsd: numOrNull(summaryRaw.remainingUsd) ?? 0,
      percentUsed: numOrNull(summaryRaw.percentUsed),
      overBudget: summaryRaw.overBudget === true,
      warning: summaryRaw.warning === true,
    },
  };
}

async function fetchBudgetStatus(fetchImpl: typeof fetch = fetch): Promise<BudgetStatus | null> {
  const baseUrl = usageMonitorBaseUrl();
  const token = budgetReadToken();
  if (!baseUrl || !token) return null;
  const url = `${baseUrl}/api/budget-status`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs());
  const start = Date.now();
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
      signal: controller.signal,
      cache: "no-store",
    });
    const latencyMs = Date.now() - start;
    recordPeerLaneSample(PEER_LANE_USAGE_MONITOR, latencyMs);
    logApiHealth({
      service: "usage-monitor",
      ok: res.ok,
      latencyMs,
      errorText: res.ok ? undefined : `budget-status HTTP ${res.status}`,
    });
    if (!res.ok) return null;
    const json = await res.json().catch(() => null);
    return parseBudgetStatus(json);
  } catch (err) {
    // Soft: this read is explicitly FAIL-OPEN (the catch returns null and the caller does not
    // enforce), so an abort/network blip changes no behavior and must not page at level=error.
    // The row is still stored ok=0, so Admin Connections shows the lane honestly.
    const latencyMs = Date.now() - start;
    recordPeerLaneSample(PEER_LANE_USAGE_MONITOR, latencyMs);
    logApiHealth({
      service: "usage-monitor",
      ok: false,
      latencyMs,
      errorText: err instanceof Error ? err.message : String(err),
      soft: true,
    });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Cached budget status. Returns null when the monitor is unconfigured or unreachable (fail-open —
 * callers must treat null as "unknown, do not enforce"). Successful fetches are cached for TTL.
 */
export async function getBudgetStatusCached(opts: { force?: boolean; fetchImpl?: typeof fetch } = {}): Promise<BudgetStatus | null> {
  if (!usageMonitorEnabled()) return null;
  const now = Date.now();
  const cached = cacheHost.__usageBudgetCache;
  if (!opts.force && cached && now - cached.fetchedAt < ttlMs()) return cached.status;
  // #2550: a 7s UM must not stall a strategy run. Serve stale cache (or fail-open
  // null) and skip the network while the peer-lane p50 is slow.
  if (!opts.force && shouldDeferPeerRefresh(PEER_LANE_USAGE_MONITOR, now)) {
    return cached?.status ?? null;
  }
  const status = await fetchBudgetStatus(opts.fetchImpl);
  if (status) cacheHost.__usageBudgetCache = { status, fetchedAt: now };
  return status; // null on failure → fail-open
}

/** Test-only: drop the in-process budget cache so tests do not leak across files. */
export function resetUsageBudgetCacheForTests(): void {
  delete cacheHost.__usageBudgetCache;
}

// ── Forecast-aware alert level ───────────────────────────────────────────────────
// ADVISORY ONLY — the alert/advisory surface below considers the forecasted end-of-month spend, not
// just lagging month-to-date spend, so early-month burn that's on pace to blow the budget is
// visible before it actually does. Phase 2 enforcement (evaluateBudgetForRun/computeBudgetDecision)
// deliberately still keys off the monitor's own lagging `status` field only — unchanged by this.

// Mirrors the monitor's own WARNING_RATIO (budget-status.ts) so a forecast-derived level lines up
// with what the monitor itself would call "warning" — advisory-only, not the enforcement threshold.
const FORECAST_WARNING_RATIO = 0.8;

const LEVEL_SEVERITY: Record<BudgetLevel, number> = { unconfigured: 0, ok: 0, warning: 1, exceeded: 2 };

/** Level implied by projectedEomUsd vs monthlyBudgetUsd alone, ignoring the monitor's own lagging
 *  `status`. "unconfigured" (== not worth alerting on) when either figure is missing/non-positive —
 *  a provider the monitor never forecasted must not spuriously read as "ok" via a 0/0 ratio. */
function forecastAlertLevel(p: ProviderBudget): BudgetLevel {
  if (p.projectedEomUsd == null || p.monthlyBudgetUsd == null || p.monthlyBudgetUsd <= 0) return "unconfigured";
  const ratio = p.projectedEomUsd / p.monthlyBudgetUsd;
  if (ratio >= 1) return "exceeded";
  if (ratio >= FORECAST_WARNING_RATIO) return "warning";
  return "ok";
}

/** More severe of the monitor's own lagging `status` and the locally-derived forecast level, so a
 *  provider comfortably under MTD spend but on pace to blow its monthly budget still surfaces. */
function alertLevel(p: ProviderBudget): BudgetLevel {
  const forecast = forecastAlertLevel(p);
  return LEVEL_SEVERITY[forecast] > LEVEL_SEVERITY[p.status] ? forecast : p.status;
}

// ── Phase 1: alerts ──────────────────────────────────────────────────────────────

function shouldAlert(userId: string, provider: string, level: BudgetLevel): boolean {
  const key = `${userId}|${provider}|${level}`;
  const now = Date.now();
  const last = alertSentAt().get(key);
  if (last !== undefined && now - last < alertCooldownMs()) return false;
  alertSentAt().set(key, now);
  return true;
}

/**
 * Fire budget alerts through the existing notification pipe for any provider at warning/exceeded.
 * Best-effort, throttled per (user, provider, level). Never throws. Runs whenever the monitor is
 * configured (independent of the enforce flag).
 */
export async function checkBudgetAndAlert(
  userId: string,
  policy: TradingPolicy,
  deps: { status?: BudgetStatus | null; fetchImpl?: typeof fetch } = {}
): Promise<void> {
  try {
    if (!usageMonitorEnabled()) return;
    const status = deps.status ?? (await getBudgetStatusCached({ fetchImpl: deps.fetchImpl }));
    if (!status) return;
    for (const p of status.providers) {
      // Forecast-aware: alert on either the monitor's own lagging status OR a projected EOM spend
      // that's on pace to breach the budget, whichever is worse — not lagging spend alone.
      const level = alertLevel(p);
      if (level !== "exceeded" && level !== "warning") continue;
      if (!shouldAlert(userId, p.name, level)) continue;
      const laggingLevel = p.status === "exceeded" || p.status === "warning";
      const forecastOnly = !laggingLevel; // triggered purely by the forecast, MTD spend is still ok
      await alertUsageLimitHit({
        userId,
        provider: p.name,
        operation: "usage-monitor.budget-status",
        limitName: "monthly usage budget",
        status: level === "exceeded" ? "exceeded" : "warning",
        used: p.spentUsd,
        limit: p.monthlyBudgetUsd,
        unit: "USD",
        recommendation: forecastOnly
          ? `Month-to-date spend is still within budget, but the projected end-of-month spend ($${p.projectedEomUsd?.toFixed(2) ?? "?"}) is on pace to ${level === "exceeded" ? "exceed" : "approach"} the budget${p.projectedRunoutDate ? ` (~${p.projectedRunoutDate})` : ""} — worth getting ahead of it now rather than waiting for the lagging total to catch up.`
          : level === "exceeded"
            ? "If usage is intentional and useful, raise the provider budget. If not, inspect repeated calls, retries, model selection, and batching."
            : "Watch trend and decide whether to raise the budget or reduce usage before the provider blocks useful work.",
        payload: {
          spentUsd: p.spentUsd,
          monthlyBudgetUsd: p.monthlyBudgetUsd,
          remainingUsd: p.remainingUsd,
          percentUsed: p.percentUsed,
          projectedEomUsd: p.projectedEomUsd,
          projectedRunoutDate: p.projectedRunoutDate,
          spendCoverage: p.spendCoverage,
          month: status.month,
          policyConnectedAccountId: policy.connectedAccountId
        }
      });
    }
  } catch {
    /* alerts are best-effort — never break the caller */
  }
}

// ── Phase 2: enforcement (model downgrade / cycle skip) ─────────────────────────

/** Every arrow must land on a strictly cheaper list price than the row the key is actually served
 *  as (test/usage-budget.test.ts checks this against MODEL_PRICE_PER_M).  Exported for that test. */
export const CHEAPER_MODEL: Record<string, string> = {
  // OpenAI — 2026-11-04: four classes (Astra, Sol, Terra, Luna).  Downgrade chain:
  //   gpt-6-astra -> gpt-6.1-sol -> gpt-6.1-terra -> gpt-6-luna (no further OpenAI downgrade)
  // The chain stops at luna: there is no cheaper OpenAI tier left in the catalog, so any further
  // downgrade attempt falls out to a skip/cycle-skip rather than a bogus tier.  Retired and
  // historical ids (gpt-6-astra-pro, gpt-5.6-sol/luna, and the 2026-09-18 removals) stay keyed so
  // a persisted older selection downgrades to a valid, cheaper catalog row instead of failing closed.
  "gpt-6-astra": "gpt-6.1-sol",
  "gpt-6.1-sol": "gpt-6.1-terra",
  "gpt-6.1-terra": "gpt-6-luna",
  "gpt-6-luna": "gpt-6-luna", // already at the bottom of the curated OpenAI chain
  "gpt-6-astra-pro": "gpt-6.1-sol",
  "gpt-5.6": "gpt-6.1-terra",
  "gpt-5.6-sol": "gpt-6.1-terra",
  "gpt-5.6-terra": "gpt-6-luna",
  "gpt-5.6-luna": "gpt-6-luna",
  "gpt-5.5": "gpt-6-luna",
  "gpt-5.4": "gpt-6-luna",
  "gpt-mini-latest": "gpt-6-luna",
  "gpt-5.4-mini": "gpt-6-luna",
  "gpt-5.4-nano": "gpt-6-luna",
  "gpt-4o": "gpt-6-luna",
  "gpt-4.1": "gpt-6-luna",
  "o1": "gpt-6-luna",
  "o1-preview": "gpt-6-luna",
  // Anthropic
  "claude-fable-latest": "claude-sonnet-latest",
  "claude-opus-latest": "claude-sonnet-latest",
  "claude-sonnet-latest": "claude-haiku-latest",
  "claude-fable-5": "claude-sonnet-latest",
  "claude-opus-5": "claude-sonnet-latest",
  "claude-sonnet-5": "claude-haiku-latest",
  "claude-opus-4-8": "claude-sonnet-latest",
  "claude-sonnet-4-6": "claude-haiku-latest",
  // xAI: no entry.  grok-latest is the only xAI catalog row; the old target grok-build-0.1 left the
  // catalog 2026-09-18, so an over-budget Grok run skips rather than "downgrading" to a removed id.
  // Meta / Muse (OpenRouter).  The Code CLI-only Wonder contributor ids have no downgrade: their
  // cost is unknown and their route is not the API route a cheaper model would use.
  // muse-spark-1.3-contributor ($0.10/$0.20) has no entry either: it is the cheapest Muse row.
  // PRIVACY RULE: an automatic downgrade never lands on a -contributor row (Meta trains on those
  // prompts and completions) unless the source is itself a contributor row — no owner consent is
  // asked here.  The retired non-contributor Muse rows (muse-spark-1.3, muse-glimmer-30b,
  // muse-wonder-1.0) therefore have NO entry: no non-contributor Muse row is offered, so over
  // budget means skip, as for Grok.  test/usage-budget.test.ts enforces the rule over the map.
  // MiniMax
  "minimax-m3": "minimax-m3.1-flash",
  "minimax-m4": "minimax-m3.1-flash", // M4 ($0.80/$3.10) steps down to M3.1 Flash ($0.15/$0.60), 2026-12-07
  // Gemini (class remap 2026-11-21: Neon -> Hydrogen -> Flash Lite; Argon -> Hydrogen, since
  // Argon's $2/$10 introductory list prices it below Neon until 2026-12-01). The retired
  // flash/pro slugs keep entries so a stored selection still downgrades onto the successor row.
  "gemini-4-argon": "gemini-4-hydrogen",
  // ST-4692: Carbon is the second offered Pro-class row ($4/$20 Standard); it steps down to Hydrogen like Argon.
  "gemini-4-carbon": "gemini-4-hydrogen",
  "gemini-4-neon": "gemini-4-hydrogen",
  "gemini-4-hydrogen": "gemini-flash-lite-latest",
  "gemini-pro-latest": "gemini-4-hydrogen",
  "gemini-flash-latest": "gemini-flash-lite-latest",
  "gemini-3.1-pro-preview": "gemini-4-hydrogen",
  "gemini-3.7-flash": "gemini-flash-lite-latest",
  "gemini-3.6-flash": "gemini-flash-lite-latest",
  "gemini-3.5-flash": "gemini-flash-lite-latest",
  "gemini-2.5-pro": "gemini-4-hydrogen",
  "gemini-2.5-flash": "gemini-flash-lite-latest",
  // Mistral.  Large 4 ($0.70/$2.10) is CHEAPER than Medium 3.5 ($1.50/$7.50), so Large goes
  // straight to Small ($0.15/$0.60); Medium also goes to Small.
  "mistral-large-latest": "mistral-small-latest",
  "mistral-medium-latest": "mistral-small-latest",
  "mistral-large-2512": "mistral-small-latest",
  "mistral-medium-3-5": "mistral-small-latest",
  "mistral-large": "mistral-small-latest",
  "mistral-medium": "mistral-small-latest",
  // DeepSeek
  "deepseek-pro-latest": "deepseek-flash-latest",
  "deepseek-r1": "deepseek-flash-latest",
  "deepseek-v4-pro": "deepseek-flash-latest",
  "deepseek-reasoner": "deepseek-flash-latest",
};

// Owner rule 2026-09-24 (PR #3705 review): Claude Opus 5.5 never downgrades on budget
// exhaustion -- the model chosen is the model used. Blocked up front so neither an exact
// tier entry, the displaySlug fallback ("claude-opus-latest"), nor the versioned-prefix
// fallback can route Opus 5.5 to Sonnet.
const NO_DOWNGRADE_OPUS_55 = /^claude-opus-5[-.]5(?:$|[-.:_])/;

/** A cheaper model in the same family, or undefined if none is known. */
export function cheaperModel(model: string | null | undefined): string | undefined {
  if (!model) return undefined;
  const raw = model.trim();
  const parts = raw.toLowerCase().replace(/^~/, "").split("/");
  const prefix = parts.length > 1 ? parts.slice(0, -1).join("/") + "/" : "";
  const rawKey = parts[parts.length - 1];
  if (NO_DOWNGRADE_OPUS_55.test(rawKey)) return undefined;
  const entry = catalogEntryFor(raw);
  // Keep explicitly configured historical tiers; resolve new catalog aliases before prefix fallback.
  const key = CHEAPER_MODEL[rawKey] ? rawKey : (entry?.displaySlug ?? rawKey).toLowerCase();

  let cheaper: string | undefined;
  if (CHEAPER_MODEL[key]) {
    cheaper = CHEAPER_MODEL[key];
  } else {
    // Prefix fallback for DATED/versioned suffixes only (e.g. "claude-opus-4-8-20251101" → the
    // "claude-opus-4-8" tier). Requires the remainder to be a "-<digit>..." date/version — never a
    // variant suffix like "-mini"/"-nano" (those must be exact keys, else they'd wrongly map to their
    // own base tier's downgrade, i.e. to themselves).
    const matchedKey = Object.keys(CHEAPER_MODEL).find((k) => {
      if (!key.startsWith(k)) return false;
      const rest = key.slice(k.length);
      return rest === "" || /^-\d/.test(rest);
    });
    if (matchedKey) cheaper = CHEAPER_MODEL[matchedKey];
  }
  return cheaper ? prefix + cheaper : undefined;
}

export interface BudgetRunDecision {
  skip: boolean;
  downgraded: boolean;
  llmModel?: string;
  redTeamLlmModel?: string;
  reason?: string;
  /** ST-4692 review (lead decision D16): set when the plain one-step downgrade would have put both
   *  seats on one model line, so Red would review with the model that proposed.  Says which seat
   *  was moved further down its own cheaper chain onto another line, or left undowngraded, instead.
   *  Recorded on the existing `usage_budget_enforced` audit. */
  sameModelLineException?: BudgetSameLineException;
}

/** How a budget downgrade was kept off the proposer's model line (lead decision D16). */
export interface BudgetSameLineException {
  /** The seat whose downgrade target was changed. */
  seat: "green" | "red";
  /** The model the plain one-step downgrade would have used. */
  wouldHaveUsed: string;
  /** What the seat runs instead: a cheaper model on another line, or its own model (no downgrade). */
  uses: string;
  /** `moved_to_other_line`: a cheaper model on another line was found.  `not_downgraded`: none
   *  exists, so this seat keeps its model for this run.  `red_reviews_from_fallbacks` (Green only):
   *  Green takes its plain downgrade onto Red's line because Red has another reviewer on another
   *  line with a key and a model for this user (`redReviewer`); the review skips Red's primary and
   *  uses that reviewer (lead decision D1). */
  outcome: "moved_to_other_line" | "not_downgraded" | "red_reviews_from_fallbacks";
  /** The model line the other seat runs on, which this seat had to stay off. */
  otherSeatModel: string;
  /** `red_reviews_from_fallbacks` only (ST-4692 final review, money-path-1): the first of Red's
   *  other reviewers on another line that has an API key and a model for this user, the reviewer
   *  the review turns to first once it skips Red's primary. */
  redReviewer?: string;
  /** Green `not_downgraded` only, and only when there were some (money-path-1; owner, Dec 2, 2026:
   *  "never silently ignore anything"): Red's other reviewers on another line that were NOT counted
   *  as reviewers because they have no API key or no route for this user.  At most
   *  `BUDGET_UNUSABLE_REVIEWERS_MAX` names; `redReviewersUnusableTotal` is the full count. */
  redReviewersUnusable?: string[];
  redReviewersUnusableTotal?: number;
}

/** Most of Red's unusable reviewers a same-line exception names (the total is kept beside them). */
export const BUDGET_UNUSABLE_REVIEWERS_MAX = 5;

/** The decision's view of the run: the two seat models, and Red's other reviewers this run (its
 *  named fallback list, or for a rotating Red the other set or pool members it can fall back to). */
type BudgetPolicyView = {
  llmModel?: string | null;
  redTeamLlmModel?: string | null;
  redTeamFallbackModels?: readonly unknown[] | null;
};

/** Whether one of Red's other reviewers can review this run: a key and a model for this user. */
type RedReviewerProbe = (model: string) => boolean;

const RED_REVIEW_PROBE_URL = "https://api.openai.com/v1/chat/completions";

/**
 * ST-4692 final review (money-path-1): the probe the decision uses to count one of Red's other
 * reviewers, the same check the review makes before it calls a fallback (red-team.ts: a key and a
 * model from `resolveLlmEndpoint` on the Red route).  Each probe has its own try/catch returning
 * false, so one unresolvable entry is simply not a reviewer and never turns the whole decision into
 * the outer fail-open (which would drop a legitimate skip or downgrade).
 */
function redReviewerProbe(userId: string): RedReviewerProbe {
  return (model) => {
    // ST-4692 r3 (W7): the review never calls a named entry that is not model-id text ("foo bar";
    // `notAModelNamedEntryNote` in ./model-rotation), so it is never counted as a reviewer here.
    if (!isModelIdText(model)) return false;
    try {
      const endpoint = resolveLlmEndpoint({ redTeamLlmModel: model }, userId, RED_REVIEW_PROBE_URL, "red");
      return Boolean(endpoint.key && endpoint.model);
    } catch {
      return false;
    }
  };
}

/**
 * Red's other reviewers on a line other than `line`, in chain order: the first that can review
 * (`reviewer`, so a proposal on `line` still gets a review after the primary is skipped, lead
 * decision D1), and the model ids before it that cannot (no key or route).  Probing stops at the
 * first that can.  An entry that is not a model at all (a blank, the old "every offered model"
 * marker, or text that is not a model ID such as "foo bar") is skipped: the review never calls it,
 * and the Strategy page and the run's receipt already name it as "not a model ID", so it is neither
 * counted nor named here as having no key or route (ST-4692 r3, W7).  ST-4692 final review
 * (money-path-1): a listed fallback with no key used to count as a reviewer, so Green was
 * downgraded onto Red's line and every opening was held.
 */
function redReviewersOffLine(
  redFallbacks: BudgetPolicyView["redTeamFallbackModels"],
  line: string,
  canReview: RedReviewerProbe
): { reviewer?: string; unusable: string[] } {
  const unusable: string[] = [];
  if (!Array.isArray(redFallbacks)) return { unusable };
  const seen = new Set<string>();
  for (const entry of redFallbacks) {
    if (typeof entry !== "string") continue;
    const model = entry.trim();
    if (!model || isModelRotationSentinel(model) || !isModelIdText(model) || isSameModelLine(model, line) || seen.has(model)) continue;
    seen.add(model);
    if (canReview(model)) return { reviewer: model, unusable };
    unusable.push(model);
  }
  return { unusable };
}

/** Longest model reference a same-line exception carries (the receipts' 64-character bound); a
 *  longer stored entry is cut to 61 characters plus "...", so the cut shows. */
const BUDGET_NOTE_MODEL_MAX = 64;

function budgetNoteModel(model: string): string {
  return model.length > BUDGET_NOTE_MODEL_MAX ? `${model.slice(0, BUDGET_NOTE_MODEL_MAX - 3)}...` : model;
}

/** "a, b and 2 more" for the unusable reviewers an exception names (`total` counts them all). */
function unusableReviewerList(names: readonly string[], total: number): string {
  const more = total - names.length;
  return `${names.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** The words a budget note adds when Red's listed reviewers were not counted (money-path-1). */
function unusableReviewersClause(exception: Pick<BudgetSameLineException, "redReviewersUnusable" | "redReviewersUnusableTotal">): string {
  const names = exception.redReviewersUnusable ?? [];
  if (names.length === 0) return "";
  const total = Math.max(exception.redReviewersUnusableTotal ?? names.length, names.length);
  return ` it can use (${unusableReviewerList(names, total)} ${total === 1 ? "has" : "have"} no API key or route)`;
}

/** Every strictly cheaper step down `model`'s own downgrade chain, cheapest last (bounded). */
function cheaperModelChain(model: string): string[] {
  const chain: string[] = [];
  let current = model;
  for (let step = 0; step < 8; step++) {
    const next = cheaperModel(current);
    if (!next || next === current || chain.includes(next) || next === model) break;
    chain.push(next);
    current = next;
  }
  return chain;
}

const NO_DECISION: BudgetRunDecision = { skip: false, downgraded: false };

/**
 * Decide whether to skip a strategy cycle or downgrade its models given current budget status.
 * Only active when USAGE_BUDGET_ENFORCE is on AND the monitor is configured. Returns a no-op
 * decision otherwise (and on any monitor failure — fail-open).
 *
 * Wired into `runStrategyOnce` at the per-user/day LLM budget choke point (see strategy.ts): the
 * caller applies this ONLY to the LLM proposal step (never the broker reconciliation or
 * risk-reducing exits above it), applies any model downgrade to the in-memory run policy only
 * (never the object `setPolicy` would persist), and — because `debateProposal` re-resolves its own
 * model from the policy it's handed — the downgraded `redTeamLlmModel` rides along on that same
 * in-memory policy so the Bear review picks it up too.
 */
export async function evaluateBudgetForRun(
  userId: string,
  policy: BudgetPolicyView,
  deps: { status?: BudgetStatus | null; fetchImpl?: typeof fetch } = {}
): Promise<BudgetRunDecision> {
  try {
    if (!usageBudgetEnforceEnabled() || !usageMonitorEnabled()) return NO_DECISION;
    const status = deps.status ?? (await getBudgetStatusCached({ fetchImpl: deps.fetchImpl }));
    if (!status) return NO_DECISION; // unknown → fail-open
    return computeBudgetDecision(policy, status, modelCredentialService(resolveOpenAiModel(policy), userId), redReviewerProbe(userId));
  } catch {
    return NO_DECISION; // fail-open
  }
}

/**
 * Pure decision logic shared by `evaluateBudgetForRun` (gated on USAGE_BUDGET_ENFORCE) and
 * `previewBudgetDecision` (the advisory's ungated "what WOULD happen" preview — see
 * strategy.ts's `usage_budget_status` receipt). Never throws; callers wrap in try/catch anyway
 * for defense in depth. Kept separate from `evaluateBudgetForRun` so the advisory preview can see
 * what enforcement WOULD do without needing the flag on — the tested public contract of
 * `evaluateBudgetForRun` (flag-gated, fail-open) is unchanged.
 */
function computeBudgetDecision(
  policy: BudgetPolicyView,
  status: BudgetStatus,
  primaryProvider: string,
  /** Whether one of Red's other reviewers can review for this user (`redReviewerProbe`); both
   *  callers pass the same probe, so enforcement and the advisory preview agree. */
  canReview: RedReviewerProbe
): BudgetRunDecision {
  // Resolve the models that will ACTUALLY serve this run, matching resolveLlmEndpoint. NO MODEL
  // DEFAULTS (owner directive 2026-07-07): both resolve to the user's explicit choices, or "" when
  // unchosen — Red NEVER falls back to Green. A run with an unchosen model fails closed before any
  // spend, so there is nothing here to budget: bail out with NO_DECISION on a blank Green, and treat
  // a blank Red as "no red call will run" (no downgrade to compute for it).
  const greenModel = resolveOpenAiModel(policy);
  if (!greenModel) return NO_DECISION;
  const redModel = policy.redTeamLlmModel?.trim() || "";

  // Enforce only the provider selected by this user's actual credentials.  An unrelated
  // provider's row or aggregate summary cannot make this run exceed its budget.
  const statusByProvider = new Map(status.providers.map((p) => [p.name.toLowerCase(), p.status]));
  const primaryStatus = statusByProvider.get(primaryProvider) ?? "ok";

  if (primaryStatus !== "exceeded" && primaryStatus !== "warning") return NO_DECISION;

  let cheaperGreen = cheaperModel(greenModel);
  let cheaperRed = redModel ? cheaperModel(redModel) : undefined;

  // ST-4692 review, lead decision D16: a downgrade must never make Red review with the model line
  // that proposed, and budget enforcement must never hold every opening.  This only applies when the
  // plain one-step downgrades would land both seats on ONE line and the seats were on two lines
  // before (an owner who put both seats on one line chose that).
  // - Red's downgrade made the collision: Red moves to the cheapest model further down ITS OWN
  //   chain that is on another line; with none, Red is not downgraded.
  // - Green's downgrade landed on the line Red stays on: when Red has another reviewer on another
  //   line that can run for this user (its named fallbacks, or the other members a rotating Red can
  //   fall back to; ST-4692 final review, money-path-1: with a key and a model, not merely listed),
  //   Green takes its plain downgrade as before and the review skips Red's primary (D1).  Otherwise
  //   Green is not downgraded, and a listed reviewer that could not run is named.  Never a skipped
  //   cycle: at 79d9194b this path was a downgrade, not the "already the cheapest tier" hard stop,
  //   and a downgrade here would hold every opening.
  let sameModelLineException: BudgetSameLineException | undefined;
  const finalGreen = () => cheaperGreen ?? greenModel;
  const finalRed = () => cheaperRed ?? redModel;
  if (redModel && !isSameModelLine(greenModel, redModel) && isSameModelLine(finalGreen(), finalRed())) {
    const redOther = cheaperModelChain(redModel).filter((model) => !isSameModelLine(model, finalGreen()));
    const redAlt = redOther[redOther.length - 1];
    const redReviewers = () => redReviewersOffLine(policy.redTeamFallbackModels, finalGreen(), canReview);
    if (redAlt) {
      sameModelLineException = { seat: "red", wouldHaveUsed: finalRed(), uses: redAlt, outcome: "moved_to_other_line", otherSeatModel: finalGreen() };
      cheaperRed = redAlt;
    } else if (!isSameModelLine(redModel, finalGreen())) {
      // Red's own downgrade made the collision and Red has nowhere else to go: no Red downgrade.
      sameModelLineException = { seat: "red", wouldHaveUsed: finalRed(), uses: redModel, outcome: "not_downgraded", otherSeatModel: finalGreen() };
      cheaperRed = undefined;
    } else {
      const { reviewer, unusable } = redReviewers();
      if (reviewer) {
        // Green's downgrade landed on Red's line, and Red has another reviewer on another line.
        sameModelLineException = {
          seat: "green",
          wouldHaveUsed: finalGreen(),
          uses: finalGreen(),
          outcome: "red_reviews_from_fallbacks",
          otherSeatModel: finalRed(),
          redReviewer: budgetNoteModel(reviewer)
        };
      } else {
        // Green's downgrade landed on Red's line and Red has no reviewer anywhere else that can run:
        // Green keeps its model.  (Green's chain cannot step past Red's line here: below Red's model
        // the downgrade chain is Red's own, which this branch already found to have nothing on
        // another line.)
        sameModelLineException = {
          seat: "green",
          wouldHaveUsed: finalGreen(),
          uses: greenModel,
          outcome: "not_downgraded",
          otherSeatModel: finalRed(),
          ...(unusable.length > 0
            ? { redReviewersUnusable: unusable.slice(0, BUDGET_UNUSABLE_REVIEWERS_MAX).map(budgetNoteModel), redReviewersUnusableTotal: unusable.length }
            : {})
        };
        cheaperGreen = undefined;
      }
    }
  }
  const exception = sameModelLineException ? { sameModelLineException } : {};
  const greenChanged = !!cheaperGreen && cheaperGreen !== greenModel;
  // D16: Green kept its model only to leave Red a reviewer.  Not the hard stop below.
  const greenWithheldForRed = sameModelLineException?.seat === "green" && sameModelLineException.outcome === "not_downgraded";

  // Skip the cycle only when the GREEN (primary) provider is fully over budget AND its model has no
  // cheaper tier — the green call is the dominant cost and can't be reduced. Red having a cheaper
  // tier does NOT rescue an over-budget green (that was the earlier bug: it kept running green).
  if (primaryStatus === "exceeded" && !greenChanged && !greenWithheldForRed) {
    return {
      skip: true,
      downgraded: false,
      reason: `LLM provider "${primaryProvider}" over budget and "${greenModel}" is already the cheapest tier.`,
      ...exception
    };
  }
  const withheldNote = greenWithheldForRed
    ? `  "${greenModel}" was not downgraded: every cheaper tier is the Red Team's model line (${redModel}) and the Red Team has no other reviewer${unusableReviewersClause(sameModelLineException ?? {})}.`
    : "";

  const redChanged = !!cheaperRed && cheaperRed !== redModel;
  if (greenChanged || redChanged) {
    return {
      skip: false,
      downgraded: true,
      llmModel: greenChanged ? cheaperGreen : undefined,
      redTeamLlmModel: redChanged ? cheaperRed : undefined,
      reason: `LLM provider "${primaryProvider}" is ${primaryStatus}; downgraded to a cheaper model tier.${withheldNote}`,
      ...exception
    };
  }

  if (!sameModelLineException) return NO_DECISION;
  return {
    ...NO_DECISION,
    reason: greenWithheldForRed
      ? `LLM provider "${primaryProvider}" is ${primaryStatus}; no model was downgraded.${withheldNote}`
      : `LLM provider "${primaryProvider}" is ${primaryStatus}; the Red Team was not downgraded: its cheaper tier is the model line that proposes this run (${finalGreen()}).`,
    ...exception
  };
}

/** A budget decision that kept a team off its cheaper model (D16), as the run summary shows it. */
export interface BudgetDowngradeWithheldNote {
  team: "green" | "red";
  reason: string;
}

/**
 * The sentences a strategy run shows about what the usage budget did to its models (ST-4692;
 * owner, Dec 2, 2026: "never silently ignore anything for every single part of the app"), plus
 * the structured note for a team kept off its cheaper model so the Red Team keeps a reviewer on
 * another model line (lead decision D16: the `downgrade_withheld` audit, or a downgrade whose
 * same-line exception kept one team on its model).  `before` is what the run would have served
 * without the budget.  Empty when the budget changed nothing.  Pure.
 */
export function budgetRunModelNotes(
  decision: Pick<BudgetRunDecision, "downgraded" | "llmModel" | "redTeamLlmModel" | "sameModelLineException">,
  before: { llmModel?: string | null; redTeamLlmModel?: string | null }
): { notes: string[]; downgradeWithheld?: BudgetDowngradeWithheldNote } {
  const notes: string[] = [];
  const exception = decision.sameModelLineException;
  const redMoved = exception?.seat === "red" && exception.outcome === "moved_to_other_line";
  if (decision.downgraded) {
    if (decision.llmModel && decision.llmModel !== before.llmModel) {
      notes.push(`Usage budget: the Green Team runs on ${decision.llmModel} instead of ${before.llmModel || "its chosen model"}.`);
    }
    if (decision.redTeamLlmModel && decision.redTeamLlmModel !== before.redTeamLlmModel && !redMoved) {
      notes.push(`Usage budget: the Red Team reviews with ${decision.redTeamLlmModel} instead of ${before.redTeamLlmModel || "its chosen model"}.`);
    }
  }
  let downgradeWithheld: BudgetDowngradeWithheldNote | undefined;
  if (exception) {
    if (exception.outcome === "not_downgraded") {
      const reason =
        exception.seat === "green"
          ? `Usage budget: the Green Team kept ${exception.uses} instead of the cheaper ${exception.wouldHaveUsed}, because that is the Red Team's model line (${exception.otherSeatModel}) and the Red Team has no other reviewer${unusableReviewersClause(exception)}.`
          : `Usage budget: the Red Team kept ${exception.uses} instead of the cheaper ${exception.wouldHaveUsed}, because that is the model line that proposes this run (${exception.otherSeatModel}).`;
      notes.push(reason);
      downgradeWithheld = { team: exception.seat, reason };
    } else if (exception.outcome === "moved_to_other_line") {
      notes.push(
        `Usage budget: the Red Team reviews with ${exception.uses} rather than ${exception.wouldHaveUsed}, which is on the model line that proposes this run (${exception.otherSeatModel}).`
      );
    } else {
      // ST-4692 final review (money-path-1): the decision takes this outcome only when one of Red's
      // other reviewers on another line has a key and a model, and the note names the first one
      // (the review tries it first after skipping Red's primary), rather than promising a review.
      notes.push(
        `Usage budget: the Green Team's cheaper model ${exception.uses} is on the Red Team's model line (${exception.otherSeatModel}), so the Red Team skips that model and tries its other models${
          exception.redReviewer ? `, starting with ${exception.redReviewer}` : ""
        }.`
      );
    }
  }
  return { notes, ...(downgradeWithheld ? { downgradeWithheld } : {}) };
}

/**
 * ADVISORY preview of what `evaluateBudgetForRun` WOULD decide, ignoring the USAGE_BUDGET_ENFORCE
 * gate (only `usageMonitorEnabled()` still applies — no monitor configured means nothing to
 * preview). Used to populate the `usage_budget_status` audit receipt's `wouldSkip`/`wouldDowngrade`
 * fields every run, independent of whether enforcement is actually on, so the owner can see what
 * enforcement would have done before opting in. Fail-open (never throws).
 */
export async function previewBudgetDecision(
  userId: string,
  policy: BudgetPolicyView,
  deps: { status?: BudgetStatus | null; fetchImpl?: typeof fetch } = {}
): Promise<BudgetRunDecision> {
  try {
    if (!usageMonitorEnabled()) return NO_DECISION;
    const status = deps.status ?? (await getBudgetStatusCached({ fetchImpl: deps.fetchImpl }));
    if (!status) return NO_DECISION;
    return computeBudgetDecision(policy, status, modelCredentialService(resolveOpenAiModel(policy), userId), redReviewerProbe(userId));
  } catch {
    return NO_DECISION;
  }
}

// ── Advisory formatting (Phase 2 wiring: strategy loop injects this into the prompt) ────────────

/**
 * Compact 1-2 line ADVISORY string summarizing operator LLM-provider spend vs budget, meant to be
 * injected into the Bull (and Bear) userContent next to `drawdownAdvisory` — DATA for the agent,
 * never a command. Returns undefined when there's nothing worth surfacing (monitor unconfigured,
 * or every provider is comfortably under budget) so callers can omit the field entirely.
 *
 * Only mentions providers at "warning" or "exceeded" by the forecast-aware `alertLevel` (matches
 * checkBudgetAndAlert's alerting threshold, so the prompt and the notification pipe agree on what
 * counts as "worth mentioning") — so a provider that's still fine on lagging MTD spend but on pace
 * to blow its budget by end of month still surfaces here, not just once it's already over.
 */
export function formatBudgetAdvisory(status: BudgetStatus | null | undefined): string | undefined {
  if (!status) return undefined;
  const notable = status.providers.filter((p) => {
    const level = alertLevel(p);
    return level === "exceeded" || level === "warning";
  });
  if (notable.length === 0) return undefined;

  const lines = notable.map((p) => {
    const level = alertLevel(p);
    const pct = typeof p.percentUsed === "number" ? ` (${Math.round(p.percentUsed)}%)` : "";
    const budgetTxt = typeof p.monthlyBudgetUsd === "number" ? `$${p.monthlyBudgetUsd.toFixed(0)}` : "no set budget";
    const forecastTxt = typeof p.projectedEomUsd === "number" ? `, projected EOM $${p.projectedEomUsd.toFixed(2)}` : "";
    const runoutTxt = p.projectedRunoutDate ? `, projected runout ${p.projectedRunoutDate}` : "";
    const levelTxt = level !== p.status ? ` (forecast=${level})` : "";
    return `${p.name}: $${p.spentUsd.toFixed(2)} spent of ${budgetTxt}${pct} this month${forecastTxt}${runoutTxt}, status=${p.status}${levelTxt}`;
  });

  const anyExceeded = notable.some((p) => alertLevel(p) === "exceeded");
  const suggestion = anyExceeded
    ? "At least one provider is over (or, on current pace, projected to go over) its monthly budget — worth weighing a cheaper model tier or skipping this cycle's LLM call, but it's your call."
    : "At least one provider is approaching (or, on current pace, projected to approach) its monthly budget — worth keeping an eye on model choice/frequency, but it's your call.";

  return `Operator LLM spend status: ${lines.join("; ")}. ${suggestion}`;
}

/** Audit + notify a budget-driven skip (called from the strategy loop). Never throws. */
export async function notifyBudgetSkip(
  userId: string,
  policy: TradingPolicy,
  runId: string,
  reason: string
): Promise<void> {
  try {
    audit("run_skipped_over_budget", { runId, userId, reason }, userId);
    await sendNotification(
      { type: "budget_alert", title: "Strategy run skipped — over budget", payload: { runId, reason } },
      { policy, userId }
    );
  } catch {
    /* best-effort */
  }
}
