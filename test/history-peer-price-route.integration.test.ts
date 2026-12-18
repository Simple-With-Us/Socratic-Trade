// Integration: peer price read path uses fetchDailyOHLC cascade freshness (no module mock).

import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearHistoryCache, fetchDailyOHLC } from "../src/lib/history";
import { fetchPriceSeries } from "../src/lib/market-read";
import { latestCompletedTradingSessionEtKey } from "../src/lib/market-hours";
import { upsertConnectedAccount } from "../src/lib/db";
import { getDb } from "../src/lib/db";

const PEER_CLOCK = Date.UTC(2026, 6, 30, 21, 0, 0);
const PEER_EOD_FETCH_OPTS = { skipAppATier: Boolean(1), usageLabel: "congress-read" as const };

function connectTradier(token: string): void {
  upsertConnectedAccount({
    id: `trd-peer-int-${randomUUID()}`,
    userId: "local",
    broker: "tradier",
    environment: "live",
    label: "Tradier",
    apiKey: token,
    isActive: Boolean(1)
  });
}

beforeEach(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-peer-price-int-${randomUUID()}.db`)}`;
  clearHistoryCache();
  delete process.env.MASSIVE_API_KEY;
  delete process.env.MARKETSTACK_API_KEY;
  delete process.env.TIINGO_API_KEY;
  getDb().exec("DELETE FROM connected_accounts WHERE broker IN ('tradier', 'alpaca', 'alpaca-mcp')");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("peer price read integration", () => {
  it("returns ok PriceSeries when Yahoo tops up a stale Tradier ADR tail", async () => {
    connectTradier("tradier-peer-int");
    const latest = latestCompletedTradingSessionEtKey(PEER_CLOCK);
    const oneBehind = new Date(Date.parse(`${latest}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    const twoBehind = new Date(Date.parse(`${oneBehind}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

    const staleTradier = JSON.stringify({
      history: {
        day: [
          { date: twoBehind, open: 1, high: 2, low: 0.5, close: 1.5, volume: 1000 },
          { date: oneBehind, open: 1.5, high: 2.5, low: 1, close: 2, volume: 1100 }
        ]
      }
    });
    const freshYahoo = JSON.stringify({
      chart: {
        result: [
          {
            timestamp: [
              Date.parse(`${twoBehind}T00:00:00Z`) / 1000,
              Date.parse(`${oneBehind}T00:00:00Z`) / 1000,
              Date.parse(`${latest}T00:00:00Z`) / 1000
            ],
            indicators: {
              quote: [
                {
                  open: [1, 1.5, 2],
                  high: [2, 2.5, 3],
                  low: [0.5, 1, 1.5],
                  close: [1.5, 2, 2.5],
                  volume: [1000, 1100, 1200]
                }
              ]
            }
          }
        ]
      }
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const u = String(url);
        if (u.includes("api.tradier.com")) return new Response(staleTradier, { status: 200 });
        if (u.includes("query1.finance.yahoo.com")) return new Response(freshYahoo, { status: 200 });
        return new Response("unexpected", { status: 500 });
      })
    );

    const peerFetcher = (symbol: string) => fetchDailyOHLC(symbol, PEER_CLOCK, undefined, PEER_EOD_FETCH_OPTS);

    const read = await fetchPriceSeries("BBBY", { from: twoBehind, to: latest }, peerFetcher, PEER_CLOCK);
    expect(read.kind).toBe("ok");
    if (read.kind !== "ok") return;
    expect(read.series.currentPriceDate).toBe(latest);
    expect(read.series.currentPrice).toBe(2.5);
    expect(read.series.closes[0]?.date).toBe(latest);
  });

  it("returns stale when every live tier only has a lagging tail", async () => {
    connectTradier("tradier-peer-stale-only");
    const latest = latestCompletedTradingSessionEtKey(PEER_CLOCK);
    const oneBehind = new Date(Date.parse(`${latest}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    const twoBehind = new Date(Date.parse(`${oneBehind}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    const staleTradier = JSON.stringify({
      history: {
        day: [
          { date: twoBehind, open: 1, high: 2, low: 0.5, close: 1.5, volume: 1000 },
          { date: oneBehind, open: 1.5, high: 2.5, low: 1, close: 2, volume: 1100 }
        ]
      }
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("api.tradier.com")) return new Response(staleTradier, { status: 200 });
        return new Response("down", { status: 500 });
      })
    );

    const peerFetcher = (symbol: string) => fetchDailyOHLC(symbol, PEER_CLOCK, undefined, PEER_EOD_FETCH_OPTS);

    const read = await fetchPriceSeries("AHCHY", { from: twoBehind, to: latest }, peerFetcher, PEER_CLOCK);
    expect(read).toEqual({ kind: "stale" });
  });
});