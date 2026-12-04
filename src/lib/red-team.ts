// The SINGLE Red Team reviewer (docs/single-adversary-consolidation.md, owner-revised 2026-07-07).
// One adversarial LLM call per risk-adding opening, run on the FINALIZED (post-sizing) trade. It
// performs BOTH jobs the two former passes split between them: the in-flow Bear's fact-check of the
// strategist's claims against the structured candidate evidence (R7), and the standalone debate's
// risk critique — returning one discrete, down-only verdict: approve / approve-at-half / reject.
//
// Deliberately ABSENT (owner directive):
// - No RED_TEAM_LLM_PROVIDER / RED_TEAM_LLM_MODEL env override and no special-cased Anthropic
//   branch: the reviewer's provider/transport come purely from the user's explicit
//   `redTeamLlmModel` via resolveLlmEndpoint(role:"red") — a claude-* Red model gets the
//   forced-tool Messages transport through the SAME shared request builder as every other site.
// - No model default and no fallback to the Green model: an unchosen Red model resolves to "" and
//   this function fails closed (`not_configured`) so the caller routes the opening to a human.
// - No hidden model failover to a DIFFERENT, unrelated model (R11): transient failures get a
//   small bounded same-model retry (llmFetchCapturing, same soft timeout as Green); a reviewer
//   that still can't answer declares itself unavailable UNLESS an explicit chain exists — either
//   the owner's own `redTeamFallbackModels`, or (2026-09-24 fix) a small implicit alternate-pick
//   chain the strategy loop appends when the Red seat itself is rotating (mirrors the Green
//   proposer's issue #2577 fix; see `planRotationImplicitFallbacks` in model-rotation.ts, called
//   from strategy.ts). Both chains are the reviewer's OWN resolved choice, never a silent
//   substitution of an unrelated model for an unconfigured seat — R11's actual concern. No
//   reviewer is the model that proposed the trade (review round 2026-09-25 for fallbacks; ST-4692
//   lead decision D1 for the primary): every reviewer is compared with `proposal.proposedByModel`
//   by model line. A fixed owner-selected pair may review directly. Other configured matches
//   are deferred behind all independent attempts; nothing eligible means human approval.
// - MODEL SETS (ST-4692): a Red seat that draws from the owner's own set fails over first inside
//   that set, then to its optional named fallback list (owner ruling 7, Dec 2, 2026), and to
//   nothing else; a named reviewer on the proposer's line is skipped as above, with a recorded
//   reason.  The seat's stored value is then the
//   "__rotate__" sentinel; a strategy run resolves it before calling here, and a review OUTSIDE a
//   run (manual retry, approval-time final-size re-review) resolves it at the top of
//   `debateProposal`, so the literal sentinel is never sent to a provider as a model id.

import { z } from "zod";
import { audit, getPolicy } from "./db";
import { compareGreenRedParity, type EvidencePack, type EvidenceParityReceipt } from "./evidence-pack";
import { ANALOG_BLOCK_MAX_CHARS } from "./experience-memory";
import { priorReviewerForFinalSizeReview, priorUnavailableReviewerForFinalSizeReview } from "./finalized-sizing-review";
import { getRedTeamEfficacy } from "./performance";
import { deriveExecutionState, llmExecutionMode, llmModeClarification } from "./execution-mode";
import { resolveRunAccountScope } from "./run-account-scope";
import { recordLlmUsage, extractLlmUsage, providerRequestIdFromPayload, remapOpenRouterTelemetry } from "./llm-usage";
import { recordLlmCallOutcome } from "./llm-late-usage";
import { displaySlugFor } from "./llm-model-catalog";
import { canonicalModelId, isOpaqueOpenRouterModel, isSameModelLine, reportedOpenRouterModel } from "./model-identity";
import { ownModelId } from "./model-own-id";
import { recommendedReasoningEffortForModel } from "./model-reasoning-recommendations";
import {
  budgetSubstituteServedFrom,
  IN_SET_FAILOVER_LIMIT_REASON,
  mergeSeatRunNotes,
  NAMED_FALLBACK_SKIP_REASONS,
  notAModelNamedEntryNote,
  pickSeatRunNotes,
  recordOpenRouterModelNotFound,
  resolveRotatingRedSeatOutsideRun,
  seatRunNotes,
  type SeatSelectionRunReceipt
} from "./model-rotation";
import { noteRotationMemberAnswer, noteRotationMemberFailure } from "./model-rotation-failure-streak";
import { BUDGET_REVIEW_NOT_USED_REASON, budgetModelNotUsedReason } from "./model-note-lines";
import {
  isConfiguredModelSet,
  isOwnerExplicitSameModelPair,
  modelSelectionModeFor,
  setMemberModelId,
  storedSeatModelLines,
  type StoredSeatModelPolicy
} from "./model-rotation-selection";
import { cheaperModel } from "./usage-budget";
import {
  interactiveStrategyReasoningEffort,
  isModelRotationSentinel,
  LLM_OUTPUT_TOKEN_CAPS,
  LLM_REQUEST_DEFAULTS,
  llmFetchCapturing,
  resolveReviewerReasoningEffort,
  isFailoverLlmStatus,
  isRetryableLlmError,
  strategyLlmTimeoutMs
} from "./llm-request";
import { isUnavailableModelResolutionError, resolveLlmEndpoint } from "./llm-provider";
import { buildLlmRequestBody, llmAuthHeaders, extractLlmText, extractJsonPayload } from "./llm-call";
import {
  boundedProviderErrorDetail,
  describeThrownLlmError as describeThrownLlmErrorLine,
  humanizeLlmError,
  providerRequestIdFromErrorBody,
  redactedOneLine,
  safeProviderRequestId,
  safeRetryAfter
} from "./llm-errors";
import { classifyLlmRateOrQuotaFailure, planLlmProviderAttempts, recordLlmProviderFailure } from "./llm-provider-cooldown";
import { withLlmGeneration } from "./observability";
import { buildRedTeamReviewSystem } from "./strategy-prompts";
import { STRATEGY_PROMPT_VERSION } from "./strategy-prompt-version";
import { summarizeOpenAiRequest, summarizeOpenAiResponseText } from "./telemetry-sanitize";
import type { MarketQuoteSummary, ModelSeatUnavailableReason, ModelServedFrom, ModelSkipNote, SeatModelSelection, SeatRunNotes, TradeProposal, TradingPolicy } from "./types";
import { deriveVenueContract } from "./venue-contract";

/** ST-4692 repair (S8): why a named fallback was not tried when the chosen reviewer has no key. */
const RED_FALLBACK_NOT_TRIED_NO_KEY_REASON = "not tried: the chosen reviewer has no key";
/** The repo's sentence gap (a real U+00A0, then a space) for a sentence appended to a hold. */
const HOLD_SENTENCE_GAP = "  ";

/** The three-way, down-only verdict set (§3.3). Anything else fails closed (§4.4). */
export type RedTeamVerdict = "approve" | "approve-at-half" | "reject";
export const RED_TEAM_VERDICTS: readonly RedTeamVerdict[] = ["approve", "approve-at-half", "reject"];

export interface RedTeamDebateResult {
  /** The reviewer's verdict — present ONLY when the review actually ran (`available: true`). */
  verdict?: RedTeamVerdict;
  /** `verdict === "reject"` — kept so existing consumers/persisted shapes keep one boolean. */
  rejected: boolean;
  /** True only when the review actually ran and returned a valid verdict (vs skipped / failed). */
  available: boolean;
  reason: string;
  /** The model that actually served (or attempted) the review — persisted onto the proposal's
   *  redTeamVerdict for accurate approval-time attribution. Absent when no endpoint was resolved. */
  model?: string;
  /**
   * Structured reason the review is unavailable (`available: false`), for policy-aware routing
   * ("RED TEAM FAILED" flag) that needs to distinguish failure modes rather than just a free-text
   * reason string. Absent when `available: true`.
   *  - `not_configured`: no Red model chosen, or no key/credential resolved for its provider.
   *  - `provider_error`: the provider returned a non-2xx response (excluding 429) after retries.
   *  - `rate_limited`: the provider returned HTTP 429 (after the bounded retry).
   *  - `timeout`: the request was aborted by the review's own timeout (or the error otherwise
   *    looks like an abort), as opposed to some other transport failure.
   *  - `malformed_response`: the provider returned a 2xx response but the body was not parseable
   *    JSON (even after fence-stripping), or was parseable JSON outside the three-verdict shape.
   */
  failureKind?: "not_configured" | "timeout" | "provider_error" | "rate_limited" | "malformed_response";
  /**
   * ST-4692: how the reviewer was chosen (single model, or a draw from the Red set), the effort
   * the last attempt ran at, which attempt it was and which model handed off before it.  Present
   * once an endpoint was resolved; `stampRedTeamResult` writes it to `proposal.modelSelection.red`.
   */
  selection?: RedSeatModelSelection;
  /**
   * ST-4692 addendum W2: what an unavailable review knows about its last failure, written on the
   * `strategy_red_team_unavailable` audit.  Recording only: nothing routes on it, and it is never
   * stored on the proposal (`stampRedTeamResult` copies named fields).  Absent when the review
   * served, or when it ended before any reviewer was called.
   */
  diagnostics?: RedTeamFailureDiagnostics;
}

/**
 * The facts of a Red review's last failed attempt (W2).  Every string is redacted and capped.
 *  - `triedModels`: every reviewer model the review called, in order; `model` / `provider`: the last.
 *  - `httpStatus`, `providerDetail`, `providerRequestId`, `retryAfter`: the last HTTP failure.
 *  - `billing`: that failure was an out-of-credits or payment signal (HTTP 402 or billing words in
 *    the provider's body, as the cooldown classifies it).  failureKind and routing do not change.
 *  - `errorName`, `errorMessage`, `timedOut`, `timeoutMs`: a thrown failure, and which timeout
 *    (soft wall or hard cap) fired, with its bound.
 *  - `cause`: one line saying why, for a reader who reads only this field.
 */
export interface RedTeamFailureDiagnostics {
  triedModels?: string[];
  model?: string;
  provider?: string;
  httpStatus?: number;
  providerDetail?: string;
  providerRequestId?: string;
  retryAfter?: string;
  billing?: true;
  errorName?: string;
  errorMessage?: string;
  timedOut?: "soft" | "hard";
  timeoutMs?: number;
  cause?: string;
  /** Only when `debateProposal` itself threw (a contract break): file names and line numbers. */
  stackHead?: string;
}

/**
 * The Red seat's selection receipt.  `ownerExplicitSameModel` is set only when the review that
 * served ran on the proposer's own model line because the owner put both seats on that one model
 * (ST-4692 lead decision D1), so the proposal and the approval card can say so; `unavailable` says
 * why no reviewer could be used when the opening was held for that reason.
 */
export type RedSeatModelSelection = SeatModelSelection & { ownerExplicitSameModel?: true };

/** Optional facts the caller hands `debateProposal` beside the proposal itself. */
export interface RedTeamReviewOptions {
  /** R7 evidence context from the strategy loop. */
  context?: RedTeamReviewContext;
  /** §3.4 finalized-size facts. */
  sizing?: RedTeamFinalizedSizing;
  /** ST-4692: the strategy run this review belongs to, written on the usage row, the latency
   *  audit and the failover audits so Red's records join to the run.  Optional: a caller that has
   *  none (the approval-time re-review) simply leaves those rows unjoined. */
  runId?: string;
  /** ST-4692: how the run chose the Red model, with the run-time notes of its draw.  Absent =
   *  single, unless the stored Red seat is the rotation sentinel, in which case `debateProposal`
   *  resolves it and fills this in. */
  selection?: SeatSelectionRunReceipt;
  /** Owner ruling 7: the entries of the handed policy's `redTeamFallbackModels` that are named
   *  fallbacks (the rest are chosen models), so the receipt can say which kind served.  A run
   *  passes it, and a review that resolves the Red set itself knows it; when neither is known a
   *  fallback that serves is stamped without `servedFrom` rather than guessed. */
  namedFallbacks?: readonly string[];
  /**
   * ST-4692 lead decision D1: the owner's STORED seat choices, read only to answer "did the owner
   * put both seats on one model" (`isOwnerExplicitSameModelPair`), the one case in which Red may
   * review with the proposer's model line.  A strategy run passes its stored policy here: the
   * run-scoped policy it hands over carries the drawn and budget-downgraded models in place of the
   * stored ones, and a pairing that came from a draw would look like the owner's pick.  Absent,
   * a call that carries `selection` (a run) reads the stored policy itself, and any other call
   * (the manual retry and the approval-time re-review, which hand over the stored policy) uses
   * the policy it was handed.
   */
  storedSeatPolicy?: StoredSeatModelPolicy;
  /**
   * ST-4692 lead decision D16: the Red model this run would have served before the usage-budget
   * downgrade replaced it.  Set only when the downgrade changed Red's model.  When the downgraded
   * model is on the line that proposed the trade, Red reviews with the cheapest model on another
   * line of the same downgrade chain instead, or with this model when there is none, and a
   * `usage_budget_enforced` audit records the exception.  Absent, such a reviewer is skipped like
   * any other reviewer on the proposer's line.
   */
  redModelBeforeBudgetDowngrade?: string;
  /**
   * ST-4692 final review (receipts-2): the owner's STORED Red named fallback list.  A strategy run
   * passes it beside `storedSeatPolicy` so a reviewer the usage budget put in place of Red's start
   * (the run-level downgrade, or the D16 move to another line) is labelled by what it is: one of
   * the chosen models, a named fallback, or neither (then `servedFrom` is left out).
   */
  storedRedFallbackModels?: readonly unknown[] | null;
  /** Eligible rotation pool before excluding Green, not another source of first-choice picks. */
  redEligibleForReview?: readonly string[];
  /**
   * ST-4692 (merge verifier V1): this review is the owner's manual Red retry from the proposal
   * page.  It still carries the proposal's `runId`, so its on-time usage row and audits join to the
   * run that made the proposal (the run's finish rule keeps that row out of the run's cost).  A
   * reply that lands AFTER the soft timeout is metered with no run id under
   * `RED_TEAM_RETRY_LATE_USAGE_CONTEXT`, which is not a strategy-run context, so it is never charged
   * to the proposal's run (a stamped `red-team-late` row is) nor, by time, to whichever run is
   * newest on the account (an unstamped one is).
   */
  manualRetry?: boolean;
}

/** `llm_usage.context` of a late reviewer reply to a manual Red retry (V1).  Deliberately NOT in
 *  `STRATEGY_RUN_USAGE_CONTEXTS`: a manual retry is spend outside any strategy run. */
export const RED_TEAM_RETRY_LATE_USAGE_CONTEXT = "red-team-retry-late";

/** The run id and usage context for a review's late-reply capture (V1).  PURE. */
export function redLateReplyAttribution(review: Pick<RedTeamReviewOptions, "runId" | "manualRetry"> | undefined): {
  runId?: string;
  usageContext: string;
} {
  if (review?.manualRetry) return { usageContext: RED_TEAM_RETRY_LATE_USAGE_CONTEXT };
  return { ...(review?.runId ? { runId: review.runId } : {}), usageContext: "red-team-late" };
}

