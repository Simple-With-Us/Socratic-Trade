import { getLlmUsageByStrategyRun } from "./llm-usage";
import { attachRunModelReceipts } from "./strategy-run-model-receipts";
import {
  audit,
  dailyExecutionStats,
  getActiveStrategyProfile,
  getAutoResumeOnBoot,
  getPolicy,
  peekPolicy,
  getProposalsByIds,
  getStrategyPrompt,
  latestAuditByKind,
  latestAuditStampByKind,
  listAudit,
  listAuditByKind,
  listNotificationEvents,
  sweepAutoAcknowledgeNotifications,
  listPendingProposals,
  countPendingProposals,
  listRecentProposals,
  listStrategyProfiles,
  listStrategyRuns,
  listFillEvents,
  listDailyPortfolioSnapshots,
  listConnectedAccounts,
  getActiveConnectedAccount,
  filterFullStopPlansByLiveBasis,
  getStopPlans,
  userHasAnyLlmCredential,
  listSocraticDecisionCases,
  listSocraticFrameworkProposals,
  getRedTeamCriticFailureStats
} from "./db";
import { getSymbolLatestPrices } from "./db-fundamentals";
import { buildAuditFeed, buildSymbolMetaBySymbol, buildUnifiedFeed, OPS_AUDIT_KINDS } from "./dashboard-feed";
import { applyPositionPriceFallback } from "./dashboard-price-fallback";
import type { StrategyDecisionLike } from "./dashboard-feed";
import { currentMarketSession } from "./market-hours";
import { isUnusableEmptyMarketScan } from "./scan-singleflight";
import { normalizeSymbol } from "./money";
import { isDelayedYahooFallbackQuote } from "./quote-delayed-fallback";
import { cascadeFreshMaxAgeMs, fetchFreshQuotesCascade, isQuoteFresh, resolveVenueQuoteMode } from "./quotes-cascade";
import { isAlpacaPaperAccount } from "./alpaca-paper-quotes";
import { alignBrokerQuoteRecord, choosePaperPrice, paperDelayedPricePolicy } from "./paper-delayed-price-policy";
import {
  calculatePnl,
  getPerformanceSummary,
  getRedTeamEfficacy,
  getRegimeScorecard,
  getThesisScorecard,
  returnSinceProposalPct,
  RED_TEAM_EFFICACY_DEFAULT_AUDIT_LIMIT,
  type PrefetchedFills,
  type PrefetchedPnl
} from "./performance";
import { computeSpyBenchmarkDetailed, type SpyBenchmarkResult } from "./benchmark";
import { brokerFlowOnDay, isBrokerTransferActivity, isVerifiedEmptyAlpacaPaperLedger } from "./broker-cash-flows";
import { computeDayPnlInferredHint, isoDate } from "./cash-flows";
import { fetchTradierTransferLedger } from "./tradier";
import { recordBenchmarkState } from "./benchmark-state";
import { fetchAlpacaDailyEquityHistory, fetchAlpacaNonTradeActivities } from "./alpaca-account-insights";
import { enrichSnapshotFillRow } from "./fill-session-fields";
import { centralTradingDayKey } from "./trading-day";
import { getTaxSummary, overlayAccountTaxationType } from "./tax";
import { getBrokerGateway } from "./broker";
import { outcomeOrTimeout } from "./inflight-deadline";
import { getRobinhoodMcpHealth, type RobinhoodMcpHealth } from "./robinhood";
import { getStoredMcpOAuthTokens } from "./mcp-oauth";
import { deriveExecutionState, fillSourceForExecutionMode } from "./execution-mode";
import { getSchedulerState } from "./scheduler";
import { describeAutonomyHaltCause, type AutonomyHaltCause } from "./autonomy-halt-cause";
import { getCongressDataset, getInsiderDataset, getWebSourcesStatus, type CongressTrade } from "./web-sources";
import { listRecentArkHoldings, listRecentThirteenFChanges } from "./db";
import { readCongressScoreVerdict } from "./congress-score-gate";
import { fetchMacroData, determineMarketRegime, type MacroData } from "./macro";
import { deriveMacroMetrics } from "./macro-metrics";
import { computeMarketInternals } from "./market-internals";
import { getMarketSignals, type MarketSignals } from "./market-signals";
import { fetchMassiveNews } from "./market-signals/massive";
import { emptyWeeklyMarketDigest, weeklyMarketDigestForScan } from "./weekly-market-digest";
import { DEFAULT_POLICY } from "./defaults";
import { fetchMacroHistory } from "./macro-history";
import { attachOrderRoles } from "./order-role-context";
import type { BrokerageAccount, BrokerQuote, ConnectedAccount, EquityOrder, EquityPosition, OptionPosition, FillEvent, MarketQuote, MarketScan, NotificationEvent, NotificationEventType, Portfolio, TradeProposal, TradingPolicy } from "./types";
import { isAdminEmail } from "./auth/admin";
import { messageFromUnknownError, recordRecoverableIssue } from "./recoverable-issue";
import { checkAndDispatchOptionAlerts } from "./notifications";
import {
  DASHBOARD_SNAPSHOT_TTL_MS,
  dashboardSnapshotCacheKey,
  getCachedDashboardSnapshot,
  getOrComputeDashboardSnapshot,
  peekDashboardSnapshot
} from "./dashboard-snapshot-cache";
import {
  collectSnapshotQuoteSymbols,
  projectMarketScanForClient,
  projectOrdersForClientSnapshot
} from "./dashboard-snapshot-projection";
import { latestPersistedMarketScan } from "./market-scan-latest";

export {
  DASHBOARD_SNAPSHOT_TTL_MS,
  dashboardSnapshotCacheKey,
  invalidateDashboardSnapshotCache
} from "./dashboard-snapshot-cache";

/** Broker EOD equity history (vs-S&P cold-path fallback) changes at most once per trading
 *  day, so a persistently cold account must not refetch two years of it on every ~10s
 *  snapshot. Keyed per (userId, connected account) — never by userId alone — and pinned on
 *  globalThis so duplicate Next.js bundle copies share one cache. Only successful reads are
 *  cached; a failed/timed-out read retries on the next snapshot. */
const BROKER_EQUITY_HISTORY_TTL_MS = 15 * 60_000;
type BrokerEquityHistoryEntry = { at: number; points: NonNullable<Awaited<ReturnType<typeof fetchAlpacaDailyEquityHistory>>> };
declare global {
  var __socraticBrokerEquityHistoryCache: Map<string, BrokerEquityHistoryEntry> | undefined;
}
const brokerEquityHistoryCache: Map<string, BrokerEquityHistoryEntry> =
  globalThis.__socraticBrokerEquityHistoryCache ??
  (globalThis.__socraticBrokerEquityHistoryCache = new Map<string, BrokerEquityHistoryEntry>());

async function readBrokerEquityHistoryCached(userId: string, connectedAccountId: string) {
  const key = `${userId}:${connectedAccountId}`;
  const now = Date.now();
  const hit = brokerEquityHistoryCache.get(key);
  if (hit && now - hit.at < BROKER_EQUITY_HISTORY_TTL_MS) return hit.points;
  const points = await fetchAlpacaDailyEquityHistory(userId, {
    connectedAccountId,
    start: new Date(now - 730 * 86_400_000).toISOString()
  });
  if (points) {
    // Bounded: drop expired entries before inserting so the map tracks only live accounts.
    for (const [k, entry] of brokerEquityHistoryCache) {
      if (now - entry.at >= BROKER_EQUITY_HISTORY_TTL_MS) brokerEquityHistoryCache.delete(k);
    }
    brokerEquityHistoryCache.set(key, { at: now, points });
  }
  return points;
}

/** @internal test seam — clears the broker equity-history cache between tests. */
export function __resetBrokerEquityHistoryCacheForTests(): void {
  brokerEquityHistoryCache.clear();
}

const PROPOSAL_PERFORMANCE_MIN_AGE_MS = 15 * 60_000;
// Shared with getRedTeamEfficacy's own default (src/lib/performance.ts) so the Results-page
// veto card and the efficacy rollup it calls always scan the same window — see
// RED_TEAM_EFFICACY_DEFAULT_AUDIT_LIMIT's comment for why this was raised past 500.
const RED_TEAM_EFFICACY_AUDIT_LIMIT = RED_TEAM_EFFICACY_DEFAULT_AUDIT_LIMIT;

// Same "no data" shape fetchMacroData's own internal failure path returns (BLANK_MACRO in
// macro.ts, not exported) — used only as the deadline fallback below, since fetchMacroData already
// never rejects on its own.
const BLANK_MACRO_FALLBACK: MacroData = {
  fedFundsRate: "",
  dgs3moTreasury: "",
  dgs2Treasury: "",
  dgs10Treasury: "",
  inflationExpectation10y: "",
  cpiInflation: "",
  corePCE: "",
  realGDPGrowth: "",
  unemploymentRate: "",
  initialClaims: "",
  m2MoneySupply: "",
  m2GrowthYoY: "",
  hyCreditSpread: "",
  usdIndex: "",
  wtiOil: "",
  housingStarts: "",
  consumerSentiment: "",
  nonfarmPayrollsChangeK: "",
  vix: "",
  vix3m: "",
  asOf: "unavailable",
  fredSourced: false
};

/**
 * Races an upstream promise against a deadline so a single hanging fetch (e.g. the undici
 * IPv6-blackhole failure mode — see docs/rollouts/2026-07-06-api-health-timeouts.md) can never block
 * the whole dashboard snapshot indefinitely. Does NOT abort the underlying promise — it keeps
 * running in the background and its eventual resolution/rejection is simply ignored once the
 * deadline has already produced a fallback.  Live 581467e1: alpaca-broker logged ok at
 * 6570–6600ms after `gateway.getAccounts timed out after 6000ms — serving degraded snapshot`
 * and `Failed to fetch accounts`.  That is the race — the SDK finished after the abort.
 * Existing `.catch(...)` fallbacks in this file still handle real rejections; this only guards
 * against a promise that never settles at all.
 */
function withDeadline<T>(
  promise: Promise<T>,
  ms: number,
  fallback: () => T,
  label: string,
  timedOutSections?: string[]
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      console.warn(`[dashboard] ${label} timed out after ${ms}ms — serving degraded snapshot section`);
      timedOutSections?.push(label);
      resolve(fallback());
    }, ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/** iOS gives `/api/mobile/snapshot` up to two 45s attempts (MobileStore.load).  Per-dependency
 *  waits stay near 12s and the whole snapshot stops waiting at 20s so a slow broker cannot
 *  consume the phone's budget. */
export const SNAPSHOT_OVERALL_BUDGET_MS = 20_000;
export const SNAPSHOT_BROKER_TIMEOUT_MS = 12_000;
/** Fills, P&L, scorecards, and the feed run after the last awaited section.  Section waits stop
 *  this early so that work finishes before `outcomeOrTimeout` discards a nearly complete compute. */
export const SNAPSHOT_POST_PROCESS_RESERVE_MS = 3_000;

/** Broker book sections.  A timeout here means accounts, positions, or orders did not load, so
 *  Owner Approve pauses.  News, macro, signals, quotes, and the SPY benchmark do not. */
export const SNAPSHOT_APPROVE_BLOCKING_SECTIONS = [
  "gateway.getAccounts",
  "gateway.getOptionPositions",
  "portfolio/positions/orders"
] as const;

