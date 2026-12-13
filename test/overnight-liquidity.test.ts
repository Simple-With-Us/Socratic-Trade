import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearOvernightLiquidityCache,
  evaluateOvernightLiquidityCap,
  loadOvernightLiquidityGauge,
  overnightSessionTradeDate,
  summarizeObservedOvernightVolume
} from "../src/lib/overnight-liquidity";
import { fetchIntradayBars } from "../src/lib/market-realtime";

vi.mock("../src/lib/market-realtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/market-realtime")>();
  return { ...actual, fetchIntradayBars: vi.fn() };
});

const mockFetchBars = vi.mocked(fetchIntradayBars);

// Fixture calendar (EST, UTC-5): Friday Dec 11, 2026, 12:00 ET.  The five most recent
// completed overnight sessions are the trade dates Dec 11, 10, 9, 8, 7 (Mon–Fri, all
// trading days).  A session for trade date D runs D-1 21:00 ET → D 04:00 ET.
const NOW = new Date("2026-12-11T17:00:00.000Z");

describe("overnightSessionTradeDate", () => {
  it("assigns the evening leg to the next day's trade date and the after-midnight leg to the same day", () => {
    expect(overnightSessionTradeDate(Date.parse("2026-12-10T02:00:00Z"))).toBe("2026-12-10"); // Wed 21:00 ET
    expect(overnightSessionTradeDate(Date.parse("2026-12-10T08:59:00Z"))).toBe("2026-12-10"); // Thu 03:59 ET
    expect(overnightSessionTradeDate(Date.parse("2026-12-11T02:00:00Z"))).toBe("2026-12-11"); // Thu 21:00 ET
  });

  it("returns null outside the overnight window (pause, pre, regular, post)", () => {
    expect(overnightSessionTradeDate(Date.parse("2026-12-10T09:00:00Z"))).toBeNull(); // 04:00 ET — session over
    expect(overnightSessionTradeDate(Date.parse("2026-12-11T01:59:00Z"))).toBeNull(); // 20:59 ET — the pause
    expect(overnightSessionTradeDate(Date.parse("2026-12-10T14:00:00Z"))).toBeNull(); // 09:00 ET — day session
    expect(overnightSessionTradeDate(Date.parse("2026-12-11T13:00:00Z"))).toBeNull(); // 08:00 ET — pre-market
  });
});

describe("summarizeObservedOvernightVolume", () => {
  // The fixture read's attested overnight-source window: opens before the oldest
  // counted session (trade date Dec 7, from Dec 6 21:00 ET) and ends after the newest
  // counted close (Dec 11 04:00 ET = 09:00Z).
  const FULL_COVERAGE = { startMs: Date.parse("2026-12-01T00:00:00.000Z"), endMs: NOW.getTime() };

  const bars = [
    // Trade date Dec 10 session: 100 + 300 + 100 = 500 shares.
    { t: "2026-12-10T02:00:00Z", v: 100 },
    { t: "2026-12-10T05:00:00Z", v: 300 },
    { t: "2026-12-10T08:00:00Z", v: 100 },
    // Trade date Dec 11 session: 200 + 200 = 400 shares.
    { t: "2026-12-11T03:00:00Z", v: 200 },
    { t: "2026-12-11T07:00:00Z", v: 200 },
    // Never counted: day session, the 20:00 ET pause, pre-market.
    { t: "2026-12-10T14:00:00Z", v: 99999 },
    { t: "2026-12-10T01:00:00Z", v: 777 },
    { t: "2026-12-11T13:00:00Z", v: 555 }
  ];

  it("averages share volume over the trailing 5 completed overnight sessions, absent sessions counting as zero", () => {
    const gauge = summarizeObservedOvernightVolume(bars, NOW, 5, FULL_COVERAGE);
    expect(gauge).toEqual({ meanSharesPerSession: 180, sessionsCounted: 5, lastSessionTradeDate: "2026-12-11" });
  });

  it("excludes the in-progress session and walks past the weekend", () => {
    // Thu Dec 10, 23:00 ET — the Dec 11 session is underway, not complete.  Completed:
    // Dec 10, 9, 8, 7 and Fri Dec 4 (Dec 5/6 are the weekend).
    const gauge = summarizeObservedOvernightVolume(bars, new Date("2026-12-11T04:00:00.000Z"), 5, {
      startMs: Date.parse("2026-12-01T00:00:00.000Z"),
      endMs: Date.parse("2026-12-11T04:00:00.000Z")
    });
    expect(gauge).toEqual({ meanSharesPerSession: 100, sessionsCounted: 5, lastSessionTradeDate: "2026-12-10" });
  });

  it("returns undefined when no overnight-source read is attested, however good the bars look", () => {
    expect(summarizeObservedOvernightVolume(bars, NOW)).toBeUndefined();
    expect(summarizeObservedOvernightVolume([], NOW)).toBeUndefined();
  });

  it("returns undefined when the only bars are daytime prints — daytime coverage is not overnight coverage", () => {
    const gauge = summarizeObservedOvernightVolume([{ t: "2026-12-10T15:00:00Z", v: 1000 }], NOW, 5, FULL_COVERAGE);
    expect(gauge).toBeUndefined();
  });

  it("returns a real zero gauge when a complete overnight-source read covered every session and printed nothing", () => {
    const gauge = summarizeObservedOvernightVolume([], NOW, 5, FULL_COVERAGE);
    expect(gauge).toEqual({ meanSharesPerSession: 0, sessionsCounted: 5, lastSessionTradeDate: "2026-12-11" });
  });

  it("returns undefined when the read starts after the oldest counted session opened (partial coverage)", () => {
    // The Dec 7 session opened Dec 6 21:00 ET; a read starting Dec 9 never covered it.
    const gauge = summarizeObservedOvernightVolume(bars, NOW, 5, {
      startMs: Date.parse("2026-12-09T00:00:00.000Z"),
      endMs: NOW.getTime()
    });
    expect(gauge).toBeUndefined();
  });

  it("returns undefined when the read ends before the newest counted session closed (too-recent read)", () => {
    // The Dec 11 session closes 04:00 ET = 09:00Z; a read ending 08:00Z did not cover it.
    const gauge = summarizeObservedOvernightVolume(bars, NOW, 5, {
      startMs: Date.parse("2026-12-01T00:00:00.000Z"),
      endMs: Date.parse("2026-12-11T08:00:00.000Z")
    });
    expect(gauge).toBeUndefined();
  });
});