/**
 * Evidence context threaded from proposeTrades (R7): everything the deleted in-flow Bear used to
 * see, minus the Bull proposal list (the reviewer sees exactly ONE finalized proposal). All fields
 * are pass-through JSON for the model — this module never interprets them.
 */
export interface RedTeamReviewContext {
  currentDate?: string;
  currentMarketRegime?: string;
  regimeSeverity?: unknown;
  macroeconomicData?: unknown;
  /** Curve / real rates / VIX term / ERP — same regime math Green already has (2026-09-18 audit). */
  macroDerived?: unknown;
  /** Compact FRED trailing trends (Δ7d/Δ30d + spark) — same block as Green when present. */
  macroTrends?: unknown;
  /** Breadth / SKEW / VVIX / COT / factors — needed to challenge risk-on narratives. */
  marketSignals?: unknown;
  /** Breadth, sector rotation, and median valuation across the scan universe. */
  marketInternals?: unknown;
  /** Kalshi event books Green already weighed (cheap; already on Green). */
  eventMarkets?: unknown;
  /** Polymarket macro YES/NO lines Green already weighed. */
  predictionMarketsMacro?: unknown;
  /** Near-term HIGH-impact calendar catalysts Green already weighed. */
  upcomingEconomicEvents?: unknown;
  limits?: unknown;
  drawdownAdvisory?: unknown;
  budgetAdvisory?: unknown;
  socraticAuthority?: unknown;
  strategyOverlays?: unknown;
  /** Chat-stated hard memory constraints (OD-9 D4a): labeled DATA advisories the strategist
   *  also saw, so the adversary can check a proposal against constraints the owner stated.  */
  userHardConstraints?: unknown;
  portfolio?: unknown;
  positions?: unknown;
  activeProtection?: unknown;
  recentOrders?: unknown;
  sectorComposition?: unknown;
  thesisOutcomes?: unknown;
  regimeOutcomes?: unknown;
  comboOutcomes?: unknown;
  sectorOutcomes?: unknown;
  factorOutcomes?: unknown;
  signalEfficacy?: unknown;
  sourceValueScorecard?: unknown;
  confidenceCalibration?: unknown;
  skippedCounterfactuals?: unknown;
  taxContext?: unknown;
  learnedContext?: string;
  reflectionSummary?: string;
  closestHistoricalAnalogs?: string;
  ownerCoaching?: string;
  /** Compact scan candidates for the symbols under review — the R7 fact-check substrate. */
  candidatesUnderReview?: unknown;
  /** Runner-up scan candidates so Red can evaluate opportunity cost against alternatives. */
  topCandidates?: unknown;
  /** Realized Red Team veto efficacy scorecard (`getRedTeamEfficacy()`). */
  redTeamEfficacy?: unknown;
  /** Green/Red decision-context key parity receipt (`compareRedTeamContextParity`). */
  parityReceipt?: RedTeamContextParityReceipt;
  /**
   * The Green run's evidence-pack manifest (hashes + per-ref provenance metadata, no bodies).
   * Small, and it must travel VERBATIM: `greenRedParityHash` is what proves both stages judged the
   * same evidence pack, and `test/strategy-prompt-safety.test.ts` asserts the reviewer's manifest
   * equals the strategist's exactly.  Declared here because the run-time review has always sent it
   * — an interface that omitted a field the code sends is how this contract drifted in the first
   * place.
   */
  evidenceManifest?: unknown;
  /**
   * Thin per-proposal filings slice (held-first + proposed symbols, capped).  Not the
   * full Green 24k hose.  Lets Red fact-check a 1A sentence Green cited.
   */
  reviewerFilingsPack?: string;
}

/**
 * The exact keys the run-time review sends.  Kept as a runtime list, not just a type, because a
 * type alone cannot stop `{...userContent}` from shipping the entire Green payload — which is what
 * it used to do: the full 48k-char evidence budget, every scan candidate, and the full 24k RAG pack,
 * re-sent per opening and multiplied by the number of openings in a run.
 *
 * Adding a key here is a deliberate widening of the reviewer's context.  Do it consciously.
 */
export const RED_TEAM_REVIEW_CONTEXT_KEYS = [
  "currentDate",
  "currentMarketRegime",
  "regimeSeverity",
  "macroeconomicData",
  "macroDerived",
  "macroTrends",
  "marketSignals",
  "marketInternals",
  "eventMarkets",
  "predictionMarketsMacro",
  "upcomingEconomicEvents",
  "limits",
  "drawdownAdvisory",
  "budgetAdvisory",
  "socraticAuthority",
  "strategyOverlays",
  "userHardConstraints",
  "portfolio",
  "positions",
  "activeProtection",
  "recentOrders",
  "sectorComposition",
  "thesisOutcomes",
  "regimeOutcomes",
  "comboOutcomes",
  "sectorOutcomes",
  "factorOutcomes",
  "signalEfficacy",
  "sourceValueScorecard",
  "confidenceCalibration",
  "skippedCounterfactuals",
  "taxContext",
  "learnedContext",
  "reflectionSummary",
  "closestHistoricalAnalogs",
  "ownerCoaching",
  "topCandidates",
  "redTeamEfficacy",
  "parityReceipt",
  "evidenceManifest",
  "reviewerFilingsPack"
] as const satisfies readonly (keyof RedTeamReviewContext)[];

const COMPACT_ADVERSARY_STRING_CAP = 3_000;
const COMPACT_ADVERSARY_ARRAY_CAP = 8;
const COMPACT_ADVERSARY_MAX_DEPTH = 6;
/**
 * ST-4692 (finding decision-memory-4): the analog block has its own cap on the persisted context.
 * Under the generic 3,000-character clamp a later re-review (approval-time final size, manual
 * retry) saw about two of the eight analog cards, the third cut mid-card, and never the reserved
 * COUNTEREXAMPLE card, which always takes the last slot.  The cap is the block's own size
 * (`ANALOG_BLOCK_MAX_CHARS`) plus room for a card that runs over its usual size and for the
 * prompt-containment markers that can replace a quarantined span, so a block built today
 * survives whole.  A longer block is cut between cards, never inside one.
 */
export const PERSISTED_ANALOG_BLOCK_MAX_CHARS = ANALOG_BLOCK_MAX_CHARS + 600;
/** Room kept for the "(N more analogs not kept for re-review)" line when cards are dropped. */
const DROPPED_ANALOGS_NOTE_RESERVE = 64;

/**
 * Bound the analog block for persistence without cutting inside a card.  The block is the header
 * followed by cards, separated by blank lines (cards join their own lines with a single newline,
 * and a COUNTEREXAMPLE label is the first line of its card).  Whole cards are kept in order while
 * they fit; a dropped COUNTEREXAMPLE card replaces the last kept cards when that is what it takes
 * to keep the block's one dissenting example; one closing line says how many cards were left out.
 */
export function compactAnalogBlockForPersistence(
  block: string,
  maxChars: number = PERSISTED_ANALOG_BLOCK_MAX_CHARS
): string {
  if (block.length <= maxChars) return block;
  const [header = "", ...cards] = block.split("\n\n");
  // A header with no room for any card cannot be split on a card boundary: bound it plainly.
  if (header.length >= maxChars) return header.slice(0, maxChars);
  const budget = maxChars - DROPPED_ANALOGS_NOTE_RESERVE;
  const isCounterexample = (card: string): boolean => card.trimStart().startsWith("[COUNTEREXAMPLE");
  const sizeOf = (kept: string[]): number => [header, ...kept].join("\n\n").length;
  const kept: string[] = [];
  for (const card of cards) {
    if (sizeOf([...kept, card]) > budget) break;
    kept.push(card);
  }
  const droppedCounterexample = cards.find((card) => isCounterexample(card) && !kept.includes(card));
  if (droppedCounterexample && !kept.some(isCounterexample)) {
    const withCounter = [...kept];
    while (withCounter.length > 0 && sizeOf([...withCounter, droppedCounterexample]) > budget) withCounter.pop();
    if (sizeOf([...withCounter, droppedCounterexample]) <= budget) {
      kept.splice(0, kept.length, ...withCounter, droppedCounterexample);
    }
  }
  const dropped = cards.length - kept.length;
  if (dropped === 0) return [header, ...kept].join("\n\n");
  return [header, ...kept, `(${dropped} more ${dropped === 1 ? "analog" : "analogs"} not kept for re-review)`].join("\n\n");
}

const PersistedAdversaryContextSchema = z
  .object({
    currentDate: z.string().optional(),
    currentMarketRegime: z.string().optional(),
    regimeSeverity: z.unknown().optional(),
    macroeconomicData: z.unknown().optional(),
    macroDerived: z.unknown().optional(),
    macroTrends: z.unknown().optional(),
    marketSignals: z.unknown().optional(),
    marketInternals: z.unknown().optional(),
    eventMarkets: z.unknown().optional(),
    predictionMarketsMacro: z.unknown().optional(),
    upcomingEconomicEvents: z.unknown().optional(),
    limits: z.unknown().optional(),
    drawdownAdvisory: z.unknown().optional(),
    budgetAdvisory: z.unknown().optional(),
    socraticAuthority: z.unknown().optional(),
    strategyOverlays: z.unknown().optional(),
    userHardConstraints: z.unknown().optional(),
    portfolio: z.unknown().optional(),
    positions: z.unknown().optional(),
    activeProtection: z.unknown().optional(),
    recentOrders: z.unknown().optional(),
    sectorComposition: z.unknown().optional(),
    thesisOutcomes: z.unknown().optional(),
    regimeOutcomes: z.unknown().optional(),
    comboOutcomes: z.unknown().optional(),
    sectorOutcomes: z.unknown().optional(),
    factorOutcomes: z.unknown().optional(),
    signalEfficacy: z.unknown().optional(),
    sourceValueScorecard: z.unknown().optional(),
    confidenceCalibration: z.unknown().optional(),
    skippedCounterfactuals: z.unknown().optional(),
    taxContext: z.unknown().optional(),
    learnedContext: z.string().optional(),
    reflectionSummary: z.string().optional(),
    closestHistoricalAnalogs: z.string().optional(),
    ownerCoaching: z.string().optional(),
    candidatesUnderReview: z.unknown().optional(),
    topCandidates: z.unknown().optional(),
    redTeamEfficacy: z.unknown().optional(),
    parityReceipt: z
      .object({
        matches: z.boolean(),
        // ST-4678 new shape; contexts persisted BEFORE this deploy carry the
        // expectedParityHash/actualParityHash pair instead. Both sides optional so an
        // old snapshot still parses and retry/approval-time Red restores it (a required
        // missingKeys here silently dropped every pre-deploy adversary context).
        missingKeys: z.array(z.string()).optional(),
        expectedParityHash: z.string().optional(),
        actualParityHash: z.string().optional()
      })
      .strip()
      .optional(),
    evidenceManifest: z.unknown().optional(),
    reviewerFilingsPack: z.string().optional()
  })
  .strip();

/**
 * Compress a full `RedTeamReviewContext` into a bounded snapshot suitable for persisting on a
 * pending `TradeProposal` row, so manual `retryProposalRedTeam` and approval-time final-size Red
 * reviews retain Green's decision context rather than reviewing blind.
 */
export function compactAdversaryContextForPersistence(
  context: RedTeamReviewContext | undefined
): RedTeamReviewContext | undefined {
  if (!context) return undefined;
  const clampStr = (val: string | undefined, max = COMPACT_ADVERSARY_STRING_CAP): string | undefined => {
    if (typeof val !== "string" || !val) return undefined;
    return val.length > max ? val.slice(0, max) : val;
  };
  // Nested objects (portfolio, positions, limits, scans) are clamped too: every string and array
  // inside is capped, and nesting deeper than COMPACT_ADVERSARY_MAX_DEPTH is dropped, so the
  // persisted snapshot stays bounded.  Object keys are kept so schema-known fields survive.
  const clampDeep = (val: unknown, depth = 0): unknown => {
    if (typeof val === "string") return clampStr(val) ?? val;
    if (Array.isArray(val)) {
      if (depth >= COMPACT_ADVERSARY_MAX_DEPTH) return undefined;
      return val
        .slice(0, COMPACT_ADVERSARY_ARRAY_CAP)
        .map((item) => clampDeep(item, depth + 1))
        .filter((item) => item !== undefined);
    }
    if (val && typeof val === "object") {
      if (depth >= COMPACT_ADVERSARY_MAX_DEPTH) return undefined;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        const clamped = clampDeep(v, depth + 1);
        if (clamped !== undefined) out[k] = clamped;
      }
      return out;
    }
    return val;
  };
  const raw: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(context)) {
    if (value === undefined) continue;
    if (key === "closestHistoricalAnalogs" && typeof value === "string") {
      raw[key] = value ? compactAnalogBlockForPersistence(value) : undefined;
    } else if (typeof value === "string") {
      raw[key] = clampStr(value, key === "reviewerFilingsPack" ? 4_000 : COMPACT_ADVERSARY_STRING_CAP);
    } else {
      raw[key] = clampDeep(value);
    }
  }
  const parsed = PersistedAdversaryContextSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const data = parsed.data as RedTeamReviewContext;
  if (data.parityReceipt !== undefined) data.parityReceipt = normalizeParityReceipt(data.parityReceipt);
  return data;
}

/**
 * Normalize a receipt parsed from a pre-ST-4678 snapshot so consumers ALWAYS see the typed shape:
 * legacy hash-pair contexts (or receipts missing the array) get a `missingKeys` derived from the
 * stored `matches` (empty when matching; unknown key set otherwise -> the union of contract keys is
 * not claimable, so fall back to an empty array ONLY when matches was true, else all-contract-safe
 * empty with matches forced true is wrong — record the loss honestly as missing-but-unevaluated).
 */
export function normalizeParityReceipt(receipt: unknown): RedTeamContextParityReceipt | undefined {
  if (receipt == null || typeof receipt !== "object") return undefined;
  const r = receipt as { matches?: boolean; missingKeys?: string[]; expectedParityHash?: string; actualParityHash?: string };
  if (Array.isArray(r.missingKeys)) {
    return { matches: r.matches === true && r.missingKeys.length === 0, missingKeys: [...r.missingKeys] };
  }
  if (typeof r.expectedParityHash === "string" && typeof r.actualParityHash === "string") {
    // Pre-ST-4678 shape: hash equality was the old contract. Preserve its outcome; the key-set
    // was never evaluated, so report the legacy hashes as the only truth we can honestly derive.
    const agreed = r.expectedParityHash === r.actualParityHash;
    return { matches: agreed, missingKeys: agreed ? [] : ["legacy-parity-mismatch"] };
  }
  // A bare { matches: false } receipt names no dropped key yet fails the parity gate — emit the
  // honest placeholder so downstream consumers never see a failed receipt with an empty key set.
  return { matches: r.matches === true, missingKeys: r.matches === true ? [] : ["legacy-parity-mismatch"] };
}

