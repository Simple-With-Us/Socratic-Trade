// ST-4741 backend-reliability: the reconcile paths.
//
//   - reconcilePlacementError waits 300ms and takes ONE adaptive re-listing on absence
//     (report 2.7): an accepted order whose listing entry lags must never resolve "not_placed"
//     off a single fast negative — the race guard is two looks over time, not one long sleep.
//   - reconcilePendingReceipts skips the byte-identical raw rewrite of a stuck fill each tick
//     (report 2.5) and feeds escalateAgedPendingFills the pending list it already loaded
//     (report 2.8); its whole-pass catch reaches Sentry like the sibling sweep (report 2.6).
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrokerGateway, EquityOrder, TradeProposal } from "../src/lib/types";

vi.mock("../src/lib/vector-db", () => ({
  managedVectorLedgerAuthority: vi.fn(),
  getCurrentVectorProviderAuthority: vi.fn(),
  findRelevantExperiences: async () => [],
  upsertExperiences: async () => {},
  retrieveContext: async () => [],
  storeContext: async () => {},
  storeContexts: async () => ({ attempted: 0, indexed: 0 })
}));

beforeAll(() => {
  const dbPath = join(tmpdir(), "agentic-st4741-reconcile-" + randomUUID() + ".db");
  process.env.DATABASE_URL = `file:${dbPath}`;
});

beforeEach(async () => {
  const { _resetSchedulerObservabilityStateForTest } = await import("../src/lib/scheduler");
  _resetSchedulerObservabilityStateForTest();
});

const PROPOSAL: TradeProposal = {
  symbol: "AAPL",
  side: "buy",
  type: "limit",
  quantity: 10,
  limitPrice: 200,
  timeInForce: "gfd",
  marketHours: "regular_hours",
  rationale: "test",
  tradeThesisTag: "test",
  entryMarketRegime: "test"
};

function canceledOrder(refId: string): EquityOrder {
  return {
    id: `broker-${refId}`,
    symbol: "AAPL",
    side: "buy",
    type: "limit",
    state: "canceled",
    quantity: 10,
    clientOrderId: refId,
    createdAt: new Date().toISOString()
  } as EquityOrder;
}

function listingGateway(listings: EquityOrder[][], opts: { ordersListIncludesTerminal?: boolean } = {}) {
  let calls = 0;
  const gateway = {
    ...(opts.ordersListIncludesTerminal === undefined ? {} : { ordersListIncludesTerminal: opts.ordersListIncludesTerminal }),
    getEquityOrders: vi.fn(async (): Promise<EquityOrder[]> => {
      const listing = listings[Math.min(calls, listings.length - 1)];
      calls += 1;
      return listing;
    })
  } as unknown as BrokerGateway & { getEquityOrders: ReturnType<typeof vi.fn> };
  return { gateway, callCount: () => calls };
}

function reconcileArgs(refId: string) {
  return {
    accountNumber: `VA-${randomUUID()}`,
    userId: "local",
    proposalId: randomUUID(),
    refId,
    proposal: PROPOSAL,
    executionMode: "broker/paper" as const,
    placeErrorMessage: "HTTP 502 from broker"
  };
}

describe("reconcilePlacementError: 300ms + one adaptive re-listing (report 2.7)", () => {
  it("the race guard holds: an order that appears only on the SECOND listing is recovered, never not_placed", async () => {
    const { reconcilePlacementError } = await import("../src/lib/strategy-execution");
    const refId = randomUUID();
    const { gateway, callCount } = listingGateway([[], [canceledOrder(refId)]]);
    const outcome = await reconcilePlacementError({ ...reconcileArgs(refId), gateway });
    // Found on the re-listing: the order DID reach the broker (terminal, no fills → declined).
    expect(outcome.kind).toBe("declined");
    expect(callCount()).toBe(2);
  });

  it("an order found on the first look costs exactly one listing (the fast path, no re-listing)", async () => {
    const { reconcilePlacementError } = await import("../src/lib/strategy-execution");
    const refId = randomUUID();
    const { gateway, callCount } = listingGateway([[canceledOrder(refId)]]);
    const outcome = await reconcilePlacementError({ ...reconcileArgs(refId), gateway });
    expect(outcome.kind).toBe("declined");
    expect(callCount()).toBe(1);
  });

  it("genuinely absent + authoritative list still resolves not_placed, but only after the re-listing", async () => {
    const { reconcilePlacementError } = await import("../src/lib/strategy-execution");
    const refId = randomUUID();
    const { gateway, callCount } = listingGateway([[], []], { ordersListIncludesTerminal: true });
    const outcome = await reconcilePlacementError({ ...reconcileArgs(refId), gateway });
    expect(outcome.kind).toBe("not_placed");
    expect(callCount()).toBe(2);
  });

  it("genuinely absent + NON-authoritative list stays uncertain (keep 'placing', protected alert)", async () => {
    const { reconcilePlacementError } = await import("../src/lib/strategy-execution");
    const refId = randomUUID();
    const { gateway, callCount } = listingGateway([[], []], { ordersListIncludesTerminal: false });
    const outcome = await reconcilePlacementError({ ...reconcileArgs(refId), gateway });
    expect(outcome.kind).toBe("uncertain");
    expect(callCount()).toBe(2);
  });

  it("a re-listing failure resolves uncertain, never not_placed", async () => {
    const { reconcilePlacementError } = await import("../src/lib/strategy-execution");
    const refId = randomUUID();
    let calls = 0;
    const gateway = {
      ordersListIncludesTerminal: true,
      getEquityOrders: vi.fn(async (): Promise<EquityOrder[]> => {
        calls += 1;
        if (calls > 1) throw new Error("connection reset on re-list");
        return [];
      })
    } as unknown as BrokerGateway;
    const outcome = await reconcilePlacementError({ ...reconcileArgs(refId), gateway });
    expect(outcome.kind).toBe("uncertain");
    expect(calls).toBe(2);
  });
});

