/**
 * Inline placement-error reconciliation (the "always uncertain" fix). When placeEquityOrder THROWS,
 * we no longer immediately fire a perpetual "verify with broker" alert — we ask the broker (via the
 * refId idempotency key) what actually happened and map to a DEFINITE status where we can:
 *   - order present + live        → "placed" (recovered), fill booked, NO uncertain alert
 *   - order present + filled      → "filled" (recovered), fill booked, caps remain consumed
 *   - order present + declined    → "rejected_by_broker"
 *   - order absent                → "not_placed" (safe to retry)
 *   - broker unreachable          → stays "placing" + the (protected) "verify with broker" alert
 *
 * Driven end-to-end through the REAL executeProposal (approval path) with a mocked BrokerGateway
 * whose placeEquityOrder throws and whose post-placement getEquityOrders is scripted per case.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_POLICY } from "../src/lib/defaults";
import { normalizeSymbol } from "../src/lib/money";
import type { BrokerGateway, EquityOrder, ExecutedOrder, MarketQuote, MarketScan, ReviewedOrder } from "../src/lib/types";

vi.mock("../src/lib/vector-db", () => ({
  managedVectorLedgerAuthority: vi.fn(),
  getCurrentVectorProviderAuthority: vi.fn(),
  findRelevantExperiences: async () => [],
  upsertExperiences: async () => {},
  retrieveContext: async () => [],
  storeContext: async () => {},
  storeContexts: async () => {}
}));

// Stub ONLY scanMarket so approval reconcile doesn't fan out to live fetches (same rationale as the
// broker-minimum-bump-execute suite).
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
      const aapl: MarketQuote = {
        symbol: "AAPL",
        price: 200,
        bid: 199,
        ask: 200,
        volume: 1_000_000,
        intradayChangePct: 0,
        positionMarketValue: 0,
        score: 1,
        provider: "test-scan",
        asOf
      };
      return {
        source: "test-scan",
        generatedAt: asOf,
        scannedSymbols: 1,
        returnedQuotes: 1,
        topCandidates: [aapl],
        sectorBySymbol: {},
        quotesBySymbol: { AAPL: aapl },
        warnings: []
      };
    }
  };
});

// Put back the environment this file changes once it finishes (restore-mutated-config rule).
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

const ACCOUNT = "RECONCILE-TEST";

// Scriptable gateway: placeEquityOrder captures the internally-generated refId and throws;
// getEquityOrders returns [] BEFORE placement (so any pre-placement poll is inert) and the scripted
// post-placement result afterwards (or throws to simulate an unreachable broker).
let capturedRefId = "";
let placementAttempted = false;
let postPlacementOrders: EquityOrder[] = [];
let getEquityOrdersThrowsAfterPlacement = false;
// Whether the mocked broker's order list is authoritative for recently-terminal orders. Default
// true (Alpaca-like) so "order ABSENT → not_placed" exercises the safe-to-retry path; the
// conservative case (Robinhood-like, terminal inclusion unverified) sets it false so an absent order
// stays 'placing' + uncertain instead of being wrongly declared not_placed.
let authoritativeOrderList = true;
// What the mocked broker's tradability lookup answers (ST-4728 BM-01): "tradable" (the default)
// returns an explicit entry for every requested symbol, "failed" returns no entry at all (a failed
// lookup), and "refused" returns an explicit `{ tradable: false }` verdict.
let tradabilityOutcome: "tradable" | "failed" | "refused" = "tradable";

const placeImpl = async (input: { refId: string }): Promise<ExecutedOrder> => {
  capturedRefId = input.refId;
  placementAttempted = true;
  throw new Error("network timeout during placement");
};
const getOrdersImpl = async (): Promise<EquityOrder[]> => {
  if (!placementAttempted) return [];
  if (getEquityOrdersThrowsAfterPlacement) throw new Error("broker unreachable");
  return postPlacementOrders;
};
const placeEquityOrder = vi.fn(placeImpl);
const getEquityOrders = vi.fn(getOrdersImpl);

function echoReview(input: { dollarAmount?: number; quantity?: number }): ReviewedOrder {
  return { estimatedNotional: input.dollarAmount ?? (input.quantity ?? 0) * 200, alerts: [], raw: {} };
}

function makeGateway() {
  return {
    ordersListIncludesTerminal: authoritativeOrderList,
    getAccounts: async () => [{ accountNumber: ACCOUNT, type: "brokerage" }],
    getPortfolio: async () => ({
      accountNumber: ACCOUNT,
      totalMarketValue: 5000,
      buyingPower: 2500,
      equityMarketValue: 5000,
      optionMarketValue: 0,
      cash: 2500
    }),
    getEquityPositions: async () => [],
    getEquityOrders,
    getEquityQuotes: async () => ({ AAPL: { bid: 199, ask: 200, asOf: new Date().toISOString() } }),
    getEquityTradability: async (_acc: string, symbols: string[]) => {
      // Real adapters key the record by normalized symbol (alpaca.ts/robinhood.ts), so the mock must
      // too: a stored proposal whose symbol is not normalized then exercises the lookup faithfully.
      if (tradabilityOutcome === "failed") return {};
      if (tradabilityOutcome === "refused") {
        return Object.fromEntries(
          symbols.map((s) => [normalizeSymbol(s), { tradable: false, fractional: false, reason: "Symbol is not tradable on this exchange." }])
        );
      }
      return Object.fromEntries(symbols.map((s) => [normalizeSymbol(s), { tradable: true, fractional: true }]));
    },
    reviewEquityOrder: vi.fn(async (i) => echoReview(i)),
    placeEquityOrder,
    cancelEquityOrder: async () => ({ ok: true })
  };
}

// Minimal typed gateway for direct flagStalePlacingIntents calls: every member rejects
// unless the case overrides it, so the mock provably satisfies BrokerGateway without `as never`.
function stubBrokerGateway(overrides: Partial<BrokerGateway>): BrokerGateway {
  const missing = (name: string) => async () => Promise.reject(new Error(`stubBrokerGateway: ${name} not implemented`));
  return {
    getAccounts: missing("getAccounts"),
    getPortfolio: missing("getPortfolio"),
    getEquityPositions: missing("getEquityPositions"),
    getEquityOrders: missing("getEquityOrders"),
    getEquityQuotes: missing("getEquityQuotes"),
    getEquityTradability: missing("getEquityTradability"),
    reviewEquityOrder: missing("reviewEquityOrder"),
    placeEquityOrder: missing("placeEquityOrder"),
    cancelEquityOrder: missing("cancelEquityOrder"),
    ...overrides
  };
}

vi.mock("../src/lib/broker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/broker")>();
  return { ...actual, getBrokerGateway: () => makeGateway() };
});

async function seedApprovedProposal(
  userId: string,
  opts?: { stopPlan?: { style: "fixed"; rationale?: string }; omitReferencePrice?: boolean; symbol?: string }
): Promise<string> {
  const { upsertConnectedAccount, setPolicy, insertProposal } = await import("../src/lib/db");
  upsertConnectedAccount({
    id: "acc-reconcile-test",
    userId,
    broker: "robinhood",
    environment: "paper",
    accountNumber: ACCOUNT,
    isActive: true,
    label: "Reconcile Test"
  });
  setPolicy(
    {
      ...DEFAULT_POLICY,
      accountNumber: ACCOUNT,
      connectedAccountId: "acc-reconcile-test",
      activeBroker: "robinhood",
      systemState: "active",
      maxDailyNotional: 50_000,
      maxOrderNotional: 10_000
    },
    userId
  );
  const proposalId = randomUUID();
  insertProposal({
    id: proposalId,
    runId: randomUUID(),
    accountNumber: ACCOUNT,
    userId,
    proposal: {
      symbol: opts?.symbol ?? "AAPL",
      side: "buy",
      type: "market",
      quantity: 1, // 1 @ ~$200 stays under the NAV-derived $250 per-order / 25% position caps
      timeInForce: "gfd",
      marketHours: "regular_hours",
      rationale: "reconcile integration test",
      tradeThesisTag: "Momentum-Breakout",
      entryMarketRegime: "Neutral (Normal Volatility)",
      ...(opts?.omitReferencePrice ? {} : { referencePrice: 200 }),
      ...(opts?.stopPlan ? { stopPlan: opts.stopPlan } : {})
    },
    decision: { approved: true, reasons: [] },
    status: "proposed"
  });
  return proposalId;
}

beforeEach(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
  capturedRefId = "";
  placementAttempted = false;
  postPlacementOrders = [];
  getEquityOrdersThrowsAfterPlacement = false;
  authoritativeOrderList = true;
  tradabilityOutcome = "tradable";
  placeEquityOrder.mockReset();
  placeEquityOrder.mockImplementation(placeImpl);
  getEquityOrders.mockReset();
  getEquityOrders.mockImplementation(getOrdersImpl);
  // Deterministic booked price for the recovered fill (the paper cost model would nudge it).
  process.env.PAPER_EXECUTION_COST_MODEL = "off";
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-placement-reconcile-${randomUUID()}.db`)}`;
});

afterEach(() => {
  // The shared tradability override is restored right after the test that set it, not just
  // before the next one (Kody review 4810180397).
  tradabilityOutcome = "tradable";
});

function brokerOrder(over: Partial<EquityOrder>): EquityOrder {
  return {
    id: `ord-${randomUUID()}`,
    symbol: "AAPL",
    side: "buy",
    type: "market",
    state: "accepted",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...over
  };
}

describe("inline placement-error reconciliation via executeProposal", () => {
  it("throw + order PRESENT (live) → placed, fill pending_reconciliation, NO uncertain alert", async () => {
    const userId = `reco-live-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    postPlacementOrders = []; // set below once we know the captured refId is used at reconcile time
    // getEquityOrders reads postPlacementOrders lazily at call time; script it to echo the captured
    // refId by using a getter-like closure: replace the array right before executeProposal reconciles.
    getEquityOrders.mockImplementation(async () => {
      if (!placementAttempted) return [];
      return [brokerOrder({ clientOrderId: capturedRefId, state: "accepted" })];
    });

    const { executeProposal } = await import("../src/lib/strategy");
    const { getProposal, listFillEventsByProposalId, listNotificationEvents } = await import("../src/lib/db");

    const result = await executeProposal(proposalId, userId);
    expect(result.status).toBe("placed");

    expect(getProposal(proposalId, userId)?.status).toBe("placed");
    const fills = listFillEventsByProposalId(proposalId, userId);
    expect(fills.length).toBe(1);
    expect(fills[0].status).toBe("pending_reconciliation");

    const notifs = listNotificationEvents(userId);
    expect(notifs.some((n) => n.type === "run_failed" && (n.payload as Record<string, unknown>).reconcile === "uncertain")).toBe(false);
    expect(notifs.some((n) => n.type === "fill" && (n.payload as Record<string, unknown>).reconcile === "recovered")).toBe(true);
  });

  it("throw + order PRESENT (filled) → filled, caps consumed, fill booked at broker price/qty", async () => {
    const userId = `reco-filled-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    getEquityOrders.mockImplementation(async () => {
      if (!placementAttempted) return [];
      return [brokerOrder({ clientOrderId: capturedRefId, state: "filled", filledQuantity: 1, averagePrice: 201.5 })];
    });

    const { executeProposal } = await import("../src/lib/strategy");
    const { dailyExecutionStats, getProposal, getSocraticDecisionCase, listFillEventsByProposalId, notionalInLastMinutes } = await import("../src/lib/db");

    const result = await executeProposal(proposalId, userId);
    expect(result.status).toBe("filled");
    expect(getProposal(proposalId, userId)?.status).toBe("filled");
    const fills = listFillEventsByProposalId(proposalId, userId);
    expect(fills.length).toBe(1);
    expect(fills[0].status).toBe("filled");
    expect(fills[0].quantity).toBe(1);
    expect(fills[0].price).toBe(201.5);
    expect(dailyExecutionStats(ACCOUNT, new Date(), userId)).toMatchObject({ orderCount: 1, openingOrderCount: 1, notional: 201.5 });
    expect(notionalInLastMinutes(ACCOUNT, 60, new Date(), userId)).toMatchObject({ orderCount: 1, openingOrderCount: 1, notional: 201.5 });
    expect(getSocraticDecisionCase(proposalId, userId)).toMatchObject({ status: "filled" });
    expect(getSocraticDecisionCase(proposalId, userId)?.evidence[0]).toMatchObject({ title: "Order filled" });
  });

  it("throw + order PRESENT with quantity but no realized price stays pending reconciliation", async () => {
    const userId = `reco-unpriced-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    getEquityOrders.mockImplementation(async () => {
      if (!placementAttempted) return [];
      return [brokerOrder({ clientOrderId: capturedRefId, state: "filled", filledQuantity: 1 })];
    });

    const { executeProposal } = await import("../src/lib/strategy");
    const { getProposal, getSocraticDecisionCase, listFillEventsByProposalId } = await import("../src/lib/db");

    const result = await executeProposal(proposalId, userId);
    expect(result).toMatchObject({ status: "placed", brokerState: "filled", fillStatus: "pending_reconciliation" });
    expect(listFillEventsByProposalId(proposalId, userId)).toMatchObject([{ status: "pending_reconciliation", quantity: 1, price: 0, notional: 0 }]);
    expect(getProposal(proposalId, userId)?.status).toBe("placed");
    expect(getSocraticDecisionCase(proposalId, userId)?.status).toBe("placed");
  });

  it("throw + terminal order with executed quantity → filled at the real partial quantity, not declined", async () => {
    const userId = `reco-terminal-partial-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    getEquityOrders.mockImplementation(async () => {
      if (!placementAttempted) return [];
      return [brokerOrder({ clientOrderId: capturedRefId, state: "canceled", filledQuantity: 0.4, averagePrice: 202 })];
    });

    const { executeProposal } = await import("../src/lib/strategy");
    const { getProposal, getSocraticDecisionCase, listFillEventsByProposalId } = await import("../src/lib/db");

    const result = await executeProposal(proposalId, userId);
    expect(result).toMatchObject({ status: "filled", brokerState: "canceled", fillStatus: "filled" });
    const [fill] = listFillEventsByProposalId(proposalId, userId);
    expect(fill).toMatchObject({ status: "filled", quantity: 0.4, price: 202 });
    expect(fill.notional).toBeCloseTo(80.8);
    expect(getProposal(proposalId, userId)?.status).toBe("filled");
    expect(getProposal(proposalId, userId)?.estimatedNotional).toBeCloseTo(80.8);
    expect(getSocraticDecisionCase(proposalId, userId)?.status).toBe("filled");
    expect(getSocraticDecisionCase(proposalId, userId)?.notional).toBeCloseTo(80.8);
  });

  it("keeps a broker-confirmed direct fill at placing when receipt persistence fails, then stale recovery books it", async () => {
    const userId = `direct-receipt-failure-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    const brokerOrderId = `direct-${randomUUID()}`;
    placeEquityOrder.mockImplementation(async (input: { refId: string }) => {
      capturedRefId = input.refId;
      placementAttempted = true;
      return { orderId: brokerOrderId, refId: input.refId, state: "filled", filledQuantity: 1, averagePrice: 203, raw: {} };
    });

    const { executeProposal, flagStalePlacingIntents } = await import("../src/lib/strategy");
    const { getDb, getProposal, getSocraticDecisionCase, listFillEventsByProposalId } = await import("../src/lib/db");
    getDb().exec("CREATE TRIGGER fail_direct_fill BEFORE INSERT ON fill_events BEGIN SELECT RAISE(ABORT, 'forced fill receipt failure'); END;");

    // ST-4727 BA-01: a receipt-persistence failure is post-submit, so the caller gets an
    // uncertain result carrying the broker order id; the proposal row stays 'placing' so the
    // stale-placing sweep can recover it.
    const failedReceipt = await executeProposal(proposalId, userId);
    expect(failedReceipt).toMatchObject({ status: "uncertain", orderId: brokerOrderId, brokerState: "filled", fillStatus: "filled" });
    expect((failedReceipt.reasons ?? []).join(" ")).toContain("forced fill receipt failure");
    expect(getProposal(proposalId, userId)?.status).toBe("placing");
    expect(getSocraticDecisionCase(proposalId, userId)?.status).toBe("placing");
    expect(listFillEventsByProposalId(proposalId, userId)).toHaveLength(0);

    getDb().exec("DROP TRIGGER fail_direct_fill");
    getDb().prepare("UPDATE trade_proposals SET created_at = ? WHERE id = ? AND user_id = ?").run(
      new Date(Date.now() - 10 * 60_000).toISOString(),
      proposalId,
      userId
    );
    await flagStalePlacingIntents(
      stubBrokerGateway({
        getEquityOrders: async () => [brokerOrder({ id: brokerOrderId, clientOrderId: capturedRefId, state: "filled", filledQuantity: 1, averagePrice: 203 })]
      }),
      ACCOUNT,
      userId,
      "acc-reconcile-test"
    );

    expect(listFillEventsByProposalId(proposalId, userId)).toMatchObject([{ status: "filled", quantity: 1, price: 203, notional: 203 }]);
    expect(getProposal(proposalId, userId)).toMatchObject({ status: "filled", estimatedNotional: 203 });
    expect(getSocraticDecisionCase(proposalId, userId)).toMatchObject({ status: "filled", notional: 203 });
  });

  it("stale recovery with no positive price anchor books the fill but records no zero-basis stop plan", async () => {
    const userId = `reco-zero-basis-stop-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId, { stopPlan: { style: "fixed" }, omitReferencePrice: true });
    const brokerOrderId = `direct-zero-basis-${randomUUID()}`;
    placeEquityOrder.mockImplementation(async (input: { refId: string }) => {
      capturedRefId = input.refId;
      placementAttempted = true;
      return { orderId: brokerOrderId, refId: input.refId, state: "filled", filledQuantity: 1, averagePrice: 203, raw: {} };
    });

    const { executeProposal, flagStalePlacingIntents } = await import("../src/lib/strategy");
    const { getDb, getStopPlans, listFillEventsByProposalId } = await import("../src/lib/db");
    getDb().exec("CREATE TRIGGER fail_zero_basis_fill BEFORE INSERT ON fill_events BEGIN SELECT RAISE(ABORT, 'forced fill receipt failure'); END;");
    let receiptResult: { status?: string; reasons?: string[] } = {};
    try {
      receiptResult = await executeProposal(proposalId, userId);
    } finally {
      // The temporary trigger must go even when the success callback throws, or it leaks
      // into later tests sharing this database.
      getDb().exec("DROP TRIGGER IF EXISTS fail_zero_basis_fill");
    }
    // Control: the trigger must be what actually failed the fill receipt (surfaced as an
    // uncertain result since ST-4727 BA-01), otherwise the stale-recovery path below proves nothing.
    expect(receiptResult.status).toBe("uncertain");
    expect((receiptResult.reasons ?? []).join(" ")).toContain("forced fill receipt failure");
    getDb().prepare("UPDATE trade_proposals SET created_at = ? WHERE id = ? AND user_id = ?").run(
      new Date(Date.now() - 10 * 60_000).toISOString(),
      proposalId,
      userId
    );
    // Broker now reports the fill WITHOUT an average price and holds no position basis:
    // price resolves to 0 at both commitRecoveredOpeningStopPlan call sites.
    await flagStalePlacingIntents(
      stubBrokerGateway({
        getEquityOrders: async () => [brokerOrder({ id: brokerOrderId, clientOrderId: capturedRefId, state: "filled", filledQuantity: 1 })],
        getEquityPositions: async () => []
      }),
      ACCOUNT,
      userId,
      "acc-reconcile-test"
    );

    expect(listFillEventsByProposalId(proposalId, userId).length).toBeGreaterThan(0);
    expect(getStopPlans(ACCOUNT, userId)).not.toHaveProperty("AAPL");
  });

  it("does not finalize a broker-reported fill until the broker supplies a positive realized price", async () => {
    const userId = `direct-unpriced-fill-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    const brokerOrderId = `direct-unpriced-${randomUUID()}`;
    placeEquityOrder.mockImplementation(async (input: { refId: string }) => {
      capturedRefId = input.refId;
      placementAttempted = true;
      return { orderId: brokerOrderId, refId: input.refId, state: "filled", filledQuantity: 1, raw: {} };
    });

    const { executeProposal } = await import("../src/lib/strategy");
    const { getProposal, getSocraticDecisionCase, listFillEventsByProposalId } = await import("../src/lib/db");
    const result = await executeProposal(proposalId, userId);

    expect(result).toMatchObject({ status: "placed", brokerState: "filled", fillStatus: "pending_reconciliation" });
    expect(listFillEventsByProposalId(proposalId, userId)).toMatchObject([{ status: "pending_reconciliation", quantity: 1, price: 0, notional: 0 }]);
    expect(getProposal(proposalId, userId)?.status).toBe("placed");
    expect(getSocraticDecisionCase(proposalId, userId)?.status).toBe("placed");
  });

  it("keeps a nonterminal broker response without an order id at placing for refId recovery", async () => {
    const userId = `direct-missing-order-id-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    placeEquityOrder.mockImplementation(async (input: { refId: string }) => {
      capturedRefId = input.refId;
      placementAttempted = true;
      return { refId: input.refId, state: "accepted", raw: {} };
    });

    const { executeProposal } = await import("../src/lib/strategy");
    const { getProposal, getSocraticDecisionCase, listFillEventsByProposalId } = await import("../src/lib/db");
    // #3343 + ST-4727 BA-01: a missing order id from the broker is a non-placement outcome,
    // and post-submit it surfaces as an uncertain result instead of a throw.
    const result = await executeProposal(proposalId, userId);
    expect(result).toMatchObject({ status: "uncertain", brokerState: "accepted", fillStatus: "pending_reconciliation" });
    expect((result.reasons ?? []).join(" ")).toContain("without an order id");
    expect(getProposal(proposalId, userId)?.status).toBe("placing");
    expect(getSocraticDecisionCase(proposalId, userId)?.status).toBe("placing");
    expect(listFillEventsByProposalId(proposalId, userId)).toHaveLength(0);
  });

  it("HTTP 408 + order PRESENT → placed via reconcile, not an immediate retry", async () => {
    const userId = `reco-408-present-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    placeEquityOrder.mockImplementation(async (input: { refId: string }) => {
      capturedRefId = input.refId;
      placementAttempted = true;
      throw new Error("Broker HTTP 408 while placing");
    });
    getEquityOrders.mockImplementation(async () => {
      if (!placementAttempted) return [];
      return [brokerOrder({ clientOrderId: capturedRefId, state: "accepted" })];
    });

    const { executeProposal } = await import("../src/lib/strategy");
    const { getProposal } = await import("../src/lib/db");

    const result = await executeProposal(proposalId, userId);
    expect(result.status).toBe("placed");
    expect(result.orderId).toBeTruthy();
    expect(getProposal(proposalId, userId)?.status).toBe("placed");
    expect(getProposal(proposalId, userId)?.status).not.toBe("not_placed");
  });

  it("HTTP 408 + order ABSENT on an authoritative list → not_placed", async () => {
    const userId = `reco-408-absent-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    placeEquityOrder.mockImplementation(async (input: { refId: string }) => {
      capturedRefId = input.refId;
      placementAttempted = true;
      throw new Error("Broker HTTP 408 while placing");
    });
    getEquityOrders.mockImplementation(async () => {
      if (!placementAttempted) return [];
      return [brokerOrder({ clientOrderId: "some-other-key", state: "accepted" })];
    });

    const { executeProposal } = await import("../src/lib/strategy");
    const { getProposal } = await import("../src/lib/db");

    const result: Error = await executeProposal(proposalId, userId).then(
      (v) => { throw new Error(`expected throw, got ${JSON.stringify(v)}`); },
      (e) => e
    );
    expect(result.message).toMatch(/safe to retry/i);
    expect(getProposal(proposalId, userId)?.status).toBe("not_placed");
  });

  it("Tradier unexpected server error + order PRESENT → placed via reconcile, not not_placed", async () => {
    const userId = `reco-tradier-400-present-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    let listsAfterPlace = 0;
    placeEquityOrder.mockImplementation(async (input: { refId: string }) => {
      capturedRefId = input.refId;
      placementAttempted = true;
      throw new Error("Tradier order failed: Tradier HTTP 400: Unexpected server error");
    });
    getEquityOrders.mockImplementation(async () => {
      if (!placementAttempted) return [];
      listsAfterPlace += 1;
      return [brokerOrder({ clientOrderId: capturedRefId, state: "accepted" })];
    });

    const { executeProposal } = await import("../src/lib/strategy");
    const { getProposal } = await import("../src/lib/db");

    const result = await executeProposal(proposalId, userId);
    expect(listsAfterPlace).toBeGreaterThan(0);
    expect(result.status).toBe("placed");
    expect(result.orderId).toBeTruthy();
    expect(getProposal(proposalId, userId)?.status).toBe("placed");
    expect(getProposal(proposalId, userId)?.status).not.toBe("not_placed");
  });

  it("Tradier unexpected server error + order ABSENT → not_placed only after the broker list", async () => {
    const userId = `reco-tradier-400-absent-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    let listsAfterPlace = 0;
    placeEquityOrder.mockImplementation(async (input: { refId: string }) => {
      capturedRefId = input.refId;
      placementAttempted = true;
      throw new Error("Tradier order failed: Tradier HTTP 400: Unexpected server error");
    });
    getEquityOrders.mockImplementation(async () => {
      if (!placementAttempted) return [];
      listsAfterPlace += 1;
      return [brokerOrder({ clientOrderId: "some-other-key", state: "accepted" })];
    });

    const { executeProposal } = await import("../src/lib/strategy");
    const { getProposal } = await import("../src/lib/db");

    const result: Error = await executeProposal(proposalId, userId).then(
      (v) => { throw new Error(`expected throw, got ${JSON.stringify(v)}`); },
      (e) => e
    );
    expect(listsAfterPlace).toBeGreaterThan(0);
    expect(result.message).toMatch(/safe to retry/i);
    expect(getProposal(proposalId, userId)?.status).toBe("not_placed");
  });

  it("Tradier tag-lookup failure reconciles instead of booking not_placed up front", async () => {
    const userId = `reco-tradier-lookup-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    let listsAfterPlace = 0;
    placeEquityOrder.mockImplementation(async (input: { refId: string }) => {
      capturedRefId = input.refId;
      placementAttempted = true;
      throw new Error("Tradier order failed: Tradier order placement unverified: the tag lookup failed. Reconcile before retrying.");
    });
    getEquityOrders.mockImplementation(async () => {
      if (!placementAttempted) return [];
      listsAfterPlace += 1;
      return [brokerOrder({ clientOrderId: capturedRefId, state: "accepted" })];
    });

    const { executeProposal } = await import("../src/lib/strategy");
    const { getProposal } = await import("../src/lib/db");

    const result = await executeProposal(proposalId, userId);
    expect(listsAfterPlace).toBeGreaterThan(0);
    expect(result.status).toBe("placed");
    expect(getProposal(proposalId, userId)?.status).toBe("placed");
  });

  it("HTTP 500 + order PRESENT → placed via reconcile, not not_placed", async () => {
    const userId = `reco-500-present-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    let listsAfterPlace = 0;
    placeEquityOrder.mockImplementation(async (input: { refId: string }) => {
      capturedRefId = input.refId;
      placementAttempted = true;
      throw new Error("Tradier order failed: Tradier HTTP 500: Unexpected server error");
    });
    getEquityOrders.mockImplementation(async () => {
      if (!placementAttempted) return [];
      listsAfterPlace += 1;
      return [brokerOrder({ clientOrderId: capturedRefId, state: "accepted" })];
    });

    const { executeProposal } = await import("../src/lib/strategy");
    const { getProposal } = await import("../src/lib/db");

    const result = await executeProposal(proposalId, userId);
    expect(placeEquityOrder).toHaveBeenCalledTimes(1);
    expect(listsAfterPlace).toBeGreaterThan(0);
    expect(result.status).toBe("placed");
    expect(result.orderId).toBeTruthy();
    expect(getProposal(proposalId, userId)?.status).toBe("placed");
    expect(getProposal(proposalId, userId)?.status).not.toBe("not_placed");
    expect(getProposal(proposalId, userId)?.status).not.toBe("rejected_by_broker");
  });

  it("HTTP 500 + order ABSENT → not_placed only after the broker list", async () => {
    const userId = `reco-500-absent-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    let listsAfterPlace = 0;
    placeEquityOrder.mockImplementation(async (input: { refId: string }) => {
      capturedRefId = input.refId;
      placementAttempted = true;
      throw new Error("Alpaca order failed: HTTP 503 Service Unavailable");
    });
    getEquityOrders.mockImplementation(async () => {
      if (!placementAttempted) return [];
      listsAfterPlace += 1;
      return [brokerOrder({ clientOrderId: "some-other-key", state: "accepted" })];
    });

    const { executeProposal } = await import("../src/lib/strategy");
    const { getProposal } = await import("../src/lib/db");

    const result: Error = await executeProposal(proposalId, userId).then(
      (v) => { throw new Error(`expected throw, got ${JSON.stringify(v)}`); },
      (e) => e
    );
    expect(placeEquityOrder).toHaveBeenCalledTimes(1);
    expect(listsAfterPlace).toBeGreaterThan(0);
    expect(result.message).toMatch(/safe to retry/i);
    expect(getProposal(proposalId, userId)?.status).toBe("not_placed");
    expect(getProposal(proposalId, userId)?.status).not.toBe("rejected_by_broker");
  });

  it("caller timeout + order PRESENT → placed via reconcile, not an immediate retry", async () => {
    const userId = `reco-timeout-present-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    placeEquityOrder.mockImplementation(async (input: { refId: string }) => {
      capturedRefId = input.refId;
      placementAttempted = true;
      throw new Error("network timeout during placement");
    });
    getEquityOrders.mockImplementation(async () => {
      if (!placementAttempted) return [];
      return [brokerOrder({ clientOrderId: capturedRefId, state: "accepted" })];
    });

    const { executeProposal } = await import("../src/lib/strategy");
    const { getProposal } = await import("../src/lib/db");

    const result = await executeProposal(proposalId, userId);
    expect(placeEquityOrder).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("placed");
    expect(getProposal(proposalId, userId)?.status).toBe("placed");
    expect(getProposal(proposalId, userId)?.status).not.toBe("not_placed");
  });

  it("HTTP 403 buying power is terminal rejected_by_broker and does not reconcile", async () => {
    const userId = `reco-403-terminal-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    let listsAfterPlace = 0;
    placeEquityOrder.mockImplementation(async (input: { refId: string }) => {
      capturedRefId = input.refId;
      placementAttempted = true;
      throw new Error("Tradier order failed: Tradier HTTP 403: Not enough buying power");
    });
    getEquityOrders.mockImplementation(async () => {
      if (!placementAttempted) return [];
      listsAfterPlace += 1;
      return [brokerOrder({ clientOrderId: capturedRefId, state: "accepted" })];
    });

    const { executeProposal } = await import("../src/lib/strategy");
    const { getProposal } = await import("../src/lib/db");

    const result: Error = await executeProposal(proposalId, userId).then(
      (v) => { throw new Error(`expected throw, got ${JSON.stringify(v)}`); },
      (e) => e
    );
    expect(placeEquityOrder).toHaveBeenCalledTimes(1);
    expect(listsAfterPlace).toBe(0);
    expect(result.message).toMatch(/buying power/i);
    expect(getProposal(proposalId, userId)?.status).toBe("rejected_by_broker");
    expect(getProposal(proposalId, userId)?.status).not.toBe("not_placed");
  });

  it("sandbox open deferral books not_placed without a broker list", async () => {
    const userId = `reco-deferral-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    let listsAfterPlace = 0;
    placeEquityOrder.mockImplementation(async (input: { refId: string }) => {
      capturedRefId = input.refId;
      placementAttempted = true;
      throw new Error(
        "Tradier sandbox quotes are 15 minutes delayed, so strategy runs and order placement wait until 16 minutes after the open (9:46am ET).  Safe to retry."
      );
    });
    getEquityOrders.mockImplementation(async () => {
      if (!placementAttempted) return [];
      listsAfterPlace += 1;
      return [brokerOrder({ clientOrderId: capturedRefId, state: "accepted" })];
    });

    const { executeProposal } = await import("../src/lib/strategy");
    const { getProposal } = await import("../src/lib/db");

    const result: Error = await executeProposal(proposalId, userId).then(
      (v) => { throw new Error(`expected throw, got ${JSON.stringify(v)}`); },
      (e) => e
    );
    expect(placeEquityOrder).toHaveBeenCalledTimes(1);
    expect(listsAfterPlace).toBe(0);
    expect(result.message).toMatch(/safe to retry/i);
    expect(getProposal(proposalId, userId)?.status).toBe("not_placed");
    expect(getProposal(proposalId, userId)?.status).not.toBe("rejected_by_broker");
  });

  it("HTTP 429 → not_placed (safe to retry), not rejected_by_broker", async () => {
    const userId = `reco-429-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    placeEquityOrder.mockImplementation(async (input: { refId: string }) => {
      capturedRefId = input.refId;
      placementAttempted = true;
      throw new Error("Alpaca order failed: HTTP 429 Too Many Requests");
    });

    const { executeProposal } = await import("../src/lib/strategy");
    const { getProposal } = await import("../src/lib/db");

    const result: Error = await executeProposal(proposalId, userId).then(
      (v) => { throw new Error(`expected throw, got ${JSON.stringify(v)}`); },
      (e) => e
    );
    expect(result.message).toMatch(/rate-limited/);
    expect(getProposal(proposalId, userId)?.status).toBe("not_placed");
    expect(getProposal(proposalId, userId)?.status).not.toBe("rejected_by_broker");
  });

  it("HTTP 422 duplicate client_order_id + order PRESENT → placed via reconcile, not rejected_by_broker", async () => {
    const userId = `reco-422-dup-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    placeEquityOrder.mockImplementation(async (input: { refId: string }) => {
      capturedRefId = input.refId;
      placementAttempted = true;
      throw new Error('HTTP 422 — {"message":"client_order_id must be unique"}');
    });
    getEquityOrders.mockImplementation(async () => {
      if (!placementAttempted) return [];
      return [brokerOrder({ clientOrderId: capturedRefId, state: "accepted" })];
    });

    const { executeProposal } = await import("../src/lib/strategy");
    const { getProposal, listFillEventsByProposalId } = await import("../src/lib/db");

    const result = await executeProposal(proposalId, userId);
    expect(result.status).toBe("placed");
    expect(result.orderId).toBeTruthy();
    expect(getProposal(proposalId, userId)?.status).toBe("placed");
    expect(getProposal(proposalId, userId)?.status).not.toBe("rejected_by_broker");
    expect(listFillEventsByProposalId(proposalId, userId).length).toBe(1);
  });

  it("HTTP 422 duplicate client_order_id + order ABSENT → not_placed, not rejected_by_broker", async () => {
    const userId = `reco-422-absent-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    placeEquityOrder.mockImplementation(async (input: { refId: string }) => {
      capturedRefId = input.refId;
      placementAttempted = true;
      throw new Error('HTTP 422 — {"message":"client_order_id must be unique"}');
    });
    getEquityOrders.mockImplementation(async () => {
      if (!placementAttempted) return [];
      return [brokerOrder({ clientOrderId: "some-other-key", state: "accepted" })];
    });

    const { executeProposal } = await import("../src/lib/strategy");
    const { getProposal, listFillEventsByProposalId } = await import("../src/lib/db");

    const result: Error = await executeProposal(proposalId, userId).then(
      (v) => { throw new Error(`expected throw, got ${JSON.stringify(v)}`); },
      (e) => e
    );
    expect(result.message).toMatch(/safe to retry/i);
    expect(getProposal(proposalId, userId)?.status).toBe("not_placed");
    expect(getProposal(proposalId, userId)?.status).not.toBe("rejected_by_broker");
    expect(listFillEventsByProposalId(proposalId, userId).length).toBe(0);
  });

  it("HTTP 409 + order PRESENT (live) → placed via reconcile, not rejected_by_broker", async () => {
    const userId = `reco-409-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    placeEquityOrder.mockImplementation(async (input: { refId: string }) => {
      capturedRefId = input.refId;
      placementAttempted = true;
      throw new Error("Alpaca order failed: HTTP 409 — client_order_id already exists");
    });
    getEquityOrders.mockImplementation(async () => {
      if (!placementAttempted) return [];
      return [brokerOrder({ clientOrderId: capturedRefId, state: "accepted" })];
    });

    const { executeProposal } = await import("../src/lib/strategy");
    const { getProposal, listFillEventsByProposalId } = await import("../src/lib/db");

    const result = await executeProposal(proposalId, userId);
    expect(result.status).toBe("placed");
    expect(result.orderId).toBeTruthy();
    expect(getProposal(proposalId, userId)?.status).toBe("placed");
    expect(listFillEventsByProposalId(proposalId, userId).length).toBe(1);
  });

  it("throw + order PRESENT (declined) → rejected_by_broker, decline alert, NO fill", async () => {
    const userId = `reco-declined-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    getEquityOrders.mockImplementation(async () => {
      if (!placementAttempted) return [];
      return [brokerOrder({ clientOrderId: capturedRefId, state: "rejected" })];
    });

    const { executeProposal } = await import("../src/lib/strategy");
    const { getProposal, listFillEventsByProposalId, listNotificationEvents } = await import("../src/lib/db");

    // #3343: synchronous decline → throw with brokerState persisted to rejected_by_broker.
    // The thrown Error message is the human-readable decline text (NOT the notification title).
    const result: Error = await executeProposal(proposalId, userId).then(
      (v) => { throw new Error(`expected throw, got ${JSON.stringify(v)}`); },
      (e) => e
    );
    expect(result.message).toContain("Broker declined the order");
    expect(getProposal(proposalId, userId)?.status).toBe("rejected_by_broker");
    expect(listFillEventsByProposalId(proposalId, userId).length).toBe(0);

    const notifs = listNotificationEvents(userId);
    const declined = notifs.find((n) => n.type === "run_failed" && (n.payload as Record<string, unknown>).reconcile === "declined");
    expect(declined).toBeTruthy();
    expect(declined?.title).toContain("declined by broker");
  });

  it("throw + order ABSENT → not_placed (safe to retry), NO fill, alert is sweepable", async () => {
    const userId = `reco-absent-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    getEquityOrders.mockImplementation(async () => {
      if (!placementAttempted) return [];
      // An unrelated order with a DIFFERENT clientOrderId must never false-match.
      return [brokerOrder({ clientOrderId: "some-other-key", state: "accepted" })];
    });

    const { executeProposal } = await import("../src/lib/strategy");
    const { getProposal, listFillEventsByProposalId, listNotificationEvents } = await import("../src/lib/db");

    // #3343: order absent (authoritative list) → throw with not_placed persisted.
    // The thrown Error message is the human-readable 'Order not placed (safe to retry)' text.
    const result: Error = await executeProposal(proposalId, userId).then(
      (v) => { throw new Error(`expected throw, got ${JSON.stringify(v)}`); },
      (e) => e
    );
    expect(result.message).toContain("Order not placed (safe to retry)");
    expect(getProposal(proposalId, userId)?.status).toBe("not_placed");
    expect(listFillEventsByProposalId(proposalId, userId).length).toBe(0);

    const notifs = listNotificationEvents(userId);
    const np = notifs.find((n) => n.type === "run_failed" && (n.payload as Record<string, unknown>).reconcile === "not_placed");
    expect(np).toBeTruthy();
    expect(np?.title).toContain("was NOT placed");
  });

  it("throw + order ABSENT + NON-authoritative list (Robinhood) → uncertain, stays 'placing', NOT not_placed", async () => {
    // (3) The conservative-broker guard: when the gateway can't guarantee its order list includes
    // recently-terminal orders (ordersListIncludesTerminal falsey), an absent order must NOT be
    // declared not_placed — a placed-then-filled order that aged out would be dropped and duplicated.
    // It must stay 'placing' + the protected uncertain alert instead.
    authoritativeOrderList = false;
    const userId = `reco-absent-conservative-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    getEquityOrders.mockImplementation(async () => {
      if (!placementAttempted) return [];
      // Order genuinely absent from a list that may omit terminal orders.
      return [brokerOrder({ clientOrderId: "some-other-key", state: "accepted" })];
    });

    const { executeProposal } = await import("../src/lib/strategy");
    const { getProposal, listFillEventsByProposalId, listNotificationEvents } = await import("../src/lib/db");

    // #3343 + review (ST-4727): the conservative-broker guard is post-submit, so the caller
    // gets the uncertain RESULT instead of a throw; the row stays 'placing'.
    // The reason keeps the network/timeout detail — the 'verify with broker' phrasing
    // lives on the notification title, not on the result reasons.
    const result = await executeProposal(proposalId, userId);
    expect(result.status).toBe("uncertain");
    expect((result.reasons ?? []).join(" ")).toMatch(/Order placement (failed|uncertain)/);
    // Must stay 'placing' (the ONLY durable-intent state) — never not_placed for a non-authoritative broker.
    expect(getProposal(proposalId, userId)?.status).toBe("placing");
    expect(listFillEventsByProposalId(proposalId, userId).length).toBe(0);

    const notifs = listNotificationEvents(userId);
    expect(notifs.some((n) => n.type === "run_failed" && (n.payload as Record<string, unknown>).reconcile === "not_placed")).toBe(false);
    const uncertain = notifs.find((n) => n.type === "run_failed" && (n.payload as Record<string, unknown>).reconcile === "uncertain");
    expect(uncertain).toBeTruthy();
    expect(uncertain?.title).toContain("verify with broker");
  });

  it("throw + broker UNREACHABLE → stays 'placing' + protected uncertain alert, NO fill", async () => {
    const userId = `reco-unreachable-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    getEquityOrdersThrowsAfterPlacement = true;

    const { executeProposal } = await import("../src/lib/strategy");
    const { getProposal, listFillEventsByProposalId, listNotificationEvents } = await import("../src/lib/db");

    // #3343 + review (ST-4727): broker unreachable is post-submit → the caller gets the
    // uncertain RESULT; the row stays 'placing' (regression guard #3).
    // The reason keeps the network/timeout detail — the 'verify with broker' phrasing
    // lives on the notification title, not on the result reasons.
    const result = await executeProposal(proposalId, userId);
    expect(result.status).toBe("uncertain");
    expect((result.reasons ?? []).join(" ")).toMatch(/Order placement (failed|uncertain)/);
    // The (3) regression guard: the row must remain 'placing' (NOT 'placing_failed') so the sweep
    // can finish it — this is the ONLY branch that leaves a durable intent.
    expect(getProposal(proposalId, userId)?.status).toBe("placing");
    expect(listFillEventsByProposalId(proposalId, userId).length).toBe(0);

    const notifs = listNotificationEvents(userId);
    const uncertain = notifs.find((n) => n.type === "run_failed" && (n.payload as Record<string, unknown>).reconcile === "uncertain");
    expect(uncertain).toBeTruthy();
    expect(uncertain?.title).toContain("verify with broker");
  });
});

describe("tradability lookup: a failed read is not a broker refusal (ST-4728 BM-01)", () => {
  it("no entry for the symbol leaves the approved card proposed, places nothing and throws retryable", async () => {
    const userId = `tradability-failed-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    tradabilityOutcome = "failed";

    const { executeProposal } = await import("../src/lib/strategy");
    const { getProposal, listAudit, listNotificationEvents } = await import("../src/lib/db");
    const { resolvePlacementOutcome } = await import("../src/lib/placement-outcome");

    const thrown: Error = await executeProposal(proposalId, userId).then(
      (v) => { throw new Error(`expected throw, got ${JSON.stringify(v)}`); },
      (e) => e
    );
    // The route edges classify by this marker, exactly as for the other pre-claim broker read failures.
    expect(thrown.message).toMatch(/safe to retry/);
    expect(thrown.message).toMatch(/tradability lookup for AAPL failed/);
    expect(resolvePlacementOutcome({ status: "error", reasons: [thrown.message] }).outcome).toBe("retryable");

    // No status write, no block notification, no "blocked" approval audit, and nothing placed.
    expect(getProposal(proposalId, userId)?.status).toBe("proposed");
    expect(getProposal(proposalId, userId)?.decision).toMatchObject({ approved: true });
    expect(placeEquityOrder).not.toHaveBeenCalled();
    expect(listNotificationEvents(userId).some((n) => n.type === "block")).toBe(false);
    const approvalAudits = listAudit(500, userId).filter((row) => row.kind === "proposal_approved");
    expect(approvalAudits.map((row) => (row.payload as { result?: string }).result)).not.toContain("blocked");
  });

  it("an explicit tradable: false answer still blocks the approved card as before", async () => {
    const userId = `tradability-refused-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId);
    tradabilityOutcome = "refused";

    const { executeProposal } = await import("../src/lib/strategy");
    const { getProposal, listNotificationEvents } = await import("../src/lib/db");

    await expect(executeProposal(proposalId, userId)).rejects.toThrow("Symbol is not tradable on this exchange.");
    expect(getProposal(proposalId, userId)?.status).toBe("blocked");
    expect(placeEquityOrder).not.toHaveBeenCalled();
    const block = listNotificationEvents(userId).find((n) => n.type === "block");
    expect(block?.title).toContain("AAPL blocked");
    expect((block?.payload as Record<string, unknown> | undefined)?.reason).toBe("Symbol is not tradable on this exchange.");
  });

  // Kody review 4809593312: the tradability record is keyed by normalized symbol, so a stored
  // proposal whose symbol is not normalized must index the lookup with normalizeSymbol — otherwise
  // a SUCCESSFUL broker lookup reads as a retryable failure and the order never places.
  it("a stored non-normalized symbol still finds its normalized tradability entry and places", async () => {
    const userId = `tradability-raw-symbol-${randomUUID()}`;
    const proposalId = await seedApprovedProposal(userId, { symbol: "aapl" });
    getEquityOrders.mockImplementation(async () => {
      if (!placementAttempted) return [];
      return [brokerOrder({ clientOrderId: capturedRefId, state: "accepted" })];
    });

    const { executeProposal } = await import("../src/lib/strategy");
    const { getProposal } = await import("../src/lib/db");

    const result = await executeProposal(proposalId, userId);

    expect(result.status).toBe("placed");
    expect(getProposal(proposalId, userId)?.status).toBe("placed");
    expect(placeEquityOrder).toHaveBeenCalledTimes(1);
  });
});
