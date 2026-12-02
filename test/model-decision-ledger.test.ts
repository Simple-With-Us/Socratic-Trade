// ST-4692 (WP-B): the permanent model decision ledger.
//
// One row per proposal carrying model + options + Red verdict + eventual outcome, for executed
// trades and for ideas the Red Team vetoed or halved.  These tests pin the sync: idempotence, late
// outcomes, the veto counterfactual join (with its side sign), half vetoes, attribution recovery
// (one model yes, two models never), owner-staged trades, the incremental scope, and that a purge
// of the source rows leaves the ledger row alone.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { OHLCBar } from "../src/lib/indicators";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-model-decision-ledger-${randomUUID()}.db`)}`;
});

// Decision-case writes re-index vector memory, and account erasure purges it; keep both off the network.
vi.mock("../src/lib/vector-db", () => ({
  getCurrentVectorProviderAuthority: async () => "provider:test",
  managedVectorLedgerAuthority: () => "ledger:test",
  storeContexts: async (documents: Array<{ text: string }>) => ({ attempted: documents.length, indexed: documents.length }),
  purgePrivateVectorRecordsForUser: async () => ({ ids: [], contentHashes: [], deleted: 0 })
}));

const MINUTE = 60_000;
const DAY = 86_400_000;
const isoAgo = (ms: number) => new Date(Date.now() - ms).toISOString();
/** Let the millisecond clock move on, so "touched since the row was written" is unambiguous. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

async function ledger() {
  return import("../src/lib/model-decision-ledger");
}

async function seedAccount(userId: string, environment: "paper" | "live" = "paper"): Promise<{ id: string; accountNumber: string }> {
  const { upsertConnectedAccount } = await import("../src/lib/db");
  const id = `acct-${randomUUID()}`;
  const accountNumber = `PA-${randomUUID().slice(0, 8)}`;
  upsertConnectedAccount({ id, userId, broker: "alpaca", environment, accountNumber, label: "Ledger Fixture", isActive: true });
  return { id, accountNumber };
}

/** A finished strategy run with explicit timestamps (the attribution window is built from them). */
async function seedRun(
  userId: string,
  opts: { connectedAccountId?: string; accountNumber?: string; startedAgoMs?: number; finishedAgoMs?: number | null } = {}
): Promise<string> {
  const { getDb } = await import("../src/lib/db");
  const runId = `run-${randomUUID()}`;
  const finishedAt = opts.finishedAgoMs === null ? null : isoAgo(opts.finishedAgoMs ?? 5 * MINUTE);
  getDb()
    .prepare(
      "INSERT INTO strategy_runs (id, user_id, connected_account_id, account_number, started_at, finished_at, status) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .run(runId, userId, opts.connectedAccountId ?? null, opts.accountNumber ?? "ACCT-LEDGER", isoAgo(opts.startedAgoMs ?? 10 * MINUTE), finishedAt, finishedAt ? "completed" : "running");
  return runId;
}

const APPROVE = { verdict: "approve", rejected: false, available: true, reason: "Thesis holds.", model: "claude-sonnet-latest", trigger: "all_openings" };
const REJECT = { verdict: "reject", rejected: true, available: true, reason: "Overbought into resistance.", model: "claude-sonnet-latest", trigger: "all_openings" };

/** A proposal row.  A key set to undefined in `proposal` is dropped from the stored JSON. */
async function seedProposal(
  userId: string,
  runId: string,
  opts: {
    status?: string;
    accountNumber?: string;
    executionMode?: "broker/paper" | "broker/live";
    promptVersion?: string;
    estimatedNotional?: number;
    proposal?: Record<string, unknown>;
  } = {}
): Promise<string> {
  const { insertProposal } = await import("../src/lib/db");
  const id = randomUUID();
  insertProposal({
    userId,
    id,
    runId,
    accountNumber: opts.accountNumber ?? "ACCT-LEDGER",
    proposal: {
      symbol: "AAPL",
      side: "buy",
      type: "limit",
      dollarAmount: 500,
      referencePrice: 100,
      timeInForce: "gfd",
      marketHours: "regular_hours",
      rationale: "Breakout with volume.",
      tradeThesisTag: "Momentum",
      entryMarketRegime: "Risk-On",
      confidenceScore: 0.72,
      proposedByModel: "gemini-4-neon",
      reviewedByModel: "claude-sonnet-latest",
      redTeamVerdict: APPROVE,
      ...(opts.proposal ?? {})
    },
    decision: { approved: true, reasons: [] },
    estimatedNotional: opts.estimatedNotional,
    status: opts.status ?? "proposed",
    executionMode: opts.executionMode,
    promptVersion: opts.promptVersion
  });
  return id;
}

async function setProposalStatus(id: string, status: string): Promise<void> {
  const { getDb } = await import("../src/lib/db");
  getDb().prepare("UPDATE trade_proposals SET status = ? WHERE id = ?").run(status, id);
}

type Outcome = NonNullable<import("../src/lib/types").SocraticDecisionCase["outcome"]>;

/** The decision case of a proposal (id = proposal id by default), optionally with its outcome. */
async function seedDecision(
  userId: string,
  runId: string,
  proposalId: string,
  opts: {
    status?: "placed" | "filled" | "rejected" | "blocked" | "rejected_by_broker";
    symbol?: string;
    side?: "buy" | "short" | "sell";
    outcome?: Outcome;
    id?: string;
  } = {}
): Promise<void> {
  const { upsertSocraticDecisionCase } = await import("../src/lib/db");
  upsertSocraticDecisionCase({
    ...(opts.id ? { id: opts.id } : {}),
    userId,
    runId,
    proposalId,
    accountNumber: "ACCT-LEDGER",
    symbol: opts.symbol ?? "AAPL",
    side: opts.side ?? "buy",
    status: opts.status ?? "filled",
    authority: "decide",
    thesis: "Momentum",
    rationale: "Breakout with volume.",
    action: "BUY",
    ...(opts.outcome ? { outcome: opts.outcome } : {})
  });
}

const FILL_OUTCOME_WON: Outcome = {
  status: "won",
  returnPct: 4.2,
  pnlUsd: 21,
  measuredAt: "2026-11-20T15:00:00.000Z",
  outcomes: [
    { horizon: "15m", returnPct: 0.3, priceBasis: "fill->live_quote(+16m)", resolution: "ok" },
    { horizon: "1h", resolution: "unresolvable", reason: "no_intraday_source" },
    { horizon: "1d", returnPct: 1.1, spyExcessPct: 0.4, benchmarkBasis: "^GSPC", priceBasis: "fill->daily_close", resolution: "ok" },
    { horizon: "1w", returnPct: 4, spyExcessPct: 2.5, benchmarkBasis: "^GSPC", priceBasis: "fill->daily_close", resolution: "ok" }
  ]
};

/** A skipped-candidate counterfactual row for (run, symbol), matured when `returnPct` is given. */
async function seedCounterfactual(
  userId: string,
  runId: string,
  symbol: string,
  opts: { side?: "buy" | "short"; returnPct?: number } = {}
): Promise<void> {
  const { insertSkippedCounterfactualCandidate } = await import("../src/lib/db");
  insertSkippedCounterfactualCandidate({
    userId,
    runId,
    symbol,
    ...(opts.side ? { side: opts.side } : {}),
    snapshotAt: "2026-11-02T15:00:00.000Z",
    refPrice: 100,
    horizonDays: 5,
    targetDate: "2026-11-09"
  });
  if (opts.returnPct !== undefined) await matureCounterfactual(userId, runId, symbol, opts.returnPct);
}

async function matureCounterfactual(userId: string, runId: string, symbol: string, returnPct: number): Promise<void> {
  const { markSkippedCounterfactualMatured } = await import("../src/lib/db");
  markSkippedCounterfactualMatured({
    id: `${userId}:${runId}:${symbol}:5`,
    userId,
    exitDate: "2026-11-09",
    exitPrice: 100 * (1 + returnPct / 100),
    returnPct
  });
}

async function recordUsage(userId: string, context: string, model: string, agoMs: number, connectedAccountId?: string): Promise<void> {
  const { recordLlmUsage } = await import("../src/lib/llm-usage");
  recordLlmUsage({
    userId,
    provider: "openrouter",
    model,
    context,
    keySource: "user",
    promptTokens: 100,
    completionTokens: 20,
    ...(connectedAccountId ? { connectedAccountId } : {}),
    createdAtOverride: isoAgo(agoMs)
  } as never);
}

async function rowById(userId: string, id: string) {
  const { listModelDecisionLedger } = await ledger();
  return listModelDecisionLedger(userId).find((row) => row.id === id);
}

describe("model decision ledger sync: projection and idempotence", () => {
  it("records model, options, verdict and outcome once, and a repeat pass writes nothing", async () => {
    const userId = `ledger-basic-${randomUUID()}`;
    const account = await seedAccount(userId, "paper");
    const runId = await seedRun(userId, { connectedAccountId: account.id, accountNumber: account.accountNumber });
    const proposalId = await seedProposal(userId, runId, {
      status: "filled",
      accountNumber: account.accountNumber,
      executionMode: "broker/paper",
      promptVersion: "agentic-strategy@2.19.1",
      estimatedNotional: 498.5,
      proposal: {
        proposedByModel: "google/gemini-4-carbon",
        tradeThesisProposedTag: "Breakout",
        modelSelection: {
          green: { mode: "set-thin-history", set: ["gemini-4-carbon", "gemini-4-neon"], effort: "medium", attempt: 2, failoverFrom: "gemini-4-neon" },
          red: { mode: "single", effort: "high", attempt: 1 }
        }
      }
    });
    await seedDecision(userId, runId, proposalId, { outcome: FILL_OUTCOME_WON });

    const { syncModelDecisionLedger } = await ledger();
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 1, inserted: 1, updated: 0 });

    const row = await rowById(userId, proposalId);
    expect(row).toMatchObject({
      id: proposalId,
      userId,
      connectedAccountId: account.id,
      accountEnvironment: "paper",
      runId,
      symbol: "AAPL",
      side: "buy",
      instrument: "equity",
      orderType: "limit",
      thesisTag: "Momentum",
      proposedThesisTag: "Breakout",
      regime: "Risk-On",
      confidence: 0.72,
      notional: 498.5,
      promptVersion: "agentic-strategy@2.19.1",
      // The id as recorded, its canonical display slug, and its class.
      greenModel: "google/gemini-4-carbon",
      greenModelCanonical: "gemini-4-carbon",
      greenClass: "google-pro",
      greenEffort: "medium",
      greenSelection: { mode: "set-thin-history", set: ["gemini-4-carbon", "gemini-4-neon"], effort: "medium", attempt: 2, failoverFrom: "gemini-4-neon" },
      redModel: "claude-sonnet-latest",
      redModelCanonical: "claude-sonnet-latest",
      redClass: "anthropic-sonnet",
      redEffort: "high",
      redSelection: { mode: "single", effort: "high", attempt: 1 },
      redVerdict: "approve",
      redTrigger: "all_openings",
      humanOverride: false,
      proposalStatus: "filled",
      executed: true,
      outcomeBasis: "fill",
      outcomeStatus: "won",
      returnPct: 4.2,
      // Raw grading mode stores no alphaPct: the headline benchmark excess (1w) is read instead.
      alphaPct: 2.5,
      pnlUsd: 21,
      ret15m: 0.3,
      ret1h: null,
      ret1d: 1.1,
      ret1w: 4,
      excess1d: 0.4,
      excess1w: 2.5,
      // An executed trade carries no counterfactual.
      cfReturn5d: null,
      cfStatus: null,
      outcomeMeasuredAt: "2026-11-20T15:00:00.000Z",
      attribution: "recorded"
    });
    expect(row?.decidedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // Final row: the incremental pass does not read it again, and a full rescan changes nothing.
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 0, inserted: 0, updated: 0 });
    expect(syncModelDecisionLedger(userId, { full: true })).toEqual({ scanned: 1, inserted: 0, updated: 0 });
    expect(await rowById(userId, proposalId)).toEqual(row);
  });

  it("keeps the seat receipt's own-set, same-model, demoted and unavailable fields the run stamps (wave 1 handoff)", async () => {
    const userId = `ledger-seat-receipt-${randomUUID()}`;
    const runId = await seedRun(userId);
    const unavailable = {
      reason: "others_unservable",
      message: "No Red Team model other than the one that proposed this trade (gemini-4-neon) can review it.  The opening is held for your approval."
    };
    const proposalId = await seedProposal(userId, runId, {
      status: "rejected_by_red_team",
      proposal: {
        reviewedByModel: undefined,
        redTeamVerdict: { verdict: "reject", rejected: true, available: false, reason: unavailable.message, trigger: "all_openings" },
        modelSelection: {
          green: { mode: "set-random", set: ["gemini-4-neon", "claude-sonnet-latest"], attempt: 1, ownerSet: true, demotedForFailures: ["claude-sonnet-latest"] },
          red: { mode: "set-random", set: ["gemini-4-neon"], ownerSet: true, ownerExplicitSameModel: true, unavailable }
        }
      }
    });
    const other = await seedProposal(userId, runId, {
      status: "rejected_by_red_team",
      proposal: {
        // Junk in each field: none of it reaches the ledger as a receipt.
        modelSelection: {
          green: { mode: "set-random", ownerSet: "yes", ownerExplicitSameModel: 1, demotedForFailures: [null, 4] },
          red: { mode: "single", unavailable: { reason: "budget", message: "Not a seat reason." } }
        }
      }
    });
    const { syncModelDecisionLedger } = await ledger();
    syncModelDecisionLedger(userId);

    const row = await rowById(userId, proposalId);
    expect(row?.greenSelection).toEqual({
      mode: "set-random",
      set: ["gemini-4-neon", "claude-sonnet-latest"],
      attempt: 1,
      ownerSet: true,
      demotedForFailures: ["claude-sonnet-latest"]
    });
    expect(row?.redSelection).toEqual({ mode: "set-random", set: ["gemini-4-neon"], ownerSet: true, ownerExplicitSameModel: true, unavailable });
    // Stored in the permanent column, not only rebuilt on read.
    const { getDb } = await import("../src/lib/db");
    const stored = getDb().prepare("SELECT green_selection, red_selection FROM model_decision_ledger WHERE id = ?").get(proposalId) as {
      green_selection: string;
      red_selection: string;
    };
    expect(JSON.parse(stored.green_selection)).toMatchObject({ ownerSet: true, demotedForFailures: ["claude-sonnet-latest"] });
    expect(JSON.parse(stored.red_selection)).toMatchObject({ ownerSet: true, ownerExplicitSameModel: true, unavailable });

    const junk = await rowById(userId, other);
    expect(junk?.greenSelection).toEqual({ mode: "set-random" });
    expect(junk?.redSelection).toEqual({ mode: "single" });
    // A repeat full pass writes nothing: the normalised receipt is stable.
    expect(syncModelDecisionLedger(userId, { full: true })).toMatchObject({ inserted: 0, updated: 0 });
  });

  it("falls back to the connected account for paper / live and to the proposal's dollar amount", async () => {
    const userId = `ledger-fallbacks-${randomUUID()}`;
    const account = await seedAccount(userId, "live");
    // No strategy_runs row at all: the account is found by its number.
    const proposalId = await seedProposal(userId, "run-without-row", { accountNumber: account.accountNumber, status: "expired" });
    const { syncModelDecisionLedger } = await ledger();
    syncModelDecisionLedger(userId);
    expect(await rowById(userId, proposalId)).toMatchObject({
      connectedAccountId: account.id,
      accountEnvironment: "live",
      notional: 500,
      executed: false,
      outcomeBasis: null,
      outcomeStatus: null
    });
  });

  it("previews without writing, and writes in batches larger than one transaction", async () => {
    const userId = `ledger-batch-${randomUUID()}`;
    const runId = await seedRun(userId);
    for (let index = 0; index < 305; index += 1) {
      await seedProposal(userId, runId, { status: "expired", proposal: { symbol: `SYM${index}` } });
    }
    const { listModelDecisionLedger, previewModelDecisionLedgerSync, syncModelDecisionLedger } = await ledger();
    expect(previewModelDecisionLedgerSync(userId)).toEqual({
      scanned: 305,
      inserted: 305,
      updated: 0,
      attribution: { recorded: 305, inferred: 0, manual: 0, system: 0, unknown: 0 }
    });
    expect(listModelDecisionLedger(userId)).toHaveLength(0);
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 305, inserted: 305, updated: 0 });
    expect(listModelDecisionLedger(userId)).toHaveLength(305);
    expect(syncModelDecisionLedger(userId, { full: true })).toEqual({ scanned: 305, inserted: 0, updated: 0 });
  });

  it("returns zeros for a user with no proposals", async () => {
    const { syncModelDecisionLedger } = await ledger();
    expect(syncModelDecisionLedger(`ledger-empty-${randomUUID()}`)).toEqual({ scanned: 0, inserted: 0, updated: 0 });
    expect(syncModelDecisionLedger("")).toEqual({ scanned: 0, inserted: 0, updated: 0 });
  });
});