/** Wait for one snapshot dependency: the per-call cap, or whatever section budget is left. */
export function snapshotSectionWaitMs(
  startedAt: number,
  capMs = SNAPSHOT_BROKER_TIMEOUT_MS,
  now = Date.now()
): number {
  const sectionBudgetMs = SNAPSHOT_OVERALL_BUDGET_MS - SNAPSHOT_POST_PROCESS_RESERVE_MS;
  const remaining = sectionBudgetMs - (now - startedAt);
  if (remaining <= 0) return 0;
  return Math.min(capMs, remaining);
}

function approveBlockingTimeouts(timedOutSections: readonly string[]): string[] {
  const blocking = new Set<string>(SNAPSHOT_APPROVE_BLOCKING_SECTIONS);
  return timedOutSections.filter((section) => blocking.has(section));
}

/** Audit rows behind the Activity Audit Log and the run cards.  Live 2026-11-30: background ingest
 *  receipts (disclosure_rag_embed, roic_transcript_refresh, vector_store, due-jobs drains — all
 *  OPS_AUDIT_KINDS, user-wide) logged 500+ rows in the four hours after two manual Run once runs,
 *  so a single newest-100 window held only System-bucket noise and both runs' cards (strategy_run
 *  and its runId group) never reached the feed — the owner saw "nothing in Activity".  Take the
 *  decision window WITHOUT ops kinds, plus a small ops window so the collapsed System bucket still
 *  renders, and merge newest-first. */
export const ACTIVITY_AUDIT_LIMIT = 100;
export const ACTIVITY_OPS_AUDIT_LIMIT = 25;
/** Positive guarantee for run cards: the decisions window excludes only OPS kinds, so another
 *  telemetry flood (llm_call_latency, signal_snapshot, ...) could still fill it.  The newest runs
 *  are read by kind (an index-friendly IN), bounded to the last day and a handful of rows so the
 *  extra read never parses more than a few strategy_run payloads and never resurfaces stale runs. */
export const ACTIVITY_RUN_AUDIT_LIMIT = 5;
export const ACTIVITY_RUN_AUDIT_WINDOW_MS = 24 * 60 * 60 * 1000;
const ACTIVITY_RUN_AUDIT_KINDS = ["strategy_run"] as const;
export function listActivityAudit(
  userId: string,
  connectedAccountId?: string
): ReturnType<typeof listAudit> {
  const opsKinds = [...OPS_AUDIT_KINDS];
  const decisions = listAudit(ACTIVITY_AUDIT_LIMIT, userId, connectedAccountId, Boolean(connectedAccountId), {
    excludeKinds: opsKinds
  });
  const ops = listAudit(ACTIVITY_OPS_AUDIT_LIMIT, userId, connectedAccountId, Boolean(connectedAccountId), {
    onlyKinds: opsKinds
  });
  const runs = listAudit(ACTIVITY_RUN_AUDIT_LIMIT, userId, connectedAccountId, Boolean(connectedAccountId), {
    onlyKinds: ACTIVITY_RUN_AUDIT_KINDS,
    sinceCreatedAt: new Date(Date.now() - ACTIVITY_RUN_AUDIT_WINDOW_MS).toISOString()
  });
  const seen = new Set<string>();
  const merged = [...decisions, ...runs, ...ops].filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true)));
  return merged.sort((a, b) =>
    a.createdAt === b.createdAt ? 0 : a.createdAt < b.createdAt ? 1 : -1
  );
}

/** Advisory-audit rate limiter: the dashboard snapshot recomputes on every console load, so an
 *  ongoing condition (dead SPY feed, unverified inferred transfer) would otherwise write a row
 *  per refresh. One row per kind per window is plenty for an advisory; uses the stamp-only audit
 *  read (payload never parsed). Never throws into the snapshot path. */
const ADVISORY_AUDIT_WINDOW_MS = 6 * 60 * 60 * 1000;
/** Advisory audit rows older than this never become notification chips. */
const ADVISORY_NOTIFICATION_WINDOW_MS = 24 * 60 * 60 * 1000;
function auditAdvisoryRateLimited(kind: string, payload: unknown, userId: string, connectedAccountId?: string): void {
  try {
    const last = latestAuditStampByKind(kind, userId, connectedAccountId);
    if (last && Date.now() - Date.parse(last.createdAt) < ADVISORY_AUDIT_WINDOW_MS) return;
    audit(kind, payload, userId, connectedAccountId);
  } catch (error) {
    console.warn(`[dashboard] advisory audit ${kind} failed (non-fatal):`, error);
  }
}

export interface AccountReadiness {
  ok: boolean;
  reason?: string;
  detail: string;
  accountNumber?: string;
  connectedAccountId?: string;
  broker?: TradingPolicy["activeBroker"] | ConnectedAccount["broker"];
}

/**
 * Derive agentic-allowed for a STORED connected account, used as a fallback when the live broker
 * enumeration is unavailable. Mirrors the live gateways: Robinhood defaults agentic-allowed only for a
 * standard brokerage account (not IRA/Roth); Alpaca and the local Test gateway report agentic-allowed
 * for all of their accounts. Exported for unit testing.
 */
export function connectedAccountAgenticFallback(account: {
  broker: string;
  capabilities?: { accountType?: string };
}): boolean {
  if (account.broker === "robinhood") {
    return (account.capabilities?.accountType ?? "brokerage") === "brokerage";
  }
  return true; // alpaca / alpaca-mcp / test gateways report agentic-allowed for all their accounts
}

function brokerDisplayName(broker: AccountReadiness["broker"] | undefined): string {
  switch (broker) {
    case "alpaca":
    case "alpaca-mcp":
      return "Alpaca";
    case "robinhood":
      return "Robinhood";
    case "test":
      return "Test";
    case "tradier":
      return "Tradier";
    case "etoro":
      return "eToro";
    case "public":
      return "Public";
    case "webull":
      return "Webull";
    default:
      return "broker";
  }
}

function robinhoodMcpHealthIssue(health: RobinhoodMcpHealth | undefined): string | undefined {
  if (!health) return undefined;
  if (health.ok && health.configured && health.authenticated) return undefined;
  return health.error ?? health.warning ?? "Robinhood OAuth is not connected.";
}

export function accountReadinessForSnapshot(input: {
  policy: TradingPolicy;
  activeAccount?: ConnectedAccount;
  liveAccounts: BrokerageAccount[];
  brokerAccountReadError?: string;
  portfolioReadError?: string;
  robinhoodMcpHealth?: RobinhoodMcpHealth;
}): AccountReadiness {
  const { policy, activeAccount } = input;
  const accountNumber = policy.accountNumber ?? activeAccount?.accountNumber;
  const broker = activeAccount?.broker ?? policy.activeBroker;
  const brokerName = brokerDisplayName(broker);

  if (!accountNumber) {
    return {
      ok: false,
      reason: "Select an account before enabling autonomy.",
      detail: "No account is selected.",
      connectedAccountId: policy.connectedAccountId,
      broker
    };
  }

  if (policy.connectedAccountId && !activeAccount) {
    return {
      ok: false,
      reason: "Open Accounts and choose a working account before enabling autonomy.",
      detail: `Selected connected account ${policy.connectedAccountId} was not found.`,
      accountNumber,
      connectedAccountId: policy.connectedAccountId,
      broker
    };
  }

  const robinhoodIssue = broker === "robinhood" ? robinhoodMcpHealthIssue(input.robinhoodMcpHealth) : undefined;
  if (robinhoodIssue) {
    return {
      ok: false,
      reason: "Reconnect Robinhood OAuth before enabling autonomy.",
      detail: robinhoodIssue,
      accountNumber,
      connectedAccountId: activeAccount?.id ?? policy.connectedAccountId,
      broker
    };
  }

  if (input.brokerAccountReadError) {
    return {
      ok: false,
      reason: `${brokerName} account check failed. Open Accounts and reconnect or fix credentials.`,
      detail: input.brokerAccountReadError,
      accountNumber,
      connectedAccountId: activeAccount?.id ?? policy.connectedAccountId,
      broker
    };
  }

  const liveAccount = input.liveAccounts.find((account) => account.accountNumber === accountNumber);
  if (!liveAccount) {
    return {
      ok: false,
      reason: `Selected ${brokerName} account is not available from the broker.`,
      detail: `The selected account ${accountNumber} was not returned by ${brokerName}.`,
      accountNumber,
      connectedAccountId: activeAccount?.id ?? policy.connectedAccountId,
      broker
    };
  }

  if (!liveAccount.agenticAllowed) {
    return {
      ok: false,
      reason: `Selected ${brokerName} account is not approved for agentic execution.`,
      detail: `${brokerName} returned account ${accountNumber}, but marked it not agentic-allowed.`,
      accountNumber,
      connectedAccountId: activeAccount?.id ?? policy.connectedAccountId,
      broker
    };
  }

  if (input.portfolioReadError) {
    return {
      ok: false,
      reason: `${brokerName} account data check failed. Open Accounts and reconnect or fix credentials.`,
      detail: input.portfolioReadError,
      accountNumber,
      connectedAccountId: activeAccount?.id ?? policy.connectedAccountId,
      broker
    };
  }

  return {
    ok: true,
    detail: `Selected ${brokerName} account ${accountNumber} is available for execution.`,
    accountNumber,
    connectedAccountId: activeAccount?.id ?? policy.connectedAccountId,
    broker
  };
}

export interface CurrentUserDisplay {
  email?: string;
  name?: string;
  imageUrl?: string;
  loginProvider?: string;
}

/** Why an account is halted (lane h5), or null.  Display-only: a lookup failure must never break
 *  the snapshot, so it degrades to null (the console then shows the plain "Stopped" copy).  Used for
 *  the viewed account AND each row of connectedAccountPolicies, so the account switcher and the
 *  Brokers list say why a non-loaded account is stopped too (review round). */
function dashboardHaltCause(
  userId: string,
  policy: Pick<TradingPolicy, "connectedAccountId" | "accountNumber" | "systemState">
): AutonomyHaltCause | null {
  if (policy.systemState !== "halted") return null;
  try {
    return describeAutonomyHaltCause({
      userId,
      connectedAccountId: policy.connectedAccountId,
      accountNumber: policy.accountNumber,
      systemState: policy.systemState
    });
  } catch {
    return null;
  }
}

/**
 * Full dashboard snapshot for the console / mobile API.
 *
 * C1: short per-(userId, accountNumber) in-memory TTL cache (~10s) so multi-tab
 * polls and SSE-driven refreshes share work. Cross-account isolation is the
 * hard correctness rule — never key by userId alone. Writes that change
 * snapshot material call `invalidateDashboardSnapshotCache`.
 */
function readOrFallback<T>(label: string, read: () => T, fallback: T): T {
  try {
    return read();
  } catch (error) {
    console.warn(`[dashboard] degraded snapshot ${label} failed:`, error);
    return fallback;
  }
}

const defaultDegradedReads = {
  getPolicy,
  listConnectedAccounts,
  getActiveConnectedAccount,
  isAdminEmail,
  accountReadinessForSnapshot,
  weeklyMarketDigestForScan
};

let degradedReads = { ...defaultDegradedReads };

/** Test-only.  Pass null to restore the real readers.  Production never calls this. */
export function setDegradedSnapshotReadsForTests(overrides: Partial<typeof defaultDegradedReads> | null): void {
  degradedReads = overrides ? { ...defaultDegradedReads, ...overrides } : { ...defaultDegradedReads };
}

