/**
 * ST-4692: callers that run OUTSIDE a strategy run while a seat is on Model Set.
 *
 * A seat on Model Set stores the rotation sentinel, and only a strategy run turns it into a
 * concrete model.  The framework reviewer and the strategy-tuning reviewer used to skip (or drop
 * to local rules) for as long as a set was on.  They now run on the first member of the seat's set
 * this user can actually call (`servableSeatSetMember`, ST-4692 review verify-sets-2).  A seat that
 * rotates over the whole pool has no set member, so the honest skip / local-rules path still
 * applies there.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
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

// OOS backtest is irrelevant here; "no data" keeps the tuning proposal on its plain path.
vi.mock("../src/lib/backtest", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/backtest")>();
  return { ...actual, runWalkForwardOOS: vi.fn(async () => null) };
});

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-model-set-nonrun-${randomUUID()}.db`)}`;
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_API_URL;
});

const ROTATE = "__rotate__";

/** Stub the network; returns the models requested of a provider (a fetch with no model in its
 *  body, such as a macro-data read, is not a model call).  `output` is what the model "answers". */
function stubProvider(output: unknown): string[] {
  const requested: string[] = [];
  vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    let model: unknown;
    try {
      model = (JSON.parse(String(init?.body ?? "{}")) as { model?: unknown }).model;
    } catch {
      model = undefined;
    }
    if (typeof model === "string" && model) requested.push(model);
    return new Response(JSON.stringify({ output_text: JSON.stringify(output) }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  });
  return requested;
}

const TUNING_OUTPUT = {
  summary: "Tune conservatively",
  rationale: "A set member served the review.",
  marketContext: "Macro is stable.",
  performanceReadout: "No closed-lot evidence yet.",
  proposedPrompt: "UNCHANGED",
  scoringWeights: { liquidity: null, momentum: null, value: null, quality: null, volatility: null, sentiment: null, positioning: null, diversification: null },
  policy: {
    maxOrderNotional: null,
    maxDailyNotional: null,
    maxSymbolExposurePct: null,
    maxDailyOrders: null,
    maxProposalsPerRun: null,
    runCadenceMinutes: null,
    strategyAuthority: null,
    runDuringExtendedHours: null
  },
  riskRules: { stopLossPct: null, takeProfitPct: null, trailingStopPct: null },
  cautions: [],
  confidenceScore: 70
};

describe("strategy tuning reviewer with both seats on Model Set", () => {
  async function tune(policy: Record<string, unknown>): Promise<{ requested: string[]; generatedBy: string }> {
    const userId = `tune-set-${randomUUID()}`;
    const { setPolicy, setStrategyPrompt } = await import("../src/lib/db");
    const { proposeStrategyTuning } = await import("../src/lib/strategy-tuning");
    process.env.OPENROUTER_API_KEY = "test-key";
    process.env.OPENROUTER_API_URL = "https://openrouter.ai/v1/responses";
    setStrategyPrompt("SET REVIEW STRATEGY", userId);
    setPolicy({ ...DEFAULT_POLICY, accountNumber: `TUNE-SET-${randomUUID().slice(0, 8)}`, scoringWeights: { ...DEFAULT_POLICY.scoringWeights }, ...policy }, userId);
    const requested = stubProvider(TUNING_OUTPUT);
    const proposal = await proposeStrategyTuning(userId);
    return { requested, generatedBy: proposal.generatedBy };
  }

  // CHANGED (ST-4692 review, verify-sets-2): the stand-in is now the first member this user can
  // actually CALL, not the first catalog member taken blind.  A Code CLI-only member off the Code
  // CLI route and an unmarked retired row are skipped; a custom id the owner typed is a member.
  it("reviews with the first servable member of the Red set instead of dropping to local rules", async () => {
    const out = await tune({
      llmModel: ROTATE,
      redTeamLlmModel: ROTATE,
      llmRotationModels: ["mistral-small-latest"],
      redTeamRotationModels: ["muse-wonder-1.0-contributor", "gemini-4-argon", "gemini-4-hydrogen", "gpt-6-luna"]
    });
    expect(out.requested).toEqual(["google/gemini-4-hydrogen"]);
    expect(out.generatedBy).toBe("llm");
  });

  it("a custom id and a hand-typed member are members too, served without the marker (D3)", async () => {
    const custom = await tune({ llmModel: ROTATE, redTeamLlmModel: ROTATE, redTeamRotationModels: ["custom:my-lab/custom-1", "gemini-4-hydrogen"] });
    expect(custom.requested).toHaveLength(1);
    expect(custom.requested[0]).toContain("my-lab/custom-1");
    expect(custom.requested[0]).not.toContain("custom:");
    const retired = await tune({ llmModel: ROTATE, redTeamLlmModel: ROTATE, redTeamRotationModels: ["custom:gpt-5.6-sol"] });
    expect(retired.requested).toEqual(["openai/gpt-5.6-sol"]);
  });

  it("falls to the Green set when Red draws from the whole pool (no set member to stand in)", async () => {
    const out = await tune({ llmModel: ROTATE, redTeamLlmModel: ROTATE, llmRotationModels: ["mistral-small-latest"] });
    expect(out.requested).toEqual(["mistralai/mistral-small-2603"]);
    expect(out.generatedBy).toBe("llm");
  });

  it("still degrades honestly to local rules when no seat has a set", async () => {
    const out = await tune({ llmModel: ROTATE, redTeamLlmModel: ROTATE });
    expect(out.requested).toEqual([]);
    expect(out.generatedBy).toBe("local_rules");
  });

  it("a concrete seat model still wins over a set member (unchanged)", async () => {
    const out = await tune({ llmModel: "openai/gpt-5.5", redTeamLlmModel: ROTATE, redTeamRotationModels: ["gemini-4-hydrogen"] });
    expect(out.requested).toEqual(["openai/gpt-5.5"]);
    expect(out.generatedBy).toBe("llm");
  });
});

