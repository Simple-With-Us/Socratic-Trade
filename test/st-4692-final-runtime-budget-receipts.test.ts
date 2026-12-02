/**
 * ST-4692 final review, the run-time writer's findings that need a whole run:
 *
 *   - receipts-2: `servedFrom` describes the model that actually served.  When the usage budget
 *     swaps a team's start for a cheaper model, that model is "chosen" only when it is one of the
 *     team's stored chosen models, "named-fallback" only when it is in the stored named list, and
 *     otherwise `servedFrom` is left out (the run's "Usage budget:" note says the swap happened).
 *     Green and Red alike.
 *   - money-path-1: a Red named fallback that cannot run for this user (no key or no route) is not
 *     counted as a reviewer by the budget decision, so Green is not moved onto Red's line and the
 *     opening is reviewed instead of held.
 *
 * The real loop (Green call, Red review) runs with only the network mocked, as in
 * test/strategy-production-shape.test.ts.  The unit half (`budgetSubstituteServedFrom`) is at the end.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_POLICY } from "../src/lib/defaults";
import { openRouterSlugFor } from "../src/lib/llm-model-catalog";
import type { TradingPolicy } from "../src/lib/types";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

vi.mock("../src/lib/vector-db", () => ({
  managedVectorLedgerAuthority: vi.fn(),
  getCurrentVectorProviderAuthority: vi.fn(),
  findRelevantExperiences: async () => [],
  upsertExperiences: async () => {},
  retrieveContext: async () => [],
  retrieveContextDetailed: async () => [],
  defaultMinScore: () => 0.3,
  defaultRelevanceFloor: () => 0.3,
  defaultDedupeSimilarity: () => 0.6,
  formatChunkWithProvenance: (chunk: { text: string }) => chunk.text,
  storeContext: async () => {},
  storeContexts: async () => {}
}));

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-final-runtime-budget-receipts-${randomUUID()}.db`)}`;
});

async function clearCooldowns(): Promise<void> {
  const { clearOpenRouterModelCooldowns } = await import("../src/lib/model-rotation");
  const { resetLlmProviderCooldownsForTests } = await import("../src/lib/llm-provider-cooldown");
  const { resetRotationFailureStreaksForTests } = await import("../src/lib/model-rotation-failure-streak");
  clearOpenRouterModelCooldowns();
  resetLlmProviderCooldownsForTests();
  resetRotationFailureStreaksForTests();
}

beforeEach(async () => {
  await clearCooldowns();
}, 120_000);

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await clearCooldowns();
  const { resetUsageBudgetCacheForTests } = await import("../src/lib/usage-budget");
  resetUsageBudgetCacheForTests();
});

const wire = (model: string): string => openRouterSlugFor(model);
const ROTATE = "__rotate__";

const PROPOSALS_JSON = JSON.stringify({
  proposals: [
    {
      symbol: "AAPL",
      side: "buy",
      type: "market",
      dollarAmount: 500,
      timeInForce: "gfd",
      marketHours: "regular_hours",
      rationale: "Budget receipt proposal.",
      tradeThesisTag: "Breakout",
      confidenceScore: 55
    }
  ]
});

function nasdaqRow(): Response {
  return new Response(
    JSON.stringify({ data: { asof: "2026-06-15", table: { rows: [{ symbol: "AAPL", lastsale: "$200", pctchange: "1%", volume: "1000000", marketCap: "3000000000000", sector: "Technology", industry: "Consumer Electronics" }] } } }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

function chat(content: string): Response {
  return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

/** Usage budget enforcement on, every provider at `level`; the network handler for the monitor. */
function enforceBudget(level: "warning" | "exceeded"): (href: string) => Response | undefined {
  vi.stubEnv("USAGE_MONITOR_BASE_URL", "https://usage.example.test");
  vi.stubEnv("USAGE_INGEST_TOKEN", "test-token");
  vi.stubEnv("USAGE_BUDGET_ENFORCE", "on");
  const budgetStatus = {
    generatedAt: new Date().toISOString(),
    month: "2026-12",
    providers: ["openai", "openrouter", "anthropic", "gemini", "mistral"].map((name) => ({ name, status: level, monthlyBudgetUsd: 100, spentUsd: 90 })),
    summary: { totalBudgetUsd: 500, totalSpentUsd: 450, remainingUsd: 50, percentUsed: 90, overBudget: level === "exceeded", warning: true }
  };
  return (href) =>
    href.startsWith("https://usage.example.test/api/budget-status")
      ? new Response(JSON.stringify(budgetStatus), { status: 200, headers: { "content-type": "application/json" } })
      : href.startsWith("https://usage.example.test")
        ? new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
        : undefined;
}

