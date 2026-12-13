import { describe, expect, it, vi } from "vitest";
import { DEFAULT_POLICY } from "../src/lib/defaults";
import { evaluateTradeProposal } from "../src/lib/policy";
import type { EquityPosition, MarketQuote, MarketScan, Portfolio, TradeProposal, TradingPolicy } from "../src/lib/types";
import type { WashSaleLockMap } from "../src/lib/tax";

// Mock the tax module so the gate tests don't need a DB (same pattern as policy.test.ts).
vi.mock("../src/lib/tax", () => ({
  getUserWashSaleLockedSymbols: vi.fn((_userId: string) => new Set<string>()),
  getUserWashSaleLockProvenance: vi.fn((_userId: string): WashSaleLockMap => new Map()),
}));

const portfolio: Portfolio = {
  accountNumber: "A1",
  totalMarketValue: 1_000_000,
  buyingPower: 1_000_000,
  equityMarketValue: 500_000,
  optionMarketValue: 0,
  cash: 500_000
};

const positions: EquityPosition[] = [{ symbol: "AAPL", quantity: 5, averageCost: 200, marketValue: 1000, sector: "Technology" }];

// The guardrail ON at the shipped default: capPolicy sets no cap value of its own, so the
// percentage exercised below is DEFAULT_POLICY's owner-approved 10%.  TSLA's gauge below
// is 2,000 shares/session at the scan price $250 → ~$500,000 of observed overnight dollar
// volume → a $50,000 overnight cap.
const capPolicy: TradingPolicy = {
  ...DEFAULT_POLICY,
  systemState: "active",
  strategyAuthority: "decide",
  accountNumber: "A1",
  includedIndices: [],
  additionalSymbols: ["AAPL", "TSLA"],
  maxQuoteAgeSec: 0,
  maxOrderPctOfNav: undefined,
  maxOrderPctOfAdv: undefined,
  maxOrderNotional: 100_000,
  permitExtendedHours: true,
  overnightLiquidityCapEnabled: true
};

const tslaQuote = { symbol: "TSLA", price: 250, volume: 4000, intradayChangePct: 0, positionMarketValue: 0, score: 1 } as MarketQuote;
const marketScan = {
  source: "test",
  generatedAt: "2026-12-11T17:00:00.000Z",
  scannedSymbols: 1,
  returnedQuotes: 1,
  topCandidates: [tslaQuote],
  sectorBySymbol: {},
  quotesBySymbol: {},
  warnings: []
} as MarketScan;

const tslaGauge = { TSLA: { meanSharesPerSession: 2000, sessionsCounted: 5, lastSessionTradeDate: "2026-12-11" } };

function overnightBuy(quantity: number): TradeProposal {
  return {
    symbol: "TSLA",
    side: "buy",
    type: "limit",
    quantity,
    limitPrice: 250,
    timeInForce: "gfd",
    marketHours: "all_day_hours",
    rationale: "test",
    tradeThesisTag: "test",
    entryMarketRegime: "test"
  };
}

function evaluate(proposal: TradeProposal, overrides: Record<string, unknown> = {}) {
  return evaluateTradeProposal(proposal, {
    policy: capPolicy,
    portfolio,
    positions,
    dailyNotionalUsed: 0,
    dailyOrderCount: 0,
    marketScan,
    washSaleLockedSymbols: new Set<string>(),
    ...overrides
  } as Parameters<typeof evaluateTradeProposal>[1]);
}

describe("overnight liquidity cap at the policy gate", () => {
  it("blocks an oversized automated overnight opening at the configured limit", () => {
    // 240 shares x $250 = $60,000 against a $50,000 overnight liquidity cap.
    const decision = evaluate(overnightBuy(240), { estimatedNotional: 60_000, overnightLiquidity: tslaGauge });
    expect(decision.approved).toBe(false);
    expect(decision.reasons.some((r) => r.includes("observed overnight"))).toBe(true);
  });

  it("approves an overnight opening at or under the cap", () => {
    const decision = evaluate(overnightBuy(160), { estimatedNotional: 40_000, overnightLiquidity: tslaGauge });
    expect(decision.approved).toBe(true);
  });

  it("leaves a core-session order of the same size untouched (core sizing unchanged)", () => {
    const decision = evaluate(
      { ...overnightBuy(240), marketHours: "regular_hours" },
      { estimatedNotional: 60_000, overnightLiquidity: tslaGauge }
    );
    expect(decision.approved).toBe(true);
  });

  it("leaves an extended-hours (pre/post) order of the same size untouched", () => {
    const decision = evaluate(
      { ...overnightBuy(240), marketHours: "extended_hours" },
      { estimatedNotional: 60_000, overnightLiquidity: tslaGauge }
    );
    expect(decision.approved).toBe(true);
  });

  it("with the toggle off, an oversized overnight order behaves exactly as today (no gauge consulted)", () => {
    const decision = evaluate(overnightBuy(240), {
      estimatedNotional: 60_000,
      policy: { ...capPolicy, overnightLiquidityCapEnabled: false }
    });
    expect(decision.approved).toBe(true);
  });

  it("fails closed when the gauge is missing: no observed overnight liquidity, no overnight opening", () => {
    const decision = evaluate(overnightBuy(240), { estimatedNotional: 60_000 });
    expect(decision.approved).toBe(false);
    expect(decision.reasons.some((r) => r.includes("overnight_liquidity_unknown"))).toBe(true);
  });

  it("fails closed when the toggle is on but no cap value is set", () => {
    const decision = evaluate(overnightBuy(240), {
      estimatedNotional: 60_000,
      overnightLiquidity: tslaGauge,
      policy: { ...capPolicy, maxOrderPctOfOvernightVolume: undefined }
    });
    expect(decision.approved).toBe(false);
    expect(decision.reasons.some((r) => r.includes("overnight_liquidity_cap_unset"))).toBe(true);
  });

  it("blocks when observed overnight volume is zero (cap is $0)", () => {
    const decision = evaluate(overnightBuy(240), {
      estimatedNotional: 60_000,
      overnightLiquidity: { TSLA: { meanSharesPerSession: 0, sessionsCounted: 5, lastSessionTradeDate: "2026-12-11" } }
    });
    expect(decision.approved).toBe(false);
    expect(decision.reasons.some((r) => r.includes("observed overnight"))).toBe(true);
  });

  it("never caps an exit: a full-holding overnight sell passes with no gauge in context", () => {
    const exit: TradeProposal = {
      symbol: "AAPL",
      side: "sell",
      type: "limit",
      quantity: 5,
      limitPrice: 200,
      timeInForce: "gfd",
      marketHours: "all_day_hours",
      rationale: "test",
      tradeThesisTag: "test",
      entryMarketRegime: "test"
    };
    const decision = evaluate(exit, { estimatedNotional: 1000 });
    expect(decision.approved).toBe(true);
  });

  it("ships off at the approved default: toggle off, cap value 10 on file but inert while off", () => {
    expect(DEFAULT_POLICY.overnightLiquidityCapEnabled).toBe(false);
    expect(DEFAULT_POLICY.maxOrderPctOfOvernightVolume).toBe(10);
  });
});
