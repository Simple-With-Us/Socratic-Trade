/**
 * ST-4692 final pass, group G-A (second pass): the strategy run's two Red review sites record what
 * they should, through the real strategy loop with Red's `debateProposal` and the broker mocked.
 *
 *  - F1 at the final-size site: a final broker-adjusted size held because Red had no independent
 *    reviewer (the D1 receipt) says "no independent reviewer", never "not configured", in the stored
 *    owner-approval reason, the human-review summary and the re-review audit.
 *  - W2 at the final-size site: an unavailable re-review spreads its diagnostics onto
 *    red_team_rereview_after_broker_minimum without changing any field that audit already had.
 *  - W2 at both "threw unexpectedly" sites: the stored reason is redacted, and the audit carries the
 *    error's name and a stack head of file names and line numbers only.
 *
 * Key-shaped strings here are plain low-entropy placeholders, never real keys.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_POLICY } from "../src/lib/defaults";
import type { BrokerGateway, MarketQuote, MarketScan } from "../src/lib/types";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

const { debateProposal, reviewEquityOrder, placeEquityOrder } = vi.hoisted(() => ({
  debateProposal: vi.fn(),
  reviewEquityOrder: vi.fn(),
  placeEquityOrder: vi.fn()
}));

vi.mock("../src/lib/red-team", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/red-team")>();
  return { ...actual, debateProposal };
});

vi.mock("../src/lib/vector-db", () => ({
  managedVectorLedgerAuthority: vi.fn(),
  getCurrentVectorProviderAuthority: vi.fn(),
  findRelevantExperiences: async () => [],
  upsertExperiences: async () => {},
  retrieveContext: async () => [],
  retrieveContextDetailed: async () => [],
  defaultMinScore: () => 0.3,
  defaultRelevanceFloor: () => 0.3,
  defaultDedupeSimilarity: () => 0.6,
  formatChunkWithProvenance: (chunk: { text: string }) => chunk.text,
  storeContext: async () => {},
  storeContexts: async () => {}
}));

vi.mock("../src/lib/approval-quote-scan", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/approval-quote-scan")>();
  return {
    ...actual,
    loadApprovalQuoteScan: async () =>
      actual.buildApprovalQuoteScan(
        { AAPL: { symbol: "AAPL", price: 200, bid: 199, ask: 200, provider: "test-scan", asOf: new Date().toISOString() } },
        []
      )
  };
});

vi.mock("../src/lib/market", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/market")>();
  return {
    ...actual,
    scanMarket: async (): Promise<MarketScan> => {
      const asOf = new Date().toISOString();
      const quotes: MarketQuote[] = [
        {
          symbol: "AAPL",
          price: 10,
          bid: 9.99,
          ask: 10,
          volume: 1_000_000,
          intradayChangePct: 0.5,
          positionMarketValue: 0,
          score: 80,
          provider: "test-scan",
          asOf
        }
      ];
      return {
        source: "test-scan",
        generatedAt: asOf,
        scannedSymbols: quotes.length,
        returnedQuotes: quotes.length,
        topCandidates: quotes,
        sectorBySymbol: { AAPL: "Technology" },
        quotesBySymbol: { AAPL: quotes[0] },
        warnings: []
      };
    }
  };
});

const ACCOUNT = "RH-G-A-FINAL-SIZE-CAPTURE";
const ACCOUNT_ID = "g-a-final-size-capture-account";
const FAKE_KEY = `sk-or-v1-${"a".repeat(48)}`;

function gateway(): BrokerGateway {
  return {
    getAccounts: async () => [{ accountNumber: ACCOUNT, label: "G-A final-size capture", agenticAllowed: true }],
    getPortfolio: async () => ({
      accountNumber: ACCOUNT,
      totalMarketValue: 100,
      buyingPower: 100,
      equityMarketValue: 0,
      optionMarketValue: 0,
      cash: 100
    }),
    getEquityPositions: async () => [],
    getEquityOrders: async () => [],
    getEquityQuotes: async (_account, symbols) =>
      Object.fromEntries(symbols.map((symbol) => [symbol, { symbol, bid: 9.99, ask: 10, asOf: new Date().toISOString() }])),
    getEquityTradability: async (_account, symbols) =>
      Object.fromEntries(symbols.map((symbol) => [symbol, { tradable: true, fractional: true }])),
    reviewEquityOrder,
    placeEquityOrder,
    cancelEquityOrder: async () => ({ orderId: randomUUID(), refId: randomUUID(), state: "cancelled", raw: {} })
  };
}

vi.mock("../src/lib/broker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/broker")>();
  return { ...actual, getBrokerGateway: () => gateway() };
});

beforeEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-g-a-final-size-capture-${randomUUID()}.db`)}`;
  debateProposal.mockReset();
  reviewEquityOrder.mockReset();
  placeEquityOrder.mockReset();
  placeEquityOrder.mockResolvedValue({ orderId: randomUUID(), refId: randomUUID(), state: "filled", raw: {} });
});

function stubGreenProposal(): void {
  vi.stubGlobal("fetch", async (url: string | URL | Request) => {
    const href = String(url);
    if (href.includes("openrouter.ai") || href.includes("api.openai.com")) {
      return new Response(
        JSON.stringify({
          output_text: JSON.stringify({
            proposals: [
              {
                symbol: "AAPL",
                side: "buy",
                type: "market",
                dollarAmount: 0.25,
                timeInForce: "gfd",
                marketHours: "regular_hours",
                rationale: "Small-account value setup.",
                tradeThesisTag: "Value-Quality",
                entryMarketRegime: "Neutral (Normal Volatility)",
                confidenceScore: 75
              }
            ]
          })
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response("not found", { status: 404 });
  });
}

/** The first broker review is below the broker minimum, so the order is bumped and Red re-reviews
 *  the final broker-adjusted size; every later review passes. */