/** Stub the network; every Green call proposes (unless `greenRateLimited` says the model answers
 *  429), every Red call approves.  Returns the wire ids seen. */
function stubNetwork(other: (href: string) => Response | undefined, greenRateLimited: (wireModel: string) => boolean = () => false): { green: string[]; red: string[] } {
  const seen = { green: [] as string[], red: [] as string[] };
  vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    const fromOther = other(href);
    if (fromOther) return fromOther;
    if (href.includes("openrouter.ai") || href.includes("api.openai.com")) {
      let model = "";
      let feature = "";
      try {
        const parsed = JSON.parse(init?.body ? String(init.body) : "{}") as { model?: unknown; trace?: { feature?: unknown } };
        model = typeof parsed.model === "string" ? parsed.model : "";
        feature = typeof parsed.trace?.feature === "string" ? parsed.trace.feature : "";
      } catch {
        model = "";
      }
      if (model && feature === "red-team") {
        seen.red.push(model);
        return chat(JSON.stringify({ verdict: "approve", reason: "Size is fine." }));
      }
      if (model && feature === "green-team") {
        seen.green.push(model);
        return greenRateLimited(model) ? new Response("rate limited", { status: 429 }) : chat(PROPOSALS_JSON);
      }
      return model ? chat("{}") : new Response("not found", { status: 404 });
    }
    if (href.includes("nasdaq.com")) return nasdaqRow();
    return new Response("not found", { status: 404 });
  });
  return seen;
}

async function setup(policy: Partial<TradingPolicy>): Promise<void> {
  vi.stubEnv("OPENROUTER_API_KEY", "test-openrouter-key");
  const { setPolicy, upsertConnectedAccount, setActiveConnectedAccount, upsertUserApiKey } = await import("../src/lib/db");
  upsertUserApiKey("local", "openrouter", "test-openrouter-key", "fixture");
  const accountId = randomUUID();
  upsertConnectedAccount({ id: accountId, userId: "local", broker: "test", environment: "paper", accountNumber: "TEST", label: "Budget Receipts", isActive: true });
  setActiveConnectedAccount(accountId);
  setPolicy({
    ...DEFAULT_POLICY,
    systemState: "active",
    includedIndices: [],
    additionalSymbols: ["AAPL"],
    strategyAuthority: "decide",
    ...policy
  });
}

async function runAudits(runId: string, kind: string): Promise<Array<Record<string, unknown>>> {
  const { listAudit } = await import("../src/lib/db");
  return listAudit(8000)
    .filter((event) => event.kind === kind && (event.payload as { runId?: string })?.runId === runId)
    .map((event) => event.payload as Record<string, unknown>);
}

