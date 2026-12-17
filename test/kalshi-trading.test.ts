import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  assertKalshiOrderInput,
  evaluateKalshiOrderPolicy,
  kalshiLiveOrdersEnvEnabled,
  placeKalshiEventOrder,
  cancelKalshiEventOrder
} from "../src/lib/kalshi-trading";

const order = {
  ticker: "KXFEDDECISION-26SEP-C25",
  side: "yes" as const,
  action: "buy" as const,
  count: 5,
  type: "limit" as const,
  priceCents: 44
};

const LIVE_ENV = {
  KALSHI_ENV: "demo",
  KALSHI_API_KEY_ID: "key-id",
  KALSHI_PRIVATE_KEY_PEM: "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----"
};

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `kalshi-trading-${randomUUID()}.db`)}`;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Kalshi trading kill switch", () => {
  it("defaults live orders OFF", () => {
    expect(kalshiLiveOrdersEnvEnabled({})).toBe(false);
    expect(kalshiLiveOrdersEnvEnabled({ KALSHI_LIVE_ORDERS: "on" })).toBe(true);
  });

  it("blocks when the event-contract sleeve is off", () => {
    const d = evaluateKalshiOrderPolicy({ eventContractsEnabled: false }, { KALSHI_ENV: "demo" });
    expect(d.allowed).toBe(false);
  });

  it("allows paper/dry-run when the sleeve is on and credentials exist, but not live", () => {
    const dry = evaluateKalshiOrderPolicy({ eventContractsEnabled: true }, LIVE_ENV);
    expect(dry).toEqual({ allowed: true, live: false });
    const live = evaluateKalshiOrderPolicy(
      { eventContractsEnabled: true, kalshiLiveOrdersEnabled: true },
      { ...LIVE_ENV, KALSHI_LIVE_ORDERS: "on" }
    );
    expect(live).toEqual({ allowed: true, live: true });
  });

  it("refuses EVERY placement — Kalshi is information-only, even dry-run and even with credentials", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("network must never run");
    }) as unknown as typeof fetch;

    // Dry-run-shaped policy (live off).
    const dry = await placeKalshiEventOrder({
      order,
      policy: { eventContractsEnabled: true },
      env: LIVE_ENV,
      fetchImpl
    });
    expect(dry.status).toBe("blocked");
    expect(dry.reason).toMatch(/information-only/i);
    expect(dry.orderId).toBeUndefined();
    expect(dry.submitted).toBeUndefined();

    // Even the fully-armed live path (env + policy both on) is refused at the source.
    const live = await placeKalshiEventOrder({
      order,
      policy: { eventContractsEnabled: true, kalshiLiveOrdersEnabled: true },
      env: { ...LIVE_ENV, KALSHI_LIVE_ORDERS: "on" },
      fetchImpl
    });
    expect(live.status).toBe("blocked");
    expect(live.reason).toMatch(/information-only/i);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses placement before input validation (a bad count is still just blocked)", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const result = await placeKalshiEventOrder({
      order: { ...order, count: 0 },
      policy: { eventContractsEnabled: true },
      env: LIVE_ENV,
      fetchImpl
    });
    expect(result.status).toBe("blocked");
    expect(result.reason).toMatch(/information-only/i);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("cancel stays available (risk-reducing) and dry-runs without fetch when live is off", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const result = await cancelKalshiEventOrder({
      orderId: "ord-1",
      policy: { eventContractsEnabled: true },
      env: LIVE_ENV,
      fetchImpl
    });
    expect(result.status).toBe("dry_run");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects a bad price before any network", () => {
    expect(assertKalshiOrderInput({ ...order, priceCents: 0 })).toMatch(/priceCents/);
    expect(assertKalshiOrderInput({ ...order, count: 0 })).toMatch(/count/);
  });
});