describe("model decision ledger sync: outcomes that arrive later", () => {
  it("updates the row when the proposal fills and again when the outcome is graded", async () => {
    const userId = `ledger-late-${randomUUID()}`;
    const runId = await seedRun(userId);
    const proposalId = await seedProposal(userId, runId, { status: "placed" });
    const { syncModelDecisionLedger } = await ledger();

    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 1, inserted: 1, updated: 0 });
    const first = await rowById(userId, proposalId);
    expect(first).toMatchObject({ proposalStatus: "placed", executed: false, outcomeBasis: null, outcomeStatus: null, returnPct: null });

    // The order fills; the outcome engine writes a partial ("open") ledger from the entry fill.
    await setProposalStatus(proposalId, "filled");
    await seedDecision(userId, runId, proposalId, {
      outcome: {
        status: "open",
        measuredAt: "2026-11-21T15:00:00.000Z",
        outcomes: [{ horizon: "15m", returnPct: 0.3, priceBasis: "fill->live_quote(+16m)", resolution: "ok" }]
      }
    });
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 1, inserted: 0, updated: 1 });
    expect(await rowById(userId, proposalId)).toMatchObject({
      proposalStatus: "filled",
      executed: true,
      outcomeBasis: "fill",
      outcomeStatus: "open",
      ret15m: 0.3,
      returnPct: null,
      outcomeMeasuredAt: "2026-11-21T15:00:00.000Z"
    });

    // The lot closes.
    await seedDecision(userId, runId, proposalId, { outcome: FILL_OUTCOME_WON });
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 1, inserted: 0, updated: 1 });
    const closed = await rowById(userId, proposalId);
    expect(closed).toMatchObject({ outcomeStatus: "won", returnPct: 4.2, pnlUsd: 21, ret1w: 4, excess1w: 2.5 });
    // Bookkeeping: first sight is kept, the change time moves.
    expect(closed?.firstRecordedAt).toBe(first?.firstRecordedAt);
    expect((closed?.updatedAt ?? "") >= (first?.updatedAt ?? "")).toBe(true);

    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 0, inserted: 0, updated: 0 });
  });

  it("reads an executed position from a fill-basis outcome even while the status still says placed", async () => {
    const userId = `ledger-fill-basis-${randomUUID()}`;
    const runId = await seedRun(userId);
    const proposalId = await seedProposal(userId, runId, { status: "placed" });
    await seedDecision(userId, runId, proposalId, {
      status: "placed",
      outcome: { status: "open", measuredAt: "2026-11-21T15:00:00.000Z", outcomes: [{ horizon: "1d", returnPct: 1, priceBasis: "fill->daily_close", resolution: "ok" }] }
    });
    const { syncModelDecisionLedger } = await ledger();
    syncModelDecisionLedger(userId);
    expect(await rowById(userId, proposalId)).toMatchObject({ proposalStatus: "placed", executed: true, outcomeBasis: "fill" });
  });
});

