import { resolveDailyOpeningCap } from "./policy-caps";
import type { RedTeamDebateResult, RedTeamFinalizedSizing } from "./red-team";
import type { ProposalSizingSnapshot, TradeProposal, TradingPolicy } from "./types";

/** Owner consent to override a final-size Red hold is scoped to the broker estimate shown on the
 * pending card. Fixed-quantity market orders naturally move with the quote, so ignore sub-cent or
 * <=1% upward noise; larger increases need a fresh click. A lower fresh estimate is already within
 * the owner's approved risk envelope. */
export const FINAL_SIZE_CONSENT_UPWARD_DRIFT_PCT = 0.01;
export const FINAL_SIZE_CONSENT_MIN_ABSOLUTE_DRIFT = 0.01;

export function assessFinalSizeConsentDrift(
  consentedNotional: number,
  freshNotional: number
): { materialIncrease: boolean; increase: number; tolerance: number; increasePct?: number } {
  const baseline = Number.isFinite(consentedNotional) ? Math.max(0, consentedNotional) : 0;
  const fresh = Number.isFinite(freshNotional) ? Math.max(0, freshNotional) : 0;
  const increase = Math.max(0, fresh - baseline);
  const tolerance = Math.max(
    FINAL_SIZE_CONSENT_MIN_ABSOLUTE_DRIFT,
    baseline * FINAL_SIZE_CONSENT_UPWARD_DRIFT_PCT
  );
  return {
    materialIncrease: baseline <= 0 ? fresh > 0 : increase > tolerance + Number.EPSILON,
    increase,
    tolerance,
    ...(baseline > 0 ? { increasePct: (increase / baseline) * 100 } : {})
  };
}

/** Capture the exact order shape and broker-reviewed notional that Red/policy are evaluating. */
export function captureProposalSizingSnapshot(input: {
  proposal: TradeProposal;
  estimatedNotional: number;
  policy: TradingPolicy;
  portfolioValue: number;
  dailyNotionalUsed: number;
}): ProposalSizingSnapshot {
  const { proposal, policy } = input;
  const estimatedNotional = Number.isFinite(input.estimatedNotional) ? Math.max(0, input.estimatedNotional) : 0;
  const portfolioValue = Number.isFinite(input.portfolioValue) ? Math.max(0, input.portfolioValue) : 0;
  const dailyNotionalUsed = Number.isFinite(input.dailyNotionalUsed) ? Math.max(0, input.dailyNotionalUsed) : 0;
  const dailyCap = resolveDailyOpeningCap(policy, portfolioValue);
  const usesQuantity = typeof proposal.quantity === "number" && proposal.quantity > 0;
  return {
    portfolioValue,
    estimatedNotional,
    sizeBasis: usesQuantity ? "quantity" : "notional",
    ...(usesQuantity ? { quantity: proposal.quantity } : {}),
    ...(!usesQuantity && typeof proposal.dollarAmount === "number" && proposal.dollarAmount > 0
      ? { dollarAmount: proposal.dollarAmount }
      : {}),
    estimatedPctOfNav:
      portfolioValue > 0 ? Number(((estimatedNotional / portfolioValue) * 100).toFixed(4)) : undefined,
    dailyOpeningCap: dailyCap
      ? {
          mode: dailyCap.mode,
          configuredValue: dailyCap.configuredValue,
          effectiveNotional: Number(dailyCap.notional.toFixed(2)),
          pctOfNav: dailyCap.pctOfNav != null ? Number(dailyCap.pctOfNav.toFixed(2)) : undefined
        }
      : undefined,
    dailyNotionalUsed: Number(dailyNotionalUsed.toFixed(2)),
    remainingDailyNotional: dailyCap
      ? Number(Math.max(0, dailyCap.notional - dailyNotionalUsed).toFixed(2))
      : undefined
  };
}

export function redTeamSizingFromSnapshot(snapshot: ProposalSizingSnapshot): RedTeamFinalizedSizing {
  return {
    sizeBasis: snapshot.sizeBasis ?? "notional",
    estimatedNotional: snapshot.estimatedNotional,
    portfolioValue: snapshot.portfolioValue,
    estimatedPctOfNav: snapshot.estimatedPctOfNav,
    dailyOpeningCap: snapshot.dailyOpeningCap,
    dailyNotionalUsed: snapshot.dailyNotionalUsed,
    remainingDailyNotional: snapshot.remainingDailyNotional
  };
}

