/**
 * ST-4692 merge verifier V1, the statistics half: a late reviewer reply to the owner's manual Red
 * retry is metered under RED_TEAM_RETRY_LATE_USAGE_CONTEXT ("red-team-retry-late"), a context that
 * is NOT a strategy-run context, so no run is charged for it.  It is still Red's late spend, so every
 * seat map that knows "red-team-late" knows it too: the per-model and class statistics
 * (lateRoleForUsageContext), the admin LLM stats seat filter, and the OpenRouter seat attribution.
 * It is never a live Red call and never a per-run cost.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STRATEGY_RUN_USAGE_CONTEXTS } from "../src/lib/llm-usage";
import { LLM_STATS_ROLE_CONTEXTS } from "../src/lib/llm-stats";
import { aggregateModelStats, lateRoleForUsageContext, roleForUsageContext, runRoleForUsageContext } from "../src/lib/model-stats";
import { RED_TEAM_RETRY_LATE_USAGE_CONTEXT } from "../src/lib/red-team";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-retry-late-stats-${randomUUID()}.db`)}`;
});

describe("the manual-retry late context is Red's late spend everywhere, and never a run's", () => {
  it("is the literal the stats maps key on", () => {
    expect(RED_TEAM_RETRY_LATE_USAGE_CONTEXT).toBe("red-team-retry-late");
  });

  it("maps to Red as late spend, never as a live call or a per-run cost", () => {
    expect(lateRoleForUsageContext(RED_TEAM_RETRY_LATE_USAGE_CONTEXT)).toBe("red");
    expect(roleForUsageContext(RED_TEAM_RETRY_LATE_USAGE_CONTEXT)).toBeNull();
    expect(runRoleForUsageContext(RED_TEAM_RETRY_LATE_USAGE_CONTEXT)).toBeNull();
    expect((STRATEGY_RUN_USAGE_CONTEXTS as readonly string[]).includes(RED_TEAM_RETRY_LATE_USAGE_CONTEXT)).toBe(false);
  });

  it("counts in Red's per-model late spend", () => {
    const stats = aggregateModelStats({
      usageRows: [{ model: "gpt-6-sol", context: RED_TEAM_RETRY_LATE_USAGE_CONTEXT, calls: 1, costUsd: 0.07 }],
      latencyEvents: [],
      benchmarkSummaries: [],
      closedLots: []
    });
    const red = stats.find((s) => s.model === "gpt-6-sol" && s.role === "red");
    expect(red).toBeDefined();
    expect(red!.liveCalls).toBe(0);
    expect(red!.lateCalls).toBe(1);
    expect(red!.lateCostUsd).toBeCloseTo(0.07, 6);
  });

  it("is in the admin LLM stats Red seat filter", () => {
    expect(LLM_STATS_ROLE_CONTEXTS.red).toContain(RED_TEAM_RETRY_LATE_USAGE_CONTEXT);
    expect(LLM_STATS_ROLE_CONTEXTS.green).not.toContain(RED_TEAM_RETRY_LATE_USAGE_CONTEXT);
  });

  it("attributes an OpenRouter hour to the Red seat, not to 'other' traffic", async () => {
    const records = await import("../src/lib/openrouter-records");
    const out = records.attributeOpenRouterHoursToSeats(
      [
        {
          hour: "2026-08-10 14:00:00",
          modelPermaslug: "google/gemini-3.8-flash-20260902",
          requestCount: 1,
          p50LatencyMs: 800,
          p50GenerationMs: 40_000,
          p90GenerationMs: 55_000
        }
      ],
      [{ model: "~google/gemini-flash-latest", context: RED_TEAM_RETRY_LATE_USAGE_CONTEXT, createdAt: "2026-08-10T14:05:00.000Z" }]
    );
    expect(out.mixed).toEqual([]);
    expect(out.unmatched).toEqual([]);
    expect(out.attributed).toHaveLength(1);
    expect(out.attributed[0]).toMatchObject({ seat: "red", hour: "2026-08-10 14:00:00", requestCount: 1 });
  });
});
