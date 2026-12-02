// Model CLASS statistics (ST-4692).
//
// Owner intent: a model class evolves and is renamed over time (Gemini Pro became Argon, then
// Carbon and Neon), and a class statistic must "include all previous stats within the same or
// the similar matched prior classes/models", with a hover that shows which models a figure is
// made of.  This module is that layer: one row per (class, seat) that SUMS every member the
// class registry (./model-classes) places in it, and carries the member breakdown so the view
// can always answer "what is this number made of".
//
// What it deliberately does not do:
//   - It never changes a per-model row.  A model's own row stays strictly its own numbers
//     (./model-stats, owner ruling 2026-11-04); the class rows are an ADDITIONAL layer.
//   - It never mixes classes.  The class of a model comes only from `modelClassIdFor`.
//   - It never shows a rate without the sample behind it: every rate has its n next to it, and a
//     rate over zero samples is null, not 0.
//
// Members are keyed by the model's OWN id (lead decision D7, ./model-own-id): gemini-3.5-flash and
// gemini-4-hydrogen are two members of the Gemini Flash class, each with its own share.  The class
// is the only place where earlier models' history meets the current one.
//
// Pure aggregation only (no database, no clock), so it is unit-testable and its TYPES can be
// imported by the client drawer.
import { ownModelId } from "./model-own-id";
import { isUnclassifiedModelClass, listModelClasses, modelClassIdFor, modelClassInfo } from "./model-classes";
import {
  MODEL_STATS_LIVE_MIN_SAMPLES,
  MODEL_STATS_PERF_MIN,
  lateRoleForUsageContext,
  medianMs,
  percentileMs,
  roleForUsageContext,
  type ModelRoleStats,
  type ResolvedLatencySample,
  type UsageRowLike
} from "./model-stats";
import type { ModelDecisionLedgerRow } from "./model-decision-ledger";
import type { OpenRouterSeatLatencyRow } from "./openrouter-records";

export type ModelClassSeat = "green" | "red";

/**
 * Repeat decisions on one setup collapse into one scenario before any hindsight return is scored.
 * Same window as RED_TEAM_DEDUP_WINDOW_DAYS (src/lib/performance.ts, 2026-09-25 review: 79 vetoes
 * were 24 unique scenarios): same symbol and side, issued within 7 calendar days of the previous
 * one.  The earliest decision is the one scored.  Unlike that user-wide scorecard, the chain here
 * is per deciding CLASS, because these rows compare classes: a class is scored once per setup,
 * and a second class judging the same setup is scored on its own decision.  The constant is
 * repeated here because performance.ts opens the database and this module must stay pure.
 */
export const MODEL_CLASS_SCENARIO_WINDOW_DAYS = 7;

/** The ledger fields the class rollup reads (tests can build these without a database). */
export type ModelClassLedgerRowLike = Pick<
  ModelDecisionLedgerRow,
  | "id"
  | "runId"
  | "decidedAt"
  | "symbol"
  | "side"
  | "greenModel"
  | "greenModelCanonical"
  | "redModel"
  | "redModelCanonical"
  | "redVerdict"
  | "executed"
  | "outcomeBasis"
  | "outcomeStatus"
  | "returnPct"
  | "alphaPct"
  | "pnlUsd"
  | "cfReturn5d"
  | "attribution"
>;

/** What a class's PROPOSALS did (Green seat). */
export interface GreenDecisionStats {
  /** Proposals this class made in the window. */
  proposals: number;
  /** Of those, how many became a real position. */
  filled: number;
  /** Of those, how many the Red Team rejected / cut to half size. */
  vetoed: number;
  halved: number;
  /** Proposals whose model was recovered from the run's usage rows (exactly one candidate), not
   *  stamped on the proposal itself.  Disclosed so the count is never read as fully recorded. */
  inferred: number;
  /** Executed proposals with a final outcome: the n behind winRate / avgReturnPct. */
  executedGraded: number;
  /** Share of executedGraded with a positive return (0-100, 1 decimal); null when none. */
  winRate: number | null;
  avgReturnPct: number | null;
  /** Executed, graded proposals that also carry a benchmark-excess figure: the n of avgAlphaPct. */
  alphaGraded: number;
  avgAlphaPct: number | null;
  /** Sum of realized P&L over the pnlCount executed proposals that report one; null when none. */
  totalPnlUsd: number | null;
  pnlCount: number;
  /** Proposals that were NOT executed and whose idea has a matured hindsight return, after repeat
   *  proposals of one setup were collapsed: the n behind counterfactualWinRate. */
  counterfactualGraded: number;
  /** Share of counterfactualGraded where the idea would have made money; null when none. */
  counterfactualWinRate: number | null;
  avgCounterfactualReturnPct: number | null;
  /** Repeat proposals of an already-counted setup that were left out of the counterfactual score. */
  counterfactualRepeats: number;
}

/** What a class's REVIEWS did (Red seat). */
export interface RedDecisionStats {
  /** Reviews that produced a verdict (approved + halved + rejected). */
  reviewed: number;
  approved: number;
  halved: number;
  rejected: number;
  /** Reviews where the Red chain could not answer.  Not part of `reviewed`. */
  unavailable: number;
  /** Rejections with a matured hindsight return, after repeat vetoes of one setup were collapsed:
   *  the n behind vetoRightRate / avgForgoneReturnPct. */
  vetoGraded: number;
  /** Share of vetoGraded where the vetoed idea did NOT make money (return <= 0); null when none. */
  vetoRightRate: number | null;
  /** Mean return of the vetoed ideas (%).  Negative means the vetoes avoided losses. */
  avgForgoneReturnPct: number | null;
  /** Repeat vetoes of an already-counted setup that were left out of the veto score. */
  vetoRepeats: number;
  /** Half-size verdicts that became a position with a final outcome. */
  halfGraded: number;
  /** Share of halfGraded where the position lost money, so the haircut saved money; null when none. */
  halfSavedRate: number | null;
  avgHalfReturnPct: number | null;
  /** Approvals that became a position with a final outcome. */
  approvedGraded: number;
  /** Share of approvedGraded with a positive return; null when none. */
  approvedWinRate: number | null;
  avgApprovedReturnPct: number | null;
}

/** One raw model id behind a member and what it contributed. */
export interface ModelClassSlugCount {
  slug: string;
  /** `requested`: the id the app asked for (usage rows and stamped decisions).
   *  `served`: the concrete model the provider answered with. */
  kind: "requested" | "served";
  /** Calls (live and late) recorded under this id. */
  calls: number;
  /** Decisions stamped with this id. */
  decisions: number;
}