function markSnapshotPartial<T extends object>(value: T, reason: string): T & { partialData: true; partialReason: string } {
  const existing = (value as { partialReason?: unknown }).partialReason;
  const partialReason = typeof existing === "string" && existing.trim().length > 0 ? existing : reason;
  return { ...value, partialData: true, partialReason };
}

/** DB-only snapshot used when a cold compute is still running past the phone budget.  No broker
 *  or provider calls.  The in-flight compute keeps going and fills the cache for the next poll. */
function strategyRunsWithModelReceipts(userId: string, connectedAccountId?: string) {
  const runs = listStrategyRuns(40, userId, connectedAccountId);
  const oldest = runs.at(-1);
  if (!oldest) return runs;
  try {
    return attachRunModelReceipts(runs, getLlmUsageByStrategyRun({
      userId,
      sinceIso: oldest.startedAt,
      connectedAccountId,
      includeReceiptDetails: true
    }));
  } catch {
    // A ledger read must never hide the stored run history.
    return runs;
  }
}

function degradedDashboardSnapshot(
  userId: string,
  currentUser: string | CurrentUserDisplay | undefined,
  reason: string
) {
  const currentUserDisplay: CurrentUserDisplay =
    typeof currentUser === "string" ? { email: currentUser } : currentUser ?? {};
  const policy = readOrFallback(
    "getPolicy",
    () => degradedReads.getPolicy(userId),
    { ...DEFAULT_POLICY, systemState: "halted" as const }
  );
  const connectedAccounts = readOrFallback("listConnectedAccounts", () => degradedReads.listConnectedAccounts(userId), []);
  const activeAccount = readOrFallback("getActiveConnectedAccount", () => degradedReads.getActiveConnectedAccount(userId), undefined);
  let derived: ReturnType<typeof deriveMacroMetrics>;
  try {
    derived = deriveMacroMetrics(BLANK_MACRO_FALLBACK, {});
  } catch {
    derived = {} as ReturnType<typeof deriveMacroMetrics>;
  }
  let regime = "unknown";
  try {
    regime = determineMarketRegime(BLANK_MACRO_FALLBACK);
  } catch {
    regime = "unknown";
  }
  const readinessFallback: AccountReadiness = {
    ok: false,
    reason: "Broker data did not arrive before the snapshot budget.",
    detail: reason,
    accountNumber: policy.accountNumber,
    connectedAccountId: policy.connectedAccountId,
    broker: policy.activeBroker
  };
  return {
    partialData: true as const,
    partialReason: reason,
    currentUser: {
      userId,
      ...(currentUserDisplay.email ? { email: currentUserDisplay.email } : {}),
      ...(currentUserDisplay.name ? { name: currentUserDisplay.name } : {}),
      ...(currentUserDisplay.imageUrl ? { imageUrl: currentUserDisplay.imageUrl } : {}),
      ...(currentUserDisplay.loginProvider ? { loginProvider: currentUserDisplay.loginProvider } : {}),
      isAdmin: readOrFallback("isAdminEmail", () => degradedReads.isAdminEmail(currentUserDisplay.email), false)
    },
    llmConfigured: false,
    policy,
    strategyPrompt: (() => {
      try {
        return getStrategyPrompt(userId);
      } catch {
        return "";
      }
    })(),
    accounts: [] as BrokerageAccount[],
    accountReadiness: readOrFallback(
      "accountReadinessForSnapshot",
      () => {
        // A missing active row here means the DB read failed or the pointer is empty while the
        // broker call is the thing that timed out.  Do not report the account as "not found".
        if (policy.connectedAccountId && !activeAccount) return readinessFallback;
        return degradedReads.accountReadinessForSnapshot({
          policy,
          activeAccount,
          liveAccounts: [],
          brokerAccountReadError: reason
        });
      },
      readinessFallback
    ),
    connectedAccounts,
    connectedAccountPolicies: {},
    connectedAccountPendingCounts: {},
    portfolio: undefined,
    positions: [] as EquityPosition[],
    options: [] as OptionPosition[],
    symbolMetaBySymbol: {},
    orders: [] as EquityOrder[],
    auditFeed: [],
    unifiedFeed: [],
    dailyStats: { orderCount: 0, openingOrderCount: 0, notional: 0 },
    strategyRuns: (() => {
      try {
        return strategyRunsWithModelReceipts(userId, policy.connectedAccountId);
      } catch {
        return [];
      }
    })(),
    pendingProposals: [],
    recentProposals: [],
    profiles: (() => {
      try {
        return listStrategyProfiles(userId);
      } catch {
        return [];
      }
    })(),
    notifications: [],
    notificationStatus: {
      configured: Boolean(policy.notificationSettings?.webhookUrl?.trim()),
      enabledEvents: policy.notificationSettings?.enabledEvents ?? []
    },
    scheduler: (() => {
      try {
        return getSchedulerState(userId, policy.connectedAccountId);
      } catch {
        return { lastRunAt: null, nextRunAt: null };
      }
    })(),
    robinhoodMcpConnected: policy.activeBroker !== "robinhood",
    autoResumeOnBoot: (() => {
      try {
        return getAutoResumeOnBoot(userId);
      } catch {
        return false;
      }
    })(),
    haltCause: dashboardHaltCause(userId, policy),
    socratic: { decisions: [], frameworkProposals: [] },
    smartMoney: { congress: [], insider: [], thirteenF: [], ark: [], congressScoreVerdict: null },
    marketSession: readOrFallback("currentMarketSession", () => currentMarketSession(), "closed"),
    macroBoard: {
      macro: BLANK_MACRO_FALLBACK,
      derived,
      signals: {} as MarketSignals,
      regime,
      history: {},
      news: []
    },
    weeklyMarketDigest: readOrFallback(
      "weeklyMarketDigestForScan",
      () => degradedReads.weeklyMarketDigestForScan(userId, undefined),
      emptyWeeklyMarketDigest(new Date().toISOString(), [reason])
    )
  };
}

export async function getDashboardSnapshot(userId: string = "local", currentUser?: string | CurrentUserDisplay) {
  // Resolve the cache key from policy/active account WITHOUT building the snapshot.
  // Account number is part of the key so two concurrent accounts never share state.
  type Snapshot = Awaited<ReturnType<typeof computeDashboardSnapshot>>;
  const policyForKey = getPolicy(userId);
  const activeForKey = getActiveConnectedAccount(userId);
  const accountNumberForKey = policyForKey.accountNumber ?? activeForKey?.accountNumber ?? "";
  const cacheKey = dashboardSnapshotCacheKey(userId, accountNumberForKey);

  const fresh = getCachedDashboardSnapshot<Snapshot>(cacheKey);
  if (fresh !== undefined) return fresh;

  const computePromise = getOrComputeDashboardSnapshot(
    cacheKey,
    () => computeDashboardSnapshot(userId, currentUser),
    DASHBOARD_SNAPSHOT_TTL_MS
  );
  const reason = `Dashboard snapshot exceeded ${SNAPSHOT_OVERALL_BUDGET_MS}ms; serving cached or partial data so the phone stays inside its 30s limit.`;
  const first = await outcomeOrTimeout(computePromise, SNAPSHOT_OVERALL_BUDGET_MS);
  if (first.kind === "fulfilled") return first.value;
  if (first.kind === "rejected") throw first.reason;

  const cached = peekDashboardSnapshot<Snapshot>(cacheKey);
  if (cached) return markSnapshotPartial(cached.value, reason);
  // Cold start has nothing to serve.  Return the DB-only shell now.  The in-flight compute
  // keeps running and fills the cache for the next poll, still inside the phone's 30s limit.
  return degradedDashboardSnapshot(userId, currentUser, reason) as unknown as Snapshot;
}

