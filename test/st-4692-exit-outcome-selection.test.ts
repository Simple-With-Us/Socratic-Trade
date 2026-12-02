// ST-4692 F7 (lead decision D10): an executed EXIT (a sell or cover fill) opens no lot, so the
// outcome engine never grades it and its outcome stays 'open' for good.  Every maturation pass used
// to re-measure it, rewrite the same outcome, write a fresh socratic_outcome_recorded receipt and
// re-index its memory vector.  Once its four horizons are terminal it is no longer selected: a
// second pass writes nothing and re-indexes nothing.  No grade is invented.
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OHLCBar } from "../src/lib/indicators";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-exit-outcome-selection-${randomUUID()}.db`)}`;
});

const indexed = vi.hoisted(() => ({ decisionIds: [] as string[] }));

// The re-index the outcome writer awaits (db-socratic.ts writeSocraticDecisionOutcome), counted.
vi.mock("../src/lib/socratic-memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/socratic-memory")>();
  return {
    ...actual,
    indexSocraticDecisionMemory: vi.fn(async (decision: { id: string }) => {
      indexed.decisionIds.push(decision.id);
    })
  };
});

vi.mock("../src/lib/vector-db", () => ({
  getCurrentVectorProviderAuthority: async () => "provider:test",
  managedVectorLedgerAuthority: () => "ledger:test",
  storeContexts: async (documents: unknown[]) => ({ attempted: documents.length, indexed: documents.length })
}));

beforeEach(() => {
  indexed.decisionIds.length = 0;
});

const BARS: Record<string, OHLCBar[]> = {
  AAPL: [
    { time: "2026-06-05", close: 95 },
    { time: "2026-06-10", close: 100 },
    { time: "2026-06-11", close: 104 },
    { time: "2026-06-17", close: 115 }
  ],
  SPY: [
    { time: "2026-06-05", close: 498 },
    { time: "2026-06-10", close: 500 },
    { time: "2026-06-11", close: 505 },
    { time: "2026-06-17", close: 510 }
  ]
};
const fetchOHLC = async (symbol: string): Promise<OHLCBar[] | null> => BARS[symbol] ?? null;
const PASS_1 = Date.parse("2026-06-20T00:00:00.000Z");
// Past the default 6h recheck window, so pass 2 WOULD re-select every still-open case.
const PASS_2 = PASS_1 + 7 * 60 * 60_000;

async function seedUser(): Promise<{ userId: string; accountId: string }> {
  const { upsertConnectedAccount } = await import("../src/lib/db");
  const userId = `exit-sel-${randomUUID()}`;
  const accountId = randomUUID();
  upsertConnectedAccount({ id: accountId, userId, broker: "test", environment: "paper", accountNumber: "EXIT-ACCT", label: "Exit", isActive: true });
  return { userId, accountId };
}

async function seedPosition(userId: string, accountId: string, opts: { exitStatus?: "filled" | "placed"; keepOpen?: boolean } = {}) {
  const { insertFillEvent, upsertSocraticDecisionCase } = await import("../src/lib/db");
  // The opening buy (its own decision is not part of this test).
  insertFillEvent({
    userId,
    proposalId: `open-${randomUUID()}`,
    accountNumber: "EXIT-ACCT",
    source: "paper",
    symbol: "AAPL",
    side: "buy",
    quantity: 10,
    price: 95,
    notional: 950,
    status: "filled",
    filledAt: "2026-06-05T14:30:00.000Z"
  });
  const exitId = `exit-${randomUUID()}`;
  upsertSocraticDecisionCase({
    userId,
    connectedAccountId: accountId,
    runId: `run-${randomUUID()}`,
    proposalId: exitId,
    accountNumber: "EXIT-ACCT",
    symbol: "AAPL",
    side: "sell",
    status: opts.exitStatus ?? "filled",
    authority: "decide",
    thesis: "Risk-Exit",
    rationale: "Take profit into resistance.",
    action: "SELL AAPL 10",
    thesisTag: "Risk-Exit"
  });
  insertFillEvent({
    userId,
    proposalId: exitId,
    accountNumber: "EXIT-ACCT",
    source: "paper",
    symbol: "AAPL",
    side: "sell",
    quantity: 10,
    price: 100,
    notional: 1000,
    status: "filled",
    filledAt: "2026-06-10T14:30:00.000Z"
  });
  return exitId;
}

async function outcomeReceipts(userId: string, decisionId: string): Promise<number> {
  const { getDb } = await import("../src/lib/db");
  return (
    getDb()
      .prepare("SELECT COUNT(*) AS n FROM audit_events WHERE user_id = ? AND kind = 'socratic_outcome_recorded' AND json_extract(payload, '$.decisionId') = ?")
      .get(userId, decisionId) as { n: number }
  ).n;
}

