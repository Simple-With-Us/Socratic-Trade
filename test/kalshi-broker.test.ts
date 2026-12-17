/**
 * Unit tests for Kalshi broker gateway integration.
 *
 * Owner ruling 2026-12-16: Kalshi is an INFORMATION-ONLY venue. These tests pin:
 *  - placement refuses BEFORE any broker network call (no synthesized order ids,
 *    no fabricated fills, ever), including through the composed getBrokerGateway
 *  - reads are broker truth only (unknown exposures stay unknown, never a
 *    fabricated price), and a failed cancel is reported as failed
 *  - existing capability rendering stays intact for historical accounts
 */

import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KalshiBrokerGateway, getKalshiGateway, KALSHI_INFORMATION_ONLY_MESSAGE } from "../src/lib/kalshi-broker";
import { getConnectedAccount, upsertConnectedAccount } from "../src/lib/db";
import { knownBrokerLimits } from "../src/lib/venue-contract-pure";
import type { TradingPolicy } from "../src/lib/types";

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `kalshi-broker-test-${randomUUID()}.db`)}`;
});

beforeEach(() => {
  delete process.env.KALSHI_ENV;
  delete process.env.KALSHI_API_KEY_ID;
  delete process.env.KALSHI_PRIVATE_KEY_PEM;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Stub global fetch; `handler` maps a URL to { status, body }. Records every call. */
function installFetchMock(handler: (url: string) => { status?: number; body: unknown }): { records: Array<{ url: string; method: string }> } {
  const records: Array<{ url: string; method: string }> = [];
  vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
    records.push({ url: String(url), method: (init?.method ?? "GET").toUpperCase() });
    const result = handler(String(url));
    return new Response(JSON.stringify(result.body), {
      status: result.status ?? 200,
      headers: { "content-type": "application/json" }
    });
  });
  return { records };
}

const orderInput = {
  accountNumber: "kalshi-account",
  symbol: "KXFED-26DEC-T4.50",
  side: "buy" as const,
  type: "limit" as const,
  quantity: 10,
  limitPrice: 0.55,
  timeInForce: "gtc" as const,
  marketHours: "regular_hours" as const
};

describe("KalshiBrokerGateway", () => {
  it("initializes gateway and reports capabilities for event contracts", async () => {
    const gw = getKalshiGateway("test-user");
    const accounts = await gw.getAccounts();
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.capabilities?.eventContracts).toBe(true);
    expect(accounts[0]?.capabilities?.equityTrading).toBe(false);
    expect(accounts[0]?.capabilities?.shortSelling).toBe(false);
  });

  it("reviews event contract orders with an information-only alert", async () => {
    const gw = getKalshiGateway("test-user");
    const reviewed = await gw.reviewEquityOrder(orderInput);

    expect(reviewed.estimatedNotional).toBe(5.5);
    expect(reviewed.alerts.some((a) => /information-only/i.test(a))).toBe(true);
  });

  it("derives known broker limits for kalshi", () => {
    const limits = knownBrokerLimits("kalshi");
    expect(limits.equityTrading).toBe(false);
    expect(limits.optionsTrading).toBe(false);
    expect(limits.shortSelling).toBe(false);
    expect(limits.orderTypes).toContain("limit");
    expect(limits.orderTypes).toContain("market");
  });

  it("refuses placement BEFORE any broker network call — no synthesized id, no fabricated fill", async () => {
    const { records } = installFetchMock(() => ({ status: 200, body: { order: { order_id: "should-never-happen", status: "resting" } } }));
    const gw = getKalshiGateway("test-user");

    await expect(
      gw.placeEquityOrder({ ...orderInput, refId: "ref-kalshi-1" })
    ).rejects.toThrow(/information-only/i);

    expect(records).toEqual([]);
    expect(KALSHI_INFORMATION_ONLY_MESSAGE).toMatch(/information-only/i);
  });

  it("refuses placement even when live credentials are configured", async () => {
    process.env.KALSHI_ENV = "prod";
    process.env.KALSHI_API_KEY_ID = "00000000-0000-0000-0000-000000000000";
    process.env.KALSHI_PRIVATE_KEY_PEM = "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----";
    const { records } = installFetchMock(() => ({ status: 200, body: {} }));
    upsertConnectedAccount({
      id: "kalshi-acct-1",
      userId: "test-user",
      broker: "kalshi",
      environment: "live",
      label: "Kalshi Live",
      isActive: false
    });
    const gw = new KalshiBrokerGateway("test-user", getConnectedAccount("kalshi-acct-1", "test-user")?.id);

    await expect(
      gw.placeEquityOrder({ ...orderInput, side: "sell", type: "market", limitPrice: undefined, refId: "ref-kalshi-2" })
    ).rejects.toThrow(/information-only/i);
    expect(records).toEqual([]);
  });

  it("maps positions with broker truth only — a missing exposure stays unknown, never a fabricated price", async () => {
    installFetchMock((url) =>
      url.includes("/portfolio/positions")
        ? {
            status: 200,
            body: {
              market_positions: [
                { ticker: "KXFED-26DEC-T4.50", position: 10, market_exposure: 520 },
                { ticker: "KXCPIYOY-26DEC", position: -4, market_exposure_dollars: "-120.50" },
                { ticker: "KXNFP-26DEC", position: 7 }
              ]
            }
          }
        : { status: 200, body: {} }
    );
    const gw = getKalshiGateway("test-user");
    const positions = await gw.getEquityPositions("kalshi-account");

    const priced = positions.find((p) => p.symbol === "KXFED-26DEC-T4.50");
    expect(priced).toMatchObject({ quantity: 10, averageCost: 0.52, marketValue: 5.2 });
    expect(priced?.marketValueSource).toBeUndefined();

    const dollars = positions.find((p) => p.symbol === "KXCPIYOY-26DEC");
    expect(dollars).toMatchObject({ quantity: -4, averageCost: 30.125, marketValue: -120.5 });

    const unknown = positions.find((p) => p.symbol === "KXNFP-26DEC");
    expect(unknown).toMatchObject({ quantity: 7, averageCost: 0, marketValue: 0, marketValueSource: "unknown" });
  });

  it("reports cash as unknown (0), never the old invented 10,000 demo default", async () => {
    // Keyless demo account whose balance read fails: previously fabricated a
    // 10,000 practice balance; now it is broker truth only.
    installFetchMock(() => ({ status: 500, body: {} }));
    const gw = new KalshiBrokerGateway("test-user");
    const portfolio = await gw.getPortfolio("kalshi-account");
    expect(portfolio.cash).toBe(0);
  });

  it("reports a failed cancel as failed, not a fabricated canceled", async () => {
    installFetchMock(() => ({ status: 500, body: {} }));
    const gw = getKalshiGateway("test-user");
    const res = await gw.cancelEquityOrder("kalshi-account", "ord-1");
    expect(res.state).toBe("failed");
  });

  it("reports a confirmed cancel as canceled", async () => {
    installFetchMock(() => ({ status: 200, body: {} }));
    const gw = getKalshiGateway("test-user");
    const res = await gw.cancelEquityOrder("kalshi-account", "ord-2");
    expect(res.state).toBe("canceled");
  });
});

describe("kalshi activeBroker cannot place through the composed gateway", () => {
  it("getBrokerGateway with a kalshi account refuses placement before any network call", async () => {
    const { getBrokerGateway } = await import("../src/lib/broker");
    upsertConnectedAccount({
      id: "kalshi-acct-active",
      userId: "local",
      broker: "kalshi",
      environment: "paper",
      accountNumber: "kalshi-account",
      label: "Kalshi Demo",
      isActive: true
    });
    const policy: Partial<TradingPolicy> = {
      activeBroker: "kalshi",
      accountNumber: "kalshi-account",
      connectedAccountId: "kalshi-acct-active"
    };
    const { DEFAULT_POLICY } = await import("../src/lib/defaults");
    const gateway = getBrokerGateway({ ...DEFAULT_POLICY, ...policy } as TradingPolicy, "local");

    const { records } = installFetchMock(() => ({ status: 200, body: {} }));
    await expect(
      gateway.placeEquityOrder({ ...orderInput, accountNumber: "kalshi-account", refId: "k-gw-1" })
    ).rejects.toThrow(/information-only/i);
    expect(records).toEqual([]);
  });
});
