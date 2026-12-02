/**
 * ST-4692 lead decision D11: scripts/ops/backfill-veto-decision-cases.ts.
 *
 * What these tests pin:
 *  1. The dry run counts the gap (vetoed openings with no decision case) and every reason a veto
 *     is left out, and writes NOTHING.
 *  2. `--apply` goes through the live veto writer (recordRedVetoDecisionRow) and its id scheme,
 *     one case per idea, pointing at the newest veto and dated at the first.
 *  3. The live writer dates the case at the veto (ST-4692 F5: recordRedVetoDecisionRow's
 *     `decidedAt`, bound to created_at on INSERT only).  A writer that ever stops honouring it gets
 *     the case rolled back and the run stopped, with the reason: a historical veto dated today
 *     would top every newest-first list.
 *  4. Once written, the case is graded by the EXISTING outcome engine from its existing
 *     counterfactual row and indexed by the normal indexer; its analog card reads as a veto with a
 *     counterfactual outcome.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { OHLCBar } from "../src/lib/indicators";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-veto-backfill-${randomUUID()}.db`)}`;
});

const stored = vi.hoisted(() => ({ documents: [] as Array<{ text: string; metadata: Record<string, unknown> }> }));

// Capture the decision-memory index writes without any provider.
vi.mock("../src/lib/vector-db", () => ({
  getCurrentVectorProviderAuthority: async () => "provider:test",
  managedVectorLedgerAuthority: () => "ledger:test",
  storeContexts: async (documents: Array<{ text: string; metadata: Record<string, unknown> }>) => {
    stored.documents.push(...documents);
    return { attempted: documents.length, indexed: documents.length };
  }
}));

// The live writer, wrapped so one test can stand in for the handed-off decided-at support.
vi.mock("../src/lib/red-veto-decision", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/red-veto-decision")>();
  return { ...actual, recordRedVetoDecisionRow: vi.fn(actual.recordRedVetoDecisionRow) };
});

afterEach(async () => {
  const vetoModule = await import("../src/lib/red-veto-decision");
  const actual = await vi.importActual<typeof import("../src/lib/red-veto-decision")>("../src/lib/red-veto-decision");
  vi.mocked(vetoModule.recordRedVetoDecisionRow).mockImplementation(actual.recordRedVetoDecisionRow);
});

const REJECT = { verdict: "reject", rejected: true, available: true, reason: "Overbought into resistance.", model: "claude-sonnet-latest", trigger: "all_openings" };

async function seedRun(userId: string, runId: string): Promise<void> {
  const { getDb } = await import("../src/lib/db");
  getDb()
    .prepare("INSERT INTO strategy_runs (id, user_id, connected_account_id, account_number, started_at, finished_at, status) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(runId, userId, null, "ACCT-VETO", "2026-09-10T13:55:00.000Z", "2026-09-10T14:20:00.000Z", "completed");
}

async function seedVeto(
  userId: string,
  runId: string,
  createdAt: string,
  proposal: Record<string, unknown>,
  status = "rejected_by_red_team"
): Promise<string> {
  const { insertProposal, getDb } = await import("../src/lib/db");
  const id = randomUUID();
  insertProposal({
    userId,
    id,
    runId,
    accountNumber: "ACCT-VETO",
    proposal: {
      symbol: "AAPL",
      side: "buy",
      type: "limit",
      dollarAmount: 500,
      referencePrice: 100,
      timeInForce: "gfd",
      marketHours: "regular_hours",
      rationale: "Breakout with volume.",
      greenTeamRationale: "Breakout with volume.",
      tradeThesisTag: "Momentum",
      entryMarketRegime: "Risk-On",
      confidenceScore: 0.72,
      proposedByModel: "gemini-4-neon",
      reviewedByModel: "claude-sonnet-latest",
      redTeamVerdict: REJECT,
      ...proposal
    },
    decision: { approved: false, reasons: [`red_team_veto: ${REJECT.reason}`] },
    status
  });
  // Fixed veto times, so "dated at the first veto" is checkable.
  getDb().prepare("UPDATE trade_proposals SET created_at = ? WHERE id = ?").run(createdAt, id);
  return id;
}

async function seedCounterfactual(userId: string, runId: string, symbol: string, snapshotAt: string, matured: boolean): Promise<void> {
  const { insertSkippedCounterfactualCandidate, markSkippedCounterfactualMatured } = await import("../src/lib/db");
  insertSkippedCounterfactualCandidate({ userId, runId, symbol, side: "buy", snapshotAt, refPrice: 100, horizonDays: 5, targetDate: "2026-09-17" });
  if (matured) {
    markSkippedCounterfactualMatured({ id: `${userId}:${runId}:${symbol}:5`, userId, exitDate: "2026-09-17", exitPrice: 97, returnPct: -3 });
  }
}

async function decisionCount(userId: string): Promise<number> {
  const { getDb } = await import("../src/lib/db");
  return (getDb().prepare("SELECT COUNT(*) AS n FROM socratic_decisions WHERE user_id = ?").get(userId) as { n: number }).n;
}

/** One user's history: the gap, plus one veto for each reason the script leaves a veto out. */
async function seedHistory() {
  const { upsertSocraticDecisionCase } = await import("../src/lib/db");
  const actual = await vi.importActual<typeof import("../src/lib/red-veto-decision")>("../src/lib/red-veto-decision");
  const userId = `u-veto-backfill-${randomUUID().slice(0, 8)}`;
  const run = `run-${randomUUID().slice(0, 8)}`;
  const goneRun = `run-gone-${randomUUID().slice(0, 8)}`;
  await seedRun(userId, run);

  // The gap: one idea vetoed twice in one run (a run retry regenerated it), with a matured counterfactual.
  const first = await seedVeto(userId, run, "2026-09-10T14:00:00.000Z", {});
  const second = await seedVeto(userId, run, "2026-09-10T14:05:00.000Z", { rationale: "Breakout with volume, retried." });
  await seedCounterfactual(userId, run, "AAPL", "2026-09-10T14:00:00.000Z", true);
  // An exit: the live path records openings only.
  await seedVeto(userId, run, "2026-09-10T14:06:00.000Z", { symbol: "QCOM", side: "sell", tradeThesisTag: "Risk-Exit" });
  // Already has a decision case (written by the run itself); it also gives the run its authority.
  const withCase = await seedVeto(userId, run, "2026-09-10T14:07:00.000Z", { symbol: "MSFT" });
  upsertSocraticDecisionCase({
    userId,
    runId: run,
    proposalId: withCase,
    symbol: "MSFT",
    side: "buy",
    status: "rejected",
    authority: "decide",
    thesis: "Momentum",
    rationale: "Breakout.",
    action: "BUY MSFT $500",
    thesisTag: "Momentum"
  });
  // No counterfactual row: the engine could never grade it.
  await seedVeto(userId, run, "2026-09-10T14:08:00.000Z", { symbol: "TSLA" });
  // Its strategy run row is gone: the account cannot be resolved.
  await seedVeto(userId, goneRun, "2026-09-10T14:09:00.000Z", { symbol: "NVDA" });
  await seedCounterfactual(userId, goneRun, "NVDA", "2026-09-10T14:09:00.000Z", true);
  // Its idea already has a live red-veto case (another proposal of the same run, symbol, side and thesis).
  const covered = await seedVeto(userId, run, "2026-09-10T14:10:00.000Z", { symbol: "META" });
  await seedCounterfactual(userId, run, "META", "2026-09-10T14:10:00.000Z", false);
  actual.recordRedVetoDecisionRow({
    userId,
    runId: run,
    proposalId: `live-${randomUUID().slice(0, 8)}`,
    authority: "decide",
    proposal: { symbol: "META", side: "buy", rationale: "Live veto.", tradeThesisTag: "Momentum", entryMarketRegime: "Risk-On" } as never,
    reason: REJECT.reason
  });
  return { userId, run, first, second, covered };
}