function brokerMinimumBump(): void {
  reviewEquityOrder
    .mockResolvedValueOnce({
      estimatedNotional: 0.25,
      alerts: [],
      preflightBlock: { alertTypes: ["EQUITY_DOLLAR_BASED_MINIMUM_AMOUNT_ERROR"], message: "below broker minimum" },
      raw: {}
    })
    .mockImplementation(async (input: { dollarAmount?: number; quantity?: number }) => ({
      estimatedNotional: input.dollarAmount ?? (input.quantity ?? 0) * 10,
      alerts: [],
      raw: {}
    }));
}

/** Every broker review passes: no bump, so Red reviews the opening once. */
function brokerAlwaysAccepts(): void {
  reviewEquityOrder.mockImplementation(async (input: { dollarAmount?: number; quantity?: number }) => ({
    estimatedNotional: input.dollarAmount ?? (input.quantity ?? 0) * 10,
    alerts: [],
    raw: {}
  }));
}

async function configureAccount(userId: string): Promise<void> {
  const { setPolicy, upsertConnectedAccount, upsertUserApiKey } = await import("../src/lib/db");
  upsertConnectedAccount({
    id: ACCOUNT_ID,
    userId,
    broker: "robinhood",
    environment: "paper",
    accountNumber: ACCOUNT,
    label: "G-A final-size capture account",
    isActive: true
  });
  upsertUserApiKey(userId, "openrouter", "test-openai-key", "test fixture");
  setPolicy(
    {
      ...DEFAULT_POLICY,
      accountNumber: ACCOUNT,
      connectedAccountId: ACCOUNT_ID,
      activeBroker: "robinhood",
      systemState: "active",
      strategyAuthority: "decide",
      llmModel: "openai/gpt-4.1-mini",
      redTeamLlmModel: "gpt-5.6-terra",
      includedIndices: [],
      additionalSymbols: ["AAPL"]
    },
    userId
  );
}

async function auditPayloads(userId: string, kind: string): Promise<Array<Record<string, unknown>>> {
  const { listAudit } = await import("../src/lib/db");
  return listAudit(500, userId)
    .filter((event) => event.kind === kind)
    .map((event) => event.payload as Record<string, unknown>);
}

const APPROVE = {
  verdict: "approve",
  rejected: false,
  available: true,
  reason: "Initial finalized size is acceptable.",
  model: "gpt-5.6-terra"
};

/** What debateProposal returns for D1: the only Red reviewer is on the proposer's own line. */
const D1_NO_INDEPENDENT_REVIEWER = {
  rejected: false,
  available: false,
  reason: "Red Team review unavailable: every Red reviewer is on the proposer's own model line.",
  failureKind: "not_configured",
  selection: {
    mode: "single",
    unavailable: { reason: "only_proposer", message: "Every Red reviewer is on the proposer's own model line." }
  }
};