describe("receipts-2: a usage-budget substitute is labelled by what it is (Green)", () => {
  it("a cheaper model in neither list serves with no servedFrom, and the run note names the swap", async () => {
    const seen = stubNetwork(enforceBudget("warning"));
    // Green Model(s) = [Sonnet]; the budget's cheaper model is Haiku, in neither of Green's lists.
    await setup({ llmModel: ROTATE, llmRotationModels: ["claude-sonnet-latest"], llmFallbackModels: [], redTeamLlmModel: "gpt-6-luna", redTeamFallbackModels: [] });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    expect(seen.green).toEqual([wire("claude-haiku-latest")]);
    expect(result.modelNotes).toContain("Usage budget: the Green Team runs on claude-haiku-latest instead of claude-sonnet-latest.");
    expect(result.proposals.length).toBeGreaterThan(0);
    for (const p of result.proposals) {
      expect(p.proposal.proposedByModel).toBe("claude-haiku-latest");
      expect(p.proposal.modelSelection?.green?.mode).toMatch(/^set-/);
      // Before the fix: "chosen", for a model the owner neither chose nor listed.
      expect(p.proposal.modelSelection?.green?.servedFrom).toBeUndefined();
    }
    const steps = (await runAudits(result.runId, "llm_step")).filter((row) => row.step === "bull" && row.status === "completed");
    expect(steps.length).toBeGreaterThan(0);
    for (const step of steps) expect(step.servedFrom).toBeUndefined();
  }, 60_000);

  it("a cheaper model that is one of the named fallbacks serves as a named fallback", async () => {
    stubNetwork(enforceBudget("warning"));
    await setup({
      llmModel: ROTATE,
      llmRotationModels: ["claude-sonnet-latest"],
      llmFallbackModels: ["claude-haiku-latest"],
      redTeamLlmModel: "gpt-6-luna",
      redTeamFallbackModels: []
    });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    for (const p of result.proposals) {
      expect(p.proposal.proposedByModel).toBe("claude-haiku-latest");
      expect(p.proposal.modelSelection?.green?.servedFrom).toBe("named-fallback");
    }
  }, 60_000);
});

describe("receipts-2: a usage-budget substitute is labelled by what it is (Red)", () => {
  it("a cheaper reviewer in neither list reviews with no servedFrom", async () => {
    const seen = stubNetwork(enforceBudget("warning"));
    // Green gpt-6.1-terra -> gpt-6-luna; Red Model(s) = [Sonnet] -> Haiku (another line).
    await setup({ llmModel: "gpt-6.1-terra", llmFallbackModels: [], redTeamLlmModel: ROTATE, redTeamRotationModels: ["claude-sonnet-latest"], redTeamFallbackModels: [] });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    expect(seen.red.length).toBeGreaterThan(0);
    for (const model of seen.red) expect(model).toBe(wire("claude-haiku-latest"));
    expect(result.modelNotes).toContain("Usage budget: the Red Team reviews with claude-haiku-latest instead of claude-sonnet-latest.");
    for (const p of result.proposals) {
      expect(p.proposal.reviewedByModel).toBe("claude-haiku-latest");
      expect(p.proposal.redTeamVerdict?.available).toBe(true);
      expect(p.proposal.modelSelection?.red?.mode).toMatch(/^set-/);
      // Before the fix: "chosen".
      expect(p.proposal.modelSelection?.red?.servedFrom).toBeUndefined();
    }
  }, 60_000);

  // The D16 move at review time: a Green failover proposes from Red's DOWNGRADED line, so the review
  // moves Red to the cheapest model on another line of Red's own downgrade chain.  That reviewer is
  // labelled by what it is too.
  it("the reviewer the D16 move picks is labelled by membership: in neither list, no servedFrom; listed, a named fallback", async () => {
    for (const named of [[], ["gpt-6-luna"]] as const) {
      // Green gpt-6-astra -> gpt-6.1-sol, rate limited, fails over to its named gpt-6.1-terra.
      // Red Model(s) = [gpt-6.1-sol] -> gpt-6.1-terra: the proposer's line, so Red moves to gpt-6-luna.
      const seen = stubNetwork(enforceBudget("warning"), (model) => model === wire("gpt-6.1-sol"));
      await setup({
        llmModel: "gpt-6-astra",
        llmFallbackModels: ["gpt-6.1-terra"],
        redTeamLlmModel: ROTATE,
        redTeamRotationModels: ["gpt-6.1-sol"],
        redTeamFallbackModels: [...named]
      });
      const { runStrategyOnce } = await import("../src/lib/strategy");

      const result = await runStrategyOnce();

      expect(result.status).toBe("completed");
      expect(seen.green).toEqual([wire("gpt-6.1-sol"), wire("gpt-6.1-terra")]);
      expect(seen.red.length).toBeGreaterThan(0);
      for (const model of seen.red) expect(model).toBe(wire("gpt-6-luna"));
      expect(result.proposals.length).toBeGreaterThan(0);
      for (const p of result.proposals) {
        expect(p.proposal.proposedByModel).toBe("gpt-6.1-terra");
        expect(p.proposal.reviewedByModel).toBe("gpt-6-luna");
        if (named.length === 0) expect(p.proposal.modelSelection?.red?.servedFrom).toBeUndefined();
        else expect(p.proposal.modelSelection?.red?.servedFrom).toBe("named-fallback");
        // The move itself is on the card (the cheaper reviewer the run note names did not review).
        expect(p.proposal.modelSelection?.red?.skippedFallbacks).toContainEqual({
          model: "gpt-6.1-terra",
          reason: "budget downgrade not used: same model line as the proposer"
        });
      }
      // The next pass starts clean: the 429 above paused gpt-6.1-sol's lane.
      const { resetUsageBudgetCacheForTests } = await import("../src/lib/usage-budget");
      resetUsageBudgetCacheForTests();
      await clearCooldowns();
    }
  }, 120_000);

  it("a cheaper reviewer that is one of Red's named fallbacks reviews as a named fallback", async () => {
    stubNetwork(enforceBudget("warning"));
    await setup({
      llmModel: "gpt-6.1-terra",
      llmFallbackModels: [],
      redTeamLlmModel: ROTATE,
      redTeamRotationModels: ["claude-sonnet-latest"],
      redTeamFallbackModels: ["claude-haiku-latest"]
    });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    for (const p of result.proposals) {
      expect(p.proposal.reviewedByModel).toBe("claude-haiku-latest");
      expect(p.proposal.modelSelection?.red?.servedFrom).toBe("named-fallback");
    }
  }, 60_000);
});