/** One model of the class and its own share of every class figure. */
export interface ModelClassMemberStats {
  /** The model's OWN id (D7): the display slug for a catalog row's own ids, else the id itself. */
  model: string;
  /** True when the class currently offers this model. */
  current: boolean;
  /** Every raw id recorded for this member, most-used first. */
  rawSlugs: string[];
  slugCounts: ModelClassSlugCount[];
  /** Live calls (late replies are in lateCalls, failed attempts in failedCalls). */
  calls: number;
  lateCalls: number;
  /** Total cost, live, late and failed attempts (USD). */
  costUsd: number;
  lateCostUsd: number;
  /** Live calls with no cost on record (D9). */
  uncostedCalls: number;
  /** Mean live cost per call over the calls with a cost on record; null when none has one. */
  avgCostUsd: number | null;
  /** Usage rows recorded as failed (D8) and what they cost. */
  failedCalls: number;
  failedCostUsd: number;
  /** Mean tokens per live call over the callsWithTokens calls that reported usage. */
  avgTokensPerCall: number | null;
  callsWithTokens: number;
  latencySamples: number;
  p50LatencyMs: number | null;
  /** Timed attempts (successes plus failures) and how many of them failed. */
  attempts: number;
  failures: number;
  /** Of the failures, replies that arrived after the soft timeout (class-stats-3). */
  timedOut: number;
  /** Green: proposals.  Red: reviews that produced a verdict. */
  decisions: number;
  /** Decisions with a final outcome behind a rate (Green: executed + counterfactual;
   *  Red: vetoes + half-size + approvals). */
  graded: number;
  green: GreenDecisionStats | null;
  red: RedDecisionStats | null;
  firstSeen: string | null;
  lastSeen: string | null;
}

/** OpenRouter's own generation-time record for the class and seat, when it could be attributed
 *  to exactly one seat.  A separate, labelled figure: it never replaces our own measurement. */
export interface ModelClassOpenRouterLatency {
  requests: number;
  hours: number;
  /** Request-weighted median of OpenRouter's HOURLY p50 / p90 generation time (ms).  OpenRouter
   *  reports percentiles per hour, so these are typical hourly values, not pooled percentiles. */
  p50GenerationMs: number | null;
  p90GenerationMs: number | null;
  /** Same weighting over OpenRouter's "latency" (roughly time to first token). */
  p50LatencyMs: number | null;
  /** The dated model versions behind the figure, most requests first. */
  models: Array<{ slug: string; requests: number }>;
}

export interface ModelClassRoleStats {
  classId: string;
  classLabel: string;
  provider: string;
  providerLabel: string;
  role: ModelClassSeat;
  /** Models the class offers today (catalog order).  Empty for a retired class. */
  currentModels: string[];
  retiredClass: boolean;
  /** True for the one-model class of an id no class rule could place. */
  unclassified: boolean;
  /** Live calls in the window: usage rows whose status is NULL or "success" (D8).  Late replies
   *  are in lateCalls and failed attempts in failedCalls. */
  calls: number;
  /** Late replies: the run had moved on, the provider still billed. */
  lateCalls: number;
  lateCostUsd: number;
  /** Usage rows recorded as failed (D8: a reply with no usable content), and what they cost. */
  failedCalls: number;
  failedCostUsd: number;
  /** Everything spent on the class in this seat: live, late and failed attempts (USD). */
  totalCostUsd: number;
  /** The part of totalCostUsd the transport billed, and the part estimated from the price table. */
  billedCostUsd: number;
  estimatedCostUsd: number;
  /** Live calls with no cost on record (cost NULL, or $0 with tokens above zero), left out of
   *  avgCostUsd (D9). */
  uncostedCalls: number;
  /** Live cost per live call over the calls with a cost on record; null when none has one (D9). */
  avgCostUsd: number | null;
  totalTokens: number;
  callsWithTokens: number;
  avgTokensPerCall: number | null;
  /** Our own response time over successful calls; latencySamples is the n. */
  p50LatencyMs: number | null;
  p90LatencyMs: number | null;
  latencySamples: number;
  /** How many of those samples came from the usage row and how many from the older audit. */
  latencyUsageSamples: number;
  latencyAuditSamples: number;
  /** Timed attempts (successes plus failed attempts) and the failures among them.  Failures are
   *  refused calls, replies after the soft timeout (timedOut) and replies with no usable content. */
  attempts: number;
  failures: number;
  timedOut: number;
  /** failures / attempts (0-100, 1 decimal); null without attempts. */
  failureRate: number | null;
  /** The seat's coverage start (from then on every call of the seat was timed), when it is after
   *  the class's first call in the window (class-stats-7, cs-v1): Response Time and Failure Rate
   *  cover only attempts from this date, while Calls covers every call in the window.  Null when
   *  the two cover the same span. */
  timedSince: string | null;
  /** Live calls on or after the seat's coverage start: the calls of the period Response Time and
   *  Failure Rate cover.  Equals `calls` when the whole window is covered. */
  timedCalls: number;
  openRouter: ModelClassOpenRouterLatency | null;
  /** Green: proposals.  Red: reviews that produced a verdict. */
  decisions: number;
  graded: number;
  green: GreenDecisionStats | null;
  red: RedDecisionStats | null;
  firstSeen: string | null;
  lastSeen: string | null;
  /** The models behind every figure above, most calls first.  Each class total is the sum of the
   *  member values. */
  members: ModelClassMemberStats[];
}

/** Decisions that no model made or that could not be credited to one. */
export interface ModelClassDecisionSideBuckets {
  /** Owner-staged trades (phone or chat).  Shown as their own bucket, never as a model. */
  manual: GreenDecisionStats;
  /** Proposals the app's own rules wrote (protective exits, funding sells, synthetic stops).  No
   *  model proposed them and nothing is missing, so they are counted apart: never a model, never
   *  a class, never part of `unattributed`. */
  systemRules: number;
  /** The data gap: decisions a model made but whose model was neither recorded nor recoverable,
   *  per seat. */
  unattributed: { green: number; red: number };
}

