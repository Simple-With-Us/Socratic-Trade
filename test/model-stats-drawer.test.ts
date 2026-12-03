import { describe, expect, it } from "vitest";
import {
  buildClassFigures,
  classSlugTotals,
  greenDecisionFigures,
  idleClassesNote,
  layoutClassSection,
  sourceSlugsText,
  SYSTEM_RULES_LABEL,
  systemRulesNote,
  UNCLASSIFIED_GROUP_LABEL,
  unattributedNote,
  type ClassFigure
} from "../app/console/components/model-class-stats-view";
import {
  CLASS_VS_MODEL_TIMING_NOTE,
  classVsModelNote,
  costChipTitle,
  deriveRetiredModelIds,
  EARLIER_MODEL_IDS_LABEL,
  greenPerfSource,
  INDIVIDUAL_MODELS_NOTE,
  INITIAL_MODEL_STATS_FETCH_STATE,
  modelRowHasOwnData,
  modelStatsFetchReducer,
  vetoPerfSource,
  visibleModelStats,
  type ModelStatsFetchState
} from "../app/console/components/model-stats-drawer";
import type { ModelStatsResponse } from "../src/lib/model-class-stats";
import { CURATED_LLM_MODEL_IDS } from "../app/ui/llm-model-catalog";
import { aggregateDecisionSideBuckets, aggregateModelClassStats, type ModelClassLedgerRowLike } from "../src/lib/model-class-stats";
import { resolveLatencySamples } from "../src/lib/model-stats";

/** 2026-09-18: the Model Stats drawer only ever iterated CURATED_LLM_MODEL_GROUPS (the CURRENT
 *  curated catalog), so a model that left the catalog — e.g. minimax-m2.7, removed in the same
 *  cleanup that motivated this test — lost its cost/latency/performance history off the screen
 *  entirely, even though the API still returns stats rows for it. deriveRetiredModelIds is the
 *  pure "ids with stats minus ids in the catalog" computation behind the trailing "Retired
 *  Models" group; this file tests it directly rather than rendering the client component. */
describe("deriveRetiredModelIds", () => {
  it("returns nothing when every stats id is still in the catalog", () => {
    expect(deriveRetiredModelIds(["gpt-6-astra", "claude-sonnet-latest"], ["gpt-6-astra", "claude-sonnet-latest", "grok-latest"])).toEqual([]);
  });

  it("returns stats ids that are not in the catalog, sorted", () => {
    const statsModelIds = ["gpt-6-astra", "minimax-m2.7", "gpt-4o-mini", "gemini-flash-latest"];
    const catalogModelIds = ["gpt-6-astra", "gemini-flash-latest", "minimax-m3.1-flash"];
    expect(deriveRetiredModelIds(statsModelIds, catalogModelIds)).toEqual(["gpt-4o-mini", "minimax-m2.7"]);
  });

  it("dedupes a retired id that appears more than once in the stats input", () => {
    expect(deriveRetiredModelIds(["deepseek-r1", "deepseek-r1", "llama-4-scout"], ["deepseek-pro-latest"])).toEqual(["deepseek-r1", "llama-4-scout"]);
  });

  it("is empty when there are no recorded stats at all", () => {
    expect(deriveRetiredModelIds([], CURATED_LLM_MODEL_IDS)).toEqual([]);
  });

  it("derives from the live curated catalog (not a hardcoded removed-model list), so a model still in the catalog never shows as retired", () => {
    for (const id of CURATED_LLM_MODEL_IDS) {
      expect(deriveRetiredModelIds([id], CURATED_LLM_MODEL_IDS)).toEqual([]);
    }
  });
});

/** ST-4692 review (ui-copy-intent-9, -18): the window fetch.  The component only dispatches into
 *  this reducer and renders `visibleModelStats`, so these are the drawer's real transitions. */
