import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { redTeamSummaryChip } from "../app/console/components/approval-card";
import {
  redTeamFailureMeta,
  redTeamHoldReasonsForDisplay,
  redTeamHoldTextForDisplay,
  redTeamRetryOffered,
  type RedTeamVerdict
} from "../app/console/lib/red-team";
import { describeRedTeamFailureKind, routeOnAdversaryUnavailable } from "../src/lib/red-team-routing";

// ST-4692 review (red-review-v2, lead decisions D1 and D2): an opening held because the Red Team
// had no reviewer other than the model that proposed it, or because no member of the Red set could
// run, keeps failureKind "not_configured" so every caller still routes it to a human.  The card
// used to say "AI critic: not configured" and hide Retry although a reviewer IS configured.  The
// seat's receipt (proposal.modelSelection.red.unavailable) now drives the label, the hover text and
// Retry; without it nothing changes.

const message =
  "The Red Team model set holds no model other than the one that proposed this trade (gpt-6-luna).  The opening is held for your approval.";
const unavailable = { reason: "only_proposer" as const, message };

const heldVerdict: RedTeamVerdict = {
  available: false,
  rejected: false,
  reason: message,
  failureKind: "not_configured"
} as RedTeamVerdict;

describe("a review held for want of an independent reviewer", () => {
  it("labels the chip, its hover text and the failure label from the seat's receipt", () => {
    const chip = redTeamSummaryChip("verdict-panel", heldVerdict, undefined, "__rotate__", unavailable);
    expect(chip.label).toBe("AI critic: no independent reviewer");
    expect(chip.title).toBe(message);
    expect(chip.tone).toBe("warn");
    expect(redTeamFailureMeta("not_configured", unavailable)).toEqual({ label: "no independent reviewer", title: message });
    expect(describeRedTeamFailureKind("not_configured", unavailable)).toBe("no independent reviewer");
  });

  it("offers Retry, which a plain not-configured review does not", () => {
    expect(redTeamRetryOffered(heldVerdict, unavailable)).toBe(true);
    expect(redTeamRetryOffered(heldVerdict, undefined)).toBe(false);
    expect(redTeamRetryOffered({ ...heldVerdict, failureKind: "timeout" }, undefined)).toBe(true);
    expect(redTeamRetryOffered({ ...heldVerdict, available: true }, unavailable)).toBe(false);
    expect(redTeamRetryOffered(undefined, unavailable)).toBe(false);
  });

  it("leaves every existing label unchanged when no receipt is passed", () => {
    expect(redTeamSummaryChip("verdict-panel", heldVerdict).label).toBe("AI critic: not configured");
    expect(redTeamFailureMeta("not_configured").label).toBe("not configured");
    expect(describeRedTeamFailureKind("timeout")).toBe("timeout");
    expect(describeRedTeamFailureKind(undefined, null)).toBe("unavailable");
  });

  it("the card's 'Why your approval is required' block agrees with the chip (strategy-ui-v2)", () => {
    // What the run stores today (src/lib/strategy.ts, the hold of an opening whose review could not run).
    const runHold = {
      code: "initial_red_team" as const,
      title: "Red Team review unavailable",
      summary: `The adversarial review could not run (not configured): ${message} No model critiqued this opening, so it requires your review.`
    };
    const other = { code: "liquidity" as const, title: "Thin book", summary: "Spread (not configured) is wide." };
    const shown = redTeamHoldReasonsForDisplay([runHold, other], unavailable);
    expect(shown[0].summary).toBe(
      `The adversarial review could not run (no independent reviewer): ${message} No model critiqued this opening, so it requires your review.`
    );
    expect(shown[0].title).toBe(runHold.title);
    // Only the Red hold reason is touched, and the stored reason itself is never rewritten.
    expect(shown[1]).toBe(other);
    expect(runHold.summary).toContain("(not configured)");
    // Without the receipt (a plain not-configured seat, or a later review that failed otherwise) the
    // stored wording is shown as it is.
    expect(redTeamHoldReasonsForDisplay([runHold], undefined)[0].summary).toBe(runHold.summary);
    // A retry stores its own wording with no kind label: nothing to change.
    const retryHold = { ...runHold, summary: `The adversarial review could not run: ${message} No model critiqued this opening, so it requires your review.` };
    expect(redTeamHoldReasonsForDisplay([retryHold], unavailable)[0]).toBe(retryHold);
    // An older hold for another cause (Red really was not configured then) keeps its words: the
    // correction applies only to text that quotes this receipt's own message.
    const olderHold = { ...runHold, summary: "The adversarial review could not run (not configured): No Red Team model is configured." };
    expect(redTeamHoldReasonsForDisplay([olderHold], unavailable)[0]).toBe(olderHold);
    // The final-size re-review hold (src/lib/strategy.ts and strategy-execution.ts) is corrected too.
    const finalHold = {
      code: "final_size_red_team" as const,
      title: "Final-size Red review needs your decision",
      summary: `The final broker-adjusted size could not be re-reviewed by Red (not configured): ${message}`
    };
    expect(redTeamHoldReasonsForDisplay([finalHold], unavailable)[0].summary).toBe(
      `The final broker-adjusted size could not be re-reviewed by Red (no independent reviewer): ${message}`
    );
    // The Policy gate line the run stores on the decision.
    expect(redTeamHoldTextForDisplay(`Red Team review unavailable (not configured): ${message}`, unavailable)).toBe(
      `Red Team review unavailable (no independent reviewer): ${message}`
    );
    expect(redTeamHoldTextForDisplay(`Red Team review unavailable (not configured): ${message}`, undefined)).toContain("(not configured)");
    // The card renders the corrected reasons and Policy gate lines.
    const card = readFileSync(new URL("../app/console/components/approval-card.tsx", import.meta.url), "utf8");
    expect(card).toContain("redTeamHoldReasonsForDisplay(proposalHumanReviewReasons(p), redSeatUnavailable)");
    expect(card).toContain("<li key={i}>{redTeamHoldTextForDisplay(r, redSeatUnavailable)}</li>");
  });

  it("the run's hold note says no independent reviewer when the debate result carries the receipt", () => {
    const routed = routeOnAdversaryUnavailable("buy", "not_configured", message, true, true, unavailable);
    expect(routed.holdForHuman).toBe(true);
    expect(routed.note).toContain("RED TEAM FAILED (no independent reviewer)");
    // Without it the note is as before.
    expect(routeOnAdversaryUnavailable("buy", "not_configured", "no model", true, true).note).toContain("RED TEAM FAILED (not configured)");
  });
});
