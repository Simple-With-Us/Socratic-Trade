/**
 * Alpaca broker gateway: broker reads must never invent a verdict (ST-4728 BM-01).
 *
 * A failed asset read used to be folded into a firm `{ tradable: false }`, which every consumer then
 * persisted as "the broker refused this symbol" (an approved card was terminally blocked, and a
 * triggered protective exit was silently skipped) — the adapter now leaves the symbol out of the
 * result, so callers see a failed lookup (retry) instead of a refusal (block).
 *
 * Runs the REAL gateway class over a mocked Alpaca SDK, like test/alpaca-paper-gateway-feed.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrokerGateway } from "../src/lib/types";

const mockGetConnectedAccount = vi.fn();
vi.mock("../src/lib/db", () => ({
  getConnectedAccount: (...args: unknown[]) => mockGetConnectedAccount(...args),
  getActiveConnectedAccount: () => undefined,
  resolveApiKey: () => undefined,
  audit: () => {}
}));

const mockLogApiHealth = vi.fn();
vi.mock("../src/lib/db-health", () => ({
  logApiHealth: (...args: unknown[]) => mockLogApiHealth(...args)
}));

const mockGetAsset = vi.fn();
const mockGetOrder = vi.fn();
const mockCancelOrder = vi.fn();
vi.mock("../src/lib/alpaca-sdk-legacy-client", () => ({
  createAlpacaBrokerSdk: () => ({
    configuration: { paper: true },
    getAccount: async () => ({}),
    getPositions: async () => [],
    getOrders: async () => [],
    getAsset: (...args: unknown[]) => mockGetAsset(...args),
    getOrder: (...args: unknown[]) => mockGetOrder(...args),
    createOrder: async () => ({}),
    cancelOrder: (...args: unknown[]) => mockCancelOrder(...args),
    getLatestQuotes: async () => ({}),
    getLatestTrades: async () => ({}),
    sendRequest: async () => ({})
  })
}));

const { getAlpacaGateway } = await import("../src/lib/alpaca");

beforeEach(() => {
  vi.clearAllMocks();
  mockGetConnectedAccount.mockReturnValue(undefined);
});

afterEach(() => {
  // Restore process-wide globals immediately after each test, not before the next one
  // (Kody review 4809902134), and reset mock IMPLEMENTATIONS too — clearAllMocks in
  // beforeEach only clears call history, so an installed return value would otherwise
  // leak into later tests (Kody review 4810568060).
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe("Alpaca gateway getEquityTradability: a failed lookup is not a refusal (ST-4728 BM-01)", () => {
  it("leaves a symbol out when its asset read fails, instead of answering not tradable", async () => {
    mockGetAsset.mockImplementation(async (symbol: string) => {
      if (symbol === "MSFT") throw new Error("Alpaca HTTP 504 Gateway Timeout");
      return { symbol, tradable: true, fractionable: true };
    });
    const gateway = getAlpacaGateway("local");

    const result = await gateway.getEquityTradability("PA33IDTHMFK9", ["AAPL", "MSFT", "TSLA"]);

    // No entry for MSFT: nothing was read, so nothing is claimed.
    expect(Object.keys(result).sort()).toEqual(["AAPL", "TSLA"]);
    expect(result.AAPL).toEqual({ tradable: true, fractional: true });
    expect(result.TSLA).toEqual({ tradable: true, fractional: true });
    // The failed call is still recorded through the adapter's broker-call tracker.
    expect(mockLogApiHealth).toHaveBeenCalledWith(
      expect.objectContaining({ service: "alpaca-broker", ok: false, errorText: "Alpaca HTTP 504 Gateway Timeout" })
    );
    // One failure does not stop the other symbols from being read.
    expect(mockGetAsset.mock.calls.map((call) => call[0])).toEqual(["AAPL", "MSFT", "TSLA"]);
  });

  it("still reports the broker's own tradable: false answer as an explicit entry", async () => {
    mockGetAsset.mockResolvedValue({ symbol: "MSFT", tradable: false, fractionable: false });
    const gateway = getAlpacaGateway("local");

    const result = await gateway.getEquityTradability("PA33IDTHMFK9", ["msft"]);

    expect(result).toEqual({ MSFT: { tradable: false, fractional: false } });
    expect(mockLogApiHealth).not.toHaveBeenCalledWith(expect.objectContaining({ ok: false }));
  });

  // Kody reviews 4809518714 + 4809438094: a 404 asset lookup is the broker's TERMINAL answer for an
  // unknown/delisted symbol — it must come back as an explicit refusal (callers block, as they did
  // before the failed-lookup split), not as a missing entry that retries forever.
  it("answers an explicit nontradable refusal for a 404 asset lookup", async () => {
    mockGetAsset.mockImplementation(async (symbol: string) => {
      if (symbol === "MSFT") {
        throw Object.assign(new Error("Alpaca HTTP 404"), { status: 404 });
      }
      return { symbol, tradable: true, fractionable: true };
    });
    const gateway = getAlpacaGateway("local");

    const result = await gateway.getEquityTradability("PA33IDTHMFK9", ["AAPL", "MSFT"]);

    expect(result.MSFT).toEqual({ tradable: false, fractional: false, reason: "Symbol not found at the broker." });
    expect(result.AAPL).toEqual({ tradable: true, fractional: true });
  });
});

// ST-4728 BM-12: the post-cancel reconcile read reports the broker's real terminal state instead
// of re-canning it as "cancel_requested" — an owner seeing "cancel requested" for an order that
// already filled is told a cancel is in flight for an executed order.
describe("Alpaca gateway cancelEquityOrder: the reconcile read reports the broker's real state (ST-4728 BM-12)", () => {
  const MCP_ACCOUNT = {
    id: "ap-mcp",
    userId: "local",
    broker: "alpaca-mcp",
    environment: "paper",
    label: "Alpaca MCP",
    apiKey: "oauth-token",
    baseUrl: "https://mcp.example.test/mcp",
    isActive: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  };

  function mcpGateway(): BrokerGateway {
    mockGetConnectedAccount.mockImplementation((_id: string, userId: string) =>
      userId === "local" ? { ...MCP_ACCOUNT } : undefined
    );
    // The MCP cancel write fails with a non-fallback error (HTTP 500), so the adapter reconciles
    // by reading the order back instead of retrying or falling back to REST.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: { code: -32000, message: "sidecar wedged" } }), { status: 500 }))
    );
    return getAlpacaGateway("local", "ap-mcp");
  }

  it("a reconcile read that reports filled returns state filled with the executed quantity and price", async () => {
    mockGetOrder.mockResolvedValue({
      id: "ord-1",
      symbol: "AAPL",
      status: "filled",
      filled_qty: "3",
      filled_avg_price: "201.25"
    });
    const gateway = mcpGateway();

    const result = await gateway.cancelEquityOrder("PA33IDTHMFK9", "ord-1");

    expect(result.state).toBe("filled");
    expect(result.orderId).toBe("ord-1");
    expect(result.filledQuantity).toBe(3);
    expect(result.averagePrice).toBe(201.25);
    expect((result.raw as Record<string, unknown>).status).toBe("filled");
    // The reconcile answered, so no REST fallback cancel was sent for an already-executed order.
    expect(mockCancelOrder).not.toHaveBeenCalled();
  });

  it("a reconcile read that reports canceled returns state canceled", async () => {
    mockGetOrder.mockResolvedValue({ id: "ord-2", symbol: "AAPL", status: "canceled" });
    const gateway = mcpGateway();

    const result = await gateway.cancelEquityOrder("PA33IDTHMFK9", "ord-2");

    expect(result.state).toBe("canceled");
  });

  // Kody review 4810179995: the broker payload is boundary input — a malformed response must not
  // have its fields coerced into a booked fill (without the schema, filled_qty: true parses as
  // quantity 1); the reconcile throws, callMcp surfaces the cancel as ambiguous
  // (verify-with-broker), and nothing is invented from the malformed payload.
  it("a malformed broker order payload is rejected, not booked", async () => {
    mockGetOrder.mockResolvedValue({ id: "ord-4", symbol: "AAPL", status: "filled", filled_qty: true });
    const { AlpacaMcpWriteAmbiguousError } = await import("../src/lib/alpaca");
    const gateway = mcpGateway();

    await expect(gateway.cancelEquityOrder("PA33IDTHMFK9", "ord-4")).rejects.toBeInstanceOf(AlpacaMcpWriteAmbiguousError);
    expect(mockCancelOrder).not.toHaveBeenCalled();
  });

  it("the plain REST cancel still reports the honest cancel_requested acknowledgement", async () => {
    mockGetConnectedAccount.mockReturnValue(undefined);
    mockCancelOrder.mockResolvedValue(undefined);
    const gateway = getAlpacaGateway("local");

    const result = await gateway.cancelEquityOrder("PA33IDTHMFK9", "ord-3");

    expect(result.state).toBe("cancel_requested");
    expect(mockCancelOrder).toHaveBeenCalled();
    expect(mockGetOrder).not.toHaveBeenCalled();
  });
});