/** A stack head is file names and line numbers only: no directory, no function name, no message. */
function expectFileLineStackHead(stackHead: unknown): void {
  expect(typeof stackHead).toBe("string");
  const head = String(stackHead);
  expect(head).toMatch(/^[A-Za-z0-9._-]+:\d+( < [A-Za-z0-9._-]+:\d+){0,2}$/);
  expect(head).not.toContain("/");
  expect(head).not.toContain("\\");
  expect(head).not.toContain("boom");
}

function expectNoKey(value: unknown): void {
  const text = JSON.stringify(value);
  expect(text).not.toContain(FAKE_KEY);
  expect(text).not.toContain("a".repeat(40));
}

describe("F1 at the final-size site: a D1 hold says 'no independent reviewer'", () => {
  it("the owner-approval reason, the human-review summary and the re-review audit name the receipt, not 'not configured'", async () => {
    debateProposal.mockResolvedValueOnce(APPROVE).mockResolvedValueOnce(D1_NO_INDEPENDENT_REVIEWER);
    brokerMinimumBump();
    stubGreenProposal();
    const userId = `g-a-final-size-f1-${randomUUID()}`;
    await configureAccount(userId);
    const { runStrategyOnce } = await import("../src/lib/strategy");
    const { listRecentProposals } = await import("../src/lib/db");

    const result = await runStrategyOnce(userId);

    expect(result.status).toBe("completed");
    expect(debateProposal).toHaveBeenCalledTimes(2);
    expect(placeEquityOrder).not.toHaveBeenCalled();
    const row = listRecentProposals(ACCOUNT, 20, userId).find((candidate) => candidate.proposal.symbol === "AAPL");
    const reason = String(row?.proposal.finalSizeReview?.ownerApprovalReason);
    expect(row?.proposal.finalSizeReview?.ownerApprovalRequired).toBe(true);
    expect(reason).toContain("could not be re-reviewed by Red (no independent reviewer)");
    expect(reason).not.toContain("(not configured)");
    const summary = row?.proposal.humanReviewReasons?.find((entry) => entry.code === "final_size_red_team")?.summary ?? "";
    expect(summary).toContain("(no independent reviewer)");
    expect(summary).not.toContain("(not configured)");
    const [rereview] = await auditPayloads(userId, "red_team_rereview_after_broker_minimum");
    expect(String(rereview?.ownerApprovalReason)).toContain("(no independent reviewer)");
    expect(String(rereview?.ownerApprovalReason)).not.toContain("(not configured)");
  }, 30_000);
});

describe("W2 at the final-size site: an unavailable re-review records what was tried", () => {
  it("spreads the diagnostics onto the re-review audit without changing a field it already had", async () => {
    debateProposal.mockResolvedValueOnce(APPROVE).mockResolvedValueOnce({
      rejected: false,
      available: false,
      reason: "Red Team review unavailable: the reviewer returned HTTP 503.",
      failureKind: "provider_error",
      model: "gpt-5.6-terra",
      diagnostics: {
        triedModels: ["gpt-5.6-terra", "mistral-small-latest"],
        model: "mistral-small-latest",
        provider: "openrouter",
        httpStatus: 503,
        providerDetail: "Service Unavailable"
      }
    });
    brokerMinimumBump();
    stubGreenProposal();
    const userId = `g-a-final-size-w2-${randomUUID()}`;
    await configureAccount(userId);
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce(userId);

    expect(result.status).toBe("completed");
    const rereviews = await auditPayloads(userId, "red_team_rereview_after_broker_minimum");
    expect(rereviews).toHaveLength(1);
    expect(rereviews[0]).toMatchObject({
      runId: result.runId,
      available: false,
      ownerApprovalRequired: true,
      // The field the audit already had keeps its meaning: the result's own model, not the
      // diagnostics' last attempt.
      model: "gpt-5.6-terra",
      triedModels: ["gpt-5.6-terra", "mistral-small-latest"],
      provider: "openrouter",
      httpStatus: 503,
      providerDetail: "Service Unavailable"
    });
  }, 30_000);

  it("a final-size re-review that serves records no diagnostics (unchanged audit shape)", async () => {
    debateProposal.mockResolvedValueOnce(APPROVE).mockResolvedValueOnce({
      ...APPROVE,
      reason: "Final size is fine.",
      diagnostics: { triedModels: ["gpt-5.6-terra"], provider: "openrouter" }
    });
    brokerMinimumBump();
    stubGreenProposal();
    const userId = `g-a-final-size-ok-${randomUUID()}`;
    await configureAccount(userId);
    const { runStrategyOnce } = await import("../src/lib/strategy");

    await runStrategyOnce(userId);

    const [rereview] = await auditPayloads(userId, "red_team_rereview_after_broker_minimum");
    expect(rereview).toBeDefined();
    expect(Object.keys(rereview!).sort()).toEqual(
      [
        "runId",
        "symbol",
        "side",
        "fromNotional",
        "bumpedNotional",
        "finalNotional",
        "verdict",
        "available",
        "model",
        "ownerApprovalRequired"
      ].sort()
    );
  }, 30_000);
});