export interface AggregateModelClassStatsInput {
  /** Grouped llm_usage totals, already limited to the stats window by the reader. */
  usageRows: UsageRowLike[];
  /** Reconciled latency observations (resolveLatencySamples in ./model-stats). */
  latencySamples: ResolvedLatencySample[];
  /** Decision ledger rows.  Pass the full history: rows decided before `sinceIso` are left out of
   *  every count but still mark later repeats of the same setup as repeats. */
  ledgerRows: ModelClassLedgerRowLike[];
  openRouterLatency?: OpenRouterSeatLatencyRow[];
  /** Lower bound of the stats window (ISO-8601).  Undefined: all time. */
  sinceIso?: string;
  /** Per seat, the coverage start: from then on every call of the seat was timed
   *  (getSeatTimingSince in ./model-stats-report, all time).  Latency samples dated before it are
   *  left out of the class rows, and a class whose first call in the window precedes it says so
   *  (class-stats-7, cs-v1).  Absent: every sample counts and nothing is disclosed. */
  timingSince?: { green?: string | null; red?: string | null };
  /** List every class that currently offers a model even when it has no data (default true). */
  includeOfferedClasses?: boolean;
}

// ---- accumulators -------------------------------------------------------------------------------

interface GreenAcc {
  proposals: number;
  filled: number;
  vetoed: number;
  halved: number;
  inferred: number;
  executedGraded: number;
  executedWins: number;
  executedReturnSum: number;
  alphaGraded: number;
  alphaSum: number;
  pnlCount: number;
  pnlSum: number;
  cfGraded: number;
  cfWins: number;
  cfReturnSum: number;
  cfRepeats: number;
}

interface RedAcc {
  approved: number;
  halved: number;
  rejected: number;
  unavailable: number;
  vetoGraded: number;
  vetoRight: number;
  forgoneSum: number;
  vetoRepeats: number;
  halfGraded: number;
  halfSaved: number;
  halfReturnSum: number;
  approvedGraded: number;
  approvedWins: number;
  approvedReturnSum: number;
}

interface MemberAcc {
  model: string;
  slugs: Map<string, ModelClassSlugCount>;
  calls: number;
  timedCalls: number;
  uncostedCalls: number;
  lateCalls: number;
  failedCalls: number;
  liveCostUsd: number;
  lateCostUsd: number;
  failedCostUsd: number;
  billedCostUsd: number;
  estimatedCostUsd: number;
  totalTokens: number;
  callsWithTokens: number;
  durations: number[];
  usageSamples: number;
  auditSamples: number;
  failures: number;
  timedOut: number;
  green: GreenAcc;
  red: RedAcc;
  firstSeen: string | null;
  lastSeen: string | null;
  /** Earliest live / late / failed call of this member in the window (usage rows only). */
  firstCallAt: string | null;
}

interface ClassAcc {
  classId: string;
  role: ModelClassSeat;
  members: Map<string, MemberAcc>;
  openRouter: OpenRouterSeatLatencyRow[];
}

function emptyGreen(): GreenAcc {
  return {
    proposals: 0,
    filled: 0,
    vetoed: 0,
    halved: 0,
    inferred: 0,
    executedGraded: 0,
    executedWins: 0,
    executedReturnSum: 0,
    alphaGraded: 0,
    alphaSum: 0,
    pnlCount: 0,
    pnlSum: 0,
    cfGraded: 0,
    cfWins: 0,
    cfReturnSum: 0,
    cfRepeats: 0
  };
}

function emptyRed(): RedAcc {
  return {
    approved: 0,
    halved: 0,
    rejected: 0,
    unavailable: 0,
    vetoGraded: 0,
    vetoRight: 0,
    forgoneSum: 0,
    vetoRepeats: 0,
    halfGraded: 0,
    halfSaved: 0,
    halfReturnSum: 0,
    approvedGraded: 0,
    approvedWins: 0,
    approvedReturnSum: 0
  };
}

