/**
 * ST-4692 review, lead decision D17: today's production shape must not regress.
 *
 * Production runs two Single Model seats, each with a named fallback list, and no rotation.  These
 * tests run the real loop (Green call, Red review) with only the network mocked and pin:
 *   - a run where nothing fails behaves exactly as before: the same models, the same calls, no
 *     hold, and the receipts say "single";
 *   - a Green failover onto Red's PRIMARY model line is reviewed by Red's next model on another
 *     line (the proposer never reviews its own trade, lead decision D1);
 *   - the ONLY newly held case: a Green failover onto Red's primary line when Red's own chain has
 *     nothing else on another line AND Green's named list has nothing else that serves (second
 *     review pass: Green's named list is tried with Red's only line last, d1-named-failover).
 *     Before D1 the proposer reviewed its own opening there and an approval executed under
 *     Autopilot; now the opening is held for a human.  This collision rule is a live behaviour
 *     change that predates Model Sets;
 *   - with usage-budget enforcement on (second review pass, D16): Green's downgrade onto Red's line
 *     is taken as before when Red has another reviewer, and is withheld (never a skipped cycle)
 *     when Red has none; a Green failover onto Red's DOWNGRADED line moves Red to another line.
 *
 * The primary-reviewer comparison lives in src/lib/red-team.ts (debateProposal); these tests are
 * the whole-run proof that, with it, nothing else about the production shape moved.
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
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-production-shape-${randomUUID()}.db`)}`;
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
});

// Two Single Model seats on two lines, each with a named fallback, all through OpenRouter.
const GREEN = "claude-haiku-latest";
const RED = "gpt-6-luna";
const RED_FALLBACK = "mistral-small-latest";
const GREEN_OTHER_FALLBACK = "gemini-4-hydrogen";
const wire = (model: string): string => openRouterSlugFor(model);

const PROPOSALS_JSON = JSON.stringify({
  proposals: [
    {
      symbol: "AAPL",
      side: "buy",
      type: "market",
      dollarAmount: 500,
      timeInForce: "gfd",
      marketHours: "regular_hours",
      rationale: "Production-shape proposal.",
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

const greenOk = (): Response => chat(PROPOSALS_JSON);
const redOk = (): Response => chat(JSON.stringify({ verdict: "approve", reason: "Size is fine." }));
const rateLimited = (): Response => new Response("rate limited", { status: 429 });

/** Stub the network; a seat's call is recognised by the request's trace tag, as the provider sees it. */
function stubNetwork(handlers: {
  green: (model: string) => Response;
  red: (model: string) => Response;
  other?: (href: string) => Response | undefined;
}): { green: string[]; red: string[] } {
  const seen = { green: [] as string[], red: [] as string[] };
  vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    const other = handlers.other?.(href);
    if (other) return other;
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
        return handlers.red(model);
      }
      if (model && feature === "green-team") {
        seen.green.push(model);
        return handlers.green(model);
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
  upsertConnectedAccount({ id: accountId, userId: "local", broker: "test", environment: "paper", accountNumber: "TEST", label: "Production Shape", isActive: true });
  setActiveConnectedAccount(accountId);
  setPolicy({
    ...DEFAULT_POLICY,
    systemState: "active",
    includedIndices: [],
    additionalSymbols: ["AAPL"],
    strategyAuthority: "decide",
    llmModel: GREEN,
    redTeamLlmModel: RED,
    ...policy
  });
}

/** Turn usage-budget enforcement on with every provider at `level`; returns the network handler for
 *  the usage monitor.  The caller resets the budget cache when done. */