describe("model decision ledger sync: Red vetoes and their counterfactuals", () => {
  it("joins a vetoed opening to its matured counterfactual, side-signed so positive means the idea made money", async () => {
    const userId = `ledger-veto-${randomUUID()}`;
    const runId = await seedRun(userId);
    const vetoed = { status: "rejected_by_red_team", proposal: { redTeamVerdict: REJECT } };

    // Long idea, row matured for its own side: read as is.
    const longId = await seedProposal(userId, runId, { ...vetoed, proposal: { ...vetoed.proposal, symbol: "MSFT", side: "buy" } });
    await seedCounterfactual(userId, runId, "MSFT", { side: "buy", returnPct: 4 });
    // Short idea, legacy side-less row (matured long-signed): inverted once.
    const shortLegacyId = await seedProposal(userId, runId, { ...vetoed, proposal: { ...vetoed.proposal, symbol: "NVDA", side: "short" } });
    await seedCounterfactual(userId, runId, "NVDA", { returnPct: 3 });
    // Short idea, row persisted for the short side (already side-adjusted): read as is.
    const shortId = await seedProposal(userId, runId, { ...vetoed, proposal: { ...vetoed.proposal, symbol: "TSLA", side: "short" } });
    await seedCounterfactual(userId, runId, "TSLA", { side: "short", returnPct: 2 });
    // Long idea whose only row was persisted for the opposite side: mirrored.
    const mirroredId = await seedProposal(userId, runId, { ...vetoed, proposal: { ...vetoed.proposal, symbol: "META", side: "buy" } });
    await seedCounterfactual(userId, runId, "META", { side: "short", returnPct: 5 });
    // Still maturing.
    const pendingId = await seedProposal(userId, runId, { ...vetoed, proposal: { ...vetoed.proposal, symbol: "AMD", side: "buy" } });
    await seedCounterfactual(userId, runId, "AMD", { side: "buy" });
    // A vetoed EXIT is not a missed opportunity: never joined, even when the run has a row for the symbol.
    const exitId = await seedProposal(userId, runId, { ...vetoed, proposal: { ...vetoed.proposal, symbol: "IBM", side: "sell" } });
    await seedCounterfactual(userId, runId, "IBM", { side: "buy", returnPct: 9 });

    const { syncModelDecisionLedger } = await ledger();
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 6, inserted: 6, updated: 0 });

    expect(await rowById(userId, longId)).toMatchObject({
      redVerdict: "reject",
      proposalStatus: "rejected_by_red_team",
      executed: false,
      outcomeBasis: "counterfactual",
      cfStatus: "matured",
      cfReturn5d: 4,
      // Before 2026-11-24 a veto has no decision case: its hindsight is the counterfactual alone.
      outcomeStatus: null,
      returnPct: null
    });
    expect(await rowById(userId, shortLegacyId)).toMatchObject({ cfStatus: "matured", cfReturn5d: -3 });
    expect(await rowById(userId, shortId)).toMatchObject({ cfStatus: "matured", cfReturn5d: 2 });
    expect(await rowById(userId, mirroredId)).toMatchObject({ cfStatus: "matured", cfReturn5d: -5 });
    expect(await rowById(userId, pendingId)).toMatchObject({ cfStatus: "pending", cfReturn5d: null, outcomeBasis: "counterfactual" });
    expect(await rowById(userId, exitId)).toMatchObject({ redVerdict: "reject", cfStatus: null, cfReturn5d: null, outcomeBasis: null });

    // The pending row matures: only that row changes.
    await matureCounterfactual(userId, runId, "AMD", -6);
    expect(syncModelDecisionLedger(userId)).toMatchObject({ inserted: 0, updated: 1 });
    expect(await rowById(userId, pendingId)).toMatchObject({ cfStatus: "matured", cfReturn5d: -6 });
    expect(syncModelDecisionLedger(userId)).toMatchObject({ inserted: 0, updated: 0 });
  });

  it("carries the Red-veto decision case's graded outcome next to the counterfactual", async () => {
    const userId = `ledger-veto-decision-${randomUUID()}`;
    const runId = await seedRun(userId);
    const proposalId = await seedProposal(userId, runId, { status: "rejected_by_red_team", proposal: { symbol: "MSFT", redTeamVerdict: REJECT } });
    await seedCounterfactual(userId, runId, "MSFT", { side: "buy", returnPct: -4 });
    // Since 2026-11-24 a veto writes a decision case under its own id, linked by proposal_id.
    await seedDecision(userId, runId, proposalId, {
      id: `red-veto:${runId}:MSFT:abc123`,
      status: "rejected",
      symbol: "MSFT",
      outcome: {
        status: "lost",
        returnPct: -3.5,
        measuredAt: "2026-11-12T15:00:00.000Z",
        outcomes: [
          { horizon: "1d", returnPct: -1, spyExcessPct: -1.2, priceBasis: "ref_price->daily_close", resolution: "ok" },
          { horizon: "1w", returnPct: -3.5, spyExcessPct: -3, priceBasis: "ref_price->daily_close", resolution: "ok" }
        ]
      }
    });
    const { syncModelDecisionLedger } = await ledger();
    syncModelDecisionLedger(userId);
    expect(await rowById(userId, proposalId)).toMatchObject({
      redVerdict: "reject",
      executed: false,
      outcomeBasis: "counterfactual",
      outcomeStatus: "lost",
      returnPct: -3.5,
      alphaPct: -3,
      pnlUsd: null,
      ret1d: -1,
      ret1w: -3.5,
      cfStatus: "matured",
      cfReturn5d: -4
    });
    // Both graders are terminal, so the row is final.
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 0, inserted: 0, updated: 0 });
  });

  it("records a half veto as an executed trade with the approve-at-half verdict", async () => {
    const userId = `ledger-half-${randomUUID()}`;
    const runId = await seedRun(userId);
    const proposalId = await seedProposal(userId, runId, {
      status: "filled",
      proposal: { redTeamVerdict: { verdict: "approve-at-half", rejected: false, available: true, reason: "Size down into earnings.", model: "grok-latest", trigger: "all_openings" }, reviewedByModel: "grok-latest" }
    });
    await seedDecision(userId, runId, proposalId, {
      outcome: { status: "lost", returnPct: -2, pnlUsd: -5, measuredAt: "2026-11-20T15:00:00.000Z", outcomes: [{ horizon: "1d", returnPct: -2, priceBasis: "fill->daily_close", resolution: "ok" }] }
    });
    // A stray counterfactual for the same run and symbol must not attach to an executed trade.
    await seedCounterfactual(userId, runId, "AAPL", { side: "buy", returnPct: 7 });
    const { syncModelDecisionLedger } = await ledger();
    syncModelDecisionLedger(userId);
    expect(await rowById(userId, proposalId)).toMatchObject({
      redVerdict: "approve-at-half",
      redModel: "grok-latest",
      redClass: "xai-grok",
      executed: true,
      outcomeBasis: "fill",
      outcomeStatus: "lost",
      returnPct: -2,
      pnlUsd: -5,
      cfStatus: null,
      cfReturn5d: null
    });
  });

  it("maps every verdict shape the proposal can carry, and never invents one", async () => {
    const userId = `ledger-verdicts-${randomUUID()}`;
    const runId = await seedRun(userId);
    const unavailable = await seedProposal(userId, runId, {
      proposal: { reviewedByModel: undefined, redTeamVerdict: { rejected: false, available: false, reason: "Red Team unavailable.", failureKind: "timeout" } }
    });
    const notReviewed = await seedProposal(userId, runId, { proposal: { side: "sell", reviewedByModel: undefined, redTeamVerdict: undefined } });
    const legacyReject = await seedProposal(userId, runId, { proposal: { reviewedByModel: undefined, redTeamVerdict: { rejected: true, available: true, reason: "No." } } });
    const legacyApprove = await seedProposal(userId, runId, { proposal: { reviewedByModel: undefined, redTeamVerdict: { rejected: false, available: true, reason: "Fine." } } });
    const statusOnly = await seedProposal(userId, runId, { status: "rejected_by_red_team", proposal: { reviewedByModel: undefined, redTeamVerdict: undefined } });
    const overridden = await seedProposal(userId, runId, { status: "filled", proposal: { redTeamVerdict: { ...REJECT, humanOverrideApplied: true } } });
    // The agent only ASKED to override the rejection (ST-4692 review, ledger-engine-x3): types.ts
    // says this marker proves nothing was applied, so the permanent fact stays false.
    const agentRequested = await seedProposal(userId, runId, { status: "filled", proposal: { symbol: "AGNT", redTeamVerdict: { ...REJECT, overridden: true } } });
    const verdictModelOnly = await seedProposal(userId, runId, { proposal: { reviewedByModel: undefined, redTeamVerdict: { ...APPROVE, model: "mistralai/mistral-medium-3-5" } } });
    // The rotation sentinel is a seat value, never a model that reviewed anything.
    const sentinel = await seedProposal(userId, runId, { proposal: { reviewedByModel: "__rotate__", redTeamVerdict: { ...APPROVE, model: "__rotate__" } } });

    const { syncModelDecisionLedger } = await ledger();
    syncModelDecisionLedger(userId);
    expect(await rowById(userId, unavailable)).toMatchObject({ redVerdict: "unavailable", redModel: null, redClass: null });
    expect(await rowById(userId, notReviewed)).toMatchObject({ redVerdict: "not-reviewed", redModel: null });
    expect(await rowById(userId, legacyReject)).toMatchObject({ redVerdict: "reject" });
    expect(await rowById(userId, legacyApprove)).toMatchObject({ redVerdict: "approve" });
    expect(await rowById(userId, statusOnly)).toMatchObject({ redVerdict: "reject", redModel: null });
    expect(await rowById(userId, overridden)).toMatchObject({ redVerdict: "reject", humanOverride: true, executed: true, outcomeBasis: "fill" });
    expect(await rowById(userId, agentRequested)).toMatchObject({ redVerdict: "reject", humanOverride: false, executed: true });
    expect(await rowById(userId, verdictModelOnly)).toMatchObject({
      redModel: "mistralai/mistral-medium-3-5",
      redModelCanonical: "mistral-medium-latest",
      redClass: "mistral-medium"
    });
    expect(await rowById(userId, sentinel)).toMatchObject({ redVerdict: "approve", redModel: null, redClass: null });
  });

  it("stores the review the proposal carries now: a re-review replaces the earlier reviewer", async () => {
    const userId = `ledger-rereview-${randomUUID()}`;
    const runId = await seedRun(userId);
    const proposalId = await seedProposal(userId, runId, { status: "proposed" });
    const { syncModelDecisionLedger } = await ledger();
    syncModelDecisionLedger(userId);
    expect(await rowById(userId, proposalId)).toMatchObject({ redVerdict: "approve", redModel: "claude-sonnet-latest" });

    // A manual Red retry overwrites the stamp on the proposal (same status).
    const { getDb } = await import("../src/lib/db");
    getDb()
      .prepare("UPDATE trade_proposals SET proposal = json_set(proposal, '$.reviewedByModel', 'grok-latest', '$.redTeamVerdict', json(?)) WHERE id = ?")
      .run(JSON.stringify({ ...REJECT, model: "grok-latest" }), proposalId);
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 1, inserted: 0, updated: 1 });
    expect(await rowById(userId, proposalId)).toMatchObject({ redVerdict: "reject", redModel: "grok-latest", redClass: "xai-grok" });
  });
});