/** Parse and validate a persisted adversaryContext snapshot with Zod `.strip()`. */
export function parsePersistedAdversaryContext(raw: unknown): RedTeamReviewContext | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const parsed = PersistedAdversaryContextSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const data = parsed.data as RedTeamReviewContext;
  if (data.parityReceipt !== undefined) {
    data.parityReceipt = normalizeParityReceipt(data.parityReceipt);
  }
  return data;
}

/** Verify Green/Red evidence pack parity via `compareGreenRedParity`. */
export function verifyRedTeamEvidenceParity(
  greenPack: EvidencePack,
  redPack: EvidencePack = greenPack
): EvidenceParityReceipt {
  return compareGreenRedParity(greenPack, redPack);
}

/**
 * ST-4678: a REAL Green/Red parity receipt.  The #5466 receipt compared the Green evidence pack
 * against a Red pack rebuilt from the SAME refs, so `matches` was always true and a dropped
 * decision-context key could never surface.  This receipt instead compares the set of documented
 * reviewer-contract keys (`RED_TEAM_REVIEW_CONTEXT_KEYS`) that are non-empty in the Green proposal
 * context against those non-empty in the context actually projected into the Red prompt, and names
 * every key Green had that Red lost.  Evidence-pack hash parity still travels via `evidenceManifest`.
 */
export interface RedTeamContextParityReceipt {
  readonly matches: boolean;
  readonly missingKeys: readonly string[];
}

/** A context value counts as present only when it is non-empty (omit-don't-send-null shape). */
function isNonEmptyContextValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value as Record<string, unknown>).length > 0;
  // Numbers and booleans are real values, not dropped keys.
  return true;
}

/**
 * Compare the Green decision-context keys present in the proposal context with the keys actually
 * projected into the Red Team prompt.  A key counts only when its value is non-empty; the universe
 * is the documented reviewer contract, so intentionally-dropped Green-only bulk (marketScan, the
 * full retrievedFinancialContext, ...) is never reported as missing.  Pure and fail-safe.
 */
export function compareRedTeamContextParity(
  greenContext: RedTeamReviewContext | Record<string, unknown>,
  redContext: RedTeamReviewContext | Record<string, unknown>
): RedTeamContextParityReceipt {
  const green = greenContext as Record<string, unknown>;
  const red = redContext as Record<string, unknown>;
  const redPresent = new Set<string>(
    RED_TEAM_REVIEW_CONTEXT_KEYS.filter((key) => isNonEmptyContextValue(red[key]))
  );
  const missingKeys = RED_TEAM_REVIEW_CONTEXT_KEYS.filter(
    (key) => isNonEmptyContextValue(green[key]) && !redPresent.has(key)
  );
  return { matches: missingKeys.length === 0, missingKeys };
}

/**
 * Project a Green `userContent` object onto the documented reviewer contract.  `undefined` values
 * are dropped so the payload keeps the same "omit, don't send null" shape the Green prompt uses.
 * Runner-up `topCandidates` (up to 8) are projected from `marketScan.topCandidates` when not
 * already present on `greenUserContent`.
 */
export function projectRedTeamReviewContext(greenUserContent: Record<string, unknown>): RedTeamReviewContext {
  const projected: Record<string, unknown> = {};
  for (const key of RED_TEAM_REVIEW_CONTEXT_KEYS) {
    const value = greenUserContent[key];
    if (value !== undefined) projected[key] = value;
  }
  if (projected.topCandidates === undefined) {
    const scan = greenUserContent.marketScan as { topCandidates?: unknown[] } | undefined;
    if (Array.isArray(scan?.topCandidates) && scan.topCandidates.length > 0) {
      projected.topCandidates = scan.topCandidates.slice(0, 8);
    }
  }
  return projected as RedTeamReviewContext;
}

/** Finalized-size facts the prompt states upfront (§3.4) — computed by the caller, which owns the
 *  sizing pipeline; this module never re-derives them. */
export interface RedTeamFinalizedSizing {
  /** Estimated notional (USD) of the finalized order the reviewer is judging. */
  estimatedNotional?: number;
  /** Whether the finalized order is dollar-routed or quantity-routed (marketable-limit). */
  sizeBasis: "notional" | "quantity";
  /** Account NAV used by deterministic sizing. */
  portfolioValue?: number;
  /** App-computed order size as a percentage of NAV; models must not redo this arithmetic. */
  estimatedPctOfNav?: number;
  /** Canonical daily opening ceiling after resolving the user's dollar/percent mode. */
  dailyOpeningCap?: {
    mode: "pct_nav" | "dollar";
    configuredValue: number;
    effectiveNotional: number;
    pctOfNav?: number;
  };
  dailyNotionalUsed?: number;
  remainingDailyNotional?: number;
}

/** True when `error` looks like an AbortSignal.timeout()-triggered abort (vs some other thrown
 *  transport error) — used to classify RedTeamDebateResult.failureKind precisely. */
function isAbortTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError" || error.name === "TimeoutError" || /abort|timed?\s*out/i.test(error.message);
}

// ── Recorded error text (ST-4692 addendum, Part W) ──────────────────────────────────────────────
// The Green and Red loops record WHY an attempt failed, not only that it did.  Everything below is
// PURE and only shapes what is recorded: no caller reads it to route, hold, fail over or choose a
// model.  Every string that came from a provider, an exception or a reply passes
// `redactProviderText`, is one line with HTML tags stripped, and is capped.  A request body, a
// prompt, a request header, a key or a key hash is never recorded.  The line, thrown-error,
// request-id and retry-after shapes are llm-errors.ts's (`redactedOneLine`, `describeThrownLlmError`,
// `safeProviderRequestId`, `safeRetryAfter`), so a Green or Red hop records them exactly as the
// transport's latency audit does.

/** Cap for a recorded error description (spec: 500 characters for an error detail). */
export const RECORDED_ERROR_DETAIL_MAX = 500;
/** Cap for a recorded reply or body snippet (spec: 300 characters). */
export const RECORDED_SNIPPET_MAX = 300;

/** One redacted line: HTML tags stripped, credentials redacted, whitespace collapsed, capped. */
export function recordedErrorText(text: unknown, max: number = RECORDED_ERROR_DETAIL_MAX): string {
  const raw = typeof text === "string" ? text : text === undefined || text === null ? "" : String(text);
  return redactedOneLine(raw, max);
}

/**
 * A thrown LLM error as one redacted line: `Name: message (cause: CODE CauseName: cause message)`.
 * The cause is what turns "fetch failed" into "fetch failed (cause: UND_ERR_CONNECT_TIMEOUT ...)".
 * Never empty: an error with nothing to say is "unknown error".
 */
export function describeThrownLlmError(error: unknown): string {
  return describeThrownLlmErrorLine(error, RECORDED_ERROR_DETAIL_MAX) || "unknown error";
}

/** The name of a thrown error, for the `errorName` field.  Letters, digits, `_`, `.` and `-` only. */
export function thrownErrorName(error: unknown): string | undefined {
  const name = error && typeof error === "object" ? (error as { name?: unknown }).name : undefined;
  if (typeof name !== "string") return undefined;
  const clean = name.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 60);
  return clean || undefined;
}

/**
 * Which timeout ended an attempt, and its bound in ms.  `llmFetchCapturing` rejects at the SOFT
 * wall with "Strategy LLM soft timeout after <ms>ms"; any other TimeoutError or AbortError is the
 * HARD cap on the request itself, max(soft, 2 x soft, 300 s), which can fire while the body is read.
 * Undefined when the error is not a timeout.
 */
export function llmTimeoutFacts(error: unknown, softTimeoutMs?: number): { timedOut: "soft" | "hard"; timeoutMs?: number } | undefined {
  if (!error || typeof error !== "object") return undefined;
  const e = error as { name?: unknown; message?: unknown };
  const message = typeof e.message === "string" ? e.message : "";
  const soft = /soft timeout after (\d+)\s*ms/i.exec(message);
  if (soft) return { timedOut: "soft", timeoutMs: Number(soft[1]) };
  if (e.name === "TimeoutError" || e.name === "AbortError") {
    const hard = typeof softTimeoutMs === "number" && softTimeoutMs > 0 ? Math.max(softTimeoutMs, softTimeoutMs * 2, 300_000) : undefined;
    return { timedOut: "hard", ...(hard !== undefined ? { timeoutMs: hard } : {}) };
  }
  return undefined;
}

/**
 * The provider request id and `retry-after` a FAILED response carried, for correlating the call
 * with the provider's own logs.  Read from the response headers (`x-request-id`, `request-id`) and
 * else the error envelope's own id (`providerRequestIdFromErrorBody`).  Both are kept only in their
 * plain shapes (`safeProviderRequestId`, `safeRetryAfter`): an id that redaction would touch, or a
 * retry-after that is neither seconds nor an HTTP date, is dropped.  Never throws: a response
 * without headers (a test double, an odd transport) simply yields nothing.
 */
export function llmFailedResponseFacts(response: unknown, rawBody?: string): { providerRequestId?: string; retryAfter?: string } {
  const headers = response && typeof response === "object" ? (response as { headers?: unknown }).headers : undefined;
  const header = (name: string): string | undefined => {
    try {
      const getter = headers && typeof headers === "object" ? (headers as { get?: unknown }).get : undefined;
      if (typeof getter !== "function") return undefined;
      const value = (getter as (key: string) => unknown).call(headers, name);
      return typeof value === "string" && value.trim() ? value.trim() : undefined;
    } catch {
      return undefined;
    }
  };
  let providerRequestId: string | undefined;
  let retryAfter: string | undefined;
  try {
    providerRequestId =
      safeProviderRequestId(header("x-request-id")) ?? safeProviderRequestId(header("request-id")) ?? providerRequestIdFromErrorBody(rawBody);
    retryAfter = safeRetryAfter(header("retry-after"));
  } catch {
    // Recording only: a fault here leaves the record without these two facts.
    providerRequestId = undefined;
    retryAfter = undefined;
  }
  return {
    ...(providerRequestId ? { providerRequestId } : {}),
    ...(retryAfter ? { retryAfter } : {})
  };
}

/**
 * What a failed HTTP response says about itself (W1, W2, W3): its status, the provider's own text
 * (`boundedProviderErrorDetail` on the raw body: redacted, at most 500 characters), the request id
 * and retry-after it sent, and `billing` when the cooldown classifier reads it as an out-of-credits
 * or payment signal.  `cause` is the same in one line.  Recording only: routing reads none of it.
 */
export function llmHttpFailureFacts(
  response: unknown,
  rawBody: string | undefined,
  model: string | undefined
): {
  httpStatus: number;
  providerDetail?: string;
  providerRequestId?: string;
  retryAfter?: string;
  billing?: true;
  cause: string;
} {
  const rawStatus = response && typeof response === "object" ? (response as { status?: unknown }).status : undefined;
  const httpStatus = typeof rawStatus === "number" ? rawStatus : 0;
  // The same bounded block every other new providerDetail field records: redacted, closed with
  // `...]` when cut, and at most 500 characters including the marker.
  const providerDetail = boundedProviderErrorDetail(rawBody ?? "", { status: httpStatus, ...(model ? { model } : {}) }) || undefined;
  const billing = classifyLlmRateOrQuotaFailure(httpStatus, rawBody ?? "") === "billing";
  return {
    httpStatus,
    ...(providerDetail ? { providerDetail } : {}),
    ...llmFailedResponseFacts(response, rawBody),
    ...(billing ? { billing: true as const } : {}),
    cause: providerDetail ?? `HTTP ${httpStatus}`
  };
}

/**
 * The first `frames` stack frames as `file:line`, file NAMES only (no directories, no function
 * names, no message text), e.g. "strategy.ts:7596 < strategy.ts:5431".  Undefined without a stack.
 */
export function stackHeadOf(error: unknown, frames = 3): string | undefined {
  const stack = error && typeof error === "object" ? (error as { stack?: unknown }).stack : undefined;
  if (typeof stack !== "string") return undefined;
  const out: string[] = [];
  for (const line of stack.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("at ")) continue;
    const match = /([^\s()/\\:]+):(\d+)(?::\d+)?\)?$/.exec(trimmed);
    if (!match) continue;
    const file = match[1].replace(/[^A-Za-z0-9._-]/g, "").slice(0, 80);
    // A frame line can be forged by a multi-line error message ("...\n at <key>:1"): a "file"
    // the redaction would touch is not a file name, so it is dropped, never recorded.
    if (!file || redactedOneLine(file, 80) !== file) continue;
    out.push(`${file}:${match[2]}`);
    if (out.length >= frames) break;
  }
  return out.length > 0 ? out.join(" < ") : undefined;
}

/** Runs whose skipped fallbacks were already recorded: run id -> "seat model" keys.  Bounded, so a
 *  long-lived process never grows it without limit (oldest run dropped first).  Pinned on
 *  `globalThis` so every copy of this module in a Next.js bundle shares one map: Green's chain
 *  (./strategy) and Red's chain record through this function for the same run, and a map per copy
 *  would write the same row twice. */
declare global {
  // eslint-disable-next-line no-var
  var __st4692FallbackSkipsRecorded: Map<string, Set<string>> | undefined;
}
const fallbackSkipsRecorded: Map<string, Set<string>> = (globalThis.__st4692FallbackSkipsRecorded ??= new Map());
const FALLBACK_SKIP_RUNS_KEPT = 200;

/**
 * W9: record a fallback the chain dropped WITHOUT calling it (no key resolves for its provider, or
 * its route is not ready), once per run per seat and model.  The Green chain is built once per run
 * but the Red chain once per review (every opening, plus the final-size re-review), so the run key
 * is what keeps this to one row.  A review outside a run (`runId` absent, or a manual retry, which
 * names the run that made the proposal) records each time.  Never throws and never changes the chain.
 */
export function recordLlmFallbackSkipped(input: {
  runId?: string;
  seat: "green" | "red";
  model: string;
  reason: "no_key" | "route_unavailable";
  step: "bull" | "red";
  userId: string;
  connectedAccountId?: string;
  oncePerRun?: boolean;
}): void {
  try {
    if (input.runId && input.oncePerRun !== false) {
      const key = `${input.seat} ${input.model}`;
      let seen = fallbackSkipsRecorded.get(input.runId);
      if (seen?.has(key)) return;
      if (!seen) {
        seen = new Set<string>();
        fallbackSkipsRecorded.set(input.runId, seen);
        while (fallbackSkipsRecorded.size > FALLBACK_SKIP_RUNS_KEPT) {
          const oldest = fallbackSkipsRecorded.keys().next().value;
          if (oldest === undefined) break;
          fallbackSkipsRecorded.delete(oldest);
        }
      }
      seen.add(key);
    }
    audit(
      "llm_fallback_skipped",
      {
        ...(input.runId ? { runId: input.runId } : {}),
        seat: input.seat,
        model: recordedErrorText(input.model, 160),
        reason: input.reason,
        step: input.step
      },
      input.userId,
      input.connectedAccountId
    );
  } catch (error) {
    // A receipt that cannot be written must not decide the chain.
    console.warn("[LLM] could not record the skipped fallback:", error);
  }
}

