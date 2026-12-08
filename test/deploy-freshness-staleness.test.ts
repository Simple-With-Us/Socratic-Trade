import { describe, expect, it } from "vitest";
import { isMarketOpen, regularSessionCloseUtcMs } from "../src/lib/market-calendar";
import {
  decideDeployFreshnessStaleness,
  decideDeployFreshnessStalenessFromEnv
} from "../src/lib/deploy-freshness-staleness";

function etDateEdt(isoDate: string, etHour: number, etMinute = 0): Date {
  const utcHour = etHour + 4;
  return new Date(
    `${isoDate}T${String(utcHour).padStart(2, "0")}:${String(etMinute).padStart(2, "0")}:00Z`
  );
}

describe("regularSessionCloseUtcMs", () => {
  it("uses 13:00 ET on NYSE early-close days", () => {
    const blackFriday = new Date("2026-11-27T19:00:00Z");
    expect(isMarketOpen(blackFriday)).toBe(false);
    const fri = new Date("2026-11-27T16:30:00Z");
    expect(isMarketOpen(fri)).toBe(true);
    const closeMs = regularSessionCloseUtcMs(fri);
    expect(closeMs).not.toBeNull();
    const closeDate = new Date(closeMs!);
    expect(closeDate.toISOString()).toBe("2026-11-27T18:00:00.000Z");
  });

  it("returns null on full-close holidays", () => {
    expect(regularSessionCloseUtcMs(new Date("2026-11-26T15:00:00Z"))).toBeNull();
  });
});

describe("decideDeployFreshnessStaleness", () => {
  it("ages weekday RTH merges from commit time (time gate removed 2026-12-07)", () => {
    const commitAt = etDateEdt("2026-06-10", 10, 0);
    const now = etDateEdt("2026-06-10", 11, 30);
    const decision = decideDeployFreshnessStaleness({
      now,
      oldestCommitEpochSec: Math.floor(commitAt.getTime() / 1000),
      staleSeconds: 3600
    });
    expect(decision.verdict).toBe("stale");
    expect(decision.latchReason).toBe("rth-allowed");
    expect(decision.deployDueAnchorMs).toBe(commitAt.getTime());
    expect(decision.effectiveAgeSeconds).toBe(5400);
    expect(decision.rawCommitAgeSeconds).toBe(5400);
  });

  it("ages an RTH merge from the commit, not the close or a drain (Nov 11 class retired with the latch)", () => {
    const commitAt = new Date("2026-11-11T16:55:32Z");
    const now = new Date("2026-11-11T21:36:20Z");
    expect(isMarketOpen(commitAt)).toBe(true);
    expect(isMarketOpen(now)).toBe(false);
    const decision = decideDeployFreshnessStaleness({
      now,
      oldestCommitEpochSec: Math.floor(commitAt.getTime() / 1000),
      staleSeconds: 3600
    });
    expect(decision.verdict).toBe("stale");
    expect(decision.deployDueAnchorMs).toBe(commitAt.getTime());
    expect(decision.effectiveAgeSeconds).toBeGreaterThanOrEqual(3600);
  });

  it("alerts when still undeployed after the grace from commit time", () => {
    const commitAt = etDateEdt("2026-06-10", 10, 0);
    const now = new Date(commitAt.getTime() + 4000 * 1000);
    const decision = decideDeployFreshnessStaleness({
      now,
      oldestCommitEpochSec: Math.floor(commitAt.getTime() / 1000),
      staleSeconds: 3600
    });
    expect(decision.deployDueAnchorMs).toBe(commitAt.getTime());
    expect(decision.verdict).toBe("stale");
    expect(decision.effectiveAgeSeconds).toBeGreaterThanOrEqual(3600);
  });

  it("ages off-hours merges from commit time", () => {
    const commitAt = etDateEdt("2026-06-10", 17, 0);
    const now = new Date(commitAt.getTime() + 5000 * 1000);
    const decision = decideDeployFreshnessStaleness({
      now,
      oldestCommitEpochSec: Math.floor(commitAt.getTime() / 1000),
      staleSeconds: 3600
    });
    expect(decision.latchReason).toBe("non-rth");
    expect(decision.verdict).toBe("stale");
    expect(decision.effectiveAgeSeconds).toBeGreaterThanOrEqual(3600);
  });

  it("does not latch HOTFIX=1 commits", () => {
    const commitAt = etDateEdt("2026-06-10", 10, 0);
    const now = new Date(commitAt.getTime() + 5000 * 1000);
    const decision = decideDeployFreshnessStaleness({
      now,
      oldestCommitEpochSec: Math.floor(commitAt.getTime() / 1000),
      oldestCommitMessage: "HOTFIX=1 prod broker patch",
      staleSeconds: 3600
    });
    expect(decision.verdict).toBe("stale");
    expect(decision.deployDueAnchorMs).toBe(commitAt.getTime());
  });

  it("does not latch when only the expected tip carries HOTFIX=1", () => {
    const commitAt = etDateEdt("2026-06-10", 10, 0);
    const now = new Date(commitAt.getTime() + 5000 * 1000);
    const decision = decideDeployFreshnessStaleness({
      now,
      oldestCommitEpochSec: Math.floor(commitAt.getTime() / 1000),
      oldestCommitMessage: "ordinary change",
      tipCommitMessage: "HOTFIX=1 prod broker patch",
      staleSeconds: 3600
    });
    expect(decision.verdict).toBe("stale");
    expect(decision.deployDueAnchorMs).toBe(commitAt.getTime());
  });

  it("ignores an empty RTH_DEPLOY_LATCH_NOW and keeps the DEPLOY_FRESHNESS_LATCH_NOW pin", () => {
    const commitAt = etDateEdt("2026-06-10", 17, 0);
    const decision = decideDeployFreshnessStalenessFromEnv({
      DEPLOY_FRESHNESS_OLDEST_EPOCH: String(Math.floor(commitAt.getTime() / 1000)),
      DEPLOY_FRESHNESS_STALE_SECONDS: "3600",
      RTH_DEPLOY_LATCH_NOW: "",
      DEPLOY_FRESHNESS_LATCH_NOW: new Date(commitAt.getTime() + 1800 * 1000).toISOString()
    });
    expect(decision.rawCommitAgeSeconds).toBe(1800);
    expect(decision.verdict).toBe("in-flight");
  });
});
