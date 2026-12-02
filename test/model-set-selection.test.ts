/**
 * ST-4692 model sets: how a stored set is read, which of its entries are candidates, and what one
 * rotating seat hands the run.
 *
 * Owner: "Users pick any number of models as a SET for Green and another SET for Red; pick within
 * the set is random, or weighted semi-heavily toward models with less history in ST.  With a set
 * there are no named fallback models: on error another model of the set is chosen."  And: "a
 * custom model slug can still be typed."
 *
 * The weight tiers and the planner are pinned in test/model-rotation.test.ts; the whole-run
 * behaviour in test/strategy-model-set-failover.test.ts; the Red seat outside a run in
 * test/red-team-set-failover.test.ts.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { resetDbForTesting } from "../src/lib/db";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

beforeAll(() => {
  resetDbForTesting();
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-model-set-selection-${randomUUID()}.db`)}`;
});

afterEach(() => {
  resetDbForTesting();
  vi.resetModules();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const LLM_ENV = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "XAI_API_KEY", "GEMINI_API_KEY", "MISTRAL_API_KEY", "DEEPSEEK_API_KEY", "OPENROUTER_API_KEY"];

function noEnvKeys(): void {
  vi.stubEnv("LLM_OPERATOR_FALLBACK", "off");
  for (const key of LLM_ENV) vi.stubEnv(key, "");
}

/** Small deterministic PRNG (mulberry32) so sampling tests are reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A user whose only key is OpenAI: GPT catalog rows and OpenAI-family custom ids resolve. */
async function openAiUser(prefix: string): Promise<string> {
  noEnvKeys();
  const userId = `${prefix}-${randomUUID()}`;
  const { upsertUserApiKey } = await import("../src/lib/db");
  upsertUserApiKey(userId, "openai", "sk-test-openai", "test");
  return userId;
}

type PickAudit = Record<string, unknown> & { runId: string; seat: string; model: string };
async function pickAudits(userId: string, runId: string): Promise<PickAudit[]> {
  const { getDb } = await import("../src/lib/db");
  return (getDb().prepare("SELECT payload FROM audit_events WHERE kind = 'model_rotation_pick' AND user_id = ? ORDER BY rowid ASC").all(userId) as Array<{ payload: string }>)
    .map((row) => JSON.parse(row.payload) as PickAudit)
    .filter((row) => row.runId === runId);
}

// A custom id in the OpenAI family: no catalog row, but an OpenAI key resolves its endpoint.
const CUSTOM = "o9-experimental-preview";

describe("rotationSetSelection (reading a stored set)", () => {
  it("sorts entries into offered catalog models, custom ids and never-served entries", async () => {
    const { rotationSetSelection } = await import("../src/lib/model-rotation-selection");
    const { CATALOG_DISPLAY_SLUGS, openRouterSlugFor } = await import("../src/lib/llm-model-catalog");
    const a = CATALOG_DISPLAY_SLUGS[0]!;
    const b = CATALOG_DISPLAY_SLUGS[3]!;
    const out = rotationSetSelection([
      b,
      "my-lab/custom-1",
      // A wire spelling of an offered model is that catalog model, not a second custom copy.
      openRouterSlugFor(a),
      "MY-LAB/custom-1",
      "gemini-4-argon",
      "__rotate__",
      "x".repeat(65),
      "  second-custom  ",
      42,
      "   "
    ]);
    // Catalog order, whatever the stored order.
    expect(out.catalog).toEqual([a, b]);
    // Stored order, trimmed, deduped whatever the letter case.
    expect(out.custom).toEqual(["my-lab/custom-1", "second-custom"]);
    // A retired row, the sentinel and an over-long id are never served.
    expect(out.ignored).toEqual(["gemini-4-argon", "__rotate__", "x".repeat(65)]);
    for (const garbage of [undefined, null, "gpt", 7, {}]) {
      expect(rotationSetSelection(garbage)).toEqual({ catalog: [], custom: [], ignored: [] });
    }
  });

  it("rotationSetExtraCandidates returns the opt-in rows and custom ids of every set, never a default-pool model", async () => {
    const { rotationSetExtraCandidates, MODEL_ROTATION_POOL } = await import("../src/lib/model-rotation");
    const inPool = MODEL_ROTATION_POOL[0]!;
    expect(MODEL_ROTATION_POOL).not.toContain("claude-opus-latest");
    expect(rotationSetExtraCandidates([inPool, "claude-opus-latest", "my-lab/custom-1"], ["my-lab/custom-1", "claude-fable-latest", "gemini-4-argon"], undefined)).toEqual([
      "claude-opus-latest",
      "my-lab/custom-1",
      "claude-fable-latest"
    ]);
    expect(rotationSetExtraCandidates([inPool])).toEqual([]);
    expect(rotationSetExtraCandidates()).toEqual([]);
  });
});