describe("scripts/ops/backfill-veto-decision-cases", () => {
  it("dry run: counts the gap and every reason a veto is left out, and writes nothing", async () => {
    const { backfillVetoDecisionCases, backfillModeBanner } = await import("../scripts/ops/backfill-veto-decision-cases");
    const { userId, run } = await seedHistory();
    const before = await decisionCount(userId);

    const result = await backfillVetoDecisionCases({ userId, apply: false, limit: 50 });
    expect(result).toMatchObject({
      mode: "dry-run",
      vetoedProposals: 7,
      unreadable: 0,
      exits: 1,
      openings: 6,
      withCase: 1,
      withoutCase: 5,
      coveredBySameIdea: 1,
      missingFields: 0,
      runMissing: 1,
      withoutCounterfactual: 1,
      cases: 1,
      vetoesCovered: 2,
      counterfactualMatured: 1,
      counterfactualPending: 0,
      authorityFromRun: 1,
      authorityDefault: 0,
      remaining: 0,
      written: 0
    });
    expect(result.samples).toEqual([
      { userId, runId: run, symbol: "AAPL", side: "buy", thesisTag: "Momentum", decidedAt: "2026-09-10T14:00:00.000Z", vetoes: 2, counterfactual: "matured" }
    ]);
    expect(await decisionCount(userId)).toBe(before);
    expect(backfillModeBanner(false)).toBe("DRY RUN (no rows written, no network; opening the database applies pending migrations)");
  });

  it("apply refuses, and writes nothing, when the written row does not carry the veto time", async () => {
    const { backfillVetoDecisionCases } = await import("../scripts/ops/backfill-veto-decision-cases");
    const vetoModule = await import("../src/lib/red-veto-decision");
    const actual = await vi.importActual<typeof import("../src/lib/red-veto-decision")>("../src/lib/red-veto-decision");
    const { userId } = await seedHistory();
    const before = await decisionCount(userId);
    const log: string[] = [];
    // A writer that drops the decided-at (as the live writer did before ST-4692 F5): the row it
    // writes is dated now, so the script's instant check must roll it back.
    vi.mocked(vetoModule.recordRedVetoDecisionRow).mockClear();
    vi.mocked(vetoModule.recordRedVetoDecisionRow).mockImplementation((input) => {
      const withoutDecidedAt = { ...input };
      delete withoutDecidedAt.decidedAt;
      return actual.recordRedVetoDecisionRow(withoutDecidedAt);
    });

    const result = await backfillVetoDecisionCases({ userId, apply: true, limit: 50, log: (line) => log.push(line) });
    expect(result).toMatchObject({ mode: "apply", stoppedEarly: "writer-cannot-date", written: 0, failed: 0 });
    // The live writer WAS called (no copy of its SQL), and its row was rolled back.
    expect(vetoModule.recordRedVetoDecisionRow).toHaveBeenCalledTimes(1);
    expect(await decisionCount(userId)).toBe(before);
    expect(log.join("\n")).toContain("REFUSED");
  });

  it("apply: the REAL live writer dates one case per idea at the first veto, then the engine grades it", async () => {
    const { backfillVetoDecisionCases } = await import("../scripts/ops/backfill-veto-decision-cases");
    const { getDb, getSocraticDecisionCase } = await import("../src/lib/db");
    const vetoModule = await import("../src/lib/red-veto-decision");
    // No stand-in: the live writer itself takes `decidedAt` (ST-4692 F5).
    vi.mocked(vetoModule.recordRedVetoDecisionRow).mockClear();
    const { userId, run, first, second } = await seedHistory();
    const before = await decisionCount(userId);

    const result = await backfillVetoDecisionCases({ userId, apply: true, limit: 50 });
    expect(result).toMatchObject({ written: 1, skippedExisting: 0, failed: 0 });
    expect(result.stoppedEarly).toBeUndefined();
    expect(await decisionCount(userId)).toBe(before + 1);
    const row = getDb()
      .prepare("SELECT id, proposal_id, status, created_at, authority FROM socratic_decisions WHERE user_id = ? AND symbol = 'AAPL'")
      .get(userId) as { id: string; proposal_id: string; status: string; created_at: string; authority: string };
    // The live writer's id scheme and status; the newest veto's proposal; the first veto's time.
    expect(row.id).toMatch(new RegExp(`^red-veto:${run}:AAPL:[0-9a-f]{12}$`));
    expect(row).toMatchObject({ proposal_id: second, status: "rejected", created_at: "2026-09-10T14:00:00.000Z", authority: "decide" });
    expect(row.proposal_id).not.toBe(first);
    const decision = getSocraticDecisionCase(row.id, userId)!;
    expect(decision.redTeamVerdict?.verdict).toBe("reject");
    expect(decision.policyDecision?.reasons).toEqual([`red_team_veto: ${REJECT.reason}`]);
    // No vector from the script: the case is indexed when the engine grades it.
    expect(stored.documents.filter((document) => document.metadata.decision_id === row.id)).toHaveLength(0);

    // Idempotent: the idea now has its case, and a second --apply writes nothing (no new row, no
    // writer call, the first case's date unchanged).
    const callsBefore = vi.mocked(vetoModule.recordRedVetoDecisionRow).mock.calls.length;
    const again = await backfillVetoDecisionCases({ userId, apply: true, limit: 50 });
    expect(again).toMatchObject({ cases: 0, written: 0, failed: 0 });
    expect(again.stoppedEarly).toBeUndefined();
    expect(vi.mocked(vetoModule.recordRedVetoDecisionRow).mock.calls.length).toBe(callsBefore);
    expect(await decisionCount(userId)).toBe(before + 1);
    expect(
      (getDb().prepare("SELECT created_at FROM socratic_decisions WHERE id = ? AND user_id = ?").get(row.id, userId) as { created_at: string }).created_at
    ).toBe("2026-09-10T14:00:00.000Z");

    // The existing engine grades it from the existing counterfactual row (reference price, veto time).
    const { matureSocraticDecisionOutcomes } = await import("../src/lib/outcome-engine");
    const bars = (closes: Array<[string, number]>): OHLCBar[] => closes.map(([time, close]) => ({ time, close }) as OHLCBar);
    const series: Record<string, OHLCBar[]> = {
      AAPL: bars([["2026-09-10", 100], ["2026-09-11", 102], ["2026-09-17", 97]]),
      SPY: bars([["2026-09-10", 500], ["2026-09-11", 501], ["2026-09-17", 499]])
    };
    await matureSocraticDecisionOutcomes(userId, {
      now: Date.parse("2026-09-30T20:00:00.000Z"),
      fetchOHLC: async (symbol: string) => series[symbol] ?? null,
      fetchQuote: async () => undefined,
      lessonBatchCap: 0
    });
    const graded = getSocraticDecisionCase(row.id, userId)!;
    expect(graded.outcome).toMatchObject({ status: "lost", returnPct: -3 });
    expect(graded.outcome!.outcomes.every((horizon) => !horizon.priceBasis || horizon.priceBasis.startsWith("ref_price"))).toBe(true);

    // ...and the normal indexer wrote it; its card is a veto with a counterfactual outcome.
    const document = stored.documents.filter((entry) => entry.metadata.decision_id === row.id).at(-1)!;
    expect(document).toBeDefined();
    const { formatAnalogCard } = await import("../src/lib/experience-memory");
    const card = formatAnalogCard({ id: "v", score: 0.8, doc_type: "socratic-decision", text: document.text, metadata: document.metadata } as never);
    expect(card).toContain("action: VETOED BY RED (not traded)");
    expect(card).toContain("outcome: lost (counterfactual, not traded)");
    expect(card).toContain("critic: Overbought into resistance.");
  });

  it("writes at most --limit cases per run and reports the rest", async () => {
    const { backfillVetoDecisionCases } = await import("../scripts/ops/backfill-veto-decision-cases");
    const userId = `u-veto-limit-${randomUUID().slice(0, 8)}`;
    const run = `run-${randomUUID().slice(0, 8)}`;
    await seedRun(userId, run);
    for (const [index, symbol] of ["AMD", "INTC", "MU"].entries()) {
      const at = `2026-09-11T14:0${index}:00.000Z`;
      await seedVeto(userId, run, at, { symbol });
      await seedCounterfactual(userId, run, symbol, at, index === 0);
    }
    const result = await backfillVetoDecisionCases({ userId, apply: false, limit: 2 });
    // No other decision of that run records its authority: the app default, counted per case.
    expect(result).toMatchObject({ cases: 3, remaining: 1, counterfactualMatured: 1, counterfactualPending: 2, authorityFromRun: 0, authorityDefault: 3 });
    // Oldest first.
    expect(result.samples.map((sample) => sample.symbol)).toEqual(["AMD", "INTC", "MU"]);
  });
});
