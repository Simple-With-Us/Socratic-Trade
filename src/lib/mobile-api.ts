import crypto from "crypto";
import { createAlert, removeAlert } from "./alerts";
import { getBrokerGateway } from "./broker";
import {
  audit,
  findProposalIdByRunId,
  getActiveConnectedAccount,
  getDataPoolConsent,
  getDb,
  getLegalNoticeConsent,
  getPolicy,
  getProposal,
  insertProposal,
  listConnectedAccounts,
  needsAppConsent,
  setActiveConnectedAccount,
  setDataPoolConsent,
  setLegalNoticeConsent,
  setNotifyPrefs,
  setPolicy,
  updateProposalStatus
} from "./db";
import { isIndexUniverse, isValidAppSymbol } from "./index-universes";
import { normalizeSymbol } from "./money";
import { notify } from "./notify";
import { DEFAULT_TAX_SETTINGS } from "./defaults";
import { cancelWorkingOrder } from "./order-cancel";
import {
  MarketReplaceConfirmationError,
  MarketReplacePreconditionError,
  replaceStaleLimitOrderWithMarket,
  type MarketReplaceConfirmation
} from "./order-replacement";
import { heldPositionFor } from "./order-position-invariant";
import {
  MAX_MARKET_SCAN_CANDIDATE_LIMIT,
  MAX_MARKET_SCAN_OUTLIER_RESERVE,
  MIN_MARKET_SCAN_CANDIDATE_LIMIT,
  MIN_MARKET_SCAN_OUTLIER_RESERVE
} from "./scan-settings";
import { ALL_LLM_REASONING_EFFORTS } from "./llm-request";
import { deriveExecutionState } from "./execution-mode";
import { LANE_WAITS, withAccountMutation } from "./account-mutation";
import { normalizeExclusivePolicyCaps } from "./policy-normalization";
import {
  rejectProposal,
  runStrategyOnce
} from "./strategy";
import { addToWatchlist, removeFromWatchlist } from "./watchlist";
import type {
  HoldingHorizon,
  IndexUniverse,
  NotificationEvent,
  NotificationEventType,
  RiskRules,
  StrategyAuthority,
  SystemState,
  TaxSettings,
  TradeProposal,
  TradingPolicy
} from "./types";
import { retryProposalRedTeam } from "./retry-red-team";
import {
  placementCommandErrorMessage,
  resolvePlacementOutcome,
  type PlacementOutcome
} from "./placement-outcome";
import { executeProposal, LiveApprovalConfirmationError, LiveApprovalConfirmation } from "./strategy-execution";
import { releaseBrokerPlacementPauseToOwner } from "./broker-health";

export const MOBILE_COMMAND_TYPES = [
  "strategy.run_once",
  "strategy.start",
  "strategy.stop",
  "strategy.close_only",
  "strategy.liquidating",
  "proposal.approve",
  "proposal.reject",
  "proposal.retry_red_team",
  "account.activate",
  "order.cancel",
  "order.replace_at_market",
  "position.close",
  "position.trim",
  "watchlist.add",
  "watchlist.remove",
  "alert.create",
  "alert.delete",
  "policy.patch",
  "consent.set",
  "notification.test"
] as const;

export type MobileCommandType = (typeof MOBILE_COMMAND_TYPES)[number];
export type MobileCommandStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

const IMMEDIATE_PROTECTIVE_COMMAND_TYPES = new Set<MobileCommandType>([
  "strategy.stop",
  "strategy.close_only",
  "strategy.liquidating"
]);

/**
 * Commands that must not wait on the global sequential mobile worker.
 * Protective state changes (stop/close_only/liquidating) already used this path so a long
 * strategy.run_once cannot block a halt. account.activate is the same class of problem: it is a
 * pure active-pointer flip with no broker I/O, but was queued behind run_once — so the iOS/PWA
 * "Use" / account selector spinner hung for the entire in-flight strategy run (owner report:
 * Roth IRA spinner while Sandbox stayed Active, backlog 2 queued · 1 running).
 *
 * order.cancel is here for the timing reason and NOT in IMMEDIATE_PROTECTIVE_COMMAND_TYPES. The
 * whole point of cancelling a rotting limit order from a phone is that it happens now, not after
 * a 30-minute strategy.run_once drains — so it bypasses the worker. But protective membership
 * additionally means "on success, cancel this user's queued run_once / start / approve"
 * (cancelQueuedRiskIncreasingCommands), which is the right blast radius for a system-wide
 * containment state and the wrong one for killing ONE order: an operator cancelling a stale AAPL
 * limit did not ask to also drop a queued approval on an unrelated symbol. Same seat as
 * account.activate — immediate, not preemptive.
 *
 * order.replace_at_market takes the SAME seat as order.cancel: it IS a cancel (of a stale limit)
 * plus a market re-order for the unfilled remainder, run by the console's own replacement state
 * machine, which serialises against other broker sequences via the account mutation lease. It is
 * deliberately NOT protective — replacing one resting order is not containment, and a successful
 * replace must not drop the operator's unrelated queued approvals.
 *
 * position.close / position.trim are deliberately NOT immediate: they place through the same
 * executeProposal rail as proposal.approve (strategy lock, position invariant, typed confirmation),
 * and that rail is queued for a reason — racing the sequential worker for the same strategy lock
 * and account-mutation lease would only turn one of the two into a "busy" failure.
 */
const IMMEDIATE_MOBILE_COMMAND_TYPES = new Set<MobileCommandType>([
  ...IMMEDIATE_PROTECTIVE_COMMAND_TYPES,
  "account.activate",
  "order.cancel",
  "order.replace_at_market"
]);

const RISK_INCREASING_QUEUED_COMMAND_TYPES = [
  "strategy.run_once",
  "strategy.start",
  "proposal.approve"
] as const satisfies readonly MobileCommandType[];

export function isImmediateProtectiveMobileCommandType(
  commandType: MobileCommandType
): boolean {
  return IMMEDIATE_PROTECTIVE_COMMAND_TYPES.has(commandType);
}

export function isImmediateMobileCommandType(commandType: MobileCommandType): boolean {
  return IMMEDIATE_MOBILE_COMMAND_TYPES.has(commandType);
}

export interface MobileClientInfo {
  platform?: "ios" | "web" | "unknown";
  appVersion?: string;
  buildNumber?: string;
  deviceIdHash?: string;
}


export interface MobileBriefItem {
  label: string;
  value: string;
  tone?: "ok" | "warn" | "danger" | "neutral";
}

export interface MobileBrief {
  headline: string;
  summary: string;
  items: MobileBriefItem[];
  nextActions: string[];
  generatedAt: string;
}

function formatBriefMoney(value: unknown): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return "n/a";
  return n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
}

const MARKET_SESSION_WORDS: Record<string, string> = {
  regular: "Open",
  pre: "Pre-market",
  post: "After-hours",
  overnight: "Overnight",
  pause: "Daily pause",
  closed: "Closed"
};

function briefMarketLabel(session: { label?: string; isOpen?: boolean } | string | null | undefined): string {
  if (typeof session === "string") {
    const known = MARKET_SESSION_WORDS[session];
    if (known) return known;
    return session ? session.charAt(0).toUpperCase() + session.slice(1) : "-";
  }
  if (!session) return "-";
  if (session.label) return session.label;
  if (typeof session.isOpen === "boolean") return session.isOpen ? "Open" : "Closed";
  return "-";
}

function countByStatus(rows: Array<{ status?: string }> | undefined, status: string): number {
  return rows?.filter((row) => row.status === status).length ?? 0;
}

export function buildMobileBrief(input: {
  readiness: ReturnType<typeof mobileReadiness>;
  portfolio?: { totalMarketValue?: unknown; buyingPower?: unknown } | null;
  pendingProposals?: Array<{ executionMode?: string | null }>;
  positions?: unknown[];
  alerts?: Array<{ status?: string }>;
  recentCommands?: Array<{ status?: string }>;
  marketSession?: { label?: string; isOpen?: boolean } | string | null;
  /** The connected account's mode; a pending row with no executionMode stamp runs in it. */
  currentMode?: "broker/paper" | "broker/live";
  /** True when the snapshot is degraded and its lists may be defaulted. */
  partialData?: boolean;
  generatedAt?: string;
}): MobileBrief {
  const pending = input.pendingProposals?.length ?? 0;
  const livePending = input.pendingProposals?.filter((proposal) => (proposal.executionMode ?? input.currentMode) === "broker/live").length ?? 0;
  const queued = input.readiness.commandBacklog.queued;
  const running = input.readiness.commandBacklog.running;
  const failedRecent = countByStatus(input.recentCommands, "failed");
  // PriceAlertStatus is "armed" | "triggered";  an armed alert is the live one.
  const activeAlerts = countByStatus(input.alerts, "armed");
  const hasAccount = input.readiness.hasAccount;
  const hasUniverse = input.readiness.hasUniverse;
  const market = briefMarketLabel(input.marketSession);
  const partialNote = input.partialData === true ? " Some account data did not load, so counts may be incomplete." : "";

  const blockers: string[] = [];
  if (!hasAccount) blockers.push("connect an account");
  if (!hasUniverse) blockers.push("choose a universe/watchlist");

  const headline = blockers.length > 0
    ? `Setup needed: ${blockers.join(" + ")}`
    : pending > 0
      ? `${pending} proposal${pending === 1 ? "" : "s"} waiting${livePending > 0 ? ` (${livePending} live)` : ""}`
      : queued + running > 0
        ? `${queued + running} mobile command${queued + running === 1 ? "" : "s"} in flight`
        : `${input.readiness.systemState.replace(/_/g, " ")} / ${input.readiness.strategyAuthority.replace(/_/g, " ")}`;

  const nextActions = blockers.length > 0
    ? blockers.map((blocker) => `Finish setup: ${blocker}.`)
    : pending > 0
      ? ["Review pending proposals before they age.", livePending > 0 ? "Live approvals may require typed confirmation." : "Paper-account approvals still route through the broker account environment."]
      : queued + running > 0
        ? ["Watch command status until the queue drains."]
        : ["Use Run once for a fresh scan or Start to resume autonomy."];

  return {
    headline,
    summary: `${market} market; ${input.positions?.length ?? 0} position${(input.positions?.length ?? 0) === 1 ? "" : "s"}; ${activeAlerts} active alert${activeAlerts === 1 ? "" : "s"}.${partialNote}`,
    items: [
      { label: "Equity", value: formatBriefMoney(input.portfolio?.totalMarketValue), tone: "neutral" },
      { label: "Buying power", value: formatBriefMoney(input.portfolio?.buyingPower), tone: "neutral" },
      { label: "Pending", value: String(pending), tone: pending > 0 ? "warn" : "ok" },
      { label: "Queue", value: `${queued} queued / ${running} running`, tone: queued + running > 0 ? "warn" : "ok" },
      { label: "Recent failures", value: String(failedRecent), tone: failedRecent > 0 ? "danger" : "ok" }
    ],
    nextActions,
    generatedAt: input.generatedAt ?? new Date().toISOString()
  };
}

interface MobileCommandRecord {
  id: string;
  userId: string;
  idempotencyKey?: string;
  commandType: MobileCommandType;
  status: MobileCommandStatus;
  payload: Record<string, unknown>;
  result?: unknown;
  error?: string;
  client?: MobileClientInfo;
  createdAt: string;
  queuedAt: string;
  startedAt?: string;
  finishedAt?: string;
  updatedAt: string;
}

export interface PublicMobileCommand {
  id: string;
  commandType: MobileCommandType;
  status: MobileCommandStatus;
  payload: Record<string, unknown>;
  result?: unknown;
  error?: string;
  client?: MobileClientInfo;
  createdAt: string;
  queuedAt: string;
  startedAt?: string;
  finishedAt?: string;
  updatedAt: string;
}

export interface MobileCommandEvent {
  type: "mobile.command";
  userId: string;
  at: string;
  command: PublicMobileCommand;
}

type MobileListener = (event: MobileCommandEvent) => void;

const globalForMobileEvents = globalThis as unknown as {
  __mobileCommandListeners?: Set<MobileListener>;
  __mobileCommandWorkerInFlight?: boolean;
};
const mobileListeners =
  globalForMobileEvents.__mobileCommandListeners ??
  (globalForMobileEvents.__mobileCommandListeners = new Set<MobileListener>());

export class MobileCommandValidationError extends Error {
  status = 400;
}

/** Statuses that mean the broker accepted the order. Anything else is not a success. */
const PLACED_APPROVAL_STATUSES = new Set(["placed", "filled", "paper"]);

