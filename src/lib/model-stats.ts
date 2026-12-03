// Per-model cost / latency / realized-performance rollup for the model pickers.
//
// Pure aggregation only — no DB access here, so the whole thing is unit-testable.
// The API route (app/api/llm-usage/model-stats/route.ts) feeds it:
//   - llm_usage summary rows        → live cost per call, per (model, role)
//   - llm_call_latency audit events → live p50 latency, per (model, role)
//   - the static 2026-07-08 benchmark JSON (docs/benchmarks/) → benchmark cost +
//     cold p50 so EVERY catalog model has numbers even with zero live traffic
//   - closed lots (calculatePnl) with their entry model (proposedByModel) →
//     realized win-rate / avg P&L, GREEN (proposer) only.
//
// Role mapping conventions (see recordLlmUsage call sites + recordLlmOutcome):
//   llm_usage.context: "strategy" = green/proposer; "strategy-bear" and
//   "red-team" = red/reviewer; "strategy-tuning" = strategist (the AI review /
//   strategy-tune seat, src/lib/strategy-tuning.ts). Other contexts (chat,
//   coach, …) are ignored — this rollup exists for the Proposer/Reviewer/
//   Strategist pickers. These raw context strings are NEVER changed here —
//   only mapped to a picker role.
//   llm_call_latency payload.step: "bull" = green, "bear" and "red" = red. Strategist has
//   no latency audit events (AI review is a one-shot call, not a scored step),
//   so strategist rows always carry latencySamples: 0 / p50LatencyMs: null.
//   "strategy-late" / "red-team-late" are LATE spend (ST-4692): a reply the run had already
//   given up on but the provider still billed.  It counts toward the seat's total cost and is
//   reported separately (lateCalls / lateCostUsd); it is never a live call.
//
// Latency has two sources (ST-4692, amendment C; see resolveLatencySamples): successful calls
// come from llm_usage.latency_ms from the first row that carries one, and from the audit before
// that, so a call is never counted twice; failed attempts come from the audit (a refused call, or
// a reply after the soft timeout) and from usage rows whose status is not success (an HTTP 200
// with no usable content, lead decision D8).
//
// Identity (lead decision D7): rows are keyed by the model's OWN id (./model-own-id), never by
// `canonicalModelId`, which folds older ids onto the current catalog row.  "gemini-3.5-flash" is
// its own row with its own calls; the gemini-4-hydrogen row shows only what was recorded under
// Hydrogen's own ids, plus a labelled estimate from a predecessor's own row when it has too little.
// Predecessor history is folded at the CLASS level only (./model-class-stats).
//
// Cost (lead decision D9): a call whose cost is not on record (cost NULL, or $0 with tokens above
// zero: a call routed through the owner's own provider key stored at OpenRouter's fee only, a
// Code CLI call) is left out of every cost-per-call denominator and reported as uncostedCalls.
//
// Strategist rows carry cost/call + total cost over the window (the owner's
// explicit ask: historical spend on running AI review, per model) via the SAME
// live cost aggregation as green/red — just keyed under the "strategist" role.
// They never carry latency, benchmark, perf, or reviewerPerf: there's no
// offline benchmark for the tuning seat and no closed-trade/veto attribution
// concept for it either.
//
// Performance gating contract (owner request 2026-07-08): the API always
// reports `closedTrades`, and includes `perf` whenever closedTrades >= 1 —
// the UI decides how to present it (hidden/caveated below its own thresholds).
// Realized-P&L `perf` stays GREEN-only: Red attribution is per-run, not
// per-closed-trade, so we never fake closed-trade P&L for a reviewer. RED rows
// instead carry `reviewerPerf` — veto value-add fed from getRedTeamEfficacy
// (share of matured vetoes whose counterfactual "had-it-run" outcome was a loss;
// negative avg return = the veto added value). The UI applies the same
// 20/50-resolved-veto gates as the Results page 'Red Team veto efficacy' card.

// A model's OWN id (D7): routing spellings collapse ("~google/gemini-4-hydrogen:batch" is
// gemini-4-hydrogen), aliases and predecessors do not.  Aliased to `cleanModelId` so the call sites
// below read as before.  Llama ids are no longer dropped (D7: nothing leaves the table because of
// its family); they show under their own ids like any other earlier model.
import { ownModelId as cleanModelId, isCatalogPrimaryId } from "./model-own-id";
import { catalogEntryFor, getPredecessorModelIds } from "./llm-model-catalog";
import { isUnclassifiedModelClass, modelClassIdFor, modelClassInfo } from "./model-classes";
import { isRecord } from "./is-record";

/**
 * Slack added to the cutover pairing window (ms).  The audit of a call is written when the fetch
 * settles; its usage row only after the body is read and the row inserted, a few milliseconds
 * later (class-stats-8).  See resolveLatencySamples.
 */
export const LATENCY_CUTOVER_PAIRING_SLACK_MS = 2_000;

/** Own live samples needed before a model's own cost / latency figures stand without an estimate. */
export const MODEL_STATS_LIVE_MIN_SAMPLES = 3;
/** Own closed trades / matured vetoes needed before own realized performance stands alone. */
export const MODEL_STATS_PERF_MIN = 20;

export type ModelRole = "green" | "red" | "strategist";

/** The "unattributed" reviewer bucket from getRedTeamEfficacy — matured vetoes with no
 *  persisted reviewer model. It never matches a catalog model, so it's dropped from the
 *  picker rollup. Mirrors RED_TEAM_UNATTRIBUTED_MODEL (app/console/lib/red-team-efficacy.ts)
 *  and the "unattributed" bucket key in getRedTeamEfficacy (src/lib/performance.ts). */
const REVIEWER_UNATTRIBUTED_MODEL = "unattributed";

/** Subset of LlmUsageRow the rollup needs (llm_usage-shaped aggregate rows). */
export interface UsageRowLike {
  model: string | null;
  context: string | null;
  calls: number;
  costUsd: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  /** Calls that reported token telemetry (total_tokens IS NOT NULL). Used so avgTokensPerCall
   *  excludes missing-usage rows instead of treating them as zero-token calls. */
  callsWithTokens?: number;
  /** Calls among `calls` with no cost on record: cost NULL, or $0 with tokens above zero (D9).
   *  Left out of every cost-per-call denominator.  Absent: every call has a cost (legacy shape). */
  uncostedCalls?: number;
  /** True for a row whose status is set and is not "success" (D8): an HTTP-200 reply with no usable
   *  content that handed off or ended the chain.  Such calls are failed attempts: never live calls,
   *  never in cost per call, tokens or response time; their cost still counts toward spend. */
  failed?: boolean;
  /** Calls among `calls` made on or after the seat's first timing record, the period Response
   *  Time and Failure Rate cover (class-stats-7).  Absent: not computed. */
  timedCalls?: number;
  billedCostUsd?: number;
  /** Price-table share of `costUsd` (the rest is billed by the transport). */
  estimatedCostUsd?: number;
  /** Concrete model the provider served for these calls (llm_usage.served_model), when recorded. */
  servedModel?: string | null;
  /** Earliest / latest call behind the row (ISO-8601), when the reader supplies them. */
  firstAt?: string | null;
  lastAt?: string | null;
}

