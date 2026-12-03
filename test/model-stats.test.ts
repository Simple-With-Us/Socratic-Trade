import { describe, expect, it } from "vitest";
import {
  aggregateModelStats,
  closedLotsSince,
  lateRoleForUsageContext,
  medianMs,
  normalizeBenchmarkSummaries,
  percentileMs,
  resolveLatencySamples,
  reviewerPerfByModelSince,
  roleForLatencyStep,
  roleForUsageContext,
  type BenchmarkRoleSummary,
  type ModelRoleStats
} from "../src/lib/model-stats";

function statFor(stats: ModelRoleStats[], model: string, role: "green" | "red" | "strategist"): ModelRoleStats {
  const hit = stats.find((s) => s.model === model && s.role === role);
  expect(hit, `expected stats for ${role} ${model}`).toBeDefined();
  return hit!;
}

const NO_BENCH: BenchmarkRoleSummary[] = [];

describe("role mapping", () => {
  it("maps llm_usage contexts: strategy=green, strategy-bear/red-team=red, strategy-tuning=strategist, others ignored", () => {
    expect(roleForUsageContext("strategy")).toBe("green");
    expect(roleForUsageContext("strategy-bear")).toBe("red");
    expect(roleForUsageContext("red-team")).toBe("red");
    expect(roleForUsageContext("strategy-tuning")).toBe("strategist");
    expect(roleForUsageContext("chat")).toBeNull();
    expect(roleForUsageContext(null)).toBeNull();
  });

  it("maps llm_call_latency steps: bull=green, bear and red=red", () => {
    expect(roleForLatencyStep("bull")).toBe("green");
    expect(roleForLatencyStep("bear")).toBe("red");
    // ST-4692: the Red Team has written step "red" since 2026-08-31; it used to map to nothing.
    expect(roleForLatencyStep("red")).toBe("red");
    expect(roleForLatencyStep("something-else")).toBeNull();
  });
});

describe("medianMs", () => {
  it("returns null for empty, the middle for odd, the rounded mean of the two middles for even", () => {
    expect(medianMs([])).toBeNull();
    expect(medianMs([5000])).toBe(5000);
    expect(medianMs([9000, 1000, 5000])).toBe(5000);
    expect(medianMs([1000, 2000, 3000, 10000])).toBe(2500);
  });
});

describe("aggregateModelStats — live usage rollup", () => {
  it("rolls llm_usage-shaped rows up per (model, role) with avg cost per call", () => {
    const stats = aggregateModelStats({
      usageRows: [
        // Two green rows for the same model (different keyRef/account groupings upstream).
        { model: "gpt-5.4-mini", context: "strategy", calls: 6, costUsd: 0.12 },
        { model: "gpt-5.4-mini", context: "strategy", calls: 4, costUsd: 0.08 },
        // Red side of the same model comes from BOTH bear and red-team contexts.
        { model: "gpt-5.4-mini", context: "strategy-bear", calls: 3, costUsd: 0.03 },
        { model: "gpt-5.4-mini", context: "red-team", calls: 1, costUsd: 0.01 },
        // Non-strategy contexts never leak into picker stats.
        { model: "gpt-5.4-mini", context: "chat", calls: 100, costUsd: 5 },
        // Model-less legacy rows are skipped.
        { model: null, context: "strategy", calls: 9, costUsd: 9 }
      ],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: []
    });

    const green = statFor(stats, "gpt-5.4-mini", "green");
    expect(green.liveCalls).toBe(10);
    expect(green.avgCostUsd).toBeCloseTo(0.02, 6);

    const red = statFor(stats, "gpt-5.4-mini", "red");
    expect(red.liveCalls).toBe(4);
    expect(red.avgCostUsd).toBeCloseTo(0.01, 6);
  });

  it("computes live p50 latency from successful llm_call_latency events only", () => {
    const stats = aggregateModelStats({
      usageRows: [],
      latencyEvents: [
        { payload: { step: "bull", model: "claude-sonnet-5", durationMs: 9000, ok: true } },
        { payload: { step: "bull", model: "claude-sonnet-5", durationMs: 7000, ok: true } },
        { payload: { step: "bull", model: "claude-sonnet-5", durationMs: 8000, ok: true } },
        // Failures (instant 429s etc.) must not drag the p50 toward zero.
        { payload: { step: "bull", model: "claude-sonnet-5", durationMs: 400, ok: false } },
        // Bear samples land on the red side.
        { payload: { step: "bear", model: "claude-sonnet-5", durationMs: 5000, ok: true } },
        // Malformed payloads are skipped without throwing.
        { payload: null },
        { payload: { step: "bull", model: "claude-sonnet-5", ok: true } }
      ],
      benchmarkSummaries: NO_BENCH,
      closedLots: []
    });

    const green = statFor(stats, "claude-sonnet-latest", "green");
    expect(green.latencySamples).toBe(3);
    expect(green.p50LatencyMs).toBe(8000);

    const red = statFor(stats, "claude-sonnet-latest", "red");
    expect(red.latencySamples).toBe(1);
    expect(red.p50LatencyMs).toBe(5000);
  });
});

describe("aggregateModelStats — benchmark fallback", () => {
  it("carries benchmark cost + cold p50 so a model with ZERO live traffic still has numbers", () => {
    const stats = aggregateModelStats({
      usageRows: [],
      latencyEvents: [],
      benchmarkSummaries: [
        { model: "gemini-3.5-flash", role: "green", benchmarkCostUsd: 0.0159, benchmarkColdP50Ms: 27395 },
        { model: "gemini-3.5-flash", role: "red", benchmarkCostUsd: 0.0045, benchmarkColdP50Ms: 10260 }
      ],
      closedLots: []
    });

    // D7: the benchmark ran on gemini-3.5-flash, so it is that model's row, never Hydrogen's.
    const green = statFor(stats, "gemini-3.5-flash", "green");
    expect(green.liveCalls).toBe(0);
    expect(green.avgCostUsd).toBeNull();
    expect(green.p50LatencyMs).toBeNull();
    expect(green.benchmarkCostUsd).toBeCloseTo(0.0159, 6);
    expect(green.benchmarkColdP50Ms).toBe(27395);

    const red = statFor(stats, "gemini-3.5-flash", "red");
    expect(red.benchmarkCostUsd).toBeCloseTo(0.0045, 6);
    expect(red.benchmarkColdP50Ms).toBe(10260);
    expect(stats.some((s) => s.model === "gemini-4-hydrogen")).toBe(false);
  });

  it("emits rows for models passed via `models` even with no data anywhere", () => {
    const stats = aggregateModelStats({
      usageRows: [],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: [],
      models: ["brand-new-model"]
    });
    const s = statFor(stats, "brand-new-model", "green");
    expect(s.liveCalls).toBe(0);
    expect(s.benchmarkCostUsd).toBeNull();
    expect(s.closedTrades).toBe(0);
    expect(s.perf).toBeNull();
  });
});

