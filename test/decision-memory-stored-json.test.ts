/**
 * ST-4692 Kody review (thread D): decision-memory hydration reads `socratic_decisions.red_team` and
 * `.outcome` through validating readers instead of casting the stored JSON to its type.
 *
 * What these tests pin, and why:
 *  1. No known field is stripped: a complete stored verdict and outcome read back whole.
 *  2. Tolerance is unchanged: any JSON object is still a verdict, and a missing or wrong-typed field
 *     reads exactly as the readers already treated it (a legacy verdict with only `rejected` is
 *     still a veto; `available` is false only when it says so).
 *  3. A realized P&L or a fill-priced horizon row still makes the outcome basis "fill".
 *  4. One bad horizon row is dropped on its own; the ladder keeps the rest.
 *  5. A value that is not a JSON object (an array, null, a broken text) is absent and never throws.
 *  6. End to end, a legacy row written straight to SQLite hydrates a card as before.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SocraticDecisionCase, TradeProposal } from "../src/lib/types";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-decision-memory-stored-json-${randomUUID()}.db`)}`;
});

const hydration = () => import("../src/lib/decision-memory-hydration");
const facts = () => import("../src/lib/decision-memory-facts");

const FULL_VERDICT: NonNullable<TradeProposal["redTeamVerdict"]> = {
  verdict: "approve-at-half",
  rejected: false,
  available: true,
  reason: "Size is too large for the liquidity.",
  model: "anthropic/claude-sonnet-latest",
  trigger: "notional",
  overridden: true,
  humanOverrideApplied: false
};

const FULL_OUTCOME: NonNullable<SocraticDecisionCase["outcome"]> = {
  status: "won",
  returnPct: 4.2,
  pnlUsd: 21,
  alphaStatus: "won",
  alphaPct: 1.1,
  sniperAccuracy: { stopHit: false, takeProfitHit: true, priceBasis: "daily_close" },
  note: "Matured at one week.",
  measuredAt: "2026-10-08T20:00:00.000Z",
  outcomes: [
    { horizon: "15m", resolution: "unresolvable", reason: "no_intraday_source", maturedAt: "2026-10-01T15:00:00.000Z" },
    {
      horizon: "1d",
      resolution: "ok",
      returnPct: 1.2,
      spyExcessPct: 0.4,
      benchmarkBasis: "^GSPC",
      altReturnPct: 0.2,
      maturedAt: "2026-10-02T20:00:00.000Z",
      priceBasis: "fill->daily_close"
    }
  ]
};

describe("readStoredRedTeamVerdict", () => {
  it("reads a complete stored verdict back whole (no known field stripped)", async () => {
    const { readStoredRedTeamVerdict } = await hydration();
    expect(readStoredRedTeamVerdict(JSON.stringify(FULL_VERDICT))).toEqual(FULL_VERDICT);
    const unavailable = { verdict: "reject", rejected: true, available: false, reason: "timed out", failureKind: "timeout" };
    expect(readStoredRedTeamVerdict(JSON.stringify(unavailable))).toEqual(unavailable);
  });

  it("keeps a legacy verdict with only `rejected` a veto, and any object a verdict", async () => {
    const { readStoredRedTeamVerdict } = await hydration();
    const { decisionRedVerdict, redReviewFlags } = await facts();
    const legacy = readStoredRedTeamVerdict(JSON.stringify({ rejected: true, reason: "Old veto." }));
    expect(legacy).toEqual({ rejected: true, available: true, reason: "Old veto." });
    expect(decisionRedVerdict(legacy)).toBe("reject");
    const empty = readStoredRedTeamVerdict("{}");
    expect(empty).toEqual({ rejected: false, available: true, reason: "" });
    expect(decisionRedVerdict(empty)).toBe("approve");
    expect(decisionRedVerdict(readStoredRedTeamVerdict(JSON.stringify({ available: false })))).toBe("unavailable");
    // A wrong-typed field reads as absent, exactly as the readers treated it before.
    const wrong = readStoredRedTeamVerdict(
      JSON.stringify({ verdict: "maybe", rejected: "yes", available: "no", reason: 7, model: 7, overridden: "true", humanOverrideApplied: 1 })
    );
    expect(wrong).toEqual({ rejected: false, available: true, reason: "" });
    expect(decisionRedVerdict(wrong)).toBe("approve");
    expect(redReviewFlags({ verdict: wrong })).toEqual({ agentOverride: false, ownerOverride: false, halfNotApplied: false });
  });

  it("is absent, never a throw, for anything that is not a JSON object", async () => {
    const { readStoredRedTeamVerdict } = await hydration();
    for (const value of ["[]", "[1,2]", "null", "5", '"text"', "{not json", "", undefined, null, 5, {}]) {
      expect(readStoredRedTeamVerdict(value), String(value)).toBeUndefined();
    }
  });
});

describe("readStoredDecisionOutcome", () => {
  it("reads a complete stored outcome back whole (no known field stripped)", async () => {
    const { readStoredDecisionOutcome } = await hydration();
    expect(readStoredDecisionOutcome(JSON.stringify(FULL_OUTCOME))).toEqual(FULL_OUTCOME);
  });

  it("keeps a realized P&L or a fill-priced row as a fill, and reads missing rows as none", async () => {
    const { readStoredDecisionOutcome } = await hydration();
    const { decisionOutcomeBasis, outcomeEvidenceBasis } = await facts();
    const realized = readStoredDecisionOutcome(JSON.stringify({ status: "won", pnlUsd: 12.5 }));
    expect(realized).toEqual({ status: "won", pnlUsd: 12.5, outcomes: [] });
    expect(outcomeEvidenceBasis(realized)).toBe("fill");
    expect(decisionOutcomeBasis("rejected", realized)).toBe("fill");
    const notAList = readStoredDecisionOutcome(JSON.stringify({ status: "open", outcomes: "x" }));
    expect(notAList).toEqual({ status: "open", outcomes: [] });
    const counterfactual = readStoredDecisionOutcome(
      JSON.stringify({ status: "lost", outcomes: [{ horizon: "1w", resolution: "ok", returnPct: -2, priceBasis: "ref_price->daily_close" }] })
    );
    expect(outcomeEvidenceBasis(counterfactual)).toBe("counterfactual");
  });

  it("drops one bad horizon row on its own and keeps the ladder", async () => {
    const { readStoredDecisionOutcome } = await hydration();
    const { formatHorizonLadder } = await facts();
    const good1d = { horizon: "1d", resolution: "ok", returnPct: 1.2, spyExcessPct: 0.4 };
    const good1w = { horizon: "1w", resolution: "ok", returnPct: 4.2 };
    const outcome = readStoredDecisionOutcome(
      JSON.stringify({
        status: "won",
        outcomes: [good1d, { horizon: "5y", resolution: "ok", returnPct: 9 }, "junk", null, { resolution: "ok" }, { ...good1w, returnPct: "4.2" }, good1w]
      })
    );
    expect(outcome?.outcomes).toEqual([good1d, { horizon: "1w", resolution: "ok" }, good1w]);
    expect(formatHorizonLadder(outcome?.outcomes, { includeUnresolvable: false })).toBe("1d +1.2% (vs bench +0.4%), 1w +4.2%");
  });

  it("is absent, never a throw, without one of the six statuses or a JSON object", async () => {
    const { readStoredDecisionOutcome } = await hydration();
    for (const value of [
      JSON.stringify({ outcomes: [] }),
      JSON.stringify({ status: "matured" }),
      JSON.stringify({ status: 3 }),
      "[]",
      "null",
      "{not json",
      "",
      undefined,
      null
    ]) {
      expect(readStoredDecisionOutcome(value), String(value)).toBeUndefined();
    }
  });
});

describe("hydration from rows written straight to SQLite", () => {
  it("hydrates a legacy verdict and an outcome with one junk row as before", async () => {
    const { upsertSocraticDecisionCase, getDb } = await import("../src/lib/db");
    const { hydrateDecisionMemoryChunks } = await hydration();
    const userId = `u-stored-json-${randomUUID().slice(0, 8)}`;
    const id = upsertSocraticDecisionCase({
      userId,
      runId: `run-${randomUUID()}`,
      proposalId: `prop-${randomUUID()}`,
      symbol: "AMD",
      side: "buy",
      status: "rejected",
      authority: "decide",
      thesis: "Value",
      rationale: "Short.",
      action: "BUY AMD $500"
    });
    getDb()
      .prepare("UPDATE socratic_decisions SET red_team = ?, outcome = ? WHERE id = ? AND user_id = ?")
      .run(
        JSON.stringify({ rejected: true, reason: "Old veto." }),
        JSON.stringify({ status: "won", pnlUsd: 3, outcomes: ["junk", { horizon: "1d", resolution: "ok", returnPct: 1.5 }] }),
        id,
        userId
      );
    const [hydrated] = hydrateDecisionMemoryChunks(
      [{ doc_type: "socratic-decision", text: "Socratic institutional memory case", metadata: { decision_id: id } }],
      { userId }
    );
    expect(hydrated?.metadata).toMatchObject({
      memory_hydrated: "decision",
      red_verdict: "reject",
      critic_argument: "Old veto.",
      outcome_status: "won",
      outcome_basis: "fill",
      outcome_horizons: "1d +1.5%"
    });

    // A verdict column that is not a JSON object is no verdict, as before.
    getDb().prepare("UPDATE socratic_decisions SET red_team = ? WHERE id = ? AND user_id = ?").run("[1,2]", id, userId);
    const [again] = hydrateDecisionMemoryChunks(
      [{ doc_type: "socratic-decision", text: "Socratic institutional memory case", metadata: { decision_id: id } }],
      { userId }
    );
    expect(again?.metadata).toMatchObject({ red_verdict: "not-reviewed" });
    expect(again?.metadata).not.toHaveProperty("critic_argument");
  });
});