describe("evaluateOvernightLiquidityCap", () => {
  const base = {
    enabled: true,
    pct: 10,
    isOpening: true,
    marketHours: "all_day_hours" as const,
    estimatedNotional: 60_000,
    gaugeDollarVolume: 500_000,
    symbol: "TSLA"
  };

  it("is not applicable while the toggle is off — overnight sizing behaves exactly as today", () => {
    expect(evaluateOvernightLiquidityCap({ ...base, enabled: false, gaugeDollarVolume: undefined })).toEqual({
      verdict: "not_applicable"
    });
  });

  it("never touches core-session or extended-hours orders", () => {
    expect(evaluateOvernightLiquidityCap({ ...base, marketHours: "regular_hours" })).toEqual({ verdict: "not_applicable" });
    expect(evaluateOvernightLiquidityCap({ ...base, marketHours: "extended_hours" })).toEqual({ verdict: "not_applicable" });
  });

  it("never caps an exit, even with no gauge at all", () => {
    expect(evaluateOvernightLiquidityCap({ ...base, isOpening: false, gaugeDollarVolume: undefined })).toEqual({
      verdict: "not_applicable"
    });
  });

  it("blocks when the cap is on but no cap value is set", () => {
    const v = evaluateOvernightLiquidityCap({ ...base, pct: undefined });
    expect(v.verdict).toBe("block");
    if (v.verdict === "block") expect(v.reason).toContain("overnight_liquidity_cap_unset");
  });

  it("blocks when the liquidity gauge is missing — never sized off daytime volume", () => {
    const v = evaluateOvernightLiquidityCap({ ...base, gaugeDollarVolume: undefined });
    expect(v.verdict).toBe("block");
    if (v.verdict === "block") expect(v.reason).toContain("overnight_liquidity_unknown");
  });

  it("blocks an order above the cap and names the numbers", () => {
    const v = evaluateOvernightLiquidityCap(base);
    expect(v.verdict).toBe("block");
    if (v.verdict === "block") {
      expect(v.capNotional).toBe(50_000);
      expect(v.reason).toContain("observed overnight");
    }
  });

  it("blocks any positive order when observed overnight volume is zero", () => {
    const v = evaluateOvernightLiquidityCap({ ...base, gaugeDollarVolume: 0, estimatedNotional: 100 });
    expect(v.verdict).toBe("block");
    if (v.verdict === "block") expect(v.capNotional).toBe(0);
  });

  it("passes an order at or under the cap", () => {
    expect(evaluateOvernightLiquidityCap({ ...base, estimatedNotional: 50_000 })).toEqual({
      verdict: "pass",
      capNotional: 50_000,
      gaugeDollarVolume: 500_000
    });
    expect(evaluateOvernightLiquidityCap({ ...base, estimatedNotional: 40_000 }).verdict).toBe("pass");
  });
});