/**
 * Validate a parsed Red Team verdict body has the required three-way shape (§4.4). A
 * parseable-but-schema-violating response — missing verdict, non-string verdict, or ANY value
 * outside the exact three-member set (`approve_with_caution` must never read as approve) — returns
 * null and the caller fails closed (unavailable → human review), never silently approves.
 */
export function validateRedTeamVerdictShape(parsed: unknown): { verdict: RedTeamVerdict; reason: string } | null {
  if (!parsed || typeof parsed !== "object") return null;
  const candidate = parsed as { verdict?: unknown; reason?: unknown };
  if (typeof candidate.verdict !== "string") return null;
  const verdict = candidate.verdict.trim() as RedTeamVerdict;
  if (!RED_TEAM_VERDICTS.includes(verdict)) return null;
  return {
    verdict,
    reason: typeof candidate.reason === "string" && candidate.reason ? candidate.reason : "No reason provided."
  };
}

/** Soft timeout for one Red attempt — same wall clock as Green (`strategyLlmTimeoutMs`). */

/** Verdict shape the Red Team must return — strict json_schema on OpenAI-compatible transports and
 *  the forced-tool input_schema on Anthropic (both via buildLlmRequestBody). */
export const RED_TEAM_VERDICT_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "reason"],
  properties: {
    verdict: {
      enum: [...RED_TEAM_VERDICTS],
      description:
        "approve = proceed at the stated finalized size; approve-at-half = proceed at HALF the finalized size (the single allowed haircut); reject = critical flaw, do not proceed."
    },
    reason: { type: "string", description: "Your counter-argument, haircut justification, or approval reasoning." }
  }
};

/** Uniform fail-closed result helper — the review NEVER fails open (§3.7). */
function unavailable(
  reason: string,
  failureKind: NonNullable<RedTeamDebateResult["failureKind"]>,
  model?: string
): RedTeamDebateResult {
  return { rejected: false, available: false, reason, ...(model ? { model } : {}), failureKind };
}

const RED_REVIEW_ENDPOINT_FALLBACK_URL = "https://api.openai.com/v1/chat/completions";

/**
 * Why a stored Red set gave no reviewer outside a run (ST-4692 lead decision D1), in words the
 * owner can act on: the set holds only the proposer's model, or every other member is cooling down
 * or has no key.  The hold summary on the approval card quotes it.
 */
function noRedSetReviewerReason(policy: StoredSeatModelPolicy, proposerModel: string): string {
  // Owner, Dec 2, 2026: "Red Model(s)" on screen, never "model set".
  if (noRedSetReviewerKind(policy, proposerModel) === "only_proposer") {
    return `The Red Model(s) list holds only ${proposerModel}, the model that proposed this trade, and a proposer never reviews its own trade.  Add another model to the Red Model(s) under Strategy → Models.`;
  }
  return `No Red Team model is available from the Red Model(s): every model${proposerModel ? " other than the proposer" : ""} is cooling down after a provider error or has no API key.  Check the keys under Connections → API keys or add models to the Red Model(s) under Strategy → Models.`;
}

function noRedSetReviewerKind(policy: StoredSeatModelPolicy, proposerModel: string): ModelSeatUnavailableReason {
  const lines = storedSeatModelLines(policy, "red");
  if (proposerModel && lines.length > 0 && lines.every((line) => isSameModelLine(line, proposerModel))) return "only_proposer";
  return lines.length === 0 ? "no_eligible_model" : "others_unservable";
}

/** Why a review made no reviewer call at all: every reviewer it could use is on the proposer's line. */
function selfReviewRefusedReason(primary: string, proposerModel: string, skippedFallbacks: readonly string[]): string {
  const fallbacks =
    skippedFallbacks.length > 0
      ? `The fallback reviewer${skippedFallbacks.length > 1 ? "s" : ""} ${skippedFallbacks.join(", ")} ${skippedFallbacks.length > 1 ? "are" : "is"} on that line too, and no`
      : "No";
  return `The Red Team reviewer ${primary} is on the model line that proposed this trade (${proposerModel}), and a proposer never reviews its own trade.  ${fallbacks} other reviewer model is available, so this opening needs your review.`;
}

/**
 * Finding sets-runtime-9: put the reviewer whose earlier review of this proposal could not run at
 * the END of the chain when another reviewer is there, so a manual retry or an approval-time
 * re-review does not wait out the same failure first.  Compared by the member's own id (lead
 * decision D4: inside one seat's set a custom sibling is its own member), so only the reviewer
 * that failed moves.  Unchanged when there is no failed reviewer, no chain, or nothing else.
 */
function reviewerLastAfterFailure(
  model: string,
  fallbacks: string[] | undefined,
  failedReviewer: string | undefined
): { model: string; fallbacks?: string[] } {
  const unchanged = { model, ...(fallbacks ? { fallbacks } : {}) };
  const failedOwnId = failedReviewer ? ownModelId(setMemberModelId(failedReviewer)) : "";
  const isFailed = (candidate: string): boolean => failedOwnId !== "" && ownModelId(setMemberModelId(candidate)) === failedOwnId;
  if (!failedOwnId || !fallbacks || fallbacks.length === 0 || !isFailed(model)) return unchanged;
  const chain = [model, ...fallbacks];
  const reordered = [...chain.filter((candidate) => !isFailed(candidate)), ...chain.filter(isFailed)];
  const first = reordered[0];
  if (!first || first === model) return unchanged;
  return { model: first, fallbacks: reordered.slice(1) };
}

/** True when `model` resolves to an endpoint with a key for the Red seat (a probe, never a call). */
function reviewerResolvesWithKey(policy: TradingPolicy, userId: string, model: string): boolean {
  try {
    return Boolean(resolveLlmEndpoint({ ...policy, redTeamLlmModel: model }, userId, RED_REVIEW_ENDPOINT_FALLBACK_URL, "red").key);
  } catch {
    // An unavailable or unresolvable model is simply not a target.
    return false;
  }
}

/**
 * ST-4692 lead decision D16.  The budget downgrade put Red on the proposer's line; the reviewer to
 * use instead: the cheapest model on another line of the downgrade chain that starts at `before`
 * (the model Red would have served without the budget), or `before` itself when no cheaper one
 * qualifies.  Undefined when `before` is on the proposer's line too; then no budget exception
 * applies and the D1 skip decides.  The chain stays inside `cheaperModel`'s own family map, so the
 * provider whose budget triggered the downgrade is the one that serves.
 */
function budgetDowngradeExceptionTarget(
  before: string,
  proposerModel: string,
  hasKey: (model: string) => boolean
): { model: string; outcome: "retargeted" | "not_downgraded" } | undefined {
  const chain = [before];
  for (let step = 0; step < 12; step++) {
    const current = chain[chain.length - 1]!;
    const next = cheaperModel(current);
    if (!next || chain.some((seen) => isSameModelLine(seen, next))) break;
    chain.push(next);
  }
  const cheaper = chain.slice(1).filter((candidate) => !isSameModelLine(candidate, proposerModel) && hasKey(candidate));
  const cheapest = cheaper[cheaper.length - 1];
  if (cheapest) return { model: cheapest, outcome: "retargeted" };
  if (!isSameModelLine(before, proposerModel)) return { model: before, outcome: "not_downgraded" };
  return undefined;
}

/**
 * Run the single Red Team review on ONE finalized, risk-adding opening proposal.
 *
 * Callers guarantee (§3.5): exits (sell/cover) and net-risk-reducing buys/shorts NEVER reach this
 * function — it reviews only trades that increase |net exposure|, so a verdict can never block or
 * shrink a risk-reducing trade.
 */