describe("model decision ledger sync: attribution recovery", () => {
  it("recovers a missing proposer when the run's usage rows name exactly one model, under any spelling", async () => {
    const userId = `ledger-infer-one-${randomUUID()}`;
    const runId = await seedRun(userId);
    await recordUsage(userId, "strategy", "mistral-medium-latest", 8 * MINUTE);
    await recordUsage(userId, "strategy", "mistralai/mistral-medium-3-5", 7 * MINUTE);
    // Red history: the July Bear adversary context and the current one.
    await recordUsage(userId, "strategy-bear", "claude-sonnet-latest", 7 * MINUTE);
    await recordUsage(userId, "red-team", "claude-sonnet-latest", 6 * MINUTE);
    // Outside the window, and a context that is neither team: ignored.
    await recordUsage(userId, "strategy", "gpt-6-luna", 40 * MINUTE);
    await recordUsage(userId, "chat", "grok-latest", 7 * MINUTE);

    const proposalId = await seedProposal(userId, runId, {
      proposal: { proposedByModel: undefined, reviewedByModel: undefined, redTeamVerdict: { rejected: false, available: true, reason: "Fine." } }
    });
    // A recorded value is never overwritten by what the usage rows say.
    const stampedId = await seedProposal(userId, runId, { proposal: { symbol: "MSFT" } });

    const { syncModelDecisionLedger } = await ledger();
    syncModelDecisionLedger(userId);
    expect(await rowById(userId, proposalId)).toMatchObject({
      greenModel: "mistral-medium-latest",
      greenModelCanonical: "mistral-medium-latest",
      greenClass: "mistral-medium",
      redModel: "claude-sonnet-latest",
      redClass: "anthropic-sonnet",
      attribution: "inferred"
    });
    expect(await rowById(userId, stampedId)).toMatchObject({ greenModel: "gemini-4-neon", redModel: "claude-sonnet-latest", attribution: "recorded" });
  });

  it("never guesses when two or more models match", async () => {
    const userId = `ledger-infer-two-${randomUUID()}`;
    const runId = await seedRun(userId);
    await recordUsage(userId, "strategy", "mistral-medium-latest", 8 * MINUTE);
    await recordUsage(userId, "strategy", "gemini-4-neon", 7 * MINUTE);
    await recordUsage(userId, "red-team", "claude-sonnet-latest", 7 * MINUTE);
    await recordUsage(userId, "red-team", "grok-latest", 6 * MINUTE);
    const proposalId = await seedProposal(userId, runId, {
      proposal: { proposedByModel: undefined, reviewedByModel: undefined, redTeamVerdict: { rejected: false, available: true, reason: "Fine." } }
    });
    const { syncModelDecisionLedger } = await ledger();
    syncModelDecisionLedger(userId);
    expect(await rowById(userId, proposalId)).toMatchObject({
      greenModel: null,
      greenModelCanonical: null,
      greenClass: null,
      redModel: null,
      redClass: null,
      redVerdict: "approve",
      attribution: "unknown"
    });
  });

  it("marks a row inferred when only the reviewer was recovered, and never infers a reviewer for an unreviewed proposal", async () => {
    const userId = `ledger-infer-red-${randomUUID()}`;
    const runId = await seedRun(userId);
    await recordUsage(userId, "red-team", "claude-sonnet-latest", 7 * MINUTE);
    const reviewedId = await seedProposal(userId, runId, {
      proposal: { reviewedByModel: undefined, redTeamVerdict: { rejected: true, available: true, reason: "No." } }
    });
    const unreviewedId = await seedProposal(userId, runId, { proposal: { symbol: "MSFT", reviewedByModel: undefined, redTeamVerdict: undefined } });
    const { syncModelDecisionLedger } = await ledger();
    syncModelDecisionLedger(userId);
    expect(await rowById(userId, reviewedId)).toMatchObject({ greenModel: "gemini-4-neon", redModel: "claude-sonnet-latest", redVerdict: "reject", attribution: "inferred" });
    expect(await rowById(userId, unreviewedId)).toMatchObject({ greenModel: "gemini-4-neon", redModel: null, redVerdict: "not-reviewed", attribution: "recorded" });
  });

  it("keeps owner-staged and rule-written proposals out of every model's record", async () => {
    const userId = `ledger-manual-${randomUUID()}`;
    const runId = await seedRun(userId);
    await recordUsage(userId, "strategy", "mistral-medium-latest", 8 * MINUTE);
    const bare = { proposedByModel: undefined, reviewedByModel: undefined, redTeamVerdict: undefined };
    const phoneId = await seedProposal(userId, "mobile:position.close:cmd-1", { proposal: { ...bare, side: "sell", tradeThesisTag: "Manual-Phone" } });
    const chatId = await seedProposal(userId, "chat:draft-9", { proposal: { ...bare, tradeThesisTag: "Manual-Chat", proposedByModel: "grok-latest" } });
    // Written by the app's own protective rules inside a model run: not that model's idea.
    const riskExitId = await seedProposal(userId, runId, { proposal: { ...bare, side: "sell", type: "market", tradeThesisTag: "Risk-Exit", entryMarketRegime: "Active Risk Check" } });
    const sellToFundId = await seedProposal(userId, runId, { proposal: { ...bare, side: "sell", tradeThesisTag: "Sell-to-Fund" } });
    // Control: an unstamped model proposal in the same run IS recovered.
    const modelId = await seedProposal(userId, runId, { proposal: { ...bare, symbol: "MSFT" } });

    const { syncModelDecisionLedger } = await ledger();
    syncModelDecisionLedger(userId);
    expect(await rowById(userId, phoneId)).toMatchObject({ attribution: "manual", greenModel: null, greenClass: null, thesisTag: "Manual-Phone" });
    expect(await rowById(userId, chatId)).toMatchObject({ attribution: "manual", greenModel: null, greenClass: null });
    // Rule-written: no proposer and nothing missing, so `system`, never `unknown`.
    expect(await rowById(userId, riskExitId)).toMatchObject({ attribution: "system", greenModel: null, greenClass: null, thesisTag: "Risk-Exit" });
    expect(await rowById(userId, sellToFundId)).toMatchObject({ attribution: "system", greenModel: null, greenClass: null });
    expect(await rowById(userId, modelId)).toMatchObject({ attribution: "inferred", greenModel: "mistral-medium-latest" });
  });

  it("labels a rule-written proposal `system`, and keeps a model's own Risk-Exit sell out of that label", async () => {
    const userId = `ledger-system-${randomUUID()}`;
    const runId = await seedRun(userId);
    await recordUsage(userId, "strategy", "mistral-medium-latest", 8 * MINUTE);
    const bare = { proposedByModel: undefined, reviewedByModel: undefined, redTeamVerdict: undefined };
    const exit = { ...bare, side: "sell", type: "market" };
    // The three kinds of proposal the app's own rules write, with the regime labels they stamp.
    const stopLossId = await seedProposal(userId, runId, { status: "filled", proposal: { ...exit, symbol: "AAA", tradeThesisTag: "Risk-Exit", entryMarketRegime: "Active Risk Check" } });
    const fundingId = await seedProposal(userId, runId, { status: "filled", proposal: { ...exit, symbol: "BBB", tradeThesisTag: "Sell-to-Fund", entryMarketRegime: "Funding" } });
    const syntheticId = await seedProposal(userId, runId, { status: "filled", proposal: { ...exit, symbol: "CCC", tradeThesisTag: "Synthetic Stop", entryMarketRegime: "Risk Exit" } });
    // `Risk-Exit` is also a tag a model may give its own sell.  Stamped: that model's decision.
    const modelExitId = await seedProposal(userId, runId, {
      status: "filled",
      proposal: { ...exit, symbol: "DDD", tradeThesisTag: "Risk-Exit", entryMarketRegime: "Risk-Off", proposedByModel: "gemini-4-neon" }
    });
    // Unstamped with a real market regime (history before the stamp existed): a model proposed it
    // and we do not know which.  That is missing data (`unknown`), not an app rule, and it is
    // still never inferred, because a rule-written exit can sit in the same run.
    const oldModelExitId = await seedProposal(userId, runId, {
      status: "filled",
      proposal: { ...exit, symbol: "EEE", tradeThesisTag: "Risk-Exit", entryMarketRegime: "Risk-Off" }
    });
    // A rule-written exit that the Red Team reviewed keeps its reviewer: only the proposer is `system`.
    const reviewedExitId = await seedProposal(userId, runId, {
      status: "filled",
      proposal: { ...exit, symbol: "FFF", tradeThesisTag: "Risk-Exit", entryMarketRegime: "Active Risk Check", reviewedByModel: "claude-sonnet-latest", redTeamVerdict: APPROVE }
    });

    const { describeModelDecisionAttributionSplit, previewModelDecisionLedgerSync, syncModelDecisionLedger } = await ledger();
    const split = previewModelDecisionLedgerSync(userId).attribution;
    expect(split).toEqual({ recorded: 1, inferred: 0, manual: 0, system: 4, unknown: 1 });
    // The line the backfill script prints: rule-written trades are their own figure ("app rules"),
    // apart from `unknown`, which is the only one that means missing data.
    expect(describeModelDecisionAttributionSplit(split)).toBe("recorded 1, inferred 0, manual 0, app rules 4, unknown 1");
    expect(describeModelDecisionAttributionSplit({})).toBe("recorded 0, inferred 0, manual 0, app rules 0, unknown 0");
    const scriptSource = readFileSync(join(process.cwd(), "scripts/ops/backfill-model-decision-ledger.ts"), "utf8");
    expect(scriptSource).toContain("`proposer ${describeModelDecisionAttributionSplit(split)}`");
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 6, inserted: 6, updated: 0 });
    for (const id of [stopLossId, fundingId, syntheticId]) {
      expect(await rowById(userId, id)).toMatchObject({ attribution: "system", greenModel: null, greenModelCanonical: null, greenClass: null, redModel: null });
    }
    expect(await rowById(userId, modelExitId)).toMatchObject({ attribution: "recorded", greenModel: "gemini-4-neon", greenClass: "google-pro" });
    expect(await rowById(userId, oldModelExitId)).toMatchObject({ attribution: "unknown", greenModel: null });
    expect(await rowById(userId, reviewedExitId)).toMatchObject({
      attribution: "system",
      greenModel: null,
      redModel: "claude-sonnet-latest",
      redClass: "anthropic-sonnet",
      redVerdict: "approve"
    });
    // A `system` row is final: nothing is waiting to be recovered, so the next pass does not
    // read it again.  The young `unknown` one is still watched (attribution recovery, one day).
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 1, inserted: 0, updated: 0 });
  });

  it("ignores another account's usage rows inside the same window", async () => {
    const userId = `ledger-infer-accounts-${randomUUID()}`;
    const mine = await seedAccount(userId);
    const other = await seedAccount(userId);
    const runId = await seedRun(userId, { connectedAccountId: mine.id, accountNumber: mine.accountNumber });
    await recordUsage(userId, "strategy", "mistral-medium-latest", 8 * MINUTE, mine.id);
    await recordUsage(userId, "strategy", "gemini-4-neon", 8 * MINUTE, other.id);
    const proposalId = await seedProposal(userId, runId, {
      accountNumber: mine.accountNumber,
      proposal: { proposedByModel: undefined, reviewedByModel: undefined, redTeamVerdict: undefined }
    });
    const { syncModelDecisionLedger } = await ledger();
    syncModelDecisionLedger(userId);
    expect(await rowById(userId, proposalId)).toMatchObject({ greenModel: "mistral-medium-latest", attribution: "inferred" });
  });

  it("waits for the run's window to close before recovering, then fills the row in", async () => {
    const userId = `ledger-infer-open-${randomUUID()}`;
    // Finished 30 seconds ago: the 120-second tail is still open.
    const runId = await seedRun(userId, { startedAgoMs: 10 * MINUTE, finishedAgoMs: 30_000 });
    await recordUsage(userId, "strategy", "mistral-medium-latest", 8 * MINUTE);
    // A settled status, so only the "proposer still unknown, less than a day old" rule can bring it back.
    const proposalId = await seedProposal(userId, runId, {
      status: "expired",
      proposal: { proposedByModel: undefined, reviewedByModel: undefined, redTeamVerdict: undefined }
    });
    const { syncModelDecisionLedger } = await ledger();
    syncModelDecisionLedger(userId);
    expect(await rowById(userId, proposalId)).toMatchObject({ greenModel: null, attribution: "unknown" });

    const { getDb } = await import("../src/lib/db");
    getDb().prepare("UPDATE strategy_runs SET finished_at = ? WHERE id = ?").run(isoAgo(5 * MINUTE), runId);
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 1, inserted: 0, updated: 1 });
    expect(await rowById(userId, proposalId)).toMatchObject({ greenModel: "mistral-medium-latest", attribution: "inferred" });
  });
});

