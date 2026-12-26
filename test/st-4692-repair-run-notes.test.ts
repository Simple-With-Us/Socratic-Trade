/**
 * ST-4692 repair round (Dec 2, 2026), finding S1.  Owner: "never silently ignore anything for every
 * single part of the app, I hate it when things are silently ignored."
 *
 * A run whose Green call keeps no proposal (zero ideas, or a failed chain) used to carry the Green
 * run-time notes nowhere the owner looks: they were stamped only on proposals.  Now the run summary
 * (the Activity list, the Run Once poll, the run_failed notification) says them after the sentence
 * gap, each starting "Green Team:", and the Green llm_step audit records the chain's skips.
 * Adapted from the reviewer's probe (probe-silent/zero-proposal-run.test.ts), assertions flipped.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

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
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-st-4692-repair-run-notes-${randomUUID()}.db`)}`;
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

const GAP = "  ";
const NAMED_GREEN = "claude-haiku-latest";
const FIXED_RED = "gpt-6-luna";
const RETIRED_A = "gemini-4-argon";

function chat(content: string): Response {
  return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

function nasdaqRow(): Response {
  return new Response(
    JSON.stringify({ data: { asof: "2026-06-15", table: { rows: [{ symbol: "AAPL", lastsale: "$200", pctchange: "1%", volume: "1000000", marketCap: "3000000000000", sector: "Technology", industry: "Consumer Electronics" }] } } }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

function stubNetwork(green: () => Response): string[] {
  const seen: string[] = [];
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
      if (model && feature === "green-team") {
        seen.push(model);
        return green();
      }
      return model ? chat(JSON.stringify({ verdict: "approve", reason: "ok" })) : new Response("not found", { status: 404 });
    }
    if (href.includes("nasdaq.com")) return nasdaqRow();
    return new Response("not found", { status: 404 });
  });
  return seen;
}

async function setup(policy: Record<string, unknown>): Promise<void> {
  vi.stubEnv("OPENROUTER_API_KEY", "test-openrouter-key");
  const { DEFAULT_POLICY } = await import("../src/lib/defaults");
  const { setPolicy, upsertConnectedAccount, setActiveConnectedAccount, upsertUserApiKey } = await import("../src/lib/db");
  upsertUserApiKey("local", "openrouter", "test-openrouter-key", "fixture");
  const accountId = randomUUID();
  upsertConnectedAccount({ id: accountId, userId: "local", broker: "test", environment: "paper", accountNumber: "TEST", label: "Repair", isActive: true });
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

describe("S1: Green notes on a run that stores no proposal", () => {
  it("zero ideas: the summary names the chosen model that could not run, the named start and the blank entry", async () => {
    stubNetwork(() => chat(JSON.stringify({ proposals: [] })));
    const { LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/llm-request");
    await setup({ llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: [RETIRED_A], llmFallbackModels: ["  ", NAMED_GREEN], redTeamLlmModel: FIXED_RED });
    const { runStrategyOnce } = await import("../src/lib/strategy");
    const result = await runStrategyOnce();
    expect(result.status).toBe("no_proposals");
    expect(result.proposals.length).toBe(0);
    expect(result.summary).toContain(`${GAP}Green Team: Served by one of the fallback models, not one of the chosen models.`);
    expect(result.summary).toContain(RETIRED_A);
    expect(result.summary).toContain("(blank) (blank entry, not a model)");
    expect(result.modelNotes?.some((note) => note.startsWith("Green Team:"))).toBe(true);
    // The splitter every reader uses takes them off the summary's own text.
    const { splitRunSummaryNotes } = await import("../src/lib/run-summary-notes");
    expect(splitRunSummaryNotes(result.summary).rest).not.toContain("Green Team:");
  }, 60_000);

  it("failed chain: the failure summary and the Green llm_step audit name the entries that are not models", async () => {
    stubNetwork(() => new Response("rate limited", { status: 429 }));
    const { LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/llm-request");
    await setup({ llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: ["gemini-4-hydrogen"], llmFallbackModels: ["", "__rotate__"], redTeamLlmModel: FIXED_RED });
    const { runStrategyOnce } = await import("../src/lib/strategy");
    const result = await runStrategyOnce();
    expect(result.status).toBe("failed");
    expect(result.summary).toContain("Green Team: Fallback models skipped:");
    expect(result.summary).toContain("(blank) (blank entry, not a model)");
    expect(result.summary).toContain("(old entry) (an old setting, not a model)");
    // The failure itself is still classified on its own words, not the note's.
    const { humanizeFailureText } = await import("../src/lib/strategy-run-failure");
    expect(humanizeFailureText(result.summary)).not.toContain("budget was exhausted");
    const { listAudit } = await import("../src/lib/db");
    const steps = listAudit(8000).filter(
      (event: { kind: string; payload: unknown }) =>
        event.kind === "llm_step" && (event.payload as { runId?: string })?.runId === result.runId
    );
    const recorded = JSON.stringify(steps.map((event: { payload: unknown }) => event.payload));
    expect(recorded).toContain("(old entry)");
  }, 60_000);
});