async function enforceBudget(level: "warning" | "exceeded"): Promise<(href: string) => Response | undefined> {
  const { resetUsageBudgetCacheForTests } = await import("../src/lib/usage-budget");
  resetUsageBudgetCacheForTests();
  vi.stubEnv("USAGE_MONITOR_BASE_URL", "https://usage.example.test");
  vi.stubEnv("USAGE_INGEST_TOKEN", "test-token");
  vi.stubEnv("USAGE_BUDGET_ENFORCE", "on");
  const budgetStatus = {
    generatedAt: new Date().toISOString(),
    month: "2026-11",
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

async function resetBudget(): Promise<void> {
  const { resetUsageBudgetCacheForTests } = await import("../src/lib/usage-budget");
  resetUsageBudgetCacheForTests();
}

async function runAudits(runId: string, kind: string): Promise<Array<Record<string, unknown>>> {
  const { listAudit } = await import("../src/lib/db");
  return listAudit(8000)
    .filter((event) => event.kind === kind && (event.payload as { runId?: string })?.runId === runId)
    .map((event) => event.payload as Record<string, unknown>);
}

describe("production shape: two Single Model seats with named fallbacks, no rotation (D17)", () => {
  it("a run where nothing fails calls exactly the two configured models, holds nothing, and stamps single", async () => {
    const seen = stubNetwork({ green: () => greenOk(), red: () => redOk() });
    await setup({ llmFallbackModels: [GREEN_OTHER_FALLBACK], redTeamFallbackModels: [RED_FALLBACK] });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    expect(seen.green).toEqual([wire(GREEN)]);
    expect(result.proposals.length).toBeGreaterThan(0);
    // One review per opening, each by Red's own model; no fallback reviewer, no hold.
    expect(seen.red.length).toBe(result.proposals.length);
    for (const model of seen.red) expect(model).toBe(wire(RED));
    expect(await runAudits(result.runId, "strategy_red_team_unavailable")).toEqual([]);
    expect(await runAudits(result.runId, "model_rotation_pick")).toEqual([]);
    expect(await runAudits(result.runId, "strategy_llm_failover")).toEqual([]);
    for (const p of result.proposals) {
      expect(p.proposal.proposedByModel).toBe(GREEN);
      expect(p.proposal.reviewedByModel).toBe(RED);
      expect(p.proposal.redTeamVerdict?.available).toBe(true);
      expect(p.proposal.modelSelection?.green).toEqual({ mode: "single", attempt: 1, ...(p.proposal.modelSelection?.green?.effort ? { effort: p.proposal.modelSelection.green.effort } : {}) });
      expect(p.proposal.modelSelection?.red).toMatchObject({ mode: "single", attempt: 1 });
    }
  }, 60_000);

  it("a Green failover onto Red's primary line is reviewed by Red's next model on another line", async () => {
    const seen = stubNetwork({ green: (model) => (model === wire(GREEN) ? rateLimited() : greenOk()), red: () => redOk() });
    // Green fails over onto RED itself; Red's chain still holds Mistral on another line.
    await setup({ llmFallbackModels: [RED], redTeamFallbackModels: [RED_FALLBACK] });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    expect(seen.green).toEqual([wire(GREEN), wire(RED)]);
    // The proposer's line never reviews: every review went to Red's fallback.
    expect(seen.red).not.toContain(wire(RED));
    expect(seen.red.length).toBeGreaterThan(0);
    for (const model of seen.red) expect(model).toBe(wire(RED_FALLBACK));
    expect(await runAudits(result.runId, "strategy_red_team_unavailable")).toEqual([]);
    for (const p of result.proposals) {
      expect(p.proposal.proposedByModel).toBe(RED);
      expect(p.proposal.reviewedByModel).toBe(RED_FALLBACK);
      expect(p.proposal.redTeamVerdict?.available).toBe(true);
    }
  }, 60_000);

  it("a usage-budget downgrade that would put Red on Green's line moves Red elsewhere, and the audit says so (D16)", async () => {
    const { resetUsageBudgetCacheForTests } = await import("../src/lib/usage-budget");
    resetUsageBudgetCacheForTests();
    vi.stubEnv("USAGE_MONITOR_BASE_URL", "https://usage.example.test");
    vi.stubEnv("USAGE_INGEST_TOKEN", "test-token");
    vi.stubEnv("USAGE_BUDGET_ENFORCE", "on");
    const budgetStatus = {
      generatedAt: new Date().toISOString(),
      month: "2026-11",
      providers: ["openai", "openrouter", "anthropic", "gemini", "mistral"].map((name) => ({ name, status: "warning", monthlyBudgetUsd: 100, spentUsd: 90 })),
      summary: { totalBudgetUsd: 500, totalSpentUsd: 450, remainingUsd: 50, percentUsed: 90, overBudget: false, warning: true }
    };
    const seen = stubNetwork({
      green: () => greenOk(),
      red: () => redOk(),
      other: (href) =>
        href.startsWith("https://usage.example.test/api/budget-status")
          ? new Response(JSON.stringify(budgetStatus), { status: 200, headers: { "content-type": "application/json" } })
          : href.startsWith("https://usage.example.test")
            ? new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
            : undefined
    });
    // Green gpt-6.1-sol steps down to gpt-6.1-terra; Red gpt-5.6-sol (another line) would step down
    // to gpt-6.1-terra too, which is exactly the model Green now proposes with.
    await setup({ llmModel: "gpt-6.1-sol", redTeamLlmModel: "gpt-5.6-sol" });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    try {
      expect(result.status).toBe("completed");
      expect(seen.green).toEqual([wire("gpt-6.1-terra")]);
      expect(seen.red.length).toBeGreaterThan(0);
      for (const model of seen.red) expect(model).toBe(wire("gpt-6-luna"));
      const enforced = await runAudits(result.runId, "usage_budget_enforced");
      const downgrade = enforced.find((row) => row.action === "downgrade");
      expect(downgrade).toMatchObject({
        after: { llmModel: "gpt-6.1-terra", redTeamLlmModel: "gpt-6-luna" },
        sameModelLineException: { seat: "red", wouldHaveUsed: "gpt-6.1-terra", uses: "gpt-6-luna", outcome: "moved_to_other_line" }
      });
      expect(await runAudits(result.runId, "strategy_red_team_unavailable")).toEqual([]);
    } finally {
      resetUsageBudgetCacheForTests();
    }
  }, 60_000);

  it("the only newly held case: a Green failover onto Red's primary line when neither Red's chain nor Green's named list has anything else", async () => {
    const seen = stubNetwork({ green: (model) => (model === wire(GREEN) ? rateLimited() : greenOk()), red: () => redOk() });
    // Green's named list holds ONLY Red's model, and Red has no fallback.
    await setup({ llmFallbackModels: [RED], redTeamFallbackModels: [] });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(seen.green).toEqual([wire(GREEN), wire(RED)]);
    // No reviewer was called at all: the only one was the proposer's own model.
    expect(seen.red).toEqual([]);
    const held = await runAudits(result.runId, "strategy_red_team_unavailable");
    expect(held.length).toBeGreaterThan(0);
    expect(held[0]).toMatchObject({ heldForHuman: true });
    expect(result.proposals.length).toBeGreaterThan(0);
    for (const p of result.proposals) {
      expect(p.proposal.proposedByModel).toBe(RED);
      expect(p.proposal.redTeamVerdict?.available).toBe(false);
      expect(p.status).not.toBe("filled");
    }
  }, 60_000);

  // Second review pass, d1-named-failover: Green's named list is tried with Red's only line last.
  it("a Green failover skips past Red's only line to another named fallback, so Red still reviews", async () => {
    const seen = stubNetwork({ green: (model) => (model === wire(GREEN) ? rateLimited() : greenOk()), red: () => redOk() });
    // The owner listed Red's model FIRST; Red has no fallback, so RED proposing would hold the trade.
    await setup({ llmFallbackModels: [RED, GREEN_OTHER_FALLBACK], redTeamFallbackModels: [] });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    expect(seen.green).toEqual([wire(GREEN), wire(GREEN_OTHER_FALLBACK)]);
    expect(seen.red.length).toBeGreaterThan(0);
    for (const model of seen.red) expect(model).toBe(wire(RED));
    expect(await runAudits(result.runId, "strategy_red_team_unavailable")).toEqual([]);
    for (const p of result.proposals) {
      expect(p.proposal.proposedByModel).toBe(GREEN_OTHER_FALLBACK);
      expect(p.proposal.reviewedByModel).toBe(RED);
      expect(p.proposal.redTeamVerdict?.available).toBe(true);
    }
  }, 60_000);

  // Second review pass, d16-green-branch-new-skip: Green's downgrade onto Red's line is taken as
  // before when Red has another reviewer; the review skips Red's primary.  Never a skipped cycle.
  it("over budget, Green downgrades onto Red's line and Red's fallback on another line reviews (D16 with D1)", async () => {
    const usageMonitor = await enforceBudget("exceeded");
    const seen = stubNetwork({ green: () => greenOk(), red: () => redOk(), other: usageMonitor });
    await setup({ llmModel: "claude-sonnet-latest", llmFallbackModels: [], redTeamLlmModel: "claude-haiku-latest", redTeamFallbackModels: [RED] });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    try {
      expect(result.status).toBe("completed");
      expect(seen.green).toEqual([wire("claude-haiku-latest")]);
      expect(seen.red.length).toBeGreaterThan(0);
      for (const model of seen.red) expect(model).toBe(wire(RED));
      const enforced = await runAudits(result.runId, "usage_budget_enforced");
      expect(enforced.find((row) => row.action === "skip")).toBeUndefined();
      expect(enforced.find((row) => row.action === "downgrade")).toMatchObject({
        after: { llmModel: "claude-haiku-latest", redTeamLlmModel: "claude-haiku-latest" },
        sameModelLineException: { seat: "green", outcome: "red_reviews_from_fallbacks" }
      });
      expect(await runAudits(result.runId, "strategy_red_team_unavailable")).toEqual([]);
      for (const p of result.proposals) {
        expect(p.proposal.proposedByModel).toBe("claude-haiku-latest");
        expect(p.proposal.reviewedByModel).toBe(RED);
        expect(p.proposal.redTeamVerdict?.available).toBe(true);
      }
    } finally {
      await resetBudget();
    }
  }, 60_000);

  it("over budget with no other Red reviewer, Green is not downgraded and the run still completes, reviewed (D16)", async () => {
    const usageMonitor = await enforceBudget("exceeded");
    const seen = stubNetwork({ green: () => greenOk(), red: () => redOk(), other: usageMonitor });
    await setup({ llmModel: "claude-sonnet-latest", llmFallbackModels: [], redTeamLlmModel: "claude-haiku-latest", redTeamFallbackModels: [] });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    try {
      // Not "skipped_budget" (the first review pass skipped this cycle), and not held.
      expect(result.status).toBe("completed");
      expect(seen.green).toEqual([wire("claude-sonnet-latest")]);
      expect(seen.red.length).toBeGreaterThan(0);
      for (const model of seen.red) expect(model).toBe(wire("claude-haiku-latest"));
      const enforced = await runAudits(result.runId, "usage_budget_enforced");
      expect(enforced.find((row) => row.action === "skip")).toBeUndefined();
      expect(enforced.find((row) => row.action === "downgrade_withheld")).toMatchObject({
        sameModelLineException: { seat: "green", uses: "claude-sonnet-latest", outcome: "not_downgraded" }
      });
      // ST-4692 (owner, Dec 2, 2026: "never silently ignore anything"): the withheld downgrade is
      // also on the run the owner sees: the summary (Activity list, Run Once result), the result's
      // structured note, and the strategy_run audit.
      expect(result.downgradeWithheld).toMatchObject({ team: "green" });
      expect(result.downgradeWithheld?.reason).toContain("the Green Team kept claude-sonnet-latest");
      expect(result.modelNotes).toEqual([result.downgradeWithheld?.reason]);
      expect(result.summary).toContain(`  ${result.downgradeWithheld!.reason}`);
      expect((await runAudits(result.runId, "strategy_run"))[0]).toMatchObject({ downgradeWithheld: { team: "green" }, modelNotes: result.modelNotes });
      expect(await runAudits(result.runId, "strategy_red_team_unavailable")).toEqual([]);
      for (const p of result.proposals) {
        expect(p.proposal.proposedByModel).toBe("claude-sonnet-latest");
        expect(p.proposal.reviewedByModel).toBe("claude-haiku-latest");
      }
    } finally {
      await resetBudget();
    }
  }, 60_000);

  // Second review pass, d16-call-time-unwired: the run hands the review Red's model before the
  // downgrade, so a Green failover onto Red's DOWNGRADED line moves Red to another line instead of
  // holding the opening.
  it("a Green failover onto Red's budget-downgraded line is reviewed by the cheapest model on another line of Red's chain", async () => {
    const usageMonitor = await enforceBudget("warning");
    // Decision: Green gpt-6-astra -> gpt-6.1-sol, Red gpt-6.1-sol -> gpt-6.1-terra (no collision).
    // Green's sol is rate limited and its named fallback gpt-6.1-terra proposes: Red's line.
    const seen = stubNetwork({
      green: (model) => (model === wire("gpt-6.1-sol") ? rateLimited() : greenOk()),
      red: () => redOk(),
      other: usageMonitor
    });
    await setup({ llmModel: "gpt-6-astra", llmFallbackModels: ["gpt-6.1-terra"], redTeamLlmModel: "gpt-6.1-sol", redTeamFallbackModels: [] });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    try {
      expect(result.status).toBe("completed");
      expect(seen.green).toEqual([wire("gpt-6.1-sol"), wire("gpt-6.1-terra")]);
      expect(seen.red.length).toBeGreaterThan(0);
      for (const model of seen.red) expect(model).toBe(wire("gpt-6-luna"));
      const enforced = await runAudits(result.runId, "usage_budget_enforced");
      expect(enforced.find((row) => row.action === "red_downgrade_exception")).toMatchObject({
        outcome: "retargeted",
        proposerModel: "gpt-6.1-terra",
        before: { redTeamLlmModel: "gpt-6.1-sol" },
        downgraded: { redTeamLlmModel: "gpt-6.1-terra" },
        after: { redTeamLlmModel: "gpt-6-luna" }
      });
      expect(await runAudits(result.runId, "strategy_red_team_unavailable")).toEqual([]);
      for (const p of result.proposals) {
        expect(p.proposal.proposedByModel).toBe("gpt-6.1-terra");
        expect(p.proposal.reviewedByModel).toBe("gpt-6-luna");
        expect(p.proposal.redTeamVerdict?.available).toBe(true);
      }
    } finally {
      await resetBudget();
    }
  }, 60_000);
});