describe("representativeSeatModel (a set member for callers outside a run)", () => {
  it("returns the first OFFERED member of the seat's own set, in stored order", async () => {
    const { representativeSeatModel } = await import("../src/lib/model-rotation-selection");
    const policy = {
      llmRotationModels: ["my-lab/custom-1", "gemini-4-argon", "mistral-small-latest", "gpt-6-luna"],
      redTeamRotationModels: ["openai/gpt-6.1-sol", "gemini-4-hydrogen"]
    };
    // Custom ids and retired rows are skipped: the stand-in must be a model the catalog vouches for.
    expect(representativeSeatModel(policy, "green")).toBe("mistral-small-latest");
    // A wire spelling resolves to its display slug.
    expect(representativeSeatModel(policy, "red")).toBe("gpt-6.1-sol");
  });

  it("is undefined when the seat has no set, or no offered member", async () => {
    const { representativeSeatModel } = await import("../src/lib/model-rotation-selection");
    expect(representativeSeatModel({}, "green")).toBeUndefined();
    expect(representativeSeatModel(undefined, "red")).toBeUndefined();
    expect(representativeSeatModel({ llmRotationModels: [] }, "green")).toBeUndefined();
    expect(representativeSeatModel({ llmRotationModels: ["my-lab/custom-1", "gemini-4-argon"] }, "green")).toBeUndefined();
    expect(representativeSeatModel({ redTeamRotationModels: "gpt-6-luna" }, "red")).toBeUndefined();
    // Green's set never answers for Red.
    expect(representativeSeatModel({ llmRotationModels: ["gpt-6-luna"] }, "red")).toBeUndefined();
  });
});