describe("framework reviewer with the Red seat on Model Set", () => {
  async function review(policy: Record<string, unknown>): Promise<{ requested: string[]; result: { reviewed: number; skippedReason?: string }; verdict?: string }> {
    const userId = `framework-set-${randomUUID()}`;
    const { createSocraticFrameworkProposal, getSocraticFrameworkProposal, setPolicy } = await import("../src/lib/db");
    const { reviewPendingFrameworkProposals } = await import("../src/lib/framework-review");
    process.env.OPENROUTER_API_KEY = "test-key";
    setPolicy({ ...DEFAULT_POLICY, accountNumber: `FRAMEWORK-SET-${randomUUID().slice(0, 8)}`, scoringWeights: { ...DEFAULT_POLICY.scoringWeights }, ...policy }, userId);
    const id = createSocraticFrameworkProposal({ userId, subsystem: "risk", title: "t", rationale: "r", proposedChange: "tighten stop" });
    const requested = stubProvider({ reviews: [{ id, verdict: "accept", rationale: "Sound." }] });
    const result = await reviewPendingFrameworkProposals(userId);
    return { requested, result, verdict: getSocraticFrameworkProposal(id, userId)?.aiReview?.verdict };
  }

  it("reviews with the first offered member of the Red set instead of skipping", async () => {
    const out = await review({ llmModel: "openai/gpt-4.1", redTeamLlmModel: ROTATE, redTeamRotationModels: ["gemini-4-hydrogen", "gpt-6-luna"] });
    expect(out.requested).toEqual(["google/gemini-4-hydrogen"]);
    expect(out.result.reviewed).toBe(1);
    expect(out.result.skippedReason).toBeUndefined();
    expect(out.verdict).toBe("accept");
  });

  it("skips a member it cannot call instead of failing the review (verify-sets-2)", async () => {
    // A Code CLI-only first member while this user's Meta route is not Code CLI used to throw out of
    // resolveLlmEndpoint (a 500 on POST /api/socratic/framework/review).  The next member serves.
    const out = await review({ llmModel: "openai/gpt-4.1", redTeamLlmModel: ROTATE, redTeamRotationModels: ["muse-wonder-1.0-contributor", "gemini-4-hydrogen"] });
    expect(out.requested).toEqual(["google/gemini-4-hydrogen"]);
    expect(out.result.reviewed).toBe(1);
    // With nothing it can call, the review skips cleanly rather than throwing.
    const none = await review({ llmModel: "openai/gpt-4.1", redTeamLlmModel: ROTATE, redTeamRotationModels: ["muse-wonder-1.0-contributor"] });
    expect(none.requested).toEqual([]);
    expect(none.result).toMatchObject({ reviewed: 0, skippedReason: "rotation_unresolved" });
  });

  it("still skips, without calling a provider, when the Red seat draws from the whole pool", async () => {
    const out = await review({ llmModel: "openai/gpt-4.1", redTeamLlmModel: ROTATE });
    expect(out.requested).toEqual([]);
    expect(out.result).toMatchObject({ reviewed: 0, skippedReason: "rotation_unresolved" });
    expect(out.verdict).toBeUndefined();
  });

  it("never borrows Green's set for the Red reviewer", async () => {
    // No Red set: Green's set must not answer for Red (Red never borrows Green's model).
    const out = await review({ llmModel: ROTATE, llmRotationModels: ["mistral-small-latest"], redTeamLlmModel: ROTATE });
    expect(out.requested).toEqual([]);
    expect(out.result).toMatchObject({ reviewed: 0, skippedReason: "rotation_unresolved" });
  });
});
