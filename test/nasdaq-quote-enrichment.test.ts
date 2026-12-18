import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  NasdaqQuoteEnrichmentProvider,
  clearEnrichmentCache,
  parseNasdaqQuoteInfo,
  parseRoicProfile,
  parseRoicRatios
} from "../src/lib/data-providers";

const ORIGINAL_TEST_ENV = {
  DATABASE_URL: process.env.DATABASE_URL,
  PROVIDER_RATE_LIMIT_DISABLED: process.env.PROVIDER_RATE_LIMIT_DISABLED,
  API_CIRCUIT_BREAKER_DISABLED: process.env.API_CIRCUIT_BREAKER_DISABLED
};

afterAll(() => {
  for (const [key, value] of Object.entries(ORIGINAL_TEST_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-nasdaq-quote-${randomUUID()}.db`)}`;
  // This file tests request COUNTS, not pacing.
  process.env.PROVIDER_RATE_LIMIT_DISABLED = "1";
  process.env.API_CIRCUIT_BREAKER_DISABLED = "1";
});

afterEach(() => {
  vi.unstubAllGlobals();
  clearEnrichmentCache();
});

describe("parseNasdaqQuoteInfo", () => {
  it("parses price, volume, company name, and 52w range", () => {
    const result = parseNasdaqQuoteInfo({
      data: {
        companyName: "Apple Inc. Common Stock",
        primaryData: {
          lastSalePrice: "$333.02",
          percentageChange: "+3.53%",
          volume: "47,489,726"
        },
        keyStats: { fiftyTwoWeekHighLow: { value: "201.50 - 334.99" } }
      }
    });
    expect(result.companyName).toBe("Apple Inc.");
    expect(result.price).toBeCloseTo(333.02, 2);
    expect(result.intradayChangePct).toBeCloseTo(3.53, 2);
    expect(result.volume).toBe(47489726);
    expect(result.fiftyTwoWeekLow).toBeCloseTo(201.5, 1);
    expect(result.fiftyTwoWeekHigh).toBeCloseTo(334.99, 2);
  });
});

describe("NasdaqQuoteEnrichmentProvider sub-call pruning (improvement report item 3, Dec 2026)", () => {
  it("makes exactly ONE HTTP call per symbol — /info only, never /summary or institutional-holdings", async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal("fetch", async (input: unknown) => {
      const url = typeof input === "string" ? input : String((input as Request).url ?? input);
      requestedUrls.push(url);
      return new Response(
        JSON.stringify({
          data: {
            companyName: "Apple Inc. Common Stock",
            primaryData: { lastSalePrice: "$333.02", percentageChange: "+3.53%", volume: "47,489,726" }
          }
        }),
        { status: 200 }
      );
    });

    const provider = new NasdaqQuoteEnrichmentProvider();
    const res = await provider.enrich(["AAPL"]);

    expect(res.AAPL?.price).toBeCloseTo(333.02, 2);
    // The Dec 2026 pruning (report item 3): 1 keyless call/symbol instead of 3 — the two removed
    // sub-calls duplicated Yahoo quoteSummary modules sitting in the SAME wave.
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toContain("/api/quote/AAPL/info");
    expect(requestedUrls[0]).not.toContain("/summary");
    expect(requestedUrls.join("|")).not.toContain("institutional-holdings");
  });

  it("still returns info-side fields the removed sub-calls used to carry gap-fills for (Yahoo owns those in the cascade)", async () => {
    vi.stubGlobal("fetch", async () =>
      new Response(
        JSON.stringify({
          data: {
            companyName: "Apple Inc. Common Stock",
            primaryData: { lastSalePrice: "$333.02", percentageChange: "+3.53%", volume: "47,489,726" }
          }
        }),
        { status: 200 }
      )
    );
    const provider = new NasdaqQuoteEnrichmentProvider();
    const res = await provider.enrich(["AAPL"]);
    // Exactly the /info parser's fields — sector/dividendYield/targetMean/institutionOwnershipPct
    // deliberately come from Yahoo's quoteSummary (same wave), not nasdaq-quote.
    expect(Object.keys(res.AAPL ?? {}).sort()).toEqual(["companyName", "intradayChangePct", "price", "volume"]);
  });
});

describe("parseRoicProfile", () => {
  it("maps snake_case profile fields", () => {
    const result = parseRoicProfile({
      company_name: "Apple Inc.",
      sector: "Technology",
      industry: "Consumer Electronics",
      price: 333.02,
      dividend_yield: 0.0034,
      short_shares_outstanding_percentage: 0.007,
      percentage_held_by_institutions: 0.62
    });
    expect(result.companyName).toBe("Apple Inc.");
    expect(result.sector).toBe("Technology");
    expect(result.price).toBeCloseTo(333.02, 2);
    expect(result.dividendYield).toBeCloseTo(0.34, 2);
    expect(result.shortPercentOfFloat).toBeCloseTo(0.7, 1);
    expect(result.institutionOwnershipPct).toBeCloseTo(62, 0);
  });
});

describe("parseRoicRatios", () => {
  it("maps ratio aliases when present", () => {
    const result = parseRoicRatios({ peRatio: 28.5, pb: 45, eps: 6.4, returnOnEquity: 1.5, debt_to_equity: 1.8 });
    expect(result.peRatio).toBeCloseTo(28.5, 1);
    expect(result.pbRatio).toBe(45);
    expect(result.eps).toBeCloseTo(6.4, 1);
    // normalizePercent only scales values in [-1, 1]; 1.5 is already treated as percent points.
    expect(result.returnOnEquity).toBeCloseTo(1.5, 1);
    expect(result.debtToEquity).toBeCloseTo(1.8, 1);
  });
});