/**
 * Thrown only from mobile `proposal.approve` when `executeProposal` returns a
 * status outside placed/filled/paper.  The command is failed with the structured
 * placement result.  `executeProposal` itself still returns busy/blocked and
 * throws its existing non-placement errors — this class does not change that.
 */
export class ProposalNotPlacedError extends Error {
  readonly result: PlacementOutcome;

  constructor(result: PlacementOutcome) {
    super(placementCommandErrorMessage(result) ?? "Order was not placed.");
    this.name = "ProposalNotPlacedError";
    this.result = result;
  }
}

/**
 * A `policy.patch` refused at execution time because an `expectedCurrent` precondition no longer
 * matched what is stored. Same shape and same 409 as `OrderCancelPreconditionError`
 * (src/lib/order-cancel.ts), which refuses a cancel whose `expectedAccountNumber` has moved.
 */
export class PolicyPatchPreconditionError extends Error {
  status = 409;
  field: string;
  expected: PolicyPreconditionValue;
  actual: PolicyPreconditionValue;

  constructor(message: string, detail: { field: string; expected: PolicyPreconditionValue; actual: PolicyPreconditionValue }) {
    super(message);
    this.name = "PolicyPatchPreconditionError";
    this.field = detail.field;
    this.expected = detail.expected;
    this.actual = detail.actual;
  }
}

/**
 * A phone `position.close` / `position.trim` on a LIVE account whose policy requires typed
 * confirmation: the exit order has been STAGED as a pending proposal card (so the phone can quote
 * the exact notional the phrase covers), but nothing has been placed yet. The client then confirms
 * through the SAME unchanged ceremony as proposal.approve — either by re-sending this command with
 * the liveConfirmation payload, or by approving the staged card. `expectedText` and `reasons` mirror
 * LiveApprovalConfirmationError's shape exactly so one client-side prompt handles both commands.
 */
export class PositionExitStagedError extends Error {
  readonly code = "LIVE_CONFIRMATION_REQUIRED";
  readonly proposalId: string;
  readonly reasons: string[];
  readonly expectedText: string;

  constructor(proposalId: string, reasons: string[], expectedText: string) {
    super(reasons.join(" "));
    this.name = "PositionExitStagedError";
    this.proposalId = proposalId;
    this.reasons = reasons;
    this.expectedText = expectedText;
  }
}

export function isMobileCommandType(value: unknown): value is MobileCommandType {
  return typeof value === "string" && (MOBILE_COMMAND_TYPES as readonly string[]).includes(value);
}

export function subscribeMobileCommandEvents(listener: MobileListener): () => void {
  mobileListeners.add(listener);
  return () => {
    mobileListeners.delete(listener);
  };
}

function emitMobileCommandEvent(command: MobileCommandRecord): void {
  const event: MobileCommandEvent = {
    type: "mobile.command",
    userId: command.userId,
    at: new Date().toISOString(),
    command: toPublicMobileCommand(command)
  };
  for (const listener of mobileListeners) {
    try {
      listener(event);
    } catch {
      // A broken subscriber cannot break command execution.
    }
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asOptionalString(value: unknown, max = 256): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, max);
}

function normalizeClientInfo(value: unknown): MobileClientInfo | undefined {
  const input = asRecord(value);
  const platformRaw = asOptionalString(input.platform, 32);
  const platform: MobileClientInfo["platform"] =
    platformRaw === "ios" || platformRaw === "web" ? platformRaw : platformRaw ? "unknown" : undefined;
  const appVersion = asOptionalString(input.appVersion, 64);
  const buildNumber = asOptionalString(input.buildNumber, 64);
  const deviceId = asOptionalString(input.deviceId, 256);
  const deviceIdHash = deviceId
    ? crypto.createHash("sha256").update(deviceId).digest("hex").slice(0, 24)
    : asOptionalString(input.deviceIdHash, 64);
  const client = { platform, appVersion, buildNumber, deviceIdHash };
  return Object.values(client).some(Boolean) ? client : undefined;
}

function parseJson(raw: string | null | undefined, fallback: unknown): unknown {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function normalizeIdempotencyKey(value: unknown): string | undefined {
  const key = asOptionalString(value, 128);
  return key && /^[A-Za-z0-9._:-]+$/.test(key) ? key : undefined;
}

function commandFromRow(row: Record<string, unknown>): MobileCommandRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    idempotencyKey: row.idempotency_key == null ? undefined : String(row.idempotency_key),
    commandType: String(row.command_type) as MobileCommandType,
    status: String(row.status) as MobileCommandStatus,
    payload: asRecord(parseJson(String(row.payload ?? "{}"), {})),
    result: parseJson(row.result == null ? undefined : String(row.result), undefined),
    error: row.error == null ? undefined : String(row.error),
    client: normalizeClientInfo(parseJson(row.client == null ? undefined : String(row.client), undefined)),
    createdAt: String(row.created_at),
    queuedAt: String(row.queued_at),
    startedAt: row.started_at == null ? undefined : String(row.started_at),
    finishedAt: row.finished_at == null ? undefined : String(row.finished_at),
    updatedAt: String(row.updated_at)
  };
}

/** Commands whose payload can carry a typed live-confirmation phrase; the phrase must never echo
 *  back in a command response (it is a signing act, not display state). */
const LIVE_CONFIRMATION_COMMAND_TYPES = new Set<MobileCommandType>([
  "proposal.approve",
  "position.close",
  "position.trim",
  "order.replace_at_market"
]);

function redactPayloadForResponse(commandType: MobileCommandType, payload: Record<string, unknown>): Record<string, unknown> {
  if (commandType === "proposal.approve") {
    return {
      proposalId: payload.proposalId,
      hasLiveConfirmation: typeof payload.liveConfirmation === "object" && payload.liveConfirmation !== null
    };
  }
  if (LIVE_CONFIRMATION_COMMAND_TYPES.has(commandType) && payload.liveConfirmation !== undefined) {
    const confirmation = payload.liveConfirmation;
    const { liveConfirmation: _typed, ...rest } = payload;
    void _typed;
    return { ...rest, hasLiveConfirmation: confirmation !== null && typeof confirmation === "object" };
  }
  return payload;
}

export function toPublicMobileCommand(command: MobileCommandRecord): PublicMobileCommand {
  return {
    id: command.id,
    commandType: command.commandType,
    status: command.status,
    payload: redactPayloadForResponse(command.commandType, command.payload),
    result: command.result,
    error: command.error,
    client: command.client,
    createdAt: command.createdAt,
    queuedAt: command.queuedAt,
    startedAt: command.startedAt,
    finishedAt: command.finishedAt,
    updatedAt: command.updatedAt
  };
}

function requireString(payload: Record<string, unknown>, key: string, max = 256): string {
  const value = asOptionalString(payload[key], max);
  if (!value) throw new MobileCommandValidationError(`${key} is required.`);
  return value;
}

function finiteNumber(value: unknown, key: string, opts: { min?: number; max?: number } = {}): number {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new MobileCommandValidationError(`${key} must be a number.`);
  if (opts.min !== undefined && n < opts.min) throw new MobileCommandValidationError(`${key} must be at least ${opts.min}.`);
  if (opts.max !== undefined && n > opts.max) throw new MobileCommandValidationError(`${key} must be at most ${opts.max}.`);
  return n;
}

function optionalFiniteNumber(value: unknown, key: string, opts: { min?: number; max?: number } = {}): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return finiteNumber(value, key, opts);
}

function normalizeSymbols(value: unknown, key: string): string[] {
  if (!Array.isArray(value)) throw new MobileCommandValidationError(`${key} must be an array.`);
  return Array.from(new Set(value.map(String).map(normalizeSymbol).filter(Boolean))).filter(isValidAppSymbol);
}

function normalizeNotificationEvents(value: unknown): NotificationEventType[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const allowed: NotificationEventType[] = ["fill", "block", "run_failed", "pending_approval", "kill_switch", "price_alert", "proposal_withdrawn"];
  return value.map(String).filter((item): item is NotificationEventType => allowed.includes(item as NotificationEventType));
}

/** Numeric guardrails `policy.patch` may set, with the server-side bounds each one accepts. */
const POLICY_PATCH_NUMERIC_FIELDS: Array<[keyof TradingPolicy, number | undefined, number | undefined]> = [
  ["maxOrderNotional", 1, 100_000],
  ["maxOrderPctOfNav", 0.01, 100],
  ["maxDailyNotional", 1, undefined],
  ["maxHourlyNotional", 1, undefined],
  ["maxDailyPctOfNav", 0.01, 100],
  ["maxSymbolExposurePct", 0.01, 100],
  ["maxSymbolExposureNotional", 1, undefined],
  ["maxGrossExposurePct", 0, 100],
  ["maxNetExposurePct", 0, 100],
  ["maxDailyOrders", 1, 500],
  ["maxProposalsPerRun", 1, 25],
  ["proposalExpiryMinutes", 0, undefined],
  ["proposalRevalidateCadenceHours", 0, undefined],
  ["runCadenceMinutes", 1, 24 * 60],
  ["maxShortOrderNotional", 1, 100_000],
  ["maxShortExposurePct", 0, 100],
  ["maxPortfolioBeta", 0.01, 10],
  ["maxEntryDriftPct", 0, 100],
  ["maxOrderPctOfAdv", 0, 100],
  ["maxOrderPctOfOvernightVolume", 0, 100],
  ["volPanicVixThreshold", 0, undefined],
  ["volPanicVvixThreshold", 0, undefined],
  ["volPanicSkewThreshold", 0, undefined],
  ["maxAvgCorrelation", 0, 1],
  ["secondaryBuyPullbackPct", 0, 100],
  ["maxQuoteAgeSec", 0, undefined],
  ["maxFundamentalsAgeSec", 0, undefined],
  ["staleLimitOrderMinutes", 0, undefined],
  ["socraticOverrideMaxPctOfNav", 0, 100],
  ["marketScanCandidateLimit", MIN_MARKET_SCAN_CANDIDATE_LIMIT, MAX_MARKET_SCAN_CANDIDATE_LIMIT],
  ["marketScanOutlierReserve", MIN_MARKET_SCAN_OUTLIER_RESERVE, MAX_MARKET_SCAN_OUTLIER_RESERVE],
  ["defaultSectorCapPct", 0, 100],
  ["learningReviewMinNewLessons", 0, undefined],
  ["learningReviewMaxWaitDays", 0, undefined]
];

/** Boolean switches `policy.patch` may set. */
const POLICY_PATCH_BOOLEAN_FIELDS = [
  "permitExtendedHours",
  "overnightLiquidityCapEnabled",
  "runDuringExtendedHours",
  "allowExtendedHoursSyntheticStops",
  "shortSellingEnabled",
  "brokerStopsForShorts",
  "exitsReleaseAppStops",
  "optionsTradingEnabled",
  "eventContractsEnabled",
  "kalshiMacroEnabled",
  "brokerBracketsEnabled",
  "betaScaledStops",
  "marketableLimitEntries",
  "volPanicBrakeEnabled",
  "requireTypedConfirmation",
  "atrStops",
  "brokerTrailingStops",
  "robinhoodBrokerStops",
  "autoRemediateStaleExits",
  "learningReviewEnabled",
  "fmpRealTimeDataEnabled",
  "fmpMacroDataEnabled",
  "fmpEventsDataEnabled",
  "fmpFundamentalsDataEnabled"
] as const;

type PolicyPreconditionKind = "number" | "boolean" | "text";
type PolicyPreconditionValue = string | number | boolean | null;

/**
 * The fields an `expectedCurrent` precondition may name, and how each one compares.
 *
 * Deliberately SCALAR-ONLY. A precondition is a promise the server keeps exactly, and "equal"
 * is only unambiguous for a value a client can read off a snapshot and send back verbatim.
 * Collections (`includedIndices`, `additionalSymbols`, `blocklist`) and nested objects
 * (`riskRules`, `taxSettings`, `notificationSettings`) are excluded rather than compared with a
 * hand-rolled deep-equal whose disagreements would be silent.
 */
const POLICY_PRECONDITION_FIELDS: Record<string, PolicyPreconditionKind> = {
  strategyAuthority: "text",
  holdingHorizon: "text",
  socraticOverrideMode: "text",
  brokerMinimumHandling: "text",
  sellToFundBuy: "text",
  learningReviewMode: "text",
  learningReviewReasoningEffort: "text",
  outcomeGradingMode: "text",
  benchmarkMode: "text",
  learningReviewModel: "text",
  ...Object.fromEntries(POLICY_PATCH_NUMERIC_FIELDS.map(([field]) => [field, "number" as const])),
  ...Object.fromEntries(POLICY_PATCH_BOOLEAN_FIELDS.map((field) => [field, "boolean" as const]))
};

