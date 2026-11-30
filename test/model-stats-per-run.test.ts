// ST-4693: average Green / Red Team cost per strategy run, for the Strategy model pickers.
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { aggregateModelStats, runRoleForUsageContext, type ModelRoleStats } from "../src/lib/model-stats";

function statFor(stats: ModelRoleStats[], model: string, role: "green" | "red" | "strategist"): ModelRoleStats {
  const hit = stats.find((s) => s.model === model && s.role === role);
  expect(hit, `expected stats for ${role} ${model}`).toBeDefined();
  return hit!;
}

describe("runRoleForUsageContext", () => {
  it("counts late replies as part of the seat's run spend", () => {
    expect(runRoleForUsageContext("strategy")).toBe("green");
    expect(runRoleForUsageContext("strategy-late")).toBe("green");
    expect(runRoleForUsageContext("red-team")).toBe("red");
    expect(runRoleForUsageContext("red-team-late")).toBe("red");
    expect(runRoleForUsageContext("strategy-bear")).toBe("red");
    expect(runRoleForUsageContext("strategy-tuning")).toBeNull();
    expect(runRoleForUsageContext("chat")).toBeNull();
  });
});

describe("aggregateModelStats per-run cost", () => {
  it("divides a seat's spend by the distinct runs the model served in it", () => {
    const stats = aggregateModelStats({
      usageRows: [],
      latencyEvents: [],
      benchmarkSummaries: [],
      closedLots: [],
      runUsageRows: [
        // Run A: one Green call plus a late reply; two Red debates.
        { runId: "A", model: "gpt-6.1-sol", context: "strategy", calls: 1, costUsd: 0.03 },
        { runId: "A", model: "gpt-6.1-sol", context: "strategy-late", calls: 1, costUsd: 0.01 },
        { runId: "A", model: "claude-sonnet-latest", context: "red-team", calls: 2, costUsd: 0.05 },
        // Run B: one Green call.
        { runId: "B", model: "openai/gpt-6.1-sol", context: "strategy", calls: 1, costUsd: 0.02 },
        // Strategist spend is never a run cost.
        { runId: "B", model: "gpt-6.1-sol", context: "strategy-tuning", calls: 1, costUsd: 9 }
      ],
      models: ["grok-latest"]
    });
    const green = statFor(stats, "gpt-6.1-sol", "green");
    expect(green.runs).toBe(2);
    expect(green.avgCostPerRunUsd).toBeCloseTo(0.03, 6);
    const red = statFor(stats, "claude-sonnet-latest", "red");
    expect(red.runs).toBe(1);
    expect(red.avgCostPerRunUsd).toBeCloseTo(0.05, 6);
    expect(statFor(stats, "gpt-6.1-sol", "strategist").runs).toBe(0);
    expect(statFor(stats, "gpt-6.1-sol", "red").avgCostPerRunUsd).toBeNull();
    const unknown = statFor(stats, "grok-latest", "green");
    expect(unknown.runs).toBe(0);
    expect(unknown.avgCostPerRunUsd).toBeNull();
  });
});

describe("getLlmUsageByStrategyRun", () => {
  beforeEach(() => {
    vi.resetModules();
    process.env.DATABASE_URL = `file:${join(tmpdir(), `per-run-cost-${randomUUID()}.db`)}`;
  });

  it("attributes Green / Red spend to the run on the same user and account in its window", async () => {
    const { getDb } = await import("../src/lib/db");
    const { getLlmUsageByStrategyRun } = await import("../src/lib/llm-usage");
    const db = getDb();
    const run = (id: string, account: string | null, start: string, end: string | null) =>
      db
        .prepare("INSERT INTO strategy_runs (id, user_id, connected_account_id, started_at, finished_at, status) VALUES (?, 'u1', ?, ?, ?, 'completed')")
        .run(id, account, start, end);
    const usage = (account: string | null, context: string, model: string, cost: number, at: string, user = "u1", status: string | null = null) =>
      db
        .prepare(
          `INSERT INTO llm_usage (id, user_id, provider, model, context, key_source, connected_account_id, cost_usd, status, created_at)
           VALUES (?, ?, 'openrouter', ?, ?, 'user', ?, ?, ?, ?)`
        )
        .run(randomUUID(), user, model, context, account, cost, status, at);

    run("r1", "acct-a", "2026-11-01T10:00:00.000Z", "2026-11-01T10:05:00.000Z");
    run("r2", "acct-b", "2026-11-01T10:00:00.000Z", "2026-11-01T10:05:00.000Z");
    usage("acct-a", "strategy", "gpt-6.1-sol", 0.03, "2026-11-01T10:01:00.000Z");
    usage("acct-a", "red-team", "claude-sonnet-latest", 0.02, "2026-11-01T10:02:00.000Z");
    usage("acct-a", "red-team", "claude-sonnet-latest", 0.02, "2026-11-01T10:03:00.000Z");
    usage("acct-b", "strategy", "gpt-6-luna", 0.004, "2026-11-01T10:01:00.000Z");
    // Outside every run window, another context, another user:  none of these count.
    usage("acct-a", "strategy", "gpt-6.1-sol", 5, "2026-11-01T11:00:00.000Z");
    usage("acct-a", "chat", "gpt-6.1-sol", 5, "2026-11-01T10:02:00.000Z");
    usage("acct-a", "strategy", "gpt-6.1-sol", 5, "2026-11-01T10:02:00.000Z", "u2");
    // A free failed call (the seat failed over) is not a run that model served.
    usage("acct-a", "strategy", "grok-latest", 0, "2026-11-01T10:00:30.000Z", "u1", "error");

    const rows = getLlmUsageByStrategyRun({ userId: "u1" }).sort((a, b) => `${a.runId}${a.model}`.localeCompare(`${b.runId}${b.model}`));
    expect(rows).toEqual([
      { runId: "r1", model: "claude-sonnet-latest", context: "red-team", calls: 2, costUsd: 0.04 },
      { runId: "r1", model: "gpt-6.1-sol", context: "strategy", calls: 1, costUsd: 0.03 },
      { runId: "r2", model: "gpt-6-luna", context: "strategy", calls: 1, costUsd: 0.004 }
    ]);
    expect(getLlmUsageByStrategyRun({ userId: "u1", sinceIso: "2026-11-02T00:00:00.000Z" })).toEqual([]);
  });
});