/** One (strategy run, model, llm_usage context) spend row — llm-usage.ts getLlmUsageByStrategyRun. */
export interface RunUsageRowLike {
  runId: string;
  model: string | null;
  context: string | null;
  calls: number;
  costUsd: number;
  pricedCalls?: number;
  /** llm_usage.status of these calls, when the reader supplies it (`includeReceiptDetails`).  A
   *  set status other than "success" marks failed attempts (D8): never a run the model served. */
  status?: string | null;
}

/** One llm_call_latency audit event (payload is the raw audit JSON). */
export interface LatencyEventLike {
  payload: unknown;
  /** When the audit row was written.  Needed to apply the usage / audit cutover; an event without
   *  one is treated as older than any cutover. */
  createdAt?: string | null;
}

/** One Green / Red call timed on its own usage row (llm_usage.latency_ms), or one usage row whose
 *  status says the call failed (D8). */
export interface UsageLatencyRowLike {
  model: string | null;
  context: string | null;
  latencyMs: number;
  createdAt: string;
  /** False for a row whose status is set and not "success" (a failed attempt, D8).  Default true. */
  ok?: boolean;
}

/** Per role, the earliest llm_usage row that carries a latency (T0).  Null / absent: no such row. */
export interface LatencyCutover {
  green?: string | null;
  red?: string | null;
  /** latency_ms of the row that defines T0, per role.  The audit of that same call was written up
   *  to this long before the row (class-stats-8), so it is paired with the row, not kept twice. */
  greenFirstLatencyMs?: number | null;
  redFirstLatencyMs?: number | null;
}

/** One latency observation after the two sources were reconciled (see resolveLatencySamples). */
export interface ResolvedLatencySample {
  /** Model id as recorded (not canonicalised). */
  model: string;
  role: "green" | "red";
  durationMs: number;
  ok: boolean;
  at: string | null;
  source: "usage" | "audit";
  /** A reply that arrived after the soft timeout: the run had moved on, so it is a timed-out
   *  attempt (ok false), on both sides of the cutover, and never a response-time sample. */
  late?: boolean;
}

/** One raw model id behind a per-model row and how many calls used it. */
export interface ModelSourceSlug {
  slug: string;
  calls: number;
  /** `requested`: the id the app asked for.  `served`: the concrete model the provider answered with. */
  kind: "requested" | "served";
}

/** Normalized benchmark reference for one (model, role) — from the static benchmark JSON. */
export interface BenchmarkRoleSummary {
  model: string;
  role: ModelRole;
  /** Benchmark avg estimated cost per call (USD). */
  benchmarkCostUsd?: number;
  /** Benchmark COLD p50 latency (ms) — first-call latency, the pessimistic bound. */
  benchmarkColdP50Ms?: number;
}

/** Subset of ClosedLot the rollup needs. */
export interface ClosedLotLike {
  /** Model that proposed the ENTRY (proposedByModel stamped on the opening proposal). */
  entryModel?: string | null;
  /** Model that reviewed the ENTRY (reviewedByModel stamped on the opening proposal). */
  reviewedByModel?: string | null;
  pnl: number;
  returnPct: number;
  /** When the lot closed (ISO-8601).  A stats window keeps lots that closed inside it. */
  exitAt?: string | null;
}

/** Closed lots whose EXIT falls at or after `sinceIso` (no bound: every lot).  A lot without an
 *  exit time cannot be placed in a window, so a bounded view leaves it out instead of guessing. */
export function closedLotsSince<T extends { exitAt?: string | null }>(lots: readonly T[], sinceIso: string | undefined): T[] {
  if (!sinceIso) return [...lots];
  return lots.filter((lot) => typeof lot.exitAt === "string" && lot.exitAt >= sinceIso);
}

/** One matured, deduplicated veto (the shape of getRedTeamEfficacy(...).records). */
export interface ReviewerVetoRecordLike {
  runId: string;
  symbol: string;
  model?: string | null;
  /** Counterfactual return (%) of the vetoed idea, side-adjusted; negative = the veto avoided a loss. */
  returnPct: number;
}

/**
 * Reviewer veto value-add per model: the same measure as getRedTeamEfficacy(...).byModel, keyed
 * by the reviewer's OWN id (D7; that scorecard's own byModel folds ids onto the current catalog
 * row, so the records are re-grouped here).  With `sinceIso`, restricted to vetoes ISSUED at or
 * after it: `vetoAtByKey` maps `${runId}:${SYMBOL}` to when the veto was issued, and a veto that
 * cannot be dated is left out of a bounded view, never guessed into it.  Without `sinceIso` every
 * record counts (All Time).
 */
export function reviewerPerfByModelSince(
  records: readonly ReviewerVetoRecordLike[],
  vetoAtByKey: ReadonlyMap<string, string>,
  sinceIso: string | undefined
): Array<{ model: string; maturedVetoes: number; vetoValueAddRate: number; survivorRiskHitRate: number; avgReturnPct: number }> {
  const byModel = new Map<string, number[]>();
  for (const record of records) {
    if (typeof record.returnPct !== "number" || !Number.isFinite(record.returnPct)) continue;
    if (sinceIso) {
      const at = vetoAtByKey.get(`${record.runId}:${String(record.symbol ?? "").trim().toUpperCase()}`);
      if (!at || at < sinceIso) continue;
    }
    const model = cleanModelId(record.model) || REVIEWER_UNATTRIBUTED_MODEL;
    const bucket = byModel.get(model);
    if (bucket) bucket.push(record.returnPct);
    else byModel.set(model, [record.returnPct]);
  }
  return Array.from(byModel.entries()).map(([model, returns]) => ({
    model,
    maturedVetoes: returns.length,
    vetoValueAddRate: Number(((returns.filter((value) => value < 0).length / returns.length) * 100).toFixed(1)),
    survivorRiskHitRate: Number(((returns.filter((value) => value > 0).length / returns.length) * 100).toFixed(1)),
    avgReturnPct: Number((returns.reduce((sum, value) => sum + value, 0) / returns.length).toFixed(2))
  }));
}