describe("aggregateModelStats — strategist (AI review / strategy-tune) rollup", () => {
  it("rolls 'strategy-tuning' usage rows up into a strategist row with cost/call, call count, and TOTAL cost", () => {
    const stats = aggregateModelStats({
      usageRows: [
        { model: "gpt-5.4-mini", context: "strategy-tuning", calls: 3, costUsd: 0.09 },
        { model: "gpt-5.4-mini", context: "strategy-tuning", calls: 2, costUsd: 0.06 },
        // Green/red usage for the SAME model must never leak into its strategist row.
        { model: "gpt-5.4-mini", context: "strategy", calls: 10, costUsd: 1 },
        { model: "gpt-5.4-mini", context: "strategy-bear", calls: 10, costUsd: 1 }
      ],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: []
    });

    const strategist = statFor(stats, "gpt-5.4-mini", "strategist");
    expect(strategist.liveCalls).toBe(5);
    expect(strategist.avgCostUsd).toBeCloseTo(0.03, 6);
    expect(strategist.totalCostUsd).toBeCloseTo(0.15, 6);
    // No latency, benchmark, perf, or reviewerPerf concept for the strategist role.
    expect(strategist.p50LatencyMs).toBeNull();
    expect(strategist.latencySamples).toBe(0);
    expect(strategist.benchmarkCostUsd).toBeNull();
    expect(strategist.benchmarkColdP50Ms).toBeNull();
    expect(strategist.closedTrades).toBe(0);
    expect(strategist.perf).toBeNull();
    expect(strategist.reviewerPerf).toBeNull();

    // Green/red rows for the same model are unaffected by the strategist usage.
    const green = statFor(stats, "gpt-5.4-mini", "green");
    expect(green.liveCalls).toBe(10);
    const red = statFor(stats, "gpt-5.4-mini", "red");
    expect(red.liveCalls).toBe(10);
  });

  it("reports zero calls and null cost for a strategist row with no strategy-tuning usage", () => {
    const stats = aggregateModelStats({
      usageRows: [{ model: "xai/grok-4.3", context: "strategy", calls: 2, costUsd: 0.02 }],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: []
    });
    const strategist = statFor(stats, "grok-4.3", "strategist");
    expect(strategist.liveCalls).toBe(0);
    expect(strategist.avgCostUsd).toBeNull();
    expect(strategist.totalCostUsd).toBeNull();
  });

  it("never attributes green/red closed-lot or veto data to the strategist role", () => {
    const stats = aggregateModelStats({
      usageRows: [{ model: "claude-sonnet-5", context: "strategy-tuning", calls: 1, costUsd: 0.01 }],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: [{ entryModel: "claude-sonnet-5", reviewedByModel: "claude-sonnet-5", pnl: 100, returnPct: 4 }],
      reviewerPerfByModel: [
        { model: "claude-sonnet-5", maturedVetoes: 42, vetoValueAddRate: 61.9, survivorRiskHitRate: 38.1, avgReturnPct: -1.87 }
      ]
    });
    const strategist = statFor(stats, "claude-sonnet-latest", "strategist");
    expect(strategist.closedTrades).toBe(0);
    expect(strategist.perf).toBeNull();
    expect(strategist.reviewerPerf).toBeNull();
  });
});

describe("aggregateModelStats — performance gating", () => {
  const lots = (model: string, wins: number, losses: number) => [
    ...Array.from({ length: wins }, () => ({ entryModel: model, pnl: 50, returnPct: 2 })),
    ...Array.from({ length: losses }, () => ({ entryModel: model, pnl: -25, returnPct: -1 }))
  ];

  it("always reports closedTrades, and includes perf whenever closedTrades >= 1 (UI applies thresholds)", () => {
    const stats = aggregateModelStats({
      usageRows: [],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: lots("gpt-5.4-mini", 3, 1)
    });
    const green = statFor(stats, "gpt-5.4-mini", "green");
    expect(green.closedTrades).toBe(4);
    expect(green.perf).not.toBeNull();
    expect(green.perf!.closedTrades).toBe(4);
    expect(green.perf!.winRate).toBe(75);
    expect(green.perf!.avgPnlPct).toBeCloseTo(1.25, 2);
    expect(green.perf!.totalPnlUsd).toBeCloseTo(125, 2);
  });

  it("reports zero closed trades + null perf for a model with no attributed lots", () => {
    const stats = aggregateModelStats({
      usageRows: [{ model: "xai/grok-4.3", context: "strategy", calls: 2, costUsd: 0.02 }],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: []
    });
    const green = statFor(stats, "grok-4.3", "green");
    expect(green.closedTrades).toBe(0);
    expect(green.perf).toBeNull();
  });

  it("only attributes entry-model lots to the green role (proposer)", () => {
    const stats = aggregateModelStats({
      usageRows: [],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: lots("gpt-5.4-mini", 30, 30)
    });
    const green = statFor(stats, "gpt-5.4-mini", "green");
    expect(green.closedTrades).toBe(60);
    expect(green.perf).not.toBeNull();

    const red = statFor(stats, "gpt-5.4-mini", "red");
    expect(red.closedTrades).toBe(0);
    expect(red.perf).toBeNull();
  });

  it("attributes reviewed-by-model lots to the red role (reviewer) when present", () => {
    const stats = aggregateModelStats({
      usageRows: [],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: [
        { reviewedByModel: "claude-sonnet-5", pnl: 100, returnPct: 4 },
        { reviewedByModel: "claude-sonnet-5", pnl: -50, returnPct: -2 }
      ]
    });
    const red = statFor(stats, "claude-sonnet-latest", "red");
    expect(red.closedTrades).toBe(2);
    expect(red.perf).not.toBeNull();
    expect(red.perf!.closedTrades).toBe(2);
    expect(red.perf!.winRate).toBe(50);
    expect(red.perf!.avgPnlPct).toBe(1);
    expect(red.perf!.totalPnlUsd).toBe(50);

    const green = statFor(stats, "claude-sonnet-latest", "green");
    expect(green.closedTrades).toBe(0);
    expect(green.perf).toBeNull();
  });

  it("ignores lots without an entry model (pre-attribution history)", () => {
    const stats = aggregateModelStats({
      usageRows: [],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: [{ pnl: 10, returnPct: 1 }, ...lots("gpt-5.4-mini", 1, 0)],
      models: []
    });
    const green = statFor(stats, "gpt-5.4-mini", "green");
    expect(green.closedTrades).toBe(1);
  });
});