describe("hand-typed members (lead decision D3) and member identity (D4)", () => {
  it("serves a hand-typed retired row as typed, follows an owner migration, and keeps an unmarked retired tick ignored", async () => {
    const { rotationSetSelection, servableSetMemberIds } = await import("../src/lib/model-rotation-selection");
    const out = rotationSetSelection([
      "custom:gpt-5.6-sol", // retired, no migration: served as typed
      "custom:openai/gpt-5.6-luna", // retired, no migration, wire spelling: the row's display slug
      "custom:gemini-4-argon", // retired WITH an owner migration: the current model (Neon)
      "custom:gemini-3.5-flash", // a legacy alias of an offered row: the current model (Hydrogen)
      "gpt-6-astra-pro", // an UNMARKED retired tick: still ignored
      "custom:my-lab/custom-1", // a custom id typed by hand
      "custom:", // a bare marker: nothing to serve
      "custom:__rotate__" // the sentinel, marked or not: never a member
    ]);
    expect(out.catalog).toEqual(["gemini-4-hydrogen", "gemini-4-neon"]);
    expect(out.custom).toEqual(["gpt-5.6-sol", "gpt-5.6-luna", "my-lab/custom-1"]);
    expect(out.ignored).toEqual(["gpt-6-astra-pro", "custom:", "custom:__rotate__"]);
    // No served id ever carries the marker.
    for (const id of [...out.catalog, ...out.custom]) expect(id.startsWith("custom:")).toBe(false);
    // Stored order, for callers outside a run.
    expect(servableSetMemberIds(["custom:gpt-5.6-sol", "gemini-4-neon", "custom:gemini-4-argon", "my-lab/x", "gpt-6-astra-pro"])).toEqual([
      "gpt-5.6-sol",
      "gemini-4-neon",
      "my-lab/x"
    ]);
  });

  it("measures the 64-character bound on the model id, not the marker", async () => {
    const { rotationSetSelection } = await import("../src/lib/model-rotation-selection");
    const longest = `lab/${"x".repeat(60)}`;
    expect(longest.length).toBe(64);
    expect(rotationSetSelection([`custom:${longest}`]).custom).toEqual([longest]);
    expect(rotationSetSelection([`custom:${longest}y`]).ignored).toEqual([`custom:${longest}y`]);
  });

  it("members are distinct by their own id: a tick and its hand-typed copy are one member, a custom sibling is its own", async () => {
    const { rotationSetSelection } = await import("../src/lib/model-rotation-selection");
    // ST-4692 final repair S-C (changed expectation, r3 W3): the two entries the run serves as the
    // gpt-6-luna tick are reported as repeats, so a caller can say so; what is served is unchanged.
    expect(rotationSetSelection(["gpt-6-luna", "custom:gpt-6-luna", "custom:openai/gpt-6-luna"])).toEqual({
      catalog: ["gpt-6-luna"],
      custom: [],
      ignored: [],
      repeats: ["custom:gpt-6-luna", "custom:openai/gpt-6-luna"]
    });
    expect(rotationSetSelection(["custom:My-Lab/Custom-1", "my-lab/custom-1"]).custom).toEqual(["My-Lab/Custom-1"]);
    // claude-3-5-sonnet-20241022 is on Sonnet's model LINE but is its own model inside a set.
    expect(rotationSetSelection(["claude-sonnet-latest", "claude-3-5-sonnet-20241022"])).toEqual({
      catalog: ["claude-sonnet-latest"],
      custom: ["claude-3-5-sonnet-20241022"],
      ignored: []
    });
  });

  it("the in-set failover chain keeps a custom sibling of the pick (sets-runtime-6)", async () => {
    const { planRotationImplicitFallbacks } = await import("../src/lib/model-rotation");
    const planned = planRotationImplicitFallbacks({
      userId: "local",
      greenRotationPool: ["claude-sonnet-latest", "claude-3-5-sonnet-20241022"],
      greenSetFailoverOrder: ["claude-3-5-sonnet-20241022"],
      greenPick: "claude-sonnet-latest",
      greenPrimary: "claude-sonnet-latest"
    });
    expect(planned).toEqual({ green: ["claude-3-5-sonnet-20241022"], red: [], greenInSet: true });
    // Across seats the cautious reading stays: Red's model line is never in Green's chain.
    const withRed = planRotationImplicitFallbacks({
      userId: "local",
      greenRotationPool: ["gpt-6-luna", "claude-3-5-sonnet-20241022"],
      greenSetFailoverOrder: ["claude-3-5-sonnet-20241022"],
      greenPick: "gpt-6-luna",
      greenPrimary: "gpt-6-luna",
      redPrimary: "claude-sonnet-latest"
    });
    expect(withRed.green).toEqual([]);
  });

  it("isConfiguredModelSet: a stored list with a member is a set; blanks and the sentinel alone are not", async () => {
    const { isConfiguredModelSet } = await import("../src/lib/model-rotation-selection");
    expect(isConfiguredModelSet(["gpt-6-luna"])).toBe(true);
    expect(isConfiguredModelSet(["gpt-5.6-sol"])).toBe(true); // a retired tick is still the owner's set
    for (const empty of [undefined, null, [], ["   "], ["__rotate__"], ["custom:"], "gpt-6-luna", [42]]) {
      expect(isConfiguredModelSet(empty), JSON.stringify(empty)).toBe(false);
    }
  });

  it("representativeSeatModel reads the marker: a hand-typed retired row stands in, the marker never leaks", async () => {
    const { representativeSeatModel } = await import("../src/lib/model-rotation-selection");
    expect(representativeSeatModel({ llmRotationModels: ["custom:my-lab/x", "custom:gpt-5.6-sol", "gpt-6-luna"] }, "green")).toBe("gpt-5.6-sol");
    expect(representativeSeatModel({ redTeamRotationModels: ["custom:gemini-4-argon"] }, "red")).toBe("gemini-4-neon");
  });

  it("a run serves a hand-typed retired member as typed (D3)", async () => {
    noEnvKeys();
    const userId = `rot-hand-typed-${randomUUID()}`;
    const { upsertUserApiKey } = await import("../src/lib/db");
    upsertUserApiKey(userId, "openrouter", "sk-test-openrouter", "test");
    const { resolveModelRotationForRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-hand",
      runId: randomUUID(),
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: ["custom:gpt-5.6-sol"] },
      random: () => 0
    });
    expect(out.llmModel).toBe("gpt-5.6-sol");
    expect(out.greenSeat).toMatchObject({ ownerSet: true, set: ["gpt-5.6-sol"] });
  });
});