describe("model stats window fetch", () => {
  // Typed through its fields (no cast), so a field the response gains or changes is a tsc error here.
  const noManualTrades: ModelStatsResponse["manual"] = {
    proposals: 0,
    filled: 0,
    vetoed: 0,
    halved: 0,
    inferred: 0,
    executedGraded: 0,
    winRate: null,
    avgReturnPct: null,
    alphaGraded: 0,
    avgAlphaPct: null,
    totalPnlUsd: null,
    pnlCount: 0,
    counterfactualGraded: 0,
    counterfactualWinRate: null,
    avgCounterfactualReturnPct: null,
    counterfactualRepeats: 0
  };
  const payload = (sinceDays: number): ModelStatsResponse => ({
    sinceDays,
    benchmark: { runAt: "2026-07-13T00:00:00.000Z", source: "test" },
    stats: [],
    classes: [],
    manual: noManualTrades,
    systemRules: 0,
    unattributed: { green: 0, red: 0 },
    latencySources: { green: { usageSince: null }, red: { usageSince: null } },
    latencyAuditTruncated: false
  });
  const run = (events: Parameters<typeof modelStatsFetchReducer>[1][]): ModelStatsFetchState =>
    events.reduce(modelStatsFetchReducer, INITIAL_MODEL_STATS_FETCH_STATE);

  it("shows the requested window once it loads, and nothing while it loads", () => {
    const loading = run([{ type: "request", days: 0, gen: 1 }]);
    expect(visibleModelStats(loading)).toBeNull();
    const loaded = modelStatsFetchReducer(loading, { type: "success", gen: 1, payload: payload(0) });
    expect(visibleModelStats(loaded)?.sinceDays).toBe(0);
  });

  it("ignores a slow response for a window the user has since left", () => {
    const state = run([
      { type: "request", days: 0, gen: 1 },
      { type: "request", days: 30, gen: 2 },
      { type: "success", gen: 2, payload: payload(30) },
      // The All Time answer arrives last: it must not replace the 30-day figures.
      { type: "success", gen: 1, payload: payload(0) }
    ]);
    expect(state.requestedDays).toBe(30);
    expect(visibleModelStats(state)?.sinceDays).toBe(30);
  });

  it("never leaves another window's figures under the control after a failed switch", () => {
    const state = run([
      { type: "request", days: 0, gen: 1 },
      { type: "success", gen: 1, payload: payload(0) },
      { type: "request", days: 30, gen: 2 },
      { type: "failure", gen: 2, message: "Stats unavailable (500)." }
    ]);
    expect(state.error).toBe("Stats unavailable (500).");
    expect(state.requestedDays).toBe(30);
    expect(visibleModelStats(state)).toBeNull();
    // A failure of an older request does not touch the current one.
    const stale = run([
      { type: "request", days: 0, gen: 1 },
      { type: "request", days: 90, gen: 2 },
      { type: "failure", gen: 1, message: "old" },
      { type: "success", gen: 2, payload: payload(90) }
    ]);
    expect(stale.error).toBeNull();
    expect(visibleModelStats(stale)?.sinceDays).toBe(90);
    // A payload whose window does not match the request is never shown.
    const mismatched = run([
      { type: "request", days: 90, gen: 1 },
      { type: "success", gen: 1, payload: payload(30) }
    ]);
    expect(visibleModelStats(mismatched)).toBeNull();
  });

  it("keeps a window's own figures after a failed refresh of that same window", () => {
    const state = run([
      { type: "request", days: 30, gen: 1 },
      { type: "success", gen: 1, payload: payload(30) },
      { type: "request", days: 30, gen: 2 },
      { type: "failure", gen: 2, message: "Stats unavailable (502)." }
    ]);
    expect(visibleModelStats(state)?.sinceDays).toBe(30);
    expect(state.error).toBe("Stats unavailable (502).");
  });
});