describe("aggregateModelStats — reviewer veto value-add", () => {
  // Shaped exactly like getRedTeamEfficacy(userId).byModel, including the "unattributed" bucket.
  const reviewerRows = [
    { model: "claude-sonnet-5", maturedVetoes: 42, vetoValueAddRate: 61.9, survivorRiskHitRate: 38.1, avgReturnPct: -1.87 },
    { model: "unattributed", maturedVetoes: 99, vetoValueAddRate: 50, survivorRiskHitRate: 50, avgReturnPct: 0 }
  ];

  it("populates reviewerPerf on the matching RED row and leaves it null on the GREEN row", () => {
    const stats = aggregateModelStats({
      usageRows: [],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: [],
      reviewerPerfByModel: reviewerRows
    });

    const red = statFor(stats, "claude-sonnet-latest", "red");
    expect(red.reviewerPerf).toEqual({
      maturedVetoes: 42,
      vetoValueAddRate: 61.9,
      survivorRiskHitRate: 38.1,
      avgReturnPct: -1.87
    });

    // Realized-P&L perf and reviewerPerf never cross roles: the GREEN row stays null.
    const green = statFor(stats, "claude-sonnet-latest", "green");
    expect(green.reviewerPerf).toBeNull();
  });

  it("excludes the 'unattributed' bucket entirely — it never becomes a model row", () => {
    const stats = aggregateModelStats({
      usageRows: [],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: [],
      reviewerPerfByModel: reviewerRows
    });
    expect(stats.some((s) => s.model === "unattributed")).toBe(false);
  });

  it("merges reviewer perf rows that are spellings of ONE own id, and keeps different models apart (D7)", () => {
    const stats = aggregateModelStats({
      usageRows: [],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: [],
      reviewerPerfByModel: [
        { model: "google/gemini-3.7-flash", maturedVetoes: 10, vetoValueAddRate: 60, survivorRiskHitRate: 40, avgReturnPct: -2 },
        { model: "gemini-3.7-flash", maturedVetoes: 10, vetoValueAddRate: 40, survivorRiskHitRate: 60, avgReturnPct: 2 },
        { model: "gemini-flash-latest", maturedVetoes: 4, vetoValueAddRate: 25, survivorRiskHitRate: 75, avgReturnPct: 1 }
      ]
    });
    expect(statFor(stats, "gemini-3.7-flash", "red").reviewerPerf).toEqual({
      maturedVetoes: 20,
      vetoValueAddRate: 50,
      survivorRiskHitRate: 50,
      avgReturnPct: 0
    });
    // Before D7 all three folded into Hydrogen, which never reviewed anything.
    expect(statFor(stats, "gemini-flash-latest", "red").reviewerPerf).toMatchObject({ maturedVetoes: 4 });
    expect(stats.some((s) => s.model === "gemini-4-hydrogen")).toBe(false);
    expect(stats.some((s) => s.model === "google/gemini-3.7-flash")).toBe(false);
  });

  it("leaves reviewerPerf null on RED rows without matching veto data (and defaults to null with no input)", () => {
    const stats = aggregateModelStats({
      usageRows: [{ model: "xai/grok-4.3", context: "strategy", calls: 1, costUsd: 0.01 }],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: [],
      reviewerPerfByModel: [{ model: "claude-sonnet-5", maturedVetoes: 30, vetoValueAddRate: 60, survivorRiskHitRate: 40, avgReturnPct: -2 }]
    });
    // grok-4.3 has usage but no reviewer data → its RED row is null.
    expect(statFor(stats, "grok-4.3", "red").reviewerPerf).toBeNull();
    // A model with reviewer data still has a null RED row default when reviewerPerfByModel is omitted.
    const noReviewerInput = aggregateModelStats({ usageRows: [], latencyEvents: [], benchmarkSummaries: NO_BENCH, closedLots: [], models: ["claude-sonnet-5"] });
    expect(statFor(noReviewerInput, "claude-sonnet-latest", "red").reviewerPerf).toBeNull();
  });
});

describe("normalizeBenchmarkSummaries", () => {
  it("prefers cold p50 (falls back to overall p50) and avg est cost (falls back cold→warm)", () => {
    const rows = normalizeBenchmarkSummaries([
      { model: "a", role: "green", coldP50LatencyMs: 1000, p50LatencyMs: 2000, avgEstCostUsd: 0.01, coldAvgCostUsd: 0.02 },
      // No cold sample recorded → overall p50 stands in; no avg → cold cost stands in.
      { model: "b", role: "red", p50LatencyMs: 3000, coldAvgCostUsd: 0.03 },
      { model: "c", role: "green", warmAvgCostUsd: 0.04 }
    ]);
    expect(rows).toEqual([
      { model: "a", role: "green", benchmarkCostUsd: 0.01, benchmarkColdP50Ms: 1000 },
      { model: "b", role: "red", benchmarkCostUsd: 0.03, benchmarkColdP50Ms: 3000 },
      { model: "c", role: "green", benchmarkCostUsd: 0.04 }
    ]);
  });

  it("drops all-error rows (no numbers at all) and malformed roles", () => {
    const rows = normalizeBenchmarkSummaries([
      { model: "mistral-small-latest", role: "green" }, // 3/3 http errors in the real file
      { model: "x", role: "purple", p50LatencyMs: 1 },
      { role: "green", p50LatencyMs: 1 }
    ]);
    expect(rows).toEqual([]);
  });

  it("safely concatenates a stale all-error summary with a later real re-benchmark for the SAME (model, role) — no duplicate, no overwrite ambiguity", () => {
    // Mirrors app/api/llm-usage/model-stats/route.ts: it concatenates the 2026-07-08 full sweep
    // (Mistral rows all-error) with the 2026-07-10 Mistral re-benchmark (real numbers) before
    // normalizing. The stale entry carries no numbers so it's dropped regardless of position —
    // only the real entry survives.
    const rows = normalizeBenchmarkSummaries([
      { model: "mistral-medium-3-5", role: "green" }, // stale: 2026-07-08, 0/3 http errors
      { model: "mistral-medium-3-5", role: "green", p50LatencyMs: 1261, avgEstCostUsd: 0.0117 } // real: 2026-07-10
    ]);
    expect(rows).toEqual([{ model: "mistral-medium-latest", role: "green", benchmarkCostUsd: 0.0117, benchmarkColdP50Ms: 1261 }]);
  });
});

