import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { CascadingEnrichmentProvider, type MarketEnrichmentProvider, type SymbolEnrichment } from "../src/lib/data-providers";
import { applyEnrichment, persistedSlowEnrichment, quotesBySymbol } from "../src/lib/market";
import type { MarketQuote, MarketQuoteSummary } from "../src/lib/types";

/**
 * Field-sourcing wiring proof for the Dec 2026 cascade pass (improvement report item 2): the six
 * recovered SymbolEnrichment fields (insiderOwnershipPct, pegRatio, enterpriseToEbitda,
 * epsEstimateThisQ, revenueEstimateThisQ, epsSurpriseLastQ) must flow through EVERY checklist
 * seam from AGENTS.md's per-field sourcing trap — the EnrichmentSourcedField union, takeScalar in
 * CascadingEnrichmentProvider.enrich, the EMPTY_SOURCED marker map, and the merge/persistence in
 * market.ts. Missing ANY one silently drops the value, so each test here fails without its seam.
 */
beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-recovered-fields-${randomUUID()}.db`)}`;
});

const stub = (name: string, data: Record<string, SymbolEnrichment>): MarketEnrichmentProvider => ({
  name,
  configured: true,
  async enrich() {
    return data;
  }
});

describe("cascade takeScalar/sources wiring for the six recovered fields (report item 2)", () => {
  it("carries each recovered field through the first-wins merge WITH per-field source attribution", async () => {
    const cascade = new CascadingEnrichmentProvider([
      stub("yahoo-stub", {
        AAPL: { pegRatio: 2.4, enterpriseToEbitda: 21.5, insiderOwnershipPct: 0.07 }
      }),
      stub("finnhub-stub", {
        MSFT: { epsEstimateThisQ: 3.42, revenueEstimateThisQ: 65400000000, epsSurpriseLastQ: 6.7 }
      })
    ]);
    const out = await cascade.enrich(["AAPL", "MSFT"]);
    // Values survive the merge...
    expect(out.AAPL?.pegRatio).toBe(2.4);
    expect(out.AAPL?.enterpriseToEbitda).toBe(21.5);
    expect(out.AAPL?.insiderOwnershipPct).toBeCloseTo(0.07, 6);
    expect(out.MSFT?.epsEstimateThisQ).toBe(3.42);
    expect(out.MSFT?.revenueEstimateThisQ).toBe(65400000000);
    expect(out.MSFT?.epsSurpriseLastQ).toBeCloseTo(6.7, 6);
    // ...AND each is attributed through takeScalar → sources (missing the EnrichmentSourcedField
    // union / takeScalar call / EMPTY_SOURCED marker would leave sources[field] undefined).
    expect(out.AAPL?.sources?.pegRatio).toBe("yahoo-stub");
    expect(out.AAPL?.sources?.enterpriseToEbitda).toBe("yahoo-stub");
    expect(out.AAPL?.sources?.insiderOwnershipPct).toBe("yahoo-stub");
    expect(out.MSFT?.sources?.epsEstimateThisQ).toBe("finnhub-stub");
    expect(out.MSFT?.sources?.revenueEstimateThisQ).toBe("finnhub-stub");
    expect(out.MSFT?.sources?.epsSurpriseLastQ).toBe("finnhub-stub");
    // First-wins race: a second provider's value for the same field is rejected...
    const raced = new CascadingEnrichmentProvider([
      stub("first", { AAPL: { pegRatio: 2.4 } }),
      stub("second", { AAPL: { pegRatio: 9.9 } })
    ]);
    const racedOut = await raced.enrich(["AAPL"]);
    expect(racedOut.AAPL?.pegRatio).toBe(2.4);
    expect(racedOut.AAPL?.sources?.pegRatio).toBe("first");
  });
});

describe("market.ts merge + persistence wiring for the six recovered fields", () => {
  const enrichment: SymbolEnrichment = {
    insiderOwnershipPct: 7,
    pegRatio: 2.4,
    enterpriseToEbitda: 21.5,
    epsEstimateThisQ: 3.42,
    revenueEstimateThisQ: 65400000000,
    epsSurpriseLastQ: 6.7,
    sources: {
      insiderOwnershipPct: "yahoo-finance",
      pegRatio: "yahoo-finance",
      enterpriseToEbitda: "yahoo-finance",
      epsEstimateThisQ: "finnhub",
      revenueEstimateThisQ: "finnhub",
      epsSurpriseLastQ: "finnhub"
    }
  };

  it("applyEnrichment merges the recovered fields onto a live quote without dropping them", () => {
    const base: MarketQuote = { symbol: "AAPL", price: 250, volume: 1000, intradayChangePct: 0, positionMarketValue: 0, score: 0 };
    const merged = applyEnrichment(base, enrichment);
    expect(merged.insiderOwnershipPct).toBe(7);
    expect(merged.pegRatio).toBe(2.4);
    expect(merged.enterpriseToEbitda).toBe(21.5);
    expect(merged.epsEstimateThisQ).toBe(3.42);
    expect(merged.revenueEstimateThisQ).toBe(65400000000);
    expect(merged.epsSurpriseLastQ).toBe(6.7);
    expect(merged.sources?.pegRatio).toBe("yahoo-finance");
    expect(merged.sources?.epsEstimateThisQ).toBe("finnhub");
  });

  it("persistedSlowEnrichment keeps the recovered slow fundamentals across an interactive refresh", () => {
    const summary: MarketQuoteSummary = {
      symbol: "AAPL",
      price: 250,
      volume: 1000,
      score: 0,
      ...enrichment
    };
    const persisted = persistedSlowEnrichment(summary);
    // These are slow fundamentals exactly like institutionOwnershipPct — dropping any of them
    // here would silently lose the recovered values until the next full scan.
    expect(persisted.insiderOwnershipPct).toBe(7);
    expect(persisted.pegRatio).toBe(2.4);
    expect(persisted.enterpriseToEbitda).toBe(21.5);
    expect(persisted.epsEstimateThisQ).toBe(3.42);
    expect(persisted.revenueEstimateThisQ).toBe(65400000000);
    expect(persisted.epsSurpriseLastQ).toBe(6.7);
    expect(persisted.sources?.pegRatio).toBe("yahoo-finance");
    expect(persisted.sources?.epsSurpriseLastQ).toBe("finnhub");
  });

  it("quotesBySymbol carries the recovered fields into the symbol-keyed view", () => {
    const base: MarketQuote = { symbol: "AAPL", price: 250, volume: 1000, intradayChangePct: 0, positionMarketValue: 0, score: 0 };
    const merged = applyEnrichment(base, enrichment);
    const bySymbol = quotesBySymbol([merged]);
    expect(bySymbol.AAPL?.pegRatio).toBe(2.4);
    expect(bySymbol.AAPL?.epsEstimateThisQ).toBe(3.42);
    expect(bySymbol.AAPL?.insiderOwnershipPct).toBe(7);
    expect(bySymbol.AAPL?.enterpriseToEbitda).toBe(21.5);
    expect(bySymbol.AAPL?.revenueEstimateThisQ).toBe(65400000000);
    expect(bySymbol.AAPL?.epsSurpriseLastQ).toBe(6.7);
  });
});
