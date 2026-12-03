/** Shared client-side helpers for rendering the Red Team (adversarial review) verdict —
 *  including the FAILURE states that were previously persisted but never shown. Label text
 *  reuses describeRedTeamFailureKind (src/lib/red-team-routing.ts, a pure leaf module) so the
 *  chip wording matches the "(provider error)"-style suffixes already stamped into proposal
 *  rationales by the policy-aware routing path. Pure module: safe for console AND mobile. */

import { isModelRotationSentinel } from "@/lib/llm-reasoning";
import { describeRedTeamFailureKind, type RedSeatUnavailable } from "@/lib/red-team-routing";
import type { TradeProposal } from "@/lib/types";

export type RedTeamVerdict = NonNullable<TradeProposal["redTeamVerdict"]>;

/** A FAILED review (verdict.available === false) is a snapshot of the moment the review couldn't
 *  run — it says nothing about what happened afterward. `redTeamVerdictLabel` needs the LATER
 *  deterministic/broker outcome status (e.g. the persisted `SocraticDecisionStatus` /
 *  `RecentProposal.status`) so it can stop asserting "held for human approval" once that approval
 *  has already happened (or the proposal was otherwise resolved) — the live thesis used to show
 *  the stale claim right next to a deterministic-outcome section reading "Order filled"
 *  simultaneously. Undefined/unrecognized status values are treated as "still pending" — the
 *  honest default when the outcome isn't known yet. */
function subsequentOutcomePhrase(outcomeStatus?: string): string | undefined {
  switch (outcomeStatus) {
    case "filled":
    case "placed":
      return "subsequently approved and executed";
    case "placing":
      return "subsequently approved; execution pending confirmation";
    case "blocked":
      return "subsequently blocked by policy before placement";
    case "rejected":
      return "subsequently rejected by the user";
    case "rejected_by_broker":
      return "subsequently approved, but rejected by the broker";
    case "not_placed":
    case "placing_failed":
    case "error":
    case "failed":
      return "subsequently approved, but never placed";
    case "expired":
      return "left pending until it expired, unreviewed";
    case "withdrawn":
      return "subsequently withdrawn before a decision";
    // "proposed" | "pending" | "planned" | "observed" | undefined | anything else: no resolved
    // outcome exists yet — the original "held for human approval" framing is still accurate.
    default:
      return undefined;
  }
}

/** Plain-language outcome of the review itself — deliberately distinct from the later deterministic
 * policy/broker outcome. "Approved" means the reviewer found no reason to shrink/veto the thesis;
 * it does not claim the order was placed. A model-requested override is only called overridden when
 * the final policy decision confirms it was applied.
 *
 * `outcomeStatus` (optional) is the deterministic decision/proposal status recorded AFTER the
 * review — pass it whenever it's in scope. It only changes the output when the verdict itself is
 * unavailable: a FAILED review that was nonetheless followed by an approval/execution must say so
 * in the past tense instead of leaving a live "held for human approval" claim standing. */
export function redTeamVerdictLabel(verdict: RedTeamVerdict, overrideApplied?: boolean, outcomeStatus?: string): string {
  if (verdict.humanOverrideApplied) {
    if (!verdict.available) return "Review unavailable — approved by user";
    if (verdict.verdict === "approve-at-half") return "Half-size advice overridden by user";
    if (verdict.rejected || verdict.verdict === "reject") return "Objection overridden by user";
  }
  if (!verdict.available) {
    const subsequent = subsequentOutcomePhrase(outcomeStatus);
    return subsequent ? `Review unavailable; ${subsequent}` : "Review unavailable — held for human approval";
  }
  if (verdict.rejected && overrideApplied === true) return "Objection overridden";
  if (verdict.rejected && verdict.overridden && overrideApplied === undefined) return "Rejected — override requested";
  // The reviewer verdict and the deterministic/broker outcome are separate sections. A Red reject
  // may be queued for an owner decision, overridden by policy, or ultimately blocked, so do not
  // claim the later outcome here.
  if (verdict.rejected || verdict.verdict === "reject") return "Rejected by Red Team";
  if (verdict.verdict === "approve-at-half") return "Approved at half size";
  return "Approved at full size";
}

/** Why the Red seat had no reviewer it may use, as stamped on `proposal.modelSelection.red`. */
export type RedTeamSeatUnavailable = RedSeatUnavailable;

/** Label and hover text for a failed review.  ST-4692 review (lead decisions D1 and D2): a review
 *  held because no Red model other than the proposer's could review it, or because no member of the
 *  Red set can run, keeps failureKind "not_configured" so it is routed to a human; pass the seat's
 *  `unavailable` receipt and the label says "no independent reviewer" with the receipt's own
 *  sentence as the hover text, never "not configured" for a seat that has a reviewer configured. */