describe("aggregateModelStats — token aggregation & predecessor lineage", () => {
  it("aggregates promptTokens, completionTokens, totalTokens, and computes avgTokensPerCall", () => {
    const stats = aggregateModelStats({
      usageRows: [
        {
          model: "gpt-5.4-mini",
          context: "strategy",
          calls: 4,
          costUsd: 0.08,
          promptTokens: 4000,
          completionTokens: 800,
          totalTokens: 4800
        },
        {
          model: "gpt-5.4-mini",
          context: "strategy",
          calls: 6,
          costUsd: 0.12,
          promptTokens: 6000,
          completionTokens: 1200,
          totalTokens: 7200
        }
      ],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: []
    });

    const green = statFor(stats, "gpt-5.4-mini", "green");
    expect(green.liveCalls).toBe(10);
    expect(green.promptTokens).toBe(10000);
    expect(green.completionTokens).toBe(2000);
    expect(green.totalTokens).toBe(12000);
    expect(green.avgTokensPerCall).toBe(1200);
  });

  it("keeps an alias's numbers on the alias's own row, and never counts a model's own spelling as its predecessor (D7)", () => {
    // gemini-flash-latest is an ALIAS of the Hydrogen catalog row, not one of its own ids.  Before
    // D7 its calls and trades were shown as Hydrogen's own; now they stay on the alias's own row,
    // which carries no estimate (a newer model is never an estimate for an older one).
    const lots = Array.from({ length: 10 }, () => ({
      entryModel: "gemini-flash-latest",
      reviewedByModel: null,
      pnl: 10,
      returnPct: 1
    }));
    const stats = aggregateModelStats({
      usageRows: [
        {
          model: "gemini-flash-latest",
          context: "strategy",
          calls: 2,
          costUsd: 0.02,
          promptTokens: 200,
          completionTokens: 40,
          totalTokens: 240
        },
        // Hydrogen's own wire id, recorded under a routing spelling: Hydrogen's own call.
        { model: "~google/gemini-4-hydrogen", context: "strategy", calls: 1, costUsd: 0.01 }
      ],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: lots,
      models: ["gemini-4-hydrogen"]
    });
    const alias = statFor(stats, "gemini-flash-latest", "green");
    expect(alias.closedTrades).toBe(10);
    expect(alias.liveCalls).toBe(2);
    expect(alias.isInherited).toBe(false);
    const hydrogen = statFor(stats, "gemini-4-hydrogen", "green");
    expect(hydrogen.closedTrades).toBe(0);
    expect(hydrogen.liveCalls).toBe(1);
    expect(hydrogen.perfInheritedFrom).toBeNull();
    expect(hydrogen.costInheritedFrom).toBeNull();
  });

  it("excludes missing token telemetry from avgTokensPerCall denominator", () => {
    const stats = aggregateModelStats({
      usageRows: [
        {
          model: "gpt-5.4-mini",
          context: "strategy",
          calls: 5,
          costUsd: 0.05,
          // 3 of 5 calls reported tokens
          callsWithTokens: 3,
          promptTokens: 3000,
          completionTokens: 600,
          totalTokens: 3600
        }
      ],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: []
    });
    const green = statFor(stats, "gpt-5.4-mini", "green");
    expect(green.liveCalls).toBe(5);
    expect(green.callsWithTokens).toBe(3);
    expect(green.avgTokensPerCall).toBe(1200); // 3600/3, not 3600/5
  });
});

