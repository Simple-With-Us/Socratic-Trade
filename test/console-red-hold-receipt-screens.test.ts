/**
 * ST-4692 review (wave3-07 handoffs 3 and 4, lead decisions D1 and D2): a review held because the
 * Red Team had no reviewer independent of the proposer keeps failureKind "not_configured", and the
 * seat's receipt (proposal.modelSelection.red.unavailable) says what really happened.  The approval
 * card already reads it; the console home page's proposal sheet and the decision trace page used to
 * call the Red failure helpers without it, and the run's own uppercase "⚠ RED TEAM FAILED" note was
 * never split off the thesis, so those screens kept saying "not configured".
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { deterministicOutcomePresentation, redSeatReceipt, splitThesisRationale } from "../app/console/lib/thesis";
import { routeOnAdversaryUnavailable } from "../src/lib/red-team-routing";

const message =
  "The Red Team model set holds no model other than the one that proposed this trade (gpt-6-luna).  The opening is held for your approval.";
const unavailable = { reason: "only_proposer" as const, message };

// What the run stores today (src/lib/strategy.ts): the routing note, built by the real helper.
const routingNote = routeOnAdversaryUnavailable("buy", "not_configured", message, true, false).note;

describe("the run's Red outage note is split off the thesis", () => {
  it("drops the note from the receipts, but keeps a receipt the run appended after it", () => {
    const green = "NVDA is a quality-momentum setup.";
    const rationale = `${green}\n\n[Sizing] Equal-risk cap trimmed $500 to $400.${routingNote}\n\nRationale-diversity gate: two proposals repeated one thesis. Routed to human approval.`;
    expect(routingNote).toContain("⚠ RED TEAM FAILED (not configured)");
    expect(splitThesisRationale(rationale, green)).toEqual({
      greenTeam: green,
      checks: "[Sizing] Equal-risk cap trimmed $500 to $400.\n\nRationale-diversity gate: two proposals repeated one thesis. Routed to human approval."
    });
  });

  it("keeps the note out of a legacy row's Green Team text (no stored green rationale)", () => {
    const parts = splitThesisRationale(`Green and sizing text.${routingNote}`);
    expect(parts).toEqual({ greenTeam: "Green and sizing text." });
    expect(JSON.stringify(parts)).not.toContain("RED TEAM FAILED");
  });

  it("still cuts at the existing Red markers after the note is removed", () => {
    const rationale = `Green.${routingNote}\n\nRed Team review — approved at full size: sound.`;
    expect(splitThesisRationale(rationale, "Green.")).toEqual({ greenTeam: "Green." });
  });
});

describe("the deterministic outcome reads the receipt", () => {
  const decision = {
    approved: false,
    reasons: [
      "Spread (not configured) is wide.",
      `Red Team review unavailable (not configured): ${message}`
    ]
  };

  it("says no independent reviewer on the Red policy line only, and only with the receipt", () => {
    const shown = deterministicOutcomePresentation("proposed", decision, unavailable);
    expect(shown?.body).toBe(`Spread (not configured) is wide. Red Team review unavailable (no independent reviewer): ${message}`);
    expect(deterministicOutcomePresentation("proposed", decision)?.body).toBe(decision.reasons.join(" "));
    expect(deterministicOutcomePresentation("proposed", decision, null)?.body).toBe(decision.reasons.join(" "));
  });
});

describe("the decision trace payload's receipt", () => {
  it("accepts only a receipt with a reason and a message", () => {
    // CHANGED (Kody finding on ST#5537): the receipt is parsed with zod, so the result is an equal
    // copy of the two fields the type has (reason, message), not the same object.
    expect(redSeatReceipt(unavailable)).toEqual(unavailable);
    // A reason code this build does not know is refused like any other malformed receipt.
    for (const bad of [
      undefined,
      null,
      "only_proposer",
      {},
      { reason: "only_proposer" },
      { reason: "only_proposer", message: "  " },
      { reason: 1, message },
      { reason: "made_up", message }
    ]) {
      expect(redSeatReceipt(bad), JSON.stringify(bad)).toBeUndefined();
    }
  });
});

describe("the console screens pass the receipt to every Red failure helper", () => {
  const home = readFileSync(new URL("../app/console/page.tsx", import.meta.url), "utf8");
  const trace = readFileSync(new URL("../app/console/decisions/[id]/page.tsx", import.meta.url), "utf8");

  it("home page proposal sheet", () => {
    expect(home).toContain("const redSeatUnavailable = proposal?.modelSelection?.red?.unavailable;");
    expect(home).toContain("deterministicOutcomePresentation(status, decision?.policyDecision, redSeatUnavailable)");
    expect(home).not.toMatch(/redTeamFailureMeta\([^,()]*\)/);
    expect(home.match(/redTeamFailureMeta\(redTeam\.failureKind, redSeatUnavailable\)/g)?.length).toBe(2);
  });

  it("decision trace page", () => {
    expect(trace).toContain("redSeatReceipt(payload.redSeatUnavailable)");
    expect(trace).not.toMatch(/redTeamFailureMeta\([^,()]*\)/);
    expect(trace.match(/redTeamFailureMeta\(decision\.redTeamVerdict\.failureKind, redSeatUnavailable\)/g)?.length).toBe(2);
    expect(trace).toContain("redTeamHoldTextForDisplay(decision.rationale, redSeatUnavailable)");
  });
});