/** Add every counter of `source` into `target` (both accumulators hold only numbers). */
function addInto<T extends GreenAcc | RedAcc>(target: T, source: T): void {
  const into = target as unknown as Record<string, number>;
  for (const [field, value] of Object.entries(source as unknown as Record<string, number>)) into[field] = (into[field] ?? 0) + value;
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function pct(part: number, whole: number): number | null {
  return whole > 0 ? Number(((part / whole) * 100).toFixed(1)) : null;
}

function mean(sum: number, count: number): number | null {
  return count > 0 ? Number((sum / count).toFixed(2)) : null;
}

function finalizeGreen(acc: GreenAcc): GreenDecisionStats {
  return {
    proposals: acc.proposals,
    filled: acc.filled,
    vetoed: acc.vetoed,
    halved: acc.halved,
    inferred: acc.inferred,
    executedGraded: acc.executedGraded,
    winRate: pct(acc.executedWins, acc.executedGraded),
    avgReturnPct: mean(acc.executedReturnSum, acc.executedGraded),
    alphaGraded: acc.alphaGraded,
    avgAlphaPct: mean(acc.alphaSum, acc.alphaGraded),
    totalPnlUsd: acc.pnlCount > 0 ? Number(acc.pnlSum.toFixed(2)) : null,
    pnlCount: acc.pnlCount,
    counterfactualGraded: acc.cfGraded,
    counterfactualWinRate: pct(acc.cfWins, acc.cfGraded),
    avgCounterfactualReturnPct: mean(acc.cfReturnSum, acc.cfGraded),
    counterfactualRepeats: acc.cfRepeats
  };
}

function finalizeRed(acc: RedAcc): RedDecisionStats {
  return {
    reviewed: acc.approved + acc.halved + acc.rejected,
    approved: acc.approved,
    halved: acc.halved,
    rejected: acc.rejected,
    unavailable: acc.unavailable,
    vetoGraded: acc.vetoGraded,
    vetoRightRate: pct(acc.vetoRight, acc.vetoGraded),
    avgForgoneReturnPct: mean(acc.forgoneSum, acc.vetoGraded),
    vetoRepeats: acc.vetoRepeats,
    halfGraded: acc.halfGraded,
    halfSavedRate: pct(acc.halfSaved, acc.halfGraded),
    avgHalfReturnPct: mean(acc.halfReturnSum, acc.halfGraded),
    approvedGraded: acc.approvedGraded,
    approvedWinRate: pct(acc.approvedWins, acc.approvedGraded),
    avgApprovedReturnPct: mean(acc.approvedReturnSum, acc.approvedGraded)
  };
}

function greenGraded(acc: GreenAcc): number {
  return acc.executedGraded + acc.cfGraded;
}

function redGraded(acc: RedAcc): number {
  return acc.vetoGraded + acc.halfGraded + acc.approvedGraded;
}

// ---- ledger reading rules -----------------------------------------------------------------------

/** Outcome states that are not a final grade (socratic_decisions outcome.status vocabulary). */
const UNGRADED_OUTCOME_STATUSES = new Set(["open", "pending", "unknown", "unresolvable"]);

/** The row's headline return when its outcome is final, else null. */
function gradedReturn(row: ModelClassLedgerRowLike): number | null {
  if (!finite(row.returnPct)) return null;
  const status = (row.outcomeStatus ?? "").trim().toLowerCase();
  if (!status || UNGRADED_OUTCOME_STATUSES.has(status)) return null;
  return row.returnPct;
}

/** Return of the real position the proposal became; null unless it was executed and graded. */
function positionReturn(row: ModelClassLedgerRowLike): number | null {
  if (!row.executed || row.outcomeBasis === "counterfactual") return null;
  return gradedReturn(row);
}

/** What the idea did in hindsight, side-signed so positive means it made money: the 5-day
 *  counterfactual when one matured, else the decision's own final outcome.
 *
 *  An unexecuted row falls back to its decision's outcome only when the ledger says that outcome is
 *  hindsight (`outcomeBasis` counterfactual, ST-4692 review).  The ledger gives an unexecuted row an
 *  outcome only when the idea was vetoed, blocked or refused by the broker, or was blocked or vetoed
 *  in its run (or the run kept a counterfactual for that symbol) before it expired, was withdrawn or
 *  was never placed.  An opening that simply expired, was withdrawn or was never placed therefore has
 *  nothing to score here, whatever its status (D10).  Proposal status is never read: `executed`
 *  alone says whether a position exists (a partial fill keeps the status `placed`). */
function ideaReturn(row: ModelClassLedgerRowLike): number | null {
  if (finite(row.cfReturn5d)) return row.cfReturn5d;
  if (!row.executed && row.outcomeBasis !== "counterfactual") return null;
  return gradedReturn(row);
}

/** True when the idea has a hindsight return, so the decision can be scored (class-stats-6). */
function hasIdeaReturn(row: ModelClassLedgerRowLike): boolean {
  return ideaReturn(row) !== null;
}

/** Owner-staged trades (ST-4692, amendment A): no model proposed them. */
export function isManualLedgerRow(row: Pick<ModelClassLedgerRowLike, "attribution" | "runId">): boolean {
  return row.attribution === "manual" || /^(?:mobile|chat):/.test(row.runId ?? "");
}

/** Proposals the app's own rules wrote (ST-4692): no model proposed them.  An owner-staged trade
 *  is Manual first, whatever else its row says. */
export function isSystemLedgerRow(row: Pick<ModelClassLedgerRowLike, "attribution" | "runId">): boolean {
  return row.attribution === "system" && !isManualLedgerRow(row);
}

/** Scenario group of a proposal that was not executed: its proposing class, or the Manual / App
 *  Rules bucket. */
function proposalScenarioGroup(row: ModelClassLedgerRowLike): string {
  if (isManualLedgerRow(row)) return "manual";
  if (isSystemLedgerRow(row)) return "system";
  return modelClassIdFor(row.greenModel ?? row.greenModelCanonical);
}

/** Scenario group of a veto: the reviewing class. */
function vetoScenarioGroup(row: ModelClassLedgerRowLike): string {
  return modelClassIdFor(row.redModel ?? row.redModelCanonical);
}

/**
 * Which rows are the SCORED decision of their group on a setup.  Rows are chained per group,
 * symbol and side: a row within the window of the previous row of the same chain belongs to that
 * scenario.  The group is the deciding class, so a class is scored once per setup while two
 * different classes judging the same setup are each scored on their own decision.  A row with an
 * unreadable date is never collapsed (it cannot be shown to be a repeat).
 *
 * The scored row of a scenario is its earliest row that CAN be scored (`scorable`), not simply its
 * earliest row (class-stats-6): a placing_failed proposal with no hindsight return on day 0 and a
 * vetoed one with a matured counterfactual on day 2 are one setup, and the day-2 row is the one
 * scored.  Unscorable rows still extend the chain, so they never split one setup into two.  Every
 * scorable row after the scored one is a repeat.
 */
function scenarioSurvivors(
  rows: ModelClassLedgerRowLike[],
  groupOf: (row: ModelClassLedgerRowLike) => string,
  scorable: (row: ModelClassLedgerRowLike) => boolean
): Set<string> {
  const survivors = new Set<string>();
  const chronological = [...rows].sort((a, b) => {
    const at = Date.parse(a.decidedAt);
    const bt = Date.parse(b.decidedAt);
    if (Number.isFinite(at) && Number.isFinite(bt) && at !== bt) return at - bt;
    return a.id.localeCompare(b.id);
  });
  const chains = new Map<string, { lastAt: number; scored: boolean }>();
  const windowMs = MODEL_CLASS_SCENARIO_WINDOW_DAYS * 86_400_000;
  for (const row of chronological) {
    const clusterKey = `${groupOf(row)}|${row.symbol.trim().toUpperCase()}:${row.side || "unspecified"}`;
    const at = Date.parse(row.decidedAt);
    const canScore = scorable(row);
    if (!Number.isFinite(at)) {
      // Undatable: its own scenario, never collapsed, and it does not extend a chain.
      if (canScore) survivors.add(row.id);
      continue;
    }
    const chain = chains.get(clusterKey);
    const continues = chain !== undefined && at - chain.lastAt <= windowMs;
    if (!continues) {
      chains.set(clusterKey, { lastAt: at, scored: canScore });
      if (canScore) survivors.add(row.id);
      continue;
    }
    chain.lastAt = at;
    if (canScore && !chain.scored) {
      chain.scored = true;
      survivors.add(row.id);
    }
  }
  return survivors;
}

function inWindow(iso: string | null | undefined, sinceIso: string | undefined): boolean {
  if (!sinceIso) return true;
  return typeof iso === "string" && iso >= sinceIso;
}

function applyGreenDecision(acc: GreenAcc, row: ModelClassLedgerRowLike, counterfactualSurvivors: ReadonlySet<string>): void {
  acc.proposals += 1;
  if (row.attribution === "inferred") acc.inferred += 1;
  if (row.executed) acc.filled += 1;
  if (row.redVerdict === "reject") acc.vetoed += 1;
  if (row.redVerdict === "approve-at-half") acc.halved += 1;
  if (row.executed) {
    const realized = positionReturn(row);
    if (realized !== null) {
      acc.executedGraded += 1;
      if (realized > 0) acc.executedWins += 1;
      acc.executedReturnSum += realized;
      if (finite(row.alphaPct)) {
        acc.alphaGraded += 1;
        acc.alphaSum += row.alphaPct;
      }
    }
    if (finite(row.pnlUsd)) {
      acc.pnlCount += 1;
      acc.pnlSum += row.pnlUsd;
    }
    return;
  }
  const hindsight = ideaReturn(row);
  if (hindsight === null) return;
  if (!counterfactualSurvivors.has(row.id)) {
    acc.cfRepeats += 1;
    return;
  }
  acc.cfGraded += 1;
  if (hindsight > 0) acc.cfWins += 1;
  acc.cfReturnSum += hindsight;
}

function applyRedDecision(acc: RedAcc, row: ModelClassLedgerRowLike, vetoSurvivors: ReadonlySet<string>): void {
  if (row.redVerdict === "unavailable") {
    acc.unavailable += 1;
    return;
  }
  if (row.redVerdict === "approve") {
    acc.approved += 1;
    const realized = positionReturn(row);
    if (realized !== null) {
      acc.approvedGraded += 1;
      if (realized > 0) acc.approvedWins += 1;
      acc.approvedReturnSum += realized;
    }
    return;
  }
  if (row.redVerdict === "approve-at-half") {
    acc.halved += 1;
    const realized = positionReturn(row);
    if (realized !== null) {
      acc.halfGraded += 1;
      // A losing position at half size lost half as much: the haircut saved money.
      if (realized < 0) acc.halfSaved += 1;
      acc.halfReturnSum += realized;
    }
    return;
  }
  if (row.redVerdict === "reject") {
    acc.rejected += 1;
    const hindsight = ideaReturn(row);
    if (hindsight === null) return;
    if (!vetoSurvivors.has(row.id)) {
      acc.vetoRepeats += 1;
      return;
    }
    acc.vetoGraded += 1;
    if (hindsight <= 0) acc.vetoRight += 1;
    acc.forgoneSum += hindsight;
  }
}

// ---- aggregation --------------------------------------------------------------------------------

function touch(member: MemberAcc, iso: string | null | undefined): void {
  if (typeof iso !== "string" || !iso) return;
  if (member.firstSeen === null || iso < member.firstSeen) member.firstSeen = iso;
  if (member.lastSeen === null || iso > member.lastSeen) member.lastSeen = iso;
}

function noteSlug(member: MemberAcc, slug: string | null | undefined, kind: ModelClassSlugCount["kind"], calls: number, decisions: number): void {
  const name = typeof slug === "string" ? slug.trim() : "";
  if (!name || (calls <= 0 && decisions <= 0)) return;
  const slugKey = `${kind} ${name}`;
  const entry = member.slugs.get(slugKey);
  if (entry) {
    entry.calls += calls;
    entry.decisions += decisions;
  } else {
    member.slugs.set(slugKey, { slug: name, kind, calls, decisions });
  }
}

/** OpenRouter hour keys are "YYYY-MM-DD HH:00:00" in UTC. */
function openRouterHourToIso(hour: string): string {
  const trimmed = hour.trim();
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed) ? `${trimmed.replace(" ", "T")}.000Z` : trimmed;
}