describe("executed exits and the maturation queue (ST-4692 F7)", () => {
  it("measures an exit once, then a later pass over the unchanged exit writes nothing and re-indexes nothing", async () => {
    const { userId, accountId } = await seedUser();
    const exitId = await seedPosition(userId, accountId);
    const { getDb, getSocraticDecisionCase } = await import("../src/lib/db");
    const { matureSocraticDecisionOutcomes } = await import("../src/lib/outcome-engine");

    // Pass 1: a brand-new exit (outcome NULL) IS selected and measured.
    const first = await matureSocraticDecisionOutcomes(userId, { now: PASS_1, fetchOHLC, fetchQuote: async () => undefined, lessonBatchCap: 0 });
    expect(first.scanned).toBe(1);
    expect(first.measured).toBe(1);
    const measured = getSocraticDecisionCase(exitId, userId)!;
    // Never graded: still 'open', four terminal horizons, and a note that does not say "still open".
    expect(measured.outcome?.status).toBe("open");
    expect(measured.outcome?.outcomes.map((row) => row.horizon)).toEqual(["15m", "1h", "1d", "1w"]);
    expect(measured.outcome?.note).toBe("Exit filled; not graded; horizons are the move after the exit (positive = the exit was right).");
    expect(measured.outcome?.note).not.toContain("Position still open");
    expect(indexed.decisionIds.filter((id) => id === exitId)).toHaveLength(1);
    expect(await outcomeReceipts(userId, exitId)).toBe(1);
    const rowBefore = getDb().prepare("SELECT outcome, updated_at FROM socratic_decisions WHERE id = ? AND user_id = ?").get(exitId, userId);

    // Pass 2, past the recheck window: the exit is not selected at all.
    const second = await matureSocraticDecisionOutcomes(userId, { now: PASS_2, fetchOHLC, fetchQuote: async () => undefined, lessonBatchCap: 0 });
    expect(second.scanned).toBe(0);
    expect(second.measured).toBe(0);
    expect(indexed.decisionIds.filter((id) => id === exitId)).toHaveLength(1);
    expect(await outcomeReceipts(userId, exitId)).toBe(1);
    expect(getDb().prepare("SELECT outcome, updated_at FROM socratic_decisions WHERE id = ? AND user_id = ?").get(exitId, userId)).toEqual(rowBefore);
    // ...and no lesson is ever owed for it (no grade, no terminal status).
    expect(getSocraticDecisionCase(exitId, userId)!.outcome?.status).toBe("open");
  });

  it("keeps selecting an exit whose horizons are not all terminal yet, and every other open case", async () => {
    const { userId, accountId } = await seedUser();
    const exitId = await seedPosition(userId, accountId, { exitStatus: "placed" });
    const { listSocraticDecisionCasesNeedingOutcome, upsertSocraticDecisionCase, getSocraticDecisionCase } = await import("../src/lib/db");
    const exit = getSocraticDecisionCase(exitId, userId)!;
    const measuredAt = "2026-06-10T20:00:00.000Z";
    // Two terminal horizons so far: still owed.
    upsertSocraticDecisionCase({
      ...exit,
      userId,
      outcome: {
        status: "open",
        measuredAt,
        outcomes: [
          { horizon: "15m", resolution: "unresolvable", reason: "no_intraday_source" },
          { horizon: "1h", resolution: "unresolvable", reason: "no_intraday_source" }
        ]
      }
    });
    // An open BUY with all four horizons (its lot has not closed): still re-measured, as before.
    const buyId = `buy-${randomUUID()}`;
    upsertSocraticDecisionCase({
      userId,
      connectedAccountId: accountId,
      proposalId: buyId,
      symbol: "MSFT",
      side: "buy",
      status: "filled",
      authority: "decide",
      thesis: "Momentum",
      rationale: "Breakout.",
      action: "BUY MSFT $500",
      outcome: {
        status: "open",
        measuredAt,
        outcomes: (["15m", "1h", "1d", "1w"] as const).map((horizon) => ({ horizon, resolution: "unresolvable" as const, reason: "no_intraday_source" }))
      }
    });
    // A row with no side and four horizons (a NULL side must never drop a row from the queue).
    const sidelessId = `sideless-${randomUUID()}`;
    upsertSocraticDecisionCase({
      userId,
      proposalId: sidelessId,
      symbol: "NVDA",
      status: "blocked",
      authority: "decide",
      thesis: "Value",
      rationale: "Blocked.",
      action: "BUY NVDA",
      outcome: {
        status: "open",
        measuredAt,
        outcomes: (["15m", "1h", "1d", "1w"] as const).map((horizon) => ({ horizon, resolution: "unresolvable" as const, reason: "no_intraday_source" }))
      }
    });
    // A completed exit, for contrast: not selected.
    const doneExitId = `done-exit-${randomUUID()}`;
    upsertSocraticDecisionCase({
      userId,
      proposalId: doneExitId,
      symbol: "AMD",
      side: "cover",
      status: "filled",
      authority: "decide",
      thesis: "Cover",
      rationale: "Cover the short.",
      action: "COVER AMD",
      outcome: {
        status: "open",
        measuredAt,
        outcomes: (["15m", "1h", "1d", "1w"] as const).map((horizon) => ({ horizon, resolution: "unresolvable" as const, reason: "no_intraday_source" }))
      }
    });

    const ids = listSocraticDecisionCasesNeedingOutcome(userId, { limit: 50, measuredBefore: new Date(PASS_2).toISOString() }).map((c) => c.id);
    expect(ids).toContain(exitId);
    expect(ids).toContain(buyId);
    expect(ids).toContain(sidelessId);
    expect(ids).not.toContain(doneExitId);
  });
});