/**
 * Optional stale-view guard for `policy.patch`, the exact counterpart of `order.cancel`'s
 * `expectedAccountNumber` (src/lib/order-cancel.ts): the values the CALLER believed were current
 * for the fields it is patching. When supplied they must equal what is stored at EXECUTION time,
 * otherwise the patch is refused outright rather than silently applied against a policy that
 * moved underneath it.
 *
 * This is what makes the phone's "these controls only tighten" footer true END TO END.
 * `policy.patch` is a QUEUED command (it is not in IMMEDIATE_MOBILE_COMMAND_TYPES), so minutes
 * can pass behind a draining `strategy.run_once` between the tap and the write — and
 * `applyPolicyPatch` merges verbatim in either direction. A tightening tapped against a $10,000
 * cap that the console has since lowered to $2,000 would land as a LOOSENING. The phone's
 * tap-time re-check closes every window the phone can see; this closes the one it cannot.
 *
 * OPTIONAL by construction: a patch that carries no `expectedCurrent` behaves exactly as it
 * always has. The web console and every existing caller are unaffected.
 */
function normalizePolicyPreconditions(raw: unknown): Record<string, PolicyPreconditionValue> | undefined {
  if (raw === undefined || raw === null) return undefined;
  // A malformed precondition is refused, never coerced away: `asRecord` would quietly turn a
  // string or array into `{}`, and dropping an assertion the caller believes is being enforced
  // is the one failure mode this guard exists to prevent.
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new MobileCommandValidationError("expectedCurrent must be an object of policy fields.");
  }
  const expected: Record<string, PolicyPreconditionValue> = {};
  for (const [field, value] of Object.entries(raw as Record<string, unknown>)) {
    const kind = POLICY_PRECONDITION_FIELDS[field];
    if (!kind) {
      throw new MobileCommandValidationError(`expectedCurrent.${field} is not a field policy.patch can guard.`);
    }
    // Explicit null means "I believed this was unset" — a real, checkable expectation.
    if (value === null || value === undefined) {
      expected[field] = null;
      continue;
    }
    switch (kind) {
      case "number":
        expected[field] = finiteNumber(value, `expectedCurrent.${field}`);
        break;
      case "boolean":
        if (typeof value !== "boolean") {
          throw new MobileCommandValidationError(`expectedCurrent.${field} must be boolean.`);
        }
        expected[field] = value;
        break;
      case "text": {
        const text = asOptionalString(value, 64);
        if (!text) throw new MobileCommandValidationError(`expectedCurrent.${field} must be a string.`);
        expected[field] = text;
        break;
      }
    }
  }
  // An empty object asserts nothing; keep the payload in its legacy shape rather than storing a
  // guard that would always pass.
  return Object.keys(expected).length > 0 ? expected : undefined;
}

function normalizePolicyPatch(raw: unknown): Partial<TradingPolicy> {
  const input = asRecord(raw);
  for (const forbidden of ["userId", "accountNumber", "connectedAccountId", "activeBroker", "apiKey", "apiSecret", "providerSecret"]) {
    if (forbidden in input) {
      throw new MobileCommandValidationError(`${forbidden} cannot be changed through policy.patch.`);
    }
  }

  // CLEAR SEMANTICS (settings-parity build, Jay's directive — settings are clearable on
  // both surfaces, matching the web's end state of "key absent, default refills on
  // read"): an explicit null for ANY field this patch accepts — top-level scalar, list
  // or object, and any nested subfield of the object subsets below — is a CLEAR, not an
  // error.  Nulls are carried through into the patch object verbatim; applyPolicyPatch
  // deletes the corresponding key from the merged policy (except
  // maxOrderPctOfOvernightVolume, whose stored null is the #5591 contract and stays
  // stored verbatim).  The helpers below centralise that carry-through.
  const patch: Partial<TradingPolicy> = {};
  const patchRecord = patch as unknown as Record<string, unknown>;
  const setEnum = (
    key: string,
    value: unknown,
    allowed: readonly string[],
    message: string
  ): void => {
    if (value === null) {
      patchRecord[key] = null;
      return;
    }
    if (!allowed.includes(String(value))) throw new MobileCommandValidationError(message);
    patchRecord[key] = String(value);
  };
  const setNestedNumber = (
    next: Record<string, unknown>,
    prefix: string,
    key: string,
    value: unknown,
    opts: { min?: number; max?: number } = {}
  ): void => {
    if (value === null) {
      next[key] = null;
      return;
    }
    next[key] = finiteNumber(value, `${prefix}.${key}`, opts);
  };
  const setNestedBoolean = (next: Record<string, unknown>, prefix: string, key: string, value: unknown): void => {
    if (value === null) {
      next[key] = null;
      return;
    }
    if (typeof value !== "boolean") throw new MobileCommandValidationError(`${prefix}.${key} must be boolean.`);
    next[key] = value;
  };
  const setNestedEnum = (
    next: Record<string, unknown>,
    prefix: string,
    key: string,
    value: unknown,
    allowed: readonly string[]
  ): void => {
    if (value === null) {
      next[key] = null;
      return;
    }
    if (!allowed.includes(String(value))) throw new MobileCommandValidationError(`${prefix}.${key} is invalid.`);
    next[key] = String(value);
  };

  if (input.strategyAuthority !== undefined) {
    if (input.strategyAuthority === null) {
      patchRecord.strategyAuthority = null;
    } else {
      if (input.strategyAuthority !== "propose" && input.strategyAuthority !== "decide") {
        throw new MobileCommandValidationError("strategyAuthority must be propose or decide.");
      }
      patch.strategyAuthority = input.strategyAuthority as StrategyAuthority;
    }
  }
  if (input.holdingHorizon !== undefined) {
    if (input.holdingHorizon === null) {
      patchRecord.holdingHorizon = null;
    } else {
      if (!["intraday", "swing", "position", "longterm"].includes(String(input.holdingHorizon))) {
        throw new MobileCommandValidationError("holdingHorizon is invalid.");
      }
      patch.holdingHorizon = input.holdingHorizon as HoldingHorizon;
    }
  }
  if (input.includedIndices !== undefined) {
    if (input.includedIndices === null) {
      patchRecord.includedIndices = null;
    } else {
      if (!Array.isArray(input.includedIndices)) throw new MobileCommandValidationError("includedIndices must be an array.");
      patch.includedIndices = Array.from(new Set(input.includedIndices.map(String).filter(isIndexUniverse))) as IndexUniverse[];
    }
  }
  if (input.additionalSymbols !== undefined) {
    if (input.additionalSymbols === null) patchRecord.additionalSymbols = null;
    else patch.additionalSymbols = normalizeSymbols(input.additionalSymbols, "additionalSymbols");
  }
  if (input.blocklist !== undefined) {
    if (input.blocklist === null) patchRecord.blocklist = null;
    else patch.blocklist = normalizeSymbols(input.blocklist, "blocklist");
  }

  // Enum scalars (web-mirroring value sets).  A null for any of them is a clear.
  if (input.socraticOverrideMode !== undefined) {
    setEnum("socraticOverrideMode", input.socraticOverrideMode, ["off", "propose", "execute"], "socraticOverrideMode must be off, propose, or execute.");
  }
  if (input.brokerMinimumHandling !== undefined) {
    setEnum("brokerMinimumHandling", input.brokerMinimumHandling, ["bump", "skip"], "brokerMinimumHandling must be bump or skip.");
  }
  if (input.sellToFundBuy !== undefined) {
    setEnum("sellToFundBuy", input.sellToFundBuy, ["off", "suggest", "propose", "automated"], "sellToFundBuy must be off, suggest, propose, or automated.");
  }
  if (input.learningReviewMode !== undefined) {
    setEnum("learningReviewMode", input.learningReviewMode, ["annotate", "decide"], "learningReviewMode must be annotate or decide.");
  }
  if (input.learningReviewReasoningEffort !== undefined) {
    setEnum(
      "learningReviewReasoningEffort",
      input.learningReviewReasoningEffort,
      ALL_LLM_REASONING_EFFORTS,
      `learningReviewReasoningEffort must be one of ${ALL_LLM_REASONING_EFFORTS.join(", ")}.`
    );
  }
  if (input.outcomeGradingMode !== undefined) {
    setEnum("outcomeGradingMode", input.outcomeGradingMode, ["raw", "alpha"], "outcomeGradingMode must be raw or alpha.");
  }
  if (input.benchmarkMode !== undefined) {
    setEnum("benchmarkMode", input.benchmarkMode, ["market", "sector"], "benchmarkMode must be market or sector.");
  }
  if (input.learningReviewModel !== undefined) {
    if (input.learningReviewModel === null) {
      patchRecord.learningReviewModel = null;
    } else {
      const model = asOptionalString(input.learningReviewModel, 128);
      if (!model || String(input.learningReviewModel).length > 128) {
        throw new MobileCommandValidationError("learningReviewModel must be a non-empty string of at most 128 characters.");
      }
      patch.learningReviewModel = model;
    }
  }

  if (input.permittedOrderTypes !== undefined) {
    if (input.permittedOrderTypes === null) {
      patchRecord.permittedOrderTypes = null;
    } else {
      if (!Array.isArray(input.permittedOrderTypes)) throw new MobileCommandValidationError("permittedOrderTypes must be an array.");
      const allowedOrderTypes = ["market", "limit", "stop_market", "stop_limit"];
      const values = input.permittedOrderTypes.map(String);
      for (const value of values) {
        if (!allowedOrderTypes.includes(value)) throw new MobileCommandValidationError(`permittedOrderTypes contains an unsupported order type: ${value}.`);
      }
      patchRecord.permittedOrderTypes = Array.from(new Set(values));
    }
  }

  if (input.scoringWeights !== undefined) {
    if (input.scoringWeights === null) {
      patchRecord.scoringWeights = null;
    } else {
      const weights = asRecord(input.scoringWeights);
      if (Object.keys(weights).length === 0 && (typeof input.scoringWeights !== "object" || Array.isArray(input.scoringWeights))) {
        throw new MobileCommandValidationError("scoringWeights must be an object.");
      }
      for (const [key, value] of Object.entries(weights)) {
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
          throw new MobileCommandValidationError(`scoringWeights.${key} must be a finite number at least 0.`);
        }
      }
      patchRecord.scoringWeights = weights;
    }
  }

  if (input.sectorCaps !== undefined) {
    if (input.sectorCaps === null) {
      patchRecord.sectorCaps = null;
    } else {
      const caps = asRecord(input.sectorCaps);
      if (Object.keys(caps).length === 0 && (typeof input.sectorCaps !== "object" || Array.isArray(input.sectorCaps))) {
        throw new MobileCommandValidationError("sectorCaps must be an object.");
      }
      for (const [key, value] of Object.entries(caps)) {
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) {
          throw new MobileCommandValidationError(`sectorCaps.${key} must be a finite number between 0 and 100.`);
        }
      }
      patchRecord.sectorCaps = caps;
    }
  }

  if (input.rotationPin !== undefined) {
    if (input.rotationPin === null) {
      // Null clears the pin (stored verbatim as the field's cleared state, like the
      // overnight cap — TradingPolicy types rotationPin as ModelRotationPin | null).
      patchRecord.rotationPin = null;
    } else {
      const pin = asRecord(input.rotationPin);
      if (Object.keys(pin).length === 0) throw new MobileCommandValidationError("rotationPin must be an object.");
      const next: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(pin)) {
        if (["green", "red", "label", "expiresAt"].includes(key)) {
          if (value === null) {
            next[key] = null;
          } else {
            const text = asOptionalString(value, 128);
            if (!text || String(value).length > 128) {
              throw new MobileCommandValidationError(`rotationPin.${key} must be a string of at most 128 characters or null.`);
            }
            next[key] = text;
          }
        } else if (key === "weights") {
          if (value === null) {
            next[key] = null;
          } else {
            const weights = asRecord(value);
            if (Object.keys(weights).length === 0 && (typeof value !== "object" || Array.isArray(value))) {
              throw new MobileCommandValidationError("rotationPin.weights must be an object.");
            }
            for (const [model, weight] of Object.entries(weights)) {
              if (typeof weight !== "number" || !Number.isFinite(weight) || weight < 0 || weight > 100) {
                throw new MobileCommandValidationError(`rotationPin.weights.${model} must be a finite number between 0 and 100.`);
              }
            }
            next[key] = weights;
          }
        } else {
          throw new MobileCommandValidationError(`rotationPin.${key} is not a supported rotation pin field.`);
        }
      }
      patchRecord.rotationPin = next;
    }
  }

  for (const [field, min, max] of POLICY_PATCH_NUMERIC_FIELDS) {
    if (input[field] !== undefined) {
      // A null is a CLEAR (see the clear-semantics note above) — carried through into
      // the patch as null, never coerced to 0 by finiteNumber.  For
      // maxOrderPctOfOvernightVolume the stored null IS the cleared state (#5591);
      // for every other field applyPolicyPatch deletes the key so the shipped
      // default refills on read.
      if (input[field] === null) {
        (patch as Record<string, unknown>)[field] = null;
        continue;
      }
      (patch as Record<string, unknown>)[field] = finiteNumber(input[field], String(field), { min, max });
    }
  }

  for (const field of POLICY_PATCH_BOOLEAN_FIELDS) {
    if (input[field] !== undefined) {
      if (input[field] === null) {
        (patch as Record<string, unknown>)[field] = null;
        continue;
      }
      if (typeof input[field] !== "boolean") throw new MobileCommandValidationError(`${field} must be boolean.`);
      patch[field] = input[field] as never;
    }
  }

  if (input.riskRules !== undefined) {
    if (input.riskRules === null) {
      patchRecord.riskRules = null;
    } else {
      const risk = asRecord(input.riskRules);
      const next: Record<string, unknown> = {};
      const numericKeys = [
        "stopLossPct",
        "stopLossNotional",
        "takeProfitPct",
        "takeProfitNotional",
        "trailingStopPct",
        "shortStopLossPct",
        "maxDrawdownPct",
        "maxDailyLossNotional",
        "accuracyBreakerConsecutiveLosses",
        "accuracyBreakerWindow",
        "accuracyBreakerRecoveryWins",
        "symbolCooldownMinutes",
        "symbolLosingStreakLimit",
        "atrStopPeriod",
        "atrStopMultiple"
      ];
      for (const [key, value] of Object.entries(risk)) {
        if (numericKeys.includes(key)) {
          setNestedNumber(next, "riskRules", key, value, { min: 0 });
        } else if (key === "accuracyBreakerMinHitRatePct" || key === "takeProfitTrimPct") {
          setNestedNumber(next, "riskRules", key, value, { min: 0, max: 100 });
        } else if (key === "symbolLockAction") {
          setNestedEnum(next, "riskRules", key, value, ["advisory", "close_only"]);
        } else if (key === "protectWhileHalted") {
          setNestedBoolean(next, "riskRules", key, value);
        }
        // Unknown riskRules keys keep the legacy behaviour: silently skipped.
      }
      patch.riskRules = next as Partial<RiskRules>;
    }
  }

  if (input.notificationSettings !== undefined) {
    if (input.notificationSettings === null) {
      patchRecord.notificationSettings = null;
    } else {
      const settings = asRecord(input.notificationSettings);
      const next: Record<string, unknown> = {};
      if (settings.webhookUrl !== undefined) {
        if (settings.webhookUrl === null) {
          next.webhookUrl = null;
        } else {
          const webhookUrl = asOptionalString(settings.webhookUrl, 2048) ?? "";
          if (webhookUrl) new URL(webhookUrl);
          next.webhookUrl = webhookUrl;
        }
      }
      // BRIDGED, never stored in the policy (zc/4741-ios-parity-2): the daily watchlist digest's
      // on/off switch is `notification_prefs.watchlist_digest_enabled` — read by
      // watchlist-digest.ts through getNotifyPrefs and deliberately OUTSIDE the policy blob (see
      // the type comment on the watchlist_digest NotificationEventType member). The phone's
      // delivery screen sends it inside a `notificationSettings` patch so it rides the SAME
      // policy.patch command as the webhook edit (one write path); applyPolicyPatch pops the key
      // before the merge and forwards it to the same setNotifyPrefs writer the web's
      // Settings → Delivery card uses. It must never persist into policy.notificationSettings —
      // that would create a second state copy that could drift from the flag the digest reads.
      if (settings.watchlistDigestEnabled !== undefined) {
        if (typeof settings.watchlistDigestEnabled !== "boolean") {
          throw new MobileCommandValidationError("watchlistDigestEnabled must be true or false.");
        }
        next.watchlistDigestEnabled = settings.watchlistDigestEnabled;
      }
      if (settings.enabledEvents === null) {
        // An explicit null clears the subscriptions: the clear application in
        // applyPolicyPatch deletes the key from the merged settings and the
        // default event set refills on read (the web's end state).
        next.enabledEvents = null;
      } else {
        const enabledEvents = normalizeNotificationEvents(settings.enabledEvents);
        if (enabledEvents) next.enabledEvents = enabledEvents;
      }
      patch.notificationSettings = next as unknown as TradingPolicy["notificationSettings"];
    }
  }

  if (input.taxSettings !== undefined) {
    if (input.taxSettings === null) {
      patchRecord.taxSettings = null;
    } else {
      const tax = asRecord(input.taxSettings);
      const next: Record<string, unknown> = {};
      if (tax.taxationType !== undefined) {
        setNestedEnum(next, "taxSettings", "taxationType", tax.taxationType, ["taxable", "roth_ira", "traditional_ira"]);
      }
      if (tax.washSaleGuard !== undefined) {
        setNestedBoolean(next, "taxSettings", "washSaleGuard", tax.washSaleGuard);
      }
      if (tax.shortTermRatePct !== undefined) {
        setNestedNumber(next, "taxSettings", "shortTermRatePct", tax.shortTermRatePct, { min: 0, max: 100 });
      }
      if (tax.longTermRatePct !== undefined) {
        setNestedNumber(next, "taxSettings", "longTermRatePct", tax.longTermRatePct, { min: 0, max: 100 });
      }
      if (tax.subtractFromResults !== undefined) {
        setNestedBoolean(next, "taxSettings", "subtractFromResults", tax.subtractFromResults);
      }
      if (tax.washSaleHandling !== undefined) {
        setNestedEnum(next, "taxSettings", "washSaleHandling", tax.washSaleHandling, ["block", "ask", "auto"]);
      }
      if (tax.iraWashSaleHandling !== undefined) {
        setNestedEnum(next, "taxSettings", "iraWashSaleHandling", tax.iraWashSaleHandling, ["block", "auto", "disregard"]);
      }
      if (tax.washSaleMinLossUsd !== undefined) {
        setNestedNumber(next, "taxSettings", "washSaleMinLossUsd", tax.washSaleMinLossUsd, { min: 0 });
      }
      patch.taxSettings = next as unknown as TaxSettings;
    }
  }

  if (input.universeFloor !== undefined) {
    if (input.universeFloor === null) {
      patchRecord.universeFloor = null;
    } else {
      const floor = asRecord(input.universeFloor);
      const next: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(floor)) {
        if (!["minPrice", "minMarketCapUsd", "minDollarVolume"].includes(key)) continue;
        setNestedNumber(next, "universeFloor", key, value, { min: 0 });
      }
      patchRecord.universeFloor = next;
    }
  }

  if (input.tuning !== undefined) {
    if (input.tuning === null) {
      patchRecord.tuning = null;
    } else {
      const tuning = asRecord(input.tuning);
      const next: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(tuning)) {
        if (key === "volTargeting" || key === "riskReceipts") {
          setNestedBoolean(next, "tuning", key, value);
        } else if (key === "targetPortfolioVolPct" || key === "portfolioHeatBudgetPct") {
          setNestedNumber(next, "tuning", key, value, { min: 0 });
        }
      }
      patchRecord.tuning = next;
    }
  }

  if (input.triggerSettings !== undefined) {
    if (input.triggerSettings === null) {
      patchRecord.triggerSettings = null;
    } else {
      const triggers = asRecord(input.triggerSettings);
      const next: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(triggers)) {
        if (key === "enabled") {
          setNestedBoolean(next, "triggerSettings", key, value);
        } else if (key === "mode") {
          setNestedEnum(next, "triggerSettings", key, value, ["interval", "event", "both"]);
        } else if (key === "fallbackIntervalMinutes") {
          setNestedNumber(next, "triggerSettings", key, value, { min: 0 });
        } else if (key === "eventRunMode") {
          setNestedEnum(next, "triggerSettings", key, value, ["full", "close_only"]);
        }
      }
      patchRecord.triggerSettings = next;
    }
  }

  if (Object.keys(patch).length === 0) throw new MobileCommandValidationError("policy.patch has no allowed fields.");
  return patch;
}
/**
 * Validate a position.close / position.trim payload. The EXIT SIZE is deliberately re-checked
 * against the FRESH broker position at execution time (an oversize at queue time would just be a
 * stale read the moment the queue drains); queue time only rejects malformed bounds: fraction in
 * (0, 1], quantity > 0, never both. `requireSize` makes position.trim carry an explicit size —
 * a trim without one would silently be a close. liveConfirmation is passed through as-is (the
 * unchanged LiveApprovalConfirmationError ceremony validates it at placement).
 */