describe("dry run — bars to decision, no broker anywhere in the path", () => {
  it("an oversized automated overnight order is blocked at the configured limit; a sized one passes", () => {
    // A deep name: 40,000 shares a night observed across the last 5 completed sessions,
    // at $180 → ~$7.2M of observed overnight dollar volume.  Cap 10% → $720,000.
    const bars = [
      { t: "2026-12-10T02:00:00Z", v: 20_000 },
      { t: "2026-12-10T06:00:00Z", v: 20_000 },
      { t: "2026-12-11T03:00:00Z", v: 25_000 },
      { t: "2026-12-11T07:00:00Z", v: 15_000 },
      { t: "2026-12-09T03:00:00Z", v: 40_000 },
      { t: "2026-12-08T04:00:00Z", v: 40_000 },
      { t: "2026-12-07T05:00:00Z", v: 40_000 }
    ];
    const gauge = summarizeObservedOvernightVolume(bars, NOW, 5, {
      startMs: Date.parse("2026-12-01T00:00:00.000Z"),
      endMs: NOW.getTime()
    });
    expect(gauge?.meanSharesPerSession).toBe(40_000);
    const gaugeDollarVolume = (gauge?.meanSharesPerSession ?? 0) * 180;

    const oversized = evaluateOvernightLiquidityCap({
      enabled: true,
      pct: 10,
      isOpening: true,
      marketHours: "all_day_hours",
      estimatedNotional: 2_000_000,
      gaugeDollarVolume,
      symbol: "NVDA"
    });
    expect(oversized.verdict).toBe("block");
    if (oversized.verdict === "block") expect(oversized.capNotional).toBe(720_000);

    const sized = evaluateOvernightLiquidityCap({
      enabled: true,
      pct: 10,
      isOpening: true,
      marketHours: "all_day_hours",
      estimatedNotional: 500_000,
      gaugeDollarVolume,
      symbol: "NVDA"
    });
    expect(sized.verdict).toBe("pass");
  });
});

describe("loadOvernightLiquidityGauge — the overnight (BOATS) source", () => {
  beforeEach(() => {
    mockFetchBars.mockReset();
    clearOvernightLiquidityCache();
  });

  it("reads feed=boats with the request end held 15 minutes back, and gauges the prints", async () => {
    mockFetchBars.mockResolvedValue({
      kind: "ok",
      bars: [
        { t: "2026-12-11T03:00:00Z", c: 180, v: 100 },
        { t: "2026-12-10T05:00:00Z", c: 180, v: 100 },
        { t: "2026-12-09T06:00:00Z", c: 180, v: 100 },
        { t: "2026-12-08T06:00:00Z", c: 180, v: 100 },
        { t: "2026-12-07T06:00:00Z", c: 180, v: 100 }
      ]
    });
    const gauge = await loadOvernightLiquidityGauge("NVDA", undefined, NOW);
    expect(mockFetchBars).toHaveBeenCalledTimes(1);
    const call = mockFetchBars.mock.calls[0];
    expect(call?.[0]).toBe("NVDA");
    expect(call?.[1]).toBe("2026-11-25T16:45:00.000Z");
    expect(call?.[2]).toBe("2026-12-11T16:45:00.000Z");
    expect(call?.[3]).toBe("1Hour");
    expect(call?.[5]).toEqual({ feed: "boats", requireComplete: true });
    expect(gauge).toEqual({ meanSharesPerSession: 100, sessionsCounted: 5, lastSessionTradeDate: "2026-12-11" });
  });

  it("does not count a session whose close is still inside the 15-minute delay", async () => {
    // 04:10 ET on Dec 11: the Dec 11 session closed at 04:00 ET, ten minutes ago — inside
    // the delayed-access window.  The read is made as of 03:55 ET, so the counted five
    // are Dec 10, 9, 8, 7, 4 and the Dec 11 prints are not counted yet.
    mockFetchBars.mockResolvedValue({
      kind: "ok",
      bars: [
        { t: "2026-12-11T03:00:00Z", c: 10, v: 1000 },
        { t: "2026-12-11T07:00:00Z", c: 10, v: 1000 },
        { t: "2026-12-10T05:00:00Z", c: 10, v: 500 }
      ]
    });
    const gauge = await loadOvernightLiquidityGauge("TSLA", undefined, new Date("2026-12-11T09:10:00.000Z"));
    expect(mockFetchBars.mock.calls[0]?.[2]).toBe("2026-12-11T08:55:00.000Z");
    expect(gauge).toEqual({ meanSharesPerSession: 100, sessionsCounted: 5, lastSessionTradeDate: "2026-12-10" });
  });

  it("yields no gauge when the overnight source refuses the read (unauthorized)", async () => {
    mockFetchBars.mockResolvedValue({ kind: "unavailable", reason: "alpaca bars HTTP 403" });
    expect(await loadOvernightLiquidityGauge("AAPL", undefined, NOW)).toBeUndefined();
  });

  it("yields no gauge when the read returns only daytime prints", async () => {
    mockFetchBars.mockResolvedValue({ kind: "ok", bars: [{ t: "2026-12-10T15:00:00Z", c: 10, v: 1000 }] });
    expect(await loadOvernightLiquidityGauge("MSFT", undefined, NOW)).toBeUndefined();
  });

  it("returns a real zero gauge when the covered overnight read printed nothing", async () => {
    mockFetchBars.mockResolvedValue({ kind: "ok", bars: [] });
    const gauge = await loadOvernightLiquidityGauge("XYZ", undefined, NOW);
    expect(gauge).toEqual({ meanSharesPerSession: 0, sessionsCounted: 5, lastSessionTradeDate: "2026-12-11" });
  });
});