describe("W2 at both 'threw unexpectedly' sites: redacted reason, error name and file:line stack head", () => {
  it("final-size site: debateProposal throws; the stored reason is redacted and the re-review audit carries errorName and stackHead", async () => {
    debateProposal.mockResolvedValueOnce(APPROVE).mockRejectedValueOnce(new TypeError(`boom ${FAKE_KEY}`));
    brokerMinimumBump();
    stubGreenProposal();
    const userId = `g-a-final-size-throw-${randomUUID()}`;
    await configureAccount(userId);
    const { runStrategyOnce } = await import("../src/lib/strategy");
    const { listRecentProposals } = await import("../src/lib/db");

    const result = await runStrategyOnce(userId);

    expect(result.status).toBe("completed");
    expect(placeEquityOrder).not.toHaveBeenCalled();
    const row = listRecentProposals(ACCOUNT, 20, userId).find((candidate) => candidate.proposal.symbol === "AAPL");
    expect(row?.proposal.redTeamVerdict?.available).toBe(false);
    expect(String(row?.proposal.redTeamVerdict?.reason)).toMatch(/^Final-size Red Team review threw unexpectedly: boom /);
    expect(String(row?.proposal.finalSizeReview?.ownerApprovalReason)).toContain("(provider error)");
    expectNoKey(row?.proposal);
    const rereviews = await auditPayloads(userId, "red_team_rereview_after_broker_minimum");
    expect(rereviews).toHaveLength(1);
    expect(rereviews[0]).toMatchObject({ runId: result.runId, available: false, errorName: "TypeError" });
    expect(String(rereviews[0]!.errorMessage)).toMatch(/^TypeError: boom /);
    expectFileLineStackHead(rereviews[0]!.stackHead);
    expect(rereviews[0]).not.toHaveProperty("model");
    expectNoKey(rereviews[0]);
  }, 30_000);

  it("opening site: debateProposal throws; the stored reason is redacted and strategy_red_team_unavailable carries errorName and stackHead", async () => {
    debateProposal.mockRejectedValueOnce(new TypeError(`boom ${FAKE_KEY}`));
    brokerAlwaysAccepts();
    stubGreenProposal();
    const userId = `g-a-opening-throw-${randomUUID()}`;
    await configureAccount(userId);
    const { runStrategyOnce } = await import("../src/lib/strategy");
    const { listRecentProposals } = await import("../src/lib/db");

    const result = await runStrategyOnce(userId);

    expect(result.status).toBe("completed");
    expect(debateProposal).toHaveBeenCalledTimes(1);
    expect(placeEquityOrder).not.toHaveBeenCalled();
    const row = listRecentProposals(ACCOUNT, 20, userId).find((candidate) => candidate.proposal.symbol === "AAPL");
    expect(row?.proposal.redTeamVerdict?.available).toBe(false);
    expect(String(row?.proposal.redTeamVerdict?.reason)).toMatch(/^Red Team review threw unexpectedly: boom /);
    expectNoKey(row?.proposal);
    const unavailable = await auditPayloads(userId, "strategy_red_team_unavailable");
    expect(unavailable).toHaveLength(1);
    expect(unavailable[0]).toMatchObject({
      runId: result.runId,
      symbol: "AAPL",
      failureKind: "provider_error",
      heldForHuman: true,
      errorName: "TypeError"
    });
    expect(String(unavailable[0]!.reason)).toMatch(/^Red Team review threw unexpectedly: boom /);
    expect(String(unavailable[0]!.errorMessage)).toMatch(/^TypeError: boom /);
    expectFileLineStackHead(unavailable[0]!.stackHead);
    expectNoKey(unavailable[0]);
  }, 30_000);
});
