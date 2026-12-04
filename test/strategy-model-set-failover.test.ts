/**
 * ST-4692: a seat on a MODEL SET, through a whole strategy run.
 *
 * Owner, Nov 29, 2026: "When users use a set instead of a single model ... another model among
 * the set selected should be chosen."  Owner ruling 7, Dec 2, 2026 (replacing "no named fallbacks
 * with a set"): "can still have named fallbacks optionally though should fallback to other options
 * within the list before the fallback options that are optionally listed."  These tests run the
 * real loop (rotation pick, Green call, Red review) with only the network mocked, and pin:
 *   - the Green chain tries the other members of the owner's set first, then the named list in
 *     its order, and never the default pool;
 *   - a one-model set's named fallbacks follow it, as for a single model;
 *   - a custom model id in a set is called on the wire and serves the run;
 *   - a Red set fails over inside the set, with a durable `red_team_llm_failover` audit per hop;
 *   - the usage rows and the proposal stamp say which set the seat drew from and how.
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
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-model-set-failover-${randomUUID()}.db`)}`;
});

async function clearCooldowns(): Promise<void> {
  const { clearOpenRouterModelCooldowns } = await import("../src/lib/model-rotation");
  const { resetLlmProviderCooldownsForTests } = await import("../src/lib/llm-provider-cooldown");
  // The in-process failure streaks (lead decision D5) must not carry from one test into the next.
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
const NAMED = "deepseek-flash-latest"; // a NAMED fallback outside every set below
const FIXED_RED = "gpt-6-luna";
const FIXED_GREEN = "claude-haiku-latest";
const CUSTOM = "my-lab/custom-green-1";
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
      rationale: "Served by a member of the model set.",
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
const accessDenied = (): Response =>
  new Response(JSON.stringify({ error: { message: "Your OpenRouter key doesn't have access to this model or region." } }), {
    status: 403,
    headers: { "content-type": "application/json" }
  });

/**
 * Stub the network.  A seat's call is recognised by the request's own trace tag (`feature`), the
 * same field the app sends to the provider: "green-team" is the Green proposal call, "red-team"
 * the review.  Anything else that reaches the provider (the post-mortem pass, a credits check) is
 * neither seat's call: it gets a plain refusal and is not counted, so a straggler from one run
 * can never be mistaken for a Green attempt.
 */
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
      // Another completion (the post-mortem pass): a harmless empty answer, so it can neither
      // look like a seat's failure nor start a provider cooldown that would leak into a later test.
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
  upsertConnectedAccount({ id: accountId, userId: "local", broker: "test", environment: "paper", accountNumber: "TEST", label: "Model Set", isActive: true });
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

async function usageRows(runId: string, context: string): Promise<Array<Record<string, unknown>>> {
  const { getDb } = await import("../src/lib/db");
  return getDb()
    .prepare("SELECT model, seat, selection_mode, attempt_index, latency_ms, status, reasoning_effort FROM llm_usage WHERE run_id = ? AND context = ? ORDER BY rowid ASC")
    .all(runId, context) as Array<Record<string, unknown>>;
}