/** Median of `values` where each value counts `weight` times; null when nothing has weight. */
function weightedMedian(points: Array<{ value: number | null; weight: number }>): number | null {
  const usable = points
    .filter((point): point is { value: number; weight: number } => finite(point.value) && point.weight > 0)
    .sort((a, b) => a.value - b.value);
  const total = usable.reduce((sum, point) => sum + point.weight, 0);
  if (total <= 0) return null;
  let running = 0;
  for (const point of usable) {
    running += point.weight;
    if (running * 2 >= total) return Math.round(point.value);
  }
  return Math.round(usable[usable.length - 1].value);
}

function finalizeOpenRouter(rows: OpenRouterSeatLatencyRow[]): ModelClassOpenRouterLatency | null {
  const usable = rows.filter((row) => finite(row.requestCount) && row.requestCount > 0);
  if (usable.length === 0) return null;
  const byModel = new Map<string, number>();
  for (const row of usable) byModel.set(row.modelPermaslug, (byModel.get(row.modelPermaslug) ?? 0) + row.requestCount);
  return {
    requests: usable.reduce((sum, row) => sum + row.requestCount, 0),
    hours: new Set(usable.map((row) => row.hour)).size,
    p50GenerationMs: weightedMedian(usable.map((row) => ({ value: row.p50GenerationMs, weight: row.requestCount }))),
    p90GenerationMs: weightedMedian(usable.map((row) => ({ value: row.p90GenerationMs, weight: row.requestCount }))),
    p50LatencyMs: weightedMedian(usable.map((row) => ({ value: row.p50LatencyMs, weight: row.requestCount }))),
    models: [...byModel.entries()]
      .map(([slug, requests]) => ({ slug, requests }))
      .sort((a, b) => b.requests - a.requests || a.slug.localeCompare(b.slug))
  };
}

function memberStats(acc: MemberAcc, role: ModelClassSeat, currentModels: readonly string[]): ModelClassMemberStats {
  // Most-used first; on a tie the id the app asked for comes before the model that served it.
  const slugCounts = [...acc.slugs.values()].sort(
    (a, b) => b.calls - a.calls || b.decisions - a.decisions || a.kind.localeCompare(b.kind) || a.slug.localeCompare(b.slug)
  );
  const red = finalizeRed(acc.red);
  const costedCalls = acc.calls - acc.uncostedCalls;
  return {
    model: acc.model,
    current: currentModels.includes(acc.model),
    rawSlugs: [...new Set(slugCounts.map((entry) => entry.slug))],
    slugCounts,
    calls: acc.calls,
    lateCalls: acc.lateCalls,
    costUsd: Number((acc.liveCostUsd + acc.lateCostUsd + acc.failedCostUsd).toFixed(6)),
    lateCostUsd: Number(acc.lateCostUsd.toFixed(6)),
    uncostedCalls: acc.uncostedCalls,
    avgCostUsd: costedCalls > 0 ? Number((acc.liveCostUsd / costedCalls).toFixed(6)) : null,
    failedCalls: acc.failedCalls,
    failedCostUsd: Number(acc.failedCostUsd.toFixed(6)),
    avgTokensPerCall: acc.callsWithTokens > 0 && acc.totalTokens > 0 ? Math.round(acc.totalTokens / acc.callsWithTokens) : null,
    callsWithTokens: acc.callsWithTokens,
    latencySamples: acc.durations.length,
    p50LatencyMs: medianMs(acc.durations),
    attempts: acc.durations.length + acc.failures,
    failures: acc.failures,
    timedOut: acc.timedOut,
    decisions: role === "green" ? acc.green.proposals : red.reviewed,
    graded: role === "green" ? greenGraded(acc.green) : redGraded(acc.red),
    green: role === "green" ? finalizeGreen(acc.green) : null,
    red: role === "red" ? red : null,
    firstSeen: acc.firstSeen,
    lastSeen: acc.lastSeen
  };
}

