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
//   substitution of an unrelated model for an unconfigured seat — R11's actual concern. A
//   fallback reviewer is never the model that proposed the trade (review round 2026-09-25): the
//   implicit chain excludes Green's model, and the attempt loop below skips any fallback that
//   matches `proposal.proposedByModel`.

import { z } from "zod";
import { getPolicy } from "./db";
import { compareGreenRedParity, type EvidencePack, type EvidenceParityReceipt } from "./evidence-pack";
import { getRedTeamEfficacy } from "./performance";
import { deriveExecutionState, llmExecutionMode, llmModeClarification } from "./execution-mode";
import { resolveRunAccountScope } from "./run-account-scope";
import { recordLlmUsage, extractLlmUsage, providerRequestIdFromPayload, remapOpenRouterTelemetry } from "./llm-usage";
import { recordLlmCallOutcome } from "./llm-late-usage";
import { isSameModelLine } from "./model-identity";
import { recordOpenRouterModelNotFound } from "./model-rotation";
import {
  interactiveStrategyReasoningEffort,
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
import { humanizeLlmError } from "./llm-errors";
import { planLlmProviderAttempts, recordLlmProviderFailure } from "./llm-provider-cooldown";
import { withLlmGeneration } from "./observability";
import { buildRedTeamReviewSystem } from "./strategy-prompts";
import { STRATEGY_PROMPT_VERSION } from "./strategy-prompt-version";
import { summarizeOpenAiRequest, summarizeOpenAiResponseText } from "./telemetry-sanitize";
import type { MarketQuoteSummary, TradeProposal, TradingPolicy } from "./types";
import { deriveVenueContract } from "./venue-contract";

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
    if (typeof value === "string") {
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
  /** R7 evidence context + §3.4 finalized-size facts from the strategy loop. */
  review?: {
    context?: RedTeamReviewContext;
    sizing?: RedTeamFinalizedSizing;
    /** The strategy run this review belongs to, stamped on a late reviewer reply's ledger row. */
    runId?: string;
  }
): Promise<RedTeamDebateResult> {
  const policy = policyOverride ?? getPolicy(userId);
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
  const { url, key: llmKey, model, provider, keySource, keyRef, transport } = resolveLlmEndpoint(
    policy,
    userId,
    "https://api.openai.com/v1/chat/completions",
    "red"
  );

  // NO MODEL DEFAULTS: an unchosen Red model resolves to "" — fail closed, never guess a model.
  if (!model) {
    return unavailable(
      "Red Team reviewer model is not chosen — select it under Strategy → Models.",
      "not_configured"
    );
  }
  if (!llmKey) {
    return unavailable(
      `No API key resolves for the Red Team reviewer's provider (${provider}) — add one under Connections → API keys.`,
      "not_configured",
      model
    );
  }
  if (proposal.side !== "buy" && proposal.side !== "short") {
    // Structural guard for §3.5 — exits must never be reviewable. Callers already filter; refuse
    // loudly rather than critique a risk-reducing trade.
    return unavailable(
      `Red Team review refused: ${proposal.side} is not a risk-adding opening (exits are exempt by design).`,
      "not_configured",
      model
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
      reasoningEffort: interactiveStrategyReasoningEffort(model, resolveReviewerReasoningEffort(policy)),
      // Per-role sampling: non-zero adversary temperature so a re-run can surface a different
      // objection rather than always the identical (or absent) one. Ignored by reasoning models.
      temperature: LLM_REQUEST_DEFAULTS.adversaryTemperature,
      userId,
      keyRef,
      service: "strategy",
      feature: "red-team"
    }
  );

  const redAttempts = [
    { url, provider, model, transport, key: llmKey, keySource, keyRef, body }
  ];
  // A FALLBACK reviewer must never be the model that proposed this trade (review round
  // 2026-09-25, P1 follow-up to #3761).  The strategy loop already keeps Green's model out of
  // Red's implicit rotation chain (planRotationImplicitFallbacks); this call-time check also covers
  // a Green FAILOVER that landed on a model in Red's chain, and an explicit chain that happens to
  // name the proposer.  Compared by model line, so any spelling matches.  The owner-chosen PRIMARY
  // reviewer is left alone: picking one model for both seats is the owner's call (and a one-model
  // rotation pool degenerates to it by design) — only a silent failover onto the proposer is refused.
  const proposerModel = typeof proposal.proposedByModel === "string" ? proposal.proposedByModel.trim() : "";
  const skippedSelfReviewers: string[] = [];
  const fallbackModelList = !url.startsWith("code-cli://") && Array.isArray(policy.redTeamFallbackModels) ? policy.redTeamFallbackModels : [];
  for (const fallbackModel of fallbackModelList.filter((m): m is string => typeof m === "string").map((m) => m.trim()).filter(Boolean)) {
    if (proposerModel && isSameModelLine(fallbackModel, proposerModel)) {
      skippedSelfReviewers.push(fallbackModel);
      console.warn(`[RedTeam] skipping fallback reviewer ${fallbackModel}: it proposed this trade (${proposerModel}).`);
      continue;
    }
    let ep: ReturnType<typeof resolveLlmEndpoint>;
    try {
      ep = resolveLlmEndpoint({ ...policy, redTeamLlmModel: fallbackModel }, userId, "https://api.openai.com/v1/chat/completions", "red");
    } catch (error) {
      // An unavailable model (Code CLI route not ready, or a Code CLI-only model off that route)
      // is skipped like a model with no credential.  Any other error still propagates.
      if (!isUnavailableModelResolutionError(error)) throw error;
      console.warn(`[RedTeam] skipping unavailable fallback reviewer ${fallbackModel}`);
      continue;
    }
    if (!ep.key) continue; // No credential for this provider's model — skip it rather than fail.
    redAttempts.push({
      url: ep.url,
      provider: ep.provider,
      model: ep.model,
      transport: ep.transport,
      key: ep.key,
      keySource: ep.keySource,
      keyRef: ep.keyRef,
      body: buildLlmRequestBody(
        { provider: ep.provider, transport: ep.transport },
        {
          model: ep.model,
          systemPrompt,
          userContent,
          schema: { name: "red_team_verdict", schema: RED_TEAM_VERDICT_SCHEMA, description: "The Red Team's three-way verdict on the finalized trade." },
          maxOutputTokens: LLM_OUTPUT_TOKEN_CAPS.adversaryReview,
          reasoningEffort: interactiveStrategyReasoningEffort(ep.model, resolveReviewerReasoningEffort(policy)),
          temperature: LLM_REQUEST_DEFAULTS.adversaryTemperature,
          userId,
          keyRef: ep.keyRef,
          service: "strategy",
          feature: "red-team"
        }
      )
    });
  }

  // Cross-run cooldown planning (handoff 6b.4): rate/quota-cooled lanes are skipped (audited);
  // when EVERY lane is cooling the full chain still runs, least-recently-failed first — so the
  // fail-closed / unavailable outcomes below are decided by exactly the same code as before, the
  // cooldown only avoids pointless retries. Kill switch: LLM_PROVIDER_COOLDOWN_DISABLED=1.
  const plannedRedAttempts = planLlmProviderAttempts(redAttempts, {
    step: "red",
    userId,
    connectedAccountId: policy.connectedAccountId
  });

  const { model: canonicalModel } = remapOpenRouterTelemetry(provider, model);
  let finalModel = canonicalModel;
  // Every reviewer model this review actually called, in order — named in the fail-closed reason
  // when more than one was tried (and any fallback skipped as the proposer), so an operator can see
  // the failover ran instead of reading only the last error (review round 2026-09-25).
  const triedModels: string[] = [];
  const withAttemptReceipt = (debate: RedTeamDebateResult): RedTeamDebateResult => {
    if (debate.available) return debate;
    const notes: string[] = [];
    if (triedModels.length > 1) notes.push(`Tried ${triedModels.length} reviewer models: ${triedModels.join(", ")}.`);
    if (skippedSelfReviewers.length > 0) {
      notes.push(`Skipped fallback reviewer ${skippedSelfReviewers.join(", ")} because it proposed this trade.`);
    }
    if (notes.length === 0) return debate;
    const base = debate.reason.trimEnd();
    const separator = /[.!?]$/.test(base) ? "  " : ".  ";
    return { ...debate, reason: `${base}${separator}${notes.join("  ")}` };
  };

  try {
    const traced = await withLlmGeneration(
      {
        name: "trading.red-team.review",
        model: canonicalModel,
        userId,
        connectedAccountId: policy.connectedAccountId,
        input: summarizeOpenAiRequest(body),
        metadata: {
          endpoint: url,
          transport,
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

          try {
            // Fast fallback to secondary models (§4.3): 1 attempt total per provider model, fresh
            // per-attempt timeout signal so a hung provider can't wedge the per-user run lock.
            const redSoftTimeoutMs = strategyLlmTimeoutMs(attempt.model, resolveReviewerReasoningEffort(policy));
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
                onOutcome: (o) =>
                  void recordLlmCallOutcome(o, {
                    runId: review?.runId,
                    userId,
                    step: "red",
                    provider: attempt.provider,
                    model: attempt.model,
                    softTimeoutMs: redSoftTimeoutMs,
                    connectedAccountId: policy.connectedAccountId,
                    keySource: attempt.keySource,
                    keyRef: attempt.keyRef,
                    usageContext: "red-team-late"
                  })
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
                recordOpenRouterModelNotFound(attempt.model, { status: response.status, userId, detail: rawDetail });
              }
              const why = humanizeLlmError(rawDetail, { provider: attempt.provider, status: response.status, model: attempt.model });
              if (!isLast && isFailoverLlmStatus(response.status)) {
                lastError = new Error(why);
                console.warn(`[RedTeam] ${attempt.model}/${attempt.provider} failed (HTTP ${response.status}); failing over to ${next.model}/${next.provider}.`);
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
              if (!isLast) {
                lastError = new Error("Malformed response returned from LLM API.");
                console.warn(`[RedTeam] ${attempt.model}/${attempt.provider} returned a malformed HTTP-200 body; failing over to ${next.model}/${next.provider}.`);
                continue;
              }
              return {
                text: undefined,
                debate: unavailable("Malformed response returned from LLM API.", "malformed_response", attemptCanonicalModel)
              };
            }
            recordLlmUsage({
              userId,
              provider: attempt.provider,
              model: attempt.model,
              context: "red-team",
              keySource: attempt.keySource,
              keyRef: attempt.keyRef,
              // Per-account usage attribution (PR #1030 coordination): the resolved run policy is
              // account-scoped, so the review's spend lands on the account it reviewed for.
              connectedAccountId: policy.connectedAccountId,
              providerRequestId: providerRequestIdFromPayload(attempt.provider, payload),
              ...extractLlmUsage(payload)
            });
            const text = extractLlmText(payload);
            finalModel = attemptCanonicalModel;

            if (!text) {
              // An HTTP-200 with EMPTY content is a provider-side glitch (overloaded/deprecated
              // model), not a verdict: fail over to the next planned reviewer when one remains
              // instead of declaring the whole review unavailable. Fail-closed semantics are
              // unchanged — if the chain is exhausted the review is still unavailable.
              if (!isLast) {
                lastError = new Error("Red Team review returned no response.");
                console.warn(`[RedTeam] ${attempt.model}/${attempt.provider} returned an empty response; failing over to ${next.model}/${next.provider}.`);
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
              if (!isLast) {
                lastError = new Error("Red Team returned multiple conflicting verdict blocks.");
                console.warn(`[RedTeam] ${attempt.model}/${attempt.provider} returned an ambiguous response; failing over to ${next.model}/${next.provider}.`);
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
              if (!isLast) {
                lastError = new Error("Red Team returned an unparseable response (not valid JSON).");
                console.warn(`[RedTeam] ${attempt.model}/${attempt.provider} returned an unparseable response; failing over to ${next.model}/${next.provider}.`);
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
              if (!isLast) {
                lastError = new Error("Red Team returned a malformed verdict (missing/unknown 'verdict').");
                console.warn(`[RedTeam] ${attempt.model}/${attempt.provider} returned a malformed verdict; failing over to ${next.model}/${next.provider}.`);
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
            return {
              text,
              debate: {
                verdict: verdict.verdict,
                rejected: verdict.verdict === "reject",
                available: true,
                reason: verdict.reason,
                model: attemptCanonicalModel
              }
            };
          } catch (err) {
            if (!isLast && (isRetryableLlmError(err) || err instanceof SyntaxError)) {
              lastError = err;
              console.warn(`[RedTeam] ${attempt.model}/${attempt.provider} errored (${(err as { message?: string })?.message ?? String(err)}); failing over to ${next.model}/${next.provider}.`);
              continue;
            }
            throw err;
          }
        }
        throw lastError;
      }
    );
    return withAttemptReceipt(traced.debate);
  } catch (error) {
    console.error("Failed to run Red Team review:", error);
    return withAttemptReceipt(
      unavailable(
        "Red Team review errored out.",
        isAbortTimeoutError(error) ? "timeout" : "provider_error",
        finalModel
      )
    );
  }
}