async function computeDashboardSnapshot(userId: string = "local", currentUser?: string | CurrentUserDisplay) {
  const snapshotStartedAt = Date.now();
  const timedOutSections: string[] = [];
  const currentUserDisplay: CurrentUserDisplay =
    typeof currentUser === "string" ? { email: currentUser } : currentUser ?? {};
  const policy = getPolicy(userId);
  const activeAccount = getActiveConnectedAccount(userId);
  const connectedAccounts = listConnectedAccounts(userId);
  // Read-only projection: generating a dashboard snapshot must not seed
  // account_strategy_state. peekPolicy returns the same effective
  // systemState/strategyAuthority getPolicy would compute on first touch,
  // without persisting a row (getPolicy writes one for un-seeded accounts).
  const connectedAccountPolicies = Object.fromEntries(
    connectedAccounts.map((account) => {
      const pol = peekPolicy(userId, account.id);
      // runDuringExtendedHours rides along so the account-switcher's market-aware run-state chip
      // can honor each account's extended-hours setting — without it, an extended-hours account
      // would read "Paused · market closed" during pre/post sessions while genuinely running.
      // haltCause (lane h5 review round): only for halted accounts, so a stopped account that is
      // not loaded still says whether it will start again by itself.  Read-only lookups.
      const haltCause =
        pol.systemState === "halted"
          ? dashboardHaltCause(userId, {
              connectedAccountId: account.id,
              accountNumber: account.accountNumber ?? pol.accountNumber,
              systemState: pol.systemState
            })
          : null;
      return [
        account.id,
        {
          systemState: pol.systemState,
          strategyAuthority: pol.strategyAuthority,
          runDuringExtendedHours: pol.runDuringExtendedHours,
          ...(haltCause ? { haltCause } : {})
        }
      ];
    })
  );
  // Real per-account pending-proposal counts, not just the active account's — the scheduler runs
  // every connected account independently of which one is loaded, so a non-active account can
  // genuinely have proposals waiting. A COUNT query, not listPendingProposals, to avoid parsing
  // full proposal/decision JSON blobs for every connected account on every snapshot.
  const connectedAccountPendingCounts = Object.fromEntries(
    connectedAccounts.map((account) => [account.id, account.accountNumber ? countPendingProposals(account.accountNumber, userId) : 0])
  );
  const accountLabelById = Object.fromEntries(connectedAccounts.map((account) => [account.id, account.label || account.broker]));
  // An account is an account: with none connected there is no broker to call. Skip the gateway
  // entirely rather than falling back to any local/simulated broker — the snapshot still renders,
  // it just reports no accounts/portfolio, and accountReadinessForSnapshot reports "no account".
  const gateway = activeAccount ? getBrokerGateway(policy, userId) : undefined;

  // Independent upstream groups now run fully in parallel instead of stacking sequentially (this
  // used to be ~46s worst-case: accounts 6s -> RH health 4s -> portfolio 8s -> quotes 6s ->
  // benchmark 4s -> macro 6s -> signals 4s -> history 4s -> news 4s, each awaited before the next
  // began). Two genuine data dependencies remain sequential and are kept as one chain below: (1)
  // the broker chain (accounts -> portfolio/positions/orders -> quotes), because accountNumber can
  // fall back to a discovered live account when policy.accountNumber is unset, and quotes need the
  // resolved positions; (2) the SPY benchmark, computed further down because it needs the
  // performance summary built from quotes. Everything else — Robinhood MCP health and the whole
  // macro board (macro/signals/history/news) — has no dependency on the broker chain or on each
  // other, so all of it is raced against the chain with one Promise.all.
  const brokerChainPromise: Promise<{
    accounts: BrokerageAccount[];
    liveAccounts: BrokerageAccount[];
    brokerAccountReadError?: string;
    options: OptionPosition[];
    accountNumber?: string;
    portfolio?: Portfolio;
    positions: EquityPosition[];
    orders: EquityOrder[];
    portfolioReadError?: string;
    currentPrices: Record<string, number>;
    priceDelay?: { label: "15-min delayed"; asOf: string };
  }> = (async () => {
    let brokerAccountReadError: string | undefined;
    const handleAccountsReadFailure = (message: string) => {
      brokerAccountReadError = message;
      console.warn("Failed to fetch accounts:", message);
      recordRecoverableIssue({
        source: "broker",
        operation: "dashboard.getAccounts",
        severity: "error",
        message,
        fallback: "Using stored connected-account rows so configured accounts remain visible.",
        userId,
        connectedAccountId: policy.connectedAccountId,
        broker: policy.activeBroker,
        accountNumber: policy.accountNumber
      });
    };

    const accountsPromise = (async () => {
      if (!gateway) return [];
      const accountsWait = snapshotSectionWaitMs(snapshotStartedAt);
      if (accountsWait <= 0) {
        timedOutSections.push("gateway.getAccounts");
        handleAccountsReadFailure("Skipped gateway.getAccounts because the snapshot budget was already spent.");
        return [];
      }
      try {
        // One 12s wait, not the 16s+8s broker retry.  That retry is right for health probes.
        // Here it stacked past the iOS 30s snapshot attempt.
        return await withDeadline(
          gateway.getAccounts(),
          accountsWait,
          () => {
            handleAccountsReadFailure(`Timed out waiting for gateway.getAccounts after ${accountsWait}ms.`);
            return [];
          },
          "gateway.getAccounts",
          timedOutSections
        );
      } catch (error) {
        handleAccountsReadFailure(messageFromUnknownError(error));
        return [];
      }
    })();

    let portfolioReadError: string | undefined;
    const handlePortfolioReadFailure = (accountNumber: string, message: string) => {
      portfolioReadError = message;
      console.warn("Failed to fetch portfolio:", message);
      recordRecoverableIssue({
        source: "broker",
        operation: "dashboard.getPortfolioBundle",
        severity: "error",
        message,
        fallback: "Dashboard snapshot continues without live portfolio, positions, options, and orders.",
        userId,
        connectedAccountId: policy.connectedAccountId,
        broker: policy.activeBroker,
        accountNumber
      });
    };

    const portfolioChainPromise = (async () => {
      let targetAccountNumber = policy.accountNumber;
      if (!targetAccountNumber) {
        const rawAccounts = await accountsPromise;
        const liveAccountNumbers = new Set(rawAccounts.map((account) => account.accountNumber));
        const tempAccounts = rawAccounts.slice();
        for (const connected of connectedAccounts) {
          if (!connected.accountNumber || liveAccountNumbers.has(connected.accountNumber)) continue;
          tempAccounts.push({
            accountNumber: connected.accountNumber,
            label: connected.label,
            agenticAllowed: connectedAccountAgenticFallback(connected),
            capabilities: connected.capabilities
          });
        }
        targetAccountNumber = tempAccounts.find((account) => account.agenticAllowed)?.accountNumber;
      }

      let portfolio: Portfolio | undefined;
      let positions: EquityPosition[] = [];
      let options: OptionPosition[] = [];
      let orders: EquityOrder[] = [];
      let currentPrices: Record<string, number> = {};
      let priceDelay: { label: "15-min delayed"; asOf: string } | undefined;

      if (targetAccountNumber && gateway) {
        // Options depend only on the account number, so fetch them concurrently with the
        // portfolio bundle.  Chaining them after it stacked a second 16s deadline onto the
        // bundle's 24s worst case, which is what pushed slow-broker loads past the iOS
        // app's single 30s snapshot attempt (docs/rollouts/2026-08-12-load-screens-and-lato.md
        // filed this parallelisation as the follow-up).
        let optionsPromise: Promise<OptionPosition[]> = Promise.resolve([]);
        const optionsWait = snapshotSectionWaitMs(snapshotStartedAt);
        if (gateway.getOptionPositions) {
          if (optionsWait <= 0) {
            timedOutSections.push("gateway.getOptionPositions");
          } else {
            try {
              optionsPromise = withDeadline<OptionPosition[]>(
                gateway.getOptionPositions(targetAccountNumber),
                optionsWait,
                () => [],
                "gateway.getOptionPositions",
                timedOutSections
              ).catch((err) => {
                console.warn("[Dashboard] options positions unavailable (non-fatal):", err);
                return [];
              });
            } catch (err) {
              console.warn("[Dashboard] options positions unavailable (non-fatal):", err);
            }
          }
        }
        const bundleWait = snapshotSectionWaitMs(snapshotStartedAt);
        if (bundleWait <= 0) {
          timedOutSections.push("portfolio/positions/orders");
          handlePortfolioReadFailure(targetAccountNumber, "Skipped portfolio bundle because the snapshot budget was already spent.");
        } else {
          try {
            [portfolio, positions, orders] = await withDeadline<[Portfolio | undefined, EquityPosition[], EquityOrder[]]>(
              Promise.all([
                gateway.getPortfolio(targetAccountNumber),
                gateway.getEquityPositions(targetAccountNumber),
                gateway.getEquityOrders(targetAccountNumber)
              ]),
              bundleWait,
              () => {
                handlePortfolioReadFailure(targetAccountNumber, `Timed out waiting for portfolio, positions, and orders after ${bundleWait}ms.`);
                return [undefined, [], []];
              },
              "portfolio/positions/orders",
              timedOutSections
            );
          } catch (error) {
            handlePortfolioReadFailure(targetAccountNumber, messageFromUnknownError(error));
          }
        }

        options = await optionsPromise;
        if (options.length > 0) {
          checkAndDispatchOptionAlerts(userId, policy.connectedAccountId || "", targetAccountNumber, options, gateway).catch((err) =>
            console.warn("[OptionAlerts] failed:", err)
          );
        }

        if (portfolio) {
          const priceSymbols = Array.from(new Set(positions.map((p) => normalizeSymbol(p.symbol))));
          const quoteWait = snapshotSectionWaitMs(snapshotStartedAt);
          let quotes: Record<string, BrokerQuote> = {};
          if (priceSymbols.length > 0) {
            if (quoteWait <= 0) {
              timedOutSections.push("gateway.getEquityQuotes");
            } else {
              quotes = await withDeadline(
                gateway.getEquityQuotes(targetAccountNumber, priceSymbols),
                quoteWait,
                () => ({}),
                "gateway.getEquityQuotes",
                timedOutSections
              );
            }
          }
          // Tradier paper (~15m delayed) can return successful two-sided quotes that are
          // not yet stamped venuePriceAuthoritative. Preserve them as the execution-venue
          // tape BEFORE the freshness filter / skipActiveBroker cascade so Alpaca/Yahoo
          // cannot replace prices the paper OMS cannot fill (Codex P2 review).
          const venueMode = resolveVenueQuoteMode(policy, userId);
          if (venueMode === "venue_delayed") {
            const ingestAt = new Date().toISOString();
            for (const s of priceSymbols) {
              const q = quotes[s];
              if (q && typeof q.price === "number" && q.price > 0 && !q.venuePriceAuthoritative) {
                quotes[s] = {
                  ...q,
                  venuePriceAuthoritative: true,
                  fetchedAt: q.fetchedAt ?? ingestAt
                };
              }
            }
          }
          // A stale broker quote (e.g. a positive "session-close" fill) is not a usable
          // price — fall back to the cascade instead of sizing at yesterday's close.
          const maxAgeMs = cascadeFreshMaxAgeMs(policy.maxQuoteAgeSec);
          const nowMs = Date.now();
          const missingPriceSymbols = priceSymbols.filter((s) => {
            const q = quotes[s];
            return !q || typeof q.price !== "number" || q.price <= 0 || !isQuoteFresh(q, nowMs, maxAgeMs);
          });
          // Tradier paper and live keep the Tradier quote.  The cascade must
          // not replace it with Alpaca or Yahoo.
          if (venueMode === "realtime" && missingPriceSymbols.length > 0) {
            try {
              // skipActiveBroker: direct gateway already attempted. Delayed-venue successes
              // were stamped above and are not in missingPriceSymbols, so this skip cannot
              // strip the paper OMS tape (Codex P1 + P2).
              const cascadeWait = snapshotSectionWaitMs(snapshotStartedAt);
              let fallbackQuotes: Record<string, BrokerQuote> = {};
              if (cascadeWait <= 0) {
                timedOutSections.push("fetchFreshQuotesCascade");
              } else {
                fallbackQuotes = await withDeadline<Record<string, BrokerQuote>>(
                  fetchFreshQuotesCascade(missingPriceSymbols, userId, targetAccountNumber, undefined, {
                    skipActiveBroker: true
                  }),
                  cascadeWait,
                  () => ({}),
                  "fetchFreshQuotesCascade",
                  timedOutSections
                );
              }
              for (const s of missingPriceSymbols) {
                if (fallbackQuotes[s] && typeof fallbackQuotes[s].price === "number" && fallbackQuotes[s].price > 0) {
                  quotes[s] = fallbackQuotes[s];
                }
              }
            } catch (err) {
              console.warn("[dashboard] fetchFreshQuotesCascade fallback error:", err);
            }
          }
          if (isAlpacaPaperAccount(activeAccount)) {
            const paperPolicy = paperDelayedPricePolicy(activeAccount, snapshotStartedAt);
            quotes = alignBrokerQuoteRecord(quotes, paperPolicy);
            if (paperPolicy.asOf) {
              priceDelay = { label: paperPolicy.label, asOf: paperPolicy.asOf };
            }
          }
          currentPrices = Object.fromEntries(
            Object.values(quotes)
              .filter((quote) => typeof quote.price === "number" && quote.price > 0)
              .map((quote) => [normalizeSymbol(quote.symbol), quote.price as number] as const)
          );
          // A symbol the delayed venue tape did not price stays MISSING.  Filling
          // it from position.marketValue would show a derived cost basis as if it
          // were a live quote (applyPositionPriceFallback).
          currentPrices = applyPositionPriceFallback(currentPrices, positions, venueMode);
          if (priceDelay) {
            positions = positions.map((position) => {
              const delayed = currentPrices[normalizeSymbol(position.symbol)];
              if (delayed === undefined || !Number.isFinite(position.quantity) || position.quantity === 0) return position;
              return { ...position, marketValue: Math.round(delayed * position.quantity * 100) / 100 };
            });
          }
        }
      }

      // Attach WHY each working order is resting (protective stop, bracket leg, app-tracked
      // entry/exit, external, ...) so the console Orders screen can show more than a bare
      // "open order" — src/lib/order-role-context.ts. No-ops (returns orders unchanged) when there's no
      // resolved account number to scope the underlying tracking-table reads to.
      const rolesAttachedOrders = attachOrderRoles(orders, userId, targetAccountNumber ?? "");
      return { accountNumber: targetAccountNumber, portfolio, positions, options, orders: rolesAttachedOrders, currentPrices, priceDelay };
    })();

    const [rawAccounts, portfolioData] = await Promise.all([accountsPromise, portfolioChainPromise]);

    const liveAccounts = rawAccounts.slice();
    const accounts = rawAccounts.slice();
    const liveAccountNumbers = new Set(liveAccounts.map((account) => account.accountNumber));
    let storedBackfillCount = 0;
    let selectedAccountWasBackfilled = false;
    for (const connected of connectedAccounts) {
      if (!connected.accountNumber || liveAccountNumbers.has(connected.accountNumber)) continue;
      storedBackfillCount += 1;
      if (connected.id === policy.connectedAccountId || connected.accountNumber === policy.accountNumber) {
        selectedAccountWasBackfilled = true;
      }
      accounts.push({
        accountNumber: connected.accountNumber,
        label: connected.label,
        agenticAllowed: connectedAccountAgenticFallback(connected),
        capabilities: connected.capabilities
      });
    }
    if (storedBackfillCount > 0 && (brokerAccountReadError || selectedAccountWasBackfilled)) {
      recordRecoverableIssue({
        source: "broker",
        operation: "dashboard.connectedAccountBackfill",
        message: brokerAccountReadError
          ? "Live broker account enumeration failed, so the dashboard used stored connected-account metadata."
          : "Live broker account enumeration did not include the selected account.",
        fallback: "Stored connected-account rows were added to the dashboard snapshot.",
        userId,
        connectedAccountId: policy.connectedAccountId,
        broker: policy.activeBroker,
        accountNumber: policy.accountNumber,
        details: { backfilledAccounts: storedBackfillCount, brokerAccountReadFailed: Boolean(brokerAccountReadError), selectedAccountWasBackfilled }
      });
    }

    return { accounts, liveAccounts, brokerAccountReadError, accountNumber: portfolioData.accountNumber, portfolio: portfolioData.portfolio, positions: portfolioData.positions, options: portfolioData.options, orders: portfolioData.orders, portfolioReadError, currentPrices: portfolioData.currentPrices, priceDelay: portfolioData.priceDelay };
  })();

  const robinhoodMcpHealthPromise: Promise<RobinhoodMcpHealth | undefined> =
    (activeAccount?.broker ?? policy.activeBroker) === "robinhood"
      ? (() => {
          const robinhoodMcpHealthFallback = (error: unknown): RobinhoodMcpHealth => ({
            adapter: "mcp",
            ok: false,
            configured: false,
            authenticated: false,
            protocolVersion: "",
            transport: "http+sse",
            tools: [],
            checkedAt: new Date().toISOString(),
            error: messageFromUnknownError(error)
          });
          return withDeadline(
            getRobinhoodMcpHealth(userId).catch(robinhoodMcpHealthFallback),
            4000,
            () => robinhoodMcpHealthFallback(new Error("Timed out waiting for Robinhood MCP health check after 4000ms.")),
            "getRobinhoodMcpHealth",
            timedOutSections
          );
        })()
      : Promise.resolve(undefined);

  // Macro & market-regime board for the Macro tab (FRED macro + derived metrics + free
  // market-wide signals). Caches keep this cheap; failures degrade to defaults / omitted. None of
  // these four depend on the broker chain above, so they're kicked off here and raced alongside it.
  const macroDataPromise = withDeadline(fetchMacroData(userId), 6000, () => BLANK_MACRO_FALLBACK, "fetchMacroData", timedOutSections);
  const macroSignalsPromise = withDeadline(
    getMarketSignals(userId).catch((): MarketSignals => ({})),
    4000,
    (): MarketSignals => ({}),
    "getMarketSignals",
    timedOutSections
  );
  const macroHistoryPromise = withDeadline(
    fetchMacroHistory(Date.now(), userId).catch(() => ({} as Record<string, number[]>)),
    4000,
    () => ({} as Record<string, number[]>),
    "fetchMacroHistory",
    timedOutSections
  );
  const macroNewsPromise = withDeadline(fetchMassiveNews(8, userId).catch(() => []), 4000, () => [], "fetchMassiveNews", timedOutSections);

  const [brokerChain, robinhoodMcpHealth, macro, signals, history, news] = await Promise.all([
    brokerChainPromise,
    robinhoodMcpHealthPromise,
    macroDataPromise,
    macroSignalsPromise,
    macroHistoryPromise,
    macroNewsPromise
  ]);

  const {
    accounts,
    liveAccounts,
    brokerAccountReadError,
    accountNumber,
    portfolio,
    positions,
    options,
    orders,
    portfolioReadError,
    currentPrices,
    priceDelay
  } = brokerChain;

  const accountReadiness = accountReadinessForSnapshot({
    policy,
    activeAccount,
    liveAccounts,
    brokerAccountReadError,
    portfolioReadError,
    robinhoodMcpHealth
  });

  const dailyStats = accountNumber
    ? dailyExecutionStats(accountNumber, new Date(), userId)
    : { orderCount: 0, openingOrderCount: 0, notional: 0 };

  // Fetch live + paper fills ONCE per request (each is a whole-ledger SELECT + JSON.parse)
  // and thread the parsed arrays into every downstream consumer — performance summary, scorecards,
  // tax, and the unified feed — instead of each re-issuing its own query.
  // C2: also run FIFO P&L ONCE per fill source and thread closed/open lots into scorecards/tax
  // so we do not re-walk the ledger 4–5× per snapshot.
  // Unbounded on purpose: these arrays feed FIFO lot replay, which needs the COMPLETE ledger —
  // see listFillEvents in db-fills.ts. Any display window is taken from the tail downstream.
  const liveFills: FillEvent[] = accountNumber ? listFillEvents(accountNumber, "live", undefined, userId) : [];
  const paperFills: FillEvent[] = accountNumber ? listFillEvents(accountNumber, "paper", undefined, userId) : [];
  const prefetchedFills: PrefetchedFills = { liveFills, paperFills };
  const prefetchedPnl: PrefetchedPnl | undefined = accountNumber
    ? {
        live: calculatePnl(liveFills, currentPrices),
        paper: calculatePnl(paperFills, currentPrices)
      }
    : undefined;

  // currentPrices (broker quotes for held symbols, falling back to the live position's mark) was
  // already computed inside the broker chain above, in parallel with the independent groups.
  const displayPortfolio = portfolio;
  const displayPositions = positions;

  const pendingProposals = accountNumber ? listPendingProposals(accountNumber, userId) : [];
  const recentProposals = accountNumber ? listRecentProposals(accountNumber, 100, userId) : [];
  const performance = accountNumber
    ? getPerformanceSummary(accountNumber, currentPrices, userId, prefetchedFills, prefetchedPnl)
    : undefined;
  const executionState = deriveExecutionState(policy, activeAccount);
  const scorecardSource = fillSourceForExecutionMode(executionState);
  // SPY-benchmark scoreboard for the active execution mode's equity curve. Best-effort: a SPY fetch
  // failure or sparse history simply leaves performance.benchmark undefined (UI shows "—").
  if (performance) {
    const curve = scorecardSource === "live" ? performance.liveEquityCurve : performance.paperEquityCurve;
    // Daily last-snapshot curve so vs-S&P covers the life of the account (newest-100
    // snapshots used to shrink the window to ~1–2 weeks on a busy scheduler). Fall back
    // to the short curve when we do not yet have two distinct days.
    const dailySnapshots = accountNumber
      ? listDailyPortfolioSnapshots(accountNumber, scorecardSource, userId)
      : [];
    const dailyCurve = dailySnapshots.map((snapshot) => ({
      timestamp: snapshot.createdAt,
      equity: snapshot.equity,
      source: scorecardSource,
      cash: snapshot.cash,
      positionsValue: snapshot.positionsValue,
      // Preserve own-run alignment and the request's lower bound, without
      // pretending either timestamp identifies exact broker cash capture.
      runId: snapshot.runId,
      runStartedAt: snapshot.runStartedAt,
      cashRequestStartedAt: snapshot.cashRequestStartedAt
    }));
    let curveForBenchmark = dailyCurve.length >= 2 ? dailyCurve : curve;
    // Broker-history fallback: local snapshots are only written by strategy runs, so an
    // account whose runs are failing (or that was connected recently) has <2 local days
    // and the vs-S&P card silently vanished — Alpaca Paper hit exactly this while the
    // Tradier Sandbox account, with healthy runs, kept its card. Alpaca reports its own
    // EOD equity history; use it (deadline-guarded, only on this cold path) so the
    // app-computed comparison has the same input quality for every Alpaca account.
    // Count days the way the benchmark groups them (Central trading day via isoDate), so two
    // snapshots on different UTC dates but the same Central day don't skip the fallback.
    const localBenchmarkDays = new Set(curveForBenchmark.map((p) => isoDate(p.timestamp) ?? p.timestamp.slice(0, 10))).size;
    if (localBenchmarkDays < 2 && activeAccount?.broker === "alpaca" && accountNumber) {
      const historyWait = snapshotSectionWaitMs(snapshotStartedAt, 4_000);
      if (historyWait <= 0) {
        timedOutSections.push("fetchAlpacaDailyEquityHistory");
      } else {
        const brokerHistory = await withDeadline(
          readBrokerEquityHistoryCached(userId, activeAccount.id),
          historyWait,
          () => undefined,
          "fetchAlpacaDailyEquityHistory",
          timedOutSections
        );
        if (brokerHistory && brokerHistory.length >= 2) {
          curveForBenchmark = brokerHistory.map((point) => ({
            timestamp: `${point.day}T16:00:00Z`,
            equity: point.equity,
            source: scorecardSource,
            brokerHistory: true
          }));
        }
      }
    }
    // Tip the curve with the live portfolio so "all time" includes now (snapshots only land on
    // strategy runs; without this tip a quiet cash account can look like stale mid-history alpha).
    const tippedCurve =
      displayPortfolio && Number.isFinite(displayPortfolio.totalMarketValue) && displayPortfolio.totalMarketValue > 0
        ? [
            ...curveForBenchmark,
            {
              timestamp: new Date().toISOString(),
              equity: displayPortfolio.totalMarketValue,
              source: scorecardSource,
              cash: displayPortfolio.cash,
              cashRequestStartedAt: displayPortfolio.cashRequestStartedAt,
              positionsValue: displayPortfolio.equityMarketValue
            }
          ]
        : curveForBenchmark;
    // Same-source fills let the benchmark infer deposits/withdrawals (cash delta minus trade
    // cash) so the account return line is time-weighted instead of counting transfers as P&L.
    const benchmarkFills = scorecardSource === "live" ? liveFills : paperFills;
    const activityWait = snapshotSectionWaitMs(snapshotStartedAt, 4_000);
    let brokerActivities: Awaited<ReturnType<typeof fetchAlpacaNonTradeActivities>>["activities"] = [];
    let brokerLedgerComplete = false;
    if (activeAccount?.broker === "alpaca") {
      if (activityWait <= 0) {
        timedOutSections.push("fetchAlpacaNonTradeActivities");
      } else {
        const ledger = await withDeadline<Awaited<ReturnType<typeof fetchAlpacaNonTradeActivities>> | null>(
          // category=non_trade_activity, classified client-side in broker-cash-flows: a server-side
          // activity_types filter once carried a non-Alpaca code ("DIVTX") and could not name every
          // IRA cash type (2026-09-24).  Same fallback-aware reader as the drawdown HWM and the ops
          // routes, so a rejected `category` degrades to the documented type list, not to [].
          fetchAlpacaNonTradeActivities(userId, { connectedAccountId: activeAccount.id }),
          activityWait,
          () => null,
          "fetchAlpacaNonTradeActivities",
          timedOutSections
        );
        brokerActivities = ledger?.activities ?? [];
        brokerLedgerComplete = isVerifiedEmptyAlpacaPaperLedger(
          ledger, activeAccount.environment === "paper" && scorecardSource === "paper"
        );
      }
    }
    // Tradier: its own history is the transfer ledger (read-only). Only a complete, non-empty read
    // makes the ledger authoritative; any failure leaves the existing no-guessing behavior.
    if (activeAccount?.broker === "tradier") {
      if (activityWait <= 0) {
        timedOutSections.push("fetchTradierTransferLedger");
      } else {
        const ledger = await withDeadline(
          fetchTradierTransferLedger(userId, activeAccount.id),
          activityWait,
          () => ({ ok: false, activities: [] as typeof brokerActivities }),
          "fetchTradierTransferLedger",
          timedOutSections
        );
        if (ledger.ok) {
          brokerActivities = ledger.activities;
          brokerLedgerComplete = true;
        }
      }
    }
    const todayKey = centralTradingDayKey(new Date());
    // Reported movements or a verified complete ledger are authoritative for today's flow.
    // A partial read with only non-transfer rows still cannot prove zero.
    if (brokerLedgerComplete || brokerActivities.some(isBrokerTransferActivity)) {
      performance.dayPnlHints = {
        todayBrokerFlow: brokerFlowOnDay(brokerActivities, todayKey),
        cashFlowSource: "broker"
      };
    } else {
      // No broker transfer ledger: the console's day-P&L falls back to equity/fill inference,
      // and PerformanceSummary.fills is display-truncated to the newest 100 fills — a ledger
      // that outgrew the tail would drop fills the inference needs and mint a phantom transfer.
      // Compute the inferred flow HERE, where the full per-mode ledger is already prefetched
      // (listFillEvents with no limit argument = the unbounded per-account, per-source ledger),
      // and ship it as a self-describing hint (day key, baseline, portfolio inputs) so a stale
      // or mismatched consumer provably ignores it. Best-effort: any failure leaves the hint
      // absent and the console keeps its tail-bounded fallback — never a broken snapshot.
      try {
        const todayInferredFlow = computeDayPnlInferredHint({
          liveCurve: performance.liveEquityCurve,
          paperCurve: performance.paperEquityCurve,
          liveFills,
          paperFills,
          mode: scorecardSource,
          portfolio: displayPortfolio
        });
        if (todayInferredFlow) performance.dayPnlHints = { todayInferredFlow };
      } catch {
        // absent hint -> console fallback; do not fail the snapshot over a display hint
      }
    }
    const benchmarkWait = snapshotSectionWaitMs(snapshotStartedAt, 4_000);
    let benchmarkResult: SpyBenchmarkResult = {
      comparison: null,
      unavailable: { reason: "fetch-failed", detail: "skipped; snapshot budget spent" }
    };
    if (benchmarkWait <= 0) {
      timedOutSections.push("computeSpyBenchmark");
    } else {
      benchmarkResult = await withDeadline<SpyBenchmarkResult>(
        computeSpyBenchmarkDetailed(tippedCurve, userId, Date.now(), benchmarkFills, brokerActivities, { brokerLedgerComplete }).catch((error) => ({
          comparison: null,
          unavailable: { reason: "fetch-failed" as const, detail: messageFromUnknownError(error).slice(0, 200) }
        })),
        benchmarkWait,
        () => ({ comparison: null, unavailable: { reason: "fetch-failed" as const, detail: `timed out after ${benchmarkWait}ms` } }),
        "computeSpyBenchmark",
        timedOutSections
      );
    }
    // Ops visibility (token-gated /api/ops/snapshot): the last result per account, names and numbers only.
    recordBenchmarkState(activeAccount?.id ?? policy.connectedAccountId, {
      status: benchmarkResult.comparison ? "ok" : "unavailable",
      reason: benchmarkResult.unavailable?.reason ?? null,
      detail: benchmarkResult.unavailable?.detail?.slice(0, 200) ?? null,
      cashFlowSource: benchmarkResult.comparison?.cashFlowSource ?? null,
      brokerLedgerComplete,
      benchmarkSymbol: benchmarkResult.comparison?.benchmarkSymbol ?? "SPY",
      startDate: benchmarkResult.comparison?.startDate ?? null,
      endDate: benchmarkResult.comparison?.endDate ?? null,
      accountReturnPct: benchmarkResult.comparison?.accountReturnPct ?? null,
      benchmarkReturnPct: benchmarkResult.comparison?.benchmarkReturnPct ?? null,
      excessReturnPct: benchmarkResult.comparison?.excessReturnPct ?? null,
      timedOutSections: timedOutSections.filter((name) => name === "computeSpyBenchmark" || name === "fetchTradierTransferLedger")
    });
    if (benchmarkResult.comparison) {
      performance.benchmark = benchmarkResult.comparison;
      // #2557: an inferred transfer failed the equity-delta sanity bound — it was shown but
      // excluded from TWR. One advisory audit (rate-limited) so the owner can confirm/correct.
      const unverified = benchmarkResult.comparison.unverifiedFlows;
      if (unverified && unverified.length > 0) {
        auditAdvisoryRateLimited(
          "benchmark_flow_unverified",
          {
            benchmarkSymbol: benchmarkResult.comparison.benchmarkSymbol,
            windowStart: benchmarkResult.comparison.startDate,
            windowEnd: benchmarkResult.comparison.endDate,
            flows: unverified,
            note: "Inferred transfer(s) larger than the sanity bound vs their sub-period equity delta; shown as 'inferred — unverified' and excluded from TWR neutralization."
          },
          userId,
          policy.connectedAccountId
        );
      }
    } else if (benchmarkResult.unavailable) {
      const { reason, detail } = benchmarkResult.unavailable;
      // Feed failures get a first-class "benchmark unavailable" state + one advisory audit;
      // young-account insufficiency keeps the quiet "not computable yet" copy (no audit).
      if (reason === "insufficient-history" || reason === "insufficient-overlap" || reason === "snapshot-timing-unknown") {
        // Name it instead of leaving the card silently absent (the Alpaca Paper
        // symptom: no explanation anywhere). No audit — this is a young/cold
        // account, not an outage.
        performance.benchmarkUnavailable = benchmarkResult.unavailable;
      }
      if (reason === "fetch-failed" || reason === "no-bars" || reason === "stale-series") {
        performance.benchmarkUnavailable = benchmarkResult.unavailable;
        auditAdvisoryRateLimited(
          "benchmark_unavailable",
          { benchmarkSymbol: "SPY", reason, detail },
          userId,
          policy.connectedAccountId
        );
      }
      if (reason === "snapshot-timing-unknown") {
        // Own kind: the advisory window is per kind, so this row must not suppress a later feed
        // failure row (and the reverse).  The card itself is set in the branch above.
        auditAdvisoryRateLimited(
          "benchmark_timing_unknown",
          { benchmarkSymbol: "SPY", reason, detail },
          userId,
          policy.connectedAccountId
        );
      }
    }
  }
  const thesisScorecard = accountNumber
    ? getThesisScorecard(accountNumber, scorecardSource, currentPrices, userId, prefetchedFills, prefetchedPnl)
    : [];
  const regimeScorecard = accountNumber
    ? getRegimeScorecard(accountNumber, scorecardSource, currentPrices, userId, prefetchedFills, prefetchedPnl)
    : [];
  const redTeamEfficacy = accountNumber ? getDashboardRedTeamEfficacy(userId, policy.connectedAccountId) : undefined;
  // #2548: live broker book for lot-ledger reconciliation. Only when the positions read succeeded
  // (portfolio present, no read error) — a failed read must not flag every open lot as an orphan.
  // Position quantities are signed (shorts negative), matching OpenLot.quantity.
  let livePositionsBySymbol: Record<string, number> | undefined;
  if (portfolio && !portfolioReadError) {
    livePositionsBySymbol = {};
    for (const position of positions) {
      const symbol = normalizeSymbol(position.symbol);
      livePositionsBySymbol[symbol] = (livePositionsBySymbol[symbol] ?? 0) + position.quantity;
    }
  }
  const tax = accountNumber
    ? getTaxSummary(
        accountNumber,
        scorecardSource,
        currentPrices,
        overlayAccountTaxationType(policy.taxSettings, activeAccount?.taxationType),
        new Date(),
        userId,
        prefetchedFills,
        prefetchedPnl,
        livePositionsBySymbol
      )
    : undefined;
  const profiles = listStrategyProfiles(userId);
  const activeProfile = getActiveStrategyProfile(userId);
  // Lazy auto-ack sweep: clears alerts whose condition is provably resolved (a pending_approval
  // whose proposal left "proposed", or a run_failed whose account has since run successfully)
  // before the snapshot's Attention count is computed. Cheap, bounded, idempotent — see
  // sweepAutoAcknowledgeNotifications in db-notifications.ts.
  sweepAutoAcknowledgeNotifications(userId);
  const notifications = listNotificationEvents(userId, 100);
  const latestRunAudit = (policy.connectedAccountId
    ? latestAuditByKind("strategy_run", userId, policy.connectedAccountId)
    : undefined) ?? latestAuditByKind("strategy_run", userId);
  const latestStrategyRun = latestRunAudit
    ? ({ ...(latestRunAudit.payload as StrategyDecisionLike), createdAt: latestRunAudit.createdAt } satisfies StrategyDecisionLike)
    : undefined;

  // ST-4641: the standalone `market_scan` tape lives in the durable `market_scan_latest` row
  // (one per user+scope); the `market_scan` audit row now stores only a bounded summary, so it
  // can no longer be the source of the console's last-good scan.  The shared reader keeps the
  // legacy pre-ST-4641 audit fallback (and backfills it into the table once), so the console
  // behaves exactly like the freshness lane and /api/scan across the deploy boundary.
  const latestMarketScan = latestPersistedMarketScan(userId, policy.connectedAccountId);
  const standaloneScanRaw = latestMarketScan
    ? { ...latestMarketScan.scan, createdAt: latestMarketScan.entry.createdAt }
    : undefined;
  // Abort/empty 200s (d0359642: 505 scanned, 0 quotes) must not replace last-good.
  const standaloneScan = standaloneScanRaw && !isUnusableEmptyMarketScan(standaloneScanRaw)
    ? standaloneScanRaw
    : undefined;

  const runScanRaw = latestStrategyRun?.marketScan
    ? { ...(latestStrategyRun.marketScan as MarketScan), createdAt: latestStrategyRun.createdAt }
    : undefined;
  const runScan = runScanRaw && !isUnusableEmptyMarketScan(runScanRaw) ? runScanRaw : undefined;

  let newestScan = runScan;
  if (standaloneScan) {
    if (!newestScan || new Date(standaloneScan.createdAt).getTime() > new Date(newestScan.createdAt).getTime()) {
      newestScan = standaloneScan;
    }
  }
  // Audit payloads are not always a complete MarketScan (older rows, compact prompt shapes, or
  // partial strategy_run marketScan objects). Normalize so console consumers never see a truthy
  // scan whose topCandidates is undefined — that used to white-screen /console on .slice.
  if (newestScan) {
    newestScan = {
      ...newestScan,
      topCandidates: Array.isArray(newestScan.topCandidates) ? newestScan.topCandidates : [],
      warnings: Array.isArray(newestScan.warnings) ? newestScan.warnings : [],
      sectorBySymbol:
        newestScan.sectorBySymbol && typeof newestScan.sectorBySymbol === "object" ? newestScan.sectorBySymbol : {},
      quotesBySymbol:
        newestScan.quotesBySymbol && typeof newestScan.quotesBySymbol === "object" ? newestScan.quotesBySymbol : {}
    } as typeof newestScan & MarketScan;
  }
  // Decision cases stay ACCOUNT-SCOPED: they drive the active account's Live thesis,
  // Autonomous action rows, and coach form (primaryDecision = decisions[0]), which must
  // reflect the account whose portfolio/capital is shown — not another account's latest trade.
  const socraticDecisions = listSocraticDecisionCases(userId, {
    limit: 50,
    ...(policy.connectedAccountId ? { connectedAccountId: policy.connectedAccountId } : {})
  });
  // Framework/"learning" proposals ARE read GLOBAL across the user's accounts: they are
  // generalizable strategy improvements (and the batched reviewer is cross-account), so the
  // review panel shows the whole backlog. Provenance is preserved via `connectedAccountId`.
  // This also matches the decision-detail page, which already fetched proposals user-wide.
  const socraticFrameworkProposals = listSocraticFrameworkProposals(userId, { limit: 25 });
  const audit = listActivityAudit(userId, policy.connectedAccountId);

  // The decisions window is no longer an implicit "newest 100 of everything", so bound advisory
  // chips explicitly: an old veto or anomaly must not render as a fresh "sent" notification.
  const advisoryCutoffMs = Date.now() - ADVISORY_NOTIFICATION_WINDOW_MS;
  const advisoryAudits = audit
    .filter((e) => Date.parse(e.createdAt) >= advisoryCutoffMs)
    .filter((e) =>
      [
        "deterministic_bear_veto",
        "red_team_veto_override_requested",
        "red_team_veto_overridden",
        "prompt_injection_suspected",
        "evidence_age_anomaly"
      ].includes(e.kind)
    )
    .map((e) => ({
      id: e.id,
      createdAt: e.createdAt,
      type: e.kind as NotificationEventType,
      title: e.kind,
      status: "sent" as const,
      payload: e.payload,
      connectedAccountId: e.connectedAccountId
    } satisfies NotificationEvent));

  const combinedNotifications = [...notifications, ...advisoryAudits]
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, 100);

  // Unified fills for the feed: merge the pre-fetched live + paper arrays and keep the
  // NEWEST 500 (the dashboard surfaces recent activity; the old `slice(0,500)` after an ASC
  // sort silently dropped any fill past the cap). Feed consumers are expected to display
  // these in chronological order downstream.
  const unifiedFills: FillEvent[] = accountNumber
    ? [...liveFills, ...paperFills]
        .sort((a, b) => b.filledAt.localeCompare(a.filledAt))
        .slice(0, 500)
        .sort((a, b) => a.filledAt.localeCompare(b.filledAt))
    : [];

  // Batch every proposal point-query the audit/unified-feed builders would otherwise issue one-by-one:
  // collect all distinct proposalIds referenced by audit rows, fills, and notifications, run ONE
  // `WHERE id IN (...)` query, and back a Map-keyed closure with it (with a memoized single-row
  // fallback for any id not pre-collected, so output is identical to the old per-row getProposal).
  const referencedProposalIds = new Set<string>();
  const addProposalId = (value: unknown) => {
    if (typeof value === "string" && value) referencedProposalIds.add(value);
  };
  const asRec = (value: unknown): Record<string, unknown> =>
    value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  for (const event of audit) {
    const payload = asRec(event.payload);
    const nested = asRec(payload.payload);
    addProposalId(payload.proposalId);
    addProposalId(nested.proposalId);
    addProposalId(asRec(nested.proposal).id);
    addProposalId(asRec(nested.proposal).proposalId);
    addProposalId(asRec(nested.fill).proposalId);
  }
  for (const fill of unifiedFills) addProposalId(fill.proposalId);
  for (const notification of combinedNotifications) {
    const payload = asRec(notification.payload);
    addProposalId(payload.proposalId);
    addProposalId(asRec(payload.fill).proposalId);
    addProposalId(asRec(payload.proposal).id);
    addProposalId(asRec(payload.proposal).proposalId);
  }
  const proposalsById = getProposalsByIds([...referencedProposalIds], userId);
  const proposalFallbackCache = new Map<string, { proposal: TradeProposal } | undefined>();
  const getProposalById = (proposalId: string): { proposal: TradeProposal } | undefined => {
    const batched = proposalsById.get(proposalId);
    if (batched) return { proposal: batched.proposal };
    if (proposalFallbackCache.has(proposalId)) return proposalFallbackCache.get(proposalId);
    const single = getProposalsByIds([proposalId], userId).get(proposalId);
    const resolved = single ? { proposal: single.proposal } : undefined;
    proposalFallbackCache.set(proposalId, resolved);
    return resolved;
  };

  // Session + trade-date fields on the DISPLAY fill rows (performance.fills feeds both the
  // console's fills tab and the phone's fill receipts).  The ledger stores neither: the
  // placement-time session comes from the fill's linked proposal, and the broker trade date
  // is derived from filledAt under the 23/5 rollover (src/lib/fill-session-fields.ts).
  // The FIFO/P&L math above reads the UNenriched prefetched rows; only the display tail is
  // rewritten here.
  if (performance) {
    performance.fills = performance.fills.map((fill) =>
      enrichSnapshotFillRow(fill, fill.proposalId ? getProposalById(fill.proposalId)?.proposal : undefined)
    );
  }

  const symbolMetaBySymbol = buildSymbolMetaBySymbol({
    positions: displayPositions,
    orders,
    pendingProposals,
    latestStrategyRun
  });
  // Durable last-known price per order symbol (symbol_field_latest, PR #2503) — the Orders
  // screen's FINAL "Last price" fallback when a symbol is neither held nor in the latest scan
  // (owner mobile punch list 2026-08-08: a bare "—" is useless for the Replace-at-market call).
  // Loaded for every order symbol; the client keeps its own preference order (held mark → scan
  // → this store → "—") and always age-tags the store's as_of. Best-effort: a read failure just
  // omits the map.
  const delayedLatestPrices = (symbols: string[]) => {
    const prices = getSymbolLatestPrices(symbols);
    if (!isAlpacaPaperAccount(activeAccount)) return prices;
    const paperPolicy = paperDelayedPricePolicy(activeAccount, snapshotStartedAt);
    const kept: typeof prices = {};
    for (const [symbol, row] of Object.entries(prices)) {
      const chosen = choosePaperPrice([{ price: row.price, asOf: row.asOf, provider: row.source }], paperPolicy);
      if (chosen.withheld || chosen.price === undefined || !chosen.asOf) continue;
      kept[symbol] = { price: chosen.price, asOf: chosen.asOf, source: row.source };
    }
    return kept;
  };
  const orderPriceFallbacks = (() => {
    try {
      const symbols = [...new Set(orders.map((order) => order.symbol))];
      if (symbols.length === 0) return undefined;
      const prices = delayedLatestPrices(symbols);
      return Object.keys(prices).length > 0 ? prices : undefined;
    } catch {
      return undefined;
    }
  })();
  // Per-position stop PLANS (LLM-chosen stop TYPE, persisted at fill time) — surfaced in the
  // Positions table and the stop-flow diagram so a plan is never a hidden override. Best-effort:
  // a lookup failure just means the UI falls back to the account's own precedence for every symbol.
  const stopPlanBySymbol = (() => {
    // The RESOLVED account number (from brokerChain, same one positions/fills/proposals below all
    // use) — not policy.accountNumber directly. When the selected account is resolved from the
    // live/stored account list because policy.accountNumber is unset, using the policy field here
    // returned {} even though this snapshot is otherwise displaying the resolved account's data,
    // silently dropping plan-only protection/no-stop disclosures until the policy field catches up
    // (Codex review, PR #1371).
    if (!accountNumber) return {};
    try {
      // Filtered by live basis (avgCost match) — same reasoning as the strategy-run and synthetic-
      // monitor sides: a symbol closed and re-bought before cleanup swept the old row must not have
      // its stale plan label the new lot as "No stop (LLM choice)" or an active fixed/ATR/trailing
      // plan for a position that never made that choice (Codex review, PR #1371).
      return filterFullStopPlansByLiveBasis(getStopPlans(accountNumber, userId), displayPositions);
    } catch {
      return {};
    }
  })();
  const auditFeed = buildAuditFeed({
    audit,
    symbolMetaBySymbol,
    accountLabelById,
    getProposalById
  });

  // macro/signals/history/news were already fetched in parallel with the broker chain above.
  // Only compute internals from a full scan. Some historical/trimmed audit shapes only
  // preserve symbol metadata, which is useful for UI labels but not valuation math.
  const scanForInternals = fullMarketScan(newestScan);
  const marketEarningsYield = scanForInternals
    ? computeMarketInternals(scanForInternals).medianEarnYld
    : undefined;

  // Performance-since-proposal: side-adjusted move from each proposal's referencePrice to the current
  // price. For REJECTED proposals this is the realized counterfactual ("what it did after we passed");
  // for accepted ones, how the entry has fared. Reuses prices already in hand (held-position quotes +
  // the latest scan's quotes), so it's a free read — no new network calls. Fresh proposals are
  // intentionally left blank: delayed/intraday quote sources can otherwise show noisy "since" moves
  // seconds after creation. Degrades to undefined when no anchor or current price is available.
  const scanQuotes = newestScan?.quotesBySymbol ?? scanForInternals?.quotesBySymbol;
  const pendingProposalLatestPrices = (() => {
    try {
      const symbols = [
        ...pendingProposals.map((item) => item.proposal.symbol),
        ...recentProposals.map((item) => item.proposal.symbol)
      ];
      const prices = delayedLatestPrices(symbols);
      return Object.keys(prices).length > 0 ? prices : undefined;
    } catch {
      return undefined;
    }
  })();
  const proposalCurrentPrice = (symbol: string): number | undefined => {
    const sym = normalizeSymbol(symbol);
    if (typeof currentPrices[sym] === "number" && currentPrices[sym] > 0) return currentPrices[sym];
    const q = scanQuotes?.[sym];
    if (q && typeof q.price === "number" && q.price > 0) return q.price;
    const stored = pendingProposalLatestPrices?.[sym];
    return stored && stored.price > 0 ? stored.price : undefined;
  };
  const proposalIsOldEnoughForPerformance = (createdAt?: string): boolean => {
    if (!createdAt) return true;
    const createdMs = Date.parse(createdAt);
    if (!Number.isFinite(createdMs)) return true;
    return Date.now() - createdMs >= PROPOSAL_PERFORMANCE_MIN_AGE_MS;
  };
  const withProposalPerf = <T extends { proposal: TradeProposal; createdAt?: string }>(items: T[]): T[] =>
    items.map((item) => {
      const reference =
        (typeof item.proposal.referencePrice === "number" && item.proposal.referencePrice > 0
          ? item.proposal.referencePrice
          : undefined) ??
        (typeof item.proposal.limitPrice === "number" && item.proposal.limitPrice > 0
          ? item.proposal.limitPrice
          : undefined);
      const current = proposalIsOldEnoughForPerformance(item.createdAt)
        ? proposalCurrentPrice(item.proposal.symbol)
        : undefined;
      const pct = returnSinceProposalPct(item.proposal.referencePrice, current, item.proposal.side);
      const scanQuote = scanQuotes?.[normalizeSymbol(item.proposal.symbol)];
      const decision = "decision" in item ? (item as { decision?: { quoteStale?: { delayedFallback?: boolean } } }).decision : undefined;
      const delayedFallback =
        item.proposal.quoteDelayedFallback === true ||
        decision?.quoteStale?.delayedFallback === true ||
        isDelayedYahooFallbackQuote(scanQuote);
      const quoteProvider = item.proposal.quoteProvider ?? scanQuote?.provider;
      return {
        ...item,
        ...(pct != null ? { performanceSinceProposalPct: pct } : {}),
        ...(reference != null ? { proposalReferencePrice: reference } : {}),
        ...(current != null ? { proposalCurrentPrice: current } : {}),
        ...(delayedFallback ? { delayedFallback: true } : {}),
        ...(quoteProvider ? { quoteProvider } : {})
      };
    });
  const recentProposalsWithPerf = withProposalPerf(recentProposals);
  const pendingProposalsWithPerf = withProposalPerf(pendingProposals);
  const macroBoard = {
    macro,
    derived: deriveMacroMetrics(macro, { marketEarningsYield }),
    signals,
    regime: determineMarketRegime(macro),
    history,
    news
  };

  const unifiedFeed = buildUnifiedFeed({
    audit,
    notifications: combinedNotifications,
    fills: unifiedFills,
    orders,
    symbolMetaBySymbol,
    accountLabelById,
    getProposalById
  });
  const referencedQuoteSymbols = collectSnapshotQuoteSymbols({
    positions,
    orders,
    pendingProposals: pendingProposalsWithPerf,
    recentProposals: recentProposalsWithPerf,
    scan: newestScan
  });
  const clientLatestScan = projectMarketScanForClient(newestScan, referencedQuoteSymbols);
  const clientLatestStrategyRun = latestStrategyRun?.marketScan
    ? {
        ...latestStrategyRun,
        marketScan: projectMarketScanForClient(latestStrategyRun.marketScan as MarketScan, referencedQuoteSymbols)
      }
    : latestStrategyRun;
  const clientOrders = projectOrdersForClientSnapshot(orders);

  // One summary log per request — only when it's actually slow or something degraded, so normal
  // requests stay quiet. `timedOutSections` is populated by withDeadline(...) above whenever an
  // upstream section missed its own deadline and served a fallback.
  const snapshotElapsedMs = Date.now() - snapshotStartedAt;
  if (snapshotElapsedMs > 3000 || timedOutSections.length > 0) {
    console.warn(
      `[dashboard] snapshot ${snapshotElapsedMs}ms${timedOutSections.length ? ` (timed out: ${timedOutSections.join(",")})` : ""}`
    );
  }

  const accountPaperPolicy = paperDelayedPricePolicy(activeAccount, snapshotStartedAt);
  const resolvedPriceDelay = priceDelay ?? (
    accountPaperPolicy.active && accountPaperPolicy.asOf
      ? { label: accountPaperPolicy.label, asOf: accountPaperPolicy.asOf }
      : undefined
  );
  const blockingTimeouts = approveBlockingTimeouts(timedOutSections);
  const partialReason = blockingTimeouts.length > 0
    ? `Snapshot section timed out (${blockingTimeouts.join(", ")}).  Partial data is shown so the request stays inside the phone's 30s limit.`
    : undefined;

  return {
    partialData: blockingTimeouts.length > 0,
    partialReason,
    currentUser: {
      userId,
      ...(currentUserDisplay.email ? { email: currentUserDisplay.email } : {}),
      ...(currentUserDisplay.name ? { name: currentUserDisplay.name } : {}),
      ...(currentUserDisplay.imageUrl ? { imageUrl: currentUserDisplay.imageUrl } : {}),
      ...(currentUserDisplay.loginProvider ? { loginProvider: currentUserDisplay.loginProvider } : {}),
      isAdmin: isAdminEmail(currentUserDisplay.email)
    },
    // Whether at least one LLM provider has a resolvable credential for this user (own key OR operator
    // failover). The two LLM-driven actions (Run once / chat) are gated on this; everything else works
    // keyless. The client uses it to disable "Run once" with an actionable message before the 412.
    llmConfigured: userHasAnyLlmCredential(userId),
    policy,
    strategyPrompt: getStrategyPrompt(userId),
    accounts,
    accountReadiness,
    connectedAccounts,
    connectedAccountPolicies,
    connectedAccountPendingCounts,
    portfolio: displayPortfolio,
    portfolioReadError,
    positions: displayPositions,
    options,
    symbolMetaBySymbol,
    stopPlanBySymbol,
    orders: clientOrders,
    orderPriceFallbacks,
    auditFeed,
    unifiedFeed,
    latestStrategyRun: clientLatestStrategyRun,
    latestScan: clientLatestScan,
    ...(resolvedPriceDelay ? { priceDelay: resolvedPriceDelay } : {}),
    weeklyMarketDigest: weeklyMarketDigestForScan(
      userId,
      newestScan &&
        ((newestScan.quotesBySymbol && Object.keys(newestScan.quotesBySymbol).length > 0) ||
          (Array.isArray(newestScan.topCandidates) && newestScan.topCandidates.length > 0))
        ? (newestScan as MarketScan)
        : undefined
    ),
    dailyStats,
    strategyRuns: strategyRunsWithModelReceipts(userId, policy.connectedAccountId),
    pendingProposals: pendingProposalsWithPerf,
    recentProposals: recentProposalsWithPerf,
    performance,
    thesisScorecard,
    regimeScorecard,
    redTeamEfficacy,
    tax,
    profiles,
    activeProfile,
    notifications: combinedNotifications,
    notificationStatus: {
      configured: Boolean(policy.notificationSettings.webhookUrl?.trim()),
      enabledEvents: policy.notificationSettings.enabledEvents
    },
    scheduler: getSchedulerState(userId, policy.connectedAccountId),
    webSources: getWebSourcesStatus(),
    robinhoodMcpConnected: policy.activeBroker === "robinhood" ? Boolean(getStoredMcpOAuthTokens(userId)) : true,
    autoResumeOnBoot: getAutoResumeOnBoot(userId),
    haltCause: dashboardHaltCause(userId, policy),
    socratic: {
      decisions: socraticDecisions,
      frameworkProposals: socraticFrameworkProposals
    },
    smartMoney: {
      congress: sliceCongressByDisclosure(getCongressDataset()?.trades ?? []),
      insider: [...(getInsiderDataset()?.filings ?? [])]
        .sort((a, b) => (b.filedAt ?? "").localeCompare(a.filedAt ?? ""))
        .slice(0, 8),
      thirteenF: listRecentThirteenFChanges(12).map((r) => ({
        ticker: r.ticker,
        filerName: r.filerName,
        periodEnd: r.periodEnd,
        shares: r.shares,
        valueUsd: r.valueUsd
      })),
      ark: listRecentArkHoldings(12).map((r) => ({
        ticker: r.ticker,
        fund: r.fund,
        asOf: r.asOf,
        weightPct: r.weightPct,
        shares: r.shares
      })),
      // Item 2: cached congress-score go/no-go verdict (pass/fail + stats), null when never evaluated.
      // Surfaces whether the congressional scan signal is currently statistically validated; gating on it
      // is opt-in via policy.tuning.congressGoNoGoGating.
      congressScoreVerdict: readCongressScoreVerdict(userId) ?? null
    },
    marketSession: currentMarketSession(),
    macroBoard
  };
}