export interface ModelPerf {
  closedTrades: number;
  /** % of closed lots with returnPct > 0, 0-100, 1 decimal. */
  winRate: number;
  /** Mean returnPct across closed lots, 2 decimals. */
  avgPnlPct: number;
  /** Sum of realized P&L (USD), 2 decimals. */
  totalPnlUsd: number;
}

/** Reviewer (Red Team) veto value-add for one model — from getRedTeamEfficacy(userId).byModel.
 *  NOT win-rate / realized P&L: it measures the counterfactual outcome of the risk-adding
 *  proposals this reviewer vetoed. A veto resolves ~5 trading days after it's made. */
export interface ReviewerPerf {
  /** Matured blocking vetoes (keyed runId+symbol) attributed to this reviewer model. Sample size. */
  maturedVetoes: number;
  /** % of matured vetoes whose counterfactual return was NEGATIVE (the veto avoided a loser). HIGHER = better. */
  vetoValueAddRate: number;
  /** % of matured vetoes whose counterfactual return was POSITIVE (the veto missed a winner). */
  survivorRiskHitRate: number;
  /** Mean counterfactual return (%) of vetoed names; NEGATIVE = good (losses avoided). */
  avgReturnPct: number;
}

export interface ModelRoleStats {
  model: string;
  role: ModelRole;
  /** Live llm_usage calls in the window for this (model, role): rows whose status is NULL or
   *  "success" (D8). */
  liveCalls: number;
  /** Live avg cost per call (USD) over the live calls that have a cost on record (D9); null when
   *  none has one. */
  avgCostUsd: number | null;
  /** Live calls with no cost on record (cost NULL, or $0 with tokens above zero), left out of
   *  avgCostUsd (D9). */
  uncostedCalls: number;
  /** TOTAL cost (USD) summed over the window: live calls, late replies (lateCostUsd) and failed
   *  attempts that were billed (failedCostUsd).  Null when the model has none of them.  Primarily
   *  for the Strategist section (historical spend on running AI review, per model) but computed
   *  for every role from the same cost aggregation. */
  totalCostUsd: number | null;
  /** Late replies in the window ("strategy-late" / "red-team-late"): the run had moved on, the
   *  provider still billed.  Never part of liveCalls or avgCostUsd. */
  lateCalls: number;
  /** Cost of those late replies (USD); 0 when none.  Already included in totalCostUsd. */
  lateCostUsd: number;
  /** Usage rows recorded as failed (D8): a reply with no usable content.  Never live calls. */
  failedCalls: number;
  /** What those failed attempts cost (USD); 0 when none.  Already included in totalCostUsd. */
  failedCostUsd: number;
  /** Raw model ids behind this row (requested ids and, when recorded, the concrete served model)
   *  with their call counts, most-used first.  Empty when the row has no usage. */
  sourceSlugs: ModelSourceSlug[];
  /** Strategy runs in the window in which this model served this seat (ST-4693).  0 for
   *  strategist rows, and whenever the caller passes no `runUsageRows` (only the Strategy page's
   *  picker route does).  A run where failover moved the seat to another model counts for each
   *  model that answered in it.  A failed attempt (a usage row whose status is set and is not
   *  "success", lead decision D8, the same rule as the run receipts) is not a run the model
   *  served, even when it was billed: its cost is in `failedCostUsd` (and `totalCostUsd`), never in
   *  this count or in `avgCostPerRunUsd` (ST-4692 merge repair V5).  Keyed by the model's OWN id
   *  like every other figure here (D7). */
  runs: number;
  /** This model's own spend in this seat, per run it served (USD); null when runs === 0.  Never
   *  a benchmark or predecessor estimate:  the pickers show TBD instead. */
  avgCostPerRunUsd: number | null;
  /** Live p50 latency (ms) of successful calls (llm_usage.latency_ms, or the llm_call_latency
   *  audit for calls made before that column was filled); null when no samples. */
  p50LatencyMs: number | null;
  /** Number of successful live latency samples behind p50LatencyMs. */
  latencySamples: number;
  benchmarkCostUsd: number | null;
  benchmarkColdP50Ms: number | null;
  /** ALWAYS reported (0 when none) so the UI can render "needs >= N (n=X)". Green only; 0 for red. */
  closedTrades: number;
  /** Realized performance — present whenever closedTrades >= 1 (green only); UI applies display thresholds. */
  perf: ModelPerf | null;
  /** Reviewer veto value-add — present on RED rows with any matured vetoes for this model; always
   *  null on GREEN rows. The UI hides it below 20 matured vetoes and caveats it below 50. */
  reviewerPerf: ReviewerPerf | null;
  /** Total tokens consumed in the window; null when liveCalls === 0. */
  totalTokens: number | null;
  /** Mean tokens per call; null when liveCalls === 0. */
  avgTokensPerCall: number | null;
  /** Prompt / input tokens consumed in the window. */
  promptTokens: number | null;
  /** Completion / output tokens consumed in the window. */
  completionTokens: number | null;
  /** Calls in the window that reported token telemetry (denominator for avgTokensPerCall). */
  callsWithTokens: number;

  // ---- Same-class predecessor ESTIMATES (ST-4589) ---------------------------------------------
  // Every figure above is this model's OWN data, never blended with a predecessor's. When the own
  // sample is too small, the figures below carry an explicitly separate estimate taken from the
  // predecessor's OWN numbers (never a chained, already-inherited row, never another model class).
  /** First predecessor that supplied ANY estimate below (display slug); null when none. */
  inheritedFrom: string | null;
  /** True when any estimate below is present. */
  isInherited: boolean;
  /** Predecessor behind the cost / token estimate; null when none. */
  costInheritedFrom: string | null;
  /** Predecessor behind the latency estimate; null when none. */
  latencyInheritedFrom: string | null;
  /** Predecessor behind the realized-performance estimate; null when none. */
  perfInheritedFrom: string | null;
  /** Predecessor behind the reviewer-veto estimate; null when none. */
  vetoInheritedFrom: string | null;
  /** The predecessor's OWN live calls that have a cost on record: the n behind
   *  inheritedCostPerCall (D9; cs-v6: a call with no cost on record is not in that average). */
  inheritedCalls: number;
  /** The predecessor's OWN live calls that reported token usage: the n behind the token estimate. */
  inheritedTokenCalls: number;
  /** Predecessor's avg cost per call (USD). */
  inheritedCostPerCall: number | null;
  /** Predecessor's avg tokens per call, and its prompt / completion split per call. */
  inheritedAvgTokensPerCall: number | null;
  inheritedPromptTokensPerCall: number | null;
  inheritedCompletionTokensPerCall: number | null;
  /** Predecessor's live p50 latency and the samples behind it. */
  inheritedP50LatencyMs: number | null;
  inheritedLatencySamples: number;
  /** Predecessor's own realized performance (green) and its closed-trade count (n of the estimate). */
  inheritedPerf: ModelPerf | null;
  inheritedClosedTrades: number;
  /** Predecessor's own reviewer veto value-add (red). */
  inheritedReviewerPerf: ReviewerPerf | null;
  /** Model class of this model from the class registry (src/lib/model-classes.ts), e.g.
   *  "openai-astra"; null for an id no class rule can place. */
  modelClass: string | null;
  /** Human label of the class, e.g. "GPT Astra"; null when modelClass is null. */
  modelClassLabel: string | null;
}

