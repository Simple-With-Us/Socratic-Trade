/**
 * ST-4692 r3, run-time fixes (owner ruling 1, Dec 2, 2026: "never silently ignore anything", and
 * the same entry described in the same words on the Strategy page, in the save response and in the
 * run's Model Notes).
 *
 *   - W2: a named fallback listed twice ([N, N, L]) no longer makes `movedNamedFallbackNotes` claim
 *     the second listing was "tried after the other fallbacks" because of its own first copy.
 *   - W7: a stored named fallback that is not model-id text ("foo bar", a missing comma) is never
 *     sent to a provider: every chain skips it and records "not a model ID", the words the Strategy
 *     page uses for it.  Gated on every catalog id being model-id text (checked first).
 *
 * Whole strategy runs with only the network mocked; a seat's call is recognised by the request's
 * trace tag.  Failures are HTTP 500s, which neither pause a provider nor start a cooldown.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_POLICY } from "../src/lib/defaults";
import { LLM_MODEL_CATALOG, RETIRED_LLM_MODEL_CATALOG, openRouterSlugFor } from "../src/lib/llm-model-catalog";
import { LLM_MODEL_ROTATION_SENTINEL } from "../src/lib/llm-request";
import { NAMED_FALLBACK_MOVED_REASON } from "../src/lib/model-note-lines";
import { isModelIdText } from "../src/lib/model-rotation-selection";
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
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-r3-runtime-${randomUUID()}.db`)}`;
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

// Catalog models, all served through OpenRouter for the owner's OpenRouter key, each on its own line.
const ONE = "gemini-4-hydrogen";
const TWO = "deepseek-flash-latest";
const REPEATED = "mistral-small-latest";
const LAST = "claude-haiku-latest";
const FIXED_RED = "gpt-6-luna";
const FIXED_GREEN = "claude-haiku-latest";
const NOT_A_MODEL = "foo bar";
const NOT_A_MODEL_NOTE: ModelSkipNote = { model: NOT_A_MODEL, reason: "not a model ID" };
const wire = (model: string): string => openRouterSlugFor(model);

// Complete: every key the json-object completeness gate (filterRepairedProposals, over
// BULL_PROPOSAL_REQUIRED_KEYS) requires, and a playbook thesis tag.  An every-offered Green can
// draw a model served without provider-side schema enforcement (the DeepSeek rows), and that gate
// keeps an incomplete proposal on no model, so a partial fixture made those runs keep 0 proposals.
const PROPOSALS_JSON = JSON.stringify({
  proposals: [
    {
      symbol: "AAPL",
      side: "buy",
      type: "market",
      quantity: null,
      dollarAmount: 500,
      limitPrice: null,
      stopPrice: null,
      timeInForce: "gfd",
      marketHours: "regular_hours",
      rationale: "Served by the model under test.",
      tradeThesisTag: "Momentum-Breakout",
      confidenceScore: 55,
      autonomyOverride: null,
      bracketStopLoss: null,
      bracketTakeProfit: null,
      exitPlan: null,
      stopPlan: null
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

/** Stub the network; every model a seat's call names is recorded, whatever it is. */
function stubNetwork(handlers: { green: (model: string) => Response; red: (model: string) => Response }): { green: string[]; red: string[]; all: string[] } {
  const seen = { green: [] as string[], red: [] as string[], all: [] as string[] };
  vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    if (href.includes("nasdaq.com")) return nasdaqRow();
    let model = "";
    let feature = "";
    try {
      const parsed = JSON.parse(init?.body ? String(init.body) : "{}") as { model?: unknown; trace?: { feature?: unknown } };
      model = typeof parsed.model === "string" ? parsed.model : "";
      feature = typeof parsed.trace?.feature === "string" ? parsed.trace.feature : "";
    } catch {
      model = "";
    }
    if (model) seen.all.push(model);
    if (model && feature === "red-team") {
      seen.red.push(model);
      return handlers.red(model);
    }
    if (model && feature === "green-team") {
      seen.green.push(model);
      return handlers.green(model);
    }
    return model ? chat("{}") : new Response("not found", { status: 404 });
  });
  return seen;
}