function classStats(
  classId: string,
  role: ModelClassSeat,
  acc: ClassAcc | undefined,
  timingSince: string | null,
  /** True when a timing sample of the class in the window was left out for predating timingSince. */
  uncoveredActivity: boolean
): ModelClassRoleStats {
  const info = modelClassInfo(classId);
  const memberAccs = [...(acc?.members.values() ?? [])];
  const members = memberAccs
    .map((member) => memberStats(member, role, info.current))
    .sort((a, b) => b.calls - a.calls || b.decisions - a.decisions || b.attempts - a.attempts || a.model.localeCompare(b.model));

  // Every class total below is built from the member accumulators, so a class figure always
  // equals the sum of its member figures.
  const green = emptyGreen();
  const red = emptyRed();
  const durations: number[] = [];
  let calls = 0;
  let timedCalls = 0;
  let uncostedCalls = 0;
  let lateCalls = 0;
  let failedCalls = 0;
  let liveCostUsd = 0;
  let lateCostUsd = 0;
  let failedCostUsd = 0;
  let billedCostUsd = 0;
  let estimatedCostUsd = 0;
  let totalTokens = 0;
  let callsWithTokens = 0;
  let usageSamples = 0;
  let auditSamples = 0;
  let failures = 0;
  let timedOut = 0;
  let firstSeen: string | null = null;
  let lastSeen: string | null = null;
  let firstCallAt: string | null = null;
  for (const member of memberAccs) {
    addInto(green, member.green);
    addInto(red, member.red);
    durations.push(...member.durations);
    calls += member.calls;
    timedCalls += member.timedCalls;
    uncostedCalls += member.uncostedCalls;
    lateCalls += member.lateCalls;
    failedCalls += member.failedCalls;
    liveCostUsd += member.liveCostUsd;
    lateCostUsd += member.lateCostUsd;
    failedCostUsd += member.failedCostUsd;
    billedCostUsd += member.billedCostUsd;
    estimatedCostUsd += member.estimatedCostUsd;
    totalTokens += member.totalTokens;
    callsWithTokens += member.callsWithTokens;
    usageSamples += member.usageSamples;
    auditSamples += member.auditSamples;
    failures += member.failures;
    timedOut += member.timedOut;
    if (member.firstSeen !== null && (firstSeen === null || member.firstSeen < firstSeen)) firstSeen = member.firstSeen;
    if (member.lastSeen !== null && (lastSeen === null || member.lastSeen > lastSeen)) lastSeen = member.lastSeen;
    if (member.firstCallAt !== null && (firstCallAt === null || member.firstCallAt < firstCallAt)) firstCallAt = member.firstCallAt;
  }
  const redFinal = finalizeRed(red);
  const attempts = durations.length + failures;
  const costedCalls = calls - uncostedCalls;
  return {
    classId,
    classLabel: info.label,
    provider: info.provider,
    providerLabel: info.providerLabel,
    role,
    currentModels: info.current,
    retiredClass: info.retiredClass,
    unclassified: isUnclassifiedModelClass(classId),
    calls,
    lateCalls,
    lateCostUsd: Number(lateCostUsd.toFixed(6)),
    failedCalls,
    failedCostUsd: Number(failedCostUsd.toFixed(6)),
    totalCostUsd: Number((liveCostUsd + lateCostUsd + failedCostUsd).toFixed(6)),
    billedCostUsd: Number(billedCostUsd.toFixed(6)),
    estimatedCostUsd: Number(estimatedCostUsd.toFixed(6)),
    uncostedCalls,
    avgCostUsd: costedCalls > 0 ? Number((liveCostUsd / costedCalls).toFixed(6)) : null,
    totalTokens,
    callsWithTokens,
    avgTokensPerCall: callsWithTokens > 0 && totalTokens > 0 ? Math.round(totalTokens / callsWithTokens) : null,
    p50LatencyMs: medianMs(durations),
    p90LatencyMs: percentileMs(durations, 0.9),
    latencySamples: durations.length,
    latencyUsageSamples: usageSamples,
    latencyAuditSamples: auditSamples,
    attempts,
    failures,
    timedOut,
    failureRate: pct(failures, attempts),
    // Disclosed only when the coverage start cuts into this class's activity in the window: a call
    // before it, or a timing sample left out for predating it.
    timedSince: timingSince !== null && ((firstCallAt !== null && timingSince > firstCallAt) || uncoveredActivity) ? timingSince : null,
    timedCalls,
    openRouter: finalizeOpenRouter(acc?.openRouter ?? []),
    decisions: role === "green" ? green.proposals : redFinal.reviewed,
    graded: role === "green" ? greenGraded(green) : redGraded(red),
    green: role === "green" ? finalizeGreen(green) : null,
    red: role === "red" ? redFinal : null,
    firstSeen,
    lastSeen,
    members
  };
}

/** True when the row shows anything at all in the window. */
export function modelClassRowHasData(row: ModelClassRoleStats): boolean {
  return (
    row.calls > 0 ||
    row.lateCalls > 0 ||
    row.failedCalls > 0 ||
    row.attempts > 0 ||
    row.decisions > 0 ||
    (row.red?.unavailable ?? 0) > 0 ||
    row.openRouter !== null
  );
}

/**
 * Sample-size honesty for one figure: `none` (nothing behind it), `thin` (an early read, below
 * the same thresholds the per-model rows use) or `ok`.  `live` figures are cost / latency /
 * failure rate; `perf` figures are every win / veto rate.
 */
export function modelClassSampleTier(n: number, kind: "live" | "perf"): "none" | "thin" | "ok" {
  if (!(n > 0)) return "none";
  return n < (kind === "live" ? MODEL_STATS_LIVE_MIN_SAMPLES : MODEL_STATS_PERF_MIN) ? "thin" : "ok";
}

/**
 * One row per (class, seat) summing every member model of the class.
 *
 * Classes that currently offer a model are always listed (zero rows when idle) so the view can
 * show what each class runs today; retired and unclassified classes appear only with data.
 */
