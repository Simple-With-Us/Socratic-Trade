import { listOpenApiCircuitBreakers, type OpenCircuitBreaker } from "./api-circuit-breaker";
import { readBenchmarkState, type BenchmarkStateRecord } from "./benchmark-state";
import { autonomyAuthorityWord, autonomyStatusLabel } from "./autonomy-labels";
import { getInternalSetting } from "./db-settings";
import { describeAutonomyHaltCause, effectiveAutoResumeOnBoot, type AutonomyHaltCause } from "./autonomy-halt-cause";
import { getDb, getLastStrategyRunStartedAt, latestPeerPushReceipt, listConnectedAccounts, listUsers, peekPolicy, getServiceHealthSummaries, databasePath } from "./db";
import { isPeerPushHealth, type PeerPushHealth } from "./peer-push-receipt";
import { isHardStoppedHealthSummary } from "./db-health";
import { isIntentionalOffHealthService } from "./retired-direct-vendors";
import { getTaskJournalSummary } from "./db-task-journal";
import { userHasAnyLlmCredential } from "./db-api-keys";
import { resolveLlmEndpoint } from "./llm-provider";
import {
  computeAccountTradingLiveness,
  countLeadingFailedRuns,
  loadRecentFinishedRuns,
  runFailureRearmCutoff
} from "./trading-liveness";
import { readRunFailureWatchState } from "./run-failure-watchdog";
import { loadLatestEnrichmentCoverageReport } from "./db-enrichment-coverage";
import { getLastEnrichmentCoverageReport } from "./enrichment-coverage";
import { opsMarketScanRecordSummary, type OpsMarketScanRecordSummary } from "./market-scan-freshness";
import { yieldEventLoop } from "./slow-sync-guard";
import { pineconeMonthToDateWriteUnits } from "./pinecone-monthly-pace";
import { ingestMaxTextsPerDay } from "./vector-db";
import { pineconeTrialState } from "./pinecone-trial-window";
import { pineconeWuExhaustedUntil } from "./pinecone-wu-breaker";
import { isWorkingOrderState } from "./broker-held-orders";
import { isLiveOrderState } from "./broker-side";
import { buildOpsWorkingOrderDetails, type OpsWorkingOrderDetail } from "./order-role-context";
import type { EquityOrder, TradingPolicy } from "./types";
import { statSync, statfsSync, readdirSync } from "fs";
import { dirname, join } from "path";
import { summarizeRoicArchiveCoverage } from "./web-sources/roic-transcripts";
import { peekRoicArtifactFileCount, refreshRoicArtifactFileCount } from "./roic-archive-artifacts";
import { readCachedStorageHygieneReport, type StorageHygieneReport } from "./sqlite-storage-hygiene";
import { redactProviderText } from "./llm-errors";
import { isRecord } from "./is-record";

const LITESTREAM_AGE_CACHE_MS = 60_000;
let litestreamAgeCache: { ageSeconds: number | null; expiresAt: number } | undefined;

/** Bounded walk (max depth 3) with a 60s cache — full-tree readdir was minutes on prod. */
function getLitestreamLastSyncAge(dbPath: string): number | null {
  const now = Date.now();
  if (litestreamAgeCache && litestreamAgeCache.expiresAt > now) {
    return litestreamAgeCache.ageSeconds;
  }
  const litestreamDir = `${dbPath}-litestream`;
  try {
    let newestMs = 0;
    const visit = (dir: string, depth: number) => {
      if (depth > 3) return;
      const files = readdirSync(dir);
      for (const file of files) {
        const fullPath = join(dir, file);
        const stat = statSync(fullPath);
        if (stat.isDirectory()) {
          visit(fullPath, depth + 1);
        } else if (stat.mtimeMs > newestMs) {
          newestMs = stat.mtimeMs;
        }
      }
    };
    visit(litestreamDir, 0);
    const ageSeconds = newestMs === 0 ? null : Math.round((now - newestMs) / 1000);
    litestreamAgeCache = { ageSeconds, expiresAt: now + LITESTREAM_AGE_CACHE_MS };
    return ageSeconds;
  } catch {
    litestreamAgeCache = { ageSeconds: null, expiresAt: now + LITESTREAM_AGE_CACHE_MS };
    return null;
  }
}

export function resetOpsSnapshotLitestreamAgeCacheForTests(): void {
  litestreamAgeCache = undefined;
}

/**
 * Audit kinds listed in `recentAudit`, newest first.  ST-4692 (R7) added the LLM and Red Team
 * receipts, so a remote read sees Green and Red failovers, Red outages and vetoes, skipped Red
 * self-reviews, provider cooldowns, late replies, restart-sweep crashes, unparseable Green replies
 * and failed side calls, each with its specific error text (redacted and capped).
 *
 * `llm_step` is read separately and filtered: only its `failed` and `fallback` rows appear, from
 * the last 7 days (`OPS_LLM_STEP_WINDOW_MS`), because every run writes several healthy ones.
 * Whoever adds a new LLM or Red Team kind adds it here and to `OPS_LLM_DETAIL_KINDS` (with a
 * headline in `llmAuditHeadline`) and, when its fields are new, to `OPS_LLM_DETAIL_FIELDS`.
 */
export const OPS_AUDIT_KINDS: ReadonlySet<string> = new Set([
  "strategy_run",
  "recoverable_issue",
  "run_skipped_score_threshold",
  "run_skipped_market_closed",
  "policy_violation_drawdown",
  "policy_violation_vol_panic",
  "policy_violation_cap_exceeded",
  "autonomy_halted_on_boot",
  // Lane h5 review round: the broker auto-pause lifecycle and the owner's boot setting, so the
  // snapshot alone can tell a pause whose probes kept failing from one a restart or a person ended.
  "broker_placement_auto_halted",
  "broker_placement_auto_resumed",
  "broker_placement_pause_owner_override",
  "auto_resume_on_boot",
  "order_placement_uncertain",
  "proposal_skipped_negative_ev",
  "order_rejected_by_broker",
  // Why the vs-S&P card is missing (fetch-failed / no-bars / stale-series / snapshot-timing-unknown),
  // so a remote diagnostic can read the reason instead of asking the owner to open the console.
  "benchmark_unavailable",
  "benchmark_timing_unknown",
  // ST-4692 R7: the LLM and Red Team receipts (detail format: `formatOpsLlmAuditDetail`).
  "strategy_run_crashed",
  "llm_step",
  "strategy_llm_failover",
  "red_team_llm_failover",
  "strategy_red_team_unavailable",
  "red_team_self_review_skipped",
  "proposal_rejected_by_red_team",
  "llm_provider_cooldown_set",
  "llm_late_response",
  // ST-4692 Part W kinds (W4, W9 and W11).  Listed before their writers land, so they show up the
  // day they are first written.
  "strategy_bull_unparseable",
  "llm_side_call_failed",
  // W9: a fallback or set member skipped without a call, an OpenRouter model slug put on cooldown,
  // and a HyDE retrieval rewrite skipped (no key, or over budget).
  "llm_fallback_skipped",
  "openrouter_slug_cooldown_set",
  "rag_hyde_skipped",
  // W2: the final-size Red re-review after a broker-minimum bump.  When it could not run
  // (available: false) the row carries the review's diagnostics.  Rare: one per bumped proposal.
  "red_team_rereview_after_broker_minimum"
]);

const OPS_LLM_STEP_KIND = "llm_step";
/** `llm_step` statuses that `recentAudit` shows.  started, completed and skipped are routine. */
const OPS_LLM_STEP_STATUSES: ReadonlySet<string> = new Set(["failed", "fallback"]);
/** How far back `recentAudit` looks for failed or fallback `llm_step` rows. */
const OPS_LLM_STEP_WINDOW_MS = 7 * 24 * 60 * 60 * 1_000;
/** Row cap on that windowed `llm_step` read; hitting it marks `recentAuditTruncated`. */
const OPS_LLM_STEP_SCAN_CAP = 2_000;

/** Cap on one error-ish field inside a detail (provider detail, reason, error message). */
const OPS_DETAIL_FIELD_MAX = 500;
/** Cap on a run summary (recentRuns[].summary and the strategy_run audit detail's summary). */
export const OPS_RUN_SUMMARY_MAX = 2_000;
/** Cap on a whole detail line for every kind except strategy_run. */
const OPS_DETAIL_LINE_MAX = 2_000;
/** Cap on a whole strategy_run detail line (summary plus the LLM step summary). */
const OPS_STRATEGY_RUN_DETAIL_MAX = 4_000;
/** strategy_run detail: at most this many LLM steps, each reason capped shorter. */
const OPS_STRATEGY_RUN_STEPS_MAX = 8;
const OPS_STRATEGY_RUN_STEP_REASON_MAX = 300;