function normalizePositionExitPayload(rawPayload: unknown, requireSize: boolean): Record<string, unknown> {
  const payload = asRecord(rawPayload);
  const symbol = normalizeSymbol(requireString(payload, "symbol"));
  if (!isValidAppSymbol(symbol)) throw new MobileCommandValidationError(`${symbol} is not supported by the equity universe.`);
  const fraction = optionalFiniteNumber(payload.fraction, "fraction", { min: 0, max: 1 });
  const quantity = optionalFiniteNumber(payload.quantity, "quantity", { min: 0 });
  if (fraction !== undefined && fraction <= 0) throw new MobileCommandValidationError("fraction must be greater than 0.");
  if (quantity !== undefined && quantity <= 0) throw new MobileCommandValidationError("quantity must be greater than 0.");
  if (fraction !== undefined && quantity !== undefined) {
    throw new MobileCommandValidationError("Provide either fraction or quantity, not both.");
  }
  if (requireSize && fraction === undefined && quantity === undefined) {
    throw new MobileCommandValidationError("position.trim requires a fraction (0-1] or an explicit quantity.");
  }
  const accountNumber = asOptionalString(payload.accountNumber, 64);
  // Retry-only: the card id the first attempt's PositionExitStagedError returned. Validated
  // server-side at execution (must be THIS user's still-pending phone-exit card for the same
  // symbol) — it is a pointer, not a capability.
  const proposalId = asOptionalString(payload.proposalId, 64);
  const liveConfirmation = asRecord(payload.liveConfirmation);
  return {
    symbol,
    ...(fraction !== undefined ? { fraction } : {}),
    ...(quantity !== undefined ? { quantity } : {}),
    ...(accountNumber ? { accountNumber } : {}),
    ...(proposalId ? { proposalId } : {}),
    ...(Object.keys(liveConfirmation).length > 0 ? { liveConfirmation } : {})
  };
}

function normalizeCommandPayload(commandType: MobileCommandType, rawPayload: unknown): Record<string, unknown> {
  const payload = asRecord(rawPayload);
  switch (commandType) {
    case "strategy.run_once":
    case "strategy.start":
    case "strategy.stop":
    case "strategy.close_only":
    case "strategy.liquidating":
    case "notification.test":
      return {};
    case "proposal.approve": {
      const proposalId = requireString(payload, "proposalId");
      const liveConfirmation = asRecord(payload.liveConfirmation);
      return Object.keys(liveConfirmation).length > 0 ? { proposalId, liveConfirmation } : { proposalId };
    }
    case "proposal.reject":
    case "proposal.retry_red_team":
      return { proposalId: requireString(payload, "proposalId") };
    case "account.activate":
      return { accountId: requireString(payload, "accountId") };
    case "order.cancel": {
      const orderId = requireString(payload, "orderId", 128);
      // Optional, and verified server-side when present: the account the phone BELIEVED it was
      // looking at. A client that sends it gets a refusal instead of a cancel landing on whatever
      // account happens to be selected by the time the command runs.
      const accountNumber = asOptionalString(payload.accountNumber, 64);
      return accountNumber ? { orderId, accountNumber } : { orderId };
    }
    case "order.replace_at_market": {
      const orderId = requireString(payload, "orderId", 128);
      const accountNumber = asOptionalString(payload.accountNumber, 64);
      const liveConfirmation = asRecord(payload.liveConfirmation);
      return {
        orderId,
        ...(accountNumber ? { accountNumber } : {}),
        ...(Object.keys(liveConfirmation).length > 0 ? { liveConfirmation } : {})
      };
    }
    case "position.close":
      return normalizePositionExitPayload(payload, false);
    case "position.trim":
      return normalizePositionExitPayload(payload, true);
    case "watchlist.add":
    case "watchlist.remove": {
      const symbol = normalizeSymbol(requireString(payload, "symbol"));
      if (!isValidAppSymbol(symbol)) throw new MobileCommandValidationError(`${symbol} is not supported by the equity universe.`);
      return { symbol };
    }
    case "alert.create": {
      const symbol = normalizeSymbol(requireString(payload, "symbol"));
      const op = requireString(payload, "op");
      const price = finiteNumber(payload.price, "price", { min: 0.01 });
      const note = asOptionalString(payload.note, 500);
      return { symbol, op, price, ...(note ? { note } : {}) };
    }
    case "alert.delete":
      return { alertId: requireString(payload, "alertId") };
    case "policy.patch": {
      const patch = normalizePolicyPatch(payload.patch ?? payload);
      // Optional, and verified server-side when present: the values the phone BELIEVED were
      // current for the fields it is changing. A client that sends them gets a refusal instead
      // of a patch landing on a policy that moved while the command sat in the queue.
      const expectedCurrent = normalizePolicyPreconditions(payload.expectedCurrent);
      return expectedCurrent ? { patch, expectedCurrent } : { patch };
    }
    case "consent.set":
      if (payload.accepted !== true) {
        throw new MobileCommandValidationError("Accepting the current terms and shared data pool is required.");
      }
      return { accepted: true };
    default: {
      const _exhaustive: never = commandType;
      throw new MobileCommandValidationError(`Unsupported command: ${String(_exhaustive)}`);
    }
  }
}

