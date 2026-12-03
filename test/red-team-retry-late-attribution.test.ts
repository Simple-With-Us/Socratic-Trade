/**
 * ST-4692 merge verifier V1: a late reviewer reply to a MANUAL Red retry must not be charged to the
 * run that made the proposal.  debateProposal hands the late-reply capture (recordLlmCallOutcome)
 * no run id and the non-run context RED_TEAM_RETRY_LATE_USAGE_CONTEXT for a manual retry, and the
 * proposal's run id with "red-team-late" for a review inside a run (ST-4693 unchanged).  The run-cost
 * side (getLlmUsageByStrategyRun) is pinned in test/llm-usage-decision-join.test.ts.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_POLICY } from "../src/lib/defaults";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const originalEnv = {
  DATABASE_URL: process.env.DATABASE_URL,
  OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
  OPENROUTER_API_URL: process.env.OPENROUTER_API_URL
};
afterAll(() => {
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const lateCaptureCalls = vi.hoisted(() => [] as Array<Record<string, unknown>>);

vi.mock("../src/lib/llm-late-usage", () => ({
  recordLlmCallOutcome: (_outcome: unknown, ctx: Record<string, unknown>) => {
    lateCaptureCalls.push(ctx);
    return Promise.resolve();
  }
}));

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-red-retry-late-${randomUUID()}.db`)}`;
});

beforeEach(() => {
  lateCaptureCalls.length = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_API_URL;
});

const buyProposal = (): any => ({
  symbol: "AAPL",
  side: "buy",
  type: "market",
  timeInForce: "gfd",
  marketHours: "regular_hours",
  rationale: "momentum",
  confidenceScore: 90,
  tradeThesisTag: "t",
  entryMarketRegime: "t"
});

async function setup(): Promise<void> {
  const { setPolicy, setStrategyPrompt } = await import("../src/lib/db");
  process.env.OPENROUTER_API_KEY = "test-key";
  process.env.OPENROUTER_API_URL = "https://openrouter.ai/v1/chat/completions";
  setPolicy({ ...DEFAULT_POLICY, accountNumber: "RT_V1", llmModel: "openai/gpt-4.1-mini", redTeamLlmModel: "mistralai/mistral-medium-3.5", redTeamFallbackModels: [] });
  setStrategyPrompt("BASE STRATEGY");
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ verdict: "approve", reason: "Fine." }) } }] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
  );
}

describe("V1: where a late reviewer reply is charged", () => {
  it("a review inside a run hands the late capture its run id and the run context red-team-late", async () => {
    const { debateProposal } = await import("../src/lib/red-team");
    await setup();

    await debateProposal(buyProposal(), undefined, "local", undefined, { runId: "run-v1" });

    expect(lateCaptureCalls).toHaveLength(1);
    expect(lateCaptureCalls[0]).toMatchObject({ runId: "run-v1", usageContext: "red-team-late", seat: "red", step: "red" });
  });

  it("a manual retry hands it no run id and the non-run context, though the retry names the proposal's run", async () => {
    const { debateProposal, RED_TEAM_RETRY_LATE_USAGE_CONTEXT } = await import("../src/lib/red-team");
    const { STRATEGY_RUN_USAGE_CONTEXTS } = await import("../src/lib/llm-usage");
    await setup();

    await debateProposal(buyProposal(), undefined, "local", undefined, { runId: "run-v1", manualRetry: true });

    expect(lateCaptureCalls).toHaveLength(1);
    expect(lateCaptureCalls[0]).not.toHaveProperty("runId");
    expect(lateCaptureCalls[0]).toMatchObject({ usageContext: RED_TEAM_RETRY_LATE_USAGE_CONTEXT, seat: "red", step: "red" });
    // The context is not one a strategy run's cost reads.
    expect((STRATEGY_RUN_USAGE_CONTEXTS as readonly string[]).includes(RED_TEAM_RETRY_LATE_USAGE_CONTEXT)).toBe(false);
  });
});