export function aggregateModelClassStats(input: AggregateModelClassStatsInput): ModelClassRoleStats[] {
  const sinceIso = input.sinceIso;
  const classes = new Map<string, ClassAcc>();
  const classKey = (role: ModelClassSeat, classId: string) => `${role} ${classId}`;
  const memberFor = (role: ModelClassSeat, rawModel: string | null | undefined): MemberAcc | null => {
    const raw = typeof rawModel === "string" ? rawModel.trim() : "";
    if (!raw) return null;
    const classId = modelClassIdFor(raw);
    if (!classId) return null;
    let acc = classes.get(classKey(role, classId));
    if (!acc) {
      acc = { classId, role, members: new Map(), openRouter: [] };
      classes.set(classKey(role, classId), acc);
    }
    // D7: the member is the model's own id; only routing spellings (vendor, "~", ":batch", letter
    // case, a dot or dash in a version) collapse.
    const model = ownModelId(raw) || raw;
    let member = acc.members.get(model);
    if (!member) {
      member = {
        model,
        slugs: new Map(),
        calls: 0,
        timedCalls: 0,
        uncostedCalls: 0,
        lateCalls: 0,
        failedCalls: 0,
        liveCostUsd: 0,
        lateCostUsd: 0,
        failedCostUsd: 0,
        billedCostUsd: 0,
        estimatedCostUsd: 0,
        totalTokens: 0,
        callsWithTokens: 0,
        durations: [],
        usageSamples: 0,
        auditSamples: 0,
        failures: 0,
        timedOut: 0,
        green: emptyGreen(),
        red: emptyRed(),
        firstSeen: null,
        lastSeen: null,
        firstCallAt: null
      };
      acc.members.set(model, member);
    }
    return member;
  };

  // Usage: calls, cost (billed vs estimated), tokens, and the raw ids behind them.
  for (const row of input.usageRows) {
    const liveRole = roleForUsageContext(row.context);
    const lateRole = lateRoleForUsageContext(row.context);
    const role = liveRole === "green" || liveRole === "red" ? liveRole : lateRole;
    if (!role) continue;
    const member = memberFor(role, row.model);
    if (!member) continue;
    const calls = finite(row.calls) ? row.calls : 0;
    const cost = finite(row.costUsd) ? row.costUsd : 0;
    const billed = finite(row.billedCostUsd) ? row.billedCostUsd : 0;
    const estimated = finite(row.estimatedCostUsd) ? row.estimatedCostUsd : Math.max(0, cost - billed);
    if (lateRole) {
      member.lateCalls += calls;
      member.lateCostUsd += cost;
    } else if (row.failed) {
      // D8: a reply with no usable content is a failed attempt (counted with the latency samples
      // below); its cost is real spend, never part of cost per call.
      member.failedCalls += calls;
      member.failedCostUsd += cost;
    } else {
      member.calls += calls;
      member.liveCostUsd += cost;
      if (finite(row.uncostedCalls)) member.uncostedCalls += Math.min(calls, Math.max(0, row.uncostedCalls));
      // Without a split from the reader every live call is taken as inside the timed period.
      member.timedCalls += finite(row.timedCalls) ? Math.min(calls, Math.max(0, row.timedCalls)) : calls;
      // Tokens describe a live call: a late reply is costed, not averaged into tokens per call.
      const totalTokens = finite(row.totalTokens) ? row.totalTokens : 0;
      member.totalTokens += totalTokens;
      if (finite(row.callsWithTokens)) member.callsWithTokens += Math.max(0, row.callsWithTokens);
      else if (finite(row.totalTokens) || finite(row.promptTokens) || finite(row.completionTokens)) member.callsWithTokens += calls;
    }
    member.billedCostUsd += billed;
    member.estimatedCostUsd += estimated;
    noteSlug(member, row.model, "requested", calls, 0);
    noteSlug(member, row.servedModel, "served", calls, 0);
    touch(member, row.firstAt);
    touch(member, row.lastAt);
    if (calls > 0 && typeof row.firstAt === "string" && row.firstAt && (member.firstCallAt === null || row.firstAt < member.firstCallAt)) {
      member.firstCallAt = row.firstAt;
    }
  }

  const timingSince = (role: ModelClassSeat): string | null => {
    const value = input.timingSince?.[role];
    return typeof value === "string" && value ? value : null;
  };

  // Latency: successes feed the percentiles; refused calls, late replies and replies with no
  // usable content are failed attempts.  A class row measures them only from the seat's coverage
  // start (class-stats-7, cs-v1): from then on every call of the seat was timed, so Calls, Response
  // Time and Failure Rate describe one period.  Earlier samples (for example the Red Team's two
  // audited days in July 2026, before seven weeks with no timing) stay on the per-model rows only.
  // Classes that had a timing sample in the window before their seat's coverage start: the row
  // says from when it measures even when none of its CALLS preceded the start.
  const uncoveredActivity = new Set<string>();
  for (const sample of input.latencySamples) {
    if (sinceIso && sample.at !== null && sample.at < sinceIso) continue;
    const coveredFrom = timingSince(sample.role);
    if (coveredFrom !== null && (sample.at === null || sample.at < coveredFrom)) {
      const classId = typeof sample.model === "string" && sample.model.trim() ? modelClassIdFor(sample.model.trim()) : "";
      if (classId) uncoveredActivity.add(classKey(sample.role, classId));
      continue;
    }
    const member = memberFor(sample.role, sample.model);
    if (!member) continue;
    if (sample.ok) {
      member.durations.push(sample.durationMs);
      if (sample.source === "usage") member.usageSamples += 1;
      else member.auditSamples += 1;
    } else {
      member.failures += 1;
      if (sample.late) member.timedOut += 1;
    }
    touch(member, sample.at);
  }

  // Decisions.  Repeat decisions on one setup are identified over the FULL history, so a repeat
  // inside the window is still a repeat when its scored decision fell before the window.
  const vetoSurvivors = scenarioSurvivors(
    input.ledgerRows.filter((row) => row.redVerdict === "reject"),
    vetoScenarioGroup,
    hasIdeaReturn
  );
  const counterfactualSurvivors = scenarioSurvivors(
    input.ledgerRows.filter((row) => !row.executed),
    proposalScenarioGroup,
    hasIdeaReturn
  );
  for (const row of input.ledgerRows) {
    if (!inWindow(row.decidedAt, sinceIso)) continue;
    // An owner-staged or rule-written proposal is never a model's decision, whatever ids its row
    // may carry: it is in no member and no class of the Green seat.
    if (!isManualLedgerRow(row) && !isSystemLedgerRow(row)) {
      const proposer = memberFor("green", row.greenModel ?? row.greenModelCanonical);
      if (proposer) {
        applyGreenDecision(proposer.green, row, counterfactualSurvivors);
        noteSlug(proposer, row.greenModel ?? row.greenModelCanonical, "requested", 0, 1);
        touch(proposer, row.decidedAt);
      }
    }
    if (row.redVerdict !== "not-reviewed") {
      const reviewer = memberFor("red", row.redModel ?? row.redModelCanonical);
      if (reviewer) {
        applyRedDecision(reviewer.red, row, vetoSurvivors);
        if (row.redVerdict !== "unavailable") noteSlug(reviewer, row.redModel ?? row.redModelCanonical, "requested", 0, 1);
        touch(reviewer, row.decidedAt);
      }
    }
  }

  // OpenRouter's own generation times, already attributed to one seat by the reader.
  for (const row of input.openRouterLatency ?? []) {
    if (row.seat !== "green" && row.seat !== "red") continue;
    if (sinceIso && openRouterHourToIso(row.hour) < sinceIso) continue;
    const classId = row.classId?.trim() || modelClassIdFor(row.modelPermaslug);
    if (!classId) continue;
    let acc = classes.get(classKey(row.seat, classId));
    if (!acc) {
      acc = { classId, role: row.seat, members: new Map(), openRouter: [] };
      classes.set(classKey(row.seat, classId), acc);
    }
    acc.openRouter.push(row);
  }

  const out: ModelClassRoleStats[] = [];
  const emitted = new Set<string>();
  const includeOffered = input.includeOfferedClasses !== false;
  for (const info of listModelClasses()) {
    for (const role of ["green", "red"] as const) {
      const acc = classes.get(classKey(role, info.id));
      if (!acc && (info.retiredClass || !includeOffered)) continue;
      const row = classStats(info.id, role, acc, timingSince(role), uncoveredActivity.has(classKey(role, info.id)));
      if (!modelClassRowHasData(row) && (info.retiredClass || !includeOffered)) continue;
      out.push(row);
      emitted.add(classKey(role, info.id));
    }
  }
  // Classes outside the registry (ids no rule could place): most-used first, after the known ones.
  const rest = [...classes.values()]
    .filter((acc) => !emitted.has(classKey(acc.role, acc.classId)))
    .map((acc) => classStats(acc.classId, acc.role, acc, timingSince(acc.role), uncoveredActivity.has(classKey(acc.role, acc.classId))))
    .filter(modelClassRowHasData)
    .sort((a, b) => b.calls - a.calls || b.decisions - a.decisions || a.classId.localeCompare(b.classId) || a.role.localeCompare(b.role));
  out.push(...rest);
  return out;
}