describe("money-path-1: a Red fallback that cannot run is not a reviewer for the budget decision", () => {
  it("Green keeps its model, Red reviews, nothing is held, and the run note names the fallback that could not run", async () => {
    const seen = stubNetwork(enforceBudget("exceeded"));
    // Red's only fallback cannot run (Llama models are gone: the endpoint resolver refuses it).
    // Before the fix it counted as a reviewer: Green moved onto Haiku (Red's line), the review
    // skipped Haiku as the proposer and the fallback as unresolvable, and the opening was held.
    await setup({ llmModel: "claude-sonnet-latest", llmFallbackModels: [], redTeamLlmModel: "claude-haiku-latest", redTeamFallbackModels: ["llama-4-maverick"] });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    expect(seen.green).toEqual([wire("claude-sonnet-latest")]);
    expect(seen.red.length).toBeGreaterThan(0);
    for (const model of seen.red) expect(model).toBe(wire("claude-haiku-latest"));
    expect(await runAudits(result.runId, "strategy_red_team_unavailable")).toEqual([]);
    const enforced = await runAudits(result.runId, "usage_budget_enforced");
    expect(enforced.find((row) => row.action === "downgrade_withheld")).toMatchObject({
      sameModelLineException: { seat: "green", outcome: "not_downgraded", redReviewersUnusable: ["llama-4-maverick"], redReviewersUnusableTotal: 1 }
    });
    expect(result.downgradeWithheld?.reason).toBe(
      "Usage budget: the Green Team kept claude-sonnet-latest instead of the cheaper claude-haiku-latest, because that is the Red Team's model line (claude-haiku-latest) and the Red Team has no other reviewer it can use (llama-4-maverick has no API key or route)."
    );
    for (const p of result.proposals) {
      expect(p.proposal.proposedByModel).toBe("claude-sonnet-latest");
      expect(p.proposal.reviewedByModel).toBe("claude-haiku-latest");
      expect(p.proposal.redTeamVerdict?.available).toBe(true);
    }
  }, 60_000);
});