export interface OpsAccountSnapshot {
  connectedAccountId: string;
  label: string;
  broker: string;
  accountNumber: string | null;
  isActive: boolean;
  systemState: string;
  strategyAuthority: string;
  /** Human run/authority words.  Autopilot only when decide + active. */
  runStateLabel: string;
  authorityLabel: string;
  llmModel: string | null;
  redTeamLlmModel: string | null;
  llmProvider: string | null;
  llmKeyConfigured: boolean;
  redTeamLlmProvider: string | null;
  redTeamLlmKeyConfigured: boolean;
  policyReadError: string | null;
  lastRunStartedAt: string | null;
  // Handoff 6b.7 (trading-liveness): only populated when systemState === "active" — an
  // account that isn't running autonomously has nothing to be "live" about. See
  // trading-liveness.ts for the stale/consecutive-failure thresholds (env-overridable).
  lastCompletedRunAt: string | null;
  lastCompletedRunAgeSeconds: number | null;
  consecutiveFailedRuns: number | null;
  tradingLivenessDegraded: boolean | null;
  /** Lane h5 (board 687a5fb4): why a `halted` account is halted and whether it lifts by itself —
   *  a broker auto-pause (resumes on the next healthy probe; carries the last failed probe), a
   *  restart with autoResumeOnBoot off, the drawdown breaker, an auto-pause whose resume marker is
   *  gone, or no record.  Only the first lifts by itself.  null for every other state. */
  haltCause: AutonomyHaltCause | null;
  /** Run-failure watchdog durable state (alert/backoff/halt ladder).  null when never observed. */
  runFailureWatch: OpsRunFailureWatchSnapshot | null;
  /** Leading failed finished runs from `strategy_runs`, even when the account is halted — ops-only
   *  visibility for monitoring (does not change liveness/health semantics). */
  recentConsecutiveFailedRuns: number | null;
  /** Last vs-SPY benchmark result this web process computed for the account (a dashboard load);
   *  null until one has run since the process started.  Names, dates and percentages only. */
  benchmark: BenchmarkStateRecord | null;
  /** Present when `?orders=1` — broker order-list breakdown for open-vs-history diagnosis. */
  orders?: OpsOrderListSummary | null;
  /** Present when `?ordersDetail=1` — per-working-order role classification (see
   *  `order-role-context.ts`'s `buildOpsWorkingOrderDetails`): why each resting order exists (a
   *  protective stop, a bracket leg, an app-tracked entry/exit, or external) instead of just a
   *  bare open-order count. No account numbers or raw broker/client order ids. */
  ordersDetail?: OpsWorkingOrderDetail[] | null;
}

export interface OpsOrderListSummary {
  listedCount: number;
  liveCount: number;
  workingCount: number;
  doneForDayCount: number;
  topStates: Array<{ state: string; count: number }>;
  error?: string;
}

export interface OpsRunFailureWatchSnapshot {
  consecutiveFailures: number;
  lastAlertedStreak: number;
  backoffUntil: string | null;
  watchdogHalted: boolean;
}

/**
 * Post-re-arm failed-run streak for an account liveness skips (not active).  Uses the same
 *  re-arm cutoff as liveness and `/api/health`, so a re-armed account does not show its
 *  pre-re-arm failures here.
 */
function recentConsecutiveFailedRuns(userId: string, connectedAccountId: string): number | null {
  try {
    return countLeadingFailedRuns(
      loadRecentFinishedRuns(userId, connectedAccountId),
      runFailureRearmCutoff(userId, connectedAccountId)
    );
  } catch {
    return null;
  }
}

function opsRunFailureWatchSnapshot(
  userId: string,
  connectedAccountId: string
): OpsRunFailureWatchSnapshot | null {
  // Diagnostics must never fail the snapshot: an unreadable watchdog row reads as null instead
  // of throwing into the per-account catch, which would drop every other health field.
  try {
    const state = readRunFailureWatchState(userId, connectedAccountId);
    if (!state) return null;
    return {
      consecutiveFailures: state.consecutiveFailures,
      lastAlertedStreak: state.lastAlertedStreak,
      backoffUntil: state.backoffUntil,
      watchdogHalted: state.halted
    };
  } catch {
    return null;
  }
}

export interface OpsStrategyRunRow {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  status: string;
  summary: string | null;
  connectedAccountId: string | null;
  accountLabel: string | null;
  placedCount: number;
  paperCount: number;
  blockedCount: number;
  proposedCount: number;
}

export interface OpsAuditRow {
  id: string;
  createdAt: string;
  kind: string;
  connectedAccountId: string | null;
  accountLabel: string | null;
  detail: string;
}

export interface OpsUserSnapshot {
  userId: string;
  llmAnyProviderConfigured: boolean;
  /** The user's "Auto-resume on boot" setting (or the AUTONOMY_RESUME_ON_BOOT=1 override).  When
   *  false, every restart or deploy halts this user's running accounts and ends any broker
   *  auto-pause, and nothing re-arms them by itself (lane h5). */
  autoResumeOnBoot: boolean;
  /** Latest persisted market scan metadata (no scan payload). */
  marketScan: OpsMarketScanRecordSummary;
  accounts: OpsAccountSnapshot[];
  /** Newest first.  `summary` is HTML-stripped, redacted, one line and capped at 2,000 characters.
   *  Narrowed by the optional `runFilters` (account, statuses, since). */
  recentRuns: OpsStrategyRunRow[];
  /** True when more runs matched than the `runs` cap returned. */
  recentRunsTruncated: boolean;
  recentAudit: OpsAuditRow[];
  /** True when more audit rows matched than the `audit` cap returned, or the windowed `llm_step`
   *  read hit its row cap. */
  recentAuditTruncated: boolean;
}

export interface OpsSnapshotSectionTimingsMs {
  total: number;
  scheduler: number;
  users: number;
  dependencies: number;
  enrichmentCoverage: number;
  roicArchive: number;
  storage: number;
  taskJournal: number;
  pineconeIngest: number;
}

export interface OpsSnapshotBuildMeta {
  cacheHit: boolean;
  cacheTtlSeconds: number;
}

export interface OpsRoicArchiveCoverage {
  transcriptsWithContent: number;
  symbolsWithContent: number;
  symbolsAtDepth: number;
  symbolsPartial: number;
  artifactFiles: number;
  archiveDepth: number;
  cursorPhase: string | null;
  cursorRemaining: number;
  lastCompleteAt: string | null;
  lastAttemptAt: string | null;
  universeSize: number;
  universeUncovered: number;
  thinSymbols: Array<{ symbol: string; count: number }>;
}

export interface OpsSnapshot {
  asOf: string;
  /** Wall-clock section timings for the build that produced this snapshot (diagnostics only). */
  timingsMs?: OpsSnapshotSectionTimingsMs;
  buildMeta?: OpsSnapshotBuildMeta;
  schedulerLastTick: string | null;
  schedulerAgeSeconds: number | null;
  /** ROIC Individual local archive (SQLite + artifacts).  No vendor HTTP. */
  roicArchive?: OpsRoicArchiveCoverage | null;
  dependencies?: Record<string, { ok: boolean; reason?: string | null; lastFailure?: string | null }>;
  storage?: Record<string, any> | null;
  /** Last storage-hygiene pass (table sizes, dry-run or live reclaim, checkpoint).  Cached.
   *  The snapshot route does not walk dbstat. */
  storageHygiene?: StorageHygieneReport | null;
  /** Last CascadingEnrichmentProvider coverage summary (filled / source / missing), if any scan has run. */
  enrichmentCoverage?: {
    asOf: string;
    symbolCount: number;
    missingFields: string[];
    partialFieldCount: number;
    contributingSources: string[];
    topSources: Array<{ source: string; wins: number }>;
    providerFailureCount: number;
  } | null;
  /** Task brain: per-lane aggregates from the unified task_journal cron ledger (24h lookback). */
  taskJournal?: import("./db-task-journal").TaskJournalLaneSummary[];
  /** Latest Congress.Trade -> Socratic-Trade push receipt.  Null until the first inbound push. */
  congressInboundPush?: {
    pushId: string | null;
    health: PeerPushHealth;
    deliveredAt: string | null;
    consumedAt: string | null;
    receivedAt: string;
  } | null;
  /** App-recorded Pinecone write fuse + trial window.  Not Pinecone's bill. */
  pineconeIngest?: {
    monthToDateWriteUnits: number;
    wuExhaustedUntil: string | null;
    trial: {
      active: boolean;
      phase: string;
      mode: string;
      remainingUsd: number;
      spentUsd: number;
      remainingDays: number;
      effectiveDailyWriteUnits: number;
      effectiveTextsPerDay: number;
      localMtdUntrusted: boolean;
    };
  };
  /** The `recentRuns` filters this snapshot applied, normalized (account, sorted statuses, ISO
   *  since); `{}` when none.  A caller that asked for a filter and sees it missing here got an
   *  unfiltered list (scripts/fetch-prod-ops-snapshot.sh warns on that). */
  recentRunsFilters: OpsSnapshotRunFilters;
  users: OpsUserSnapshot[];
  /** Open API circuit breakers (paid-quote 429/402 holds and consecutive-failure lanes). */
  quoteProviderBreakers?: OpenCircuitBreaker[];
}