describe("history per own id and the failure streak (lead decision D5)", () => {
  it("counts history per own id: an older alias's calls are not the current model's history", async () => {
    noEnvKeys();
    const userId = `hist-own-${randomUUID()}`;
    const { recordLlmUsage } = await import("../src/lib/llm-usage");
    const { modelSetHistoryCounts } = await import("../src/lib/model-rotation");
    for (let i = 0; i < 5; i++) recordLlmUsage({ userId, provider: "openrouter", model: "google/gemini-3.5-flash", context: "strategy", keySource: "user" });
    recordLlmUsage({ userId, provider: "openrouter", model: "~google/gemini-4-hydrogen", context: "strategy", keySource: "user" });
    // An HTTP-200 with no usable content is written as "error" (D8) and is no decision.
    recordLlmUsage({ userId, provider: "openrouter", model: "google/gemini-4-hydrogen", context: "strategy", keySource: "user", status: "error" });
    const counts = modelSetHistoryCounts(userId, "green");
    expect(counts.get("gemini-4-hydrogen")).toBe(1);
    expect(counts.get("gemini-3.5-flash")).toBe(5);
  });

  it("caps a member that keeps failing at weight 1, and the receipts say so", async () => {
    const { rotationRepresentationWeights, resolveModelRotationForRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { noteRotationMemberFailure, noteRotationMemberAnswer, resetRotationFailureStreaksForTests } = await import(
      "../src/lib/model-rotation-failure-streak"
    );
    // Pure rule: [0, 100, 100] is [4, 1, 1]; the never-answering member demoted is [1, 1, 1].
    expect(rotationRepresentationWeights(["a", "b", "c"], new Map([["b", 100], ["c", 100]]))).toEqual([4, 1, 1]);
    expect(rotationRepresentationWeights(["a", "b", "c"], new Map([["b", 100], ["c", 100]]), "thin-history", new Set(["a"]))).toEqual([1, 1, 1]);

    resetRotationFailureStreaksForTests();
    const userId = await openAiUser("streak");
    const set = ["gpt-6-luna", "gpt-6.1-terra"];
    const resolve = async (runId: string) =>
      resolveModelRotationForRun({ userId, accountId: "acct-streak", runId, policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: set }, random: () => 0 });
    // One failure is not a streak.
    noteRotationMemberFailure({ userId, seat: "green", model: "openai/gpt-6-luna" });
    expect((await resolve(randomUUID())).greenSeat?.demotedForFailures).toBeUndefined();
    // Two in a row demote it, on the receipt and on the pick audit.
    noteRotationMemberFailure({ userId, seat: "green", model: "gpt-6-luna" });
    const runId = randomUUID();
    const demoted = await resolve(runId);
    expect(demoted.greenSeat?.demotedForFailures).toEqual(["gpt-6-luna"]);
    demoted.commit();
    expect((await pickAudits(userId, runId))[0]).toMatchObject({ seat: "green", demotedForFailures: ["gpt-6-luna"] });
    // Red's streak is Red's alone, and one answer ends the streak.
    noteRotationMemberAnswer({ userId, seat: "green", model: "gpt-6-luna" });
    expect((await resolve(randomUUID())).greenSeat?.demotedForFailures).toBeUndefined();
    resetRotationFailureStreaksForTests();
  });
});