/** Map an llm_usage context to a picker role; null = not a strategy-loop context. */
export function roleForUsageContext(context: string | null | undefined): ModelRole | null {
  if (context === "strategy") return "green";
  if (context === "strategy-bear" || context === "red-team") return "red";
  if (context === "strategy-tuning") return "strategist";
  return null;
}

/** Map a LATE-reply llm_usage context to its seat; null for every other context.  Late spend is
 *  real money for an answer the run did not use, so it is costed to the seat but never counted
 *  as a live call (ST-4692).  "red-team-retry-late" (RED_TEAM_RETRY_LATE_USAGE_CONTEXT in
 *  red-team.ts) is a late reviewer reply to the owner's manual Red retry: Red's late spend, but
 *  outside any strategy run, so it is deliberately absent from runRoleForUsageContext and from
 *  STRATEGY_RUN_USAGE_CONTEXTS. */
export function lateRoleForUsageContext(context: string | null | undefined): "green" | "red" | null {
  if (context === "strategy-late") return "green";
  if (context === "red-team-late" || context === "red-team-retry-late") return "red";
  return null;
}

/** Map an llm_usage context to the seat whose per-run spend it is (ST-4693).  Unlike
 *  roleForUsageContext it also counts late replies ("strategy-late", "red-team-late"):  a reply
 *  that arrived after the soft timeout was still billed to that run.  Strategist is never a
 *  per-run seat. */
export function runRoleForUsageContext(context: string | null | undefined): Exclude<ModelRole, "strategist"> | null {
  if (context === "strategy" || context === "strategy-late") return "green";
  if (context === "strategy-bear" || context === "red-team" || context === "red-team-late") return "red";
  return null;
}

/** Map an llm_call_latency step to a picker role; null = unknown step.  The Red Team wrote
 *  "bear" until August 2026 and "red" since; both are Red (ST-4692: "red" used to map to nothing,
 *  which hid every Red latency sample after the rename). */
export function roleForLatencyStep(step: string | null | undefined): ModelRole | null {
  if (step === "bull") return "green";
  if (step === "bear" || step === "red") return "red";
  return null;
}

/** `iso` moved back by `ms` (ISO-8601), or `iso` itself when it cannot be parsed. */
function isoMinusMs(iso: string, ms: number): string {
  const at = Date.parse(iso);
  return Number.isFinite(at) ? new Date(at - Math.max(0, ms)).toISOString() : iso;
}

/**
 * Reconcile the two latency sources into one list with no call counted twice (ST-4692,
 * amendment C).  Per role, with T0 = the earliest llm_usage row of that role that carries a
 * latency:
 *   - successful calls at or after T0 come from llm_usage.latency_ms;
 *   - successful calls before T0 (or when there is no T0) come from the audit (`ok === true`);
 *   - failed attempts come from the audit (`ok === false`: a failed call writes no usage row) and
 *     from usage rows whose status is not success (D8: an HTTP 200 with no usable content, whose
 *     audit said ok because the HTTP status was);
 *   - a reply that arrived after the soft timeout (audit `late === true`) is a TIMED-OUT attempt
 *     on both sides of T0 (class-stats-3): the run had moved on, so it is a failure, and its
 *     duration is never a response-time sample.  Before this rule a late reply was a fast-looking
 *     success before T0 and nothing at all after it.
 * The call that defines T0 has its audit written a moment BEFORE its usage row (the audit when
 * the fetch settles, the row after the body is read), so the pairing window starts at T0 minus
 * that call's own latency (class-stats-8); a success inside it is the same call, not a second one.
 * `cutover` should be the user's all-time T0, not one computed inside a stats window; when it is
 * omitted it is derived from the usage rows given.
 */