/** Who reviewed a proposal before its final-size re-review copy was made (ST-4692), and whether
 *  that review ran.  Kept OFF the copy on purpose: the copy is serialized into the reviewer's
 *  prompt, and the prior critic's identity is not Green evidence.  A WeakMap entry dies with the
 *  copy.  Pinned on `globalThis` so every copy of this module in a Next.js bundle shares one map:
 *  the copy is made where the run sizes it (./strategy, ./strategy-execution) and read by the
 *  review (./red-team), and a map per module copy would make the reader miss what the writer set. */
declare global {
  // eslint-disable-next-line no-var
  var __st4692PriorReviewerByReviewCopy: WeakMap<TradeProposal, { model: string; available: boolean }> | undefined;
}
const priorReviewerByReviewCopy: WeakMap<TradeProposal, { model: string; available: boolean }> =
  (globalThis.__st4692PriorReviewerByReviewCopy ??= new WeakMap());

/** A final-size rerun must not feed the prior critic's prose/verdict back as if it were Green
 * evidence. The current deterministic sizing snapshot remains attached separately.
 * Also strips any prior `red_team_veto:` preVetoReasons so the fresh Red Team judge sees only
 * Green's adjusted size, not an overridden prior adversary's objection. */
export function proposalForFinalSizeRedReview(proposal: TradeProposal): TradeProposal {
  const cleanPreVetoReasons = proposal.preVetoReasons?.filter(
    (r) => !r.startsWith("red_team_veto:")
  );
  const reviewCopy: TradeProposal = {
    ...proposal,
    rationale: proposal.greenTeamRationale?.trim() || proposal.rationale,
    redTeamVerdict: undefined,
    reviewedByModel: undefined,
    finalSizeReview: undefined,
    ...(cleanPreVetoReasons !== undefined
      ? { preVetoReasons: cleanPreVetoReasons.length > 0 ? cleanPreVetoReasons : undefined }
      : {})
  };
  const priorReviewer = proposal.reviewedByModel?.trim() || proposal.redTeamVerdict?.model?.trim();
  if (priorReviewer) {
    priorReviewerByReviewCopy.set(reviewCopy, {
      model: priorReviewer,
      // An unavailable result also names the last reviewer it tried (finding sets-runtime-9).
      available: proposal.redTeamVerdict?.available !== false
    });
  }
  return reviewCopy;
}

/**
 * The reviewer that already reviewed this proposal, for a copy made by
 * `proposalForFinalSizeRedReview` (ST-4692).  A Red seat that draws from a model set uses it so the
 * final-size re-review is the same reviewer looking at the final size rather than a fresh draw.
 * Only a review that RAN counts: a reviewer whose review was unavailable is not preferred again.
 * Undefined for any other proposal object.
 */
export function priorReviewerForFinalSizeReview(proposal: TradeProposal): string | undefined {
  const prior = priorReviewerByReviewCopy.get(proposal);
  return prior?.available ? prior.model : undefined;
}

/**
 * The last reviewer tried by an earlier review of this proposal that could NOT run, for a copy made
 * by `proposalForFinalSizeRedReview` (finding sets-runtime-9).  The re-review puts it last in its
 * chain instead of waiting out the same failure first.  Undefined for any other proposal object.
 */
export function priorUnavailableReviewerForFinalSizeReview(proposal: TradeProposal): string | undefined {
  const prior = priorReviewerByReviewCopy.get(proposal);
  return prior && !prior.available ? prior.model : undefined;
}

export function stampRedTeamResult(proposal: TradeProposal, result: RedTeamDebateResult): void {
  proposal.redTeamVerdict = {
    ...(result.verdict ? { verdict: result.verdict } : {}),
    rejected: result.rejected,
    available: result.available,
    reason: result.reason,
    ...(result.model ? { model: result.model } : {}),
    trigger: "all_openings",
    ...(result.failureKind ? { failureKind: result.failureKind } : {})
  };
  proposal.reviewedByModel = result.model;
  // ST-4692: how THIS reviewer was chosen.  Like `reviewedByModel`, a proposal keeps only its
  // last review (a final-size re-review or a manual retry replaces the earlier one), so the Red
  // receipt is replaced, or removed when this result carries none; Green's is left alone.
  const green = proposal.modelSelection?.green;
  if (result.selection) proposal.modelSelection = { ...(green ? { green } : {}), red: result.selection };
  else if (green) proposal.modelSelection = { green };
  else delete proposal.modelSelection;
}