describe("Green seat on a model set", () => {
  // Title changed for owner ruling 7 (was "..., never to the named fallback, ..."); the
  // expectations are unchanged: the other member serves, so the named fallback is never reached.
  it("fails over to the other member of the set before the named fallback, and records the set", async () => {
    // The FIRST Green call fails whatever model it is; the second serves.  No rng is stubbed: the
    // assertions hold for either draw order.
    const seen = stubNetwork({ green: (_model, call) => (call === 1 ? rateLimited() : greenOk()), red: () => redOk() });
    await setup({ llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: [X, Y], llmFallbackModels: [NAMED], redTeamLlmModel: FIXED_RED });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    // Exactly the two set members were called, each once, and the named fallback never.
    expect([...seen.green].sort()).toEqual([wire(X), wire(Y)].sort());
    expect(seen.green).not.toContain(wire(NAMED));
    const servedWire = seen.green[1]!;
    const failedWire = seen.green[0]!;
    const served = servedWire === wire(X) ? X : Y;
    const failed = failedWire === wire(X) ? X : Y;
    // The hop is audited, from one set member to the other.
    const hops = await runAudits(result.runId, "strategy_llm_failover");
    expect(hops).toHaveLength(1);
    expect(hops[0]).toMatchObject({ step: "bull", fromModel: failedWire, toModel: servedWire, httpStatus: 429 });
    // The pick audit names the mode, the picked model's history, and the owner's selection.
    const picks = await runAudits(result.runId, "model_rotation_pick");
    expect(picks).toHaveLength(1);
    expect(picks[0]).toMatchObject({ seat: "green", model: failed, mode: "thin-history", historyCount: 0, selection: [X, Y], selectionFallback: false });
    // Every proposal is attributed to the member that served, with the selection receipt.
    expect(result.proposals.length).toBeGreaterThan(0);
    for (const p of result.proposals) {
      expect(p.proposal.proposedByModel).toBe(served);
      // ST-4692 review: the stamp also says the seat drew from the owner's own set.
      expect(p.proposal.modelSelection?.green).toMatchObject({ mode: "set-thin-history", set: [X, Y], attempt: 2, failoverFrom: failed, ownerSet: true });
      // The fixed Red seat is a single model.
      expect(p.proposal.modelSelection?.red).toMatchObject({ mode: "single", attempt: 1 });
      expect(p.proposal.reviewedByModel).toBe(FIXED_RED);
    }
    // The ledger row of the call that served: seat, run, set mode, second endpoint, wall clock.
    const greenRows = await usageRows(result.runId, "strategy");
    expect(greenRows).toHaveLength(1);
    expect(greenRows[0]).toMatchObject({ model: servedWire, seat: "green", selection_mode: "set-thin-history", attempt_index: 2, status: "success" });
    expect(greenRows[0]!.latency_ms as number).toBeGreaterThanOrEqual(0);
    // ...and that call is now the served model's history, so the next thin-history draw sees it.
    const { modelSetHistoryCounts } = await import("../src/lib/model-rotation");
    expect(modelSetHistoryCounts("local", "green").get(served)).toBe(1);
    expect(modelSetHistoryCounts("local", "green").get(failed)).toBeUndefined();
    // Lead decision D5: the failed member's failure streak grew by one; the member that answered has none.
    const { rotationMemberFailureStreak } = await import("../src/lib/model-rotation-failure-streak");
    expect(rotationMemberFailureStreak({ userId: "local", seat: "green", model: failed })).toBe(1);
    expect(rotationMemberFailureStreak({ userId: "local", seat: "green", model: served })).toBe(0);
  }, 45_000);

  // CHANGED EXPECTATION (owner ruling 7, Dec 2, 2026: "can still have named fallbacks optionally
  // though should fallback to other options within the list before the fallback options that are
  // optionally listed"; "A single chosen model behaves as today: its named fallbacks follow it").
  // Was "a one-model set has no failover: the named fallback list is ignored, so the run fails
  // closed", with seen.green [X] and no failover audit.  The run still fails here (every model is
  // rate limited), but only after the named fallback was tried.
  it("a one-model set's named fallbacks follow it, so the run fails only after the named list", async () => {
    const seen = stubNetwork({ green: () => rateLimited(), red: () => redOk() });
    await setup({ llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: [X], llmFallbackModels: [NAMED], redTeamLlmModel: FIXED_RED });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("failed");
    expect(seen.green).toEqual([wire(X), wire(NAMED)]);
    expect(result.proposals).toHaveLength(0);
    const hops = await runAudits(result.runId, "strategy_llm_failover");
    expect(hops).toHaveLength(1);
    expect(hops[0]).toMatchObject({ step: "bull", fromModel: wire(X), toModel: wire(NAMED) });
  }, 45_000);

  // Owner ruling 7: every chosen model first (in the draw order of the method), then the named
  // fallbacks in the order listed, and nothing else.  A named entry that is itself a chosen model
  // is not tried twice.
  it("tries every model of the set before the named fallbacks, then the named list in its order", async () => {
    const NAMED_2 = FIXED_GREEN;
    const seen = stubNetwork({ green: (model) => (model === wire(NAMED_2) ? greenOk() : rateLimited()), red: () => redOk() });
    await setup({
      llmModel: LLM_MODEL_ROTATION_SENTINEL,
      llmRotationModels: [X, Y],
      llmFallbackModels: [NAMED, Y, NAMED_2],
      redTeamLlmModel: FIXED_RED
    });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    // Both set members first, in either draw order; then NAMED, then NAMED_2 (Y is not repeated).
    expect(seen.green).toHaveLength(4);
    expect([...seen.green.slice(0, 2)].sort()).toEqual([wire(X), wire(Y)].sort());
    expect(seen.green.slice(2)).toEqual([wire(NAMED), wire(NAMED_2)]);
    for (const p of result.proposals) expect(p.proposal.proposedByModel).toBe(NAMED_2);
    expect(await runAudits(result.runId, "strategy_llm_failover")).toHaveLength(3);
  }, 45_000);

  it("random mode is stamped set-random, and a custom model id in the set is called on the wire and serves", async () => {
    // The catalog member always fails, so the CUSTOM id serves whichever one is drawn first.
    const seen = stubNetwork({ green: (model) => (model === CUSTOM ? greenOk() : rateLimited()), red: () => redOk() });
    await setup({
      llmModel: LLM_MODEL_ROTATION_SENTINEL,
      llmRotationModels: [X, CUSTOM],
      llmRotationMode: "random",
      llmReasoningEffort: "low",
      llmFallbackModels: [NAMED],
      redTeamLlmModel: FIXED_RED
    });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    expect(seen.green[seen.green.length - 1]).toBe(CUSTOM);
    for (const model of seen.green) expect([wire(X), CUSTOM]).toContain(model);
    expect(seen.green).not.toContain(wire(NAMED));
    expect(result.proposals.length).toBeGreaterThan(0);
    for (const p of result.proposals) {
      expect(p.proposal.proposedByModel).toBe(CUSTOM);
      expect(p.proposal.modelSelection?.green).toMatchObject({ mode: "set-random", set: [X, CUSTOM] });
    }
    const picks = await runAudits(result.runId, "model_rotation_pick");
    expect(picks[0]).toMatchObject({ seat: "green", mode: "random", weight: 1, selection: [X, CUSTOM] });
    const greenRows = await usageRows(result.runId, "strategy");
    expect(greenRows).toHaveLength(1);
    expect(greenRows[0]).toMatchObject({ model: CUSTOM, seat: "green", selection_mode: "set-random" });
  }, 45_000);
});