export function resolveLatencySamples(input: {
  latencyEvents: LatencyEventLike[];
  usageLatencyRows?: UsageLatencyRowLike[];
  cutover?: LatencyCutover;
  /** Optional lower bound (ISO-8601): dated samples older than it are dropped. */
  sinceIso?: string;
}): ResolvedLatencySample[] {
  const usageRows = input.usageLatencyRows ?? [];
  const cutover: { green: string | null; red: string | null } = {
    green: input.cutover?.green ?? null,
    red: input.cutover?.red ?? null
  };
  const firstLatencyMs: { green: number; red: number } = {
    green: input.cutover?.greenFirstLatencyMs ?? 0,
    red: input.cutover?.redFirstLatencyMs ?? 0
  };
  if (!input.cutover) {
    for (const row of usageRows) {
      const role = roleForUsageContext(row.context);
      if (role !== "green" && role !== "red") continue;
      if (typeof row.createdAt !== "string" || !row.createdAt) continue;
      if (!(typeof row.latencyMs === "number" && Number.isFinite(row.latencyMs) && row.latencyMs > 0)) continue;
      const current = cutover[role];
      if (current === null || row.createdAt < current) {
        cutover[role] = row.createdAt;
        firstLatencyMs[role] = row.latencyMs;
      }
    }
  }
  // Where an audit success stops being its own sample: T0, moved back by the first timed call's
  // own duration plus a little slack.
  const pairingStart: { green: string | null; red: string | null } = {
    green: cutover.green === null ? null : isoMinusMs(cutover.green, firstLatencyMs.green + LATENCY_CUTOVER_PAIRING_SLACK_MS),
    red: cutover.red === null ? null : isoMinusMs(cutover.red, firstLatencyMs.red + LATENCY_CUTOVER_PAIRING_SLACK_MS)
  };
  const sinceIso = input.sinceIso;
  const out: ResolvedLatencySample[] = [];

  for (const event of input.latencyEvents) {
    // A stored audit payload (JSON): a runtime guard, never a cast; each field is checked below.
    const p = event.payload;
    if (!isRecord(p)) continue;
    const role = roleForLatencyStep(typeof p.step === "string" ? p.step : undefined);
    const model = typeof p.model === "string" && p.model ? p.model : undefined;
    const durationMs = typeof p.durationMs === "number" && Number.isFinite(p.durationMs) && p.durationMs > 0 ? p.durationMs : undefined;
    if ((role !== "green" && role !== "red") || !model) continue;
    if (p.ok !== true && p.ok !== false) continue;
    const at = typeof event.createdAt === "string" && event.createdAt ? event.createdAt : null;
    if (sinceIso && at !== null && at < sinceIso) continue;
    // A late reply is a timed-out attempt whatever its HTTP status said, before and after T0.
    if (p.late === true) {
      out.push({ model, role, durationMs: durationMs ?? 0, ok: false, at, source: "audit", late: true });
      continue;
    }
    // A success needs a real duration (it feeds the percentiles); a failure is counted as an
    // attempt even when the provider refused it instantly.
    if (p.ok === true && durationMs === undefined) continue;
    // A success inside the pairing window is the same call the usage row already timed.
    const pairFrom = pairingStart[role];
    if (p.ok === true && pairFrom !== null && at !== null && at >= pairFrom) continue;
    out.push({ model, role, durationMs: durationMs ?? 0, ok: p.ok, at, source: "audit" });
  }

  for (const row of usageRows) {
    const role = roleForUsageContext(row.context);
    if ((role !== "green" && role !== "red") || !row.model) continue;
    const at = typeof row.createdAt === "string" && row.createdAt ? row.createdAt : null;
    if (at === null) continue;
    if (sinceIso && at < sinceIso) continue;
    const latencyMs = typeof row.latencyMs === "number" && Number.isFinite(row.latencyMs) && row.latencyMs > 0 ? row.latencyMs : undefined;
    if (row.ok === false) {
      // A failed attempt (D8): counted whatever its timing, never a response-time sample.
      out.push({ model: row.model, role, durationMs: latencyMs ?? 0, ok: false, at, source: "usage" });
      continue;
    }
    if (latencyMs === undefined) continue;
    const t0 = cutover[role];
    if (t0 !== null && at < t0) continue;
    out.push({ model: row.model, role, durationMs: latencyMs, ok: true, at, source: "usage" });
  }
  return out;
}

/** p50 via nearest-rank on a sorted copy; null for an empty list. */
export function medianMs(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor((sorted.length - 1) / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid] + sorted[mid + 1]) / 2);
}

/** Nearest-rank percentile (q in 0..1) on a sorted copy; null for an empty list. */
export function percentileMs(values: number[], q: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[index];
}

function key(model: string, role: ModelRole): string {
  return `${role} ${model}`;
}

export interface AggregateModelStatsInput {
  usageRows: UsageRowLike[];
  latencyEvents: LatencyEventLike[];
  /** Successful calls timed on the usage row itself (llm_usage.latency_ms).  With `latencyCutover`
   *  they replace the audit's successes from the cutover on (see resolveLatencySamples). */
  usageLatencyRows?: UsageLatencyRowLike[];
  /** The user's all-time usage / audit cutover per role. */
  latencyCutover?: LatencyCutover;
  benchmarkSummaries: BenchmarkRoleSummary[];
  closedLots: ClosedLotLike[];
  /** Optional extra model ids (e.g. the picker catalog) that must appear even with zero data anywhere. */
  models?: string[];
  /** Per-run Green / Red spend (getLlmUsageByStrategyRun).  Feeds runs + avgCostPerRunUsd. */
  runUsageRows?: RunUsageRowLike[];
  /** Per-model reviewer (Red Team) veto value-add — pass getRedTeamEfficacy(userId).byModel.
   *  Applied to RED rows only; the "unattributed" bucket is filtered out (never a catalog model). */
  reviewerPerfByModel?: Array<{
    model: string;
    maturedVetoes: number;
    vetoValueAddRate: number;
    survivorRiskHitRate: number;
    avgReturnPct: number;
  }>;
}

/**
 * Roll everything up to one row per (model, role). Emits the union of models seen in any
 * input (usage, latency, benchmark, closed lots, `models`), both roles each, so the picker
 * UI can look up any dropdown option and always find a row.
 */