describe("aggregateModelStats — same-class predecessor estimates (ST-4589)", () => {
  const usage = (model: string, calls: number, costUsd: number, context = "strategy") => ({
    model,
    context,
    calls,
    costUsd,
    promptTokens: calls * 1000,
    completionTokens: calls * 200,
    totalTokens: calls * 1200
  });

  it("keeps the model's own n and sums strictly own; the predecessor figure is a separate estimate", () => {
    // gpt-5.6-sol lists gpt-5.5 (same class chain, not in the catalog) as a predecessor.
    const stats = aggregateModelStats({
      usageRows: [usage("gpt-5.5", 10, 1.0), usage("gpt-5.6-sol", 2, 0.4)],
      latencyEvents: [
        { payload: { step: "bull", model: "gpt-5.5", durationMs: 4000, ok: true } },
        { payload: { step: "bull", model: "gpt-5.5", durationMs: 4200, ok: true } },
        { payload: { step: "bull", model: "gpt-5.5", durationMs: 4400, ok: true } }
      ],
      benchmarkSummaries: NO_BENCH,
      closedLots: [],
      models: ["gpt-5.6-sol"]
    });
    const sol = statFor(stats, "gpt-5.6-sol", "green");
    expect(sol.liveCalls).toBe(2);
    expect(sol.totalCostUsd).toBeCloseTo(0.4, 6);
    expect(sol.avgCostUsd).toBeCloseTo(0.2, 6);
    expect(sol.totalTokens).toBe(2400);
    expect(sol.latencySamples).toBe(0);
    expect(sol.p50LatencyMs).toBeNull();
    // The estimate is carried separately and labelled with its own n.
    expect(sol.isInherited).toBe(true);
    expect(sol.inheritedFrom).toBe("gpt-5.5");
    expect(sol.costInheritedFrom).toBe("gpt-5.5");
    expect(sol.inheritedCalls).toBe(10);
    expect(sol.inheritedCostPerCall).toBeCloseTo(0.1, 6);
    expect(sol.inheritedAvgTokensPerCall).toBe(1200);
    expect(sol.inheritedPromptTokensPerCall).toBe(1000);
    expect(sol.inheritedCompletionTokensPerCall).toBe(200);
    expect(sol.latencyInheritedFrom).toBe("gpt-5.5");
    expect(sol.inheritedP50LatencyMs).toBe(4200);
    expect(sol.inheritedLatencySamples).toBe(3);
  });

  it("does not estimate once the model has enough own live calls", () => {
    const stats = aggregateModelStats({
      usageRows: [usage("gpt-5.5", 10, 1.0), usage("gpt-5.6-sol", 5, 1.5)],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: [],
      models: ["gpt-5.6-sol"]
    });
    const sol = statFor(stats, "gpt-5.6-sol", "green");
    expect(sol.liveCalls).toBe(5);
    expect(sol.costInheritedFrom).toBeNull();
    expect(sol.inheritedCalls).toBe(0);
    expect(sol.inheritedCostPerCall).toBeNull();
  });

  it("keeps realized performance and veto efficacy own-only, exposing the predecessor's as a labelled estimate", () => {
    const stats = aggregateModelStats({
      usageRows: [],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: [
        ...Array.from({ length: 25 }, () => ({ entryModel: "gpt-5.5", reviewedByModel: null, pnl: 100, returnPct: 5 })),
        { entryModel: "gpt-5.6-sol", reviewedByModel: null, pnl: 50, returnPct: 2 }
      ],
      reviewerPerfByModel: [
        { model: "gpt-5.5", maturedVetoes: 35, vetoValueAddRate: 70, survivorRiskHitRate: 30, avgReturnPct: -4.5 },
        { model: "gpt-5.6-sol", maturedVetoes: 4, vetoValueAddRate: 50, survivorRiskHitRate: 50, avgReturnPct: 0 }
      ],
      models: ["gpt-5.6-sol"]
    });
    const green = statFor(stats, "gpt-5.6-sol", "green");
    expect(green.closedTrades).toBe(1);
    expect(green.perf?.closedTrades).toBe(1);
    expect(green.perfInheritedFrom).toBe("gpt-5.5");
    expect(green.inheritedClosedTrades).toBe(25);
    expect(green.inheritedPerf).toMatchObject({ closedTrades: 25, winRate: 100, avgPnlPct: 5 });

    const red = statFor(stats, "gpt-5.6-sol", "red");
    expect(red.reviewerPerf?.maturedVetoes).toBe(4);
    expect(red.vetoInheritedFrom).toBe("gpt-5.5");
    expect(red.inheritedReviewerPerf).toMatchObject({ maturedVetoes: 35, vetoValueAddRate: 70, avgReturnPct: -4.5 });
  });

  it("never rolls terra into sol or astra (terra is its own class)", () => {
    const stats = aggregateModelStats({
      usageRows: [usage("gpt-5.6-terra", 20, 2.0), usage("gpt-5.6-terra", 6, 0.6, "red-team")],
      latencyEvents: [{ payload: { step: "bull", model: "gpt-5.6-terra", durationMs: 3000, ok: true } }],
      benchmarkSummaries: NO_BENCH,
      closedLots: Array.from({ length: 30 }, () => ({ entryModel: "gpt-5.6-terra", reviewedByModel: "gpt-5.6-terra", pnl: 10, returnPct: 3 })),
      reviewerPerfByModel: [{ model: "gpt-5.6-terra", maturedVetoes: 40, vetoValueAddRate: 60, survivorRiskHitRate: 40, avgReturnPct: -2 }],
      models: ["gpt-5.6-terra", "gpt-5.6-sol", "gpt-6-astra", "gpt-6-astra-pro", "gpt-5.6-luna"]
    });
    for (const model of ["gpt-5.6-sol", "gpt-6-astra", "gpt-6-astra-pro", "gpt-5.6-luna"]) {
      for (const role of ["green", "red"] as const) {
        const row = statFor(stats, model, role);
        expect(row.liveCalls, `${role} ${model}`).toBe(0);
        expect(row.closedTrades, `${role} ${model}`).toBe(0);
        expect(row.costInheritedFrom, `${role} ${model}`).toBeNull();
        expect(row.perfInheritedFrom, `${role} ${model}`).toBeNull();
        expect(row.vetoInheritedFrom, `${role} ${model}`).toBeNull();
        expect(row.inheritedFrom, `${role} ${model}`).toBeNull();
      }
    }
    // Terra itself keeps its own numbers.
    expect(statFor(stats, "gpt-5.6-terra", "green").liveCalls).toBe(20);
  });

  it("astra-pro estimates from astra's OWN numbers; astra (no predecessors) never inherits", () => {
    const stats = aggregateModelStats({
      usageRows: [usage("gpt-6-astra", 8, 0.8)],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: [],
      models: ["gpt-6-astra", "gpt-6-astra-pro"]
    });
    const astra = statFor(stats, "gpt-6-astra", "green");
    expect(astra.liveCalls).toBe(8);
    expect(astra.isInherited).toBe(false);
    const pro = statFor(stats, "gpt-6-astra-pro", "green");
    expect(pro.liveCalls).toBe(0);
    expect(pro.avgCostUsd).toBeNull();
    expect(pro.costInheritedFrom).toBe("gpt-6-astra");
    expect(pro.inheritedCalls).toBe(8);
    expect(pro.inheritedCostPerCall).toBeCloseTo(0.1, 6);
  });

  it("keeps Llama ids as their own rows and never uses them as an estimate (D7: nothing is dropped for its family)", () => {
    // Before D7 every id containing "llama" was dropped from the table, while the class view showed
    // the Llama class with those same calls.
    const stats = aggregateModelStats({
      usageRows: [usage("llama-4-scout", 9, 0.9), usage("meta-llama/llama-3.3-70b-instruct", 3, 0.3)],
      latencyEvents: [{ payload: { step: "bull", model: "llama-4-maverick", durationMs: 1000, ok: true } }],
      benchmarkSummaries: [{ model: "llama-4-scout", role: "green", benchmarkCostUsd: 0.01 }],
      closedLots: [{ entryModel: "llama-4-maverick", reviewedByModel: null, pnl: 1, returnPct: 1 }],
      models: ["muse-spark-1.3", "muse-glimmer-30b"]
    });
    expect(statFor(stats, "llama-4-scout", "green")).toMatchObject({ liveCalls: 9, benchmarkCostUsd: 0.01, modelClass: "meta-llama" });
    expect(statFor(stats, "llama-3.3-70b-instruct", "green").liveCalls).toBe(3);
    expect(statFor(stats, "llama-4-maverick", "green")).toMatchObject({ latencySamples: 1, closedTrades: 1 });
    for (const model of ["muse-spark-1.3", "muse-glimmer-30b"]) {
      expect(statFor(stats, model, "green").isInherited, model).toBe(false);
    }
  });

  it("labels each row with its model class", () => {
    const stats = aggregateModelStats({
      usageRows: [],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: [],
      models: ["gpt-6-astra", "claude-opus-latest", "muse-spark-1.3", "gpt-5.6-terra", "some-unknown-model-7b"]
    });
    // ST-4692: class labels come from MODEL_CLASS_LABELS (family names, e.g. "GPT Astra").
    expect(statFor(stats, "gpt-6-astra", "green")).toMatchObject({ modelClass: "openai-astra", modelClassLabel: "GPT Astra" });
    expect(statFor(stats, "claude-opus-latest", "green")).toMatchObject({ modelClass: "anthropic-opus", modelClassLabel: "Claude Opus" });
    expect(statFor(stats, "muse-spark-1.3", "green")).toMatchObject({ modelClass: "meta-spark", modelClassLabel: "Muse Spark" });
    // ST-4692: the class comes from the registry, so a historical id that has no catalog row is
    // still labelled with its class; only an id no rule can place has none.
    expect(statFor(stats, "gpt-5.6-terra", "green")).toMatchObject({ modelClass: "openai-terra", modelClassLabel: "GPT Terra" });
    expect(statFor(stats, "some-unknown-model-7b", "green")).toMatchObject({ modelClass: null, modelClassLabel: null });
  });
});