export async function debateProposal(
  proposal: TradeProposal,
  quote: MarketQuoteSummary | undefined,
  userId: string = "local",
  /**
   * Optional pre-resolved policy to use INSTEAD OF re-reading `getPolicy(userId)`. The strategy
   * loop ALWAYS passes its run-scoped, account-resolved policy (R17) so account-scoped Red
   * model/reasoning choices and transient usage-budget downgrades reach the model resolution;
   * the getPolicy fallback exists for tests/ad-hoc callers only.
   */
  policyOverride?: TradingPolicy,
  /** R7 evidence context + §3.4 finalized-size facts from the strategy loop, plus the run id
   *  (ST-4693: stamped on a late reviewer reply's ledger row; ST-4692: on every Red usage row and
   *  audit) and the ST-4692 selection receipt. */
  review?: RedTeamReviewOptions
): Promise<RedTeamDebateResult> {
  let policy = policyOverride ?? getPolicy(userId);
  // The policy exactly as handed over, before the sentinel or a budget exception is resolved below.
  // Outside a run it IS the owner's stored policy, which the D1 pairing check reads.
  const handedPolicy = policy;
  // The account under review is the one THIS policy trades (`policy.connectedAccountId`), never
  // whichever account the console happens to have selected. Resolved once, so the venue contract,
  // the execution state and the strategy prompt below are all read off the SAME account — with two
  // accounts connected, re-resolving each of them independently let a review of account A's opening
  // be computed against account B's short capability, execution mode and custom prompt, and let the
  // answer change mid-run when the owner switched the active account.
  const accountScope = resolveRunAccountScope(userId, policy);
  const reviewAccount = accountScope.account;
  const venue = deriveVenueContract(policy, reviewAccount);
  if (proposal.side === "short" && !venue.sides.includes("short")) {
    return {
      verdict: "reject",
      rejected: true,
      available: true,
      reason: `This ${venue.brokerLabel} account cannot short.  The opening was refused without a reviewer call.`
    };
  }
  const executionState = deriveExecutionState(policy, reviewAccount);
  const basePrompt = accountScope.strategyPrompt;

  // ST-4692 lead decision D1.  The model that ACTUALLY proposed this trade (after any Green failover
  // or budget downgrade).  Independent reviewers go first unless the owner explicitly fixed both
  // seats to one line.  Only a reachable Red reviewer may serve on the proposer's line as a last
  // resort.  Legacy proposals without a proposer stamp have no identity to compare here.
  const proposerModel = typeof proposal.proposedByModel === "string" ? proposal.proposedByModel.trim() : "";
  if (isOpaqueOpenRouterModel(proposerModel)) {
    return unavailable("The Green Team router did not identify the model that proposed this trade. Independent review could not be verified; this opening needs human approval.", "not_configured");
  }
  const isProposerLine = (candidate: string | null | undefined): boolean =>
    proposerModel !== "" && typeof candidate === "string" && isSameModelLine(candidate, proposerModel);
  // Read lazily: only Red's primary on the proposer's line (or a budget downgrade that put it there)
  // needs it, so a review whose primary is on another line (today's production shape when nothing
  // fails, also with a Red fallback list that names Green's model) does no extra work.
  let pairingPolicy: StoredSeatModelPolicy | undefined;
  let pairingPolicyRead = false;
  const storedPairingPolicy = (): StoredSeatModelPolicy | undefined => {
    if (pairingPolicyRead) return pairingPolicy;
    pairingPolicyRead = true;
    if (review?.storedSeatPolicy) {
      pairingPolicy = review.storedSeatPolicy;
    } else if (review?.selection) {
      // A run handed over its run-scoped policy, where a drawn or downgraded pair would look like
      // the owner's pick: read the stored one.  Unreadable counts as "not the owner's pick", so
      // the opening is held for a human rather than reviewed by its proposer.
      try {
        pairingPolicy = getPolicy(userId, handedPolicy.connectedAccountId);
      } catch (error) {
        console.warn("[RedTeam] could not read the stored policy for the same-model check:", error);
        pairingPolicy = undefined;
      }
    } else {
      pairingPolicy = handedPolicy;
    }
    return pairingPolicy;
  };
  // Only the saved pair's actual line qualifies, never a cheaper run-scoped pair.
  const ownerPairedOnProposerLine = (): boolean => {
    if (!proposerModel) return false;
    const stored = storedPairingPolicy();
    if (!isOwnerExplicitSameModelPair(stored) ||
        isModelRotationSentinel(stored?.llmModel) || isModelRotationSentinel(stored?.redTeamLlmModel)) return false;
    const [redLine] = storedSeatModelLines(stored, "red");
    return Boolean(redLine && isSameModelLine(redLine, proposerModel));
  };

  // Rotation removes the provisional proposer line from its first-choice chain. Restore only
  // Red's own configured matching entries as a last resort, not the entire Green or catalog pool.
  // A run's budget replacement may narrow the eligible choices; don't recover a budget-skipped
  // stored member from behind it.
  let eligibleRotationForReview = review?.redEligibleForReview;
  const configuredSameLine = (): string[] => {
    if (!proposerModel || review?.redModelBeforeBudgetDowngrade) return [];
    const stored = storedPairingPolicy() ?? (review?.selection ? undefined : handedPolicy);
    const redModel = typeof stored?.redTeamLlmModel === "string" ? stored.redTeamLlmModel.trim() : "";
    if (!redModel) return [];
    const named = review?.storedRedFallbackModels ?? handedPolicy.redTeamFallbackModels;
    const hasNamed = Array.isArray(named) && named.length > 0;
    const ownerSet = isConfiguredModelSet(stored?.redTeamRotationModels);
    const entries = isModelRotationSentinel(redModel)
      ? ownerSet || !hasNamed ? eligibleRotationForReview ?? [] : []
      : [redModel];
    return [...new Set([...entries, ...(Array.isArray(named) ? named : [])]
      .filter((x): x is string => typeof x === "string" && !notAModelNamedEntryNote(x) && isProposerLine(x))
      .map((x) => x.trim()))];
  };
  const reachableSameLine = (): string | undefined =>
    configuredSameLine().find((candidate) => reviewerResolvesWithKey(policy, userId, candidate));

  // ST-4692 Red sentinel guard.  A strategy run resolves "__rotate__" to a concrete model before it
  // calls here.  Every OTHER caller (manual Red retry, the approval-time final-size re-review) hands
  // over the STORED policy, and the literal sentinel used to be sent to the provider as a model id,
  // so the review always came back unavailable.  Resolve it here instead: the reviewer already on
  // the proposal when its review ran, else a draw from the Red set that is never the proposer
  // (unless the owner paired the seats on its model), with the failover chain kept inside the
  // owner's set.  Nothing eligible fails CLOSED (held for a human); Red never borrows Green's model.
  let seatSelection: SeatSelectionRunReceipt = review?.selection ?? { mode: "single" };
  // Owner ruling 7: which reviewers of this review's chain are named fallbacks (the rest are chosen
  // models).  From the run, or from the Red set resolved below; undefined when not known.
  let chainNamedFallbacks: Set<string> | undefined = review?.namedFallbacks ? new Set(review.namedFallbacks) : undefined;
  // True when the reviewer this review starts with is a named fallback (owner ruling 7).
  let primaryIsNamedFallback = Boolean(seatSelection.startedAtNamedFallback);
  let preferredReviewFromRun: string | undefined;
  // A run preselects Red against Green's provisional pick. A different actual Green proposer
  // can make a previously excluded Red member independent. Replan in the original Red scope,
  // preferring the run's selected Red model when it still qualifies.
  const storedRedMode = review?.storedSeatPolicy?.redTeamLlmModel;
  if (proposerModel && review?.selection && !review.redModelBeforeBudgetDowngrade &&
      isModelRotationSentinel(storedRedMode) && !isProposerLine(handedPolicy.llmModel)) {
    preferredReviewFromRun = typeof policy.redTeamLlmModel === "string" && !isModelRotationSentinel(policy.redTeamLlmModel)
      ? policy.redTeamLlmModel.trim() || undefined : undefined;
    policy = {
      ...policy,
      redTeamLlmModel: storedRedMode,
      redTeamRotationModels: review.storedSeatPolicy?.redTeamRotationModels ?? [],
      redTeamFallbackModels: Array.isArray(review.storedRedFallbackModels)
        ? review.storedRedFallbackModels.filter((item): item is string => typeof item === "string")
        : policy.redTeamFallbackModels
    };
  }
  if (isModelRotationSentinel(policy.redTeamLlmModel)) {
    // Finding sets-runtime-9: a reviewer whose review of this proposal could NOT run is not
    // preferred again (a manual retry used to wait out the same timeout first); it goes last.
    const priorReviewAvailable = proposal.redTeamVerdict?.available !== false;
    const priorReviewer = proposal.reviewedByModel?.trim() || undefined;
    const preferredModel = preferredReviewFromRun ??
      (priorReviewAvailable ? priorReviewer : undefined) ?? priorReviewerForFinalSizeReview(proposal);
    const failedReviewer = (priorReviewAvailable ? undefined : priorReviewer) ?? priorUnavailableReviewerForFinalSizeReview(proposal);
    // The resolver's own receipt for why no member can review, when it gives one, with the chosen
    // models and named fallbacks that could not review (owner ruling 7).
    const unservable: { receipt?: NonNullable<SeatModelSelection["unavailable"]>; notes?: SeatRunNotes } = {};
    let resolved: Awaited<ReturnType<typeof resolveRotatingRedSeatOutsideRun>>;
    try {
      resolved = await resolveRotatingRedSeatOutsideRun({
        userId,
        policy,
        proposerModel: proposerModel && !ownerPairedOnProposerLine() ? proposerModel : undefined,
        preferredModel,
        onEligibleForReview: (pool) => { eligibleRotationForReview = pool; },
        onUnavailable: (receipt) => {
          unservable.receipt = { reason: receipt.reason, message: receipt.message };
          unservable.notes = receipt.notes;
        }
      });
    } catch (error) {
      console.error("[RedTeam] could not resolve the Red Team model set:", error);
      return unavailable("Red Team review unavailable — the Red Model(s) could not be resolved.", "provider_error");
    }
    const lastResort = !resolved ? reachableSameLine() : undefined;
    if (!resolved && lastResort) {
      policy = { ...policy, redTeamLlmModel: lastResort };
      seatSelection = {
        mode: modelSelectionModeFor(true, policy.redTeamRotationMode === "random" ? "random" : "thin-history"),
        ownerSet: isConfiguredModelSet(policy.redTeamRotationModels)
      };
    } else if (!resolved) {
      const reason = unservable.receipt?.message.trim() || noRedSetReviewerReason(policy, proposerModel);
      const setMode = modelSelectionModeFor(true, policy.redTeamRotationMode === "random" ? "random" : "thin-history");
      return {
        ...unavailable(reason, "not_configured"),
        // D1/D2: the proposal's Red receipt says why the opening was held.
        selection: {
          mode: setMode,
          ownerSet: isConfiguredModelSet(policy.redTeamRotationModels),
          unavailable: unservable.receipt ?? { reason: noRedSetReviewerKind(policy, proposerModel), message: reason },
          ...pickSeatRunNotes(unservable.notes)
        }
      };
    }
    if (resolved) {
      const ordered = reviewerLastAfterFailure(resolved.model, resolved.fallbacks, failedReviewer);
      // The curated effort belongs to the model it was computed for; a reordered primary takes its
      // own (a custom id runs at the stored effort, as in the draw).
      const reasoningEffort =
        ordered.model === resolved.model
          ? resolved.reasoningEffort
          : displaySlugFor(ordered.model)
            ? recommendedReasoningEffortForModel(ordered.model, "red")
            : undefined;
      policy = {
        ...policy,
        redTeamLlmModel: ordered.model,
        ...(ordered.fallbacks ? { redTeamFallbackModels: ordered.fallbacks } : {}),
        ...(reasoningEffort ? { redTeamReasoningEffort: reasoningEffort } : {})
      };
      seatSelection = {
        mode: resolved.seat.selectionMode,
        set: resolved.seat.set,
        ownerSet: resolved.seat.ownerSet,
        ...(resolved.seat.demotedForFailures && resolved.seat.demotedForFailures.length > 0
          ? { demotedForFailures: [...resolved.seat.demotedForFailures] }
          : {}),
        ...(resolved.seat.startedAtNamedFallback ? { startedAtNamedFallback: true as const } : {}),
        ...pickSeatRunNotes(resolved.seat.notes)
      };
      // The named part of the resolved chain: the resolver says, or (no `fallbacks`) the chain is
      // the owner's stored named list, or (an implicit whole-pool chain) there is none.
      chainNamedFallbacks = new Set(
        resolved.namedFallbacks ??
          (resolved.fallbacks
            ? []
            : (Array.isArray(policy.redTeamFallbackModels) ? policy.redTeamFallbackModels : [])
                .filter((entry): entry is string => typeof entry === "string")
                .map((entry) => entry.trim())
                .filter(Boolean))
      );
      // A retry that moved the failed reviewer last starts with the next one of the chain, which may
      // be a named fallback.
      primaryIsNamedFallback =
        Boolean(resolved.seat.startedAtNamedFallback) || (ordered.model !== resolved.model && chainNamedFallbacks.has(ordered.model));
    }
  }
  /** The seat part of the Red receipt: how the reviewer was chosen.  `ownerExplicitSameModel` is
   *  NOT copied from the seat: it is stamped only on the attempt that actually reviewed on the
   *  proposer's line under the owner's pairing (D1), which a seat-level draw cannot know. */
  const seatReceipt = (): RedSeatModelSelection => ({
    mode: seatSelection.mode,
    ...(seatSelection.set && seatSelection.set.length > 0 ? { set: [...seatSelection.set] } : {}),
    ...(typeof seatSelection.ownerSet === "boolean" ? { ownerSet: seatSelection.ownerSet } : {}),
    ...(seatSelection.demotedForFailures && seatSelection.demotedForFailures.length > 0
      ? { demotedForFailures: [...seatSelection.demotedForFailures] }
      : {}),
    // Owner, Dec 2, 2026 ("never silently ignore anything"): what the draw skipped, with why, plus
    // what this review's own chain skipped (`redChainSkips` / `redChosenSkips`, filled below).
    ...mergeSeatRunNotes(pickSeatRunNotes(seatSelection), seatRunNotes({ skippedFallbacks: redChainSkips, unservableMembers: redChosenSkips }))
  });
  // Reviewers this review's chain did not call, with why (blank or old entries, the proposer's
  // line, no key or route, a paused provider).  Filled as the chain is built; every receipt
  // returned after that carries them, also when the review served.
  const redChainSkips: ModelSkipNote[] = [];
  // ST-4692 repair (S6, web-6): a skipped reviewer that is one of the team's CHOSEN models (the
  // reviewer the review starts with, unless it is a named start, or an in-set member of the chain)
  // is recorded as a chosen model left out, never as a "fallback".
  const redChosenSkips: ModelSkipNote[] = [];
  const isChosenRedChainEntry = (candidate: string): boolean =>
    seatSelection.ownerSet === true && chainNamedFallbacks !== undefined && !chainNamedFallbacks.has(candidate);
  const noteRedSkip = (note: ModelSkipNote, chosen: boolean): void => {
    (chosen ? redChosenSkips : redChainSkips).push(note);
  };
  // ST-4692 lead decision D16: a usage-budget downgrade never makes Red review the line that
  // proposed.  When it would, Red reviews with the cheapest model on another line of the same
  // downgrade chain, or is not downgraded for this review when there is none, and a
  // usage_budget_enforced row records the exception.  Needs the caller to say what Red was before
  // the downgrade; without it such a reviewer is skipped below like any other on the proposer's line.
  const redBeforeDowngrade = review?.redModelBeforeBudgetDowngrade?.trim();
  const downgradedRed = typeof policy.redTeamLlmModel === "string" ? policy.redTeamLlmModel.trim() : "";
  // ST-4692 final review (receipts-2): the reviewer the usage budget put in place of the one this
  // review would start with (the run-level downgrade, or below the D16 move to another line); the
  // D16 "not downgraded" outcome puts the drawn reviewer back, which keeps its own label.
  let budgetSubstituteReviewer: string | undefined = redBeforeDowngrade && downgradedRed ? downgradedRed : undefined;
  if (
    redBeforeDowngrade &&
    downgradedRed &&
    !isSameModelLine(redBeforeDowngrade, downgradedRed) &&
    isProposerLine(downgradedRed) &&
    !ownerPairedOnProposerLine()
  ) {
    const policyForProbe = policy;
    const target = budgetDowngradeExceptionTarget(redBeforeDowngrade, proposerModel, (candidate) =>
      reviewerResolvesWithKey(policyForProbe, userId, candidate)
    );
    if (target) {
      try {
        audit(
          "usage_budget_enforced",
          {
            runId: review?.runId,
            userId,
            action: "red_downgrade_exception",
            outcome: target.outcome,
            reason:
              target.outcome === "retargeted"
                ? `The budget downgrade put the Red Team on ${downgradedRed}, the model line that proposed this trade.  Red reviews with ${target.model}, the cheapest model on another line.`
                : `The budget downgrade put the Red Team on ${downgradedRed}, the model line that proposed this trade, and no cheaper model on another line is available.  Red is not downgraded for this review.`,
            symbol: proposal.symbol,
            proposerModel,
            before: { redTeamLlmModel: redBeforeDowngrade },
            downgraded: { redTeamLlmModel: downgradedRed },
            after: { redTeamLlmModel: target.model }
          },
          userId,
          policy.connectedAccountId
        );
      } catch (error) {
        // The receipt must not decide the review: Red still reviews on another line.
        console.warn("[RedTeam] could not record the budget-downgrade exception:", error);
      }
      // ST-4692 repair (F5/S9): the exception is on this trade's Red receipt too, so the card
      // says why its reviewer is not the cheaper model the run summary names.
      redChainSkips.push({ model: downgradedRed, reason: BUDGET_REVIEW_NOT_USED_REASON });
      // ST-4692 repair (F3): the reviewer the review moved to is never tried a second time from
      // the remaining chain (compared by its own id, lead decision D4).
      const targetOwn = ownModelId(target.model) || target.model;
      const remainingChain = Array.isArray(policy.redTeamFallbackModels)
        ? (policy.redTeamFallbackModels as unknown[]).filter(
            (entry) => typeof entry !== "string" || (ownModelId(entry.trim()) || entry.trim()) !== targetOwn
          )
        : policy.redTeamFallbackModels;
      policy = { ...policy, redTeamLlmModel: target.model, ...(Array.isArray(remainingChain) ? { redTeamFallbackModels: remainingChain as string[] } : {}) };
      budgetSubstituteReviewer = target.outcome === "retargeted" ? target.model : undefined;
    }
  }
  // receipts-2: what the reviewer this review starts with is.  A chosen model, or the named
  // fallback Red started at (owner ruling 7); a budget substitute by membership in the owner's
  // STORED lists, and undefined when it is in neither (then the receipt leaves `servedFrom` out and
  // a skip of it is recorded as the budget's model, never as one of the team's own).
  const storedRedSeat = review?.storedSeatPolicy;
  const primaryServedFrom: ModelServedFrom | undefined = budgetSubstituteReviewer
    ? budgetSubstituteServedFrom({
        model: budgetSubstituteReviewer,
        chosen: seatSelection.mode === "single" ? [storedRedSeat?.redTeamLlmModel] : storedRedSeat?.redTeamRotationModels,
        named: review?.storedRedFallbackModels
      })
    : primaryIsNamedFallback
      ? "named-fallback"
      : "chosen";
  const primaryIsBudgetModel = Boolean(budgetSubstituteReviewer) && primaryServedFrom === undefined;
  /** Record a skip of the reviewer this review starts with, filed by what it is (receipts-2). */
  const notePrimarySkip = (model: string, reason: string): void => {
    if (primaryIsBudgetModel) redChainSkips.push({ model, reason: budgetModelNotUsedReason(reason) });
    else noteRedSkip({ model, reason }, primaryServedFrom === "chosen");
  };

  // In-run rotation can hand over an empty Red choice when all candidates are the proposer.
  // The stored Red config, not the Green config, is the authority for any last resort.
  if (!policy.redTeamLlmModel?.trim() && review?.selection?.unavailable) {
    const lastResort = reachableSameLine();
    if (lastResort) {
      policy = { ...policy, redTeamLlmModel: lastResort };
      const { unavailable: _unavailable, ...availableSelection } = seatSelection;
      seatSelection = availableSelection;
    }
  }
  const { url, key: llmKey, model, provider, keySource, keyRef, transport } = resolveLlmEndpoint(
    policy,
    userId,
    "https://api.openai.com/v1/chat/completions",
    "red"
  );

  // NO MODEL DEFAULTS: an unchosen Red model resolves to "" — fail closed, never guess a model.
  if (!model) {
    // A run whose Red set had no reviewer for this run hands over "" with the reason (D1/D2: only
    // the proposer's model, or no member can be served).  Hold with that sentence, not "not chosen".
    const seatUnavailable = review?.selection?.unavailable;
    if (seatUnavailable?.message?.trim()) {
      return {
        ...unavailable(seatUnavailable.message.trim(), "not_configured"),
        selection: { ...seatReceipt(), unavailable: { reason: seatUnavailable.reason, message: seatUnavailable.message.trim() } }
      };
    }
    return unavailable(
      "Red Team reviewer model is not chosen — select it under Strategy → Models.",
      "not_configured"
    );
  }
  // D1: the primary reviewer is compared with the proposer on every path.  The 2026-09-25 round
  // left an owner-chosen primary alone; that let a Green failover, a Green draw or a budget
  // downgrade land the proposer on Red's primary and review its own opening.  A skipped primary
  // hands the review to the chain; its missing key does not matter then.
  const primaryConfigured = (typeof policy.redTeamLlmModel === "string" ? policy.redTeamLlmModel.trim() : "") || model;
  const primaryOnProposerLine = isProposerLine(model) || isProposerLine(primaryConfigured);
  const primaryOwnerPaired = isProposerLine(primaryConfigured) && isProposerLine(model) &&
    !primaryIsNamedFallback && ownerPairedOnProposerLine();
  const skipPrimary = primaryOnProposerLine && !primaryOwnerPaired;
  if (skipPrimary) {
    console.warn(`[RedTeam] skipping primary reviewer ${model}: it is on the model line that proposed this trade (${proposerModel}).`);
    // web-6: the reviewer the review starts with is the team's chosen model (unless it is a named
    // start), so it is recorded as a chosen model left out, not as a skipped fallback.  receipts-2:
    // a budget substitute is filed by what it is.
    notePrimarySkip(primaryConfigured, NAMED_FALLBACK_SKIP_REASONS.proposerLine);
  }
  const lastResortChoices = configuredSameLine();
  const missingPrimaryKeyWithLastResort = !skipPrimary && !llmKey && Boolean(reachableSameLine());
  if (!skipPrimary && !llmKey && !missingPrimaryKeyWithLastResort) {
    // ST-4692 repair (S8): a chosen reviewer with no key holds the opening before the named
    // fallbacks are tried (today's behaviour for one chosen model; whether ruling 7's "start at the
    // named fallbacks" extends to it is the lead's call).  The hold says so and the receipt lists
    // every named fallback left untried, never silently.
    const untried = (Array.isArray(policy.redTeamFallbackModels) ? (policy.redTeamFallbackModels as unknown[]) : [])
      .map((entry) => notAModelNamedEntryNote(entry) ?? { model: String(entry).trim(), reason: RED_FALLBACK_NOT_TRIED_NO_KEY_REASON });
    for (const note of untried) redChainSkips.push(note);
    const tryable = untried.filter((note) => note.reason === RED_FALLBACK_NOT_TRIED_NO_KEY_REASON).map((note) => note.model);
    return {
      ...unavailable(
        `No API key resolves for the Red Team reviewer's provider (${provider}) — add one under Connections → API keys.${
          tryable.length > 0 ? `${HOLD_SENTENCE_GAP}The fallback models are not tried when the chosen reviewer has no key: ${tryable.join(", ")}.` : ""
        }`,
        "not_configured",
        model
      ),
      selection: seatReceipt()
    };
  }
  if (proposal.side !== "buy" && proposal.side !== "short") {
    // Structural guard for §3.5 — exits must never be reviewable. Callers already filter; refuse
    // loudly rather than critique a risk-reducing trade.
    return unavailable(
      `Red Team review refused: ${proposal.side} is not a risk-adding opening (exits are exempt by design).`,
      "not_configured",
      skipPrimary ? undefined : model
    );
  }

  const systemPrompt = buildRedTeamReviewSystem({
    side: proposal.side,
    symbol: proposal.symbol,
    optionsOrders: venue.optionsOrders
  });
  const executionMode = llmExecutionMode(executionState) ?? "no-account";
  const resolvedContext: RedTeamReviewContext = { ...(review?.context ?? {}) };
  if (resolvedContext.redTeamEfficacy === undefined) {
    try {
      const eff = getRedTeamEfficacy(userId, { connectedAccountId: policy.connectedAccountId, limit: 10 });
      if (eff.totalVetoes > 0) {
        resolvedContext.redTeamEfficacy = {
          totalVetoes: eff.totalVetoes,
          maturedVetoes: eff.maturedVetoes,
          vetoValueAddRate: eff.vetoValueAddRate,
          survivorRiskHitRate: eff.survivorRiskHitRate,
          avgReturnPct: eff.avgReturnPct,
          verdict: eff.verdict,
          coverage: eff.coverage
        };
      }
    } catch {
      // Best-effort advisory telemetry — never fail the review if DB efficacy lookup is unavailable.
    }
  }
  // The persisted adversaryContext rides on the proposal row, but the review already receives it
  // as `context`, so leave it out of the proposal copy instead of serializing it twice.
  const proposalForPrompt: TradeProposal = { ...proposal };
  delete proposalForPrompt.adversaryContext;
  // ST-4692: the selection receipt (mode, the set's slugs, attempt) is bookkeeping, not evidence.
  // Left in, it would add up to 40 model ids to every review prompt and change what Red reads.
  delete proposalForPrompt.modelSelection;
  const userContent = JSON.stringify({
    // The FINALIZED proposal — deterministic sizing and opening enrichment already ran (§3.2).
    proposal: proposalForPrompt,
    finalizedSizing: review?.sizing,
    quote,
    policy: {
      executionMode,
      executionModeClarification: llmModeClarification(executionState),
      strategyAuthority: policy.strategyAuthority,
      holdingHorizon: policy.holdingHorizon,
      maxOrderNotional: policy.maxOrderNotional,
      maxDailyNotional: policy.maxDailyNotional,
      maxDailyPctOfNav: policy.maxDailyPctOfNav,
      scoringWeights: policy.scoringWeights
    },
    ...resolvedContext,
    strategyPrompt: basePrompt
  });

  // The effort each attempt's request is built with, kept on the attempt so the usage row and the
  // proposal stamp record what actually ran (ST-4692).
  const primaryReasoningEffort = interactiveStrategyReasoningEffort(model, resolveReviewerReasoningEffort(policy));
  const body = buildLlmRequestBody(
    { provider, transport },
    {
      model,
      systemPrompt,
      userContent,
      // STRICT structured output everywhere it's supported (§4.2): json_schema on OpenAI/xAI/
      // Gemini/Mistral, json_object on DeepSeek (which rejects strict schemas), forced tool on
      // Anthropic — all decided inside buildLlmRequestBody from provider/transport.
      schema: { name: "red_team_verdict", schema: RED_TEAM_VERDICT_SCHEMA, description: "The Red Team's three-way verdict on the finalized trade." },
      maxOutputTokens: LLM_OUTPUT_TOKEN_CAPS.adversaryReview,
      // The reviewer's OWN per-team effort (redTeamReasoningEffort, falling back to the
      // proposer's legacy llmReasoningEffort until explicitly set — resolveReviewerReasoningEffort
      // owns that fallback). Same interactive-reasoning clamp as the Green proposal step, so a
      // stored gpt-5.5/high config can't send high reasoning on the review call and hit the
      // run-lock timeout. Under rotation the run-scoped policy already carries the rotated
      // model's recommended effort (src/lib/model-rotation.ts).
      reasoningEffort: primaryReasoningEffort,
      // Per-role sampling: non-zero adversary temperature so a re-run can surface a different
      // objection rather than always the identical (or absent) one. Ignored by reasoning models.
      temperature: LLM_REQUEST_DEFAULTS.adversaryTemperature,
      userId,
      keyRef,
      service: "strategy",
      feature: "red-team"
    }
  );

  const primaryAttempt = {
    url,
    provider,
    model,
    transport,
    key: llmKey,
    keySource,
    keyRef,
    body,
    reasoningEffort: primaryReasoningEffort,
    // D1 receipt: this reviewer is on the proposer's line because the owner paired the seats there.
    ownerExplicitSameModel: primaryOwnerPaired ? (true as const) : undefined,
    sameModelFallback: (skipPrimary && lastResortChoices.some((candidate) => isSameModelLine(candidate, primaryConfigured))
      ? true : undefined) as true | undefined,
    // Owner ruling 7: a chosen model, or a named fallback (the one Red started at because no
    // chosen model could review, or a named entry the chain was reordered to start with).
    // receipts-2: a usage-budget substitute by what it is, or nothing when it is neither.
    servedFrom: primaryServedFrom,
    // ST-4692 repair (S6): the reviewer as the owner configured it, for receipt notes (the
    // `model` above is the wire id, e.g. an OpenRouter slug, which would not merge with them).
    configuredModel: primaryConfigured
  };
  const redAttempts: Array<typeof primaryAttempt> = skipPrimary || !llmKey ? [] : [primaryAttempt];
  const sharedAttempts: Array<typeof primaryAttempt> = primaryAttempt.sameModelFallback && llmKey ? [primaryAttempt] : [];
  // Keep matching configured candidates behind every independent attempt.
  const skippedSelfReviewers: string[] = [];
  // Fallbacks on another line that could not be used (no key, route not ready): the receipt says
  // "others unservable" rather than "only the proposer" when the review is held.
  let unservableFallbacks = 0;
  // W9: such a fallback used to be dropped with no record.  One `llm_fallback_skipped` row per run
  // per model (a manual retry, which names the proposal's run, records each time).
  const recordRedFallbackSkipped = (fallbackModel: string, reason: "no_key" | "route_unavailable"): void =>
    recordLlmFallbackSkipped({
      ...(review?.runId ? { runId: review.runId } : {}),
      seat: "red",
      model: fallbackModel,
      reason,
      step: "red",
      userId,
      connectedAccountId: policy.connectedAccountId,
      oncePerRun: !review?.manualRetry
    });
  const usingCodeCliPrimary = !skipPrimary && url.startsWith("code-cli://");
  const configuredChain = Array.isArray(policy.redTeamFallbackModels) ? policy.redTeamFallbackModels : [];
  // Repeated named entries are intentional retries. Only avoid adding a recovered candidate
  // that is already in this chain; shared attempts still have their own one-attempt guard.
  const fallbackModelList = usingCodeCliPrimary ? [] : [
    ...configuredChain,
    ...lastResortChoices.filter((candidate) =>
      (!primaryOnProposerLine || !isSameModelLine(candidate, primaryConfigured)) &&
      !configuredChain.some((entry) => typeof entry === "string" && entry.trim() === candidate)
    )
  ];
  if (usingCodeCliPrimary && Array.isArray(policy.redTeamFallbackModels)) {
    // A Code CLI reviewer runs without a failover chain; say so for every fallback left unused.
    for (const entry of policy.redTeamFallbackModels as unknown[]) {
      const notAModel = notAModelNamedEntryNote(entry);
      if (notAModel) redChainSkips.push(notAModel);
      else noteRedSkip({ model: String(entry).trim(), reason: "not used after a Code CLI model" }, isChosenRedChainEntry(String(entry).trim()));
    }
  }
  for (const rawFallbackModel of fallbackModelList as unknown[]) {
    // A blank or non-text entry and the sentinel (a seat value) are not models: never sent to a
    // provider, and recorded on the receipt (owner, Dec 2, 2026: "never silently ignore anything").
    const notAModel = notAModelNamedEntryNote(rawFallbackModel);
    if (notAModel) {
      redChainSkips.push(notAModel);
      continue;
    }
    const fallbackModel = (rawFallbackModel as string).trim();
    let ep: ReturnType<typeof resolveLlmEndpoint>;
    try {
      ep = resolveLlmEndpoint({ ...policy, redTeamLlmModel: fallbackModel }, userId, "https://api.openai.com/v1/chat/completions", "red");
    } catch (error) {
      // An unavailable model (Code CLI route not ready, or a Code CLI-only model off that route)
      // is skipped like a model with no credential.  Any other error still propagates.
      if (!isUnavailableModelResolutionError(error)) throw error;
      console.warn(`[RedTeam] skipping unavailable fallback reviewer ${fallbackModel}`);
      unservableFallbacks += 1;
      recordRedFallbackSkipped(fallbackModel, "route_unavailable");
      noteRedSkip({ model: fallbackModel, reason: NAMED_FALLBACK_SKIP_REASONS.route }, isChosenRedChainEntry(fallbackModel));
      continue;
    }
    const shared = isProposerLine(fallbackModel) || isProposerLine(ep.model);
    if (shared && (review?.redModelBeforeBudgetDowngrade || sharedAttempts.length > 0 || primaryOwnerPaired)) {
      skippedSelfReviewers.push(fallbackModel);
      noteRedSkip({ model: fallbackModel, reason: NAMED_FALLBACK_SKIP_REASONS.proposerLine }, isChosenRedChainEntry(fallbackModel));
      continue;
    }
    if (!ep.key) {
      // No credential for this provider's model — skip it rather than fail.
      unservableFallbacks += 1;
      recordRedFallbackSkipped(fallbackModel, "no_key");
      noteRedSkip({ model: fallbackModel, reason: NAMED_FALLBACK_SKIP_REASONS.noKey }, isChosenRedChainEntry(fallbackModel));
      continue;
    }
    const fallbackReasoningEffort = interactiveStrategyReasoningEffort(ep.model, resolveReviewerReasoningEffort(policy));
    (shared ? sharedAttempts : redAttempts).push({
      url: ep.url,
      provider: ep.provider,
      model: ep.model,
      transport: ep.transport,
      key: ep.key,
      keySource: ep.keySource,
      keyRef: ep.keyRef,
      reasoningEffort: fallbackReasoningEffort,
      body: buildLlmRequestBody(
        { provider: ep.provider, transport: ep.transport },
        {
          model: ep.model,
          systemPrompt,
          userContent,
          schema: { name: "red_team_verdict", schema: RED_TEAM_VERDICT_SCHEMA, description: "The Red Team's three-way verdict on the finalized trade." },
          maxOutputTokens: LLM_OUTPUT_TOKEN_CAPS.adversaryReview,
          reasoningEffort: fallbackReasoningEffort,
          temperature: LLM_REQUEST_DEFAULTS.adversaryTemperature,
          userId,
          keyRef: ep.keyRef,
          service: "strategy",
          feature: "red-team"
        }
      ),
      // Owner ruling 7: one of the chosen models, or a named fallback; unknown when the caller did
      // not say which entries are named (then the receipt leaves `servedFrom` out).
      servedFrom: chainNamedFallbacks ? (chainNamedFallbacks.has(fallbackModel) ? "named-fallback" : "chosen") : undefined,
      configuredModel: fallbackModel,
      ownerExplicitSameModel: undefined,
      sameModelFallback: shared ? true : undefined
    });
  }

  const redRunId = review?.runId;
  const lateReplyAttribution = redLateReplyAttribution(review);
  const reviewAccountId = policy.connectedAccountId;
  /**
   * A durable receipt that a reviewer was passed over as the proposer (D1).  Written once, at the
   * end of the review, whenever ANY reviewer was skipped as the proposer: the primary, or a
   * fallback.  CHANGED (owner, Dec 2, 2026: "never silently ignore anything for every single part
   * of the app"): a skipped FALLBACK of a review its primary answered used to stay a console
   * warning only (red-review-v4); it is now on the audit and on the Red receipt
   * (`skippedFallbacks`) as well.  `movedPastPrimary` is kept for the audit row.
   */
  let selfReviewSkipsRecorded = false;
  const recordSelfReviewSkips = (movedPastPrimary: boolean): void => {
    if (selfReviewSkipsRecorded) return;
    selfReviewSkipsRecorded = true;
    if (!skipPrimary && skippedSelfReviewers.length === 0) return;
    try {
      audit(
        "red_team_self_review_skipped",
        {
          runId: redRunId,
          step: "red",
          symbol: proposal.symbol,
          side: proposal.side,
          proposerModel,
          primarySkipped: skipPrimary,
          // False when the primary answered, so the skipped fallback was never reached.
          reviewMovedPastPrimary: movedPastPrimary,
          skipped: [...(skipPrimary ? [model] : []), ...skippedSelfReviewers]
        },
        userId,
        reviewAccountId
      );
    } catch (error) {
      console.warn("[RedTeam] could not record the skipped self-review:", error);
    }
  };
  // A candidate left untried at the attempt limit is not an unavailable candidate.
  // Preserve the existing attempt cap without turning exhaustion into self-review.
  const savedRed = storedPairingPolicy();
  const savedNamedFallbacks = review?.storedRedFallbackModels ?? handedPolicy.redTeamFallbackModels;
  const wholePoolWithoutNamed = isModelRotationSentinel(savedRed?.redTeamLlmModel) &&
    !isConfiguredModelSet(savedRed?.redTeamRotationModels) &&
    (!Array.isArray(savedNamedFallbacks) || savedNamedFallbacks.length === 0);
  const wholePoolIndependentLeftUntried = sharedAttempts.length > 0 && wholePoolWithoutNamed &&
    (eligibleRotationForReview ?? []).some((candidate) =>
      !isProposerLine(candidate) &&
      !redAttempts.some((attempt) => isSameModelLine(attempt.configuredModel, candidate)) &&
      reviewerResolvesWithKey(policy, userId, candidate)
    );
  const independentLeftUntried = wholePoolIndependentLeftUntried || (seatSelection.unservableMembers ?? []).some((note) =>
    note.reason === IN_SET_FAILOVER_LIMIT_REASON && !isProposerLine(note.model) &&
    reviewerResolvesWithKey(policy, userId, note.model)
  );
  if (independentLeftUntried) {
    for (const candidate of sharedAttempts) {
      noteRedSkip({ model: candidate.configuredModel, reason: "independent reviewer left untried at the attempt limit" },
        isChosenRedChainEntry(candidate.configuredModel));
    }
    sharedAttempts.length = 0;
  }
  if (redAttempts.length === 0 && sharedAttempts.length === 0) {
    recordSelfReviewSkips(true);
    // D1: the only reviewers this review could use are on the proposer's line (or have no key).
    // Unavailable, so every caller holds the opening for a human; no reviewer call is made.
    const reason = independentLeftUntried
      ? "Red Team left an independent reviewer untried at the attempt limit. Human approval is required."
      : selfReviewRefusedReason(model, proposerModel, skippedSelfReviewers);
    return {
      ...unavailable(reason, "not_configured"),
      selection: {
        ...seatReceipt(),
        unavailable: { reason: unservableFallbacks > 0 ? "others_unservable" : "only_proposer", message: reason }
      }
    };
  }

  // Cross-run cooldown planning (handoff 6b.4): rate/quota-cooled lanes are skipped (audited);
  // when EVERY lane is cooling the full chain still runs, least-recently-failed first — so the
  // fail-closed / unavailable outcomes below are decided by exactly the same code as before, the
  // cooldown only avoids pointless retries. Kill switch: LLM_PROVIDER_COOLDOWN_DISABLED=1.
  const plannedIndependentAttempts = planLlmProviderAttempts(redAttempts, {
    step: "red",
    ...(redRunId ? { runId: redRunId } : {}),
    userId,
    connectedAccountId: policy.connectedAccountId
  });
  // Cooldown can reorder independent candidates, never move a same-line reviewer ahead of them.
  const plannedRedAttempts = [...plannedIndependentAttempts, ...sharedAttempts];
  // A reviewer left out because its provider is paused after a rate or quota error is on the
  // receipt too (the planner audits each skip).
  for (const attempt of redAttempts) {
    if (plannedRedAttempts.includes(attempt)) continue;
    // S6: named by its configured id (as every other note is), and filed as a chosen model or a
    // fallback by what it is.
    if (attempt === primaryAttempt) {
      notePrimarySkip(attempt.configuredModel, "provider paused after a rate or quota error");
      continue;
    }
    noteRedSkip({ model: attempt.configuredModel, reason: "provider paused after a rate or quota error" }, isChosenRedChainEntry(attempt.configuredModel));
  }
  // The trace names the first reviewer actually called (the primary may have been skipped by D1).
  const firstAttempt = plannedRedAttempts[0] ?? redAttempts[0]!;

  const { model: canonicalModel } = remapOpenRouterTelemetry(firstAttempt.provider, firstAttempt.model);
  let finalModel = canonicalModel;
  // Every reviewer model this review actually called, in order — named in the fail-closed reason
  // when more than one was tried (and any fallback skipped as the proposer), so an operator can see
  // the failover ran instead of reading only the last error (review round 2026-09-25).
  const triedModels: string[] = [];
  // ST-4692 selection receipt of the LAST attempt made (the one that served, or the last one that
  // failed): how the reviewer was chosen, its effort, its place in the chain and what handed off
  // to it.  Returned on every result from here on and stamped on the proposal.
  let attemptSelection: RedSeatModelSelection | undefined;
  // W2: the attempt that ended the review and what is known about its failure.  Reset at the start
  // of every attempt, so it always describes the LAST attempt; the catch-all below reads it after
  // the per-attempt locals are gone.  Recording only.
  let lastAttemptModel: string | undefined;
  let lastAttemptProvider: string | undefined;
  let lastAttemptSoftTimeoutMs: number | undefined;
  let lastFailure: Omit<RedTeamFailureDiagnostics, "triedModels" | "model" | "provider"> = {};
  // Owner ruling 7: the kind of the last reviewer called (chosen model or named fallback).
  let lastAttemptServedFrom: ModelServedFrom | undefined;
  const withAttemptReceipt = (result: RedTeamDebateResult): RedTeamDebateResult => {
    // `servedFrom` only when a reviewer actually served, and only for a Red seat drawing from
    // models (a single-model seat keeps today's receipt).
    const servedFrom = result.available && seatSelection.mode !== "single" ? lastAttemptServedFrom : undefined;
    const debate: RedTeamDebateResult = attemptSelection
      ? { ...result, selection: { ...attemptSelection, ...pickSeatRunNotes(seatReceipt()), ...(servedFrom ? { servedFrom } : {}) } }
      : result;
    // Past the primary: the review ended unavailable, or a reviewer other than the configured
    // primary answered (a failover, or a primary passed over for its cooldown).
    recordSelfReviewSkips(!debate.available || triedModels.length > 1 || triedModels[0] !== primaryAttempt.model);
    if (debate.available) return debate;
    const diagnostics: RedTeamFailureDiagnostics = {
      ...(triedModels.length > 0 ? { triedModels: triedModels.map((tried) => recordedErrorText(tried, 160)) } : {}),
      ...(lastAttemptModel ? { model: recordedErrorText(lastAttemptModel, 160) } : {}),
      ...(lastAttemptProvider ? { provider: recordedErrorText(lastAttemptProvider, 60) } : {}),
      ...lastFailure,
      ...(debate.diagnostics ?? {})
    };
    if (!diagnostics.cause) diagnostics.cause = recordedErrorText(debate.reason);
    debate.diagnostics = diagnostics;
    const notes: string[] = [];
    if (triedModels.length > 1) notes.push(`Tried ${triedModels.length} reviewer models: ${triedModels.join(", ")}.`);
    if (skipPrimary && !triedModels.some((tried) => isSameModelLine(tried, model))) notes.push(`Skipped the primary reviewer ${model} because it proposed this trade.`);
    if (skippedSelfReviewers.length > 0) {
      notes.push(`Skipped fallback reviewer ${skippedSelfReviewers.join(", ")} because it proposed this trade.`);
    }
    if (notes.length === 0) return debate;
    const base = debate.reason.trimEnd();
    const separator = /[.!?]$/.test(base) ? "  " : ".  ";
    return { ...debate, reason: `${base}${separator}${notes.join("  ")}` };
  };
  /** One ledger row per billed reply (ST-4692 lead decision D8): written once the reply has been
   *  judged, "success" only for a usable verdict, "error" for a 200 with no usable content.  The
   *  provider billed either one, so the cost stays on the row. */
  const recordRedUsage = (
    attempt: (typeof redAttempts)[number],
    payload: unknown,
    attemptIndex: number,
    latencyMs: number,
    status: "success" | "error"
  ): void => {
    recordLlmUsage({
      userId,
      provider: attempt.provider,
      model: attempt.model,
      context: "red-team",
      keySource: attempt.keySource,
      keyRef: attempt.keyRef,
      // Per-account usage attribution (PR #1030 coordination): the resolved run policy is
      // account-scoped, so the review's spend lands on the account it reviewed for.
      connectedAccountId: reviewAccountId,
      ...(payload !== undefined ? { providerRequestId: providerRequestIdFromPayload(attempt.provider, payload) } : {}),
      // ST-4692 decision join: the run, the seat, how the reviewer was chosen, the effort it ran
      // at, which attempt of the chain this was, and how long the call took.
      runId: redRunId,
      seat: "red",
      selectionMode: seatSelection.mode,
      reasoningEffort: attempt.reasoningEffort,
      attemptIndex,
      latencyMs,
      status,
      ...(payload !== undefined ? extractLlmUsage(payload) : {})
    });
  };
  // One durable row per Red hop (ST-4692), mirroring Green's `strategy_llm_failover`.  Red hops
  // used to be console warnings only, so a served-by-fallback review left no record.
  // W1: an HTTP hop also carries the provider's own text (`providerDetail`, as Green's does), the
  // request id and retry-after it sent, and `billing`; a thrown hop carries `errorMessage` and
  // which timeout fired.  All redacted and capped.
  const auditRedFailover = (
    from: { model: string; provider: string },
    to: { model: string; provider: string },
    why:
      | ({ httpStatus: number } & Pick<RedTeamFailureDiagnostics, "providerDetail" | "providerRequestId" | "retryAfter" | "billing">)
      | ({ reason: string } & Pick<RedTeamFailureDiagnostics, "errorMessage" | "timedOut">)
  ): void => {
    try {
      audit(
        "red_team_llm_failover",
        { runId: redRunId, step: "red", fromModel: from.model, fromProvider: from.provider, ...why, toModel: to.model, toProvider: to.provider },
        userId,
        reviewAccountId
      );
    } catch (error) {
      // A receipt that cannot be written must not decide the review: the hop still happens.
      console.warn("[RedTeam] could not record the failover audit:", error);
    }
  };

  try {
    const traced = await withLlmGeneration(
      {
        name: "trading.red-team.review",
        model: canonicalModel,
        userId,
        connectedAccountId: policy.connectedAccountId,
        input: summarizeOpenAiRequest(firstAttempt.body),
        metadata: {
          endpoint: firstAttempt.url,
          transport: firstAttempt.transport,
          symbol: proposal.symbol,
          side: proposal.side,
          executionMode,
          promptVersion: STRATEGY_PROMPT_VERSION
        },
        tags: ["red-team", "proposal-review"],
        output: (result) => ({
          ...summarizeOpenAiResponseText(result.text),
          verdict: result.debate.verdict ?? "unavailable",
          rejected: result.debate.rejected,
          reasonChars: result.debate.reason.length
        })
      },
      async (): Promise<{ text: string | undefined; debate: RedTeamDebateResult }> => {
        let lastError: unknown;
        for (let i = 0; i < plannedRedAttempts.length; i++) {
          const attempt = plannedRedAttempts[i];
          const isLast = i === plannedRedAttempts.length - 1;
          const next = plannedRedAttempts[i + 1];
          const { model: attemptCanonicalModel } = remapOpenRouterTelemetry(attempt.provider, attempt.model);
          finalModel = attemptCanonicalModel;
          triedModels.push(attempt.model);
          lastAttemptModel = attempt.model;
          lastAttemptProvider = attempt.provider;
          lastAttemptSoftTimeoutMs = undefined;
          lastFailure = {};
          lastAttemptServedFrom = attempt.servedFrom;
          const previous = i > 0 ? plannedRedAttempts[i - 1] : undefined;
          const failoverFrom = previous ? remapOpenRouterTelemetry(previous.provider, previous.model).model : undefined;
          attemptSelection = {
            ...seatReceipt(),
            ...(attempt.reasoningEffort ? { effort: attempt.reasoningEffort } : {}),
            ...(failoverFrom && failoverFrom !== attemptCanonicalModel ? { failoverFrom } : {}),
            attempt: triedModels.length,
            ...(attempt.ownerExplicitSameModel ? { ownerExplicitSameModel: true as const } : {}),
            ...(attempt.sameModelFallback ? { sameModelFallback: true as const } : {})
          };
          const attemptIndex = triedModels.length;
          // ST-4692 lead decision D5: one failed attempt is one step of this member's failure
          // streak, whichever exit it takes; a usable verdict clears the streak.
          let attemptFailureNoted = false;
          const noteAttemptFailure = (): void => {
            if (attemptFailureNoted) return;
            attemptFailureNoted = true;
            noteRotationMemberFailure({ userId, seat: "red", model: attempt.model });
          };
          // D8: the usage row of a billed reply, written once at whichever exit judges the reply.
          let writeAttemptUsage: ((status: "success" | "error") => void) | undefined;

          // D8 (finding class-stats-4): this attempt's latency comes from a timer the review owns,
          // from just before the request to after the body has been read.  llmFetchCapturing's
          // own duration ends at the response headers unless an observability wrapper happens to
          // read the body first, so it is left to the latency audit.
          const attemptStartedAtMs = Date.now();
          try {
            // Fast fallback to secondary models (§4.3): 1 attempt total per provider model, fresh
            // per-attempt timeout signal so a hung provider can't wedge the per-user run lock.
            const redSoftTimeoutMs = strategyLlmTimeoutMs(attempt.model, resolveReviewerReasoningEffort(policy));
            lastAttemptSoftTimeoutMs = redSoftTimeoutMs;
            const response = await llmFetchCapturing(
              attempt.url,
              {
                method: "POST",
                headers: llmAuthHeaders({ provider: attempt.provider, key: attempt.key }),
                body: JSON.stringify(attempt.body)
              },
              {
                softTimeoutMs: redSoftTimeoutMs,
                // Red Team used to pass NO onOutcome, so a reviewer that answered after the soft
                // timeout produced neither an audit nor a ledger row — the provider billed a full
                // reasoning completion that no surface in the app could see.  Reviewer seats are
                // frequently the frontier (expensive) models, so this was the costliest blind
                // spot of the class.  See src/lib/llm-late-usage.ts.
                onOutcome: (o) => {
                  void recordLlmCallOutcome(o, {
                    // Red latency audits and late rows carry the run (ST-4693: a late reply is
                    // charged to the run that made the call) and the seat (ST-4692).  A manual
                    // retry's late reply is spend outside any run (V1): no run id, own context.
                    ...lateReplyAttribution,
                    seat: "red",
                    userId,
                    step: "red",
                    provider: attempt.provider,
                    model: attempt.model,
                    softTimeoutMs: redSoftTimeoutMs,
                    connectedAccountId: reviewAccountId,
                    keySource: attempt.keySource,
                    keyRef: attempt.keyRef
                  });
                }
              }
            );

            if (!response.ok) {
              // Raw body captured BEFORE humanizing: cooldown classification must see the raw
              // provider error (the humanized string says "billing" for every 429).
              const rawDetail = await response.text().catch(() => "");
              recordLlmProviderFailure({
                provider: attempt.provider,
                keySource: attempt.keySource,
                status: response.status,
                detail: rawDetail,
                model: attempt.model,
                step: "red",
                ...(redRunId ? { runId: redRunId } : {}),
                userId,
                connectedAccountId: policy.connectedAccountId
              });
              // Same bounded per-slug cooldown the Green lane sets — see the note there.  A 403
              // ("doesn't have access to this model or region") is just as permanent for this
              // key/region as a 404, so it cools the slug the same way (2026-09-24 fix); a 429
              // rate limit is NOT included here — that is transient and must not cool the slug.
              // Scope (review round 2026-09-25): a 404 cools catalog-wide; a 403 cools for THIS
              // user only and never on a moderation refusal (one flagged prompt, not the model).
              if (attempt.provider === "openrouter" && (response.status === 404 || response.status === 403)) {
                // The run id rides on the cooldown audit exactly as on the adjacent provider cooldown
                // (recording only; it never changes which keys are set).
                recordOpenRouterModelNotFound(attempt.model, {
                  status: response.status,
                  userId,
                  detail: rawDetail,
                  ...(redRunId ? { runId: redRunId } : {})
                });
              }
              const why = humanizeLlmError(rawDetail, { provider: attempt.provider, status: response.status, model: attempt.model });
              noteAttemptFailure();
              // W1/W2: the provider's own text and ids for this failure (recording only).
              const httpFailure = llmHttpFailureFacts(response, rawDetail, attempt.model);
              lastFailure = httpFailure;
              if (!isLast && isFailoverLlmStatus(response.status)) {
                lastError = new Error(why);
                console.warn(`[RedTeam] ${attempt.model}/${attempt.provider} failed (HTTP ${response.status}); failing over to ${next.model}/${next.provider}.`);
                auditRedFailover(attempt, next, {
                  httpStatus: response.status,
                  ...(httpFailure.providerDetail ? { providerDetail: httpFailure.providerDetail } : {}),
                  ...(httpFailure.providerRequestId ? { providerRequestId: httpFailure.providerRequestId } : {}),
                  ...(httpFailure.retryAfter ? { retryAfter: httpFailure.retryAfter } : {}),
                  ...(httpFailure.billing ? { billing: true as const } : {})
                });
                continue;
              }
              console.warn("Red Team LLM call failed:", why);
              const failureKind: RedTeamDebateResult["failureKind"] = response.status === 429 ? "rate_limited" : "provider_error";
              return { text: undefined, debate: unavailable(`Red Team review unavailable — ${why}`, failureKind, attemptCanonicalModel) };
            }

            let payload: unknown;
            try {
              payload = await response.json();
            } catch (err) {
              const name = err && typeof err === "object" ? (err as { name?: string }).name : "";
              if (name === "AbortError" || name === "TimeoutError") throw err;
              if (err instanceof TypeError) throw err;
              // D8: a billed HTTP-200 whose body is not JSON still gets its ledger row, as a
              // failed call (no usage block to read, so no tokens or cost).
              recordRedUsage(attempt, undefined, attemptIndex, Date.now() - attemptStartedAtMs, "error");
              noteAttemptFailure();
              if (!isLast) {
                lastError = new Error("Malformed response returned from LLM API.");
                console.warn(`[RedTeam] ${attempt.model}/${attempt.provider} returned a malformed HTTP-200 body; failing over to ${next.model}/${next.provider}.`);
                auditRedFailover(attempt, next, { reason: "malformed_response" });
                continue;
              }
              return {
                text: undefined,
                debate: unavailable("Malformed response returned from LLM API.", "malformed_response", attemptCanonicalModel)
              };
            }
            const attemptLatencyMs = Date.now() - attemptStartedAtMs;
            let usageWritten = false;
            writeAttemptUsage = (status) => {
              if (usageWritten) return;
              usageWritten = true;
              recordRedUsage(attempt, payload, attemptIndex, attemptLatencyMs, status);
            };
            // A 200 with no usable verdict: its row says "error" and the member's streak grows.
            const rejectReply = (): void => {
              writeAttemptUsage?.("error");
              noteAttemptFailure();
            };
            const reportedModel = reportedOpenRouterModel(attempt.provider, payload);
            const reportedSelfReview = reportedModel !== undefined && isProposerLine(reportedModel) && !attempt.ownerExplicitSameModel && !attempt.sameModelFallback;
            const unknownRoutedReviewer = attempt.provider === "openrouter" && isOpaqueOpenRouterModel(attempt.model) && !reportedModel;
            finalModel = reportedModel ? canonicalModelId(reportedModel) : attemptCanonicalModel;
            if (reportedModel && !isProposerLine(reportedModel) && attemptSelection) {
              // A provider can return a different concrete line even for a fixed request.
              const { sameModelFallback: _fallback, ownerExplicitSameModel: _pair, ...actualSelection } = attemptSelection;
              attemptSelection = actualSelection;
            }
            if (reportedSelfReview || unknownRoutedReviewer) {
              // The call happened and can be billed, but its verdict is not independent.
              // This is not a provider failure and should not penalize the rotation member.
              writeAttemptUsage("error");
              const reason = reportedSelfReview
                ? "The Red Team response came from the same model line that proposed this trade."
                : "The Red Team router did not identify the model that reviewed this trade.";
              try {
                audit("red_team_response_not_independent", {
                  runId: redRunId, step: "red", symbol: proposal.symbol,
                  proposerModel, requestModel: attempt.model, reportedModel,
                  reason: reportedSelfReview ? "same_model_line" : "model_identity_unavailable"
                }, userId, reviewAccountId);
              } catch (error) {
                console.warn("[RedTeam] could not record the non-independent response:", error);
              }
              if (!isLast) {
                lastError = new Error(reason);
                auditRedFailover(attempt, next, { reason: reportedSelfReview ? "same_model_line" : "model_identity_unavailable" });
                continue;
              }
              return { text: undefined, debate: unavailable(`${reason} This opening needs human approval.`, "not_configured", finalModel) };
            }
            const text = extractLlmText(payload);

            if (!text) {
              // An HTTP-200 with EMPTY content is a provider-side glitch (overloaded/deprecated
              // model), not a verdict: fail over to the next planned reviewer when one remains
              // instead of declaring the whole review unavailable. Fail-closed semantics are
              // unchanged — if the chain is exhausted the review is still unavailable.
              rejectReply();
              if (!isLast) {
                lastError = new Error("Red Team review returned no response.");
                console.warn(`[RedTeam] ${attempt.model}/${attempt.provider} returned an empty response; failing over to ${next.model}/${next.provider}.`);
                auditRedFailover(attempt, next, { reason: "empty_response" });
                continue;
              }
              return {
                text: undefined,
                debate: unavailable("Red Team review returned no response.", "malformed_response", attemptCanonicalModel)
              };
            }

            // AMBIGUITY GUARD (Codex, PR #1696): a malformed reply carrying MORE THAN ONE verdict
            // block (e.g. `{"verdict":"approve",...} {"verdict":"reject",...}`, or a multi-element
            // array of conflicting verdicts) must never resolve to whichever block happens to be
            // extracted first. Counted on the RAW text — first-balanced-block extraction below
            // would hide the trailing block. A prose false positive (the model echoing the
            // `"verdict":` key while also emitting real JSON) fails CLOSED to unavailable, which
            // is the acceptable direction for this gate.
            // JSON permits \uXXXX escapes inside property names (`{"\u0076erdict":...}` parses
            // with key "verdict"), so decode them before counting or a second, escaped verdict
            // block slips past a literal-key regex (Codex P1, round 3). Malformed escape tails
            // are left as-is — they cannot form a parseable key anyway on this strict gate.
            const escapeNormalizedText = text.replace(/\\u([0-9a-fA-F]{4})/g, (_whole, hex: string) =>
              String.fromCharCode(Number.parseInt(hex, 16))
            );
            // Quotes OPTIONAL (same class as the Bull guard, Codex round 10): an unquoted JSON5
            // `{verdict: 'reject'}` trailing block would otherwise evade the count while the
            // first double-quoted approval parses cleanly.
            const verdictKeyOccurrences = (escapeNormalizedText.match(/(?<![\w"'])["']?verdict["']?\s*:/g) ?? []).length;
            if (verdictKeyOccurrences > 1) {
              console.warn(`Red Team response contained ${verdictKeyOccurrences} verdict blocks; treating the review as ambiguous/unavailable.`);
              // The ambiguity guard stays fail-CLOSED for THIS attempt (no verdict is guessed),
              // but a second conflicting block is one model's output quirk — a fallback reviewer
              // usually won't emit it, so fail over when the chain has another attempt. If the
              // chain is exhausted the review is unavailable exactly as before.
              rejectReply();
              if (!isLast) {
                lastError = new Error("Red Team returned multiple conflicting verdict blocks.");
                console.warn(`[RedTeam] ${attempt.model}/${attempt.provider} returned an ambiguous response; failing over to ${next.model}/${next.provider}.`);
                auditRedFailover(attempt, next, { reason: "ambiguous_verdict" });
                continue;
              }
              return {
                text,
                debate: unavailable(
                  "Red Team returned multiple conflicting verdict blocks (ambiguous response); treating the review as unavailable.",
                  "malformed_response",
                  attemptCanonicalModel
                )
              };
            }

            // Fence/prose-tolerant parse (§4.1 / R9 — the gemini-3.5-flash root cause) + strict shape
            // validation (§4.4): anything that isn't exactly one of the three verdicts fails CLOSED.
            // DELIBERATELY parsed WITHOUT jsonrepair (extractJsonPayload's repair stays off): repair
            // would turn a TRUNCATED reply like `{"verdict":"approve"` into a well-formed approval,
            // converting this fail-closed gate into fail-open on a risk-adding opening (Codex P1,
            // PR #1696). A response that doesn't parse as-is is UNAVAILABLE, exactly as before.
            let parsed: unknown;
            try {
              parsed = JSON.parse(extractJsonPayload(text));
            } catch {
              const looksLikeRefusal = /^(i can'?t|i cannot|i'?m not able|i am not able|as an ai)/i.test(text.trim());
              // Unparseable output is model-specific garbage, not a verdict: fail over to the
              // next planned reviewer when one remains (fail-closed if the chain is exhausted).
              rejectReply();
              if (!isLast) {
                lastError = new Error("Red Team returned an unparseable response (not valid JSON).");
                console.warn(`[RedTeam] ${attempt.model}/${attempt.provider} returned an unparseable response; failing over to ${next.model}/${next.provider}.`);
                auditRedFailover(attempt, next, { reason: "unparseable_response" });
                continue;
              }
              return {
                text,
                debate: unavailable(
                  looksLikeRefusal
                    ? "Red Team model refused to answer (safety-filter style response); treating the review as unavailable."
                    : "Red Team returned an unparseable response (not valid JSON); treating the review as unavailable.",
                  "malformed_response",
                  attemptCanonicalModel
                )
              };
            }
            // Bare-array unwrap (#1091): DeepSeek v4 Flash and other small/fast json_object-mode
            // providers sometimes wrap a correct verdict object in an array (e.g.
            // [{verdict:"reject",reason:"…"}]). Extract the first element instead of failing the
            // whole review as malformed — the shape validation below still gates the payload.
            if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0] === "object" && parsed[0] !== null) {
              parsed = parsed[0];
            }
            const verdict = validateRedTeamVerdictShape(parsed);
            if (!verdict) {
              console.warn(`Red Team returned a malformed verdict; first 200 chars: ${text.slice(0, 200)}`);
              // Shape failure is this model's output problem: fail over when a fallback reviewer
              // remains; fail closed only once the whole chain has failed.
              rejectReply();
              if (!isLast) {
                lastError = new Error("Red Team returned a malformed verdict (missing/unknown 'verdict').");
                console.warn(`[RedTeam] ${attempt.model}/${attempt.provider} returned a malformed verdict; failing over to ${next.model}/${next.provider}.`);
                auditRedFailover(attempt, next, { reason: "malformed_verdict" });
                continue;
              }
              return {
                text,
                debate: unavailable(
                  "Red Team returned a malformed verdict (missing/unknown 'verdict'); treating the review as unavailable.",
                  "malformed_response",
                  attemptCanonicalModel
                )
              };
            }
            writeAttemptUsage("success");
            noteRotationMemberAnswer({ userId, seat: "red", model: attempt.model });
            return {
              text,
              debate: {
                verdict: verdict.verdict,
                rejected: verdict.verdict === "reject",
                available: true,
                reason: verdict.reason,
                model: finalModel
              }
            };
          } catch (err) {
            // A throw after the reply was read still leaves exactly one row for the billed call.
            writeAttemptUsage?.("error");
            noteAttemptFailure();
            // W1/W2: what was thrown, and which timeout fired (recording only).
            lastFailure = thrownFailureFacts(err, lastAttemptSoftTimeoutMs);
            if (!isLast && (isRetryableLlmError(err) || err instanceof SyntaxError)) {
              lastError = err;
              console.warn(`[RedTeam] ${attempt.model}/${attempt.provider} errored (${(err as { message?: string })?.message ?? String(err)}); failing over to ${next.model}/${next.provider}.`);
              auditRedFailover(attempt, next, {
                reason: "transport_or_timeout",
                ...(lastFailure.errorMessage ? { errorMessage: lastFailure.errorMessage } : {}),
                ...(lastFailure.timedOut ? { timedOut: lastFailure.timedOut } : {})
              });
              continue;
            }
            throw err;
          }
        }
        throw lastError;
      }
    );
    if (traced.debate.available && !attemptSelection?.sameModelFallback) {
      for (const candidate of sharedAttempts) {
        if (candidate === primaryAttempt || skippedSelfReviewers.includes(candidate.configuredModel)) continue;
        skippedSelfReviewers.push(candidate.configuredModel);
        noteRedSkip({ model: candidate.configuredModel, reason: NAMED_FALLBACK_SKIP_REASONS.proposerLine }, isChosenRedChainEntry(candidate.configuredModel));
      }
    }
    return withAttemptReceipt(traced.debate);
  } catch (error) {
    console.error("Failed to run Red Team review:", error);
    // W2: the catch-all keeps the thrown cause (redacted): name, message, cause code, and which
    // timeout fired after how long.  failureKind is decided exactly as before.
    const thrown = thrownFailureFacts(error, lastAttemptSoftTimeoutMs);
    return withAttemptReceipt({
      ...unavailable(
        `Red Team review errored out${thrown.timedOut ? ` (${thrown.timedOut} timeout${thrown.timeoutMs ? ` after ${thrown.timeoutMs} ms` : ""})` : ""}: ${sentenceEnd(thrown.errorMessage ?? "unknown error")}`,
        isAbortTimeoutError(error) ? "timeout" : "provider_error",
        finalModel
      ),
      diagnostics: thrown
    });
  }
}

/** End a recorded line with a full stop unless it already ends a sentence. */
function sentenceEnd(text: string): string {
  const trimmed = text.trimEnd();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** The recorded facts of a thrown attempt failure: name, description, timeout and cause (W1, W2). */
function thrownFailureFacts(error: unknown, softTimeoutMs: number | undefined): Omit<RedTeamFailureDiagnostics, "triedModels" | "model" | "provider"> {
  const errorName = thrownErrorName(error);
  const errorMessage = describeThrownLlmError(error);
  const timeout = llmTimeoutFacts(error, softTimeoutMs);
  return {
    ...(errorName ? { errorName } : {}),
    errorMessage,
    ...(timeout ? { timedOut: timeout.timedOut } : {}),
    ...(timeout?.timeoutMs !== undefined ? { timeoutMs: timeout.timeoutMs } : {}),
    cause: timeout ? `${timeout.timedOut} timeout${timeout.timeoutMs !== undefined ? ` after ${timeout.timeoutMs} ms` : ""}: ${errorMessage}` : errorMessage
  };
}