export function aggregateModelStats(input: AggregateModelStatsInput): ModelRoleStats[] {
  const modelSet = new Set<string>((input.models ?? []).map(cleanModelId));

  // Live cost and token usage per (model, role) from llm_usage rows.
  const usageData = new Map<
    string,
    {
      calls: number;
      uncostedCalls: number;
      totalCostUsd: number;
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
      callsWithTokens: number;
    }
  >();
  // Late replies per (model, seat): costed to the seat, never counted as live calls.
  const lateData = new Map<string, { calls: number; costUsd: number }>();
  // Failed attempts that left a usage row (D8): costed to the seat, never counted as live calls.
  const failedData = new Map<string, { calls: number; costUsd: number }>();
  // Raw ids behind each (model, role): requested id and, when recorded, the concrete served model.
  const slugData = new Map<string, Map<string, ModelSourceSlug>>();
  const noteSlug = (k: string, slug: string | null | undefined, kind: ModelSourceSlug["kind"], calls: number) => {
    const name = typeof slug === "string" ? slug.trim() : "";
    if (!name || calls <= 0) return;
    let slugs = slugData.get(k);
    if (!slugs) {
      slugs = new Map();
      slugData.set(k, slugs);
    }
    const slugKey = `${kind} ${name}`;
    const entry = slugs.get(slugKey);
    if (entry) entry.calls += calls;
    else slugs.set(slugKey, { slug: name, calls, kind });
  };
  for (const row of input.usageRows) {
    if (!row.model) continue;
    const lateRole = lateRoleForUsageContext(row.context);
    if (lateRole) {
      const model = cleanModelId(row.model);
      modelSet.add(model);
      const k = key(model, lateRole);
      const late = lateData.get(k) ?? { calls: 0, costUsd: 0 };
      const lateCalls = Number.isFinite(row.calls) ? row.calls : 0;
      late.calls += lateCalls;
      late.costUsd += Number.isFinite(row.costUsd) ? row.costUsd : 0;
      lateData.set(k, late);
      noteSlug(k, row.model, "requested", lateCalls);
      noteSlug(k, row.servedModel, "served", lateCalls);
      continue;
    }
    const role = roleForUsageContext(row.context);
    if (!role) continue;
    const model = cleanModelId(row.model);
    if (!model) continue;
    modelSet.add(model);
    const k = key(model, role);
    noteSlug(k, row.model, "requested", Number.isFinite(row.calls) ? row.calls : 0);
    noteSlug(k, row.servedModel, "served", Number.isFinite(row.calls) ? row.calls : 0);
    if (row.failed) {
      const failed = failedData.get(k) ?? { calls: 0, costUsd: 0 };
      failed.calls += Number.isFinite(row.calls) ? row.calls : 0;
      failed.costUsd += Number.isFinite(row.costUsd) ? row.costUsd : 0;
      failedData.set(k, failed);
      continue;
    }
    const bucket = usageData.get(k) ?? {
      calls: 0,
      uncostedCalls: 0,
      totalCostUsd: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      callsWithTokens: 0
    };
    const calls = Number.isFinite(row.calls) ? row.calls : 0;
    bucket.calls += calls;
    bucket.uncostedCalls += typeof row.uncostedCalls === "number" && Number.isFinite(row.uncostedCalls) ? Math.min(calls, Math.max(0, row.uncostedCalls)) : 0;
    bucket.totalCostUsd += Number.isFinite(row.costUsd) ? row.costUsd : 0;
    bucket.promptTokens += Number.isFinite(row.promptTokens) ? Number(row.promptTokens) : 0;
    bucket.completionTokens += Number.isFinite(row.completionTokens) ? Number(row.completionTokens) : 0;
    bucket.totalTokens += Number.isFinite(row.totalTokens) ? Number(row.totalTokens) : 0;
    // Prefer explicit callsWithTokens; otherwise, if any token field was reported on the row,
    // treat all of that row's calls as token-bearing (legacy summaries without the column).
    if (typeof row.callsWithTokens === "number" && Number.isFinite(row.callsWithTokens)) {
      bucket.callsWithTokens += Math.max(0, row.callsWithTokens);
    } else if (
      (typeof row.totalTokens === "number" && Number.isFinite(row.totalTokens)) ||
      (typeof row.promptTokens === "number" && Number.isFinite(row.promptTokens)) ||
      (typeof row.completionTokens === "number" && Number.isFinite(row.completionTokens))
    ) {
      bucket.callsWithTokens += calls;
    }
    usageData.set(k, bucket);
  }

  // Per-run spend per (model, role):  distinct runs the model served in the seat, and the spend
  // summed across them.  A run with several calls (failover retries, one Red debate per
  // proposal, a late reply) is still one run.  A failed attempt (status set and not "success",
  // D8) is left out here, as the run receipts leave it out: it is counted, with its cost, in the
  // failed figures above, not as a run this model served.
  const runSpend = new Map<string, { runIds: Set<string>; totalCostUsd: number; missingCost: boolean }>();
  for (const row of input.runUsageRows ?? []) {
    const role = runRoleForUsageContext(row.context);
    if (!role || !row.model || !row.runId) continue;
    if (row.status !== undefined && row.status !== null && row.status !== "success") continue;
    const model = cleanModelId(row.model);
    if (!model) continue;
    modelSet.add(model);
    const k = key(model, role);
    const bucket = runSpend.get(k) ?? { runIds: new Set<string>(), totalCostUsd: 0, missingCost: false };
    bucket.runIds.add(row.runId);
    if (!Number.isFinite(row.costUsd) || (row.pricedCalls ?? row.calls) < row.calls) bucket.missingCost = true;
    bucket.totalCostUsd += Number.isFinite(row.costUsd) ? row.costUsd : 0;
    runSpend.set(k, bucket);
  }

  // Live latency samples per (model, role). Only successful calls count — an instant
  // 429/error would otherwise drag the p50 toward zero.  The usage / audit cutover keeps a call
  // that both sources timed from being counted twice.
  const latency = new Map<string, number[]>();
  for (const sample of resolveLatencySamples({
    latencyEvents: input.latencyEvents,
    usageLatencyRows: input.usageLatencyRows,
    cutover: input.latencyCutover
  })) {
    if (!sample.ok) continue;
    const model = cleanModelId(sample.model);
    modelSet.add(model);
    const k = key(model, sample.role);
    const bucket = latency.get(k);
    if (bucket) bucket.push(sample.durationMs);
    else latency.set(k, [sample.durationMs]);
  }

  // Benchmark reference per (model, role).
  const benchmark = new Map<string, BenchmarkRoleSummary>();
  for (const summary of input.benchmarkSummaries) {
    if (!summary.model) continue;
    const model = cleanModelId(summary.model);
    modelSet.add(model);
    benchmark.set(key(model, summary.role), { ...summary, model });
  }

  // Realized performance per entry model — GREEN (proposer) and RED (reviewer).
  const proposerLotsByModel = new Map<string, ClosedLotLike[]>();
  const reviewerLotsByModel = new Map<string, ClosedLotLike[]>();
  for (const lot of input.closedLots) {
    if (lot.entryModel) {
      const entryModel = cleanModelId(lot.entryModel);
      modelSet.add(entryModel);
      const bucket = proposerLotsByModel.get(entryModel);
      if (bucket) bucket.push(lot);
      else proposerLotsByModel.set(entryModel, [lot]);
    }
    if (lot.reviewedByModel) {
      const reviewedByModel = cleanModelId(lot.reviewedByModel);
      modelSet.add(reviewedByModel);
      const bucket = reviewerLotsByModel.get(reviewedByModel);
      if (bucket) bucket.push(lot);
      else reviewerLotsByModel.set(reviewedByModel, [lot]);
    }
  }

  // Reviewer (Red Team) veto value-add per model — RED role only by construction. The
  // "unattributed" bucket (vetoes with no persisted reviewer model) is dropped: it never
  // matches a catalog model.
  const reviewerByModel = new Map<string, ReviewerPerf>();
  for (const row of input.reviewerPerfByModel ?? []) {
    if (!row.model || row.model === REVIEWER_UNATTRIBUTED_MODEL) continue;
    const model = cleanModelId(row.model);
    modelSet.add(model);
    const incoming: ReviewerPerf = {
      maturedVetoes: row.maturedVetoes,
      vetoValueAddRate: row.vetoValueAddRate,
      survivorRiskHitRate: row.survivorRiskHitRate,
      avgReturnPct: row.avgReturnPct
    };
    const existing = reviewerByModel.get(model);
    if (!existing) {
      reviewerByModel.set(model, incoming);
      continue;
    }
    const n1 = existing.maturedVetoes;
    const n2 = incoming.maturedVetoes;
    const n = n1 + n2;
    reviewerByModel.set(model, {
      maturedVetoes: n,
      vetoValueAddRate: n > 0 ? (existing.vetoValueAddRate * n1 + incoming.vetoValueAddRate * n2) / n : 0,
      survivorRiskHitRate: n > 0 ? (existing.survivorRiskHitRate * n1 + incoming.survivorRiskHitRate * n2) / n : 0,
      avgReturnPct: n > 0 ? (existing.avgReturnPct * n1 + incoming.avgReturnPct * n2) / n : 0
    });
  }

  const out: ModelRoleStats[] = [];
  const models = Array.from(modelSet)
    .filter((m) => m.length > 0)
    .sort();
  for (const model of models) {
    for (const role of ["green", "red", "strategist"] as ModelRole[]) {
      const c = usageData.get(key(model, role));
      const lat = latency.get(key(model, role)) ?? [];
      const bench = benchmark.get(key(model, role));
      // Strategist has no closed-trade/veto attribution concept — only green (proposer entries)
      // and red (reviewer vetoes) ever carry lots; strategist always sees an empty list here.
      const lots =
        role === "green" ? (proposerLotsByModel.get(model) ?? []) : role === "red" ? (reviewerLotsByModel.get(model) ?? []) : [];
      const closedTrades = lots.length;
      let perf: ModelPerf | null = null;
      if (closedTrades >= 1) {
        const wins = lots.filter((l) => l.returnPct > 0).length;
        perf = {
          closedTrades,
          winRate: Number(((wins / closedTrades) * 100).toFixed(1)),
          avgPnlPct: Number((lots.reduce((s, l) => s + l.returnPct, 0) / closedTrades).toFixed(2)),
          totalPnlUsd: Number(lots.reduce((s, l) => s + l.pnl, 0).toFixed(2))
        };
      }
      const late = role === "strategist" ? undefined : lateData.get(key(model, role));
      const lateCalls = late?.calls ?? 0;
      const lateCostUsd = late?.costUsd ?? 0;
      const failed = failedData.get(key(model, role));
      const failedCalls = failed?.calls ?? 0;
      const failedCostUsd = failed?.costUsd ?? 0;
      const hasSpend = (c !== undefined && c.calls > 0) || lateCalls > 0 || failedCalls > 0;
      // D9: the cost-per-call denominator is the live calls that have a cost on record.
      const costedCalls = c ? c.calls - c.uncostedCalls : 0;
      // One class taxonomy everywhere (ST-4692): the registry also places retired and historical
      // ids the catalog no longer lists.  An id no rule can place has no class.
      const classId = modelClassIdFor(model);
      const hasClass = classId !== "" && !isUnclassifiedModelClass(classId);
      // Per-run spend (ST-4693), Green / Red only: runRoleForUsageContext never yields strategist.
      const spend = runSpend.get(key(model, role));
      const runs = spend?.runIds.size ?? 0;
      out.push({
        model,
        role,
        liveCalls: c?.calls ?? 0,
        avgCostUsd: c && costedCalls > 0 ? Number((c.totalCostUsd / costedCalls).toFixed(6)) : null,
        uncostedCalls: c?.uncostedCalls ?? 0,
        totalCostUsd: hasSpend ? Number(((c?.totalCostUsd ?? 0) + lateCostUsd + failedCostUsd).toFixed(6)) : null,
        lateCalls,
        lateCostUsd: Number(lateCostUsd.toFixed(6)),
        failedCalls,
        failedCostUsd: Number(failedCostUsd.toFixed(6)),
        sourceSlugs: [...(slugData.get(key(model, role))?.values() ?? [])].sort(
          (a, b) => b.calls - a.calls || a.kind.localeCompare(b.kind) || a.slug.localeCompare(b.slug)
        ),
        runs,
        // ST-4701 (main): no average when any included call has no cost on record (D9), and no
        // rounding, so a positive sub-cent average keeps its "<$0.01" label instead of reading $0.
        avgCostPerRunUsd: spend && runs > 0 && !spend.missingCost ? spend.totalCostUsd / runs : null,
        p50LatencyMs: medianMs(lat),
        latencySamples: lat.length,
        benchmarkCostUsd: typeof bench?.benchmarkCostUsd === "number" ? bench.benchmarkCostUsd : null,
        benchmarkColdP50Ms: typeof bench?.benchmarkColdP50Ms === "number" ? bench.benchmarkColdP50Ms : null,
        closedTrades,
        perf,
        // Mirror the green-perf guard: reviewer veto value-add is a RED-only measure.
        reviewerPerf: role === "red" ? (reviewerByModel.get(model) ?? null) : null,
        totalTokens: c && c.callsWithTokens > 0 ? c.totalTokens : null,
        avgTokensPerCall:
          c && c.callsWithTokens > 0 && c.totalTokens > 0 ? Math.round(c.totalTokens / c.callsWithTokens) : null,
        promptTokens: c && c.callsWithTokens > 0 ? c.promptTokens : null,
        completionTokens: c && c.callsWithTokens > 0 ? c.completionTokens : null,
        callsWithTokens: c?.callsWithTokens ?? 0,
        inheritedFrom: null,
        isInherited: false,
        costInheritedFrom: null,
        latencyInheritedFrom: null,
        perfInheritedFrom: null,
        vetoInheritedFrom: null,
        inheritedCalls: 0,
        inheritedTokenCalls: 0,
        inheritedCostPerCall: null,
        inheritedAvgTokensPerCall: null,
        inheritedPromptTokensPerCall: null,
        inheritedCompletionTokensPerCall: null,
        inheritedP50LatencyMs: null,
        inheritedLatencySamples: 0,
        inheritedPerf: null,
        inheritedClosedTrades: 0,
        inheritedReviewerPerf: null,
        modelClass: hasClass ? classId : null,
        modelClassLabel: hasClass ? modelClassInfo(classId).label : null
      });
    }
  }

  // Same-class predecessor ESTIMATES (ST-4589). Rules:
  //  1. A model's own fields (liveCalls, cost, tokens, latency, closedTrades, perf, reviewerPerf)
  //     are NEVER touched here, so n always means this model's own calls / trades / vetoes.
  //  2. Estimates come from an immutable snapshot of each predecessor's OWN numbers taken before
  //     any estimate is attached: no chaining (astra-pro never sees what astra "inherited").
  //  3. Predecessors of a different model class are skipped (terra is its own class and never
  //     feeds sol or astra), as are ids that are the model itself (another spelling of its own id).
  //  4. An earlier id the catalog lists as a row's alias or predecessor (gemini-3.5-flash) is its
  //     own row now (D7) and carries no estimate: the catalog would answer for it with Hydrogen's
  //     predecessor list, and a newer model is never an estimate for an older one.
  const ownSnapshot = new Map<string, Readonly<ModelRoleStats>>();
  for (const row of out) {
    ownSnapshot.set(key(row.model, row.role), Object.freeze({ ...row }));
  }
  const lotStats = (lots: ClosedLotLike[]): ModelPerf => ({
    closedTrades: lots.length,
    winRate: Number(((lots.filter((l) => l.returnPct > 0).length / lots.length) * 100).toFixed(1)),
    avgPnlPct: Number((lots.reduce((s, l) => s + l.returnPct, 0) / lots.length).toFixed(2)),
    totalPnlUsd: Number(lots.reduce((s, l) => s + l.pnl, 0).toFixed(2))
  });
  for (const stat of out) {
    // An id the catalog knows only as some row's alias or predecessor is an earlier model, not
    // that row: it never borrows the row's predecessor list.
    if (!isCatalogPrimaryId(stat.model) && catalogEntryFor(stat.model)) continue;
    const selfId = cleanModelId(stat.model);
    // A class is "known" when a registry rule places the id; two ids no rule places are not
    // shown to be different classes.
    const knownClass = (id: string): string | undefined => {
      const classId = modelClassIdFor(id);
      return classId && !isUnclassifiedModelClass(classId) ? classId : undefined;
    };
    const selfClass = knownClass(stat.model);
    const preds = [
      ...new Set(
        getPredecessorModelIds(stat.model)
          .map(cleanModelId)
          .filter((pred) => {
            if (pred.length === 0 || pred === selfId) return false;
            const predClass = knownClass(pred);
            return !(selfClass && predClass && selfClass !== predClass);
          })
      )
    ];
    if (preds.length === 0) continue;
    const note = (predecessor: string) => {
      stat.isInherited = true;
      stat.inheritedFrom = stat.inheritedFrom ?? predecessor;
    };

    // Cost / tokens: estimate while this model's own live sample is thin.
    if (stat.liveCalls < MODEL_STATS_LIVE_MIN_SAMPLES) {
      for (const pred of preds) {
        const p = ownSnapshot.get(key(pred, stat.role));
        if (!p || p.liveCalls <= 0) continue;
        // The n of each estimate is the predecessor's calls behind THAT average (cs-v6): costed
        // calls for the cost, calls that reported tokens for the tokens.
        stat.inheritedCalls = Math.max(0, p.liveCalls - p.uncostedCalls);
        stat.inheritedTokenCalls = p.callsWithTokens;
        stat.inheritedCostPerCall = p.avgCostUsd;
        stat.inheritedAvgTokensPerCall = p.avgTokensPerCall;
        stat.inheritedPromptTokensPerCall =
          p.promptTokens != null && p.callsWithTokens > 0 ? Math.round(p.promptTokens / p.callsWithTokens) : null;
        stat.inheritedCompletionTokensPerCall =
          p.completionTokens != null && p.callsWithTokens > 0 ? Math.round(p.completionTokens / p.callsWithTokens) : null;
        stat.costInheritedFrom = p.model;
        note(p.model);
        break;
      }
    }

    // Latency: same idea, driven by the model's own latency samples.
    if (stat.latencySamples < MODEL_STATS_LIVE_MIN_SAMPLES) {
      for (const pred of preds) {
        const p = ownSnapshot.get(key(pred, stat.role));
        if (!p || p.latencySamples <= 0 || p.p50LatencyMs === null) continue;
        stat.inheritedP50LatencyMs = p.p50LatencyMs;
        stat.inheritedLatencySamples = p.latencySamples;
        stat.latencyInheritedFrom = p.model;
        note(p.model);
        break;
      }
    }

    // Realized performance (green): the predecessor's OWN closed lots, shown separately.
    if (stat.role === "green" && stat.closedTrades < MODEL_STATS_PERF_MIN) {
      for (const pred of preds) {
        const predLots = proposerLotsByModel.get(pred) ?? [];
        if (predLots.length === 0) continue;
        stat.inheritedPerf = lotStats(predLots);
        stat.inheritedClosedTrades = predLots.length;
        stat.perfInheritedFrom = pred;
        note(pred);
        break;
      }
    }

    // Reviewer veto value-add (red): the predecessor's OWN matured vetoes, shown separately.
    if (stat.role === "red" && (stat.reviewerPerf?.maturedVetoes ?? 0) < MODEL_STATS_PERF_MIN) {
      for (const pred of preds) {
        const p = ownSnapshot.get(key(pred, "red"));
        if (!p?.reviewerPerf || p.reviewerPerf.maturedVetoes <= 0) continue;
        stat.inheritedReviewerPerf = { ...p.reviewerPerf };
        stat.vetoInheritedFrom = p.model;
        note(p.model);
        break;
      }
    }
  }

  return out;
}