describe("ST-4692: late spend, raw ids, and the usage / audit latency cutover", () => {
  it("costs late replies to the seat without counting them as live calls", () => {
    expect(lateRoleForUsageContext("strategy-late")).toBe("green");
    expect(lateRoleForUsageContext("red-team-late")).toBe("red");
    expect(lateRoleForUsageContext("strategy")).toBeNull();
    // The live mapping is unchanged: a late context is never a live role.
    expect(roleForUsageContext("strategy-late")).toBeNull();
    expect(roleForUsageContext("red-team-late")).toBeNull();

    const stats = aggregateModelStats({
      usageRows: [
        { model: "gpt-6-sol", context: "strategy", calls: 4, costUsd: 0.4 },
        { model: "gpt-6-sol", context: "strategy-late", calls: 2, costUsd: 0.6 },
        { model: "gpt-6-sol", context: "red-team-late", calls: 1, costUsd: 0.05 }
      ],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: []
    });
    const green = statFor(stats, "gpt-6-sol", "green");
    expect(green.liveCalls).toBe(4);
    expect(green.avgCostUsd).toBeCloseTo(0.1, 6);
    expect(green.lateCalls).toBe(2);
    expect(green.lateCostUsd).toBeCloseTo(0.6, 6);
    expect(green.totalCostUsd).toBeCloseTo(1.0, 6);

    // Late-only: no live calls, no cost per call, but the money is still reported.
    const red = statFor(stats, "gpt-6-sol", "red");
    expect(red.liveCalls).toBe(0);
    expect(red.avgCostUsd).toBeNull();
    expect(red.lateCalls).toBe(1);
    expect(red.totalCostUsd).toBeCloseTo(0.05, 6);
    expect(statFor(stats, "gpt-6-sol", "strategist")).toMatchObject({ lateCalls: 0, lateCostUsd: 0, totalCostUsd: null });
  });

  it("lists the raw requested and served ids behind a per-model row with their call counts", () => {
    const stats = aggregateModelStats({
      usageRows: [
        { model: "gemini-pro-latest", servedModel: "gemini-3.1-pro-preview-0925", context: "strategy", calls: 12, costUsd: 0.12 },
        { model: "google/gemini-3.1-pro-preview", servedModel: null, context: "strategy", calls: 18, costUsd: 0.18 },
        { model: "gemini-pro-latest", servedModel: "gemini-4-neon-1101", context: "strategy", calls: 5, costUsd: 0.05 },
        { model: "gemini-pro-latest", context: "red-team", calls: 3, costUsd: 0.03 }
      ],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: []
    });
    // D7: gemini-pro-latest and gemini-3.1-pro-preview are two earlier models, each its own row;
    // neither is Neon's (both used to fold into the gemini-4-neon row).
    const alias = statFor(stats, "gemini-pro-latest", "green");
    expect(alias.liveCalls).toBe(17);
    expect(alias.sourceSlugs).toEqual([
      { slug: "gemini-pro-latest", calls: 17, kind: "requested" },
      { slug: "gemini-3.1-pro-preview-0925", calls: 12, kind: "served" },
      { slug: "gemini-4-neon-1101", calls: 5, kind: "served" }
    ]);
    expect(statFor(stats, "gemini-3.1-pro-preview", "green").sourceSlugs).toEqual([
      { slug: "google/gemini-3.1-pro-preview", calls: 18, kind: "requested" }
    ]);
    // Per seat: the Red row lists only the ids its own calls used.
    expect(statFor(stats, "gemini-pro-latest", "red").sourceSlugs).toEqual([{ slug: "gemini-pro-latest", calls: 3, kind: "requested" }]);
    expect(statFor(stats, "gemini-pro-latest", "strategist").sourceSlugs).toEqual([]);
    expect(stats.some((s) => s.model === "gemini-4-neon")).toBe(false);
  });

  it("maps the Red Team's current latency step ('red') to the Red role", () => {
    expect(roleForLatencyStep("red")).toBe("red");
    const stats = aggregateModelStats({
      usageRows: [],
      latencyEvents: [
        { payload: { step: "red", model: "mistral-medium-latest", durationMs: 4000, ok: true } },
        { payload: { step: "red", model: "mistral-medium-latest", durationMs: 6000, ok: true } },
        { payload: { step: "bear", model: "mistral-medium-latest", durationMs: 8000, ok: true } }
      ],
      benchmarkSummaries: NO_BENCH,
      closedLots: []
    });
    const red = statFor(stats, "mistral-medium-latest", "red");
    expect(red.latencySamples).toBe(3);
    expect(red.p50LatencyMs).toBe(6000);
  });

  it("takes successes from usage rows from the cutover on, from the audit before it, and failures always from the audit", () => {
    const usageLatencyRows = [
      { model: "gpt-6-sol", context: "strategy", latencyMs: 9000, createdAt: "2026-11-20T10:00:00.000Z" },
      { model: "gpt-6-sol", context: "strategy", latencyMs: 11000, createdAt: "2026-11-21T10:00:00.000Z" }
    ];
    const latencyEvents = [
      // Before the Green cutover: the audit is the only record of this success.
      { createdAt: "2026-11-10T10:00:00.000Z", payload: { step: "bull", model: "gpt-6-sol", durationMs: 5000, ok: true } },
      // After the cutover: the SAME calls the usage rows timed, so they must not count again.
      { createdAt: "2026-11-20T10:00:01.000Z", payload: { step: "bull", model: "gpt-6-sol", durationMs: 9100, ok: true } },
      { createdAt: "2026-11-21T10:00:01.000Z", payload: { step: "bull", model: "gpt-6-sol", durationMs: 11100, ok: true } },
      // A failure writes no usage row: always from the audit, before or after the cutover.
      { createdAt: "2026-11-22T10:00:00.000Z", payload: { step: "bull", model: "gpt-6-sol", durationMs: 300, ok: false } },
      // Red has no usage latency at all, so its audit successes stand.
      { createdAt: "2026-11-21T10:00:00.000Z", payload: { step: "red", model: "gpt-6-sol", durationMs: 7000, ok: true } }
    ];
    const cutover = { green: "2026-11-20T10:00:00.000Z", red: null };

    const samples = resolveLatencySamples({ latencyEvents, usageLatencyRows, cutover });
    const green = samples.filter((sample) => sample.role === "green");
    expect(green.filter((sample) => sample.ok).map((sample) => [sample.source, sample.durationMs])).toEqual([
      ["audit", 5000],
      ["usage", 9000],
      ["usage", 11000]
    ]);
    expect(green.filter((sample) => !sample.ok)).toHaveLength(1);
    expect(samples.filter((sample) => sample.role === "red")).toEqual([
      { model: "gpt-6-sol", role: "red", durationMs: 7000, ok: true, at: "2026-11-21T10:00:00.000Z", source: "audit" }
    ]);
    // A window drops what is older than it, from either source.
    expect(resolveLatencySamples({ latencyEvents, usageLatencyRows, cutover, sinceIso: "2026-11-21T00:00:00.000Z" }).filter((s) => s.ok && s.role === "green")).toHaveLength(1);
    // Without an explicit cutover it is derived from the usage rows given.
    expect(resolveLatencySamples({ latencyEvents, usageLatencyRows }).filter((s) => s.ok && s.role === "green")).toHaveLength(3);

    const stats = aggregateModelStats({
      usageRows: [],
      latencyEvents,
      usageLatencyRows,
      latencyCutover: cutover,
      benchmarkSummaries: NO_BENCH,
      closedLots: []
    });
    const row = statFor(stats, "gpt-6-sol", "green");
    expect(row.latencySamples).toBe(3);
    expect(row.p50LatencyMs).toBe(9000);
    expect(medianMs([5000, 9000, 11000])).toBe(9000);
    expect(percentileMs([5000, 9000, 11000, 20000, 30000, 40000, 50000, 60000, 70000, 80000], 0.9)).toBe(70000);
    expect(percentileMs([], 0.9)).toBeNull();
  });

  it("windows closed lots by exit date and reviewer veto value-add by when the veto was issued", () => {
    const lots = [
      { entryModel: "gpt-6-sol", pnl: 10, returnPct: 1, exitAt: "2026-11-25T15:00:00.000Z" },
      { entryModel: "gpt-6-sol", pnl: -5, returnPct: -1, exitAt: "2026-09-01T15:00:00.000Z" },
      // No exit time: it cannot be placed in a window, so a bounded view leaves it out.
      { entryModel: "gpt-6-sol", pnl: 3, returnPct: 0.5 }
    ];
    expect(closedLotsSince(lots, undefined)).toHaveLength(3);
    expect(closedLotsSince(lots, "2026-11-01T00:00:00.000Z")).toEqual([lots[0]]);

    const records = [
      { runId: "run-a", symbol: "NVDA", model: "mistral-medium-latest", returnPct: -4 },
      { runId: "run-b", symbol: "AMD", model: "mistralai/mistral-medium-3-5", returnPct: 2 },
      { runId: "run-c", symbol: "TSLA", model: "mistral-medium-latest", returnPct: -1 },
      { runId: "run-d", symbol: "MSFT", model: undefined, returnPct: 3 },
      // No audit date for this veto: never guessed into a window.
      { runId: "run-e", symbol: "AAPL", model: "mistral-medium-latest", returnPct: -9 }
    ];
    const vetoAt = new Map([
      ["run-a:NVDA", "2026-11-20T10:00:00.000Z"],
      ["run-b:AMD", "2026-11-21T10:00:00.000Z"],
      ["run-c:TSLA", "2026-08-01T10:00:00.000Z"],
      ["run-d:MSFT", "2026-11-22T10:00:00.000Z"]
    ]);
    const windowed = reviewerPerfByModelSince(records, vetoAt, "2026-11-01T00:00:00.000Z");
    expect(windowed).toEqual([
      // Two spellings of one model land on one row; the August veto is outside the window.
      { model: "mistral-medium-latest", maturedVetoes: 2, vetoValueAddRate: 50, survivorRiskHitRate: 50, avgReturnPct: -1 },
      { model: "unattributed", maturedVetoes: 1, vetoValueAddRate: 0, survivorRiskHitRate: 100, avgReturnPct: 3 }
    ]);
    const stats = aggregateModelStats({
      usageRows: [],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: closedLotsSince(lots, "2026-11-01T00:00:00.000Z"),
      reviewerPerfByModel: windowed
    });
    expect(statFor(stats, "gpt-6-sol", "green").closedTrades).toBe(1);
    expect(statFor(stats, "mistral-medium-latest", "red").reviewerPerf?.maturedVetoes).toBe(2);
    // All Time: no date needed, every record counts (the scorecard's own byModel would fold ids).
    expect(reviewerPerfByModelSince(records, new Map(), undefined).find((row) => row.model === "mistral-medium-latest")).toMatchObject({ maturedVetoes: 4 });
  });
});