describe("custom model ids as candidates (eligibleRotationPool)", () => {
  it("admits a custom id only when its endpoint and key resolve", async () => {
    const userId = await openAiUser("set-custom-eligible");
    const { eligibleRotationPool } = await import("../src/lib/model-rotation");
    const base = await eligibleRotationPool(userId);
    expect(base.pool.length).toBeGreaterThan(0);
    const out = await eligibleRotationPool(userId, [
      CUSTOM, // OpenAI family, OpenAI key: resolves
      "claude-custom-experimental", // Anthropic family, no Anthropic key: no credential
      "llama-9-custom", // a removed Llama id: the resolver refuses it as unavailable
      "__rotate__" // the sentinel is a seat value, never a model
    ]);
    expect(out.pool).toContain(CUSTOM);
    expect(out.pool).not.toContain("claude-custom-experimental");
    expect(out.pool).not.toContain("llama-9-custom");
    expect(out.pool).not.toContain("__rotate__");
    for (const skipped of ["claude-custom-experimental", "llama-9-custom", "__rotate__"]) expect(out.skipped).toContain(skipped);
    // The default pool itself is untouched by the extra candidates.
    expect(out.pool.filter((model) => model !== CUSTOM)).toEqual(base.pool);
  });

  it("a set made only of models outside the default pool is still servable when the default pool is not (Run-once precheck)", async () => {
    // The precheck used to judge the default pool alone.  Here every default-pool slug is cooling
    // for this user while /models/user is unreachable (the fail-open path drops cooling slugs),
    // and the owner's set holds one opt-in model that is fine.
    noEnvKeys();
    const userId = `set-precheck-${randomUUID()}`;
    const { upsertUserApiKey } = await import("../src/lib/db");
    upsertUserApiKey(userId, "openrouter", "sk-test-openrouter", "test");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 429 })));
    const { clearOpenRouterUserModelAvailabilityCache } = await import("../src/lib/openrouter-model-availability");
    clearOpenRouterUserModelAvailabilityCache();
    const { eligibleRotationPool, rotationSetExtraCandidates, recordOpenRouterModelNotFound, clearOpenRouterModelCooldowns, MODEL_ROTATION_POOL } = await import(
      "../src/lib/model-rotation"
    );
    clearOpenRouterModelCooldowns();
    try {
      for (const model of MODEL_ROTATION_POOL) recordOpenRouterModelNotFound(model, { status: 403, userId, detail: "no access" });
      const defaultOnly = await eligibleRotationPool(userId);
      expect(defaultOnly.availability).toBe("unavailable");
      expect(defaultOnly.pool).toEqual([]);
      const withSet = await eligibleRotationPool(userId, rotationSetExtraCandidates(["claude-opus-latest"]));
      expect(withSet.pool).toEqual(["claude-opus-latest"]);
    } finally {
      clearOpenRouterModelCooldowns();
      clearOpenRouterUserModelAvailabilityCache();
    }
  });
});