function accountLabelById(userId: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const account of listConnectedAccounts(userId)) {
    map.set(account.id, account.label || account.broker);
  }
  return map;
}

/** Pure breakdown of a broker order list — used by ops `?orders=1` and unit tests.
 *  `listedCount` is whatever getEquityOrders returned (Alpaca pages status:"all").
 *  `liveCount` uses isLiveOrderState; `workingCount` uses isWorkingOrderState (excludes
 *  terminal done_for_day). A large gap between listedCount and liveCount with high
 *  doneForDayCount is the historical "300+ pending" inflation pattern. */
export function summarizeBrokerOrderList(orders: EquityOrder[]): OpsOrderListSummary {
  const byState = new Map<string, number>();
  let liveCount = 0;
  let workingCount = 0;
  let doneForDayCount = 0;
  for (const order of orders) {
    const state = String(order.state ?? "").trim().toLowerCase() || "(empty)";
    byState.set(state, (byState.get(state) ?? 0) + 1);
    if (isLiveOrderState(state)) liveCount += 1;
    if (isWorkingOrderState(state)) workingCount += 1;
    if (state === "done_for_day") doneForDayCount += 1;
  }
  const topStates = [...byState.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 12)
    .map(([state, count]) => ({ state, count }));
  return {
    listedCount: orders.length,
    liveCount,
    workingCount,
    doneForDayCount,
    topStates
  };
}

const HTML_COMMENT = /<!--[\s\S]*?-->/g;
const HTML_SCRIPT_OR_STYLE = /<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
// A tag starts with a letter, "/" or "!" right after "<", so "a < b" and "x<5" are left alone.
const HTML_TAG = /<\/?[A-Za-z!][^<>]*>/g;
const HTML_ENTITIES: Record<string, string> = {
  "&nbsp;": " ",
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": "\"",
  "&#39;": "'",
  "&#x27;": "'"
};

