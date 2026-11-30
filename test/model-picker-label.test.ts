// ST-4693: Strategy Green / Red Team picker option text — no recommendations, no descriptive
// words; average cost per run (TBD when unknown) and closed-trade results once there are enough.
import { describe, expect, it } from "vitest";
import {
  formatCostPerRun,
  formatPickerResults,
  indexPickerStats,
  parsePickerStatsResponse,
  PICKER_RESULTS_MIN_CLOSED_TRADES,
  pickerModelName,
  pickerOptionLabel,
  type PickerModelStat
} from "../app/console/strategy/model-picker-label";
import { CURATED_LLM_MODEL_GROUPS } from "../app/ui/llm-model-catalog";

describe("pickerModelName", () => {
  it("keeps the model name and version hint and drops the description", () => {
    expect(pickerModelName("claude-haiku-latest (5.5) — fast low-cost Claude")).toBe("claude-haiku-latest (5.5)");
    expect(pickerModelName("gpt-6.1-sol — frontier professional reasoning")).toBe("gpt-6.1-sol");
    expect(pickerModelName("no-description-model")).toBe("no-description-model");
  });
});

describe("formatCostPerRun", () => {
  it("reads TBD with no recorded runs", () => {
    expect(formatCostPerRun(null)).toBe("TBD");
    expect(formatCostPerRun(undefined)).toBe("TBD");
    expect(formatCostPerRun(Number.NaN)).toBe("TBD");
  });
  it("prints dollars per run", () => {
    expect(formatCostPerRun(0.01234)).toBe("$0.012/run");
    expect(formatCostPerRun(1.5)).toBe("$1.50/run");
    expect(formatCostPerRun(0.0004)).toBe("<$0.001/run");
    expect(formatCostPerRun(0)).toBe("$0.000/run");
  });
});

describe("formatPickerResults", () => {
  it("shows nothing below the floor", () => {
    expect(formatPickerResults({ perf: { closedTrades: PICKER_RESULTS_MIN_CLOSED_TRADES - 1, winRate: 90, avgPnlPct: 5 } }, "green")).toBe("");
    expect(formatPickerResults({ perf: null }, "green")).toBe("");
    expect(formatPickerResults(undefined, "green")).toBe("");
    expect(formatPickerResults({ reviewerPerf: { maturedVetoes: PICKER_RESULTS_MIN_CLOSED_TRADES - 1, vetoValueAddRate: 80 } }, "red")).toBe("");
  });
  it("Green: closed trades, win rate and signed average return", () => {
    expect(formatPickerResults({ perf: { closedTrades: 24, winRate: 58.3, avgPnlPct: 1.2 } }, "green")).toBe("24 trades: 58% win, +1.20% avg");
    expect(formatPickerResults({ perf: { closedTrades: 30, winRate: 40, avgPnlPct: -0.5 } }, "green")).toBe("30 trades: 40% win, -0.50% avg");
  });
  it("Red: matured vetoes and the share that avoided a loss, never the Green win rate", () => {
    const stat = { perf: { closedTrades: 40, winRate: 70, avgPnlPct: 2 }, reviewerPerf: { maturedVetoes: 22, vetoValueAddRate: 63.6 } };
    expect(formatPickerResults(stat, "red")).toBe("22 vetoes: 64% avoided a loss");
    expect(formatPickerResults({ perf: stat.perf, reviewerPerf: null }, "red")).toBe("");
  });
});