describe("resolveModelRotationForRun with a custom id in the set", () => {
  it("serves a custom id, at the policy's own reasoning effort, and records it as the owner's selection", async () => {
    const userId = await openAiUser("set-custom-served");
    const { resolveModelRotationForRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const runId = randomUUID();
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-custom",
      runId,
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: [CUSTOM], llmReasoningEffort: "high" },
      random: () => 0
    });
    // CHANGED (ST-4692): a custom id used to be ignored, so this selection fell back to the pool.
    expect(out.llmModel).toBe(CUSTOM);
    expect(out.greenRotationPool).toEqual([CUSTOM]);
    expect(out.greenSeat).toEqual({ selectionMode: "set-thin-history", set: [CUSTOM], ownerSet: true, failoverOrder: [] });
    // No curated recommendation exists for a custom id, so nothing overrides the stored effort.
    expect(out.llmReasoningEffort).toBeUndefined();
    out.commit();
    const [audit] = await pickAudits(userId, runId);
    expect(audit).toMatchObject({
      seat: "green",
      model: CUSTOM,
      reasoningEffort: "high",
      mode: "thin-history",
      historyCount: 0,
      selection: [CUSTOM],
      selectionPoolSize: 1,
      selectionFallback: false
    });
    expect(audit).not.toHaveProperty("selectionIgnored");
  });

  it("draws catalog and custom members alike, and a catalog pick still gets its curated effort", async () => {
    const userId = await openAiUser("set-custom-mixed");
    const { resolveModelRotationForRun, eligibleRotationPool, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { recommendedReasoningEffortForModel } = await import("../src/lib/model-reasoning-recommendations");
    const { pool } = await eligibleRotationPool(userId);
    const catalog = pool[0]!;
    const set = [catalog, CUSTOM];
    const picked = new Set<string>();
    const random = mulberry32(21);
    for (let i = 0; i < 24; i++) {
      const out = await resolveModelRotationForRun({
        userId,
        accountId: "acct-mixed",
        runId: randomUUID(),
        policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: [CUSTOM, catalog], llmRotationMode: "random", llmReasoningEffort: "low" },
        random
      });
      expect(set).toContain(out.llmModel);
      picked.add(out.llmModel!);
      // Catalog members first (catalog order), then custom ids (stored order).
      expect(out.greenSeat).toMatchObject({ selectionMode: "set-random", set, ownerSet: true });
      // The in-set failover order is the other member, whichever was picked.
      expect(out.greenSeat?.failoverOrder).toEqual(set.filter((model) => model !== out.llmModel));
      if (out.llmModel === CUSTOM) expect(out.llmReasoningEffort).toBeUndefined();
      else expect(out.llmReasoningEffort).toBe(recommendedReasoningEffortForModel(catalog, "green"));
    }
    expect([...picked].sort()).toEqual([...set].sort());
  });

  it("counts a custom id's own calls as its history, so thin-history moves off it", async () => {
    const userId = await openAiUser("set-custom-history");
    const { resolveModelRotationForRun, eligibleRotationPool, modelSetHistoryCounts, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { recordLlmUsage } = await import("../src/lib/llm-usage");
    const { canonicalModelId } = await import("../src/lib/model-identity");
    const { pool } = await eligibleRotationPool(userId);
    const catalog = pool[0]!;
    const policy = { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: [catalog, CUSTOM] };
    // No history: both weight 4, and r just under 1 lands on the LAST member (the custom id).
    const before = await resolveModelRotationForRun({ userId, accountId: "a", runId: randomUUID(), policy, random: () => 0.99 });
    expect(before.llmModel).toBe(CUSTOM);
    for (let i = 0; i < 5; i++) recordLlmUsage({ userId, provider: "openai", model: CUSTOM, context: "strategy", keySource: "user" });
    expect(modelSetHistoryCounts(userId, "green").get(canonicalModelId(CUSTOM))).toBe(5);
    // Counts [0, 5]: the catalog member is thin (weight 4), the custom id is covered (weight 1),
    // so the custom id keeps only the last fifth of the range.
    const runId = randomUUID();
    const after = await resolveModelRotationForRun({ userId, accountId: "a", runId, policy, random: () => 0.79 });
    expect(after.llmModel).toBe(catalog);
    const covered = await resolveModelRotationForRun({ userId, accountId: "a", runId: randomUUID(), policy, random: () => 0.81 });
    expect(covered.llmModel).toBe(CUSTOM);
    after.commit();
    expect((await pickAudits(userId, runId))[0]).toMatchObject({ model: catalog, weight: 4, historyCount: 0, mode: "thin-history" });
  });
});

describe("history is counted under the model a set member is, whatever spelling the call was recorded under", () => {
  it("every offered model's wire and native spelling folds onto the id the weights look up", async () => {
    // The usage ledger stores the WIRE id of each call (an OpenRouter slug, or a native provider
    // id).  The weights look a set member up by its display slug.  If a spelling did not fold onto
    // the same id, that model would look like it had no history for ever and would always be
    // favoured.
    const { CATALOG_DISPLAY_SLUGS, openRouterSlugFor, nativeSlugFor } = await import("../src/lib/llm-model-catalog");
    const { canonicalModelId } = await import("../src/lib/model-identity");
    for (const slug of CATALOG_DISPLAY_SLUGS) {
      const wanted = canonicalModelId(slug);
      expect(wanted, slug).toBeTruthy();
      const wire = openRouterSlugFor(slug);
      if (wire) expect(canonicalModelId(wire), `${slug} via ${wire}`).toBe(wanted);
      const native = nativeSlugFor(slug);
      if (native) expect(canonicalModelId(native), `${slug} via ${native}`).toBe(wanted);
    }
  });

  it("counts calls recorded under wire spellings for the member they belong to", async () => {
    noEnvKeys();
    const userId = `set-history-fold-${randomUUID()}`;
    const { modelSetHistoryCounts } = await import("../src/lib/model-rotation");
    const { recordLlmUsage } = await import("../src/lib/llm-usage");
    const { openRouterSlugFor, nativeSlugFor } = await import("../src/lib/llm-model-catalog");
    const { canonicalModelId } = await import("../src/lib/model-identity");
    const member = "claude-haiku-latest";
    recordLlmUsage({ userId, provider: "openrouter", model: openRouterSlugFor(member), context: "red-team", keySource: "user" });
    recordLlmUsage({ userId, provider: "anthropic", model: nativeSlugFor(member), context: "red-team", keySource: "user" });
    // The in-loop Bear adversary was Red's job until 2026-07-09: its rows are Red history too.
    recordLlmUsage({ userId, provider: "openrouter", model: openRouterSlugFor(member), context: "strategy-bear", keySource: "user" });
    // Not Red's decisions: a Green call, a late reply, a chat call.
    recordLlmUsage({ userId, provider: "openrouter", model: openRouterSlugFor(member), context: "strategy", keySource: "user" });
    recordLlmUsage({ userId, provider: "openrouter", model: openRouterSlugFor(member), context: "red-team-late", keySource: "user" });
    recordLlmUsage({ userId, provider: "openrouter", model: openRouterSlugFor(member), context: "chat", keySource: "user" });
    expect(modelSetHistoryCounts(userId, "red").get(canonicalModelId(member))).toBe(3);
    expect(modelSetHistoryCounts(userId, "green").get(canonicalModelId(member))).toBe(1);
    expect(modelSetHistoryCounts(userId, "red").size).toBe(1);
  });
});