function stringifyForOps(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

/**
 * One line of ops text from a provider, an exception, a run summary or an audit payload (ST-4692
 * rules): HTML tags stripped, credentials redacted by `redactProviderText`, whitespace collapsed,
 * capped at `max` characters with "..." appended when cut.  U+00A0 survives the collapse, so a
 * sentence gap written as U+00A0 plus a space stays intact.
 */
export function opsText(value: unknown, max: number): string {
  if (value === null || value === undefined) return "";
  const raw =
    typeof value === "string"
      ? value
      : typeof value === "number" || typeof value === "boolean"
        ? String(value)
        : stringifyForOps(value);
  const stripped = raw
    .replace(HTML_COMMENT, " ")
    .replace(HTML_SCRIPT_OR_STYLE, " ")
    .replace(HTML_TAG, " ")
    .replace(/&(?:nbsp|amp|lt|gt|quot|#39|#x27);/gi, (entity) => HTML_ENTITIES[entity.toLowerCase()] ?? entity);
  const flat = redactProviderText(stripped).replace(/[^\S ]+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}...` : flat;
}

/** Cap a line whose parts already went through `opsText`.  Redacting the joined line again could
 *  let the header rule swallow the text after an "Authorization: [redacted]" up to the next comma. */
function capOpsLine(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

/** True for a field name that suggests a credential.  Token COUNTS (completionTokens) are not. */
function isSecretLikeFieldName(name: string): boolean {
  const lower = name.toLowerCase();
  if (/tokens$/.test(lower)) return false;
  return /key|token|secret|authori[sz]ation|password|cookie|bearer|credential/.test(lower);
}

function scalarText(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() ? value : undefined;
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : undefined;
  if (typeof value === "boolean") return String(value);
  return undefined;
}

/** A field value as ops text: scalars as-is, arrays as up to 20 items, objects flattened one level
 *  (scalar members only, credential-like names dropped). */
function opsFieldValue(value: unknown, max: number): string {
  const scalar = scalarText(value);
  if (scalar !== undefined) return opsText(scalar, max);
  if (Array.isArray(value)) {
    const items = value
      .slice(0, 20)
      .map((item) => scalarText(item) ?? (item && typeof item === "object" ? opsFieldValue(item, max) : undefined))
      .filter((item): item is string => Boolean(item));
    const more = value.length > 20 ? ` (+${value.length - 20} more)` : "";
    return items.length > 0 ? opsText(`${items.join(", ")}${more}`, max) : "";
  }
  if (value && typeof value === "object") {
    const pairs = Object.entries(value as Record<string, unknown>)
      .filter(([name]) => !isSecretLikeFieldName(name))
      .map(([name, member]) => {
        const text = scalarText(member);
        return text === undefined ? undefined : `${name} ${text}`;
      })
      .filter((pair): pair is string => Boolean(pair))
      .slice(0, 10);
    return pairs.length > 0 ? opsText(pairs.join(", "), max) : "";
  }
  return "";
}

/**
 * The error-bearing fields an LLM or Red Team audit row may carry, rendered in this order as
 * `name=value` after the row's headline.  Covers today's payloads and the fields ST-4692 Part W adds
 * (providerDetail, errorMessage, cause, timedOut, bodySnippet, finishReason, completionTokens,
 * reasoningTokens, servedModel, triedModels, billing, phase, errorName, stackHead, lastStep,
 * retryAfter, providerRequestId), so those appear here with no further edit.  Model reply text
 * (textSnippet), prompts and anything named like a credential are never rendered.
 */
const OPS_LLM_DETAIL_FIELDS: readonly string[] = [
  "reason",
  "failureKind",
  "kind",
  "billing",
  "httpStatus",
  "providerDetail",
  "errorMessage",
  "errorName",
  "error",
  "cause",
  "timedOut",
  "timeoutMs",
  "detail",
  "bodySnippet",
  "finishReason",
  "truncated",
  "wireOutputCap",
  "completionTokens",
  "reasoningTokens",
  "servedModel",
  "model",
  "provider",
  "triedModels",
  "context",
  "phase",
  "lastStep",
  "stackHead",
  "thesisTag",
  "skipped",
  "primarySkipped",
  "heldForHuman",
  "haltExempt",
  "retryAfter",
  "providerRequestId"
];

function textField(p: Record<string, unknown>, name: string): string {
  return opsText(scalarText(p[name]) ?? "", 200);
}

/** "model (provider)", or whichever half is present. */
function endpointText(model: unknown, provider: unknown): string {
  const m = opsText(scalarText(model) ?? "", 200);
  const pr = opsText(scalarText(provider) ?? "", 60);
  if (m && pr) return `${m} (${pr})`;
  return m || pr;
}

function sideSymbol(p: Record<string, unknown>): string {
  return [textField(p, "side"), textField(p, "symbol")].filter(Boolean).join(" ");
}

/** Headline per LLM or Red kind, plus the payload fields it already rendered. */
function llmAuditHeadline(kind: string, p: Record<string, unknown>): { head: string; used: string[] } {
  const step = textField(p, "step");
  const lead = (text: string) => (step ? `${step}: ${text}` : text);
  switch (kind) {
    case "strategy_llm_failover":
    case "red_team_llm_failover": {
      if (p.action === "skip") {
        return { head: `skipped fallback ${endpointText(p.model, p.provider) || "(unknown model)"}`, used: ["action", "model", "provider", "step"] };
      }
      const from = endpointText(p.fromModel, p.fromProvider) || "(unknown)";
      const to = endpointText(p.toModel, p.toProvider) || "(unknown)";
      return { head: lead(`${from} -> ${to}`), used: ["step", "fromModel", "fromProvider", "toModel", "toProvider"] };
    }
    case "strategy_red_team_unavailable": {
      const held = p.heldForHuman === true ? "held for a human" : p.heldForHuman === false ? "not held" : "";
      return { head: [sideSymbol(p), "Red Team unavailable", held].filter(Boolean).join(", "), used: ["side", "symbol", "heldForHuman", "step"] };
    }
    case "proposal_rejected_by_red_team": {
      const by = endpointText(p.model, p.provider);
      return { head: `${sideSymbol(p) || "proposal"} rejected by Red Team${by ? ` (${by})` : ""}`, used: ["side", "symbol", "model", "provider", "step"] };
    }
    case "red_team_self_review_skipped":
      return {
        head: lead(`${sideSymbol(p) || "proposal"}: Red skipped reviewing its own proposer ${opsText(scalarText(p.proposerModel) ?? "", 200) || "(unknown)"}`),
        used: ["side", "symbol", "proposerModel", "step"]
      };
    case "llm_provider_cooldown_set": {
      const cooled = [textField(p, "provider") || "provider", textField(p, "kind"), "cooldown"].filter(Boolean).join(" ");
      const until = textField(p, "until");
      return { head: lead(`${cooled}${until ? ` until ${until}` : ""}`), used: ["provider", "kind", "until", "ttlMs", "step"] };
    }
    case "llm_late_response": {
      const ms = typeof p.durationMs === "number" ? ` after ${Math.round(p.durationMs)}ms` : "";
      const ok = p.ok === true ? "ok" : p.ok === false ? "not ok" : "";
      const http = typeof p.status === "number" ? `HTTP ${p.status}` : "";
      return {
        head: lead([`late reply from ${endpointText(p.model, p.provider) || "(unknown)"}${ms}`, ok, http].filter(Boolean).join(", ")),
        used: ["step", "model", "provider", "durationMs", "ok", "status", "late"]
      };
    }
    case "strategy_run_crashed": {
      const startedAt = textField(p, "startedAt");
      // ST-4713 writes lastStep as a step-name string, rendered here.  An object-shaped
      // lastStep (the ST-4692 Part W payload) is left to the detail-field loop, which renders
      // its members with secret-like names filtered: claiming it here would swallow it,
      // because textField reads scalars only.
      const lastStep = textField(p, "lastStep");
      return { head: `${textField(p, "reason") || "crashed"}${lastStep ? `, last step ${lastStep}` : ""}${startedAt ? `, run started ${startedAt}` : ""}`, used: lastStep ? ["reason", "lastStep", "startedAt"] : ["reason", "startedAt"] };
    }
    case "llm_step":
      return {
        head: lead([textField(p, "status") || "unknown", endpointText(p.model, p.provider)].filter(Boolean).join(" ")),
        used: ["step", "status", "model", "provider"]
      };
    case "strategy_bull_unparseable":
      return { head: lead(`unparseable reply from ${endpointText(p.model, p.provider) || "(unknown)"}`), used: ["step", "model", "provider"] };
    case "llm_side_call_failed":
      return {
        head: `${textField(p, "job") || "side call"} failed${endpointText(p.model, p.provider) ? ` using ${endpointText(p.model, p.provider)}` : ""}`,
        used: ["job", "model", "provider"]
      };
    // W9: { runId, seat, model, reason, step }.  The writer (recordLlmFallbackSkipped) records
    // reason no_key or route_unavailable today; over_budget and cooling are reserved names that no
    // writer records yet.  The headline shows whatever reason the row carries.
    case "llm_fallback_skipped": {
      const seat = textField(p, "seat");
      const reason = textField(p, "reason");
      const skipped = `${seat ? `${seat} ` : ""}skipped ${endpointText(p.model, p.provider) || "(unknown model)"} without a call`;
      return { head: lead(`${skipped}${reason ? ` (${reason})` : ""}`), used: ["step", "seat", "model", "provider", "reason"] };
    }
    // W9: { userId, model, status, until, scope, runId?, providerDetail? }; `status` is the HTTP
    // status and `scope` says which entries were set ("user": this user only, "catalog": for all).
    case "openrouter_slug_cooldown_set": {
      const status = typeof p.status === "number" && Number.isFinite(p.status) ? ` after HTTP ${p.status}` : "";
      const until = textField(p, "until");
      const scope = p.scope === "user" ? " (this user only)" : p.scope === "catalog" ? " (catalog-wide)" : "";
      return {
        head: `OpenRouter slug ${textField(p, "model") || "(unknown model)"} cooling down${scope}${status}${until ? ` until ${until}` : ""}`,
        used: ["model", "status", "until", "scope"]
      };
    }
    // W9: { runId?, reason: no_key | over_budget, provider?, model? }.
    case "rag_hyde_skipped": {
      const reason = textField(p, "reason");
      const by = endpointText(p.model, p.provider);
      return { head: `HyDE rewrite skipped${reason ? ` (${reason})` : ""}${by ? ` for ${by}` : ""}`, used: ["reason", "model", "provider"] };
    }
    // W2: { runId (run) or proposalId (approval time), symbol, side, verdict, available, model,
    // ownerApprovalRequired, ownerApprovalReason, notionals }.  When available is false, the
    // review's diagnostics too (triedModels, provider, httpStatus, providerDetail, errorName,
    // errorMessage, timedOut, timeoutMs, cause...), which render as fields after this headline.
    case "red_team_rereview_after_broker_minimum": {
      const outcome = p.available === false ? "unavailable" : textField(p, "verdict") || "reviewed";
      const held = p.ownerApprovalRequired === true ? "held for owner approval" : "";
      return {
        head: [`${sideSymbol(p) || "proposal"}: final-size Red re-review ${outcome}`, held].filter(Boolean).join(", "),
        used: ["side", "symbol", "available", "verdict", "ownerApprovalRequired", "step"]
      };
    }
    default:
      return { head: lead(kind), used: ["step"] };
  }
}

function runIdSuffix(p: Record<string, unknown>): string {
  const ids: string[] = [];
  const runId = scalarText(p.runId);
  const proposalId = scalarText(p.proposalId);
  if (runId) ids.push(`runId=${opsText(runId, 80)}`);
  if (proposalId) ids.push(`proposalId=${opsText(proposalId, 80)}`);
  return ids.length > 0 ? ` (${ids.join(" ")})` : "";
}

/**
 * Detail line for the ST-4692 LLM and Red Team kinds: a headline (who, which model, what happened)
 * followed by every present field of `OPS_LLM_DETAIL_FIELDS` as `name=value`, each value redacted
 * and capped at 500 characters, then the run id.  The whole line is capped at 2,000 characters.
 */
export function formatOpsLlmAuditDetail(kind: string, payload: unknown): string {
  // A stored audit payload: only an object is read (each field is checked where it is used).
  if (!isRecord(payload)) return "";
  const p = payload;
  const { head, used } = llmAuditHeadline(kind, p);
  const skip = new Set(used);
  const parts = [head];
  for (const name of OPS_LLM_DETAIL_FIELDS) {
    if (skip.has(name) || !(name in p) || isSecretLikeFieldName(name)) continue;
    const value = opsFieldValue(p[name], OPS_DETAIL_FIELD_MAX);
    if (value) parts.push(`${name}=${value}`);
  }
  return capOpsLine(`${parts.filter(Boolean).join(" · ")}${runIdSuffix(p)}`, OPS_DETAIL_LINE_MAX);
}

const OPS_LLM_DETAIL_KINDS: ReadonlySet<string> = new Set([
  "strategy_run_crashed",
  "llm_step",
  "strategy_llm_failover",
  "red_team_llm_failover",
  "strategy_red_team_unavailable",
  "red_team_self_review_skipped",
  "proposal_rejected_by_red_team",
  "llm_provider_cooldown_set",
  "llm_late_response",
  "strategy_bull_unparseable",
  "llm_side_call_failed",
  "llm_fallback_skipped",
  "openrouter_slug_cooldown_set",
  "rag_hyde_skipped",
  "red_team_rereview_after_broker_minimum"
]);

/** The strategy_run audit's `llmSteps`, one short clause per step (status, model, reason). */
function summarizeLlmSteps(steps: unknown): string {
  if (!Array.isArray(steps) || steps.length === 0) return "";
  const records = steps.filter((step): step is Record<string, unknown> => Boolean(step) && typeof step === "object");
  // "started" is routine when the same step later finished; keep it only when nothing followed it.
  const shown = records.filter((step, index) => {
    if (step.status !== "started") return true;
    return !records.slice(index + 1).some((later) => later.step === step.step);
  });
  const clauses = shown.slice(0, OPS_STRATEGY_RUN_STEPS_MAX).map((step) => {
    const head = [textField(step, "step"), textField(step, "status"), endpointText(step.model, step.provider)].filter(Boolean).join(" ");
    const extras: string[] = [];
    const finishReason = textField(step, "finishReason");
    if (finishReason) extras.push(`finishReason=${finishReason}`);
    const reason = opsText(scalarText(step.reason) ?? "", OPS_STRATEGY_RUN_STEP_REASON_MAX);
    if (reason) extras.push(reason);
    return extras.length > 0 ? `${head} (${extras.join("; ")})` : head;
  });
  const more = shown.length > OPS_STRATEGY_RUN_STEPS_MAX ? `; +${shown.length - OPS_STRATEGY_RUN_STEPS_MAX} more` : "";
  return clauses.length > 0 ? `LLM steps: ${clauses.join("; ")}${more}` : "";
}

/** One-line detail for an audit row in `recentAudit`.  Exported for tests. */
export function formatOpsAuditDetail(kind: string, payload: unknown): string {
  try {
    return sanitizeAuditDetail(kind, payload);
  } catch {
    // One odd payload must never fail the snapshot.
    return "(detail unavailable)";
  }
}

function sanitizeAuditDetail(kind: string, payload: unknown): string {
  // A stored audit payload: only an object is read (each field is checked where it is used).
  if (!isRecord(payload)) return "";
  const p = payload;
  if (kind === "strategy_run") {
    const status = typeof p.status === "string" ? opsText(p.status, 60) || "unknown" : "unknown";
    const summary = typeof p.summary === "string" ? opsText(p.summary, OPS_RUN_SUMMARY_MAX) : "";
    const proposals = Array.isArray(p.proposals) ? p.proposals.length : 0;
    // ST-4692 Part W12 adds errorName, phase, the error in one line (`cause`) and a stack head
    // (first frames, file names only) to a failed run's audit; show them when present, redacted and
    // capped like every other field.
    const cause = opsFieldValue(p.cause, OPS_DETAIL_FIELD_MAX);
    const errorMessage = opsFieldValue(p.errorMessage, OPS_DETAIL_FIELD_MAX);
    const stackHead = opsFieldValue(p.stackHead, 300);
    const failure = [
      typeof p.phase === "string" && p.phase ? `phase=${opsText(p.phase, 60)}` : "",
      typeof p.errorName === "string" && p.errorName ? `errorName=${opsText(p.errorName, 120)}` : "",
      cause ? `cause=${cause}` : "",
      errorMessage && errorMessage !== cause ? `errorMessage=${errorMessage}` : "",
      stackHead ? `stackHead=${stackHead}` : ""
    ].filter(Boolean).join(" ");
    return capOpsLine(
      [status, summary, proposals > 0 ? `${proposals} proposal(s)` : "", failure, summarizeLlmSteps(p.llmSteps)].filter(Boolean).join(" · "),
      OPS_STRATEGY_RUN_DETAIL_MAX
    );
  }
  if (OPS_LLM_DETAIL_KINDS.has(kind)) return formatOpsLlmAuditDetail(kind, p);
  return opsText(sanitizeLegacyAuditDetail(kind, p), OPS_DETAIL_LINE_MAX);
}

/** The pre-ST-4692 formats, unchanged (the caller redacts, strips HTML and caps the result). */
function sanitizeLegacyAuditDetail(kind: string, p: Record<string, unknown>): string {
  if (kind === "recoverable_issue") {
    const message = typeof p.message === "string" ? p.message : "";
    const fallback = typeof p.fallback === "string" ? p.fallback : "";
    const operation = typeof p.operation === "string" ? p.operation : "";
    return [operation, message, fallback ? `fallback: ${fallback}` : ""].filter(Boolean).join(" · ");
  }
  if (kind === "benchmark_unavailable" || kind === "benchmark_timing_unknown") {
    const why = typeof p.reason === "string" ? p.reason : "unknown";
    const detail = typeof p.detail === "string" ? p.detail.slice(0, 200) : "";
    return [why, detail].filter(Boolean).join(" · ");
  }
  const reason = typeof p.reason === "string" ? p.reason : "";
  const summary = typeof p.summary === "string" ? p.summary : "";
  const message = typeof p.message === "string" ? p.message : "";
  const error = typeof p.error === "string" ? p.error : "";
  const note = typeof p.note === "string" ? p.note : "";
  const semantic = reason || summary || message || error || note;
  // Redact the whole JSON before cutting it, so the cut can never leave half a key unredacted.
  if (!semantic) return opsText(stringifyForOps(p), 500);
  // append key identifiers so failure rows link back to the proposal/order
  const ids: string[] = [];
  if (typeof p.refId === "string" && p.refId) ids.push(`refId=${p.refId}`);
  if (typeof p.proposalId === "string" && p.proposalId) ids.push(`proposalId=${p.proposalId}`);
  if (typeof p.symbol === "string" && p.symbol) ids.push(`symbol=${p.symbol}`);
  if (typeof p.runId === "string" && p.runId) ids.push(`runId=${p.runId}`);
  return ids.length > 0 ? `${semantic} (${ids.join(" ")})` : semantic;
}

type StrategyRunListRow = {
  id: string;
  started_at: string;
  finished_at: string | null;
  status: string;
  summary: string | null;
  connected_account_id: string | null;
};

type ProposalCountRow = {
  run_id: string;
  placed_count: number;
  paper_count: number;
  blocked_count: number;
  proposed_count: number;
};

function proposalCountsByRunId(runIds: string[]): Map<string, ProposalCountRow> {
  const map = new Map<string, ProposalCountRow>();
  if (runIds.length === 0) return map;
  const placeholders = runIds.map(() => "?").join(", ");
  const rows = getDb()
    .prepare(
      `SELECT run_id,
        SUM(CASE WHEN status IN ('placed', 'filled') THEN 1 ELSE 0 END) AS placed_count,
        SUM(CASE WHEN status = 'paper' THEN 1 ELSE 0 END) AS paper_count,
        SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) AS blocked_count,
        SUM(CASE WHEN status = 'proposed' THEN 1 ELSE 0 END) AS proposed_count
       FROM trade_proposals
       WHERE run_id IN (${placeholders})
       GROUP BY run_id`
    )
    .all(...runIds) as ProposalCountRow[];
  for (const row of rows) {
    map.set(row.run_id, row);
  }
  return map;
}

/**
 * Optional narrowing of `recentRuns` (ST-4692 R7).  Each filter is ANDed; absent means no filter.
 * The `runs` cap still applies after filtering.
 */
export interface OpsSnapshotRunFilters {
  /** A connected account id, or an account label (case-insensitive; every account of the user
   *  with that label matches).  A value matching no current account is compared as a raw id, so a
   *  disconnected account's runs can still be listed. */
  account?: string;
  /** strategy_runs statuses (running, completed, failed, skipped, skipped_budget, ...). */
  statuses?: string[];
  /** ISO 8601 UTC; runs that started at or after this time. */
  since?: string;
}

const RUN_STATUS_TOKEN = /^[a-z][a-z_]{0,39}$/;

/**
 * Parse `account`, `status` (comma list) and `since` (ISO 8601) from the snapshot route's query.
 * Returns `error` (a 400-worthy sentence) for a malformed value instead of silently widening the read.
 */
export function parseOpsSnapshotRunFilters(params: URLSearchParams): { filters: OpsSnapshotRunFilters; error?: string } {
  const filters: OpsSnapshotRunFilters = {};
  const account = (params.get("account") ?? "").trim();
  if (account) {
    if (account.length > 200) return { filters: {}, error: "account must be at most 200 characters." };
    filters.account = account;
  }
  const status = (params.get("status") ?? "").trim();
  if (status) {
    const statuses = [...new Set(status.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))];
    if (statuses.length > 10 || statuses.some((s) => !RUN_STATUS_TOKEN.test(s))) {
      return { filters: {}, error: "status must be a comma list of up to 10 run statuses, for example failed,completed." };
    }
    if (statuses.length > 0) filters.statuses = statuses;
  }
  const since = (params.get("since") ?? "").trim();
  if (since) {
    const ms = Date.parse(since);
    if (!Number.isFinite(ms)) return { filters: {}, error: "since must be an ISO 8601 time, for example 2026-11-30T14:00:00Z." };
    filters.since = new Date(ms).toISOString();
  }
  return { filters };
}

function normalizedRunFilters(filters: OpsSnapshotRunFilters | undefined): OpsSnapshotRunFilters {
  if (!filters) return {};
  const out: OpsSnapshotRunFilters = {};
  const account = filters.account?.trim();
  if (account) out.account = account;
  const statuses = filters.statuses?.map((s) => s.trim()).filter(Boolean);
  if (statuses && statuses.length > 0) out.statuses = [...new Set(statuses)].sort();
  if (filters.since) {
    const ms = Date.parse(filters.since);
    if (Number.isFinite(ms)) out.since = new Date(ms).toISOString();
  }
  return out;
}

/** Account ids the `account` filter names for this user: by id, or by label (case-insensitive). */
function accountIdsForFilter(account: string, labels: Map<string, string>): string[] {
  const wanted = account.toLowerCase();
  const ids = [...labels.entries()]
    .filter(([id, label]) => id === account || label.trim().toLowerCase() === wanted)
    .map(([id]) => id);
  return ids.length > 0 ? ids : [account];
}

function listOpsStrategyRuns(
  userId: string,
  limit: number,
  labels: Map<string, string>,
  filters: OpsSnapshotRunFilters = {}
): { runs: OpsStrategyRunRow[]; truncated: boolean } {
  // Two bounded steps, like listOpsAudit.  (1) Rowids only, newest first, capped at limit + 1 (the
  // extra row says whether the cap cut the list).  With no filter, or `since` only, that is a
  // covering seek of idx_strategy_runs_user_started (user_id, started_at DESC).  With an account
  // filter the planner either walks that index newest first until the cap (no statistics) or seeks
  // idx_strategy_runs_liveness (user_id, connected_account_id, status, started_at DESC) as a
  // covering index and sorts only that account's (rowid, started_at) pairs (production-shaped
  // statistics); no summary is read for a row that misses the cap.  A status filter alone walks
  // idx_strategy_runs_user_started newest first until the cap.  (2) The capped rows by rowid.
  const where = ["user_id = ?"];
  const params: unknown[] = [userId];
  if (filters.account) {
    const ids = accountIdsForFilter(filters.account, labels);
    where.push(`connected_account_id IN (${ids.map(() => "?").join(", ")})`);
    params.push(...ids);
  }
  if (filters.statuses && filters.statuses.length > 0) {
    where.push(`status IN (${filters.statuses.map(() => "?").join(", ")})`);
    params.push(...filters.statuses);
  }
  if (filters.since) {
    where.push("started_at >= ?");
    params.push(filters.since);
  }
  const db = getDb();
  const picked = db
    .prepare(
      `SELECT rowid AS rid
       FROM strategy_runs
       WHERE ${where.join(" AND ")}
       ORDER BY started_at DESC
       LIMIT ?`
    )
    .all(...params, limit + 1) as Array<{ rid: number }>;
  const truncated = picked.length > limit;
  const chosen = (truncated ? picked.slice(0, limit) : picked).map((row) => row.rid);
  const byRid = new Map<number, StrategyRunListRow>();
  if (chosen.length > 0) {
    const fetched = db
      .prepare(
        `SELECT rowid AS rid, id, started_at, finished_at, status, summary, connected_account_id
         FROM strategy_runs
         WHERE rowid IN (${chosen.map(() => "?").join(", ")})`
      )
      .all(...chosen) as Array<StrategyRunListRow & { rid: number }>;
    for (const row of fetched) byRid.set(row.rid, row);
  }
  const rows = chosen.map((rid) => byRid.get(rid)).filter((row): row is StrategyRunListRow => row !== undefined);

  const counts = proposalCountsByRunId(rows.map((row) => row.id));
  const zeroCounts = { placed_count: 0, paper_count: 0, blocked_count: 0, proposed_count: 0 };

  const runs = rows.map((row) => {
    const c = counts.get(row.id) ?? zeroCounts;
    return {
      id: row.id,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      status: row.status,
      // ST-4692 R7: summaries can embed a broker's raw HTML error page or provider text.
      summary: row.summary === null ? null : opsText(row.summary, OPS_RUN_SUMMARY_MAX),
      connectedAccountId: row.connected_account_id,
      accountLabel: row.connected_account_id ? labels.get(row.connected_account_id) ?? null : null,
      placedCount: c.placed_count,
      paperCount: c.paper_count,
      blockedCount: c.blocked_count,
      proposedCount: c.proposed_count
    };
  });
  return { runs, truncated };
}

type AuditCandidate = { rid: number; created_at: string };

function newestFirst(a: AuditCandidate, b: AuditCandidate): number {
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1;
  return b.rid - a.rid;
}

/**
 * The newest `limit` audit rows of `OPS_AUDIT_KINDS` for one user, read in bounded steps so the
 * cost never depends on the query planner or on how much history a user has (ST-4692 R7):
 *
 * 1. One seek per kind, `kind = ? AND user_id = ? ORDER BY created_at DESC LIMIT ?`, which the
 *    covering index idx_audit_events_kind_user_created (kind, user_id, created_at DESC) answers
 *    with at most `limit + 1` index entries and no payload read.
 * 2. `llm_step` only: the rows of the last 7 days (and no older than the current Nth newest row),
 *    capped at 2,000, keeping status failed or fallback.  The status test reads `json_extract` of
 *    small step payloads inside that window only.
 * 3. The merged newest `limit` rows are fetched by rowid.
 *
 * A multi-kind `IN (...) ORDER BY created_at DESC LIMIT` either walks the user's whole audit
 * history (no statistics) or sorts every matching row with its payload (production-shaped
 * statistics), and old strategy_run payloads reach megabytes.
 */
function listOpsAudit(userId: string, limit: number, labels: Map<string, string>): { rows: OpsAuditRow[]; truncated: boolean } {
  const db = getDb();
  const perKind = db.prepare(
    `SELECT rowid AS rid, created_at
     FROM audit_events
     WHERE kind = ? AND user_id = ?
     ORDER BY created_at DESC
     LIMIT ?`
  );
  const candidates: AuditCandidate[] = [];
  for (const kind of OPS_AUDIT_KINDS) {
    if (kind === OPS_LLM_STEP_KIND) continue;
    candidates.push(...(perKind.all(kind, userId, limit + 1) as AuditCandidate[]));
  }
  candidates.sort(newestFirst);

  // When the other kinds already overflow the cap (so `truncated` is true anyway), an llm_step row
  // older than the current Nth newest cannot make the list, and the window starts at the later of
  // that row and seven days ago.  At exactly the cap the full window is read, so an older failure
  // still pushes the count over and marks the list truncated.
  const windowStart = new Date(Date.now() - OPS_LLM_STEP_WINDOW_MS).toISOString();
  const nth = candidates.length > limit ? candidates[limit - 1].created_at : undefined;
  const llmStepFloor = nth && nth > windowStart ? nth : windowStart;
  const stepRows = db
    .prepare(
      `SELECT rowid AS rid, created_at,
         CASE WHEN json_valid(payload) THEN json_extract(payload, '$.status') END AS step_status
       FROM audit_events
       WHERE kind = ? AND user_id = ? AND created_at >= ?
       ORDER BY created_at DESC
       LIMIT ?`
    )
    .all(OPS_LLM_STEP_KIND, userId, llmStepFloor, OPS_LLM_STEP_SCAN_CAP) as Array<AuditCandidate & { step_status: unknown }>;
  const stepScanCut = stepRows.length >= OPS_LLM_STEP_SCAN_CAP;
  for (const row of stepRows) {
    if (typeof row.step_status === "string" && OPS_LLM_STEP_STATUSES.has(row.step_status)) {
      candidates.push({ rid: row.rid, created_at: row.created_at });
    }
  }
  candidates.sort(newestFirst);

  const truncated = candidates.length > limit || stepScanCut;
  const chosen = candidates.slice(0, limit);
  if (chosen.length === 0) return { rows: [], truncated };

  const fetched = db
    .prepare(
      `SELECT rowid AS rid, id, connected_account_id, created_at, kind, payload
       FROM audit_events
       WHERE rowid IN (${chosen.map(() => "?").join(", ")})`
    )
    .all(...chosen.map((c) => c.rid)) as Array<{
    rid: number;
    id: string;
    connected_account_id: string | null;
    created_at: string;
    kind: string;
    payload: string;
  }>;
  const byRid = new Map(fetched.map((row) => [row.rid, row]));

  const rows: OpsAuditRow[] = [];
  for (const candidate of chosen) {
    const row = byRid.get(candidate.rid);
    if (!row) continue;
    let payload: unknown;
    try {
      payload = JSON.parse(row.payload);
    } catch {
      payload = {};
    }
    rows.push({
      id: row.id,
      createdAt: row.created_at,
      kind: row.kind,
      connectedAccountId: row.connected_account_id,
      accountLabel: row.connected_account_id ? labels.get(row.connected_account_id) ?? null : null,
      detail: formatOpsAuditDetail(row.kind, payload)
    });
  }
  return { rows, truncated };
}

/** Diagnostics must never fail the snapshot: a cause lookup that throws reads as "unknown" (null). */
function safeHaltCause(userId: string, connectedAccountId: string, accountNumber: string | undefined, systemState: TradingPolicy["systemState"]): AutonomyHaltCause | null {
  try {
    return describeAutonomyHaltCause({ userId, connectedAccountId, accountNumber, systemState });
  } catch {
    return null;
  }
}

function safeAutoResumeOnBoot(userId: string): boolean {
  try {
    return effectiveAutoResumeOnBoot(userId);
  } catch {
    return process.env.AUTONOMY_RESUME_ON_BOOT === "1";
  }
}

export type BuildOpsSnapshotInput = {
  runsPerUser?: number;
  auditPerUser?: number;
  /** Optional narrowing of `recentRuns` (see `parseOpsSnapshotRunFilters`). */
  runFilters?: OpsSnapshotRunFilters;
};

function sectionMs(started: number): number {
  return Date.now() - started;
}

export async function buildOpsSnapshot(input: BuildOpsSnapshotInput = {}): Promise<OpsSnapshot> {
  const runsPerUser = input.runsPerUser ?? 20;
  const auditPerUser = input.auditPerUser ?? 40;
  const runFilters = normalizedRunFilters(input.runFilters);
  const buildStarted = Date.now();
  const timings: OpsSnapshotSectionTimingsMs = {
    total: 0,
    scheduler: 0,
    users: 0,
    dependencies: 0,
    enrichmentCoverage: 0,
    roicArchive: 0,
    storage: 0,
    taskJournal: 0,
    pineconeIngest: 0
  };

  const schedulerStarted = Date.now();
  const lastTick = getInternalSetting<string>("scheduler:lastTick");
  const tickMs = lastTick ? Date.parse(lastTick) : Number.NaN;
  timings.scheduler = sectionMs(schedulerStarted);

  const usersStarted = Date.now();
  const users: OpsUserSnapshot[] = [];
  for (const userId of listUsers()) {
    const labels = accountLabelById(userId);
    const marketScan = opsMarketScanRecordSummary(userId);
    const accounts: OpsAccountSnapshot[] = listConnectedAccounts(userId).map((account) => {
      try {
        const policy = peekPolicy(userId, account.id);
        const greenEndpoint = resolveLlmEndpoint(policy, userId);
        // R16 (single-adversary consolidation): resolve Red with role:"red" — the SAME resolution the
        // strategy path uses — so these diagnostics can never report Red as "configured" (via the old
        // treat-Red-as-Green trick + its former default fallback) while the run path fails closed on a
        // blank/unkeyed Red model. An unset Red now resolves to model "" with no key.
        const redEndpoint = resolveLlmEndpoint(policy, userId, "https://api.openai.com/v1/chat/completions", "red");
        // Handoff 6b.7: only an actively-autonomous account has a meaningful trading-liveness
        // reading — a halted/close_only/liquidating account not completing runs is expected, not
        // degraded.
        const liveness =
          policy.systemState === "active"
            ? computeAccountTradingLiveness(userId, account.id, account.label || account.broker)
            : null;
        return {
          connectedAccountId: account.id,
          label: account.label || account.broker,
          broker: account.broker,
          accountNumber: account.accountNumber ?? null,
          isActive: account.isActive,
          systemState: policy.systemState,
          strategyAuthority: policy.strategyAuthority,
          runStateLabel: autonomyStatusLabel(policy.systemState, policy.strategyAuthority),
          authorityLabel: autonomyAuthorityWord(policy.strategyAuthority),
          llmModel: policy.llmModel ?? null,
          redTeamLlmModel: policy.redTeamLlmModel ?? null,
          llmProvider: greenEndpoint.provider,
          llmKeyConfigured: Boolean(greenEndpoint.key),
          // With NO model chosen the endpoint's provider/key are meaningless (resolution falls
          // through to the OpenAI branch on model "") — report them null/false so the snapshot says
          // "unconfigured", matching the strategy path's fail-closed treatment, instead of leaking
          // the fall-through provider's key state as if a Red reviewer were configured.
          redTeamLlmProvider: redEndpoint.model ? redEndpoint.provider : null,
          redTeamLlmKeyConfigured: Boolean(redEndpoint.model && redEndpoint.key),
          policyReadError: null,
          lastRunStartedAt: getLastStrategyRunStartedAt(userId, account.id),
          lastCompletedRunAt: liveness?.lastCompletedRunAt ?? null,
          lastCompletedRunAgeSeconds: liveness?.lastCompletedRunAgeSeconds ?? null,
          consecutiveFailedRuns: liveness?.consecutiveFailedRuns ?? null,
          tradingLivenessDegraded: liveness?.degraded ?? null,
          haltCause: safeHaltCause(userId, account.id, policy.accountNumber, policy.systemState),
          runFailureWatch: opsRunFailureWatchSnapshot(userId, account.id),
          recentConsecutiveFailedRuns:
            liveness?.consecutiveFailedRuns ?? recentConsecutiveFailedRuns(userId, account.id),
          benchmark: readBenchmarkState(account.id)
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          connectedAccountId: account.id,
          label: account.label || account.broker,
          broker: account.broker,
          accountNumber: account.accountNumber ?? null,
          isActive: account.isActive,
          systemState: "unknown",
          strategyAuthority: "unknown",
          runStateLabel: "Stopped",
          authorityLabel: "Ask-first",
          llmModel: null,
          redTeamLlmModel: null,
          llmProvider: null,
          llmKeyConfigured: false,
          redTeamLlmProvider: null,
          redTeamLlmKeyConfigured: false,
          policyReadError: message,
          lastRunStartedAt: getLastStrategyRunStartedAt(userId, account.id),
          lastCompletedRunAt: null,
          lastCompletedRunAgeSeconds: null,
          consecutiveFailedRuns: null,
          tradingLivenessDegraded: null,
          haltCause: null,
          runFailureWatch: null,
          recentConsecutiveFailedRuns: null,
          benchmark: readBenchmarkState(account.id)
        };
      }
    });

    const recentRuns = listOpsStrategyRuns(userId, runsPerUser, labels, runFilters);
    const recentAudit = listOpsAudit(userId, auditPerUser, labels);
    users.push({
      userId,
      llmAnyProviderConfigured: userHasAnyLlmCredential(userId),
      autoResumeOnBoot: safeAutoResumeOnBoot(userId),
      marketScan,
      accounts,
      recentRuns: recentRuns.runs,
      recentRunsTruncated: recentRuns.truncated,
      recentAudit: recentAudit.rows,
      recentAuditTruncated: recentAudit.truncated
    });
    await yieldEventLoop();
  }
  timings.users = sectionMs(usersStarted);

  const dependenciesStarted = Date.now();
  const dependencies: Record<string, { ok: boolean; reason?: string | null; lastFailure?: string | null }> = {};
  try {
    const summaries = getServiceHealthSummaries();
    for (const summary of summaries) {
      const isGlobal = summary.keySource === "env" || summary.keySource === "none" || summary.keySource === null;
      if (!isGlobal) continue;
      if (summary.intentionalOff || isIntentionalOffHealthService(summary.service)) continue;
      dependencies[summary.service] = {
        // Hard 5-streak only.  Soft 429 / "no success this hour" is degraded, not down.
        ok: !isHardStoppedHealthSummary(summary),
        reason: summary.stoppedReason,
        lastFailure: summary.lastFailureError
      };
    }
  } catch {}
  timings.dependencies = sectionMs(dependenciesStarted);

  const pineconeStarted = Date.now();
  let pineconeIngest: OpsSnapshot["pineconeIngest"];
  try {
    const mtd = pineconeMonthToDateWriteUnits();
    // Kody: pass the resolved RAG_INGEST_MAX_TEXTS_PER_DAY so diagnostics agree with enforcement.
    const trial = pineconeTrialState(Date.now(), mtd, ingestMaxTextsPerDay());
    pineconeIngest = {
      monthToDateWriteUnits: mtd,
      wuExhaustedUntil: pineconeWuExhaustedUntil(),
      trial: {
        active: trial.active,
        phase: trial.phase,
        mode: trial.mode,
        remainingUsd: trial.remainingUsd,
        spentUsd: trial.spentUsd,
        remainingDays: trial.remainingDays,
        effectiveDailyWriteUnits: trial.effectiveDailyWriteUnits,
        effectiveTextsPerDay: trial.effectiveTextsPerDay,
        localMtdUntrusted: trial.localMtdUntrusted
      }
    };
  } catch {
    pineconeIngest = undefined;
  }
  timings.pineconeIngest = sectionMs(pineconeStarted);

  const storageStarted = Date.now();
  let storage: Record<string, unknown> | null = null;
  try {
    const dbPath = databasePath();
    const walPath = `${dbPath}-wal`;
    const dbDir = dirname(dbPath);

    let dbSizeBytes = 0;
    try {
      dbSizeBytes = statSync(dbPath).size;
    } catch {}

    let walSizeBytes = 0;
    try {
      walSizeBytes = statSync(walPath).size;
    } catch {}

    let freeBytes = 0;
    let totalBytes = 0;
    try {
      const stats = statfsSync(dbDir);
      freeBytes = stats.bavail * stats.bsize;
      totalBytes = stats.blocks * stats.bsize;
    } catch {}

    const litestreamAgeSeconds = getLitestreamLastSyncAge(dbPath);

    storage = {
      dbSizeBytes,
      walSizeBytes,
      freeBytes,
      totalBytes,
      litestreamAgeSeconds
    };
  } catch {}
  timings.storage = sectionMs(storageStarted);

  let storageHygiene: StorageHygieneReport | null = null;
  try {
    storageHygiene = readCachedStorageHygieneReport();
  } catch {
    storageHygiene = null;
  }

  const coverageStarted = Date.now();
  let enrichmentCoverage: OpsSnapshot["enrichmentCoverage"] = null;
  try {
    const report = getLastEnrichmentCoverageReport() ?? loadLatestEnrichmentCoverageReport();
    if (report) {
      enrichmentCoverage = {
        asOf: report.asOf,
        symbolCount: report.symbolCount,
        missingFields: report.missingFields,
        partialFieldCount: report.partialFields.length,
        contributingSources: report.contributingSources,
        topSources: Object.entries(report.sourceWinTotals)
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 12)
          .map(([source, wins]) => ({ source, wins })),
        providerFailureCount: report.providerFailures.reduce((sum, row) => sum + row.failureCount, 0)
      };
    }
  } catch {
    enrichmentCoverage = null;
  }
  timings.enrichmentCoverage = sectionMs(coverageStarted);

  const roicStarted = Date.now();
  let roicArchive: OpsRoicArchiveCoverage | null = null;
  try {
    // The directory walk yields off this request.  The snapshot reports the last
    // finished count (0 until the first walk completes) instead of readdirSync.
    void refreshRoicArtifactFileCount();
    roicArchive = summarizeRoicArchiveCoverage({
      artifactFiles: peekRoicArtifactFileCount() ?? 0
    });
  } catch {
    roicArchive = null;
  }
  timings.roicArchive = sectionMs(roicStarted);

  const taskJournalStarted = Date.now();
  const taskJournal = getTaskJournalSummary(new Date(Date.now() - 24 * 60 * 60 * 1_000).toISOString(), {
    skipLastStatus: true
  });
  timings.taskJournal = sectionMs(taskJournalStarted);
  timings.total = sectionMs(buildStarted);

  let congressInboundPush: OpsSnapshot["congressInboundPush"] = null;
  try {
    const latest = latestPeerPushReceipt();
    if (latest && isPeerPushHealth(latest.health)) {
      congressInboundPush = {
        pushId: latest.pushId.startsWith("missing:") ? null : latest.pushId,
        health: latest.health,
        deliveredAt: latest.deliveredAt,
        consumedAt: latest.consumedAt,
        receivedAt: latest.receivedAt,
      };
    }
  } catch {
    congressInboundPush = null;
  }

  return {
    asOf: new Date().toISOString(),
    timingsMs: timings,
    congressInboundPush,
    schedulerLastTick: lastTick ?? null,
    schedulerAgeSeconds: Number.isFinite(tickMs) ? Math.round((Date.now() - tickMs) / 1000) : null,
    dependencies,
    storage,
    storageHygiene,
    enrichmentCoverage,
    roicArchive,
    taskJournal,
    pineconeIngest,
    quoteProviderBreakers: listOpenApiCircuitBreakers(),
    recentRunsFilters: runFilters,
    users
  };
}

const OPS_SNAPSHOT_CACHE_TTL_MS = 45_000;

/** Most snapshots the cache holds at once.  Each entry is a full snapshot, and the run filters put
 *  free-form values (an account label, a `since` time) into the key, so an agent polling with a
 *  moving `since` must not grow the cache for the life of the trading process. */
export const OPS_SNAPSHOT_CACHE_MAX_ENTRIES = 16;

type BoundedCacheEntry<V> = { expiresAt: number; value: V };

/**
 * Store one cache entry and keep the cache bounded: sweep expired entries, re-insert `key` as the
 * newest, then drop the oldest (Map insertion order) until at most `maxEntries` remain.
 */
export function storeBoundedCacheEntry<V>(
  cache: Map<string, BoundedCacheEntry<V>>,
  key: string,
  entry: BoundedCacheEntry<V>,
  maxEntries: number,
  now: number = Date.now()
): void {
  for (const [cachedKey, cached] of cache) {
    if (cached.expiresAt <= now) cache.delete(cachedKey);
  }
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > Math.max(1, maxEntries)) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

type OpsSnapshotCacheEntry = BoundedCacheEntry<OpsSnapshot>;
const opsSnapshotCache = new Map<string, OpsSnapshotCacheEntry>();
const opsSnapshotInFlight = new Map<string, Promise<OpsSnapshot>>();

function opsSnapshotCacheKey(input: BuildOpsSnapshotInput): string {
  // The run filters are part of the key, so a filtered list is never served to an unfiltered caller.
  const filters = normalizedRunFilters(input.runFilters);
  return `${input.runsPerUser ?? 20}\0${input.auditPerUser ?? 40}\0${filters.account ?? ""}\0${(filters.statuses ?? []).join(",")}\0${filters.since ?? ""}`;
}

/** Caller-owned snapshot.  `attachOpsOrderSummaries` assigns `account.orders` on the
 *  object it receives.  A shallow copy of the cache entry still shares `users[]`, so
 *  each return copies users and accounts before anyone can mutate them. */
function opsSnapshotForCaller(snapshot: OpsSnapshot, buildMeta: OpsSnapshotBuildMeta): OpsSnapshot {
  return {
    ...snapshot,
    buildMeta: { ...buildMeta },
    users: snapshot.users.map((user) => ({
      ...user,
      accounts: user.accounts.map((account) => ({ ...account }))
    }))
  };
}

/** Cached wrapper — 45s TTL, single-flight per (runs, audit, run filters) limits prod hammering.
 *  The cache holds at most OPS_SNAPSHOT_CACHE_MAX_ENTRIES snapshots. */
export async function getOrBuildOpsSnapshot(input: BuildOpsSnapshotInput = {}): Promise<OpsSnapshot> {
  const key = opsSnapshotCacheKey(input);
  const now = Date.now();
  const ttlSeconds = Math.round(OPS_SNAPSHOT_CACHE_TTL_MS / 1_000);
  const hit = opsSnapshotCache.get(key);
  if (hit && hit.expiresAt > now) {
    return opsSnapshotForCaller(hit.value, { cacheHit: true, cacheTtlSeconds: ttlSeconds });
  }

  let pending = opsSnapshotInFlight.get(key);
  if (!pending) {
    pending = (async () => {
      try {
        const value = await buildOpsSnapshot(input);
        const withMeta: OpsSnapshot = {
          ...value,
          buildMeta: { cacheHit: false, cacheTtlSeconds: ttlSeconds }
        };
        storeBoundedCacheEntry(
          opsSnapshotCache,
          key,
          { expiresAt: Date.now() + OPS_SNAPSHOT_CACHE_TTL_MS, value: withMeta },
          OPS_SNAPSHOT_CACHE_MAX_ENTRIES
        );
        return withMeta;
      } finally {
        opsSnapshotInFlight.delete(key);
      }
    })();
    opsSnapshotInFlight.set(key, pending);
  }

  const built = await pending;
  return opsSnapshotForCaller(built, built.buildMeta ?? { cacheHit: false, cacheTtlSeconds: ttlSeconds });
}

/** Entries currently held by the snapshot cache (tests pin the bound). */
export function opsSnapshotCacheSizeForTests(): number {
  return opsSnapshotCache.size;
}

export function resetOpsSnapshotCacheForTests(): void {
  opsSnapshotCache.clear();
  opsSnapshotInFlight.clear();
  resetOpsSnapshotLitestreamAgeCacheForTests();
}

const DEFAULT_ORDERS_TIMEOUT_MS = 8_000;

/** Best-effort: attach per-account broker order-list summaries (for open-vs-history diagnosis).
 *  Never throws — failures land in `orders.error`. Opt-in from `/api/ops/snapshot?orders=1`.
 *  `includeDetail` (opt-in from `?ordersDetail=1`) additionally attaches `account.ordersDetail`
 *  — see `order-role-context.ts`'s `buildOpsWorkingOrderDetails`; counts in `account.orders` are
 *  unaffected either way. */
export async function attachOpsOrderSummaries(
  snapshot: OpsSnapshot,
  input: { timeoutMs?: number; includeDetail?: boolean } = {}
): Promise<OpsSnapshot> {
  const timeoutMs = input.timeoutMs ?? DEFAULT_ORDERS_TIMEOUT_MS;
  const includeDetail = input.includeDetail ?? false;
  const { getBrokerGateway } = await import("./broker");

  for (const user of snapshot.users) {
    for (const account of user.accounts) {
      if (!account.accountNumber || account.policyReadError) {
        account.orders = null;
        if (includeDetail) account.ordersDetail = null;
        continue;
      }
      try {
        const policy = peekPolicy(user.userId, account.connectedAccountId);
        if (!policy.accountNumber) {
          account.orders = null;
          if (includeDetail) account.ordersDetail = null;
          continue;
        }
        const gateway = getBrokerGateway(policy, user.userId);
        const orders = await Promise.race([
          gateway.getEquityOrders(policy.accountNumber),
          new Promise<never>((_, reject) => {
            setTimeout(() => reject(new Error(`getEquityOrders timed out after ${timeoutMs}ms`)), timeoutMs);
          })
        ]);
        account.orders = summarizeBrokerOrderList(orders);
        if (includeDetail) {
          account.ordersDetail = buildOpsWorkingOrderDetails(orders, user.userId, policy.accountNumber);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        account.orders = {
          listedCount: 0,
          liveCount: 0,
          workingCount: 0,
          doneForDayCount: 0,
          topStates: [],
          error: message.slice(0, 400)
        };
        if (includeDetail) account.ordersDetail = null;
      }
    }
  }
  return snapshot;
}