/**
 * The decisions the class rows leave out on purpose: owner-staged trades (their own Manual
 * bucket, never a model), proposals the app's own rules wrote (counted apart, never a gap) and
 * decisions with no recorded and no recoverable model (the data gap).
 */
export function aggregateDecisionSideBuckets(input: {
  ledgerRows: ModelClassLedgerRowLike[];
  sinceIso?: string;
}): ModelClassDecisionSideBuckets {
  const counterfactualSurvivors = scenarioSurvivors(
    input.ledgerRows.filter((row) => !row.executed),
    proposalScenarioGroup,
    hasIdeaReturn
  );
  const manual = emptyGreen();
  let systemRules = 0;
  const unattributed = { green: 0, red: 0 };
  for (const row of input.ledgerRows) {
    if (!inWindow(row.decidedAt, input.sinceIso)) continue;
    if (isManualLedgerRow(row)) {
      applyGreenDecision(manual, row, counterfactualSurvivors);
    } else if (isSystemLedgerRow(row)) {
      // A rule wrote it: there was never a proposer to record, so it is not a missing one.
      systemRules += 1;
    } else if (!(row.greenModel ?? row.greenModelCanonical)?.trim()) {
      unattributed.green += 1;
    }
    // The Red seat is judged on its own: a review that gave a verdict was a model's, whoever
    // (or whatever) wrote the proposal.
    const verdictGiven = row.redVerdict === "approve" || row.redVerdict === "approve-at-half" || row.redVerdict === "reject";
    if (verdictGiven && !(row.redModel ?? row.redModelCanonical)?.trim()) unattributed.red += 1;
  }
  return { manual: finalizeGreen(manual), systemRules, unattributed };
}

// ---- API contract (shared by the route and the drawer) -------------------------------------------

/** One per-model row as the stats API returns it: own numbers plus the served-model labels. */
export type ModelStatsRow = ModelRoleStats & {
  /** Concrete model an alias row last resolved to (llm_usage.served_model). */
  servedModel?: string;
  /** Catalog native slug an alias row is expected to resolve to, when nothing is recorded yet. */
  expectedModel?: string;
};

/** Where a seat's response-time samples come from (ST-4692, amendment C). */
export interface ModelStatsLatencySource {
  /** First llm_usage row of the seat that carries its own latency.  From here on successes are
   *  read from usage rows; before it (or when null) from the llm_call_latency audit. */
  usageSince: string | null;
  /** When every call of the seat started being timed (the first timing record after the seat's
   *  last untimed call), all time; null when the seat has no timing record.  The class rows'
   *  Response Time and Failure Rate cover nothing before it (class-stats-7, cs-v1). */
  timingSince?: string | null;
}

/** GET /api/llm-usage/model-stats. */
export interface ModelStatsResponse {
  /** 0 = all time. */
  sinceDays: number;
  benchmark: { runAt: string; source: string };
  /** Per-model rows: strictly the model's own numbers. */
  stats: ModelStatsRow[];
  /** Per-class rows: every member of the class summed, with the breakdown. */
  classes: ModelClassRoleStats[];
  /** Owner-staged trades, kept out of every model and class row. */
  manual: GreenDecisionStats;
  /** Proposals the app's own rules wrote in the window.  Not a model and not a data gap. */
  systemRules: number;
  /** Decisions whose model was neither recorded nor recoverable (the data gap), per seat. */
  unattributed: { green: number; red: number };
  latencySources: { green: ModelStatsLatencySource; red: ModelStatsLatencySource };
  /** True only when the latency audit history exceeded the read ceiling, so the oldest samples
   *  are missing from the response-time figures.  Reported so the gap is never silent. */
  latencyAuditTruncated: boolean;
}