describe("parsePickerStatsResponse", () => {
  it("indexes a well-formed body by seat and model", () => {
    const stats = parsePickerStatsResponse({ stats: [{ model: "gpt-6-luna", role: "green", runs: 2, avgCostPerRunUsd: 0.01, perf: null, reviewerPerf: null }] });
    expect(stats.get("green gpt-6-luna")?.avgCostPerRunUsd).toBe(0.01);
  });
  it("yields an empty index for a malformed body", () => {
    expect(parsePickerStatsResponse({ stats: [{ model: 1, role: "green" }] }).size).toBe(0);
    expect(parsePickerStatsResponse(null).size).toBe(0);
    expect(parsePickerStatsResponse({ stats: "nope" }).size).toBe(0);
  });

  it("rejects keys the route does not send, at every level (the route is ours, so drift is an error)", () => {
    const row = { model: "gpt-6-luna", role: "green", runs: 2, avgCostPerRunUsd: 0.01, perf: null, reviewerPerf: null };
    expect(parsePickerStatsResponse({ stats: [{ ...row, costPerRun: 0.01 }] }).size).toBe(0);
    expect(parsePickerStatsResponse({ stats: [row], extra: true }).size).toBe(0);
    expect(
      parsePickerStatsResponse({ stats: [{ ...row, perf: { closedTrades: 30, winRate: 50, avgPnlPct: 1, wins: 15 } }] }).size
    ).toBe(0);
  });
});

describe("pickerOptionLabel", () => {
  const rows: PickerModelStat[] = [
    { model: "gpt-6.1-sol", role: "green", runs: 12, avgCostPerRunUsd: 0.0421, perf: { closedTrades: 25, winRate: 60, avgPnlPct: 0.8 } },
    { model: "gpt-6.1-sol", role: "red", runs: 0, avgCostPerRunUsd: null, perf: null },
    { model: "claude-sonnet-latest", role: "red", runs: 9, avgCostPerRunUsd: 0.081, perf: null, reviewerPerf: { maturedVetoes: 21, vetoValueAddRate: 52.4 } },
    { model: "claude-haiku-latest", role: "green", runs: 3, avgCostPerRunUsd: 0.006, perf: { closedTrades: 4, winRate: 100, avgPnlPct: 3 } },
    { model: "claude-haiku-latest", role: "strategist", runs: 0, avgCostPerRunUsd: null, perf: null }
  ];
  const stats = indexPickerStats(rows);

  it("shows the name alone while the numbers load", () => {
    expect(pickerOptionLabel("gpt-6.1-sol — frontier professional reasoning", "gpt-6.1-sol", "green", undefined)).toBe("gpt-6.1-sol");
  });
  it("shows cost per run and results per seat", () => {
    expect(pickerOptionLabel("gpt-6.1-sol — frontier professional reasoning", "gpt-6.1-sol", "green", stats)).toBe(
      "gpt-6.1-sol — $0.042/run · 25 trades: 60% win, +0.80% avg"
    );
    expect(pickerOptionLabel("gpt-6.1-sol — frontier professional reasoning", "gpt-6.1-sol", "red", stats)).toBe("gpt-6.1-sol — TBD");
    expect(pickerOptionLabel("claude-haiku-latest (5.5) — fast low-cost Claude", "claude-haiku-latest", "green", stats)).toBe(
      "claude-haiku-latest (5.5) — $0.006/run"
    );
    expect(pickerOptionLabel("claude-sonnet-latest (5.5) — balanced Claude analysis", "claude-sonnet-latest", "red", stats)).toBe(
      "claude-sonnet-latest (5.5) — $0.081/run · 21 vetoes: 52% avoided a loss"
    );
  });
  it("reads TBD for a model with no row (or after a failed fetch)", () => {
    expect(pickerOptionLabel("grok-latest (4.7) — default Grok analysis", "grok-latest", "red", new Map())).toBe("grok-latest (4.7) — TBD");
  });
  it("never shows a recommendation or catalog description for any curated model", () => {
    for (const group of CURATED_LLM_MODEL_GROUPS) {
      for (const option of group.options) {
        for (const seat of ["green", "red"] as const) {
          const label = pickerOptionLabel(option.label, option.value, seat, new Map());
          expect(label).not.toMatch(/Rec |recommend/i);
          expect(label).toBe(`${pickerModelName(option.label)} — TBD`);
        }
      }
    }
  });
});