describe("two seats, two sets", () => {
  it("each seat draws from its own set in its own mode, and Red's in-set chain never holds Green's model", async () => {
    noEnvKeys();
    const userId = `set-two-seats-${randomUUID()}`;
    const { upsertUserApiKey } = await import("../src/lib/db");
    upsertUserApiKey(userId, "openrouter", "sk-test-openrouter", "test");
    const { resolveModelRotationForRun, eligibleRotationPool, planRotationImplicitFallbacks, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { pool } = await eligibleRotationPool(userId);
    expect(pool.length).toBeGreaterThanOrEqual(5);
    const green = [pool[0]!, pool[1]!];
    const red = [pool[1]!, pool[2]!, pool[3]!];
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const out = await resolveModelRotationForRun({
        userId,
        accountId: "acct-two-seats",
        runId: randomUUID(),
        policy: {
          llmModel: LLM_MODEL_ROTATION_SENTINEL,
          redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL,
          llmRotationModels: green,
          redTeamRotationModels: red,
          // Each seat has its own mode.
          llmRotationMode: "random",
          redTeamRotationMode: "thin-history"
        },
        random: mulberry32(seed)
      });
      expect(green).toContain(out.llmModel);
      expect(red).toContain(out.redTeamLlmModel);
      expect(out.redTeamLlmModel).not.toBe(out.llmModel);
      expect(out.greenSeat).toMatchObject({ selectionMode: "set-random", ownerSet: true, set: green });
      expect(out.redSeat).toMatchObject({ selectionMode: "set-thin-history", ownerSet: true });
      // Red's set for this run is its selection minus Green's pick.
      expect(out.redSeat?.set).toEqual(red.filter((model) => model !== out.llmModel));
      const planned = planRotationImplicitFallbacks({
        userId,
        greenRotationPool: out.greenRotationPool,
        redRotationPool: out.redRotationPool,
        greenSetFailoverOrder: out.greenSeat?.failoverOrder,
        redSetFailoverOrder: out.redSeat?.failoverOrder,
        greenPick: out.llmModel,
        redPick: out.redTeamLlmModel,
        greenPrimary: out.llmModel,
        redPrimary: out.redTeamLlmModel,
        // A named list on each seat: ignored while the seat's own set serves.
        explicitGreenFallbacks: [pool[4]!],
        explicitRedFallbacks: [pool[4]!]
      });
      expect(planned.greenInSet).toBe(true);
      expect(planned.redInSet).toBe(true);
      // Each chain is inside its own set, without its own pick, the other seat's model, or the
      // named fallback.
      for (const model of planned.green) expect(green).toContain(model);
      for (const model of planned.red) expect(red).toContain(model);
      expect(planned.green).not.toContain(out.llmModel);
      expect(planned.green).not.toContain(out.redTeamLlmModel);
      expect(planned.red).not.toContain(out.redTeamLlmModel);
      expect(planned.red).not.toContain(out.llmModel);
      expect([...planned.green, ...planned.red]).not.toContain(pool[4]);
      // Every other Red member is in Red's chain: the set really is the failover.
      expect([...planned.red].sort()).toEqual(red.filter((model) => model !== out.llmModel && model !== out.redTeamLlmModel).sort());
    }
  });
});