describe("budgetSubstituteServedFrom (receipts-2, unit)", () => {
  it("labels by membership in the stored lists, by the model's own id, and leaves out a model in neither", async () => {
    const { budgetSubstituteServedFrom } = await import("../src/lib/model-rotation");
    // A team with chosen models of its own.
    expect(budgetSubstituteServedFrom({ model: "claude-haiku-latest", chosen: ["claude-sonnet-latest", "claude-haiku-latest"], named: [] })).toBe("chosen");
    expect(budgetSubstituteServedFrom({ model: "claude-haiku-latest", chosen: ["claude-sonnet-latest"], named: ["", ROTATE, "claude-haiku-latest"] })).toBe("named-fallback");
    expect(budgetSubstituteServedFrom({ model: "claude-haiku-latest", chosen: ["claude-sonnet-latest"], named: ["gpt-6-luna"] })).toBeUndefined();
    // A chosen model listed as a named fallback too is a chosen model (as the run's chain treats it).
    expect(budgetSubstituteServedFrom({ model: "claude-haiku-latest", chosen: ["claude-haiku-latest"], named: ["claude-haiku-latest"] })).toBe("chosen");
    // The model's own id: the OpenRouter wire spelling of a chosen model is that model.
    expect(budgetSubstituteServedFrom({ model: wire("claude-haiku-latest"), chosen: ["claude-haiku-latest"], named: [] })).toBe("chosen");
    // A single-model team: its one stored model is its chosen model.
    expect(budgetSubstituteServedFrom({ model: "gpt-6-luna", chosen: ["gpt-6.1-terra"], named: ["gpt-6-luna"] })).toBe("named-fallback");
    expect(budgetSubstituteServedFrom({ model: "gpt-6-luna", chosen: ["gpt-6.1-terra"], named: [] })).toBeUndefined();
    // A team drawing from every offered model stores no chosen list: only its named list labels.
    expect(budgetSubstituteServedFrom({ model: "claude-haiku-latest", chosen: [], named: [] })).toBeUndefined();
    expect(budgetSubstituteServedFrom({ model: "claude-haiku-latest", chosen: [ROTATE], named: ["claude-haiku-latest"] })).toBe("named-fallback");
    expect(budgetSubstituteServedFrom({ model: "claude-haiku-latest", chosen: undefined, named: undefined })).toBeUndefined();
    // Not a model.
    expect(budgetSubstituteServedFrom({ model: ROTATE, chosen: [ROTATE], named: [ROTATE] })).toBeUndefined();
    expect(budgetSubstituteServedFrom({ model: "  ", chosen: [], named: [] })).toBeUndefined();
  });
});

describe("rotatingRedReviewersForBudget (money-path-1, the budget decision's view of a rotating Red)", () => {
  it("is exactly the chain the run gives Red: its set's order then its named tail, its named list, or the pool", async () => {
    const { rotatingRedReviewersForBudget } = await import("../src/lib/model-rotation");
    // Red drew from its own chosen models: the other members in draw order, then the named
    // fallbacks that are not chosen models and not the pick (owner ruling 7).
    expect(
      rotatingRedReviewersForBudget({
        redSeat: { ownerSet: true, failoverOrder: ["gpt-6-luna", "claude-haiku-latest"] },
        named: ["claude-haiku-latest", "mistral-small-latest", "gemini-4-hydrogen"],
        storedSet: ["gpt-6.1-sol", "gpt-6-luna", "claude-haiku-latest"],
        pick: "gpt-6.1-sol",
        pool: ["deepseek-flash-latest"]
      })
    ).toEqual(["gpt-6-luna", "claude-haiku-latest", "mistral-small-latest", "gemini-4-hydrogen"]);
    // Red on every offered model WITH a named list: the named list only (before the fix the pool was
    // added, counting models Red never tries).
    expect(
      rotatingRedReviewersForBudget({
        redSeat: { ownerSet: false },
        named: ["mistral-small-latest"],
        storedSet: [],
        pick: "gpt-6-luna",
        pool: ["deepseek-flash-latest", "gemini-4-hydrogen"]
      })
    ).toEqual(["mistral-small-latest"]);
    // A named list holding only a blank still turns the implicit pool chain off, as in the run.
    expect(rotatingRedReviewersForBudget({ redSeat: { ownerSet: false }, named: [""], storedSet: [], pick: "gpt-6-luna", pool: ["deepseek-flash-latest"] })).toEqual([""]);
    // Red on every offered model with NO named list: the pool it drew from.
    expect(
      rotatingRedReviewersForBudget({ redSeat: { ownerSet: false }, named: [], storedSet: [], pick: "gpt-6-luna", pool: ["deepseek-flash-latest", "gemini-4-hydrogen"] })
    ).toEqual(["deepseek-flash-latest", "gemini-4-hydrogen"]);
    expect(rotatingRedReviewersForBudget({ redSeat: { ownerSet: false }, named: undefined, storedSet: undefined, pool: undefined })).toEqual([]);
  });
});
