import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { applyVersionedMigrations, getDb, setInternalSetting, deleteInternalSetting } from "../src/lib/db";
import {
  finraShortInterestPercentOfShares,
  finraShortInterestPublishable,
  finraShortInterestTtlMs,
  getFinraShortInterestSignals,
  parseFinraShortInterestCsv,
  planFinraShortInterestOverlay,
  refreshFinraShortInterest,
  resetFinraShortInterestStateForTests
} from "../src/lib/web-sources/finra-short-interest";
import { getSymbolWebSignals } from "../src/lib/web-sources";

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-finra-si-${randomUUID()}.db`)}`;
  applyVersionedMigrations(getDb());
});

beforeEach(() => {
  resetFinraShortInterestStateForTests();
  deleteInternalSetting("webSource:finraShortInterest:dataset");
  deleteInternalSetting("webSource:finraShortInterest:lastAttempt");
  delete process.env.WEB_SOURCE_FINRA_SHORT_INTEREST_TTL_MS;
});

afterEach(() => vi.unstubAllGlobals());

// Real shape captured from the keyless FINRA API
// (POST api.finra.org/data/group/otcMarket/name/consolidatedShortInterest, 2026-12-17):
// quoted CSV, empty cells for stockSplitFlag/revisionFlag, and a name with a comma.
const FINRA_SI_CSV = [
  '"accountingYearMonthNumber","symbolCode","issueName","issuerServicesGroupExchangeCode","marketClassCode","currentShortPositionQuantity","previousShortPositionQuantity","stockSplitFlag","averageDailyVolumeQuantity","daysToCoverQuantity","revisionFlag","changePercent","changePreviousNumber","settlementDate"',
  '"20200415","A","Agilent Technologies Inc.","A","NYSE","4851353","4767556",,"2012318","2.41",,"1.76","83797","2020-04-15"',
  '"20200415","AA","Alcoa Corporation, a wholly owned entity","A","NYSE","10624431","9476203",,"9564290","1.11",,"12.12","1148228","2020-04-15"',
  '"20200415","GME","GameStop Corp.","N","NNM","46953567","45325547",,"21700649","7.20",,"3.58","1628020","2020-04-15"',
  '"20200415","BAD","Broken Row","A","NYSE","not-a-number",,"",,"",,,"","2020-04-15"',
  'garbage line with no commas'
].join("\n");

describe("FINRA short-interest parser (real file shape)", () => {
  it("parses quoted CSV rows, skips invalid rows, and takes the newest settlement", () => {
    const { rows, settlementDate } = parseFinraShortInterestCsv(FINRA_SI_CSV);
    expect(settlementDate).toBe("2020-04-15");
    expect(rows.A).toMatchObject({
      shortShares: 4851353,
      previousShortShares: 4767556,
      avgDailyVolume: 2012318,
      daysToCover: 2.41,
      changePercent: 1.76,
      marketClass: "NYSE"
    });
    // A comma inside the quoted issue name must not split the row.
    expect(rows.AA.shortShares).toBe(10624431);
    expect(rows.GME.shortShares).toBe(46953567);
    expect(rows.GME.daysToCover).toBe(7.2);
    // Non-numeric short interest is dropped, never fabricated as 0.
    expect(rows.BAD).toBeUndefined();
  });

  it("returns an empty result for a truncated file", () => {
    expect(parseFinraShortInterestCsv("")).toEqual({ rows: {} });
    expect(parseFinraShortInterestCsv("only,one,line")).toEqual({ rows: {} });
  });
});

describe("short interest percent math + publishability", () => {
  it("approximates % of shares outstanding and labels it at the call site", () => {
    expect(finraShortInterestPercentOfShares(1000, 40_000)).toBe(2.5);
    expect(finraShortInterestPercentOfShares(46953567, 4_000_000_000)).toBeCloseTo(1.17, 2);
    expect(finraShortInterestPercentOfShares(0, 1000)).toBeUndefined();
    expect(finraShortInterestPercentOfShares(1000, 0)).toBeUndefined();
    expect(finraShortInterestPercentOfShares(1000, Number.NaN)).toBeUndefined();
  });

  it("publishes only within the settlement freshness window", () => {
    const now = Date.parse("2026-12-17T00:00:00.000Z");
    expect(finraShortInterestPublishable({ settlementDate: "2026-12-15" }, now)).toBe(true);
    expect(finraShortInterestPublishable({ settlementDate: "2026-10-15" }, now)).toBe(false);
    expect(finraShortInterestPublishable({ settlementDate: "2020-04-15" }, now)).toBe(false);
    expect(finraShortInterestPublishable({}, now)).toBe(false);
    expect(finraShortInterestPublishable(undefined, now)).toBe(false);
  });

  it("defaults the re-check TTL to weekly (bi-monthly file)", () => {
    expect(finraShortInterestTtlMs()).toBe(7 * 24 * 60 * 60_000);
  });
});

