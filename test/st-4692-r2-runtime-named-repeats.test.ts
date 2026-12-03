/**
 * ST-4692 final repair R-C, through whole strategy runs (only the network mocked): a named
 * fallback listed twice.
 *
 *   - A team holding ONE model calls a repeated named entry once per listing (the Green and Red
 *     fallback loops do not dedupe), so its receipt must NOT say the repeat was skipped as
 *     "listed more than once".  Which models it calls is unchanged.
 *   - A team drawing from two or more models dedupes its named tail (`namedFallbacksAfterSet`), so
 *     the repeat is called once and the receipt says "listed more than once".
 *
 * Both teams, the Red review inside a run and the Red review outside a run (the manual retry and
 * the approval-time re-review hand `debateProposal` the stored policy).  Every chain is traced by
 * the models the network saw.  Failures are HTTP 500s, which neither pause a provider for the
 * next attempt in the same chain nor start an OpenRouter 403/404 cooldown.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_POLICY } from "../src/lib/defaults";
import { LLM_MODEL_ROTATION_SENTINEL } from "../src/lib/llm-request";
import { openRouterSlugFor } from "../src/lib/llm-model-catalog";
import type { ModelSkipNote, TradingPolicy } from "../src/lib/types";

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
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-r2-named-repeats-${randomUUID()}.db`)}`;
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

// Catalog models, all served through OpenRouter for the owner's OpenRouter key, each on its own
// model line.
const ONE = "gemini-4-hydrogen";
const TWO = "deepseek-flash-latest";
const REPEATED = "mistral-small-latest";
const LAST = "claude-haiku-latest";
const FIXED_RED = "gpt-6-luna";
const FIXED_GREEN = "claude-haiku-latest";
const REPEAT_REASON = "listed more than once";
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
      rationale: "Served after the repeated named fallback.",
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
const serverError = (): Response => new Response("upstream error", { status: 500 });

/** Stub the network; a seat's call is recognised by the request's own trace tag (`feature`). */
function stubNetwork(handlers: { green: (model: string) => Response; red: (model: string) => Response }): { green: string[]; red: string[] } {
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
  upsertConnectedAccount({ id: accountId, userId: "local", broker: "test", environment: "paper", accountNumber: "TEST", label: "Named Repeats", isActive: true });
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

function repeatNotes(selection: unknown): ModelSkipNote[] {
  const skipped = (selection as { skippedFallbacks?: ModelSkipNote[] } | undefined)?.skippedFallbacks ?? [];
  return skipped.filter((note) => note.reason === REPEAT_REASON);
}

async function noteLines(selection: unknown): Promise<string[]> {
  const { seatModelNoteLines } = await import("../src/lib/model-note-lines");
  return seatModelNoteLines(selection);
}

describe("Green: a named fallback listed twice", () => {
  it("one model: the chain calls the repeat once per listing, and the receipt does not call it skipped", async () => {
    const seen = stubNetwork({ green: (model) => (model === wire(LAST) ? greenOk() : serverError()), red: () => redOk() });
    await setup({ llmModel: ONE, llmFallbackModels: [REPEATED, REPEATED, LAST], redTeamLlmModel: FIXED_RED });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    // Unchanged chain: the start, the repeated entry once for each listing, then the last entry.
    expect(seen.green).toEqual([wire(ONE), wire(REPEATED), wire(REPEATED), wire(LAST)]);
    expect(result.proposals.length).toBeGreaterThan(0);
    for (const p of result.proposals) {
      expect(p.proposal.proposedByModel).toBe(LAST);
      const green = p.proposal.modelSelection?.green;
      expect(green?.mode).toBe("single");
      expect(repeatNotes(green)).toEqual([]);
      for (const line of await noteLines(green)) expect(line).not.toContain(REPEAT_REASON);
    }
  }, 60_000);

  it("two chosen models: the repeat is called once, and the receipt says it was listed more than once", async () => {
    const seen = stubNetwork({ green: (model) => (model === wire(LAST) ? greenOk() : serverError()), red: () => redOk() });
    await setup({
      llmModel: LLM_MODEL_ROTATION_SENTINEL,
      llmRotationModels: [ONE, TWO],
      llmFallbackModels: [REPEATED, REPEATED, LAST],
      redTeamLlmModel: FIXED_RED
    });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    expect([...seen.green.slice(0, 2)].sort()).toEqual([wire(ONE), wire(TWO)].sort());
    expect(seen.green.slice(2)).toEqual([wire(REPEATED), wire(LAST)]);
    expect(result.proposals.length).toBeGreaterThan(0);
    for (const p of result.proposals) {
      const green = p.proposal.modelSelection?.green;
      expect(green?.servedFrom).toBe("named-fallback");
      expect(repeatNotes(green)).toEqual([{ model: REPEATED, reason: REPEAT_REASON }]);
      expect(await noteLines(green)).toContain(`Fallback models skipped: ${REPEATED} (${REPEAT_REASON}).`);
    }
  }, 60_000);
});

describe("Red: a named fallback listed twice", () => {
  it("one model, in the run and outside it: each listing is called, and no receipt calls the repeat skipped", async () => {
    const seen = stubNetwork({ green: () => greenOk(), red: (model) => (model === wire(TWO) ? redOk() : serverError()) });
    await setup({ llmModel: FIXED_GREEN, redTeamLlmModel: ONE, redTeamFallbackModels: [REPEATED, REPEATED, TWO] });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    const reviewed = result.proposals.filter((p) => p.proposal.redTeamVerdict?.available);
    expect(reviewed.length).toBeGreaterThan(0);
    // Each review walks the same chain: the start, the repeated entry once per listing, the last.
    const oneReview = [wire(ONE), wire(REPEATED), wire(REPEATED), wire(TWO)];
    expect(seen.red).toEqual(reviewed.flatMap(() => oneReview));
    for (const p of reviewed) {
      expect(p.proposal.reviewedByModel).toBe(TWO);
      const red = p.proposal.modelSelection?.red;
      expect(red?.mode).toBe("single");
      expect(repeatNotes(red)).toEqual([]);
      for (const line of await noteLines(red)) expect(line).not.toContain(REPEAT_REASON);
    }

    // Outside a run (the manual retry and the approval-time re-review hand over the stored policy).
    const { debateProposal } = await import("../src/lib/red-team");
    const { getPolicy } = await import("../src/lib/db");
    seen.red.length = 0;
    const outside = await debateProposal(reviewed[0]!.proposal, undefined, "local", getPolicy("local"));
    expect(outside.available).toBe(true);
    expect(seen.red).toEqual(oneReview);
    expect(repeatNotes(outside.selection)).toEqual([]);
  }, 60_000);

  it("two chosen models, in the run and outside it: the repeat is called once, and the receipt says it was listed more than once", async () => {
    const seen = stubNetwork({ green: () => greenOk(), red: (model) => (model === wire(TWO) ? redOk() : serverError()) });
    await setup({
      llmModel: FIXED_GREEN,
      redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL,
      redTeamRotationModels: [ONE, FIXED_RED],
      redTeamFallbackModels: [REPEATED, REPEATED, TWO]
    });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    const reviewed = result.proposals.filter((p) => p.proposal.redTeamVerdict?.available);
    expect(reviewed.length).toBe(1);
    expect([...seen.red.slice(0, 2)].sort()).toEqual([wire(ONE), wire(FIXED_RED)].sort());
    expect(seen.red.slice(2)).toEqual([wire(REPEATED), wire(TWO)]);
    const red = reviewed[0]!.proposal.modelSelection?.red;
    expect(red?.servedFrom).toBe("named-fallback");
    expect(repeatNotes(red)).toEqual([{ model: REPEATED, reason: REPEAT_REASON }]);
    expect(await noteLines(red)).toContain(`Fallback models skipped: ${REPEATED} (${REPEAT_REASON}).`);

    // Outside a run: the stored Red seat is still the draw marker, so the review resolves the set
    // itself, with the same deduped tail and the same note.
    const { debateProposal } = await import("../src/lib/red-team");
    const { getPolicy } = await import("../src/lib/db");
    await clearCooldowns();
    seen.red.length = 0;
    const outside = await debateProposal(reviewed[0]!.proposal, undefined, "local", getPolicy("local"));
    expect(outside.available).toBe(true);
    expect([...seen.red.slice(0, 2)].sort()).toEqual([wire(ONE), wire(FIXED_RED)].sort());
    expect(seen.red.slice(2)).toEqual([wire(REPEATED), wire(TWO)]);
    expect(repeatNotes(outside.selection)).toEqual([{ model: REPEATED, reason: REPEAT_REASON }]);
  }, 60_000);
});