describe("Individual Models copy and the earlier-ids group (D7, ui-copy-intent-5)", () => {
  it("describes a row as one model id's own numbers and points to the earlier-ids group", () => {
    expect(INDIVIDUAL_MODELS_NOTE).toContain("Each row is one model id's own numbers");
    expect(INDIVIDUAL_MODELS_NOTE).toContain("never an earlier model's");
    expect(INDIVIDUAL_MODELS_NOTE).toContain(EARLIER_MODEL_IDS_LABEL);
    expect(INDIVIDUAL_MODELS_NOTE.includes(".  ")).toBe(false);
    expect(EARLIER_MODEL_IDS_LABEL).toBe("Earlier Model Ids");
  });

  it("says how By Class and Individual Models differ for each seat", () => {
    expect(classVsModelNote("green")).toContain("By Class counts decisions by when they were made");
    expect(classVsModelNote("green")).toContain("Individual Models count closed trades by when they closed");
    expect(classVsModelNote("red")).toContain("0% or less");
    expect(classVsModelNote("red")).toContain("a loss below 0%");
    for (const role of ["green", "red"] as const) expect(classVsModelNote(role)).toContain("a class does not add up to the rows below");
  });

  it("lists an earlier id only when it has something of its own in this role", () => {
    const empty = { liveCalls: 0, lateCalls: 0, failedCalls: 0, latencySamples: 0, closedTrades: 0, reviewerPerf: null, benchmarkCostUsd: null, benchmarkColdP50Ms: null };
    expect(modelRowHasOwnData(empty)).toBe(false);
    expect(modelRowHasOwnData(undefined)).toBe(false);
    expect(modelRowHasOwnData({ ...empty, liveCalls: 1 })).toBe(true);
    expect(modelRowHasOwnData({ ...empty, closedTrades: 2 })).toBe(true);
    expect(modelRowHasOwnData({ ...empty, failedCalls: 1 })).toBe(true);
  });
});

describe("performance cells never hide the model's own results behind an estimate (ST-4589 review)", () => {
  const perf = (closedTrades: number) => ({ closedTrades, winRate: 50, avgPnlPct: 1, totalPnlUsd: 10 });
  const veto = (maturedVetoes: number) => ({ maturedVetoes, vetoValueAddRate: 50, survivorRiskHitRate: 50, avgReturnPct: -1 });

  it("green: own figures whenever there is at least one own closed trade, estimate only with none", () => {
    const estimate = { inheritedPerf: perf(25), perfInheritedFrom: "gpt-5.6-sol" };
    expect(greenPerfSource({ closedTrades: 1, perf: perf(1), ...estimate })).toBe("own");
    expect(greenPerfSource({ closedTrades: 19, perf: perf(19), ...estimate })).toBe("own");
    expect(greenPerfSource({ closedTrades: 0, perf: null, ...estimate })).toBe("estimate");
    expect(greenPerfSource({ closedTrades: 0, perf: null, inheritedPerf: null, perfInheritedFrom: null })).toBe("none");
    expect(greenPerfSource(undefined)).toBe("none");
  });

  it("red: own veto figures whenever there is at least one own matured veto, estimate only with none", () => {
    const estimate = { inheritedReviewerPerf: veto(35), vetoInheritedFrom: "gpt-5.6-sol" };
    expect(vetoPerfSource({ reviewerPerf: veto(4), ...estimate })).toBe("own");
    expect(vetoPerfSource({ reviewerPerf: veto(0), ...estimate })).toBe("estimate");
    expect(vetoPerfSource({ reviewerPerf: null, ...estimate })).toBe("estimate");
    expect(vetoPerfSource({ reviewerPerf: null, inheritedReviewerPerf: null, vetoInheritedFrom: null })).toBe("none");
  });
});

/** ST-4692: the "By Class" blocks.  Every figure must say what it is made of (the hover) and
 *  every rate must carry its n; these check the text the tiles render, without rendering. */