describe("Red seat on a model set", () => {
  it("fails over inside the Red set, audits the hop with the run id, and stamps the reviewer's receipt", async () => {
    // The FIRST Red call is refused whatever model it is; the second reviews.
    const seen = stubNetwork({ green: () => greenOk(), red: (_model, call) => (call === 1 ? accessDenied() : redOk()) });
    await setup({
      llmModel: FIXED_GREEN,
      redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL,
      redTeamRotationModels: [X, Y],
      redTeamFallbackModels: [NAMED]
    });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    expect(seen.green).toEqual([wire(FIXED_GREEN)]);
    // One opening, two Red calls: both set members, never Green's model; the second member
    // reviewed, so the named fallback (tried only after the set, owner ruling 7) is not reached.
    expect([...seen.red].sort()).toEqual([wire(X), wire(Y)].sort());
    expect(seen.red).not.toContain(wire(NAMED));
    expect(seen.red).not.toContain(wire(FIXED_GREEN));
    const reviewer = seen.red[1] === wire(X) ? X : Y;
    const refused = seen.red[0] === wire(X) ? X : Y;
    const hops = await runAudits(result.runId, "red_team_llm_failover");
    // ST-4692 addendum W1: an HTTP hop also carries the provider's own text.
    expect(hops).toEqual([
      {
        runId: result.runId,
        step: "red",
        fromModel: seen.red[0],
        fromProvider: "openrouter",
        httpStatus: 403,
        providerDetail: expect.stringContaining("doesn't have access to this model or region"),
        toModel: seen.red[1],
        toProvider: "openrouter"
      }
    ]);
    const reviewed = result.proposals.filter((p) => p.proposal.redTeamVerdict?.available);
    expect(reviewed.length).toBeGreaterThan(0);
    for (const p of reviewed) {
      expect(p.proposal.reviewedByModel).toBe(reviewer);
      expect(p.proposal.modelSelection?.red).toMatchObject({ mode: "set-thin-history", set: [X, Y], attempt: 2, failoverFrom: refused });
      expect(p.proposal.modelSelection?.green).toMatchObject({ mode: "single", attempt: 1 });
    }
    const redRows = await usageRows(result.runId, "red-team");
    expect(redRows).toHaveLength(1);
    expect(redRows[0]).toMatchObject({ model: seen.red[1], seat: "red", selection_mode: "set-thin-history", attempt_index: 2, status: "success" });
    // Both Red attempts left a latency audit that now joins to the run.
    const { listAudit } = await import("../src/lib/db");
    const redLatency = listAudit(8000).filter(
      (event) => event.kind === "llm_call_latency" && (event.payload as { step?: string; runId?: string }).step === "red" && (event.payload as { runId?: string }).runId === result.runId
    );
    expect(redLatency).toHaveLength(2);
  }, 45_000);

  it("the NEXT run after an exhausted Red set still draws inside the set and holds, never the whole pool (D2, sets-runtime-3)", async () => {
    const seen = stubNetwork({ green: () => greenOk(), red: () => accessDenied() });
    await setup({
      llmModel: FIXED_GREEN,
      redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL,
      redTeamRotationModels: [X, Y],
      redTeamFallbackModels: [NAMED]
    });
    const { runStrategyOnce } = await import("../src/lib/strategy");
    // Run 1: both members answer 403, so both now cool for six hours.
    await runStrategyOnce();
    const firstRunRed = seen.red.length;
    expect(firstRunRed).toBeGreaterThan(0);

    const second = await runStrategyOnce();

    // Run 2 drew inside the cooling set (fail open inside the set) and never left it for the
    // whole pool.  CHANGED EXPECTATION (owner ruling 7, Dec 2, 2026: "should fallback to other
    // options within the list before the fallback options that are optionally listed"): was
    // "every Red call is X or Y".  After the set the named fallback NAMED is tried too, and only
    // after every call to a set member; nothing outside the set and the named list is called.
    const secondRunRed = seen.red.slice(firstRunRed);
    expect(secondRunRed.length).toBeGreaterThan(0);
    for (const model of secondRunRed) expect([wire(X), wire(Y), wire(NAMED)]).toContain(model);
    expect(wire(X) === secondRunRed[0] || wire(Y) === secondRunRed[0]).toBe(true);
    const picks = await runAudits(second.runId, "model_rotation_pick");
    expect(picks.find((row) => row.seat === "red")).toMatchObject({ ownerSet: true, selectionFallback: false });
    expect([X, Y]).toContain(picks.find((row) => row.seat === "red")?.model);
    const held = await runAudits(second.runId, "strategy_red_team_unavailable");
    expect(held.length).toBeGreaterThan(0);
    expect(held[0]).toMatchObject({ heldForHuman: true });
    for (const p of second.proposals) expect(p.status).not.toBe("filled");
  }, 90_000);

  it("a Red set holding only the proposer's model uses it as a labelled last resort", async () => {
    const seen = stubNetwork({ green: () => greenOk(), red: () => redOk() });
    // Green's stored set {X, a retired tick} is two model lines (not the owner's explicit pairing)
    // but can only serve X; Red's set is only X.
    await setup({
      llmModel: LLM_MODEL_ROTATION_SENTINEL,
      llmRotationModels: [X, "gpt-5.6-luna"],
      redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL,
      redTeamRotationModels: [X]
    });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(seen.green).toEqual([wire(X)]);
    expect(seen.red.length).toBeGreaterThan(0);
    expect(seen.red.every((model) => model === wire(X))).toBe(true);
    const picks = await runAudits(result.runId, "model_rotation_pick");
    expect(picks.find((row) => row.seat === "red")).toMatchObject({ model: "", outcome: "seat_unavailable", reason: "only_proposer", proposerModel: X });
    expect(await runAudits(result.runId, "strategy_red_team_unavailable")).toEqual([]);
    const reviewed = result.proposals.filter((p) => p.proposal.redTeamVerdict?.available);
    expect(reviewed.length).toBeGreaterThan(0);
    for (const p of reviewed) {
      expect(p.proposal.modelSelection?.red).toMatchObject({ sameModelFallback: true, ownerSet: true });
      expect(p.proposal.modelSelection?.red?.ownerExplicitSameModel).toBeUndefined();
    }
  }, 45_000);

  // CHANGED EXPECTATION (owner ruling 7, Dec 2, 2026: "can still have named fallbacks optionally
  // though should fallback to other options within the list before the fallback options that are
  // optionally listed").  Was "..., never passed to the named fallback", with seen.red exactly the
  // two set members.  Now the named fallback is tried after both, and the opening is held only
  // when it is refused too.
  it("an exhausted Red set moves on to the named fallback, and when that is refused too the opening is held for a human", async () => {
    const seen = stubNetwork({ green: () => greenOk(), red: () => accessDenied() });
    await setup({
      llmModel: FIXED_GREEN,
      redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL,
      redTeamRotationModels: [X, Y],
      redTeamFallbackModels: [NAMED]
    });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(seen.red).toHaveLength(3);
    expect([...seen.red.slice(0, 2)].sort()).toEqual([wire(X), wire(Y)].sort());
    expect(seen.red[2]).toBe(wire(NAMED));
    const unavailable = await runAudits(result.runId, "strategy_red_team_unavailable");
    expect(unavailable.length).toBeGreaterThan(0);
    expect(unavailable[0]).toMatchObject({ heldForHuman: true });
    // Nothing was reviewed by a model outside the set and the named list, and nothing executed
    // unreviewed.
    for (const p of result.proposals) {
      expect(p.proposal.redTeamVerdict?.available).toBe(false);
      expect(p.status).not.toBe("filled");
    }
  }, 45_000);

  // Owner ruling 7: the named fallback reviews when every member of the Red set is refused.
  it("a named Red fallback reviews after every member of the Red set is refused", async () => {
    const seen = stubNetwork({ green: () => greenOk(), red: (model) => (model === wire(NAMED) ? redOk() : accessDenied()) });
    await setup({
      llmModel: FIXED_GREEN,
      redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL,
      redTeamRotationModels: [X, Y],
      redTeamFallbackModels: [NAMED]
    });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    expect([...seen.red.slice(0, 2)].sort()).toEqual([wire(X), wire(Y)].sort());
    expect(seen.red[2]).toBe(wire(NAMED));
    const reviewed = result.proposals.filter((p) => p.proposal.redTeamVerdict?.available);
    expect(reviewed.length).toBeGreaterThan(0);
    for (const p of reviewed) expect(p.proposal.reviewedByModel).toBe(NAMED);
  }, 45_000);
});