async function setup(policy: Partial<TradingPolicy>): Promise<void> {
  vi.stubEnv("OPENROUTER_API_KEY", "test-openrouter-key");
  const { setPolicy, upsertConnectedAccount, setActiveConnectedAccount, upsertUserApiKey } = await import("../src/lib/db");
  upsertUserApiKey("local", "openrouter", "test-openrouter-key", "fixture");
  const accountId = randomUUID();
  upsertConnectedAccount({ id: accountId, userId: "local", broker: "test", environment: "paper", accountNumber: "TEST", label: "R3 Runtime", isActive: true });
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

function skipped(selection: unknown): ModelSkipNote[] {
  return (selection as { skippedFallbacks?: ModelSkipNote[] } | undefined)?.skippedFallbacks ?? [];
}

async function noteLines(selection: unknown): Promise<string[]> {
  const { seatModelNoteLines } = await import("../src/lib/model-note-lines");
  return seatModelNoteLines(selection);
}

describe("W2: movedNamedFallbackNotes matches listings by occurrence", () => {
  it("a list ordered as listed moves nothing, repeats included", async () => {
    const { movedNamedFallbackNotes } = await import("../src/lib/model-rotation");
    expect(movedNamedFallbackNotes(["N", "N", "L"], ["N", "N", "L"])).toEqual([]);
    expect(movedNamedFallbackNotes(["N", " N ", "", "L"], ["N", "N", "L"])).toEqual([]);
    expect(movedNamedFallbackNotes(["A", "N", "A", "N"], ["A", "N", "A", "N"])).toEqual([]);
  });

  it("a real move still notes exactly the moved entry", async () => {
    const { movedNamedFallbackNotes } = await import("../src/lib/model-rotation");
    expect(movedNamedFallbackNotes(["R", "A", "B"], ["A", "B", "R"])).toEqual([{ model: "R", reason: NAMED_FALLBACK_MOVED_REASON }]);
    // A repeated entry that did not move is not noted beside the one that did.
    expect(movedNamedFallbackNotes(["N", "N", "R", "L"], ["N", "N", "L", "R"])).toEqual([{ model: "R", reason: NAMED_FALLBACK_MOVED_REASON }]);
    // The r2 verifier's case: [N, A, N] tried as [A, N, N] still notes N.
    expect(movedNamedFallbackNotes(["N", "A", "N"], ["A", "N", "N"])).toEqual([{ model: "N", reason: NAMED_FALLBACK_MOVED_REASON }]);
    expect(movedNamedFallbackNotes(["R", "A"], ["A", "R"], "custom reason")).toEqual([{ model: "R", reason: "custom reason" }]);
  });

  it("one-model Green, Red on gpt-6-luna, fallbacks [mistral, mistral, haiku], nothing fails: no moved note anywhere", async () => {
    const seen = stubNetwork({ green: () => greenOk(), red: () => redOk() });
    await setup({ llmModel: ONE, llmFallbackModels: [REPEATED, REPEATED, LAST], redTeamLlmModel: FIXED_RED });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    expect(seen.green).toEqual([wire(ONE)]);
    expect(result.proposals.length).toBeGreaterThan(0);
    for (const p of result.proposals) {
      const green = p.proposal.modelSelection?.green;
      expect(green?.mode).toBe("single");
      expect(green?.skippedFallbacks).toBeUndefined();
      for (const line of await noteLines(green)) expect(line).not.toContain("tried after");
    }
  }, 60_000);

  it("every-offered Green with the same fallbacks, nothing fails: no moved note", async () => {
    stubNetwork({ green: () => greenOk(), red: () => redOk() });
    await setup({ llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: [], llmFallbackModels: [REPEATED, REPEATED, LAST], redTeamLlmModel: FIXED_RED });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    expect(result.proposals.length).toBeGreaterThan(0);
    for (const p of result.proposals) {
      const green = p.proposal.modelSelection?.green;
      expect(skipped(green).filter((note) => note.reason === NAMED_FALLBACK_MOVED_REASON)).toEqual([]);
      for (const line of await noteLines(green)) expect(line).not.toContain("tried after");
    }
  }, 60_000);
});

describe("W7: a named fallback that is not model-id text", () => {
  it("gate: every catalog id, offered or retired, every spelling the catalog stores, is model-id text", () => {
    const refused: string[] = [];
    for (const row of [...LLM_MODEL_CATALOG, ...RETIRED_LLM_MODEL_CATALOG]) {
      const ids = [
        row.displaySlug,
        row.openRouterSlug,
        row.nativeSlug,
        row.expectedLatestSlug,
        row.migrateSelectionsTo,
        openRouterSlugFor(row.displaySlug),
        ...(row.aliases ?? []),
        ...(row.predecessors ?? [])
      ].filter((id): id is string => typeof id === "string" && id !== "");
      for (const id of ids) if (!isModelIdText(id)) refused.push(`${row.displaySlug}: ${JSON.stringify(id)}`);
    }
    expect(refused).toEqual([]);
  });

  it("notAModelNamedEntryNote names it in the page's words, cut to 64 characters", async () => {
    const { notAModelNamedEntryNote, namedFallbackEntryNotes, namedFallbacksAfterSet, namedFallbackModelEntries } = await import("../src/lib/model-rotation");
    expect(notAModelNamedEntryNote(NOT_A_MODEL)).toEqual(NOT_A_MODEL_NOTE);
    expect(notAModelNamedEntryNote(`  ${NOT_A_MODEL} `)).toEqual(NOT_A_MODEL_NOTE);
    expect(notAModelNamedEntryNote("gemini-4-neon claude-haiku-latest")).toEqual({ model: "gemini-4-neon claude-haiku-latest", reason: "not a model ID" });
    const long = `a b${"c".repeat(80)}`;
    expect(notAModelNamedEntryNote(long)).toEqual({ model: `${long.slice(0, 61)}...`, reason: "not a model ID" });
    // Model ids keep passing, the catalog's spellings and an over-long model id too (runs still
    // call that one until the next save drops it, as the page says).
    for (const id of [LAST, wire(LAST), "openai/gpt-6.1-sol", "my-lab/model-z", `lab/${"m".repeat(61)}`]) expect(notAModelNamedEntryNote(id)).toBeUndefined();
    expect(namedFallbackEntryNotes([NOT_A_MODEL, LAST, ""])).toEqual([NOT_A_MODEL_NOTE, { model: "(blank)", reason: "blank entry, not a model" }]);
    expect(namedFallbacksAfterSet({ named: [NOT_A_MODEL, LAST], storedSet: [ONE, TWO], pick: ONE })).toEqual([LAST]);
    expect(namedFallbackModelEntries([NOT_A_MODEL, LAST])).toEqual([LAST]);
  });

  it("Red's chain is not counted as a second Red line for Green's D1 reorder", async () => {
    const { orderGreenNamedFallbacksForRed } = await import("../src/lib/model-rotation");
    // Red can review only on gpt-6-luna's line (its one model, and a named entry it never calls),
    // so Green's fallback on that line goes last.
    expect(orderGreenNamedFallbacksForRed({ fallbacks: ["openai/gpt-6-luna", LAST], redPrimary: FIXED_RED, redChain: [NOT_A_MODEL, " "] })).toEqual([
      LAST,
      "openai/gpt-6-luna"
    ]);
    // A real second Red line still leaves the order alone.
    expect(orderGreenNamedFallbacksForRed({ fallbacks: ["openai/gpt-6-luna", LAST], redPrimary: FIXED_RED, redChain: [TWO] })).toEqual([
      "openai/gpt-6-luna",
      LAST
    ]);
  });

  it("a named start never starts at it and records it", async () => {
    stubNetwork({ green: () => greenOk(), red: () => redOk() });
    await setup({ llmModel: FIXED_GREEN, redTeamLlmModel: FIXED_RED });
    const { planNamedFallbackStart, usableNamedFallbackModels } = await import("../src/lib/model-rotation");
    const start = planNamedFallbackStart({ named: [NOT_A_MODEL, LAST], storedSet: [ONE, TWO], seat: "green", userId: "local" });
    expect(start.model).toBe(LAST);
    expect(start.skipped).toEqual([NOT_A_MODEL_NOTE]);
    expect(usableNamedFallbackModels({ named: [NOT_A_MODEL, LAST], storedSet: [ONE, TWO], seat: "green", userId: "local" })).toEqual([LAST]);
  });

  it("one-model Green: never called, and the receipt and Model Notes say why", async () => {
    const seen = stubNetwork({ green: (model) => (model === wire(LAST) ? greenOk() : serverError()), red: () => redOk() });
    await setup({ llmModel: ONE, llmFallbackModels: [NOT_A_MODEL, LAST], redTeamLlmModel: FIXED_RED });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    expect(seen.green).toEqual([wire(ONE), wire(LAST)]);
    expect(seen.all).not.toContain(NOT_A_MODEL);
    expect(result.proposals.length).toBeGreaterThan(0);
    for (const p of result.proposals) {
      const green = p.proposal.modelSelection?.green;
      expect(p.proposal.proposedByModel).toBe(LAST);
      expect(skipped(green)).toContainEqual(NOT_A_MODEL_NOTE);
      expect(await noteLines(green)).toContain(`Fallback models skipped: ${NOT_A_MODEL} (not a model ID).`);
    }
    const { isOpenRouterModelCoolingDownForUser } = await import("../src/lib/model-rotation");
    expect(isOpenRouterModelCoolingDownForUser(NOT_A_MODEL, Date.now(), "local")).toBe(false);
  }, 60_000);

  it("Green drawing from two chosen models: the named tail skips it", async () => {
    const seen = stubNetwork({ green: (model) => (model === wire(LAST) ? greenOk() : serverError()), red: () => redOk() });
    await setup({ llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: [ONE, TWO], llmFallbackModels: [NOT_A_MODEL, LAST], redTeamLlmModel: FIXED_RED });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    expect([...seen.green.slice(0, 2)].sort()).toEqual([wire(ONE), wire(TWO)].sort());
    expect(seen.green.slice(2)).toEqual([wire(LAST)]);
    expect(seen.all).not.toContain(NOT_A_MODEL);
    for (const p of result.proposals) {
      const green = p.proposal.modelSelection?.green;
      expect(skipped(green)).toContainEqual(NOT_A_MODEL_NOTE);
      expect(await noteLines(green)).toContain(`Fallback models skipped: ${NOT_A_MODEL} (not a model ID).`);
    }
  }, 60_000);

  it("Red, one model and two chosen models, in the run and outside it: never called, and recorded", async () => {
    for (const red of [
      { redTeamLlmModel: ONE },
      { redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL, redTeamRotationModels: [ONE, FIXED_RED] }
    ] as Array<Partial<TradingPolicy>>) {
      await clearCooldowns();
      const seen = stubNetwork({ green: () => greenOk(), red: (model) => (model === wire(TWO) ? redOk() : serverError()) });
      await setup({ llmModel: FIXED_GREEN, ...red, redTeamFallbackModels: [NOT_A_MODEL, TWO] });
      const { runStrategyOnce } = await import("../src/lib/strategy");

      const result = await runStrategyOnce();

      expect(result.status).toBe("completed");
      const reviewed = result.proposals.filter((p) => p.proposal.redTeamVerdict?.available);
      expect(reviewed.length).toBeGreaterThan(0);
      expect(seen.all).not.toContain(NOT_A_MODEL);
      for (const p of reviewed) {
        expect(p.proposal.reviewedByModel).toBe(TWO);
        const selection = p.proposal.modelSelection?.red;
        expect(skipped(selection)).toContainEqual(NOT_A_MODEL_NOTE);
        expect(await noteLines(selection)).toContain(`Fallback models skipped: ${NOT_A_MODEL} (not a model ID).`);
      }

      // Outside a run (the manual retry and the approval-time re-review hand over the stored policy).
      const { debateProposal } = await import("../src/lib/red-team");
      const { getPolicy } = await import("../src/lib/db");
      await clearCooldowns();
      seen.all.length = 0;
      const outside = await debateProposal(reviewed[0]!.proposal, undefined, "local", getPolicy("local"));
      expect(outside.available).toBe(true);
      expect(seen.all).not.toContain(NOT_A_MODEL);
      expect(skipped(outside.selection)).toContainEqual(NOT_A_MODEL_NOTE);
    }
  }, 120_000);
});