describe("class figures: hover breakdown and sample sizes (ST-4692)", () => {
  let seq = 0;
  const decision = (overrides: Partial<ModelClassLedgerRowLike>): ModelClassLedgerRowLike => {
    seq += 1;
    return {
      id: `d${seq}`,
      runId: `run-${seq}`,
      decidedAt: "2026-11-10T15:00:00.000Z",
      symbol: `SYM${seq}`,
      side: "buy",
      greenModel: "gemini-4-neon",
      greenModelCanonical: "gemini-4-neon",
      redModel: "mistral-medium-latest",
      redModelCanonical: "mistral-medium-latest",
      redVerdict: "approve",
      executed: true,
      outcomeBasis: "fill",
      outcomeStatus: "won",
      returnPct: 2,
      alphaPct: 1,
      pnlUsd: 20,
      cfReturn5d: null,
      attribution: "recorded",
      ...overrides
    };
  };
  const ledgerRows = [
    decision({}),
    decision({ outcomeStatus: "lost", returnPct: -1, alphaPct: -1, pnlUsd: -10, redVerdict: "approve-at-half" }),
    decision({ greenModel: "gemini-4-argon", greenModelCanonical: "gemini-4-argon", attribution: "inferred" }),
    decision({ executed: false, outcomeBasis: "counterfactual", outcomeStatus: null, returnPct: null, alphaPct: null, pnlUsd: null, redVerdict: "reject", cfReturn5d: -3 }),
    decision({ runId: "chat:7", greenModel: null, greenModelCanonical: null, redModel: null, redModelCanonical: null, redVerdict: "not-reviewed", attribution: "manual" })
  ];
  const rows = aggregateModelClassStats({
    usageRows: [
      { model: "gemini-pro-latest", servedModel: "gemini-4-neon-1101", context: "strategy", calls: 12, costUsd: 1.2, billedCostUsd: 1.2, estimatedCostUsd: 0, totalTokens: 12_000, callsWithTokens: 12 },
      { model: "google/gemini-3.1-pro-preview", context: "strategy", calls: 18, costUsd: 0.9, billedCostUsd: 0, estimatedCostUsd: 0.9 },
      { model: "gemini-4-argon", context: "strategy", calls: 10, costUsd: 0.5 },
      { model: "gemini-pro-latest", context: "strategy-late", calls: 2, costUsd: 0.4 },
      { model: "mistral-medium-latest", context: "red-team", calls: 5, costUsd: 0.05 }
    ],
    latencySamples: resolveLatencySamples({
      latencyEvents: [
        { payload: { step: "bull", model: "gemini-pro-latest", durationMs: 8000, ok: true } },
        { payload: { step: "bull", model: "gemini-4-argon", durationMs: 12000, ok: true } },
        { payload: { step: "bull", model: "gemini-4-argon", durationMs: 300, ok: false } },
        { payload: { step: "red", model: "mistral-medium-latest", durationMs: 4000, ok: true } }
      ]
    }),
    ledgerRows,
    openRouterLatency: [
      { classId: "google-pro", seat: "green", hour: "2026-11-20 10:00:00", requestCount: 9, p50GenerationMs: 20_000, p90GenerationMs: 40_000, p50LatencyMs: 900, modelPermaslug: "google/gemini-4-neon-20261101" }
    ]
  });
  const green = rows.find((row) => row.classId === "google-pro" && row.role === "green")!;
  const red = rows.find((row) => row.role === "red" && row.decisions > 0)!;
  const byKey = (figures: ClassFigure[], key: string): ClassFigure => {
    const hit = figures.find((figure) => figure.key === key);
    expect(hit, `expected figure ${key}`).toBeDefined();
    return hit!;
  };

  it("breaks the class call count down by each model's own id, with shares (D7)", () => {
    expect(classSlugTotals(green, "requested")).toEqual([
      { slug: "gemini-3.1-pro-preview", calls: 18 },
      { slug: "gemini-pro-latest", calls: 14 },
      { slug: "gemini-4-argon", calls: 10 }
    ]);
    const calls = byKey(buildClassFigures(green), "calls");
    expect(calls.label).toBe("Calls");
    expect(calls.value).toBe("40");
    expect(calls.sub).toBe("+2 late replies");
    const lines = calls.tip.split("\n");
    expect(lines).toContain("Requested as:");
    // 42 = 40 live + 2 late: the shares are of everything recorded under the class.
    expect(lines).toContain("gemini-3.1-pro-preview: 18 calls (43%)");
    expect(lines).toContain("gemini-pro-latest: 14 calls (33%)");
    expect(lines).toContain("gemini-4-argon: 10 calls (24%)");
    expect(lines).toContain("Served as (where recorded):");
    expect(lines).toContain("gemini-4-neon-1101: 12 calls");
    // The members are the models that made the calls; Neon made the proposals, not these calls.
    expect(green.members.map((member) => [member.model, member.calls])).toEqual([
      ["gemini-3.1-pro-preview", 18],
      ["gemini-pro-latest", 12],
      ["gemini-4-argon", 10],
      ["gemini-4-neon", 0]
    ]);
  });

  it("gives every figure of a class with data a tooltip that names its members", () => {
    const figures = buildClassFigures(green);
    expect(figures.map((figure) => figure.key)).toEqual([
      "calls",
      "cost",
      "tokens",
      "latency",
      "openrouter",
      "failure",
      "proposals",
      "win-rate",
      "pnl",
      "counterfactual"
    ]);
    for (const figure of figures) {
      expect(figure.tip.length, figure.key).toBeGreaterThan(0);
      // Labels are Title Case; the tooltip never uses a bare double space as a sentence gap.
      expect(figure.label, figure.key).toMatch(/^[A-Z]/);
      expect(figure.tip.includes(".  "), figure.key).toBe(false);
    }
    // D7: each member's own cost, never folded onto the current model.
    expect(byKey(figures, "cost").tip).toContain("gemini-3.1-pro-preview: $0.90 over 18 calls");
    expect(byKey(figures, "cost").tip).toContain("gemini-pro-latest: $1.60 over 14 calls");
    expect(byKey(figures, "cost").tip).toContain("gemini-4-argon: $0.50 over 10 calls");
    expect(byKey(figures, "latency").tip).toContain("gemini-4-argon: p50 12.0s (n=1)");
    expect(byKey(figures, "failure").tip).toContain("gemini-4-argon: 1 of 2 attempts");
    expect(byKey(figures, "proposals").tip).toContain("gemini-4-neon: 3 proposals (2 filled, 1 vetoed, 1 halved)");
    expect(byKey(figures, "proposals").tip).toContain("1 proposal was matched to the model from the run's usage records");
    expect(byKey(figures, "win-rate").tip).toContain("gemini-4-neon: 50% (n=2)");
    expect(byKey(figures, "win-rate").tip).toContain("gemini-4-argon: 100% (n=1)");
    expect(byKey(figures, "pnl").tip).toContain("gemini-4-neon: +$10.00 (n=2)");
    // OpenRouter's figure is labelled as its own measurement and lists the dated versions.
    const openRouter = byKey(figures, "openrouter");
    expect(openRouter.label).toBe("Generation Time (OpenRouter)");
    expect(openRouter.tip).toContain("google/gemini-4-neon-20261101: 9 requests");
    expect(openRouter.tip).toContain("not comparable to Response Time (Ours)");
    expect(byKey(figures, "latency").label).toBe("Response Time (Ours)");
  });

  it("never shows a rate or an average without the sample size behind it", () => {
    const greenFigures = buildClassFigures(green);
    expect(byKey(greenFigures, "win-rate")).toMatchObject({ value: "67%", sub: "n=3 · avg +1.00%", tier: "thin" });
    expect(byKey(greenFigures, "win-rate").tip).toContain("Early read: only 3 graded trades behind it.");
    expect(byKey(greenFigures, "counterfactual")).toMatchObject({ value: "0% would have won", sub: "n=1 · avg -3.00%" });
    expect(byKey(greenFigures, "cost").sub).toBe("$3.00 total · n=40");
    expect(byKey(greenFigures, "latency").sub).toBe("p50 · n=2");
    expect(byKey(greenFigures, "failure")).toMatchObject({ value: "33.3%", sub: "1 of 3" });

    const redFigures = buildClassFigures(red);
    expect(redFigures.map((figure) => figure.key)).toEqual(["calls", "cost", "tokens", "latency", "failure", "reviews", "veto-right", "half-saved", "approved-win"]);
    expect(byKey(redFigures, "reviews")).toMatchObject({ value: "4", sub: "2 approved · 1 half · 1 rejected" });
    expect(byKey(redFigures, "veto-right")).toMatchObject({ value: "100%", sub: "n=1 · avg -3.00%", tier: "thin" });
    expect(byKey(redFigures, "half-saved")).toMatchObject({ value: "100%", sub: "n=1 · avg -1.00%" });
    expect(byKey(redFigures, "approved-win")).toMatchObject({ value: "100%", sub: "n=2 · avg +2.00%" });
    for (const figure of [...greenFigures, ...redFigures]) {
      if (/%/.test(figure.value)) expect(figure.sub ?? "", `${figure.key} shows a rate`).toMatch(/n=\d|\d+ of \d+/);
    }
  });

  it("shows a dash, not a zero, for a figure with nothing behind it", () => {
    const idle = rows.find((row) => row.classId === "google-flash" && row.role === "green")!;
    for (const figure of buildClassFigures(idle)) {
      if (figure.key === "calls" || figure.key === "proposals") {
        expect(figure.value, figure.key).toBe("0");
      } else {
        expect(figure.value, figure.key).toBe("—");
        expect(figure.sub, figure.key).toBeUndefined();
      }
      expect(figure.tier, figure.key).toBe("none");
    }
  });

  it("renders the Manual bucket with the same Green figures and no member lines", () => {
    const manual = aggregateDecisionSideBuckets({ ledgerRows }).manual;
    expect(manual.proposals).toBe(1);
    const figures = greenDecisionFigures(manual, []);
    expect(byKey(figures, "proposals").value).toBe("1");
    expect(byKey(figures, "win-rate")).toMatchObject({ value: "100%", sub: "n=1 · avg +2.00%" });
    expect(byKey(figures, "win-rate").tip.split("\n")).toHaveLength(1);
  });

  it("shows rule-written proposals on their own App Rules line, apart from the missing-model gap", () => {
    const withRules = [
      ...ledgerRows,
      // Two protective exits the app's own rules wrote, and one proposal whose model was never recorded.
      decision({ side: "sell", greenModel: null, greenModelCanonical: null, redModel: null, redModelCanonical: null, redVerdict: "not-reviewed", attribution: "system" }),
      decision({ side: "sell", greenModel: null, greenModelCanonical: null, redModel: null, redModelCanonical: null, redVerdict: "not-reviewed", attribution: "system" }),
      decision({ greenModel: null, greenModelCanonical: null, attribution: "unknown" })
    ];
    const buckets = aggregateDecisionSideBuckets({ ledgerRows: withRules });
    expect(buckets.systemRules).toBe(2);
    expect(buckets.unattributed.green).toBe(1);

    // Title Case label, like the Manual Trades heading it sits beside.
    expect(SYSTEM_RULES_LABEL).toBe("App Rules (No Model)");
    const note = systemRulesNote(buckets.systemRules);
    expect(note).toBe(
      "2 proposals in this window were written by the app's own rules: protective exits, funding sells and synthetic stops.  No model proposed them, so they are in no class and no model row."
    );
    expect(systemRulesNote(1)).toBe(
      "1 proposal in this window was written by the app's own rules: protective exits, funding sells and synthetic stops.  No model proposed it, so it is in no class and no model row."
    );
    // The gap line counts only the proposal a model made and nobody recorded.
    expect(unattributedNote(buckets.unattributed.green, "green")).toBe("1 proposal in this window has no recorded model and is in no row above.");
    expect(unattributedNote(3, "red")).toBe("3 reviews in this window have no recorded model and are in no row above.");
    // Neither sentence calls a rule-written trade a model or an unknown one.
    expect(note).not.toMatch(/unknown|no recorded model/i);
  });

  it("says what is and is not graded (D10)", () => {
    const figures = buildClassFigures(green);
    const counterfactual = byKey(figures, "counterfactual").tip;
    expect(counterfactual).toContain("vetoed, blocked or refused by the broker");
    // ST-4692 review (ledger handoff 1): an idea blocked or vetoed in its run carries that run's
    // hindsight on the ledger even when it later expired, so it IS in this n; one that simply
    // expired, was withdrawn or was never placed is not.
    expect(counterfactual).toContain(
      "An idea that was blocked or vetoed in its run is scored here even if it later expired, was withdrawn or was never placed."
    );
    expect(counterfactual).toContain("Openings that simply expired, were withdrawn or were never placed are not graded.");
    expect(counterfactual).not.toContain("Openings that expired, were withdrawn or were never placed are not graded yet.");
    expect(counterfactual).not.toContain("never placed, scored");
    expect(counterfactual.includes(".  ")).toBe(false);
    expect(byKey(figures, "win-rate").tip).toContain("An executed exit (a sell or a cover) is not graded: it shows as an exit filled, not as a result.");
    expect(byKey(buildClassFigures(red), "half-saved").tip).toContain("Average return of all graded half-size positions");
  });

  it("says a partly filled order still working counts as filled, never as not traded (ledger handoff 2)", () => {
    const proposals = byKey(buildClassFigures(green), "proposals").tip;
    expect(proposals).toContain("Filled counts openings and exits (sells and covers) that executed.");
    expect(proposals).toContain("An order that is partly filled and still working counts as filled once its fill is recorded.");
    expect(proposals.includes(".  ")).toBe(false);
  });

  it("shows executed exits as filled, never as graded or as an open position (ledger handoff 3, D10)", () => {
    // The engine never grades an exit, so its outcome stays `open` for good (NULL with no decision case).
    const exits = [
      decision({ side: "sell", outcomeStatus: "open", returnPct: null, alphaPct: null, pnlUsd: null }),
      decision({ side: "cover", outcomeStatus: null, returnPct: null, alphaPct: null, pnlUsd: null })
    ];
    const exitRow = aggregateModelClassStats({ usageRows: [], latencySamples: [], ledgerRows: exits, includeOfferedClasses: false }).find(
      (row) => row.classId === "google-pro" && row.role === "green"
    )!;
    const figures = greenDecisionFigures(exitRow.green!, exitRow.members);
    expect(byKey(figures, "proposals")).toMatchObject({ value: "2", sub: "2 filled · 0 vetoed · 0 halved" });
    expect(byKey(figures, "win-rate")).toMatchObject({ value: "—", sub: undefined, tier: "none" });
    expect(byKey(figures, "pnl")).toMatchObject({ value: "—", sub: undefined, tier: "none" });
    expect(byKey(figures, "counterfactual")).toMatchObject({ value: "—", sub: undefined, tier: "none" });
    for (const figure of figures) {
      expect(`${figure.value} ${figure.sub ?? ""} ${figure.tip}`, figure.key).not.toMatch(/\bopen\b|still open|open position/i);
    }
  });

  it("never prints $0 for a cost that is not on record (D9)", () => {
    const [astra, wonder] = ["openai-astra", "meta-wonder"].map(
      (classId) =>
        aggregateModelClassStats({
          usageRows: [
            { model: "gpt-6-astra", context: "strategy", calls: 7, costUsd: 2.38 },
            { model: "gpt-6-astra", context: "strategy", calls: 6, costUsd: 0, uncostedCalls: 6 },
            { model: "muse-wonder-1.0-contributor", context: "strategy", calls: 4, costUsd: 0, uncostedCalls: 4 }
          ],
          latencySamples: [],
          ledgerRows: []
        }).find((row) => row.classId === classId && row.role === "green")!
    );
    const astraCost = byKey(buildClassFigures(astra), "cost");
    expect(astraCost.value).toBe("$0.34");
    expect(astraCost.sub).toBe("$2.38 total · n=7");
    expect(astraCost.tip).toContain("6 calls have no cost on record");
    expect(astraCost.tip).toContain("gpt-6-astra: $2.38 over 13 calls, 6 with no cost on record");
    const wonderCost = byKey(buildClassFigures(wonder), "cost");
    expect(wonderCost.value).toBe("—");
    expect(wonderCost.sub).toBe("no cost on record");
    expect(wonderCost.tip).not.toContain("$0.0000");
    expect(wonderCost.tip).toContain("muse-wonder-1.0-contributor: no cost on record (4 calls)");
    expect(wonderCost.tier).toBe("none");
    // The per-model chip says how many calls were left out.
    expect(costChipTitle({ liveCalls: 13, uncostedCalls: 6, lateCalls: 0, lateCostUsd: 0, failedCalls: 0, failedCostUsd: 0 })).toContain(
      "your 7 real calls in this role in the window that have a cost on record"
    );
  });

  it("shows Response Time and Failure Rate as covering timed attempts only from the seat's coverage start (class-stats-7, cs-v1)", () => {
    const sol = aggregateModelClassStats({
      usageRows: [{ model: "gpt-5.5", context: "red-team", calls: 44, costUsd: 4.4, firstAt: "2026-06-23T10:00:00.000Z", lastAt: "2026-06-30T10:00:00.000Z" }],
      latencySamples: resolveLatencySamples({
        latencyEvents: [
          // Timed before the coverage start (a seat that was timed for a while, then not): left
          // out of the class row, which measures one unbroken period.
          { createdAt: "2026-07-08T10:00:00.000Z", payload: { step: "bear", model: "gpt-5.5", durationMs: 1000, ok: false } },
          { createdAt: "2026-09-02T10:00:00.000Z", payload: { step: "red", model: "gpt-5.6-sol", durationMs: 300, ok: false } },
          { createdAt: "2026-09-03T10:00:00.000Z", payload: { step: "red", model: "gpt-5.6-sol", durationMs: 9000, ok: true } }
        ]
      }),
      ledgerRows: [],
      timingSince: { red: "2026-09-01T10:00:00.000Z" }
    }).find((row) => row.classId === "openai-sol" && row.role === "red")!;
    const figures = buildClassFigures(sol);
    expect(byKey(figures, "failure").sub).toBe("1 of 2 · since Sep 1, 2026");
    // cs-v1: the old wording ("first timed on") claimed timing ran without a break from that date;
    // the start is now the first timing record after the seat's last untimed call, and says so.
    expect(byKey(figures, "failure").tip).toContain(
      "Attempts are counted from Sep 1, 2026, since when every call of this seat has been timed, so Calls can be higher than attempts"
    );
    expect(byKey(figures, "latency").sub).toBe("p50 · n=1 · since Sep 1, 2026");
    expect(byKey(figures, "latency").tip).toContain("Every call of this seat has been timed since Sep 1, 2026");
  });

  it("lists active classes first and folds idle ones into one line; unclassified ids under a plain label (ui-copy-intent-17, D12)", () => {
    const all = aggregateModelClassStats({
      usageRows: [
        { model: "minimax-m3.1-flash", context: "strategy", calls: 3, costUsd: 0.03 },
        { model: "~openai/gpt-latest", context: "strategy", calls: 2, costUsd: 0.6 }
      ],
      latencySamples: [],
      ledgerRows: []
    });
    const layout = layoutClassSection(all, "green");
    expect(layout.groups.map((group) => group.label)).toEqual(["MiniMax", UNCLASSIFIED_GROUP_LABEL]);
    expect(layout.groups[1].rows.map((row) => row.classLabel)).toEqual(["gpt-latest"]);
    expect(layout.idle.length).toBeGreaterThan(10);
    expect(layout.idle.every((row) => row.calls === 0)).toBe(true);
    expect(idleClassesNote(layout.idle.slice(0, 2))).toBe(`No activity in this window (2 classes): ${layout.idle[0].classLabel}, ${layout.idle[1].classLabel}.`);
    expect(UNCLASSIFIED_GROUP_LABEL).toBe("Unclassified");
  });

  it("lists the ids behind a per-model row for its hover, each under its own id (D7)", () => {
    expect(sourceSlugsText(undefined)).toBe("");
    expect(sourceSlugsText([])).toBe("");
    expect(
      sourceSlugsText([
        { slug: "gemini-pro-latest", calls: 14, kind: "requested" },
        { slug: "google/gemini-3.1-pro-preview", calls: 18, kind: "requested" },
        // A routing spelling of an id already listed is the same model: one line.
        { slug: "~google/gemini-pro-latest", calls: 2, kind: "requested" },
        { slug: "gemini-4-neon-1101", calls: 1, kind: "served" }
      ]).split("\n")
    ).toEqual([
      "Requested as:",
      "gemini-pro-latest: 16 calls",
      "gemini-3.1-pro-preview: 18 calls",
      "Served as (where recorded):",
      "gemini-4-neon-1101: 1 call"
    ]);
  });

  it("puts the share of Calls inside the timed period next to Calls (class-stats-7)", () => {
    const sol = aggregateModelClassStats({
      usageRows: [
        { model: "gpt-5.5", context: "red-team", calls: 44, costUsd: 4.4, timedCalls: 0, firstAt: "2026-06-23T10:00:00.000Z", lastAt: "2026-06-30T10:00:00.000Z" },
        { model: "gpt-5.6-sol", context: "red-team", calls: 2, costUsd: 0.2, timedCalls: 2, firstAt: "2026-09-05T10:00:00.000Z", lastAt: "2026-09-06T10:00:00.000Z" }
      ],
      latencySamples: [],
      ledgerRows: [],
      timingSince: { red: "2026-09-01T10:00:00.000Z" }
    }).find((row) => row.classId === "openai-sol" && row.role === "red")!;
    expect(sol.timedCalls).toBe(2);
    const calls = byKey(buildClassFigures(sol), "calls");
    expect(calls.sub).toBe("2 since Sep 1, 2026");
    // cs-v1 wording: the date is when every call of the seat started being timed.
    expect(calls.tip).toContain("2 calls were made on or after Sep 1, 2026, since when every call of this seat has been timed");
  });

  it("says how By Class and Individual Models time calls differently (ui-copy-intent-5, cs-v1)", () => {
    for (const role of ["green", "red"] as const) {
      const note = classVsModelNote(role);
      expect(note).toContain(CLASS_VS_MODEL_TIMING_NOTE);
      expect(note.includes(".  ")).toBe(false);
    }
  });
});