describe("model decision ledger sync: incremental scope and permanence", () => {
  it("re-reads only rows that can still change", async () => {
    const userId = `ledger-scope-${randomUUID()}`;
    const runId = await seedRun(userId);
    const { getDb } = await import("../src/lib/db");
    const backdate = (id: string, agoMs: number) => getDb().prepare("UPDATE trade_proposals SET created_at = ? WHERE id = ?").run(isoAgo(agoMs), id);

    // Old and ungraded (an expired card is never graded): final by age.
    const oldExpired = await seedProposal(userId, runId, { status: "expired", proposal: { symbol: "OLD1" } });
    backdate(oldExpired, 61 * DAY);
    // Recent and ungraded: still inside the 60-day window.
    const recentExpired = await seedProposal(userId, runId, { status: "expired", proposal: { symbol: "NEW1" } });
    // Old position that is still open: must keep refreshing until it closes.
    const oldOpen = await seedProposal(userId, runId, { status: "filled", proposal: { symbol: "HOLD" } });
    backdate(oldOpen, 90 * DAY);
    const oneDay = { horizon: "1d" as const, returnPct: 2, priceBasis: "fill->daily_close", resolution: "ok" as const };
    await seedDecision(userId, runId, oldOpen, {
      symbol: "HOLD",
      outcome: { status: "open", measuredAt: "2026-09-01T15:00:00.000Z", outcomes: [oneDay] }
    });
    // Old and graded: final.
    const oldWon = await seedProposal(userId, runId, { status: "filled", proposal: { symbol: "DONE" } });
    backdate(oldWon, 90 * DAY);
    await seedDecision(userId, runId, oldWon, { symbol: "DONE", outcome: FILL_OUTCOME_WON });

    const { syncModelDecisionLedger } = await ledger();
    await tick();
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 4, inserted: 4, updated: 0 });
    // Second pass: no source has anything new, so no proposal is read at all.
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 0, inserted: 0, updated: 0 });

    // A status change brings an old final row back once.
    await setProposalStatus(oldExpired, "withdrawn");
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 1, inserted: 0, updated: 1 });
    expect(await rowById(userId, oldExpired)).toMatchObject({ proposalStatus: "withdrawn" });
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 0, inserted: 0, updated: 0 });

    // The engine re-checks the open position and finds nothing new: only its measuredAt stamp
    // moves.  That is not news (a measured horizon never changes), so the row is neither read nor
    // rewritten (ST-4692 review, ledger-engine-6).
    await seedDecision(userId, runId, oldOpen, {
      symbol: "HOLD",
      outcome: { status: "open", measuredAt: "2026-09-05T15:00:00.000Z", outcomes: [oneDay] }
    });
    await tick();
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 0, inserted: 0, updated: 0 });

    // A new horizon is measured (still open): picked up although it is 90 days old.
    await seedDecision(userId, runId, oldOpen, {
      symbol: "HOLD",
      outcome: {
        status: "open",
        measuredAt: "2026-09-08T15:00:00.000Z",
        outcomes: [oneDay, { horizon: "1w", returnPct: 3, priceBasis: "fill->daily_close", resolution: "ok" }]
      }
    });
    await tick();
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 1, inserted: 0, updated: 1 });
    expect(await rowById(userId, oldOpen)).toMatchObject({ outcomeStatus: "open", ret1d: 2, ret1w: 3, outcomeMeasuredAt: "2026-09-08T15:00:00.000Z" });
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 0, inserted: 0, updated: 0 });

    // It finally closes, then the row is final.
    await seedDecision(userId, runId, oldOpen, { symbol: "HOLD", outcome: FILL_OUTCOME_WON });
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 1, inserted: 0, updated: 1 });
    expect(await rowById(userId, oldOpen)).toMatchObject({ outcomeStatus: "won", returnPct: 4.2 });
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 0, inserted: 0, updated: 0 });
    expect(await rowById(userId, recentExpired)).toMatchObject({ proposalStatus: "expired", outcomeStatus: null });
  });

  it("picks up a first outcome and a late counterfactual without any status change", async () => {
    const userId = `ledger-signals-${randomUUID()}`;
    const runId = await seedRun(userId);
    const vetoedId = await seedProposal(userId, runId, { status: "rejected_by_red_team", proposal: { symbol: "MSFT", redTeamVerdict: REJECT } });
    const quietId = await seedProposal(userId, runId, { status: "rejected_by_red_team", proposal: { symbol: "NVDA", redTeamVerdict: REJECT } });
    const { syncModelDecisionLedger } = await ledger();
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 2, inserted: 2, updated: 0 });
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 0, inserted: 0, updated: 0 });

    // The counterfactual row is written after the ledger row (signal-snapshot backfill).
    await seedCounterfactual(userId, runId, "MSFT", { side: "buy" });
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 1, inserted: 0, updated: 1 });
    expect(await rowById(userId, vetoedId)).toMatchObject({ cfStatus: "pending", outcomeBasis: "counterfactual" });
    // Still pending: nothing to read.
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 0, inserted: 0, updated: 0 });

    // The decision case is graded for the first time.
    await seedDecision(userId, runId, vetoedId, {
      status: "rejected",
      symbol: "MSFT",
      outcome: { status: "lost", returnPct: -2, measuredAt: "2026-11-12T15:00:00.000Z", outcomes: [{ horizon: "1w", returnPct: -2, priceBasis: "ref_price->daily_close", resolution: "ok" }] }
    });
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 1, inserted: 0, updated: 1 });
    expect(await rowById(userId, vetoedId)).toMatchObject({ outcomeStatus: "lost", returnPct: -2, cfStatus: "pending" });

    // The counterfactual matures.
    await matureCounterfactual(userId, runId, "MSFT", -3);
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 1, inserted: 0, updated: 1 });
    expect(await rowById(userId, vetoedId)).toMatchObject({ cfStatus: "matured", cfReturn5d: -3 });
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 0, inserted: 0, updated: 0 });
    // The proposal nothing happened to was never read again.
    expect(await rowById(userId, quietId)).toMatchObject({ cfStatus: null, outcomeStatus: null });
  });

  it("leaves the ledger row alone when the source rows are purged with a disconnected account", async () => {
    const userId = `ledger-purge-${randomUUID()}`;
    const account = await seedAccount(userId);
    const runId = await seedRun(userId, { connectedAccountId: account.id, accountNumber: account.accountNumber });
    const filledId = await seedProposal(userId, runId, { status: "filled", accountNumber: account.accountNumber, executionMode: "broker/paper" });
    await seedDecision(userId, runId, filledId, { outcome: FILL_OUTCOME_WON });
    const vetoedId = await seedProposal(userId, runId, {
      status: "rejected_by_red_team",
      accountNumber: account.accountNumber,
      proposal: { symbol: "MSFT", redTeamVerdict: REJECT }
    });
    await seedCounterfactual(userId, runId, "MSFT", { side: "buy" });

    const { listModelDecisionLedger, syncModelDecisionLedger } = await ledger();
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 2, inserted: 2, updated: 0 });
    const before = listModelDecisionLedger(userId);
    expect(before.map((row) => row.id).sort()).toEqual([filledId, vetoedId].sort());

    const db = await import("../src/lib/db");
    expect(db.purgeConnectedAccount(account.id, userId)).toBe(true);
    const remaining = db.getDb().prepare("SELECT COUNT(*) AS n FROM trade_proposals WHERE user_id = ?").get(userId) as { n: number };
    expect(remaining.n).toBe(0);

    // Neither pass finds a source row, deletes anything, or rewrites what the ledger holds.
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 0, inserted: 0, updated: 0 });
    expect(syncModelDecisionLedger(userId, { full: true })).toEqual({ scanned: 0, inserted: 0, updated: 0 });
    expect(listModelDecisionLedger(userId)).toEqual(before);
    expect(before.find((row) => row.id === filledId)).toMatchObject({ connectedAccountId: account.id, outcomeStatus: "won", greenModel: "gemini-4-neon" });
  });

  it("keeps a value whose secondary source is gone while the proposal remains", async () => {
    const userId = `ledger-keep-${randomUUID()}`;
    const account = await seedAccount(userId);
    const runId = await seedRun(userId, { connectedAccountId: account.id, accountNumber: account.accountNumber });
    await recordUsage(userId, "strategy", "mistral-medium-latest", 8 * MINUTE, account.id);
    const proposalId = await seedProposal(userId, runId, {
      status: "rejected_by_red_team",
      accountNumber: account.accountNumber,
      proposal: { symbol: "MSFT", proposedByModel: undefined, redTeamVerdict: REJECT }
    });
    await seedCounterfactual(userId, runId, "MSFT", { side: "buy", returnPct: -4 });
    const { syncModelDecisionLedger } = await ledger();
    syncModelDecisionLedger(userId);
    const before = await rowById(userId, proposalId);
    expect(before).toMatchObject({ connectedAccountId: account.id, greenModel: "mistral-medium-latest", attribution: "inferred", cfStatus: "matured", cfReturn5d: -4 });

    // The run, the counterfactual and the usage rows disappear; the proposal is still there.
    const { getDb } = await import("../src/lib/db");
    getDb().prepare("DELETE FROM strategy_runs WHERE id = ?").run(runId);
    getDb().prepare("DELETE FROM skipped_candidate_counterfactuals WHERE user_id = ? AND run_id = ?").run(userId, runId);
    getDb().prepare("DELETE FROM llm_usage WHERE user_id = ?").run(userId);
    expect(syncModelDecisionLedger(userId, { full: true })).toEqual({ scanned: 1, inserted: 0, updated: 0 });
    expect(await rowById(userId, proposalId)).toEqual(before);
  });

  it("writes nothing, and does not throw, for an account whose erasure has begun", async () => {
    const userId = `ledger-fenced-${randomUUID()}`;
    const runId = await seedRun(userId);
    await seedProposal(userId, runId, { status: "expired" });
    const { accountSubjectToken, getDb } = await import("../src/lib/db");
    // The account-deletion fence: every user-scoped write is refused from here on.
    getDb()
      .prepare("INSERT INTO account_write_fences (subject_token, generation, status, updated_at) VALUES (?, ?, 'prepared', ?)")
      .run(accountSubjectToken(userId), "generation-1", new Date().toISOString());
    const { listModelDecisionLedger, syncModelDecisionLedger } = await ledger();
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 0, inserted: 0, updated: 0 });
    expect(syncModelDecisionLedger(userId, { full: true })).toEqual({ scanned: 0, inserted: 0, updated: 0 });
    expect(listModelDecisionLedger(userId)).toEqual([]);
  });

  it("never reads another user's proposals", async () => {
    const userA = `ledger-iso-a-${randomUUID()}`;
    const userB = `ledger-iso-b-${randomUUID()}`;
    const runA = await seedRun(userA);
    const runB = await seedRun(userB);
    const idA = await seedProposal(userA, runA, { status: "expired" });
    await seedProposal(userB, runB, { status: "expired" });
    const { listModelDecisionLedger, syncModelDecisionLedger } = await ledger();
    expect(syncModelDecisionLedger(userA)).toEqual({ scanned: 1, inserted: 1, updated: 0 });
    expect(listModelDecisionLedger(userA).map((row) => row.id)).toEqual([idA]);
    expect(listModelDecisionLedger(userB)).toEqual([]);
  });

  it("never rewrites another user's row, even when it holds the same id (ST-4692 review, ledger-engine-9)", async () => {
    const userA = `ledger-collide-a-${randomUUID()}`;
    const userB = `ledger-collide-b-${randomUUID()}`;
    const runA = await seedRun(userA);
    const idA = await seedProposal(userA, runA, { status: "filled" });
    await seedDecision(userA, runA, idA, { outcome: FILL_OUTCOME_WON });
    // User B already holds a ledger row under that very id (ids are server-made UUIDs, so this is
    // the defence in depth the upsert's user guard exists for).
    const { getDb } = await import("../src/lib/db");
    const { MODEL_DECISION_LEDGER_COLUMNS, listModelDecisionLedger, syncModelDecisionLedger } = await ledger();
    const bRow: Record<string, unknown> = {
      ...Object.fromEntries(Object.values(MODEL_DECISION_LEDGER_COLUMNS).map((column) => [column, null])),
      id: idA,
      user_id: userB,
      decided_at: "2026-11-01T15:00:00.000Z",
      symbol: "BBB",
      side: "sell",
      instrument: "equity",
      red_verdict: "not-reviewed",
      human_override: 0,
      proposal_status: "expired",
      executed: 0,
      attribution: "unknown",
      first_recorded_at: "2026-11-01T15:00:00.000Z",
      updated_at: "2026-11-01T15:00:00.000Z"
    };
    const names = Object.keys(bRow);
    getDb()
      .prepare(`INSERT INTO model_decision_ledger (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
      .run(...names.map((name) => bRow[name] ?? null));
    const before = listModelDecisionLedger(userB);
    expect(before).toHaveLength(1);

    // A's sync projects its proposal and tries to write it: the guard refuses, nothing is counted
    // as written, and B's row keeps every fact it had.
    expect(syncModelDecisionLedger(userA)).toEqual({ scanned: 1, inserted: 0, updated: 0 });
    expect(syncModelDecisionLedger(userA, { full: true })).toEqual({ scanned: 1, inserted: 0, updated: 0 });
    expect(listModelDecisionLedger(userB)).toEqual(before);
    expect(listModelDecisionLedger(userA)).toEqual([]);
  });
});

describe("model decision ledger sync: review fixes (ST-4692 review)", () => {
  const ZERO = { scanned: 0, inserted: 0, updated: 0 };

  /** Graded from the reference price: the counterfactual of an idea that was not executed. */
  const REF_OUTCOME_WON: Outcome = {
    status: "won",
    returnPct: 3,
    measuredAt: "2026-07-20T15:00:00.000Z",
    note: "Counterfactual — this decision was not executed; returns are hypothetical forward moves from the reference price.",
    outcomes: [
      { horizon: "1d", returnPct: 1, priceBasis: "ref_price->daily_close(2026-07-14)", resolution: "ok" },
      { horizon: "1w", returnPct: 3, spyExcessPct: 1.2, priceBasis: "ref_price->daily_close(2026-07-20)", resolution: "ok" }
    ]
  };

  async function backdate(id: string, agoMs: number): Promise<void> {
    const { getDb } = await import("../src/lib/db");
    getDb().prepare("UPDATE trade_proposals SET created_at = ? WHERE id = ?").run(isoAgo(agoMs), id);
  }

  /** The Green-seat statistics of one class, as the stats sheet computes them from the ledger. */
  async function greenStatsOf(userId: string, classId: string) {
    const { aggregateModelClassStats } = await import("../src/lib/model-class-stats");
    const { listModelDecisionLedger } = await ledger();
    const rows = aggregateModelClassStats({ usageRows: [], latencySamples: [], ledgerRows: listModelDecisionLedger(userId), includeOfferedClasses: false });
    return rows.find((row) => row.role === "green" && row.classId === classId)?.green ?? null;
  }

  it("watches a counterfactual and a first outcome that arrive more than 60 days after the decision (ledger-engine-1)", async () => {
    const userId = `ledger-late-signal-${randomUUID()}`;
    const runId = await seedRun(userId);
    const lateCounterfactual = await seedProposal(userId, runId, { status: "rejected_by_red_team", proposal: { symbol: "MSFT", redTeamVerdict: REJECT } });
    await seedCounterfactual(userId, runId, "MSFT", { side: "buy" });
    const lateOutcome = await seedProposal(userId, runId, { status: "rejected_by_red_team", proposal: { symbol: "NVDA", redTeamVerdict: REJECT } });
    await backdate(lateCounterfactual, 70 * DAY);
    await backdate(lateOutcome, 70 * DAY);

    const { syncModelDecisionLedger } = await ledger();
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 2, inserted: 2, updated: 0 });
    expect(await rowById(userId, lateCounterfactual)).toMatchObject({ cfStatus: "pending", cfReturn5d: null });
    expect(syncModelDecisionLedger(userId)).toEqual(ZERO);

    // Day 70: the counterfactual queue (25 rows per completed run) finally reaches the veto.
    await matureCounterfactual(userId, runId, "MSFT", 5);
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 1, inserted: 0, updated: 1 });
    expect(await rowById(userId, lateCounterfactual)).toMatchObject({ cfStatus: "matured", cfReturn5d: 5, outcomeBasis: "counterfactual" });

    // The other veto's decision case is graded for the first time, also past day 60.
    await seedDecision(userId, runId, lateOutcome, {
      status: "rejected",
      symbol: "NVDA",
      outcome: { status: "lost", returnPct: -2, measuredAt: "2026-11-12T15:00:00.000Z", outcomes: [{ horizon: "1w", returnPct: -2, priceBasis: "ref_price->daily_close", resolution: "ok" }] }
    });
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 1, inserted: 0, updated: 1 });
    expect(await rowById(userId, lateOutcome)).toMatchObject({ outcomeStatus: "lost", returnPct: -2, outcomeBasis: "counterfactual" });
    expect(syncModelDecisionLedger(userId)).toEqual(ZERO);
  });

  it("records no outcome and no counterfactual while an order may still be working (ledger-engine-5)", async () => {
    const userId = `ledger-working-${randomUUID()}`;
    const runId = await seedRun(userId);
    // Blocked in its run (so a counterfactual row exists and the decision was graded from the
    // reference price), then sent to the broker by a later replay: the order may still trade.
    const placedId = await seedProposal(userId, runId, { status: "placed", proposal: { symbol: "MSFT" } });
    await seedCounterfactual(userId, runId, "MSFT", { side: "buy", returnPct: 6 });
    await seedDecision(userId, runId, placedId, { status: "blocked", symbol: "MSFT", outcome: REF_OUTCOME_WON });
    // Older than the in-flight window, so only the outcome and counterfactual rules could read it.
    await backdate(placedId, 61 * DAY);

    const { syncModelDecisionLedger } = await ledger();
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 1, inserted: 1, updated: 0 });
    expect(await rowById(userId, placedId)).toMatchObject({
      proposalStatus: "placed",
      executed: false,
      outcomeBasis: null,
      outcomeStatus: null,
      returnPct: null,
      cfStatus: null,
      cfReturn5d: null
    });
    // What it holds back is not read again on every pass.
    expect(syncModelDecisionLedger(userId)).toEqual(ZERO);
    // And the stats sheet does not score it as an untraded idea.
    expect(await greenStatsOf(userId, "google-pro")).toMatchObject({ proposals: 1, filled: 0, executedGraded: 0, counterfactualGraded: 0 });

    // The broker ends the order without a fill: the idea's hindsight is now its result.
    await setProposalStatus(placedId, "rejected_by_broker");
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 1, inserted: 0, updated: 1 });
    expect(await rowById(userId, placedId)).toMatchObject({
      executed: false,
      outcomeBasis: "counterfactual",
      outcomeStatus: "won",
      cfStatus: "matured",
      cfReturn5d: 6
    });
    expect(await greenStatsOf(userId, "google-pro")).toMatchObject({ executedGraded: 0, counterfactualGraded: 1 });
  });

  it("never records an order the broker ended without a fill as executed, and a full rescan corrects an earlier sync (ledger-engine-x1)", async () => {
    const userId = `ledger-broker-ended-${randomUUID()}`;
    const runId = await seedRun(userId);
    const proposalId = await seedProposal(userId, runId, { status: "placed", proposal: { symbol: "AMD" } });
    // While the order was placed its horizons were measured from a fill price.
    await seedDecision(userId, runId, proposalId, {
      status: "placed",
      symbol: "AMD",
      outcome: { status: "open", measuredAt: "2026-07-10T15:00:00.000Z", outcomes: [{ horizon: "1d", returnPct: -1, priceBasis: "fill->daily_close(2026-07-10)", resolution: "ok" }] }
    });
    const { syncModelDecisionLedger } = await ledger();
    syncModelDecisionLedger(userId);
    expect(await rowById(userId, proposalId)).toMatchObject({ proposalStatus: "placed", executed: true, outcomeBasis: "fill" });

    // The broker terminates the order without a fill.  The engine grades the case as not
    // executed, but the merged horizon rows keep their fill prefix.
    await setProposalStatus(proposalId, "rejected_by_broker");
    await seedDecision(userId, runId, proposalId, {
      status: "rejected_by_broker",
      symbol: "AMD",
      outcome: {
        status: "lost",
        returnPct: -4,
        measuredAt: "2026-07-20T15:00:00.000Z",
        outcomes: [
          { horizon: "1d", returnPct: -1, priceBasis: "fill->daily_close(2026-07-10)", resolution: "ok" },
          { horizon: "1w", returnPct: -4, priceBasis: "fill->daily_close(2026-07-17)", resolution: "ok" }
        ]
      }
    });
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 1, inserted: 0, updated: 1 });
    expect(await rowById(userId, proposalId)).toMatchObject({ executed: false, outcomeBasis: "counterfactual", outcomeStatus: "lost", returnPct: -4 });
    expect(await greenStatsOf(userId, "google-pro")).toMatchObject({ filled: 0, executedGraded: 0, counterfactualGraded: 1 });

    // A row an earlier sync wrote as executed: nothing in the sources is new, so only a full
    // rescan reads it again, and it corrects it.
    const { getDb } = await import("../src/lib/db");
    getDb().prepare("UPDATE model_decision_ledger SET executed = 1, outcome_basis = 'fill' WHERE id = ?").run(proposalId);
    expect(syncModelDecisionLedger(userId)).toEqual(ZERO);
    expect(syncModelDecisionLedger(userId, { full: true })).toEqual({ scanned: 1, inserted: 0, updated: 1 });
    expect(await rowById(userId, proposalId)).toMatchObject({ executed: false, outcomeBasis: "counterfactual" });
  });

  it("keeps a counterfactual graded before the order filled apart from the position's result (ledger-engine-x2)", async () => {
    const userId = `ledger-graded-before-fill-${randomUUID()}`;
    const runId = await seedRun(userId);
    // Blocked, graded from the reference price, then filled by a later replay: the engine never
    // re-measures a terminal case, so the position's own result was never measured.
    const proposalId = await seedProposal(userId, runId, { status: "filled", proposal: { symbol: "MFC" } });
    await seedDecision(userId, runId, proposalId, { status: "filled", symbol: "MFC", outcome: REF_OUTCOME_WON });
    const { syncModelDecisionLedger } = await ledger();
    syncModelDecisionLedger(userId);
    expect(await rowById(userId, proposalId)).toMatchObject({ executed: true, outcomeBasis: "counterfactual", outcomeStatus: "won", pnlUsd: null });
    expect(await greenStatsOf(userId, "google-pro")).toMatchObject({ filled: 1, executedGraded: 0 });
  });

  it("records an executed exit without inventing a grade, and stops reading it once its horizons are on the row (D10, ledger-engine-6)", async () => {
    const userId = `ledger-exit-${randomUUID()}`;
    const runId = await seedRun(userId);
    const exitId = await seedProposal(userId, runId, { status: "filled", proposal: { symbol: "XIT", side: "sell" } });
    await backdate(exitId, 90 * DAY);
    const fifteen = { horizon: "15m" as const, returnPct: 0.2, priceBasis: "fill->live_quote(+16m)", resolution: "ok" as const };
    const exitOutcome = (measuredAt: string, outcomes: Outcome["outcomes"]): Outcome => ({ status: "open", measuredAt, outcomes });
    await seedDecision(userId, runId, exitId, { symbol: "XIT", side: "sell", outcome: exitOutcome("2026-08-01T15:00:00.000Z", [fifteen]) });
    const { syncModelDecisionLedger } = await ledger();
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 1, inserted: 1, updated: 0 });
    expect(await rowById(userId, exitId)).toMatchObject({ executed: true, side: "sell", outcomeBasis: "fill", outcomeStatus: "open", ret15m: 0.2 });

    // The engine re-checks the exit and only its measuredAt stamp moves: not read, not rewritten.
    await seedDecision(userId, runId, exitId, { symbol: "XIT", side: "sell", outcome: exitOutcome("2026-08-01T21:00:00.000Z", [fifteen]) });
    await tick();
    expect(syncModelDecisionLedger(userId)).toEqual(ZERO);

    // The remaining horizons are measured, 90 days on: picked up.
    const settled: Outcome["outcomes"] = [
      fifteen,
      { horizon: "1h", resolution: "unresolvable", reason: "no_intraday_source" },
      { horizon: "1d", returnPct: -0.5, priceBasis: "fill->daily_close", resolution: "ok" },
      { horizon: "1w", returnPct: 1.5, priceBasis: "fill->daily_close", resolution: "ok" }
    ];
    await seedDecision(userId, runId, exitId, { symbol: "XIT", side: "sell", outcome: exitOutcome("2026-08-09T15:00:00.000Z", settled) });
    await tick();
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 1, inserted: 0, updated: 1 });
    const captured = await rowById(userId, exitId);
    // Still `open`: the engine does not grade an exit, and the ledger invents no grade for it.
    expect(captured).toMatchObject({ outcomeStatus: "open", returnPct: null, ret1d: -0.5, ret1w: 1.5, outcomeMeasuredAt: "2026-08-09T15:00:00.000Z" });

    // From here every re-check changes nothing: never read again, and a full rescan rewrites nothing.
    await seedDecision(userId, runId, exitId, { symbol: "XIT", side: "sell", outcome: exitOutcome("2026-11-29T15:00:00.000Z", settled) });
    await tick();
    expect(syncModelDecisionLedger(userId)).toEqual(ZERO);
    expect(syncModelDecisionLedger(userId, { full: true })).toEqual({ scanned: 1, inserted: 0, updated: 0 });
    expect(await rowById(userId, exitId)).toEqual(captured);
  });

  it("lets a reader tell not graded, pending and not measurable apart from the row's own columns (D10)", async () => {
    const userId = `ledger-reading-${randomUUID()}`;
    const runId = await seedRun(userId);
    const expiredId = await seedProposal(userId, runId, { status: "expired", proposal: { symbol: "EXP" } });
    const withdrawnId = await seedProposal(userId, runId, { status: "withdrawn", proposal: { symbol: "WDR" } });
    const workingId = await seedProposal(userId, runId, { status: "placed", proposal: { symbol: "WRK" } });
    const exitId = await seedProposal(userId, runId, { status: "filled", proposal: { symbol: "EXT", side: "sell" } });
    await seedDecision(userId, runId, exitId, { symbol: "EXT", side: "sell", outcome: { status: "open", measuredAt: "2026-11-02T15:00:00.000Z", outcomes: [] } });
    const holdingId = await seedProposal(userId, runId, { status: "filled", proposal: { symbol: "HLD" } });
    await seedDecision(userId, runId, holdingId, { symbol: "HLD", outcome: { status: "open", measuredAt: "2026-11-02T15:00:00.000Z", outcomes: [] } });
    const vetoPendingId = await seedProposal(userId, runId, { status: "rejected_by_red_team", proposal: { symbol: "VTP", redTeamVerdict: REJECT } });
    await seedCounterfactual(userId, runId, "VTP", { side: "buy" });
    const unmeasurableId = await seedProposal(userId, runId, { status: "blocked", proposal: { symbol: "UNM" } });
    await seedDecision(userId, runId, unmeasurableId, { status: "blocked", symbol: "UNM", outcome: { status: "unresolvable", measuredAt: "2026-11-12T15:00:00.000Z", outcomes: [] } });

    const { syncModelDecisionLedger } = await ledger();
    expect(syncModelDecisionLedger(userId)).toMatchObject({ scanned: 7, inserted: 7 });
    // Every one of these states is left alone by the next pass (no rule re-reads it at any age),
    // except the working order, which rule (c) re-reads while it is under 60 days old.
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 1, inserted: 0, updated: 0 });
    const read = async (id: string) => {
      const row = await rowById(userId, id);
      if (!row) throw new Error(`no ledger row for ${id}`);
      return { executed: row.executed, side: row.side, proposalStatus: row.proposalStatus, outcomeBasis: row.outcomeBasis, outcomeStatus: row.outcomeStatus, cfStatus: row.cfStatus };
    };
    // Not graded: never placed.
    expect(await read(expiredId)).toEqual({ executed: false, side: "buy", proposalStatus: "expired", outcomeBasis: null, outcomeStatus: null, cfStatus: null });
    expect(await read(withdrawnId)).toEqual({ executed: false, side: "buy", proposalStatus: "withdrawn", outcomeBasis: null, outcomeStatus: null, cfStatus: null });
    // Pending: an order that may still be working records nothing yet.
    expect(await read(workingId)).toEqual({ executed: false, side: "buy", proposalStatus: "placed", outcomeBasis: null, outcomeStatus: null, cfStatus: null });
    // Not graded, executed exit, against a pending open position: told apart by the side.
    expect(await read(exitId)).toEqual({ executed: true, side: "sell", proposalStatus: "filled", outcomeBasis: "fill", outcomeStatus: "open", cfStatus: null });
    expect(await read(holdingId)).toEqual({ executed: true, side: "buy", proposalStatus: "filled", outcomeBasis: "fill", outcomeStatus: "open", cfStatus: null });
    // Pending counterfactual, and an outcome that could not be measured.
    expect(await read(vetoPendingId)).toMatchObject({ executed: false, outcomeBasis: "counterfactual", outcomeStatus: null, cfStatus: "pending" });
    expect(await read(unmeasurableId)).toMatchObject({ executed: false, outcomeBasis: "counterfactual", outcomeStatus: "unresolvable" });
  });

  it("copies, never invents, the hindsight of an idea that was blocked in its run and only then expired (D10)", async () => {
    // The 2026-08-05 replay shape, ending in `expired` instead of a broker rejection: the engine
    // graded the blocked decision from the reference price and the run kept its counterfactual.
    // The ledger grades nothing new, but it does not hide a grade that already exists either;
    // `proposal_status` still tells the reader the idea expired.
    const userId = `ledger-blocked-then-expired-${randomUUID()}`;
    const runId = await seedRun(userId);
    const proposalId = await seedProposal(userId, runId, { status: "placed", proposal: { symbol: "MFC" } });
    await seedCounterfactual(userId, runId, "MFC", { side: "buy", returnPct: 6 });
    await seedDecision(userId, runId, proposalId, { status: "blocked", symbol: "MFC", outcome: REF_OUTCOME_WON });
    const { syncModelDecisionLedger } = await ledger();
    syncModelDecisionLedger(userId);
    expect(await rowById(userId, proposalId)).toMatchObject({ proposalStatus: "placed", outcomeBasis: null, outcomeStatus: null, cfStatus: null });

    await setProposalStatus(proposalId, "expired");
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 1, inserted: 0, updated: 1 });
    expect(await rowById(userId, proposalId)).toMatchObject({
      proposalStatus: "expired",
      executed: false,
      outcomeBasis: "counterfactual",
      outcomeStatus: "won",
      returnPct: 3,
      cfStatus: "matured",
      cfReturn5d: 6
    });
    expect(syncModelDecisionLedger(userId)).toEqual(ZERO);
  });

  it("is erased with the account: no ledger row survives the erasure (ledger-engine-9)", async () => {
    const { userIdForEmail } = await import("../src/lib/auth/identity");
    const email = `ledger-erase-${randomUUID().slice(0, 8)}@example.com`;
    const userId = userIdForEmail(email);
    const runId = await seedRun(userId);
    await seedProposal(userId, runId, { status: "expired" });
    const { listModelDecisionLedger, syncModelDecisionLedger } = await ledger();
    syncModelDecisionLedger(userId);
    expect(listModelDecisionLedger(userId)).toHaveLength(1);

    const deletion = await import("../src/lib/account-deletion");
    deletion.prepareAccountDeletion({ userId, email });
    const result = await deletion.confirmAndDeleteAccount({
      userId,
      email,
      body: {
        typedEmail: email,
        typedPhrase: "DELETE MY ACCOUNT",
        deleteAppData: true,
        deleteBrokerConnections: true,
        understandBrokerPositionsRemain: true,
        understandProviderRevocation: true,
        understandCanSignInAgain: true
      }
    });
    expect(result.ok).toBe(true);
    expect(listModelDecisionLedger(userId)).toEqual([]);
    // Nothing writes it back afterwards.
    expect(syncModelDecisionLedger(userId, { full: true })).toEqual(ZERO);
    expect(listModelDecisionLedger(userId)).toEqual([]);
  });
});

describe("outcome engine hook", () => {
  const BARS: OHLCBar[] = [
    { time: "2026-06-10", close: 100 },
    { time: "2026-06-11", close: 104 },
    { time: "2026-06-17", close: 115 }
  ];
  const SPY_BARS: OHLCBar[] = [
    { time: "2026-06-10", close: 500 },
    { time: "2026-06-11", close: 505 },
    { time: "2026-06-17", close: 510 }
  ];
  const NOW = Date.parse("2026-06-20T00:00:00.000Z");
  const fetchOHLC = async (symbol: string): Promise<OHLCBar[] | null> => (symbol === "AAPL" ? BARS : symbol === "SPY" ? SPY_BARS : null);

  async function seedClosedTrade(userId: string): Promise<string> {
    const { insertFillEvent } = await import("../src/lib/db");
    const runId = await seedRun(userId);
    const proposalId = await seedProposal(userId, runId, { status: "filled", accountNumber: "acct" });
    await seedDecision(userId, runId, proposalId, { status: "placed" });
    insertFillEvent({ userId, proposalId, runId, accountNumber: "acct", source: "paper", symbol: "AAPL", side: "buy", quantity: 10, price: 100, notional: 1000, status: "filled", filledAt: "2026-06-10T14:30:00.000Z" });
    insertFillEvent({ userId, proposalId: `${proposalId}-exit`, runId: `${runId}-exit`, accountNumber: "acct", source: "paper", symbol: "AAPL", side: "sell", quantity: 10, price: 110, notional: 1100, status: "filled", filledAt: "2026-06-16T14:30:00.000Z" });
    return proposalId;
  }

  it("carries a freshly matured outcome into the ledger at the end of the maturation pass", async () => {
    const userId = `ledger-hook-${randomUUID()}`;
    const proposalId = await seedClosedTrade(userId);
    const { matureSocraticDecisionOutcomes } = await import("../src/lib/outcome-engine");
    const result = await matureSocraticDecisionOutcomes(userId, { now: NOW, fetchOHLC, fetchQuote: async () => undefined, llm: async () => undefined });
    expect(result.closed).toBe(1);
    expect(await rowById(userId, proposalId)).toMatchObject({
      proposalStatus: "filled",
      executed: true,
      outcomeBasis: "fill",
      outcomeStatus: "won",
      returnPct: 10,
      pnlUsd: 100,
      greenModel: "gemini-4-neon",
      redVerdict: "approve"
    });
  });

  it("never fails the maturation pass when the ledger cannot be written", async () => {
    const userId = `ledger-hook-fault-${randomUUID()}`;
    const proposalId = await seedClosedTrade(userId);
    const { getDb, getSocraticDecisionCase } = await import("../src/lib/db");
    const { matureSocraticDecisionOutcomes } = await import("../src/lib/outcome-engine");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    getDb().exec("ALTER TABLE model_decision_ledger RENAME TO model_decision_ledger_away");
    try {
      const result = await matureSocraticDecisionOutcomes(userId, { now: NOW, fetchOHLC, fetchQuote: async () => undefined, llm: async () => undefined });
      // The outcome itself was still written.
      expect(result.closed).toBe(1);
      expect(getSocraticDecisionCase(proposalId, userId)?.outcome?.status).toBe("won");
      expect(warn.mock.calls.some((call) => String(call[0]).includes("model decision ledger sync failed"))).toBe(true);
    } finally {
      getDb().exec("ALTER TABLE model_decision_ledger_away RENAME TO model_decision_ledger");
      warn.mockRestore();
    }
    // The next pass catches the row up.
    const { syncModelDecisionLedger } = await ledger();
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 1, inserted: 1, updated: 0 });
    expect(await rowById(userId, proposalId)).toMatchObject({ outcomeStatus: "won" });
  });
});
