// ST-4692 (Dec 23, 2026): a run that kept no proposal is not one thing.
//
// "completed" used to cover every ordinary close, so a run whose Green reply
// could not be read, a run that read its evidence on a degraded or stale
// retrieval, and a run that evaluated the market and deliberately chose
// nothing all looked identical on the API, the console and the iOS app.
//
// These cases pin the four states apart, the labels each surface shows, the
// evidence rule that separates a clean hold from a degraded one, and the
// auto-tune gate that has to keep behaving exactly as it did.
import { describe, expect, it } from "vitest";

import { shouldAutoTuneAfterStrategyRun } from "../src/lib/scheduler";
import {
  isStrategyRunFinishedEvaluation,
  isStrategyRunSkipStatus,
  strategyRunEvidenceDegraded,
  strategyRunOutcomeClass,
  strategyRunStatusLabel
} from "../src/lib/strategy-run-status";

const NO_PROPOSAL_STATUSES = ["no_proposals", "no_proposals_degraded", "no_valid_result"] as const;

describe("ST-4692: the four states of a run that kept no proposal", () => {
  it("tells a completed review, a clean hold, a degraded hold and no result apart", () => {
    expect(strategyRunOutcomeClass("completed")).toBe("review");
    expect(strategyRunOutcomeClass("no_proposals")).toBe("empty_healthy");
    expect(strategyRunOutcomeClass("no_proposals_degraded")).toBe("empty_degraded");
    expect(strategyRunOutcomeClass("no_valid_result")).toBe("no_result");
  });

  it("still tells a skip, a failure and a run in flight apart from them", () => {
    expect(strategyRunOutcomeClass("skipped_budget")).toBe("skip");
    expect(strategyRunOutcomeClass("skipped_market_closed")).toBe("skip");
    expect(strategyRunOutcomeClass("skipped_broker_unhealthy")).toBe("skip");
    expect(strategyRunOutcomeClass("failed")).toBe("failed");
    expect(strategyRunOutcomeClass("running")).toBe("running");
  });

  it("labels each state in Title Case, the way the chips show it", () => {
    expect(strategyRunStatusLabel("completed")).toBe("Completed");
    expect(strategyRunStatusLabel("no_proposals")).toBe("No Proposals");
    expect(strategyRunStatusLabel("no_proposals_degraded")).toBe("No Proposals · Degraded");
    expect(strategyRunStatusLabel("no_valid_result")).toBe("No Valid Result");
  });

  it("does not mistake a no-proposal run for a pre-decision skip", () => {
    for (const status of NO_PROPOSAL_STATUSES) {
      expect(isStrategyRunSkipStatus(status)).toBe(false);
      expect(isStrategyRunFinishedEvaluation(status)).toBe(true);
    }
    expect(isStrategyRunFinishedEvaluation("completed")).toBe(true);
    expect(isStrategyRunFinishedEvaluation("skipped_budget")).toBe(false);
    expect(isStrategyRunFinishedEvaluation("failed")).toBe(false);
  });
});

describe("ST-4692: the evidence rule that separates a clean hold from a degraded one", () => {
  it("calls a lookup failure, a degraded pass and a skipped pass degraded", () => {
    expect(strategyRunEvidenceDegraded({ retrievalStatuses: [{ status: "lookup_failed" }] })).toBe(true);
    expect(strategyRunEvidenceDegraded({ retrievalStatuses: [{ status: "degraded" }] })).toBe(true);
    expect(strategyRunEvidenceDegraded({ retrievalStatuses: [{ status: "budget_skipped" }] })).toBe(true);
  });

  it("calls a clean read clean", () => {
    expect(strategyRunEvidenceDegraded({ retrievalStatuses: [{ status: "ok" }] })).toBe(false);
    expect(strategyRunEvidenceDegraded({ retrievalStatuses: [{ status: "no_memory" }] })).toBe(false);
    expect(strategyRunEvidenceDegraded({ retrievalStatuses: [{ status: "ok_empty" }] })).toBe(false);
    expect(strategyRunEvidenceDegraded({ retrievalStatuses: [{ status: "flag_off" }] })).toBe(false);
    expect(strategyRunEvidenceDegraded({ retrievalStatuses: [] })).toBe(false);
    expect(strategyRunEvidenceDegraded({})).toBe(false);
  });

  it("calls a stale gather degraded, because the read was not current", () => {
    expect(strategyRunEvidenceDegraded({ staleGather: true })).toBe(true);
    expect(strategyRunEvidenceDegraded({ staleGather: true, retrievalStatuses: [{ status: "ok" }] })).toBe(true);
  });
});

describe("ST-4692: the auto-tune gate keeps its old behaviour", () => {
  it("tunes after a finished evaluation, including a run that kept no proposal", () => {
    expect(shouldAutoTuneAfterStrategyRun({ status: "completed" })).toBe(true);
    for (const status of NO_PROPOSAL_STATUSES) {
      expect(shouldAutoTuneAfterStrategyRun({ status })).toBe(true);
    }
  });

  it("does not tune after a pre-decision skip or a failure", () => {
    expect(shouldAutoTuneAfterStrategyRun({ status: "skipped_budget" })).toBe(false);
    expect(shouldAutoTuneAfterStrategyRun({ status: "skipped_market_closed" })).toBe(false);
    expect(shouldAutoTuneAfterStrategyRun({ status: "skipped_broker_unhealthy" })).toBe(false);
    expect(shouldAutoTuneAfterStrategyRun({ status: "failed" })).toBe(false);
  });
});