describe("ST-4692 review: own ids, uncosted calls, failed replies and timed-out attempts", () => {
  it("shows an offered model with no calls of its own as such, with a labelled estimate from its predecessor's own row (D7)", () => {
    const stats = aggregateModelStats({
      usageRows: [
        { model: "gemini-3.5-flash", context: "strategy", calls: 70, costUsd: 0.7 },
        { model: "~google/gemini-flash-latest", context: "strategy", calls: 27, costUsd: 0.27 }
      ],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: [],
      models: ["gemini-4-hydrogen"]
    });
    const hydrogen = statFor(stats, "gemini-4-hydrogen", "green");
    expect(hydrogen.liveCalls).toBe(0);
    expect(hydrogen.avgCostUsd).toBeNull();
    expect(hydrogen.costInheritedFrom).toBe("gemini-3.5-flash");
    expect(hydrogen.inheritedCalls).toBe(70);
    expect(statFor(stats, "gemini-3.5-flash", "green")).toMatchObject({ liveCalls: 70, isInherited: false });
    expect(statFor(stats, "gemini-flash-latest", "green")).toMatchObject({ liveCalls: 27, isInherited: false });
  });

  it("states the n behind each estimate: costed calls for the cost, calls with tokens for the tokens (cs-v6)", () => {
    const stats = aggregateModelStats({
      usageRows: [
        // 70 live calls: 20 with no cost on record (D9), 40 that reported token usage.
        { model: "gemini-3.5-flash", context: "strategy", calls: 70, costUsd: 0.5, uncostedCalls: 20, totalTokens: 40_000, callsWithTokens: 40 }
      ],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: [],
      models: ["gemini-4-hydrogen"]
    });
    const hydrogen = statFor(stats, "gemini-4-hydrogen", "green");
    expect(hydrogen.costInheritedFrom).toBe("gemini-3.5-flash");
    // The $0.01 average is over the 50 costed calls, so the chip must cite 50, not 70.
    expect(hydrogen.inheritedCostPerCall).toBeCloseTo(0.01, 6);
    expect(hydrogen.inheritedCalls).toBe(50);
    expect(hydrogen.inheritedAvgTokensPerCall).toBe(1_000);
    expect(hydrogen.inheritedTokenCalls).toBe(40);
  });

  it("leaves calls with no recorded cost out of cost per call, and shows no cost when none has one (D9)", () => {
    const stats = aggregateModelStats({
      usageRows: [
        // 7 calls with a cost ($2.38) and 6 recorded without one: $0.34 per call, never $0.18.
        { model: "gpt-6-astra", context: "red-team", calls: 13, costUsd: 2.38, uncostedCalls: 6 },
        // A Code CLI model: every call uncosted.
        { model: "muse-wonder-1.0-contributor", context: "strategy", calls: 4, costUsd: 0, uncostedCalls: 4 }
      ],
      latencyEvents: [],
      benchmarkSummaries: NO_BENCH,
      closedLots: []
    });
    const astra = statFor(stats, "gpt-6-astra", "red");
    expect(astra.liveCalls).toBe(13);
    expect(astra.uncostedCalls).toBe(6);
    expect(astra.avgCostUsd).toBeCloseTo(0.34, 6);
    const wonder = statFor(stats, "muse-wonder-1.0-contributor", "green");
    expect(wonder.liveCalls).toBe(4);
    expect(wonder.uncostedCalls).toBe(4);
    expect(wonder.avgCostUsd).toBeNull();
  });

  it("counts a reply with no usable content as a failed attempt, never a live call, while its cost stays in the spend (D8)", () => {
    const stats = aggregateModelStats({
      usageRows: [
        { model: "deepseek/deepseek-v4-flash-0731", context: "strategy", calls: 1, costUsd: 0.01 },
        { model: "deepseek/deepseek-v4-flash-0731", context: "strategy", calls: 6, costUsd: 0.06, failed: true }
      ],
      latencyEvents: [],
      usageLatencyRows: [
        { model: "deepseek/deepseek-v4-flash-0731", context: "strategy", latencyMs: 4000, createdAt: "2026-11-20T10:00:00.000Z" },
        { model: "deepseek/deepseek-v4-flash-0731", context: "strategy", latencyMs: 3000, createdAt: "2026-11-20T11:00:00.000Z", ok: false }
      ],
      benchmarkSummaries: NO_BENCH,
      closedLots: []
    });
    const row = statFor(stats, "deepseek-v4-flash-0731", "green");
    expect(row.liveCalls).toBe(1);
    expect(row.avgCostUsd).toBeCloseTo(0.01, 6);
    expect(row.failedCalls).toBe(6);
    expect(row.failedCostUsd).toBeCloseTo(0.06, 6);
    expect(row.totalCostUsd).toBeCloseTo(0.07, 6);
    // The failed reply is not a response-time sample.
    expect(row.latencySamples).toBe(1);
    const failures = resolveLatencySamples({
      latencyEvents: [],
      usageLatencyRows: [{ model: "x-model", context: "red-team", latencyMs: 0, createdAt: "2026-11-20T11:00:00.000Z", ok: false }]
    });
    expect(failures).toEqual([{ model: "x-model", role: "red", durationMs: 0, ok: false, at: "2026-11-20T11:00:00.000Z", source: "usage" }]);
  });

  it("treats a reply after the soft timeout as a timed-out attempt on both sides of the cutover (class-stats-3)", () => {
    const cutover = { green: "2026-11-20T10:00:00.000Z", red: null };
    const late = (at: string) => ({ createdAt: at, payload: { step: "bull", model: "kimi-latest", durationMs: 75_000, ok: true, late: true } });
    for (const at of ["2026-11-10T10:00:00.000Z", "2026-11-25T10:00:00.000Z"]) {
      const samples = resolveLatencySamples({ latencyEvents: [late(at)], cutover });
      expect(samples, at).toEqual([{ model: "kimi-latest", role: "green", durationMs: 75_000, ok: false, at, source: "audit", late: true }]);
    }
    const stats = aggregateModelStats({ usageRows: [], latencyEvents: [late("2026-11-10T10:00:00.000Z")], benchmarkSummaries: NO_BENCH, closedLots: [], models: ["kimi-latest"] });
    expect(statFor(stats, "kimi-latest", "green")).toMatchObject({ latencySamples: 0, p50LatencyMs: null });
  });

  it("pairs the audit of the call that defines the cutover with its usage row, so it is one sample (class-stats-8)", () => {
    // The audit is written when the fetch settles, the usage row after the body is read: 5 ms later.
    const usageLatencyRows = [{ model: "gpt-6-sol", context: "strategy", latencyMs: 9000, createdAt: "2026-11-20T10:00:00.005Z" }];
    const latencyEvents = [
      { createdAt: "2026-11-20T10:00:00.000Z", payload: { step: "bull", model: "gpt-6-sol", durationMs: 8990, ok: true } },
      // A genuinely earlier call, well before the first timed one, still stands.
      { createdAt: "2026-11-19T10:00:00.000Z", payload: { step: "bull", model: "gpt-6-sol", durationMs: 5000, ok: true } }
    ];
    const derived = resolveLatencySamples({ latencyEvents, usageLatencyRows }).filter((sample) => sample.ok);
    expect(derived.map((sample) => [sample.source, sample.durationMs])).toEqual([
      ["audit", 5000],
      ["usage", 9000]
    ]);
    const explicit = resolveLatencySamples({
      latencyEvents,
      usageLatencyRows,
      cutover: { green: "2026-11-20T10:00:00.005Z", red: null, greenFirstLatencyMs: 9000, redFirstLatencyMs: null }
    }).filter((sample) => sample.ok);
    expect(explicit).toHaveLength(2);
  });
});