/** Raw shape of one summaries[] entry in docs/benchmarks/2026-07-08-llm-model-benchmark.json. */
export interface RawBenchmarkSummary {
  model?: unknown;
  role?: unknown;
  coldP50LatencyMs?: unknown;
  p50LatencyMs?: unknown;
  avgEstCostUsd?: unknown;
  coldAvgCostUsd?: unknown;
  warmAvgCostUsd?: unknown;
  successes?: unknown;
}

/**
 * Normalize the benchmark JSON's summaries into BenchmarkRoleSummary rows. Entries with
 * zero successes (e.g. the mistral rows that only saw HTTP errors) carry no numbers and
 * are dropped. Cold p50 is preferred (that's what a first picker-driven call feels like);
 * when a run never recorded a cold sample the overall p50 stands in. Cost prefers the
 * all-rounds average, then cold, then warm.
 */
export function normalizeBenchmarkSummaries(raw: RawBenchmarkSummary[]): BenchmarkRoleSummary[] {
  const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);
  const out: BenchmarkRoleSummary[] = [];
  for (const s of raw) {
    const modelRaw = typeof s.model === "string" ? s.model : undefined;
    const role = s.role === "green" || s.role === "red" ? (s.role as ModelRole) : undefined;
    if (!modelRaw || !role) continue;
    const model = cleanModelId(modelRaw);
    const benchmarkColdP50Ms = num(s.coldP50LatencyMs) ?? num(s.p50LatencyMs);
    const benchmarkCostUsd = num(s.avgEstCostUsd) ?? num(s.coldAvgCostUsd) ?? num(s.warmAvgCostUsd);
    if (benchmarkColdP50Ms === undefined && benchmarkCostUsd === undefined) continue;
    out.push({
      model,
      role,
      ...(benchmarkCostUsd !== undefined ? { benchmarkCostUsd } : {}),
      ...(benchmarkColdP50Ms !== undefined ? { benchmarkColdP50Ms } : {})
    });
  }
  return out;
}