describe("planFinraShortInterestOverlay (the market.ts decision)", () => {
  const now = Date.parse("2026-12-17T00:00:00.000Z");
  const signal = {
    shortShares: 5_000_000,
    daysToCover: 2.2,
    settlementDate: "2026-12-15"
  };

  it("gap-fills a quote with no primary value and stamps the approximation", () => {
    const plan = planFinraShortInterestOverlay({
      primaryShortPercentOfFloat: undefined,
      sharesOutstanding: 100_000_000,
      signal,
      now
    });
    expect(plan.contributed).toBe(true);
    expect(plan.fillPercent).toBe(5);
    expect(plan.bulletin).toContain("shares outstanding");
    expect(plan.bulletin).toContain("2026-12-15");
    expect(plan.bulletin).toContain("at least this high");
  });

  it("emits a disagreement bulletin (never overwrites the primary)", () => {
    const plan = planFinraShortInterestOverlay({
      primaryShortPercentOfFloat: 12,
      primarySource: "yahoo-finance",
      sharesOutstanding: 100_000_000,
      signal,
      now,
      disagreementThresholdPp: 5
    });
    expect(plan.contributed).toBe(true);
    expect(plan.fillPercent).toBeUndefined();
    expect(plan.bulletin).toContain("disagreement");
    expect(plan.bulletin).toContain("yahoo-finance 12.0%");
    expect(plan.bulletin).toContain("7.0pp apart");
  });

  it("stays silent when the primary agrees with the approximation", () => {
    const plan = planFinraShortInterestOverlay({
      primaryShortPercentOfFloat: 5.4,
      sharesOutstanding: 100_000_000,
      signal,
      now,
      disagreementThresholdPp: 5
    });
    expect(plan.contributed).toBe(false);
    expect(plan.fillPercent).toBeUndefined();
    expect(plan.bulletin).toBeUndefined();
  });

  it("declines a stale settlement, missing denominator, or missing row", () => {
    expect(
      planFinraShortInterestOverlay({ sharesOutstanding: 100_000_000, signal: { ...signal, settlementDate: "2020-04-15" }, now })
    ).toEqual({ contributed: false });
    expect(planFinraShortInterestOverlay({ signal, now })).toEqual({ contributed: false });
    expect(planFinraShortInterestOverlay({ sharesOutstanding: 100_000_000, now })).toEqual({ contributed: false });
    expect(planFinraShortInterestOverlay({ sharesOutstanding: 100_000_000, signal: { ...signal, shortShares: 0 }, now }).contributed).toBe(false);
  });
});

describe("getFinraShortInterestSignals + overlay wiring", () => {
  it("returns rows for known symbols and gates bulletins to notable rows", async () => {
    const now = Date.parse("2026-12-17T00:00:00.000Z");
    setInternalSetting("webSource:finraShortInterest:dataset", {
      rows: {
        GME: { shortShares: 46953567, daysToCover: 7.2, changePercent: 3.58 },
        AAPL: { shortShares: 40_000_000, daysToCover: 1.1, changePercent: 0.4 }
      },
      settlementDate: "2026-12-15",
      fetchedAt: new Date(now).toISOString(),
      recordCount: 2
    });
    const signals = getFinraShortInterestSignals(["GME", "AAPL", "MISSING"], now);
    expect(signals.GME).toMatchObject({ shortShares: 46953567, settlementDate: "2026-12-15" });
    expect(signals.GME.bulletin).toContain("7.20 days to cover");
    // Below both notability gates: row present, no bulletin (no prompt noise).
    expect(signals.AAPL.bulletin).toBeUndefined();
    expect(signals.MISSING).toBeUndefined();

    // The scan overlay (allWebSignals) carries the row for the market.ts decision.
    const overlay = getSymbolWebSignals(["GME"], now);
    expect(overlay.GME?.shortInterest?.shortShares).toBe(46953567);
    expect(overlay.GME?.bulletins.length).toBe(1);
  });

  it("suppresses bulletins entirely when the settlement is stale", () => {
    const now = Date.parse("2026-12-17T00:00:00.000Z");
    setInternalSetting("webSource:finraShortInterest:dataset", {
      rows: { OLD: { shortShares: 123, daysToCover: 99 } },
      settlementDate: "2020-04-15",
      fetchedAt: new Date(now).toISOString(),
      recordCount: 1
    });
    const signals = getFinraShortInterestSignals(["OLD"], now);
    expect(signals.OLD).toMatchObject({ shortShares: 123 });
    expect(signals.OLD.bulletin).toBeUndefined();
  });
});

describe("refreshFinraShortInterest (mocked fetch)", () => {
  it("fetches, parses, persists, and honors the attempt backoff", async () => {
    const fetchMock = vi.fn(async () => new Response(FINRA_SI_CSV, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const now = Date.parse("2026-12-17T00:00:00.000Z");

    const result = await refreshFinraShortInterest(now);
    expect(result).toMatchObject({ id: "finra-short-interest", ok: true, recordCount: 3 });
    const dataset = getFinraShortInterestSignals(["GME"], now);
    expect(dataset.GME.shortShares).toBe(46953567);

    // Attempt backoff: a second call inside retryBackoffMs() is a skipped no-op.
    const second = await refreshFinraShortInterest(now + 1000);
    expect(second.skipped).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the prior dataset on a failed fetch and reports ok:false", async () => {
    const now = Date.parse("2026-12-17T00:00:00.000Z");
    setInternalSetting("webSource:finraShortInterest:dataset", {
      rows: { GME: { shortShares: 1 } },
      settlementDate: "2026-12-01",
      fetchedAt: new Date(now - 30 * 24 * 60 * 60_000).toISOString(),
      recordCount: 1
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 500 })));
    const result = await refreshFinraShortInterest(now, true);
    expect(result.ok).toBe(false);
    expect(result.recordCount).toBe(1);
    expect(getFinraShortInterestSignals(["GME"], now).GME.shortShares).toBe(1);
  });

  it("refuses an empty parse (never fabricates a dataset)", async () => {
    const now = Date.parse("2026-12-17T00:00:00.000Z");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("a,b\n1,2", { status: 200 })));
    const result = await refreshFinraShortInterest(now, true);
    expect(result.ok).toBe(false);
    expect(result.warning).toBe("empty parse");
  });
});
