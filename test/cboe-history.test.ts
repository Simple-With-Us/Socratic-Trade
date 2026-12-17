import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyVersionedMigrations, deleteInternalSetting, getDb } from "../src/lib/db";
import {
  cboeHistoryTtlMs,
  fetchCboeHistoryStats,
  fetchCboeVolStats,
  getCboeHistoryStats,
  parseCboeHistoryCsv
} from "../src/lib/market-signals/cboe";

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-cboe-history-${randomUUID()}.db`)}`;
  applyVersionedMigrations(getDb());
});

beforeEach(() => {
  deleteInternalSetting("marketSignals:cboeHistory");
  delete process.env.CBOE_HISTORY_TTL_MS;
});

afterEach(() => vi.unstubAllGlobals());

// Real shape: cdn.cboe.com/api/global/us_indices/daily_prices/VIX_History.csv
// (captured live 2026-12-17; header DATE,OPEN,HIGH,LOW,CLOSE, dates MM/DD/YYYY).
const VIX_CSV = [
  "DATE,OPEN,HIGH,LOW,CLOSE",
  "12/10/2026,21.10,22.00,20.50,21.50",
  "12/11/2026,21.60,23.00,21.00,22.00",
  "12/14/2026,22.50,24.00,22.00,24.00",
  "12/15/2026,23.74,25.57,22.82,25.40",
  "12/16/2026,24.42,25.36,23.23,23.77"
].join("\n");

const VVIX_CSV = [
  "DATE,OPEN,HIGH,LOW,CLOSE",
  "12/10/2026,92.00,94.00,91.00,93.00",
  "12/16/2026,99.00,100.00,98.00,99.89"
].join("\n");

const VIX9D_CSV = [
  "DATE,OPEN,HIGH,LOW,CLOSE",
  "12/10/2026,20.10,21.00,19.50,20.50",
  "12/16/2026,24.80,25.29,22.37,23.25"
].join("\n");

describe("Cboe history CSV parser (real file shape)", () => {
  it("extracts last/prev closes and the 20-day mean", () => {
    const series = parseCboeHistoryCsv(VIX_CSV);
    expect(series).toMatchObject({ last: 23.77, lastDate: "2026-12-16", prev: 25.4, prevDate: "2026-12-15" });
    // Mean of the 5 available closes (within the 20-day window): 21.5+22+24+25.4+23.77 = 116.67/5
    expect(series?.mean20).toBeCloseTo(23.33, 2);
  });

  it("round-trips a single-row file and rejects garbage", () => {
    const single = parseCboeHistoryCsv("DATE,OPEN,HIGH,LOW,CLOSE\n12/16/2026,1,2,3,4");
    expect(single).toMatchObject({ last: 4, lastDate: "2026-12-16" });
    expect(parseCboeHistoryCsv("garbage")).toBeUndefined();
    expect(parseCboeHistoryCsv("DATE,OPEN\n01/02/2020,3")).toBeUndefined();
  });
});

describe("fetchCboeHistoryStats (daily TTL)", () => {
  it("fetches the three CSVs, caches them, and honors the TTL", async () => {
    const now = Date.parse("2026-12-17T00:00:00.000Z");
    const fetchMock = vi.fn(async (url: string | URL) => {
      const base = String(url).split("/").pop();
      if (base === "VIX_History.csv") return new Response(VIX_CSV, { status: 200 });
      if (base === "VVIX_History.csv") return new Response(VVIX_CSV, { status: 200 });
      if (base === "VIX9D_History.csv") return new Response(VIX9D_CSV, { status: 200 });
      return new Response("nope", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const stats = await fetchCboeHistoryStats(now);
    expect(stats?.vix?.last).toBe(23.77);
    expect(stats?.vvix?.last).toBe(99.89);
    expect(stats?.vix9d?.last).toBe(23.25);
    expect(stats?.asOf).toBe("2026-12-16");
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Inside the daily TTL: served from the settings-KV cache, no new fetches.
    const cached = await fetchCboeHistoryStats(now + 3600_000);
    expect(cached?.vix?.last).toBe(23.77);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(getCboeHistoryStats()?.fetchedAt).toBeTruthy();

    // After the TTL lapses: refetch.
    await fetchCboeHistoryStats(now + cboeHistoryTtlMs() + 1000);
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it("keeps a prior cached copy when every CSV fails", async () => {
    const now = Date.parse("2026-12-17T00:00:00.000Z");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(VIX_CSV, { status: 200 })));
    const first = await fetchCboeHistoryStats(now, true);
    expect(first?.vix?.last).toBe(23.77);

    vi.stubGlobal("fetch", vi.fn(async () => new Response("down", { status: 503 })));
    const afterFailure = await fetchCboeHistoryStats(now + cboeHistoryTtlMs() + 1000, true);
    expect(afterFailure?.vix?.last).toBe(23.77);
  });

  it("treats one failed file as a missing series only", async () => {
    const now = Date.parse("2026-12-17T00:00:00.000Z");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) =>
        String(url).split("/").pop() === "VVIX_History.csv" ? new Response("down", { status: 500 }) : new Response(VIX_CSV, { status: 200 })
      )
    );
    const stats = await fetchCboeHistoryStats(now, true);
    expect(stats?.vix).toBeDefined();
    expect(stats?.vvix).toBeUndefined();
    expect(stats?.asOf).toBe("2026-12-16");
  });
});

describe("fetchCboeVolStats history fallback", () => {
  it("fills a failed delayed-quote index from the history's own last close", async () => {
    const quoteOk = (px: number): Response =>
      new Response(JSON.stringify({ data: { current_price: px } }), { status: 200 });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        const target = String(url);
        const base = target.split("/").pop();
        if (target.includes("_SKEW.json")) return quoteOk(130.5);
        if (target.includes("_VVIX.json")) return new Response("nope", { status: 503 });
        if (target.includes("_VIX9D.json")) return quoteOk(24.9);
        if (base === "VIX_History.csv") return new Response(VIX_CSV, { status: 200 });
        if (base === "VVIX_History.csv") return new Response(VVIX_CSV, { status: 200 });
        if (base === "VIX9D_History.csv") return new Response(VIX9D_CSV, { status: 200 });
        return new Response("nope", { status: 404 });
      })
    );
    const stats = await fetchCboeVolStats();
    expect(stats.skew).toBe(130.5);
    // VVIX quotes failed -> history last close fills in, dated honestly.
    expect(stats.vvix).toBe(99.89);
    expect(stats.vix9d).toBe(24.9); // quotes path wins when it works
    expect(stats.history?.vix?.last).toBe(23.77);
    expect(stats.asOf).toBeTruthy();
  });

  it("never fabricates SKEW from history (no SKEW history file exists)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        const target = String(url);
        const base = target.split("/").pop();
        if (target.includes("_SKEW.json")) return new Response("nope", { status: 503 });
        if (base === "VIX_History.csv") return new Response(VIX_CSV, { status: 200 });
        if (base === "VVIX_History.csv") return new Response(VVIX_CSV, { status: 200 });
        if (base === "VIX9D_History.csv") return new Response(VIX9D_CSV, { status: 200 });
        return new Response("nope", { status: 404 });
      })
    );
    const stats = await fetchCboeVolStats();
    expect(stats.skew).toBeUndefined();
    expect(stats.vvix).toBe(99.89);
  });
});