function getDashboardRedTeamEfficacy(userId: string, connectedAccountId?: string) {
  const efficacy = getRedTeamEfficacy(userId, {
    auditLimit: RED_TEAM_EFFICACY_AUDIT_LIMIT,
    connectedAccountId,
    limit: 12
  });
  const redTeamOverrideKeys = new Set<string>();
  // New rows record the truthful request state. Keep the historical event kind in the union so
  // pre-migration efficacy history remains comparable; the Set prevents duplicate counting.
  for (const kind of ["red_team_veto_override_requested", "red_team_veto_overridden"] as const) {
    for (const event of listAuditByKind(kind, RED_TEAM_EFFICACY_AUDIT_LIMIT, userId, connectedAccountId)) {
      const payload = event.payload as { runId?: string; symbol?: string; side?: string } | undefined;
      if (!payload?.runId || !payload.symbol) continue;
      if (payload.side !== undefined && payload.side !== "buy" && payload.side !== "short") continue;
      redTeamOverrideKeys.add(`${payload.runId}:${normalizeSymbol(payload.symbol)}:${payload.side ?? ""}`);
    }
  }
  const appliedOverrideKeys = new Set<string>();
  for (const event of listAuditByKind("socratic_override_applied", RED_TEAM_EFFICACY_AUDIT_LIMIT, userId, connectedAccountId)) {
    const payload = event.payload as { runId?: string; symbol?: string; side?: string; conflicts?: unknown } | undefined;
    if (!payload?.runId || !payload.symbol) continue;
    if (payload.side !== undefined && payload.side !== "buy" && payload.side !== "short") continue;
    const conflicts = Array.isArray(payload.conflicts) ? payload.conflicts : [];
    if (!conflicts.some((conflict) => String(conflict).startsWith("red_team_veto:"))) continue;
    appliedOverrideKeys.add(`${payload.runId}:${normalizeSymbol(payload.symbol)}:${payload.side ?? ""}`);
  }
  let appliedOverrideVetoes = 0;
  for (const key of redTeamOverrideKeys) {
    if (appliedOverrideKeys.has(key)) appliedOverrideVetoes += 1;
  }
  const overrideVetoes = redTeamOverrideKeys.size;
  const vetoDecisions = efficacy.totalVetoes + overrideVetoes;
  return {
    ...efficacy,
    overrideVetoes,
    appliedOverrideVetoes,
    vetoDecisions,
    overrideSharePct: vetoDecisions > 0 ? Number(((appliedOverrideVetoes / vetoDecisions) * 100).toFixed(1)) : 0,
    // #2552: aggregate critic health — how often the adversarial review itself failed to run
    // across the user's proposals in the last 30 days. User-wide by design (model/config
    // condition, not an account condition).
    criticFailure: getRedTeamCriticFailureStats(userId)
  };
}

/** The snapshot's smart-money congress cap: sort by DISCLOSURE date (fallback: trade
 *  date) so the slice keeps the trades that most recently became PUBLIC — a freshly
 *  disclosed older trade must not be dropped in favor of an earlier-disclosed trade
 *  that merely executed later. The console card re-sorts by the same key defensively
 *  (app/console/scan/smart-money.tsx). */
export function sliceCongressByDisclosure(trades: CongressTrade[], cap = 12): CongressTrade[] {
  return [...trades]
    .sort((a, b) => (b.disclosedAt ?? b.tradedAt ?? "").localeCompare(a.disclosedAt ?? a.tradedAt ?? ""))
    .slice(0, cap);
}

function fullMarketScan(scan: StrategyDecisionLike["marketScan"] | undefined): MarketScan | undefined {
  if (!scan || !Array.isArray(scan.topCandidates) || scan.topCandidates.length === 0) return undefined;
  const first = scan.topCandidates[0] as Partial<MarketQuote>;
  return typeof first.price === "number" && typeof first.intradayChangePct === "number"
    ? (scan as MarketScan)
    : undefined;
}