export function queueMobileCommand(input: {
  userId: string;
  commandType: MobileCommandType;
  payload?: unknown;
  idempotencyKey?: unknown;
  client?: unknown;
  now?: Date;
}): { command: PublicMobileCommand; deduped: boolean } {
  const payload = normalizeCommandPayload(input.commandType, input.payload);
  const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
  const client = normalizeClientInfo(input.client);
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const database = getDb();
  const create = database.transaction(() => {
    if (idempotencyKey) {
      const existing = database
        .prepare("SELECT * FROM mobile_commands WHERE user_id = ? AND idempotency_key = ?")
        .get(input.userId, idempotencyKey) as Record<string, unknown> | undefined;
      if (existing) return { record: commandFromRow(existing), deduped: true };
    }

    const id = crypto.randomUUID();
    database
      .prepare(
        `INSERT INTO mobile_commands
          (id, user_id, idempotency_key, command_type, status, payload, result, error, client, created_at, queued_at, updated_at)
         VALUES (?, ?, ?, ?, 'queued', ?, NULL, NULL, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.userId,
        idempotencyKey ?? null,
        input.commandType,
        JSON.stringify(payload),
        client ? JSON.stringify(client) : null,
        nowIso,
        nowIso,
        nowIso
      );
    const row = database.prepare("SELECT * FROM mobile_commands WHERE id = ?").get(id) as Record<string, unknown>;
    return { record: commandFromRow(row), deduped: false };
  });

  const { record, deduped } = create() as { record: MobileCommandRecord; deduped: boolean };
  if (!deduped) {
    audit(
      "mobile_command_queued",
      {
        commandId: record.id,
        commandType: record.commandType,
        hasIdempotencyKey: Boolean(record.idempotencyKey),
        payload: redactPayloadForResponse(record.commandType, record.payload),
        client: record.client
      },
      input.userId
    );
    emitMobileCommandEvent(record);
  }
  return { command: toPublicMobileCommand(record), deduped };
}

export function getMobileCommand(id: string, userId: string): PublicMobileCommand | undefined {
  const row = getDb()
    .prepare("SELECT * FROM mobile_commands WHERE id = ? AND user_id = ?")
    .get(id, userId) as Record<string, unknown> | undefined;
  return row ? toPublicMobileCommand(commandFromRow(row)) : undefined;
}

function getMobileCommandRecord(id: string, userId?: string): MobileCommandRecord | undefined {
  const row = userId
    ? (getDb().prepare("SELECT * FROM mobile_commands WHERE id = ? AND user_id = ?").get(id, userId) as Record<string, unknown> | undefined)
    : (getDb().prepare("SELECT * FROM mobile_commands WHERE id = ?").get(id) as Record<string, unknown> | undefined);
  return row ? commandFromRow(row) : undefined;
}

export function listMobileCommands(input: {
  userId: string;
  status?: MobileCommandStatus;
  limit?: number;
}): PublicMobileCommand[] {
  // A limit that is not a finite number (NaN survives both clamps below) is bound as a double
  // SQLite refuses with "datatype mismatch", so it falls back to the default page.
  const requestedLimit = typeof input.limit === "number" && Number.isFinite(input.limit) ? input.limit : 50;
  const limit = Math.min(Math.max(Math.floor(requestedLimit), 1), 200);
  const rows = input.status
    ? (getDb()
        .prepare("SELECT * FROM mobile_commands WHERE user_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?")
        .all(input.userId, input.status, limit) as Record<string, unknown>[])
    : (getDb()
        .prepare("SELECT * FROM mobile_commands WHERE user_id = ? ORDER BY created_at DESC LIMIT ?")
        .all(input.userId, limit) as Record<string, unknown>[]);
  return rows.map(commandFromRow).map(toPublicMobileCommand);
}

function claimNextQueuedCommand(): MobileCommandRecord | undefined {
  const database = getDb();
  const nowIso = new Date().toISOString();
  const claim = database.transaction(() => {
    const row = database
      .prepare("SELECT * FROM mobile_commands WHERE status = 'queued' ORDER BY queued_at ASC LIMIT 1")
      .get() as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const id = String(row.id);
    const info = database
      .prepare("UPDATE mobile_commands SET status = 'running', started_at = ?, updated_at = ? WHERE id = ? AND status = 'queued'")
      .run(nowIso, nowIso, id);
    if (info.changes !== 1) return undefined;
    return commandFromRow(database.prepare("SELECT * FROM mobile_commands WHERE id = ?").get(id) as Record<string, unknown>);
  });
  return claim() as MobileCommandRecord | undefined;
}

function finishCommand(command: MobileCommandRecord, status: "succeeded" | "failed", result: unknown, error?: string): MobileCommandRecord {
  const nowIso = new Date().toISOString();
  const database = getDb();
  const args = [status, result === undefined ? null : JSON.stringify(result), error ?? null, nowIso, nowIso, command.id, command.userId] as const;
  // The `AND status = 'running'` guard exists to DETECT (not to lose) the race with
  // markStaleRunningMobileCommands: a command that outlived the stale threshold while still
  // genuinely executing gets stamped 'failed'/"outcome unknown" by the sweep, and then this worker
  // reports in with the real outcome. Without the guard the overwrite is silent, and the audit
  // trail shows an unexplained mobile_command_crashed -> mobile_command_succeeded pair for the
  // same commandId.
  const info = database
    .prepare(
      "UPDATE mobile_commands SET status = ?, result = ?, error = ?, finished_at = ?, updated_at = ? WHERE id = ? AND user_id = ? AND status = 'running'"
    )
    .run(...args);
  if (info.changes === 0) {
    const superseded = getMobileCommandRecord(command.id, command.userId);
    // The row can also be gone entirely (account deletion swept mobile_commands mid-flight). There
    // is nothing left to correct or emit; hand the caller the in-memory outcome so the normal
    // return contract holds.
    if (!superseded) return { ...command, status, result, error, finishedAt: nowIso, updatedAt: nowIso };
    // The worker's outcome supersedes the sweep's guess: the sweep only ever knew "this looked
    // dead", whereas the worker knows whether the broker call actually happened. Leaving the
    // operator with "outcome unknown" for a command we can fully account for would be the less
    // honest record. Receipt the correction first so the crashed->terminal sequence is explained.
    audit(
      "mobile_command_late_completion",
      {
        commandId: command.id,
        commandType: command.commandType,
        supersededStatus: superseded.status,
        supersededError: superseded.error,
        status,
        error
      },
      command.userId
    );
    database
      .prepare(
        "UPDATE mobile_commands SET status = ?, result = ?, error = ?, finished_at = ?, updated_at = ? WHERE id = ? AND user_id = ?"
      )
      .run(...args);
  }
  const updated = getMobileCommandRecord(command.id, command.userId)!;
  audit(
    status === "succeeded" ? "mobile_command_succeeded" : "mobile_command_failed",
    {
      commandId: command.id,
      commandType: command.commandType,
      error,
      result: status === "succeeded" ? summarizeResult(result) : undefined
    },
    command.userId
  );
  emitMobileCommandEvent(updated);
  return updated;
}

function cancelQueuedRiskIncreasingCommands(
  userId: string,
  exceptCommandId: string,
  protectiveCommandType: MobileCommandType
): PublicMobileCommand[] {
  const database = getDb();
  const nowIso = new Date().toISOString();
  const placeholders = RISK_INCREASING_QUEUED_COMMAND_TYPES.map(() => "?").join(",");
  const cancelled = database.transaction(() => {
    const rows = database.prepare(`
      SELECT id
        , command_type
        , payload
      FROM mobile_commands
      WHERE user_id = ?
        AND id <> ?
        AND status = 'queued'
        AND command_type IN (${placeholders})
      ORDER BY queued_at ASC
    `).all(userId, exceptCommandId, ...RISK_INCREASING_QUEUED_COMMAND_TYPES) as Array<{
      id: string;
      command_type: MobileCommandType;
      payload: string;
    }>;
    const update = database.prepare(`
      UPDATE mobile_commands
      SET status = 'cancelled', error = ?, finished_at = ?, updated_at = ?
      WHERE id = ? AND user_id = ? AND status = 'queued'
    `);
    const records: MobileCommandRecord[] = [];
    for (const row of rows) {
      // A queued approval may be an exit: preserve sell/cover approvals only while Close-only
      // or Liquidating is being applied, so those containment modes can still reduce risk. A
      // full Stop must cancel every queued approval, including exits, because it promises no
      // additional broker submission. An approval whose proposal has disappeared is stale work.
      if (protectiveCommandType !== "strategy.stop" && row.command_type === "proposal.approve") {
        let proposalId: string | undefined;
        try {
          const payload = JSON.parse(row.payload) as Record<string, unknown>;
          proposalId = typeof payload.proposalId === "string" ? payload.proposalId : undefined;
        } catch {
          // Malformed queued payloads cannot execute a valid approval, so they remain cancellable.
        }
        const proposal = proposalId ? getProposal(proposalId, userId) : undefined;
        if (proposal && (proposal.proposal.side === "sell" || proposal.proposal.side === "cover")) {
          continue;
        }
      }
      const reason = `Cancelled because ${protectiveCommandType} took immediate effect.`;
      const result = update.run(reason, nowIso, nowIso, row.id, userId);
      if (result.changes !== 1) continue;
      const updated = getMobileCommandRecord(row.id, userId);
      if (updated) records.push(updated);
    }
    return records;
  })() as MobileCommandRecord[];

  for (const command of cancelled) {
    audit(
      "mobile_command_cancelled_by_protective_state",
      {
        commandId: command.id,
        commandType: command.commandType,
        protectiveCommandType,
        error: command.error
      },
      userId
    );
    emitMobileCommandEvent(command);
  }
  return cancelled.map(toPublicMobileCommand);
}

function summarizeResult(result: unknown): unknown {
  if (!result || typeof result !== "object") return result;
  const obj = result as Record<string, unknown>;
  return {
    ok: obj.ok,
    status: obj.status,
    outcome: obj.outcome,
    reasons: obj.reasons,
    runId: obj.runId,
    proposalId: obj.proposalId,
    orderId: obj.orderId,
    removed: obj.removed,
    symbol: obj.symbol
  };
}

async function setStrategyState(userId: string, state: SystemState): Promise<{ ok: true; systemState: SystemState }> {
  const policy = getPolicy(userId);
  // Active is the only state that can authorize new strategy work. The three containment states
  // must remain available even when a user has an incomplete universe: they are the path to stop
  // future submissions or allow only exits for an already-held account.
  if (state === "active") {
    if (!policy.accountNumber) throw new Error("Select an account before changing strategy state.");
    if (policy.includedIndices.length === 0 && policy.additionalSymbols.length === 0) {
      throw new Error("Select at least one base index or additional watchlist symbol before changing strategy state.");
    }
  }
  if (state === "active") {
    const account = (await getBrokerGateway(policy, userId).getAccounts()).find((item) => item.accountNumber === policy.accountNumber);
    if (!account) throw new Error("Selected account is not available.");
    if (!account.agenticAllowed) throw new Error("Selected account is not agentic_allowed.");
  }
  const next = { ...policy, systemState: state } as TradingPolicy & { enabled?: boolean };
  if (state === "halted") next.enabled = false;
  setPolicy(next, userId);
  if (state === "halted") {
    // Owner Stop on top of a broker-health auto-pause: the halt is now the owner's, so a later
    // healthy probe must never auto-resume it (board 687a5fb4).
    releaseBrokerPlacementPauseToOwner({
      userId,
      connectedAccountId: policy.connectedAccountId,
      accountNumber: policy.accountNumber,
      source: "mobile/strategy.stop"
    });
  }
  audit("mobile_strategy_state", { from: policy.systemState, to: state }, userId);
  return { ok: true, systemState: state };
}

/** Stored value as a precondition compares it: absent and null are the same "not set". */
function policyPreconditionActual(value: unknown): PolicyPreconditionValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "string") return value;
  // Not a scalar, so it cannot equal any accepted expectation. Reported as-is in the receipt.
  return String(value);
}

function describePreconditionValue(value: PolicyPreconditionValue): string {
  return value === null ? "not set" : String(value);
}

function applyPolicyPatch(
  userId: string,
  patch: Partial<TradingPolicy>,
  expectedCurrent?: Record<string, PolicyPreconditionValue>
): { ok: true; policy: TradingPolicy } {
  const current = getPolicy(userId);
  // Fail closed BEFORE anything is merged: a mismatch means the policy moved between the tap and
  // this write, so the whole patch is refused. Never partially applied, never silently applied.
  for (const [field, expected] of Object.entries(expectedCurrent ?? {})) {
    const actual = policyPreconditionActual((current as unknown as Record<string, unknown>)[field]);
    if (actual === expected) continue;
    audit(
      "mobile_policy_patch_precondition_mismatch",
      { field, expected, actual, fields: Object.keys(patch) },
      userId,
      current.connectedAccountId
    );
    throw new PolicyPatchPreconditionError(
      `${field} changed since this was sent — it is ${describePreconditionValue(actual)} now, not the ${describePreconditionValue(expected)} this change was based on.  Nothing was changed.`,
      { field, expected, actual }
    );
  }
  // Bridged delivery pref (see normalizePolicyPatch): pop `watchlistDigestEnabled` out of the
  // notificationSettings subset BEFORE anything merges, write it to the notification_prefs row
  // through the same setter the web's POST /api/notifications uses, and leave the policy blob
  // untouched — notification_prefs stays the digest's single source of truth, so a value the
  // phone wrote can never disagree with the flag watchlist-digest.ts actually reads.
  const notificationSettingsRecord = { ...(patch.notificationSettings ?? {}) } as Record<string, unknown>;
  const bridgedDigestEnabled = notificationSettingsRecord.watchlistDigestEnabled;
  delete notificationSettingsRecord.watchlistDigestEnabled;
  const notificationSettingsPatch = notificationSettingsRecord as Partial<TradingPolicy["notificationSettings"]>;
  if (typeof bridgedDigestEnabled === "boolean") {
    setNotifyPrefs(userId, { watchlistDigestEnabled: bridgedDigestEnabled });
  }
  const next: TradingPolicy = {
    ...current,
    ...patch,
    riskRules: { ...current.riskRules, ...(patch.riskRules ?? {}) },
    notificationSettings: {
      ...current.notificationSettings,
      ...(notificationSettingsPatch ?? {}),
      enabledEvents: notificationSettingsPatch?.enabledEvents ?? current.notificationSettings.enabledEvents
    },
    taxSettings: { ...DEFAULT_TAX_SETTINGS, ...(current.taxSettings ?? {}), ...(patch.taxSettings ?? {}) },
    tuning: { ...(current.tuning ?? {}), ...(patch.tuning ?? {}) },
    universeFloor: { ...(current.universeFloor ?? {}), ...(patch.universeFloor ?? {}) },
    triggerSettings: { ...(current.triggerSettings ?? {}), ...(patch.triggerSettings ?? {}) }
  };
  // CLEAR application (see the clear-semantics note in normalizePolicyPatch): a
  // top-level patch entry whose value is null deletes the key from the merged
  // policy, so mergePolicy refills the shipped default on read — the web's
  // stripNullsDeep end state.  A nested object patch entry deletes any subkey
  // whose patch value is null from the merged sub-object.  The single exemption
  // is maxOrderPctOfOvernightVolume: its null stays stored verbatim (the #5591
  // contract — cleared + cap on = overnight openings block).
  const nextRecord = next as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      if (key !== "maxOrderPctOfOvernightVolume") delete nextRecord[key];
      continue;
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const merged = nextRecord[key];
      if (merged && typeof merged === "object" && !Array.isArray(merged)) {
        const mergedRecord = merged as Record<string, unknown>;
        for (const [subKey, subValue] of Object.entries(value)) {
          if (subValue === null) delete mergedRecord[subKey];
        }
      }
    }
  }
  if (next.systemState === "active") {
    if (!next.accountNumber) throw new Error("Select an account before enabling autonomy.");
    if ((next.includedIndices?.length ?? 0) === 0 && (next.additionalSymbols?.length ?? 0) === 0) {
      throw new Error("Select at least one base index or additional watchlist symbol before enabling autonomy.");
    }
  }
  if (next.riskRules) normalizeExclusivePolicyCaps(next, patch);
  setPolicy(next, userId);
  audit(
    "mobile_policy_patch",
    {
      fields: Object.keys(patch),
      ...(typeof bridgedDigestEnabled === "boolean" ? { bridgedFields: ["notificationSettings.watchlistDigestEnabled"] } : {}),
      ...(expectedCurrent ? { guardedFields: Object.keys(expectedCurrent) } : {})
    },
    userId
  );
  return { ok: true, policy: getPolicy(userId) };
}

/**
 * Same failure as ProposalNotPlacedError plus the staged card's id: for phone position exits the
 * client needs it to drive the unchanged proposal.approve ceremony (or inspect the card) after a
 * busy/blocked placement.
 */
class ProposalNotPlacedWithCardError extends ProposalNotPlacedError {
  readonly proposalId: string;

  constructor(result: PlacementOutcome, proposalId: string) {
    super(result);
    this.name = "ProposalNotPlacedError";
    this.proposalId = proposalId;
  }
}

/**
 * Shared account-staleness refusal (OD-10d phone trade commands): when the phone names the account
 * it BELIEVED was selected, and the selection has moved by execution time, refuse rather than act
 * on a different account's positions. Mirrors `expectedAccountNumber` in src/lib/order-cancel.ts.
 */
function assertExpectedAccount(
  command: MobileCommandRecord,
  policy: TradingPolicy,
  auditKind: string
): void {
  const expected = typeof command.payload.accountNumber === "string" ? command.payload.accountNumber : undefined;
  if (!expected || expected === policy.accountNumber) return;
  audit(
    auditKind,
    { commandId: command.id, expected, selected: policy.accountNumber ?? null },
    command.userId
  );
  throw new Error(
    "The selected account changed since this was sent — nothing was placed or cancelled.  Switch back to the original account and try again."
  );
}

/**
 * `position.close` / `position.trim` (owner OD-10d, Nov 24 2026): the phone's Close and Trim row
 * actions, routed through the EXISTING order rail — no second placement implementation, no
 * universe-widening. The handler resolves the fresh broker position, sizes a market exit from the
 * HELD quantity (SELL closes a long, COVER closes a short), stages it as a `proposed` card via the
 * same insertProposal -> executeProposal rail the chat-draft bridge uses, and lets that rail run
 * the whole approval machinery unchanged: strategy lock, account/position re-reads, held-exit
 * availability, broker review, the position-invariant choke point, placement receipts, and — for
 * live accounts whose policy requires it — the SAME typed-confirmation ceremony as proposal.approve
 * (assertLiveApprovalConfirmation via executeProposal; `policy.requireTypedConfirmation` is the
 * owner-adjustable off-switch and this command honours it exactly as the web card does).
 *
 * The staged card is keyed to the COMMAND id via a deterministic runId, so a retry of the same
 * command row re-uses the card instead of minting a second exit order.
 */
async function runPositionExit(command: MobileCommandRecord, trim: boolean): Promise<unknown> {
  const { userId, payload } = command;
  const symbol = String(payload.symbol);
  const policy = getPolicy(userId);
  assertExpectedAccount(command, policy, "mobile_position_exit_account_mismatch");
  if (!policy.accountNumber) throw new Error("Select an account before exiting a position.");
  const activeAccount = getActiveConnectedAccount(userId);
  const executionState = deriveExecutionState(policy, activeAccount);
  const executionMode = executionState.mode;
  if (!executionMode) {
    throw new Error("No connected account. Connect a broker account before trading from the phone.");
  }
  const gateway = getBrokerGateway(policy, userId);
  // Fresh placement-time read — the same source the position invariant trusts.
  const positions = await gateway.getEquityPositions(policy.accountNumber);
  const held = heldPositionFor(positions, symbol);
  const signedQuantity = held.signedQuantity;
  if (!(Math.abs(signedQuantity) > 1e-9)) {
    throw new Error(`No open ${symbol} position in the selected account.  Nothing was placed.`);
  }
  const side: "sell" | "cover" = signedQuantity > 0 ? "sell" : "cover";
  const heldQuantity = Math.abs(signedQuantity);

  let quantity: number;
  if (payload.quantity !== undefined) {
    quantity = Number(payload.quantity);
  } else if (payload.fraction !== undefined) {
    const raw = heldQuantity * Number(payload.fraction);
    // Floor whole-share positions down to whole shares (never sell more than held because of a
    // rounding bump); fractional holdings keep 6-decimal parity with the position math elsewhere.
    quantity = Number.isInteger(heldQuantity) ? Math.floor(raw + 1e-9) : Math.round(raw * 1e6) / 1e6;
  } else {
    quantity = heldQuantity; // close: the broker's own whole-position number, no arithmetic
  }
  if (quantity > heldQuantity + 1e-9) {
    throw new Error(
      `That exit is sized for ${quantity} ${symbol} shares but only ${heldQuantity} are held${trim ? " for this trim" : ""}.  Nothing was placed.`
    );
  }
  if (!(quantity > 0)) {
    throw new Error("This trim rounds to zero shares — use a larger fraction or quantity.  Nothing was placed.");
  }

  const runId = `mobile:${command.commandType}:${command.id}`;
  let proposalId = findProposalIdByRunId(runId, userId) ?? undefined;
  // Second-attempt path: the client names the card its PositionExitStagedError surfaced. Reuse it
  // ONLY if it is verifiably this user's still-pending phone-exit card for this same symbol — a
  // pointer that must match the command, never a free pass to execute an arbitrary proposal.
  const requestedId = asOptionalString(payload.proposalId, 64);
  // The documented reuse contract: the named card must be a still-proposed PHONE-EXIT card of the
  // SAME command type (close cannot reuse a trim's card or vice versa), the SAME computed side and
  // the SAME symbol. The old gate only checked the loose "mobile:position." prefix, so a trim could
  // execute a staged full close — the money-path case that must not happen (Kody 68BAOx). An exact
  // runId match is too strict: a confirming retry is a NEW command row, so runId always differs.
  let executedQuantity = quantity;
  if (!proposalId && requestedId) {
    const existing = getProposal(requestedId, userId);
    const isSameTypeCard = existing !== undefined && existing.runId.startsWith(`mobile:${command.commandType}:`);
    const sameSide = existing !== undefined && existing.proposal.side === side;
    const sameSymbol = existing !== undefined && normalizeSymbol(existing.proposal.symbol) === normalizeSymbol(symbol);
    if (existing && existing.status === "proposed" && isSameTypeCard && sameSide && sameSymbol) {
      proposalId = requestedId;
      // Report the size the reused card will actually place, not the freshly recomputed one —
      // live held can drift between staging and the retry tap (Kody 68A90W).
      executedQuantity = existing.proposal.quantity ?? quantity;
    } else {
      throw new Error(
        existing && existing.status !== "proposed"
          ? `That staged exit is already ${existing.status} — check Activity before retrying; nothing new was placed.`
          : "That staged exit card does not belong to this command.  Nothing was placed."
      );
    }
  }
  let stagedNow = false;
  if (!proposalId) {
    proposalId = crypto.randomUUID();
    const proposal: TradeProposal = {
      symbol,
      side,
      type: "market",
      quantity,
      timeInForce: "gfd",
      marketHours: "regular_hours",
      rationale: trim
        ? `Trim ${symbol} via phone (${quantity} of ${heldQuantity} held shares, ${command.commandType}).`
        : `Close ${symbol} via phone (${side} ${quantity} held shares).`,
      tradeThesisTag: "Manual-Phone",
      entryMarketRegime: "Manual"
    };
    // Advisory pre-review so the staged card carries an honest estimatedNotional for the live
    // typed-confirmation notional check; a review failure must not block staging — executeProposal
    // re-reviews at placement regardless.
    let review: Awaited<ReturnType<typeof gateway.reviewEquityOrder>> | undefined;
    try {
      review = await gateway.reviewEquityOrder({ accountNumber: policy.accountNumber, ...proposal });
    } catch {
      review = undefined;
    }
    const estimatedNotional =
      review && typeof review.estimatedNotional === "number" && review.estimatedNotional > 0 ? review.estimatedNotional : undefined;
    insertProposal({
      userId,
      id: proposalId,
      runId,
      accountNumber: policy.accountNumber,
      proposal,
      decision: { approved: true, reasons: [] },
      review,
      estimatedNotional,
      status: "proposed",
      tradeThesisTag: proposal.tradeThesisTag,
      entryMarketRegime: proposal.entryMarketRegime,
      executionMode
    });
    stagedNow = true;
    audit(
      "mobile_position_exit_staged",
      { commandId: command.id, proposalId, symbol, side, quantity, heldQuantity, trim: trim === true, mode: executionMode },
      userId,
      policy.connectedAccountId
    );
  }

  try {
    const result = await executeProposal(proposalId, userId, {
      liveConfirmation: payload.liveConfirmation as LiveApprovalConfirmation | undefined
    });
    const placement = resolvePlacementOutcome(result);
    if (!PLACED_APPROVAL_STATUSES.has(result.status)) {
      throw new ProposalNotPlacedWithCardError(placement, proposalId);
    }
    return { ...placement, proposalId, symbol, side, quantity: executedQuantity, ...(stagedNow ? {} : { reusedStagedCard: true }) };
  } catch (error) {
    if (error instanceof LiveApprovalConfirmationError) {
      // Live + typed-confirmation policy: the card is staged and pending; the unchanged
      // proposal.approve ceremony is the next tap. Surface the proposalId so the phone can drive
      // it (or re-send this command with liveConfirmation for the single-tap path).
      throw new PositionExitStagedError(proposalId, error.reasons, error.expectedText);
    }
    if (stagedNow) {
      // A hard failure must not leave an actionable 'proposed' card in the queue that the user
      // never consciously approved (Kody 68A90a). executeProposal marks its own terminal states;
      // this only sweeps the card if it is somehow still proposed.
      const card = getProposal(proposalId, userId);
      if (card?.status === "proposed") {
        updateProposalStatus(proposalId, "blocked", undefined, undefined, undefined, userId, undefined, error instanceof Error ? error.message : "Phone exit failed.");
      }
    }
    throw error;
  }
}

async function runCommand(command: MobileCommandRecord): Promise<unknown> {
  const payload = command.payload;
  switch (command.commandType) {
    case "strategy.run_once": {
      const result = await runStrategyOnce(command.userId, { manual: true });
      if (result.status === "failed") throw new Error(result.summary || "Strategy run failed.");
      return result;
    }
    case "strategy.start":
      return setStrategyState(command.userId, "active");
    case "strategy.stop":
      return setStrategyState(command.userId, "halted");
    case "strategy.close_only":
      return setStrategyState(command.userId, "close_only");
    case "strategy.liquidating":
      return setStrategyState(command.userId, "liquidating");
    case "proposal.approve": {
      const result = await executeProposal(String(payload.proposalId), command.userId, {
        liveConfirmation: payload.liveConfirmation as LiveApprovalConfirmation | undefined
      });
      const placement = resolvePlacementOutcome(result);
      if (!PLACED_APPROVAL_STATUSES.has(result.status)) {
        throw new ProposalNotPlacedError(placement);
      }
      return placement;
    }
    case "proposal.reject": {
      const proposalId = String(payload.proposalId);
      if (!getProposal(proposalId, command.userId)) throw new Error("Proposal not found.");
      rejectProposal(proposalId, command.userId);
      return { ok: true, status: "rejected", proposalId };
    }
    case "proposal.retry_red_team":
      return retryProposalRedTeam(String(payload.proposalId), command.userId);
    case "account.activate": {
      const accountId = String(payload.accountId);
      setActiveConnectedAccount(accountId, command.userId);
      audit("mobile_account_activate", { accountId }, command.userId);
      return { ok: true, activeAccount: listConnectedAccounts(command.userId).find((account) => account.id === accountId) };
    }
    case "order.cancel": {
      // Same implementation the console's POST /api/orders/cancel runs — lease-interleave receipt,
      // time-bounded dust advisory, audit trail, dashboard event and all. `requireWorkingOrder`
      // asks it to resolve the order inside THIS user's selected account first, because a mobile
      // failure is read as text on a phone minutes later and has to say something true; account
      // isolation itself does not rest on that read (the cancel is always scoped to the requesting
      // user's own selected account and their own broker credentials).
      const orderId = String(payload.orderId);
      const expectedAccountNumber = typeof payload.accountNumber === "string" ? payload.accountNumber : undefined;
      const result = await cancelWorkingOrder({
        userId: command.userId,
        orderId,
        expectedAccountNumber,
        requireWorkingOrder: true,
        source: "mobile"
      });
      return {
        ok: true,
        status: result.state,
        orderId: result.orderId ?? orderId,
        ...(result.symbol ? { symbol: result.symbol } : {}),
        ...(result.dustWarning ? { dustWarning: result.dustWarning } : {})
      };
    }
    case "order.replace_at_market": {
      // The console's Replace-at-Market (POST /api/orders/replace-market) verbatim: the SAME
      // replacement state machine (cancel the stale limit, poll its settlement, place the unfilled
      // remainder at market), the SAME account mutation lease fencing, the SAME built-in live
      // confirmation (MarketReplaceConfirmationError, phrase `REPLACE LIVE <SYMBOL>`). No second
      // replacement implementation lives here.
      const orderId = String(payload.orderId);
      const policy = getPolicy(command.userId);
      assertExpectedAccount(command, policy, "mobile_replace_market_account_mismatch");
      if (!policy.accountNumber) throw new Error("No selected account.");
      const outcome = await withAccountMutation(
        {
          userId: command.userId,
          accountNumber: policy.accountNumber,
          connectedAccountId: policy.connectedAccountId,
          lane: "manual-replace",
          waitMs: LANE_WAITS.manualReplace
        },
        (ctx) =>
          replaceStaleLimitOrderWithMarket({
            userId: command.userId,
            policy: { ...policy, accountNumber: policy.accountNumber as string },
            activeAccount: getActiveConnectedAccount(command.userId),
            gateway: getBrokerGateway(policy, command.userId),
            orderId,
            liveConfirmation: payload.liveConfirmation as MarketReplaceConfirmation | undefined,
            fence: ctx.assertOwned
          })
      );
      if (!outcome.acquired) {
        throw new Error(
          `Another broker operation (${outcome.busy.activeOperation}) is in progress for this account. Retry in ~${outcome.busy.retryAfterSeconds}s.`
        );
      }
      audit(
        "mobile_order_replace_at_market",
        { commandId: command.id, orderId, ...outcome.value },
        command.userId,
        policy.connectedAccountId
      );
      return { ok: true, orderId, ...outcome.value };
    }
    case "position.close":
      return runPositionExit(command, false);
    case "position.trim":
      return runPositionExit(command, true);
    case "watchlist.add": {
      const item = addToWatchlist(command.userId, String(payload.symbol));
      return { ok: true, ...item };
    }
    case "watchlist.remove": {
      const symbol = String(payload.symbol);
      return { ok: true, symbol, removed: removeFromWatchlist(command.userId, symbol) };
    }
    case "alert.create": {
      const result = createAlert(command.userId, {
        symbol: String(payload.symbol),
        op: String(payload.op),
        price: Number(payload.price),
        note: typeof payload.note === "string" ? payload.note : undefined
      });
      if ("error" in result) throw new Error(result.error);
      return { ok: true, alert: result };
    }
    case "alert.delete": {
      const alertId = String(payload.alertId);
      return { ok: true, alertId, removed: removeAlert(command.userId, alertId) };
    }
    case "policy.patch":
      return applyPolicyPatch(
        command.userId,
        payload.patch as Partial<TradingPolicy>,
        payload.expectedCurrent as Record<string, PolicyPreconditionValue> | undefined
      );
    case "consent.set": {
      const legal = setLegalNoticeConsent(command.userId, true);
      const dataPool = setDataPoolConsent(command.userId, true);
      return { ok: true, legal, consent: dataPool };
    }
    case "notification.test":
      return {
        ok: true,
        results: await notify(command.userId, {
          title: "Test notification",
          body: "If you received this, your iPhone alert path is working.",
          kind: "test"
        })
      };
    default: {
      const _exhaustive: never = command.commandType;
      throw new Error(`Unsupported command: ${String(_exhaustive)}`);
    }
  }
}

function errorPayload(error: unknown): { message: string; result?: unknown } {
  if (error instanceof ProposalNotPlacedWithCardError) {
    return { message: error.message, result: { ...error.result, proposalId: error.proposalId } };
  }
  if (error instanceof ProposalNotPlacedError) {
    return { message: error.message, result: error.result };
  }
  if (error instanceof PositionExitStagedError) {
    // Same machine-readable shape as the existing LiveApprovalConfirmationError branch, plus the
    // staged card id — one client prompt handles proposal.approve and phone position exits alike.
    return {
      message: error.message,
      result: {
        error: error.code,
        proposalId: error.proposalId,
        staged: true,
        reasons: error.reasons,
        expectedText: error.expectedText
      }
    };
  }
  if (error instanceof MarketReplaceConfirmationError) {
    return {
      message: error.message,
      result: { error: "LIVE_CONFIRMATION_REQUIRED", reasons: error.reasons, expectedText: error.expectedText }
    };
  }
  if (error instanceof MarketReplacePreconditionError) {
    return { message: error.message, result: { error: "replace_precondition_failed" } };
  }
  if (error instanceof PolicyPatchPreconditionError) {
    return {
      message: error.message,
      result: {
        error: "policy_precondition_mismatch",
        field: error.field,
        expected: error.expected,
        actual: error.actual
      }
    };
  }
  if (error instanceof LiveApprovalConfirmationError) {
    return {
      message: error.message,
      result: { error: error.code, reasons: error.reasons, expectedText: error.expectedText }
    };
  }
  return { message: error instanceof Error ? error.message : "Mobile command failed." };
}

export async function executeMobileCommand(command: MobileCommandRecord): Promise<PublicMobileCommand> {
  try {
    const result = await runCommand(command);
    return toPublicMobileCommand(finishCommand(command, "succeeded", result));
  } catch (error) {
    const payload = errorPayload(error);
    return toPublicMobileCommand(finishCommand(command, "failed", payload.result, payload.message));
  }
}

/**
 * Runs an immediate mobile command outside the global sequential worker so it cannot stall behind
 * a long strategy.run_once (or any other queued command). Used for:
 * - Protective strategy state (stop / close_only / liquidating): Stop must remain authoritative
 *   while a run awaits providers. Cannot revoke a broker request that already crossed the
 *   submission boundary; placement re-reads durable state at its final pre-submit boundary.
 * - account.activate: pure active-pointer flip; must complete in the same request so mobile
 *   clients do not leave the Use / selector control spinning for the entire run_once duration.
 * - order.cancel: killing a rotting limit order is worth nothing if it lands after the run that
 *   was already ahead of it in the queue. Immediate, but NOT protective — it does not cancel the
 *   user's other queued work (see IMMEDIATE_MOBILE_COMMAND_TYPES).
 */
export async function executeMobileCommandImmediately(
  commandId: string,
  userId: string
): Promise<PublicMobileCommand> {
  const current = getMobileCommandRecord(commandId, userId);
  if (!current) throw new MobileCommandValidationError("Command not found.");
  if (!isImmediateMobileCommandType(current.commandType)) {
    throw new MobileCommandValidationError("Command is not an immediate action.");
  }
  if (current.status !== "queued") return toPublicMobileCommand(current);

  const nowIso = new Date().toISOString();
  const claimed = getDb().prepare(`
    UPDATE mobile_commands
    SET status = 'running', started_at = ?, updated_at = ?
    WHERE id = ? AND user_id = ? AND status = 'queued'
  `).run(nowIso, nowIso, commandId, userId);
  if (claimed.changes !== 1) {
    return getMobileCommand(commandId, userId) ?? toPublicMobileCommand(current);
  }

  const running = getMobileCommandRecord(commandId, userId)!;
  emitMobileCommandEvent(running);
  const completed = await executeMobileCommand(running);
  if (completed.status === "succeeded" && isImmediateProtectiveMobileCommandType(running.commandType)) {
    cancelQueuedRiskIncreasingCommands(userId, commandId, running.commandType);
  }
  return completed;
}

/** @deprecated Prefer executeMobileCommandImmediately — kept for existing test import sites. */
export async function executeProtectiveMobileCommandImmediately(
  commandId: string,
  userId: string
): Promise<PublicMobileCommand> {
  return executeMobileCommandImmediately(commandId, userId);
}

export async function processPendingMobileCommands(options: { limit?: number } = {}): Promise<{ processed: number }> {
  if (globalForMobileEvents.__mobileCommandWorkerInFlight) return { processed: 0 };
  globalForMobileEvents.__mobileCommandWorkerInFlight = true;
  let processed = 0;
  const limit = Math.min(Math.max(Math.floor(options.limit ?? 3), 1), 10);
  try {
    while (processed < limit) {
      const command = claimNextQueuedCommand();
      if (!command) break;
      emitMobileCommandEvent(command);
      await executeMobileCommand(command);
      processed += 1;
    }
    return { processed };
  } finally {
    globalForMobileEvents.__mobileCommandWorkerInFlight = false;
  }
}

/** Scoped to the requesting user (api-contract-web-ios:api-10) — this backlog gauge renders on
 *  the iOS Home/Activity screens as if it were "your commands"; unscoped, it silently counted
 *  every user's queued/running mobile commands, which would misattribute another user's activity
 *  as the signed-in user's own. */
export function mobileCommandBacklog(userId: string): { queued: number; running: number } {
  const rows = getDb()
    .prepare("SELECT status, COUNT(*) AS n FROM mobile_commands WHERE user_id = ? AND status IN ('queued','running') GROUP BY status")
    .all(userId) as Array<{ status: MobileCommandStatus; n: number }>;
  return {
    queued: rows.find((row) => row.status === "queued")?.n ?? 0,
    running: rows.find((row) => row.status === "running")?.n ?? 0
  };
}

// Mirrors STALE_RUN_THRESHOLD_MS in db-execution.ts, and for the same reason: the longest command
// here (strategy.run_once) wraps the very strategy run that threshold was raised to 30 min to
// accommodate, so anything tighter would re-create the 2026-07-08 incident on the mobile path.
// Consequence worth stating plainly: after a crash, a stranded command — and therefore the
// account-deletion blocker it feeds — clears in up to 30 minutes, not instantly.
const STALE_MOBILE_COMMAND_THRESHOLD_MS = 30 * 60_000;

// This string is read by a human on their phone, and it must not lie. The sweep knows only that
// the worker stopped reporting — it does NOT know whether the command ran. Saying "failed" here
// would tell an operator whose proposal.approve had already crossed the broker submission boundary
// that nothing happened, and the natural next action is a duplicate order. State the uncertainty
// and point at verification instead.
const STALE_MOBILE_COMMAND_ERROR =
  "Interrupted by a process restart while running. The outcome is UNKNOWN - this command may have completed, partly completed, or never started. Check your orders and settings before retrying; do not assume it did nothing.";

/**
 * Liveness evidence for a command that is already past the time cutoff. Returning true means "slow,
 * not dead" — the sweep must leave it alone. Only the two command types that can legitimately run
 * long have evidence to check; every other type is a single DB write or one bounded HTTP call, so
 * 30 minutes past `started_at` can only mean the worker process died.
 */
function staleMobileCommandStillAlive(
  db: ReturnType<typeof getDb>,
  row: { id: string; user_id: string; command_type: MobileCommandType; started_at: string; payload: string },
  cutoffIso: string
): boolean {
  if (row.command_type === "strategy.run_once") {
    // The command wraps runStrategyOnce, which inserts a strategy_runs row immediately. A run this
    // user started at/after the command claim and that is STILL 'running' is the command's own body
    // still executing. This deliberately reads the run's live status rather than its own clock: the
    // scheduler sweeps strategy_runs on the same tick with the same threshold and the same
    // audit-activity grace, so a run that is genuinely alive keeps its 'running' status and hands
    // that grace straight through to the command here. A concurrent unrelated run for the same user
    // would also grant grace — that errs toward not declaring a live command dead, which is the
    // side to err on.
    const liveRun = db
      .prepare("SELECT 1 FROM strategy_runs WHERE user_id = ? AND status = 'running' AND started_at >= ? LIMIT 1")
      .get(row.user_id, row.started_at);
    if (liveRun) return true;
  }
  if (row.command_type === "proposal.approve") {
    // The money-path case. executeProposal receipts every step of an approval under the proposal's
    // id (order_placement_uncertain, order_rejected_by_broker, proposal_approved, ...), so an
    // approval still emitting audit rows inside the lookback window is demonstrably mid-flight —
    // the same evidence markStaleRunningRuns uses via '$.runId'. Declaring a live approval dead is
    // the single worst outcome this sweep can produce: the operator reads "outcome unknown" while
    // the broker submission is still in progress, and the natural response is a duplicate order.
    let proposalId: string | undefined;
    try {
      const payload = JSON.parse(row.payload) as Record<string, unknown>;
      proposalId = typeof payload.proposalId === "string" ? payload.proposalId : undefined;
    } catch {
      // A malformed payload can't have executed an approval; fall through with no grace.
    }
    if (proposalId) {
      const recentActivity = db
        .prepare("SELECT 1 FROM audit_events WHERE json_extract(payload, '$.proposalId') = ? AND created_at >= ? LIMIT 1")
        .get(proposalId, cutoffIso);
      if (recentActivity) return true;
    }
  }
  if (row.command_type === "position.close" || row.command_type === "position.trim") {
    // The client-reuse path can name the staged card directly: if that card has moved past
    // 'proposed', the retry demonstrably ran through the rail (Kody 68BAU_).
    let namedId: string | undefined;
    try {
      const p = JSON.parse(row.payload) as Record<string, unknown>;
      namedId = typeof p.proposalId === "string" ? p.proposalId : undefined;
    } catch {
      // Malformed payload: fall through to the runId probe.
    }
    if (namedId) {
      const byNamed = db
        .prepare("SELECT status FROM trade_proposals WHERE id = ? AND user_id = ? LIMIT 1")
        .get(namedId, row.user_id) as { status: string } | undefined;
      if (byNamed && byNamed.status !== "proposed") {
        // Recency bound (Kody 68CJ9n): an OLD terminal card must not keep a stuck command
        // permanently alive — require audit evidence inside this lookback window.
        const recentNamed = db
          .prepare("SELECT 1 FROM audit_events WHERE json_extract(payload, '$.proposalId') = ? AND created_at >= ? LIMIT 1")
          .get(namedId, cutoffIso);
        if (recentNamed) return true;
      }
    }
    // The same money-path uncertainty as proposal.approve, but the proposalId is minted at
    // execution time, so it is recovered through the command-keyed runId (deterministic staging).
    // A staged card that has moved past 'proposed' (placed/blocked/executing) or that emitted
    // approval-lane receipts is demonstrably alive or already at the broker — declaring it dead
    // invites a duplicate exit order, exactly the failure the proposal.approve branch cites.
    const runId = `mobile:${row.command_type}:${row.id}`;
    const staged = db
      .prepare("SELECT id, status FROM trade_proposals WHERE run_id = ? AND user_id = ? LIMIT 1")
      .get(runId, row.user_id) as { id: string; status: string } | undefined;
    if (staged) {
      if (staged.status !== "proposed") {
        // Same recency bound as the named branch: a long-terminal staged card alone proves
        // nothing about whether THIS command is still mid-flight.
        const recentStaged = db
          .prepare("SELECT 1 FROM audit_events WHERE json_extract(payload, '$.proposalId') = ? AND created_at >= ? LIMIT 1")
          .get(staged.id, cutoffIso);
        if (recentStaged) return true;
      }
      const recentActivity = db
        .prepare("SELECT 1 FROM audit_events WHERE json_extract(payload, '$.proposalId') = ? AND created_at >= ? LIMIT 1")
        .get(staged.id, cutoffIso);
      if (recentActivity) return true;
    }
  }
  return false;
}

/**
 * Sweep mobile_commands rows left in status='running' after a process crash / kill / unhandled
 * rejection (claimNextQueuedCommand set 'running', and finishCommand never ran). Without this,
 * such a row is stuck forever: nothing in the codebase selects or updates 'running' commands, so
 * account deletion stays blocked on `activeMobileCommands` permanently, the PWA spins forever, and
 * `mobileCommandBacklog().running` never returns to zero.
 *
 * Rows are marked FAILED, never requeued. A stranded proposal.approve may already have crossed the
 * broker submission boundary, so re-executing it could duplicate a real order — the correct repair
 * is to record that the outcome is unknown and let the operator decide, not to retry.
 *
 * Returns the number of repaired rows for logging/auditing.
 */
export function markStaleRunningMobileCommands(now: number = Date.now()): number {
  const db = getDb();
  const cutoffIso = new Date(now - STALE_MOBILE_COMMAND_THRESHOLD_MS).toISOString();
  const stale = db
    .prepare(
      `SELECT id, user_id, command_type, payload, started_at FROM mobile_commands
       WHERE status = 'running' AND started_at IS NOT NULL AND started_at < ?`
    )
    .all(cutoffIso) as Array<{
      id: string;
      user_id: string;
      command_type: MobileCommandType;
      payload: string;
      started_at: string;
    }>;
  let count = 0;
  for (const row of stale) {
    if (staleMobileCommandStillAlive(db, row, cutoffIso)) continue;

    const nowIso = new Date(now).toISOString();
    const res = db
      .prepare(
        "UPDATE mobile_commands SET status = 'failed', error = ?, finished_at = ?, updated_at = ? WHERE id = ? AND status = 'running'"
      )
      .run(STALE_MOBILE_COMMAND_ERROR, nowIso, nowIso, row.id);
    // Only receipt+count rows this sweep actually transitioned, so a concurrent scheduler instance
    // that repaired the row between our SELECT and UPDATE doesn't produce a duplicate receipt.
    if (res.changes === 0) continue;
    audit(
      "mobile_command_crashed",
      {
        commandId: row.id,
        commandType: row.command_type,
        startedAt: row.started_at,
        reason: "marked failed by stale mobile-command sweep; outcome unknown"
      },
      row.user_id
    );
    const updated = getMobileCommandRecord(row.id, row.user_id);
    if (updated) emitMobileCommandEvent(updated);
    count++;
  }
  return count;
}

/** Public iOS Activity rows. Payload and webhook URL stay off the wire. */
export function serializeMobileNotifications(events: NotificationEvent[]) {
  return events.map((event) => ({
    id: event.id,
    type: event.type,
    title: event.title,
    createdAt: event.createdAt,
    status: event.status,
    acknowledgedAt: event.acknowledgedAt ?? null,
    connectedAccountId: event.connectedAccountId ?? null
  }));
}

export function mobileControlCatalog() {
  return {
    version: 2,
    auth: {
      mode: "server-session",
      supported: ["Cloudflare Access", "Auth.js session"],
      phoneStores: "server session cookie only; provider and broker secrets stay server-side"
    },
    realtime: {
      sse: "/api/mobile/events",
      eventTypes: ["mobile.command", "dashboard.run-complete", "dashboard.proposal", "dashboard.order", "dashboard.market-data", "dashboard.dirty"]
    },
    accountDeletion: {
      request: "GET /api/mobile/account-deletion/request (read-only preview)",
      confirm: "POST /api/mobile/account-deletion/confirm",
      requiredText: "DELETE MY ACCOUNT",
      note: "Previewing is read-only. Final confirmation prepares and deletes app-side data and server-stored secrets for the signed-in OAuth identity, then the client should sign out."
    },
    commands: MOBILE_COMMAND_TYPES.map((type) => ({ type }))
  };
}

import { userHasAnyLlmCredential } from "./db-api-keys";

export function mobileReadiness(userId: string) {
  const policy = getPolicy(userId);
  const consent = getDataPoolConsent(userId);
  const connectedAccounts = listConnectedAccounts(userId);
  return {
    hasAccount: Boolean(policy.accountNumber),
    hasUniverse: policy.includedIndices.length > 0 || policy.additionalSymbols.length > 0,
    hasLlmKey: userHasAnyLlmCredential(userId),
    systemState: policy.systemState,
    strategyAuthority: policy.strategyAuthority,
    selectedAccountNumber: policy.accountNumber ?? null,
    activeConnectedAccount: connectedAccounts.find((account) => account.isActive) ?? null,
    dataPoolConsent: consent,
    legalNotice: getLegalNoticeConsent(userId),
    needsAppConsent: needsAppConsent(userId),
    commandBacklog: mobileCommandBacklog(userId)
  };
}
