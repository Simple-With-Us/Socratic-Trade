/**
 * ST-4692, owner ruling 7 (Dec 2, 2026), through a whole strategy run (only the network mocked):
 *
 *   - a team whose chosen models cannot start starts at its named fallbacks (Green and Red);
 *   - Red's named fallback on the proposer's model line is skipped with a recorded reason;
 *   - the proposal stamp, the completed Green step and the per-run ops view say whether a chosen
 *     model or a named fallback served (`servedFrom`);
 *   - every run-time skip is on the receipt (owner: "never silently ignore anything"), also when
 *     the call served: blank or old named entries, chosen models that could not run.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_POLICY } from "../src/lib/defaults";
import { LLM_MODEL_ROTATION_SENTINEL } from "../src/lib/llm-request";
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
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-named-fallback-run-${randomUUID()}.db`)}`;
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

// Catalog models, all served through OpenRouter for the owner's OpenRouter key.
const X = "gemini-4-hydrogen";
const Y = "mistral-small-latest";
// Red's named fallback (a reviewer) and Green's named fallback (a proposer that answers with the
// proposals list the fixture sends).
const NAMED = "deepseek-flash-latest";
const NAMED_GREEN = "claude-haiku-latest";
const FIXED_RED = "gpt-6-luna";
const FIXED_GREEN = "claude-haiku-latest";
// Unmarked retired catalog rows: never served as a chosen model, so a list of them has no model
// that can start.  (A named fallback runs as typed, lead decision D3, so one of these CAN start as
// a named fallback; the fail-closed case uses a Code CLI-only model, which cannot run on this route.)
const RETIRED_A = "gemini-4-argon";
const RETIRED_B = "gpt-5.6-luna";
const CLI_ONLY = "muse-wonder-1.0-contributor";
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
      rationale: "Served by a named fallback or a chosen model.",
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

/** Stub the network; a seat's call is recognised by the request's own trace tag (`feature`). */
function stubNetwork(handlers: { green: (model: string, call: number) => Response; red: (model: string, call: number) => Response }): {
  green: string[];
  red: string[];
} {
  const seen = { green: [] as string[], red: [] as string[] };
  vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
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
        return handlers.red(model, seen.red.length);
      }
      if (model && feature === "green-team") {
        seen.green.push(model);
        return handlers.green(model, seen.green.length);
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
  upsertConnectedAccount({ id: accountId, userId: "local", broker: "test", environment: "paper", accountNumber: "TEST", label: "Named Fallbacks", isActive: true });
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

describe("Green: ruling 7 in a run", () => {
  it("a Green list with no model that can start starts at the named fallback, and every record says so", async () => {
    const seen = stubNetwork({ green: () => greenOk(), red: () => redOk() });
    await setup({ llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: [RETIRED_A], llmFallbackModels: [NAMED_GREEN], redTeamLlmModel: FIXED_RED });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    // Before ruling 7 this run failed closed with "no servable member".
    expect(result.status).toBe("completed");
    expect(seen.green).toEqual([wire(NAMED_GREEN)]);
    expect(result.proposals.length).toBeGreaterThan(0);
    for (const p of result.proposals) {
      expect(p.proposal.proposedByModel).toBe(NAMED_GREEN);
      expect(p.proposal.modelSelection?.green).toMatchObject({
        mode: "set-thin-history",
        ownerSet: true,
        attempt: 1,
        servedFrom: "named-fallback",
        unservableMembers: [{ model: RETIRED_A, reason: "no longer offered" }]
      });
    }
    const picks = await runAudits(result.runId, "model_rotation_pick");
    expect(picks.find((row) => row.seat === "green")).toMatchObject({ model: NAMED_GREEN, startedAtNamedFallback: true, servedFrom: "named-fallback" });
    const steps = await runAudits(result.runId, "llm_step");
    expect(steps.find((row) => row.step === "bull" && row.status === "completed")).toMatchObject({ servedFrom: "named-fallback" });
    // The per-run ops view: the run summary and the proposal detail.
    const { buildOpsRunDetail } = await import("../src/lib/ops-runs");
    const detail = await buildOpsRunDetail(result.runId);
    expect(detail.ok).toBe(true);
    if (!detail.ok) return;
    expect(detail.payload.run.llm.green.servedFrom).toBe("named-fallback");
    expect(detail.payload.proposals[0]?.modelSelection.green).toMatchObject({
      servedFrom: "named-fallback",
      unservableMembers: [{ model: RETIRED_A, reason: "no longer offered" }]
    });
  }, 45_000);

  it("when neither a chosen model nor a named fallback can start, the run fails closed naming both", async () => {
    const seen = stubNetwork({ green: () => greenOk(), red: () => redOk() });
    await setup({ llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: [RETIRED_A], llmFallbackModels: [CLI_ONLY], redTeamLlmModel: FIXED_RED });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("failed");
    expect(seen.green).toEqual([]);
    expect(result.summary).toContain(`No model in the Green Model(s) list can run: ${RETIRED_A} (no longer offered).`);
    expect(result.summary).toContain(`No named fallback can run either: ${CLI_ONLY} (not available on this route).`);
  }, 45_000);

  it("a chosen model that serves is stamped as chosen; after every chosen model fails a named fallback is stamped as named", async () => {
    const chosen = stubNetwork({ green: () => greenOk(), red: () => redOk() });
    await setup({ llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: [X, Y], llmFallbackModels: [NAMED_GREEN], redTeamLlmModel: FIXED_RED });
    const { runStrategyOnce } = await import("../src/lib/strategy");
    const first = await runStrategyOnce();
    expect(first.status).toBe("completed");
    expect(chosen.green).toHaveLength(1);
    expect(first.proposals.length).toBeGreaterThan(0);
    for (const p of first.proposals) expect(p.proposal.modelSelection?.green?.servedFrom).toBe("chosen");
    expect((await runAudits(first.runId, "llm_step")).find((row) => row.step === "bull" && row.status === "completed")).toMatchObject({ servedFrom: "chosen" });

    await clearCooldowns();
    const named = stubNetwork({ green: (model) => (model === wire(NAMED_GREEN) ? greenOk() : rateLimited()), red: () => redOk() });
    const second = await runStrategyOnce();
    expect(second.status).toBe("completed");
    expect(named.green.slice(-1)).toEqual([wire(NAMED_GREEN)]);
    expect(second.proposals.length).toBeGreaterThan(0);
    for (const p of second.proposals) {
      expect(p.proposal.proposedByModel).toBe(NAMED_GREEN);
      expect(p.proposal.modelSelection?.green?.servedFrom).toBe("named-fallback");
    }
  }, 90_000);

  it("blank and old entries of the named list are recorded on the stamp even though the run served", async () => {
    stubNetwork({ green: (model) => (model === wire(NAMED_GREEN) ? greenOk() : rateLimited()), red: () => redOk() });
    await setup({
      llmModel: LLM_MODEL_ROTATION_SENTINEL,
      llmRotationModels: [X],
      llmFallbackModels: ["", LLM_MODEL_ROTATION_SENTINEL, NAMED_GREEN],
      redTeamLlmModel: FIXED_RED
    });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    expect(result.proposals.length).toBeGreaterThan(0);
    for (const p of result.proposals) {
      expect(p.proposal.modelSelection?.green?.servedFrom).toBe("named-fallback");
      expect(p.proposal.modelSelection?.green?.skippedFallbacks).toEqual([
        { model: "(blank)", reason: "blank entry, not a model" },
        { model: "(old entry)", reason: "an old setting, not a model" }
      ]);
    }
  }, 45_000);
});

describe("Red: ruling 7 in a run", () => {
  it("a Red list whose only runnable model is the proposer's line starts at the named fallback, never a self-review", async () => {
    const seen = stubNetwork({ green: () => greenOk(), red: () => redOk() });
    await setup({
      llmModel: FIXED_GREEN,
      redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL,
      // Green's own model and a retired tick: Red has no reviewer but the proposer.
      redTeamRotationModels: [FIXED_GREEN, RETIRED_B],
      // Green's model in the named list is skipped (D1); NAMED reviews.
      redTeamFallbackModels: [FIXED_GREEN, NAMED]
    });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    expect(seen.red.length).toBeGreaterThan(0);
    for (const model of seen.red) expect(model).toBe(wire(NAMED));
    expect(seen.red).not.toContain(wire(FIXED_GREEN));
    const reviewed = result.proposals.filter((p) => p.proposal.redTeamVerdict?.available);
    expect(reviewed.length).toBeGreaterThan(0);
    for (const p of reviewed) {
      expect(p.proposal.reviewedByModel).toBe(NAMED);
      expect(p.proposal.modelSelection?.red).toMatchObject({
        ownerSet: true,
        servedFrom: "named-fallback",
        unservableMembers: [
          { model: FIXED_GREEN, reason: "same model line as the proposer" },
          { model: RETIRED_B, reason: "no longer offered" }
        ],
        skippedFallbacks: [{ model: FIXED_GREEN, reason: "one of the chosen models" }]
      });
    }
    expect(await runAudits(result.runId, "strategy_red_team_unavailable")).toEqual([]);
    const { buildOpsRunDetail, buildOpsRunsList } = await import("../src/lib/ops-runs");
    const detail = await buildOpsRunDetail(result.runId);
    if (!detail.ok) throw new Error("ops detail failed");
    expect(detail.payload.run.llm.red.servedFrom).toEqual({ chosen: 0, namedFallback: reviewed.length });
    // The run list reads the same from its own query of the stored proposals.
    const list = await buildOpsRunsList({ mode: "list", sinceRaw: null, untilRaw: null, limit: 50 });
    if (!list.ok) throw new Error("ops list failed");
    const listed = list.payload.runs.find((run) => run.id === result.runId);
    expect(listed?.llm.red.servedFrom).toEqual({ chosen: 0, namedFallback: reviewed.length });
  }, 45_000);

  it("a Red reviewer drawn from the chosen models is stamped as chosen", async () => {
    stubNetwork({ green: () => greenOk(), red: () => redOk() });
    await setup({ llmModel: FIXED_GREEN, redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL, redTeamRotationModels: [X, Y], redTeamFallbackModels: [NAMED] });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    const reviewed = result.proposals.filter((p) => p.proposal.redTeamVerdict?.available);
    expect(reviewed.length).toBeGreaterThan(0);
    for (const p of reviewed) expect(p.proposal.modelSelection?.red?.servedFrom).toBe("chosen");
  }, 45_000);
});

it("stamps the concrete Green model from a router reply and skips an otherwise matching Red primary", async () => {
  const router = "openrouter/openrouter/auto";
  const reported = wire(FIXED_RED);
  const seen = stubNetwork({
    green: () => new Response(JSON.stringify({
      model: reported,
      choices: [{ finish_reason: "stop", message: { content: PROPOSALS_JSON } }]
    }), { status: 200, headers: { "content-type": "application/json" } }),
    red: () => redOk()
  });
  await setup({ llmModel: router, redTeamLlmModel: FIXED_RED, redTeamFallbackModels: [NAMED] });
  const { runStrategyOnce } = await import("../src/lib/strategy");

  const result = await runStrategyOnce();

  expect(seen.green).toEqual(["openrouter/auto"]);
  expect(seen.red.length).toBeGreaterThan(0);
  expect(seen.red.every((model) => model === wire(NAMED))).toBe(true);
  expect(result.proposals.length).toBeGreaterThan(0);
  expect(result.proposals.every((row) => row.proposal.proposedByModel === reported)).toBe(true);
});