export function redTeamFailureMeta(
  failureKind: RedTeamVerdict["failureKind"],
  unavailable?: RedTeamSeatUnavailable
): { label: string; title: string } {
  const label = describeRedTeamFailureKind(failureKind, unavailable);
  if (unavailable) return { label, title: unavailable.message };
  switch (failureKind) {
    case "not_configured":
      return { label, title: "No adversarial-review model/key is configured, so no Red Team verdict exists for this decision." };
    case "timeout":
      return { label, title: "The adversarial reviewer did not answer within the time limit, so no verdict exists — the proposal was routed per policy instead of silently passing." };
    case "provider_error":
      return { label, title: "The reviewer model's provider returned an error, so no adversarial verdict exists for this decision." };
    case "rate_limited":
      return { label, title: "The reviewer model's provider rate-limited the call, so no adversarial verdict exists for this decision." };
    case "malformed_response":
      return { label, title: "The reviewer model answered, but not in the required structured format — its verdict could not be trusted or used." };
    default:
      return { label, title: "The adversarial review could not run, so no verdict exists for this decision." };
  }
}

/** Which ONE of the three mutually-exclusive Red Team sections an approval card renders, given
 *  whether a structured verdict is present and the legacy `adversaryUnavailable` decision flag.
 *  Total by construction — exactly one state is returned — so the "review unavailable" note can
 *  never render alongside the verdict panel again. (Regression guard: a FAILED verdict used to
 *  satisfy both the verdict panel AND a separate unavailable callout, rendering the same
 *  provider-error text twice — the adversary-review-duplication bug.)
 *
 *  - "verdict-panel":      a structured verdict exists (available OR failed). The panel owns it,
 *                          including the failure state and its "sole adversary" framing.
 *  - "legacy-unavailable": no structured verdict, but the legacy flag says the review could not run
 *                          (proposals persisted before the single-adversary consolidation).
 *  - "no-review":          no verdict and no unavailable flag — the review simply never triggered. */
export type RedTeamCardState = "verdict-panel" | "legacy-unavailable" | "no-review";

export function redTeamCardState(hasVerdict: boolean, adversaryUnavailable: boolean): RedTeamCardState {
  if (hasVerdict) return "verdict-panel";
  if (adversaryUnavailable) return "legacy-unavailable";
  return "no-review";
}

/** Whether a card offers "Retry Red Team" for this verdict.  A failed review is retried, except a
 *  plain "not configured" one (no reviewer exists to retry).  A review held because no reviewer
 *  independent of the proposer could run (ST-4692 review, D1 and D2) IS retried: a manual retry
 *  succeeds once a set member recovers or the stored Red seat is not the run's collided model. */
export function redTeamRetryOffered(verdict: RedTeamVerdict | undefined, unavailable?: RedTeamSeatUnavailable): boolean {
  if (!verdict || verdict.available) return false;
  return verdict.failureKind !== "not_configured" || Boolean(unavailable);
}

/** One stored Red hold text as a card shows it.  ST-4692 review (strategy-ui-v2, lead decisions D1
 *  and D2): a run stores a review held for want of an independent reviewer as "...could not run
 *  (not configured): <the seat receipt's message>", because the hold keeps failureKind
 *  "not_configured" (src/lib/strategy.ts and src/lib/strategy-execution.ts).  When the proposal's
 *  Red receipt is present and the text quotes that receipt's own message, the label is shown as
 *  "no independent reviewer", so the text agrees with the chip.  Display only: the stored text is
 *  never rewritten.  Quoting the receipt's message ties the text to the same review, so an older
 *  hold for a different cause (a Red seat that really was not configured then) keeps its words. */
export function redTeamHoldTextForDisplay(text: string, unavailable?: RedTeamSeatUnavailable): string {
  const message = unavailable?.message?.trim();
  if (!message) return text;
  const stored = `(${describeRedTeamFailureKind("not_configured")})`;
  if (!text.includes(stored) || !text.includes(message)) return text;
  return text.replace(stored, `(${describeRedTeamFailureKind("not_configured", unavailable)})`);
}

/** The Red hold reasons a card's "Why your approval is required" block may correct: the opening's
 *  own review and the final-size re-review (both are replaced by each later review). */
const RED_HOLD_REASON_CODES: ReadonlySet<string> = new Set(["initial_red_team", "final_size_red_team"]);

/** The "Why your approval is required" reasons as a card shows them (see redTeamHoldTextForDisplay). */
export function redTeamHoldReasonsForDisplay<T extends { code: string; summary: string }>(
  reasons: T[],
  unavailable?: RedTeamSeatUnavailable
): T[] {
  if (!unavailable) return reasons;
  return reasons.map((reason) => {
    if (!RED_HOLD_REASON_CODES.has(reason.code)) return reason;
    const summary = redTeamHoldTextForDisplay(reason.summary, unavailable);
    return summary === reason.summary ? reason : { ...reason, summary };
  });
}

/** The model to attribute a FAILED review to, without fabricating one: the verdict's own
 *  persisted model first; when the failure was "not configured" there IS no model — return
 *  null rather than blaming a configured/default model that never ran. A configured
 *  "__rotate__" sentinel is likewise never a model that ran (it is a rotation marker the run
 *  resolves to a concrete pick), so it must never be displayed as the failed reviewer. */
export function redTeamFailureModel(verdict: RedTeamVerdict, configuredRedTeamModel?: string | null): string | null {
  const persisted = verdict.model?.trim();
  if (persisted) return persisted;
  if (verdict.failureKind === "not_configured") return null;
  if (isModelRotationSentinel(configuredRedTeamModel)) return null;
  return configuredRedTeamModel?.trim() || null;
}