describe("reconcilePendingReceipts: stuck-fill write skip + in-scope pending reuse (reports 2.5/2.8)", () => {
  it("a no-progress pass no longer rewrites the byte-identical raw blob of a stuck fill", async () => {
    const { getDb, insertFillEvent, insertProposal } = await import("../src/lib/db");
    const { reconcilePendingFills } = await import("../src/lib/strategy-execution");
    const accountNumber = `VA-${randomUUID()}`;
    const orderId = `O-${randomUUID()}`;
    const proposalId = randomUUID();
    const proposal = PROPOSAL;
    insertProposal({
      id: proposalId,
      runId: randomUUID(),
      accountNumber,
      proposal,
      decision: { allowed: true, reasons: [] },
      orderId,
      status: "placed",
      executionMode: "broker/paper"
    });
    // Stuck receipt: broker reports executed growth but NO usable price — the exact branch that
    // used to rewrite raw every 60s tick.
    insertFillEvent({
      id: randomUUID(),
      proposalId,
      accountNumber,
      source: "paper",
      executionMode: "broker/paper",
      symbol: "AAPL",
      side: "buy",
      quantity: 10,
      price: 0,
      notional: 0,
      status: "pending_reconciliation",
      brokerOrderId: orderId,
      filledAt: new Date(Date.now() - 30 * 60_000).toISOString(),
      raw: { proposal, execution: { orderId, state: "pending" } }
    });
    // Listing matches the order, live, executed-but-unpriced → the keep-prior-truth else branch.
    const liveUnpriced: EquityOrder = {
      id: orderId,
      symbol: "AAPL",
      side: "buy",
      type: "limit",
      state: "partially_filled",
      quantity: 10,
      filledQuantity: 5,
      createdAt: new Date().toISOString()
    } as EquityOrder;
    const gateway = {
      ordersListIncludesTerminal: true,
      getEquityOrders: async () => [liveUnpriced],
      getEquityPositions: async () => []
    } as unknown as BrokerGateway;

    // Observation: count UPDATE fill_events statements per pass via a prepare spy.
    const db = getDb();
    const prepareSpy = vi.spyOn(db, "prepare");
    const updatesBetween = (fn: () => Promise<unknown>): Promise<number> => {
      const before = prepareSpy.mock.calls.filter(([sql]) => String(sql).trim().startsWith("UPDATE fill_events")).length;
      return fn().then(() => prepareSpy.mock.calls.filter(([sql]) => String(sql).trim().startsWith("UPDATE fill_events")).length - before);
    };

    await reconcilePendingFills(gateway, accountNumber, "local", undefined, { ignoreThrottle: true });
    const pass2Writes = await updatesBetween(() =>
      reconcilePendingFills(gateway, accountNumber, "local", undefined, { ignoreThrottle: true })
    );
    const pass3Writes = await updatesBetween(() =>
      reconcilePendingFills(gateway, accountNumber, "local", undefined, { ignoreThrottle: true })
    );
    // Pass 1 writes the broker snapshot once (raw advances from the seed). Passes 2-3 see the
    // SAME broker truth: byte-identical raw → no write at all (pre-change: one per pass).
    expect(pass2Writes).toBe(0);
    expect(pass3Writes).toBe(0);
  }, 20000);

  it("escalation still fires for genuinely unresolvable fills (in-scope pending list, same behavior)", async () => {
    const { insertFillEvent, insertProposal, listAuditByKind } = await import("../src/lib/db");
    const { reconcilePendingFills } = await import("../src/lib/strategy-execution");
    const accountNumber = `VA-${randomUUID()}`;
    const orderId = `O-${randomUUID()}`;
    const proposalId = randomUUID();
    const proposal = PROPOSAL;
    insertProposal({
      id: proposalId,
      runId: randomUUID(),
      accountNumber,
      proposal,
      decision: { allowed: true, reasons: [] },
      orderId,
      status: "placed",
      executionMode: "broker/paper"
    });
    insertFillEvent({
      id: randomUUID(),
      proposalId,
      accountNumber,
      source: "paper",
      executionMode: "broker/paper",
      symbol: "AAPL",
      side: "buy",
      quantity: 10,
      price: 0,
      notional: 0,
      status: "pending_reconciliation",
      brokerOrderId: orderId,
      filledAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString(), // past the 30m default threshold
      raw: { proposal, execution: { orderId, state: "pending" } }
    });
    // The order is ABSENT from an authoritative listing → escalation candidate.
    const gateway = {
      ordersListIncludesTerminal: true,
      getEquityOrders: async () => [] as EquityOrder[],
      getEquityPositions: async () => []
    } as unknown as BrokerGateway;
    await reconcilePendingFills(gateway, accountNumber, "local", undefined, { ignoreThrottle: true });
    const stalled = listAuditByKind("fill_reconciliation_stalled", 1000).filter(
      (row) => (row.payload as { proposalId?: string }).proposalId === proposalId
    );
    expect(stalled).toHaveLength(1);
  });
});
