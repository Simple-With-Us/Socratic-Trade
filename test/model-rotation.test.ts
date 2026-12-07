/**
 * Model rotation ("__rotate__" testing option) — the sentinel that rotates the Proposer (green)
 * and/or Reviewer (red) model through the eligible curated models, one per strategy run, so
 * comparative live history accrues across models (proposals stamp `proposedByModel`).
 *
 * Covers: the pure weighting rule (ST-4692 thin-history tiers: no history or under a quarter of the
 * median carries weight 4, under the median weight 2, the rest weight 1; random mode is uniform),
 * proportional sampling with an injectable RNG (deterministic picks + distribution sanity), the
 * curated-pool exclusions, the credential-missing skip (rotation never picks a model whose
 * provider key doesn't resolve), commit-late pick auditing (an aborted run writes no pick audit),
 * the history basis (the seat's own `llm_usage` rows, all accounts, all time — pick audits no
 * longer move the weights), the same-model guarantee across seats, the resolveOpenAiModel safety
 * net, and that the sentinel passes /api/policy validation.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { resetDbForTesting } from "../src/lib/db";
import type { ModelRotationPin } from "../src/lib/model-rotation";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

beforeAll(() => {
  resetDbForTesting();
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-model-rotation-${randomUUID()}.db`)}`;
});

afterEach(() => {
  resetDbForTesting();
  vi.resetModules();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const LLM_ENV = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "XAI_API_KEY", "GEMINI_API_KEY", "MISTRAL_API_KEY", "DEEPSEEK_API_KEY", "OPENROUTER_API_KEY"];

function noEnvKeys() {
  vi.stubEnv("LLM_OPERATOR_FALLBACK", "off");
  for (const k of LLM_ENV) vi.stubEnv(k, "");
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

describe("rotationRepresentationWeights (ST-4692 thin-history tiers and random mode)", () => {
  const pool = ["m0", "m1", "m2"];

  it("assigns weight 2 below the median and weight 1 at or above it", async () => {
    const { rotationRepresentationWeights } = await import("../src/lib/model-rotation");
    const counts = new Map([
      ["m0", 1],
      ["m1", 2],
      ["m2", 3]
    ]);
    // m0 = 1 is below the median (2) but not under a quarter of it (0.5): weight 2, not 4.
    expect(rotationRepresentationWeights(pool, counts)).toEqual([2, 1, 1]);
  });

  it("assigns weight 4 to a model with under a quarter of the median history", async () => {
    const { rotationRepresentationWeights } = await import("../src/lib/model-rotation");
    const four = ["m0", "m1", "m2", "m3"];
    // Median of [2, 9, 10, 12] is 9.5: 2 < 2.375 (thin), 9 < 9.5 (below median), the rest 1.
    expect(
      rotationRepresentationWeights(
        four,
        new Map([
          ["m0", 2],
          ["m1", 9],
          ["m2", 10],
          ["m3", 12]
        ])
      )
    ).toEqual([4, 2, 1, 1]);
    // Exactly a quarter of the median is NOT thin (strictly under): 3 of median 12 stays weight 2.
    expect(
      rotationRepresentationWeights(
        pool,
        new Map([
          ["m0", 3],
          ["m1", 12],
          ["m2", 40]
        ])
      )
    ).toEqual([2, 1, 1]);
  });

  it("treats zero-history models as thin (weight 4) even when the median is 0", async () => {
    const { rotationRepresentationWeights } = await import("../src/lib/model-rotation");
    // Median of [0, 0, 5] is 0 — the two unserved models are NOT below it, yet they must still be
    // favored. A model absent from the counts map is zero-usage too.
    const counts = new Map([
      ["m0", 0],
      ["m2", 5]
    ]);
    expect(rotationRepresentationWeights(pool, counts)).toEqual([4, 4, 1]);
  });

  it("degrades to uniform on empty stats (all weight 4) and on equal history (all weight 1)", async () => {
    const { rotationRepresentationWeights } = await import("../src/lib/model-rotation");
    expect(rotationRepresentationWeights(pool, new Map())).toEqual([4, 4, 4]);
    const equal = new Map([
      ["m0", 4],
      ["m1", 4],
      ["m2", 4]
    ]);
    expect(rotationRepresentationWeights(pool, equal)).toEqual([1, 1, 1]);
  });

  it("normalizes garbage counts (negative / non-finite -> zero) and returns [] for an empty pool", async () => {
    const { rotationRepresentationWeights } = await import("../src/lib/model-rotation");
    expect(rotationRepresentationWeights([], new Map())).toEqual([]);
    const counts = new Map([
      ["m0", -3],
      ["m1", Number.NaN],
      ["m2", 2]
    ]);
    expect(rotationRepresentationWeights(pool, counts)).toEqual([4, 4, 1]);
  });

  it("random mode gives every candidate weight 1 whatever its history", async () => {
    const { rotationRepresentationWeights } = await import("../src/lib/model-rotation");
    const counts = new Map([
      ["m0", 0],
      ["m1", 3],
      ["m2", 900]
    ]);
    expect(rotationRepresentationWeights(pool, counts, "random")).toEqual([1, 1, 1]);
    expect(rotationRepresentationWeights(pool, new Map(), "random")).toEqual([1, 1, 1]);
    expect(rotationRepresentationWeights([], new Map(), "random")).toEqual([]);
  });
});

describe("weightedRotationPick (proportional sampling)", () => {
  const pool = ["m0", "m1", "m2", "m3"];

  it("returns undefined on an empty pool and is deterministic for a fixed rng", async () => {
    const { weightedRotationPick } = await import("../src/lib/model-rotation");
    expect(weightedRotationPick({ pool: [], counts: new Map(), random: () => 0 })).toBeUndefined();
    // All-zero counts -> uniform weight 4 each; r = 0 lands in the first slice, r near 1 in the last.
    const first = weightedRotationPick({ pool, counts: new Map(), random: () => 0 });
    expect(first).toMatchObject({ model: "m0", weight: 4, representation: 0 });
    const last = weightedRotationPick({ pool, counts: new Map(), random: () => 0.999999 });
    expect(last!.model).toBe("m3");
  });

  it("clamps a misbehaving rng instead of failing the pick", async () => {
    const { weightedRotationPick } = await import("../src/lib/model-rotation");
    expect(weightedRotationPick({ pool, counts: new Map(), random: () => Number.NaN })!.model).toBe("m0");
    expect(weightedRotationPick({ pool, counts: new Map(), random: () => 7 })!.model).toBe("m3");
    expect(weightedRotationPick({ pool, counts: new Map(), random: () => -1 })!.model).toBe("m0");
  });

  it("samples thin-history models ~four times as often as well-covered ones (seeded rng)", async () => {
    const { weightedRotationPick } = await import("../src/lib/model-rotation");
    // m0/m1 unserved (weight 4), m2/m3 well-covered (weight 1) -> expected pick shares
    // 4/10, 4/10, 1/10, 1/10.
    const counts = new Map([
      ["m2", 9],
      ["m3", 9]
    ]);
    const random = mulberry32(0xc0ffee);
    const tally = new Map<string, number>();
    const draws = 6000;
    for (let i = 0; i < draws; i++) {
      const pick = weightedRotationPick({ pool, counts, random })!;
      tally.set(pick.model, (tally.get(pick.model) ?? 0) + 1);
    }
    const under = (tally.get("m0") ?? 0) + (tally.get("m1") ?? 0);
    const over = (tally.get("m2") ?? 0) + (tally.get("m3") ?? 0);
    expect(under + over).toBe(draws);
    // Thin-history share ~8/10 (deterministic for the seed; loose bounds for clarity).
    expect(under / draws).toBeGreaterThan(0.76);
    expect(under / draws).toBeLessThan(0.84);
    // Per-model ratio between one thin-history and one well-covered model ~4:1.
    const ratio = (tally.get("m0") ?? 0) / (tally.get("m2") ?? 1);
    expect(ratio).toBeGreaterThan(3.2);
    expect(ratio).toBeLessThan(4.8);
    // Well-covered never means excluded — weight 1, not 0.
    expect(tally.get("m2")!).toBeGreaterThan(0);
    expect(tally.get("m3")!).toBeGreaterThan(0);
  });

  it("random mode samples uniformly whatever the history (seeded rng)", async () => {
    const { weightedRotationPick } = await import("../src/lib/model-rotation");
    const counts = new Map([
      ["m2", 9],
      ["m3", 900]
    ]);
    const random = mulberry32(0xbeef);
    const tally = new Map<string, number>();
    const draws = 8000;
    for (let i = 0; i < draws; i++) {
      const pick = weightedRotationPick({ pool, counts, random, mode: "random" })!;
      expect(pick.weight).toBe(1);
      tally.set(pick.model, (tally.get(pick.model) ?? 0) + 1);
    }
    for (const model of pool) {
      const share = (tally.get(model) ?? 0) / draws;
      expect(share, model).toBeGreaterThan(0.22);
      expect(share, model).toBeLessThan(0.28);
    }
    // The receipt still reports the model's history, so the audit can say how thin the pick was.
    expect(weightedRotationPick({ pool, counts, random: () => 0.999999, mode: "random" })).toMatchObject({
      model: "m3",
      weight: 1,
      representation: 900
    });
  });

  it("weightedRotationOrder is a draw without replacement over the whole pool, in the seat's mode", async () => {
    const { weightedRotationOrder } = await import("../src/lib/model-rotation");
    const counts = new Map([
      ["m2", 9],
      ["m3", 9]
    ]);
    const order = weightedRotationOrder({ pool, counts, random: mulberry32(3) });
    expect([...order].sort()).toEqual([...pool].sort());
    expect(new Set(order).size).toBe(pool.length);
    expect(weightedRotationOrder({ pool: [], counts, random: () => 0 })).toEqual([]);
    // Thin-history members lead the order far more often than well-covered ones.
    const random = mulberry32(0x5e7);
    let thinFirst = 0;
    const draws = 3000;
    for (let i = 0; i < draws; i++) {
      const first = weightedRotationOrder({ pool, counts, random })[0];
      if (first === "m0" || first === "m1") thinFirst += 1;
    }
    expect(thinFirst / draws).toBeGreaterThan(0.74);
    // ...and in random mode the lead is uniform.
    let randomThinFirst = 0;
    for (let i = 0; i < draws; i++) {
      const first = weightedRotationOrder({ pool, counts, random, mode: "random" })[0];
      if (first === "m0" || first === "m1") randomThinFirst += 1;
    }
    expect(randomThinFirst / draws).toBeGreaterThan(0.45);
    expect(randomThinFirst / draws).toBeLessThan(0.55);
  });
});

describe("MODEL_ROTATION_POOL (curated catalog minus exclusions)", () => {
  it("excludes opt-in models from automatic rotation, keeping them in the curated picker", async () => {
    const { MODEL_ROTATION_POOL } = await import("../src/lib/model-rotation");
    const { CURATED_LLM_MODEL_IDS } = await import("../app/ui/llm-model-catalog");
    // Cost exclusions plus the Code CLI-only rows: all rotate only when explicitly ticked.
    const excluded = ["claude-opus-latest", "claude-fable-latest", "minimax-m4", "muse-wonder-1.0-contributor", "muse-wonder-full-1.0-contributor"];
    for (const model of excluded) {
      expect(MODEL_ROTATION_POOL).not.toContain(model);
      expect(CURATED_LLM_MODEL_IDS).toContain(model);
    }
    // Keep-in-sync check: rotation is the curated catalog minus exactly these exclusions.
    expect(new Set(MODEL_ROTATION_POOL)).toEqual(new Set(CURATED_LLM_MODEL_IDS.filter((id) => !excluded.includes(id))));
    expect(MODEL_ROTATION_POOL).toContain("gpt-6-astra");
    expect(MODEL_ROTATION_POOL).toContain("gpt-6.1-sol");
    expect(MODEL_ROTATION_POOL).toContain("grok-latest");
    expect(MODEL_ROTATION_POOL).toContain("mistral-small-latest");
    expect(MODEL_ROTATION_POOL).toContain("mistral-medium-latest");
    expect(MODEL_ROTATION_POOL).toContain("kimi-latest");
  });

  // CHANGED (review finding llm-10, 2026-08-20): fail-open used to drop a hardcoded
  // `DEAD_OPENROUTER_ROTATION_MODELS` list (kimi-latest, claude-fable-5) UNCONDITIONALLY —
  // even though OpenRouter's live catalog serves both today, so nothing could ever re-admit
  // them.  Fail-open now drops ONLY slugs with an ACTIVELY RECORDED 404 cooldown (see
  // test/model-rotation-live-catalog.test.ts for full cooldown-lifecycle coverage); with no
  // cooldown recorded, fail-open must keep the pool unchanged.
  it("fail-open after /models/user timeout keeps every model when nothing has actually 404'd", async () => {
    const { applyRotationAvailabilityFailOpen, clearOpenRouterModelCooldowns, MODEL_ROTATION_POOL } = await import(
      "../src/lib/model-rotation"
    );
    clearOpenRouterModelCooldowns();
    const safe = applyRotationAvailabilityFailOpen(MODEL_ROTATION_POOL);
    expect(safe).toContain("kimi-latest");
    expect(safe).not.toContain("claude-fable-latest");
    expect(safe).not.toContain("claude-opus-latest");
    expect(safe).not.toContain("gpt-6-astra-pro");
    expect(safe).toContain("gpt-6-astra");
    expect(safe).toContain("gpt-6.1-sol");
    expect(safe).toContain("gemini-4-hydrogen");
    expect(safe.length).toBe(MODEL_ROTATION_POOL.length);
  });

  it("keeps the pool when /models/user lists versioned ids but omits *-latest aliases", async () => {
    const { applyRotationUserModelAllowlist, MODEL_ROTATION_POOL } = await import("../src/lib/model-rotation");
    const versionedOnly = new Set([
      "openai/gpt-6-astra",
      "anthropic/claude-haiku-4.5",
      "google/gemini-3.7-flash",
      "deepseek/deepseek-v4.1-flash-1017",
      "mistralai/mistral-small-2603",
      "openai/gpt-6-luna",
      "anthropic/claude-sonnet-4.6",
      "google/gemini-3.5-flash-lite",
      "x-ai/grok-4.5",
      "openai/gpt-6.1-sol",
      "anthropic/claude-opus-4.6",
      "google/gemini-3.1-pro-preview",
      "deepseek/deepseek-v4-pro-0813",
      "mistralai/mistral-medium-3-5",
      "deepseek/deepseek-reasoner"
    ]);
    const result = applyRotationUserModelAllowlist(MODEL_ROTATION_POOL, versionedOnly);
    expect(result.emptiedByAllowlist).toBe(false);
    expect(result.pool.length).toBeGreaterThan(0);
    expect(result.pool).toContain("claude-haiku-latest");
    expect(result.pool).toContain("gemini-4-hydrogen");
    expect(result.pool).toContain("mistral-small-latest");
    expect(result.pool).toContain("grok-latest");
    expect(result.pool).toContain("gpt-6-astra");
    expect(result.pool).toContain("gpt-6.1-sol");
    expect(result.pool).not.toContain("kimi-latest");
    expect(result.pool).not.toContain("claude-fable-latest");
  });

  // CHANGED (review finding llm-10): the fail-open floor here used to always subtract the
  // hardcoded dead-slug list.  It now subtracts only slugs actually cooling down, so with no
  // cooldown recorded it fails open to the FULL credential pool.
  it("fail-opens to the full credential pool when the live allowlist matches nothing and nothing is cooling down", async () => {
    const { applyRotationUserModelAllowlist, clearOpenRouterModelCooldowns, MODEL_ROTATION_POOL } = await import(
      "../src/lib/model-rotation"
    );
    clearOpenRouterModelCooldowns();
    const result = applyRotationUserModelAllowlist(MODEL_ROTATION_POOL, new Set(["acme/not-a-catalog-model"]));
    expect(result.emptiedByAllowlist).toBe(true);
    expect(result.pool.length).toBe(MODEL_ROTATION_POOL.length);
    expect(result.pool).toContain("gpt-6-astra");
    expect(result.pool).toContain("gpt-6.1-sol");
    expect(result.pool).toContain("kimi-latest");
    expect(result.pool).not.toContain("claude-fable-latest");
    expect(result.pool).not.toContain("claude-opus-latest");
    expect(result.pool).not.toContain("gpt-6-astra-pro");
  });
});

describe("eligibleRotationPool (credential-missing skip)", () => {
  it("keeps only models whose provider credential resolves", async () => {
    noEnvKeys();
    const userId = `rot-cred-${randomUUID()}`;
    const { upsertUserApiKey } = await import("../src/lib/db");
    const { eligibleRotationPool } = await import("../src/lib/model-rotation");
    upsertUserApiKey(userId, "openai", "sk-test-openai", "test");
    upsertUserApiKey(userId, "anthropic", "sk-test-anthropic", "test");
    const { pool, skipped } = await eligibleRotationPool(userId);
    expect(pool.length).toBeGreaterThan(0);
    
    // GPT and Claude models should be kept (in pool) since openai/anthropic keys are active
    expect(pool).toContain("gpt-6-astra");
    expect(pool).toContain("gpt-6.1-sol");
    expect(pool).not.toContain("claude-opus-latest");
    
    // Gemini and DeepSeek models should be skipped since gemini/deepseek keys are missing
    expect(skipped).toContain("gemini-4-hydrogen");
    expect(skipped).toContain("deepseek-pro-latest");
  });

  it("keeps the credential-filtered pool when OpenRouter /models/user returns 429", async () => {
    noEnvKeys();
    const userId = `rot-or-429-${randomUUID()}`;
    const { upsertUserApiKey } = await import("../src/lib/db");
    upsertUserApiKey(userId, "openrouter", "sk-test-openrouter", "test");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 429 })));
    const { eligibleRotationPool } = await import("../src/lib/model-rotation");
    const result = await eligibleRotationPool(userId);
    expect(result.availability).toBe("unavailable");
    expect(result.availabilityError).toBe("http_429");
    expect(result.pool.length).toBeGreaterThan(0);
    expect(result.pool).toContain("gpt-6-astra");
    expect(result.pool).toContain("gpt-6.1-sol");
  });

  it("keeps a non-empty pool when a live /models/user list has versioned ids and no *-latest aliases", async () => {
    noEnvKeys();
    const userId = `rot-or-alias-${randomUUID()}`;
    const { upsertUserApiKey } = await import("../src/lib/db");
    upsertUserApiKey(userId, "openrouter", "sk-test-openrouter", "test");
    vi.stubEnv("NODE_ENV", "production");
    const { clearOpenRouterUserModelAvailabilityCache } = await import("../src/lib/openrouter-model-availability");
    clearOpenRouterUserModelAvailabilityCache();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            data: [
              { id: "anthropic/claude-haiku-4.5" },
              { id: "google/gemini-3.7-flash" },
              { id: "mistralai/mistral-small-2603" },
              { id: "x-ai/grok-4.5" },
              { id: "openai/gpt-6-astra" },
              { id: "openai/gpt-6.1-sol" }
            ]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      )
    );
    const { eligibleRotationPool } = await import("../src/lib/model-rotation");
    const result = await eligibleRotationPool(userId);
    expect(result.availability).toBe("checked");
    expect(result.availabilityError).toBeUndefined();
    expect(result.pool.length).toBeGreaterThan(0);
    expect(result.pool).toContain("claude-haiku-latest");
    expect(result.pool).toContain("gemini-4-hydrogen");
    expect(result.pool).toContain("grok-latest");
    expect(result.pool).not.toContain("kimi-latest");
    expect(result.pool).not.toContain("claude-fable-latest");
    vi.unstubAllGlobals();
    clearOpenRouterUserModelAvailabilityCache();
  });
});

describe("eligibleRotationPool (Code CLI-only models, ST-4589)", () => {
  it("admits Code CLI-only models only while the user's Meta route is a ready Code CLI route", async () => {
    noEnvKeys();
    const { upsertUserApiKey, setUserSetting } = await import("../src/lib/db");
    const { eligibleRotationPool, planRotationImplicitFallbacks } = await import("../src/lib/model-rotation");
    const cliOnly = ["muse-wonder-1.0-contributor", "muse-wonder-full-1.0-contributor"];
    upsertUserApiKey("local", "openrouter", "sk-test-openrouter", "test");
    // OpenRouter route (the default): never eligible, even with an OpenRouter key.
    const off = await eligibleRotationPool("local", cliOnly);
    for (const model of cliOnly) {
      expect(off.pool).not.toContain(model);
      expect(off.skipped).toContain(model);
    }
    // ...so an implicit failover chain built from that pool can never land on one.
    const chain = planRotationImplicitFallbacks({ greenRotationPool: off.pool, greenPick: off.pool[0], greenPrimary: off.pool[0] });
    for (const model of cliOnly) expect(chain.green).not.toContain(model);
    // Code CLI selected AND ready for this owner: eligible.
    vi.stubEnv("PRIMARY_USER_EMAIL", "owner@example.com");
    vi.stubEnv("CODE_CLI_ENABLED", "true");
    vi.stubEnv("CODE_CLI_OWNER_EMAIL", "owner@example.com");
    vi.stubEnv("CODE_CLI_OWNER_USER_ID", "local");
    vi.stubEnv("CODE_CLI_BROKER_URL", "https://broker.internal/generate");
    vi.stubEnv("CODE_CLI_BROKER_TOKEN", "test-broker-token");
    setUserSetting("local", "llm_route_meta", "code-cli");
    // Glimmer is a RETIRED row now (owner 2026-11-05), so it only reaches rotation as a stored
    // candidate; it also has no Code CLI adapter.  While Meta is on Code CLI it is refused as
    // UNAVAILABLE (so a fallback loop skips it) and never enters the pool, a pick, or a failover chain.
    const on = await eligibleRotationPool("local", [...cliOnly, "muse-glimmer-30b"]);
    for (const model of cliOnly) expect(on.pool).toContain(model);
    const { resolveLlmEndpoint, LlmModelUnavailableError } = await import("../src/lib/llm-provider");
    expect(() => resolveLlmEndpoint({ llmModel: "muse-glimmer-30b" }, "local")).toThrow(LlmModelUnavailableError);
    expect(on.pool).not.toContain("muse-glimmer-30b");
    expect(on.skipped).toContain("muse-glimmer-30b");
    expect(on.pool).toContain("muse-spark-1.3-contributor");
    const onChain = planRotationImplicitFallbacks({ greenRotationPool: on.pool, greenPick: on.pool[0], greenPrimary: on.pool[0] });
    expect(onChain.green).not.toContain("muse-glimmer-30b");
    // Selected but not ready: excluded again.
    vi.stubEnv("CODE_CLI_ENABLED", "false");
    const notReady = await eligibleRotationPool("local", cliOnly);
    for (const model of cliOnly) expect(notReady.pool).not.toContain(model);
    setUserSetting("local", "llm_route_meta", "openrouter");
  });
});

describe("resolveModelRotationForRun", () => {
  it("returns no override (only a no-op commit) when neither seat holds the sentinel", async () => {
    noEnvKeys();
    const { resolveModelRotationForRun } = await import("../src/lib/model-rotation");
    const { commit, ...override } = await resolveModelRotationForRun({
      userId: `rot-none-${randomUUID()}`,
      accountId: "acct-1",
      runId: randomUUID(),
      policy: { llmModel: "gpt-6-astra", redTeamLlmModel: "claude-haiku-4.5" }
    });
    expect(override).toEqual({});
    expect(typeof commit).toBe("function");
    expect(() => commit()).not.toThrow(); // no-op — nothing to persist
  });

  it("rotates the green seat per run with representation-weighted sampling, never returning the sentinel", async () => {
    noEnvKeys();
    const userId = `rot-green-${randomUUID()}`;
    const accountId = "acct-green";
    const { upsertUserApiKey } = await import("../src/lib/db");
    const { resolveModelRotationForRun, eligibleRotationPool, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    upsertUserApiKey(userId, "openai", "sk-test", "test");
    upsertUserApiKey(userId, "anthropic", "sk-test", "test");
    const { pool } = await eligibleRotationPool(userId);
    const random = mulberry32(42);
    for (let i = 0; i < 12; i++) {
      const out = await resolveModelRotationForRun({
        userId,
        accountId,
        runId: randomUUID(),
        policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL },
        random
      });
      expect(out.llmModel).toBeTruthy();
      expect(out.llmModel).not.toBe(LLM_MODEL_ROTATION_SENTINEL);
      expect(pool).toContain(out.llmModel!); // always a concrete eligible model
      expect(out.redTeamLlmModel).toBeUndefined(); // red seat not rotating
      expect(out.redTeamReasoningEffort).toBeUndefined(); // ...so its effort is untouched too
      // Per-team reasoning (2026-07-10): a rotating seat auto-sets the served model's curated
      // recommended effort on the run-scoped override.
      expect(out.llmReasoningEffort).toBeTruthy();
      expect(out.greenRotationPool).toEqual(pool);
      out.commit(); // commit-late: the pick audit is only written once the run serves the LLM
    }
  });

  // CHANGED (ST-4692): the weights used to read the trailing 30 days of committed pick audits for
  // one (user, account, seat).  They now read the seat's own `llm_usage` rows for the user, on any
  // account, all time — so a commit no longer moves anything, and a real call does.
  it("weights the pick by the seat's history in the app: a model that has served is a quarter as likely, but can still be picked", async () => {
    noEnvKeys();
    const userId = `rot-weight-${randomUUID()}`;
    const accountId = "acct-weight";
    const { upsertUserApiKey } = await import("../src/lib/db");
    const { resolveModelRotationForRun, eligibleRotationPool, greenFirstPickPool, modelSetHistoryCounts, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { recordLlmUsage } = await import("../src/lib/llm-usage");
    const { openRouterSlugFor } = await import("../src/lib/llm-model-catalog");
    upsertUserApiKey(userId, "openai", "sk-test", "test");
    const { pool } = await eligibleRotationPool(userId);
    const firstPick = greenFirstPickPool(pool);
    const n = firstPick.length;
    expect(n).toBeGreaterThanOrEqual(3);
    expect(firstPick[0]).not.toBe("gpt-6.1-sol");
    // An r on the uniform/weighted boundary: with no history (uniform weight 4, total 4n) it lands
    // in firstPick[0]'s slice (r * 4n < 4 for n >= 3); once firstPick[0] has the only history
    // (weight 1, total 4n - 3) the same r clears that quartered slice (r * (4n-3) = 2.5 >= 1) and
    // lands in firstPick[1]'s.
    const r = 2.5 / (4 * n - 3);
    const resolveAt = async (random: () => number, account: string = accountId) =>
      resolveModelRotationForRun({
        userId,
        accountId: account,
        runId: randomUUID(),
        policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL },
        random
      });
    const baseline = await resolveAt(() => r);
    expect(baseline.llmModel).toBe(firstPick[0]);
    // A committed pick audit is no longer history: the same r still resolves the same model.
    baseline.commit();
    expect((await resolveAt(() => r)).llmModel).toBe(firstPick[0]);
    // A real Green call IS history — recorded under the WIRE spelling, as the run does, and on a
    // DIFFERENT account, to prove the count folds spellings and spans the user's accounts.
    recordLlmUsage({ userId, provider: "openrouter", model: openRouterSlugFor(firstPick[0]!), context: "strategy", keySource: "user", connectedAccountId: "acct-elsewhere" });
    expect(modelSetHistoryCounts(userId, "green").get(firstPick[0]!)).toBe(1);
    expect((await resolveAt(() => r)).llmModel).toBe(firstPick[1]);
    // Well covered is NOT excluded: r = 0 still lands in firstPick[0]'s (weight-1) slice.
    expect((await resolveAt(() => 0)).llmModel).toBe(firstPick[0]);
    // Red's history never moves Green's weights (and the reverse): a Red review by firstPick[1]
    // leaves the Green pick where it was.
    recordLlmUsage({ userId, provider: "openrouter", model: openRouterSlugFor(firstPick[1]!), context: "red-team", keySource: "user", connectedAccountId: accountId });
    expect(modelSetHistoryCounts(userId, "green").get(firstPick[1]!)).toBeUndefined();
    expect(modelSetHistoryCounts(userId, "red").get(firstPick[1]!)).toBe(1);
    expect((await resolveAt(() => r)).llmModel).toBe(firstPick[1]);
    // Late spend is not a decision: a strategy-late row adds no history.
    recordLlmUsage({ userId, provider: "openrouter", model: openRouterSlugFor(firstPick[1]!), context: "strategy-late", keySource: "user" });
    expect(modelSetHistoryCounts(userId, "green").get(firstPick[1]!)).toBeUndefined();
    // Another user's history is never read.
    expect(modelSetHistoryCounts(`someone-else-${randomUUID()}`, "green").size).toBe(0);
  });

  it("random mode ignores history for the pick but still records it on the audit", async () => {
    noEnvKeys();
    const userId = `rot-random-${randomUUID()}`;
    const { upsertUserApiKey, getDb } = await import("../src/lib/db");
    const { resolveModelRotationForRun, eligibleRotationPool, greenFirstPickPool, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { recordLlmUsage } = await import("../src/lib/llm-usage");
    upsertUserApiKey(userId, "openai", "sk-test", "test");
    const { pool } = await eligibleRotationPool(userId);
    const firstPick = greenFirstPickPool(pool);
    const n = firstPick.length;
    expect(n).toBeGreaterThanOrEqual(3);
    for (let i = 0; i < 3; i++) recordLlmUsage({ userId, provider: "openai", model: firstPick[0]!, context: "strategy", keySource: "user" });
    // The same boundary r as the thin-history test: under thin-history it would skip firstPick[0]
    // (weight 1 of 4n - 3); under random every slice is 1/n and r < 1/n keeps firstPick[0].
    const r = 2.5 / (4 * n - 3);
    expect(r).toBeLessThan(1 / n);
    const runId = randomUUID();
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-random",
      runId,
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationMode: "random" },
      random: () => r
    });
    expect(out.llmModel).toBe(firstPick[0]);
    expect(out.greenSeat).toMatchObject({ selectionMode: "set-random", ownerSet: false, set: firstPick });
    expect(out.greenSeat?.failoverOrder).toBeUndefined();
    out.commit();
    const audits = (getDb().prepare("SELECT payload FROM audit_events WHERE kind = 'model_rotation_pick' AND user_id = ?").all(userId) as Array<{ payload: string }>)
      .map((row) => JSON.parse(row.payload) as { runId: string; mode?: string; historyCount?: number; weight?: number })
      .filter((row) => row.runId === runId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ mode: "random", historyCount: 3, weight: 1 });
    // The default (unset) mode is thin-history, and the receipt says so.
    const thin = await resolveModelRotationForRun({
      userId,
      accountId: "acct-random",
      runId: randomUUID(),
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL },
      random: () => r
    });
    expect(thin.llmModel).toBe(firstPick[1]);
    expect(thin.greenSeat?.selectionMode).toBe("set-thin-history");
  });

  it("rotates both seats independently and audits every pick with its weighting receipts; pick audits move no one's weights", async () => {
    noEnvKeys();
    const userId = `rot-both-${randomUUID()}`;
    const { upsertUserApiKey, getDb } = await import("../src/lib/db");
    const { resolveModelRotationForRun, eligibleRotationPool, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    upsertUserApiKey(userId, "openai", "sk-test", "test");
    const { pool } = await eligibleRotationPool(userId);
    const runId = randomUUID();
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-A",
      runId,
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL },
      random: () => 0
    });
    expect(out.llmModel).toMatch(/^gpt-/);
    expect(out.redTeamLlmModel).toMatch(/^gpt-/);
    // Same-model guarantee end-to-end: red samples from the pool MINUS green's pick, so one run
    // never serves the same model to both seats.
    expect(out.redTeamLlmModel).not.toBe(out.llmModel);
    // Per-team reasoning (2026-07-10): each rotated seat carries ITS served model's curated
    // recommended effort (unknown -> medium) on the run-scoped override.
    const { recommendedReasoningEffortForModel } = await import("../src/lib/model-reasoning-recommendations");
    expect(out.llmReasoningEffort).toBe(recommendedReasoningEffortForModel(out.llmModel));
    expect(out.redTeamReasoningEffort).toBe(recommendedReasoningEffortForModel(out.redTeamLlmModel, "red"));
    out.commit(); // pick audits are only written on commit (Finding 3: commit-late)
    const audits = getDb()
      .prepare("SELECT payload FROM audit_events WHERE kind = 'model_rotation_pick' AND user_id = ?")
      .all(userId) as Array<{ payload: string }>;
    const parsed = audits.map(
      (row) =>
        JSON.parse(row.payload) as {
          runId: string;
          seat: string;
          model: string;
          weight: number;
          representation: number;
          reasoningEffort?: string;
          mode?: string;
          historyCount?: number;
        }
    );
    expect(parsed.filter((p) => p.runId === runId).map((p) => p.seat).sort()).toEqual(["green", "red"]);
    for (const pick of parsed) {
      // The weighting receipts are part of the pick's audit trail.  First-ever picks have no
      // history, so every candidate is thin (weight 4) — CHANGED (ST-4692) from the old 2 / 1.
      expect(pick.weight).toBe(4);
      expect(pick.representation).toBe(0);
      // ST-4692: the audit names the mode the seat drew in and the picked model's history count.
      expect(pick.mode).toBe("thin-history");
      expect(pick.historyCount).toBe(0);
      expect(pick.model).not.toBe(LLM_MODEL_ROTATION_SENTINEL);
      // The served effort is part of the pick's audit trail.
      expect(pick.reasoningEffort).toBe(
        recommendedReasoningEffortForModel(pick.model, pick.seat === "red" ? "red" : "green")
      );
    }
    // CHANGED (ST-4692): committed PICKS are no longer anyone's history — only the seat's real
    // calls are (`llm_usage`).  So acct-A's two committed picks shift nothing, on any account: on
    // the uniform/weighted boundary r (see the weighting test above) acct-B still resolves
    // firstPick[0], exactly as a fresh user would.
    const { greenFirstPickPool } = await import("../src/lib/model-rotation");
    const firstPick = greenFirstPickPool(pool);
    const r = 2.5 / (4 * firstPick.length - 3);
    const other = await resolveModelRotationForRun({
      userId,
      accountId: "acct-B",
      runId: randomUUID(),
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL },
      random: () => r
    });
    expect(other.llmModel).toBe(firstPick[0]);
    expect(other.llmModel).toBe(out.llmModel); // acct-A's first pick was firstPick[0] too (r = 0)
  });

  it("fails the rotating seats closed (empty override models, not the sentinel) when no credential resolves at all", async () => {
    noEnvKeys();
    const { resolveModelRotationForRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { commit, ...override } = await resolveModelRotationForRun({
      userId: `rot-nokeys-${randomUUID()}`,
      accountId: "acct-1",
      runId: randomUUID(),
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL }
    });
    // No-defaults (owner 2026-07-07): an empty pool resolves the rotating seats to "" — the normal
    // unconfigured/fail-closed state — never the raw "__rotate__" sentinel nor a removed default.
    expect(override).toEqual({ llmModel: "", redTeamLlmModel: "", emptyReason: "empty_pool" });
    expect(typeof commit).toBe("function");
    expect(() => commit()).not.toThrow(); // no-op — no pointer to advance on an empty pool
  });

  it("defers the pick audit until commit() is called (commit-late)", async () => {
    noEnvKeys();
    const userId = `rot-commit-${randomUUID()}`;
    const accountId = "acct-commit";
    const { upsertUserApiKey, getDb } = await import("../src/lib/db");
    const { resolveModelRotationForRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    upsertUserApiKey(userId, "openai", "sk-test", "test");
    const auditCount = () =>
      (getDb()
        .prepare("SELECT COUNT(*) AS n FROM audit_events WHERE kind = 'model_rotation_pick' AND user_id = ?")
        .get(userId) as { n: number }).n;
    const out = await resolveModelRotationForRun({
      userId,
      accountId,
      runId: randomUUID(),
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL }
    });
    expect(out.llmModel).toBeTruthy();
    // Resolve alone must NOT write the pick audit (nothing may skew the next run's weights yet).
    expect(auditCount()).toBe(0);
    // commit() (the run reached the LLM) writes it.
    out.commit();
    expect(auditCount()).toBe(1);
  });

  // CHANGED (ST-4692): this test used to prove that an aborted run never skewed the weights
  // because the pick audit was the ledger.  The audit is no longer the ledger, so neither an
  // aborted run NOR a committed one moves the weights; only a call the seat really made does.
  it("an aborted run writes no pick audit, and neither it nor a committed pick skews the weights (Finding 3)", async () => {
    noEnvKeys();
    const userId = `rot-abort-${randomUUID()}`;
    const accountId = "acct-abort";
    const { upsertUserApiKey, getDb } = await import("../src/lib/db");
    const { resolveModelRotationForRun, eligibleRotationPool, greenFirstPickPool, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { recordLlmUsage } = await import("../src/lib/llm-usage");
    upsertUserApiKey(userId, "openai", "sk-test", "test");
    const { pool } = await eligibleRotationPool(userId);
    const firstPick = greenFirstPickPool(pool);
    expect(firstPick.length).toBeGreaterThanOrEqual(3);
    // Uniform/weighted boundary r (see the weighting test): no history -> firstPick[0]; after ONE
    // real firstPick[0] call -> firstPick[1].
    const r = 2.5 / (4 * firstPick.length - 3);
    const random = () => r;
    // Run 1 resolves a pick but ABORTS before commit (e.g. account unavailable / over budget).
    const first = await resolveModelRotationForRun({ userId, accountId, runId: randomUUID(), policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL }, random });
    // Run 2: the aborted run recorded nothing, so the same rng resolves the SAME model.
    const second = await resolveModelRotationForRun({ userId, accountId, runId: randomUUID(), policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL }, random });
    expect(first.llmModel).toBe(firstPick[0]);
    expect(second.llmModel).toBe(first.llmModel);
    const auditCount = () =>
      (getDb()
        .prepare("SELECT COUNT(*) AS n FROM audit_events WHERE kind = 'model_rotation_pick' AND user_id = ?")
        .get(userId) as { n: number }).n;
    expect(auditCount()).toBe(0); // nothing audited by the aborted runs
    // Run 2 commits (the run reached the LLM): one pick audit, and still no shift — a pick that
    // produced no call is not history.
    second.commit();
    expect(auditCount()).toBe(1);
    const third = await resolveModelRotationForRun({ userId, accountId, runId: randomUUID(), policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL }, random });
    expect(third.llmModel).toBe(first.llmModel);
    // The call itself is what counts: once firstPick[0] has really served, the same rng moves on.
    recordLlmUsage({ userId, provider: "openai", model: firstPick[0]!, context: "strategy", keySource: "user", connectedAccountId: accountId });
    const fourth = await resolveModelRotationForRun({ userId, accountId, runId: randomUUID(), policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL }, random });
    expect(fourth.llmModel).toBe(firstPick[1]);
  });
});

describe("recommendedReasoningEffortForModel (curated rotation efforts)", () => {
  it("uses role-aware GPT-5.6 efforts while preserving provider-safe defaults", async () => {
    const { recommendedReasoningEffortForModel, reasoningAdviceForModel } = await import("../src/lib/model-reasoning-recommendations");
    expect(recommendedReasoningEffortForModel("deepseek-v4-flash")).toBe("none");
    expect(recommendedReasoningEffortForModel("deepseek-v4-pro")).toBe("none");
    // 2026-09-18 catalog cleanup: gpt-5.4-mini / gpt-5.6-terra removed. The remaining curated
    // GPT rows (gpt-6-astra, gpt-6-astra-pro, gpt-5.6-sol, gpt-5.6-luna) carry the same role-aware
    // recommendation contract.
    expect(recommendedReasoningEffortForModel("gpt-5.6-luna", "chat")).toBe("low");
    expect(recommendedReasoningEffortForModel("gpt-5.6-sol", "red")).toBe("high");
    expect(recommendedReasoningEffortForModel("claude-fable-latest")).toBe("medium");
    expect(recommendedReasoningEffortForModel("some-custom-model")).toBe("medium");
    expect(recommendedReasoningEffortForModel(undefined)).toBe("medium");
    // mistral-medium-latest's advice carries the 2026-07-10 benchmark tradeoff: None is fast/cheap
    // but proposes nothing, High actually proposes but is far slower/costlier.
    expect(reasoningAdviceForModel("mistral-medium-latest")).toMatch(/EMPTY proposal list/);
    expect(reasoningAdviceForModel("mistral-medium-latest")).toMatch(/\$0\.07/);
  });

  it("every rotation-pool model's recommended effort survives the interactive clamp unchanged", async () => {
    // Rotation must never auto-set an effort the interactive strategy path would then silently
    // rewrite (e.g. recommending high for gpt-5.5, or medium for a DeepSeek that treats it as off).
    const { MODEL_ROTATION_POOL } = await import("../src/lib/model-rotation");
    const { recommendedReasoningEffortForModel } = await import("../src/lib/model-reasoning-recommendations");
    const { interactiveStrategyReasoningEffort, reasoningCapabilityForModel } = await import("../src/lib/llm-request");
    for (const model of MODEL_ROTATION_POOL) {
      const recommended = recommendedReasoningEffortForModel(model);
      const served = interactiveStrategyReasoningEffort(model, recommended);
      if (reasoningCapabilityForModel(model)) expect(served, model).toBe(recommended);
      else expect(served, model).toBeUndefined();
    }
  });
});

describe("implicitGreenRotationFallbacks", () => {
  it("takes every other unused pool model after the primary up to the rotation failover cap", async () => {
    const { implicitGreenRotationFallbacks, ROTATION_IMPLICIT_GREEN_FAILOVERS } = await import("../src/lib/model-rotation");
    expect(ROTATION_IMPLICIT_GREEN_FAILOVERS).toBeGreaterThanOrEqual(10);
    expect(implicitGreenRotationFallbacks(["a", "b", "c", "d"], "b")).toEqual(["a", "c", "d"]);
    expect(implicitGreenRotationFallbacks(["a", "b", "c"], "a", ["c"])).toEqual(["b"]);
    expect(implicitGreenRotationFallbacks(["a"], "a")).toEqual([]);
  });

  it("greenFirstPickPool returns the full pool now that UNSERVABLE_OPENROUTER_FIRST_PICKS is empty", async () => {
    // 2026-09-18: gpt-5.6-terra (the only historical unservable-first-pick) was removed from the
    // curated catalog and the unservable list is empty. greenFirstPickPool therefore returns the
    // pool unchanged. The implicit-fallback invariant still binds the rotation to
    // gemini-4-hydrogen + mistral-medium-latest as the two seats below claude-haiku.
    const {
      greenFirstPickPool,
      implicitGreenRotationFallbacks,
      MODEL_ROTATION_POOL,
      UNSERVABLE_OPENROUTER_FIRST_PICKS
    } = await import("../src/lib/model-rotation");
    expect(UNSERVABLE_OPENROUTER_FIRST_PICKS).toEqual([]);
    const firstPick = greenFirstPickPool(MODEL_ROTATION_POOL);
    expect(new Set(firstPick)).toEqual(new Set(MODEL_ROTATION_POOL));
    expect(firstPick).toContain("gemini-4-hydrogen");
    expect(firstPick).toContain("mistral-medium-latest");
    const fallbacks = implicitGreenRotationFallbacks(MODEL_ROTATION_POOL, "claude-haiku-latest");
    expect(fallbacks[0]).toBe("gemini-4-hydrogen");
    expect(fallbacks[1]).toBe("mistral-medium-latest");
    expect(fallbacks.length).toBeGreaterThan(2);
    expect(fallbacks).not.toContain("claude-haiku-latest");
  });

  it("rotationPoolExcludingCooldown drops 403-cooled slugs for this user but fail-opens when all are cooling", async () => {
    const {
      clearOpenRouterModelCooldowns,
      recordOpenRouterModelNotFound,
      rotationPoolExcludingCooldown
    } = await import("../src/lib/model-rotation");
    clearOpenRouterModelCooldowns();
    try {
      recordOpenRouterModelNotFound("mistral-medium-3-5", { status: 403, userId: "u1", detail: "no access" });
      expect(rotationPoolExcludingCooldown(["a", "mistral-medium-3-5", "c"], "u1")).toEqual(["a", "c"]);
      expect(rotationPoolExcludingCooldown(["a", "mistral-medium-3-5", "c"], "u2")).toEqual(["a", "mistral-medium-3-5", "c"]);
      recordOpenRouterModelNotFound("a", { status: 403, userId: "u1" });
      recordOpenRouterModelNotFound("c", { status: 403, userId: "u1" });
      expect(rotationPoolExcludingCooldown(["a", "mistral-medium-3-5", "c"], "u1")).toEqual(["a", "mistral-medium-3-5", "c"]);
    } finally {
      clearOpenRouterModelCooldowns();
    }
  });

  // 2026-09-24 fix (board 687a5fb4): a model that just told us it 403'd/404'd must never be
  // offered right back as the "alternate" for that exact failure.
  it("excludes a slug currently inside an OpenRouter 404/403 cooldown from the alternate picks", async () => {
    const {
      clearOpenRouterModelCooldowns,
      implicitGreenRotationFallbacks,
      recordOpenRouterModelNotFound
    } = await import("../src/lib/model-rotation");
    clearOpenRouterModelCooldowns();
    try {
      // Without any cooldown, every other pool member is an alternate after primary "b".
      expect(implicitGreenRotationFallbacks(["a", "b", "c", "d"], "b")).toEqual(["a", "c", "d"]);
      recordOpenRouterModelNotFound("a"); // simulates a 403/404 just observed on "a"
      expect(implicitGreenRotationFallbacks(["a", "b", "c", "d"], "b")).toEqual(["c", "d"]);
    } finally {
      clearOpenRouterModelCooldowns();
    }
  });

  it("an expired cooldown re-admits the slug as an alternate pick again", async () => {
    const {
      clearOpenRouterModelCooldowns,
      implicitGreenRotationFallbacks,
      recordOpenRouterModelNotFound,
      OPENROUTER_MODEL_NOT_FOUND_COOLDOWN_MS
    } = await import("../src/lib/model-rotation");
    clearOpenRouterModelCooldowns();
    try {
      const now = Date.now();
      vi.setSystemTime(now);
      recordOpenRouterModelNotFound("a");
      expect(implicitGreenRotationFallbacks(["a", "b", "c", "d"], "b", [], now)).toEqual(["c", "d"]);
      const afterCooldown = now + OPENROUTER_MODEL_NOT_FOUND_COOLDOWN_MS + 1;
      expect(implicitGreenRotationFallbacks(["a", "b", "c", "d"], "b", [], afterCooldown)).toEqual(["a", "c", "d"]);
    } finally {
      vi.useRealTimers();
      clearOpenRouterModelCooldowns();
    }
  });
});

// 2026-09-25 review round (follow-up to #3761, board 687a5fb4).  Reviewers found three gaps in
// the rotation failover this lane added: (1) Red's implicit fallbacks were built from the FULL
// pool, so Green's own pick (a preferred failover seat) could be Red's first fallback and the
// proposer would review its own opening; Green's implicit chain could likewise contain Red's
// model; (2) the 403 cooldown was one process-wide Map keyed by slug only, so one user's key
// restriction (or a moderation-flagged prompt) cooled that model for every user; (3) the new
// `redRotationPool` field had no coverage at all.
describe("rotation review round: cross-seat exclusion, per-user 403 cooldown, redRotationPool", () => {
  it("rotates the red seat alone and exposes redRotationPool (green seat untouched)", async () => {
    noEnvKeys();
    const userId = `rot-red-${randomUUID()}`;
    const { upsertUserApiKey } = await import("../src/lib/db");
    const { resolveModelRotationForRun, eligibleRotationPool, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    upsertUserApiKey(userId, "openai", "sk-test", "test");
    const { pool } = await eligibleRotationPool(userId);
    expect(pool.length).toBeGreaterThanOrEqual(2);
    // A fixed Green model that is NOT in this user's rotation pool (only an OpenAI key resolves, so
    // no Claude model is eligible) leaves Red's pool untouched.
    expect(pool).not.toContain("claude-haiku-latest");
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-red",
      runId: randomUUID(),
      policy: { llmModel: "claude-haiku-latest", redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL },
      random: mulberry32(7)
    });
    expect(out.redTeamLlmModel).toBeTruthy();
    expect(out.redTeamLlmModel).not.toBe(LLM_MODEL_ROTATION_SENTINEL);
    expect(pool).toContain(out.redTeamLlmModel!);
    expect(out.llmModel).toBeUndefined();
    expect(out.greenRotationPool).toBeUndefined();
    expect(out.redRotationPool).toEqual(pool);
  });

  it("a red-only rotation never picks (or falls back to) the Green seat's fixed model", async () => {
    noEnvKeys();
    const userId = `rot-red-fixed-green-${randomUUID()}`;
    const { upsertUserApiKey } = await import("../src/lib/db");
    const { resolveModelRotationForRun, eligibleRotationPool, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    upsertUserApiKey(userId, "openai", "sk-test", "test");
    const { pool } = await eligibleRotationPool(userId);
    expect(pool.length).toBeGreaterThanOrEqual(2);
    const greenFixed = pool[0]!;
    for (const seed of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) {
      const out = await resolveModelRotationForRun({
        userId,
        accountId: "acct-red-fixed",
        runId: randomUUID(),
        policy: { llmModel: greenFixed, redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL },
        random: seed === 0 ? () => 0 : mulberry32(seed)
      });
      expect(out.redTeamLlmModel).not.toBe(greenFixed);
      expect(out.redRotationPool).toEqual(pool.filter((model) => model !== greenFixed));
    }
  });

  it("when both seats rotate, redRotationPool excludes Green's pick", async () => {
    noEnvKeys();
    const userId = `rot-both-pool-${randomUUID()}`;
    const { upsertUserApiKey } = await import("../src/lib/db");
    const { resolveModelRotationForRun, eligibleRotationPool, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    upsertUserApiKey(userId, "openai", "sk-test", "test");
    const { pool } = await eligibleRotationPool(userId);
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-both-pool",
      runId: randomUUID(),
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL },
      random: () => 0
    });
    expect(out.greenRotationPool).toEqual(pool);
    expect(out.redRotationPool).toEqual(pool.filter((model) => model !== out.llmModel));
    expect(out.redRotationPool).not.toContain(out.llmModel);
  });

  it("planRotationImplicitFallbacks never offers Green's model to Red, nor Red's model to Green (reviewer P1 scenario)", async () => {
    const { planRotationImplicitFallbacks, MODEL_ROTATION_POOL, clearOpenRouterModelCooldowns } = await import("../src/lib/model-rotation");
    clearOpenRouterModelCooldowns();
    const pool = [...MODEL_ROTATION_POOL];
    expect(pool).toContain("gemini-4-hydrogen");
    expect(pool).toContain("mistral-medium-latest");
    // Exact reviewer scenario: Green picks gemini-4-hydrogen (the FIRST preferred failover
    // seat) and Red picks something else.  Before the fix Red's first fallback was
    // gemini-4-hydrogen, i.e. the proposer reviewing its own opening.
    const planned = planRotationImplicitFallbacks({
      userId: "local",
      greenRotationPool: pool,
      redRotationPool: pool, // even handed the FULL pool, the planner must exclude Green's model
      greenPick: "gemini-4-hydrogen",
      redPick: "claude-haiku-latest",
      greenPrimary: "gemini-4-hydrogen",
      redPrimary: "claude-haiku-latest"
    });
    expect(planned.red).not.toContain("gemini-4-hydrogen");
    expect(planned.red).not.toContain("claude-haiku-latest");
    expect(planned.red.length).toBeGreaterThan(2);
    expect(planned.green).not.toContain("claude-haiku-latest");
    expect(planned.green).not.toContain("gemini-4-hydrogen");
    expect(planned.green.length).toBeGreaterThan(2);

    // Reverse direction: Red picked a preferred Green failover seat, so Green must not fail over to it.
    const reverse = planRotationImplicitFallbacks({
      userId: "local",
      greenRotationPool: pool,
      redRotationPool: pool,
      greenPick: "claude-haiku-latest",
      redPick: "gemini-4-hydrogen",
      greenPrimary: "claude-haiku-latest",
      redPrimary: "gemini-4-hydrogen"
    });
    expect(reverse.green).not.toContain("gemini-4-hydrogen");
    expect(reverse.red).not.toContain("claude-haiku-latest");

    // A FIXED (non-rotating) seat's model is excluded too, compared by model line: a namespaced
    // or wire spelling of the same model must not slip through.
    const fixedGreen = planRotationImplicitFallbacks({
      userId: "local",
      redRotationPool: pool,
      redPick: "claude-haiku-latest",
      greenPrimary: "openrouter/google/gemini-4-hydrogen",
      redPrimary: "claude-haiku-latest"
    });
    expect(fixedGreen.green).toEqual([]);
    expect(fixedGreen.red).not.toContain("gemini-4-hydrogen");
    expect(fixedGreen.red.length).toBeGreaterThan(2);

    // Owner-configured fallbacks win unchanged: no implicit chain is planned for that seat.
    const explicit = planRotationImplicitFallbacks({
      userId: "local",
      greenRotationPool: pool,
      redRotationPool: pool,
      greenPick: "gemini-4-hydrogen",
      redPick: "claude-haiku-latest",
      greenPrimary: "gemini-4-hydrogen",
      redPrimary: "claude-haiku-latest",
      explicitGreenFallbacks: ["gpt-5.6-sol"],
      explicitRedFallbacks: ["mistral-small-latest"]
    });
    expect(explicit).toEqual({ green: [], red: [] });
  });

  it("scopes a 403 cooldown to the user whose key saw it; a 404 stays catalog-wide", async () => {
    const {
      clearOpenRouterModelCooldowns,
      implicitGreenRotationFallbacks,
      isOpenRouterModelCoolingDown,
      recordOpenRouterModelNotFound,
      applyRotationAvailabilityFailOpen
    } = await import("../src/lib/model-rotation");
    clearOpenRouterModelCooldowns();
    try {
      const regionBody = '{"error":{"message":"This model is not available in your region.","code":403}}';
      expect(recordOpenRouterModelNotFound("mistralai/mistral-medium-3.5", { status: 403, userId: "user-a", detail: regionBody })).toBe(true);
      expect(isOpenRouterModelCoolingDown("mistralai/mistral-medium-3.5", Date.now(), "user-a")).toBe(true);
      // Another user, whose key may well have access, is untouched.
      expect(isOpenRouterModelCoolingDown("mistralai/mistral-medium-3.5", Date.now(), "user-b")).toBe(false);
      expect(isOpenRouterModelCoolingDown("mistralai/mistral-medium-3.5")).toBe(false);
      expect(implicitGreenRotationFallbacks(["a", "mistralai/mistral-medium-3.5", "c"], "a", [], Date.now(), "user-b")).toEqual([
        "mistralai/mistral-medium-3.5",
        "c"
      ]);
      expect(implicitGreenRotationFallbacks(["a", "mistralai/mistral-medium-3.5", "c"], "a", [], Date.now(), "user-a")).toEqual(["c"]);
      expect(applyRotationAvailabilityFailOpen(["mistralai/mistral-medium-3.5", "c"], Date.now(), "user-b")).toEqual(["mistralai/mistral-medium-3.5", "c"]);
      expect(applyRotationAvailabilityFailOpen(["mistralai/mistral-medium-3.5", "c"], Date.now(), "user-a")).toEqual(["c"]);

      // 404 = unknown slug for everyone: catalog-wide for whole-pool rotation.
      expect(recordOpenRouterModelNotFound("anthropic/claude-opus-4-8", { status: 404, userId: "user-a" })).toBe(true);
      expect(isOpenRouterModelCoolingDown("anthropic/claude-opus-4-8", Date.now(), "user-b")).toBe(true);
      expect(isOpenRouterModelCoolingDown("anthropic/claude-opus-4-8")).toBe(true);
    } finally {
      clearOpenRouterModelCooldowns();
    }
  });

  // ST-4692 review, second pass (verify-sets-3): OpenRouter can answer 404 for one account's routing
  // miss (a data-policy setting of one key), so the owner's model sets read only the user's OWN
  // cooldowns.  User A's 404 must not empty user B's in-set failover chain for six hours.
  it("a 404 another user got does not narrow this user's model-set chain; this user's own 404 does", async () => {
    const { clearOpenRouterModelCooldowns, isOpenRouterModelCoolingDown, isOpenRouterModelCoolingDownForUser, planRotationImplicitFallbacks, recordOpenRouterModelNotFound } =
      await import("../src/lib/model-rotation");
    clearOpenRouterModelCooldowns();
    try {
      expect(recordOpenRouterModelNotFound("gemini-4-hydrogen", { status: 404, userId: "user-a" })).toBe(true);
      expect(isOpenRouterModelCoolingDownForUser("gemini-4-hydrogen", Date.now(), "user-a")).toBe(true);
      expect(isOpenRouterModelCoolingDownForUser("gemini-4-hydrogen", Date.now(), "user-b")).toBe(false);
      expect(isOpenRouterModelCoolingDownForUser("gemini-4-hydrogen", Date.now())).toBe(false);
      // Whole-pool rotation still treats the 404 as catalog-wide (unchanged).
      expect(isOpenRouterModelCoolingDown("gemini-4-hydrogen", Date.now(), "user-b")).toBe(true);
      // User B's Red set {mistral-small-latest, gemini-4-hydrogen}: Red drew mistral, so hydrogen is
      // B's whole in-set chain.  Before this fix the chain was [] and B's opening could be held.
      const plan = (userId: string) =>
        planRotationImplicitFallbacks({
          userId,
          redRotationPool: ["mistral-small-latest", "gemini-4-hydrogen"],
          redSetFailoverOrder: ["gemini-4-hydrogen"],
          redPick: "mistral-small-latest",
          redPrimary: "mistral-small-latest",
          greenPrimary: "gpt-6-luna"
        });
      expect(plan("user-b")).toEqual({ green: [], red: ["gemini-4-hydrogen"], redInSet: true });
      // CHANGED (ST-4692 repair S4; owner, Dec 2, 2026: "never silently ignore anything"): the
      // chosen model the chain leaves out while paused is now returned with why, for the receipt.
      expect(plan("user-a")).toEqual({
        green: [],
        red: [],
        redInSet: true,
        redInSetLeftOut: [{ model: "gemini-4-hydrogen", reason: "cooling down after an access error" }]
      });
      // A 404 with no user (the historical call shape) cools only the catalog-wide key.
      clearOpenRouterModelCooldowns();
      recordOpenRouterModelNotFound("gemini-4-hydrogen");
      expect(isOpenRouterModelCoolingDown("gemini-4-hydrogen")).toBe(true);
      expect(plan("user-a").red).toEqual(["gemini-4-hydrogen"]);
    } finally {
      clearOpenRouterModelCooldowns();
    }
  });

  it("never cools a model on a moderation-flagged 403 (a property of one prompt, not the model)", async () => {
    const { clearOpenRouterModelCooldowns, isOpenRouterModelCoolingDown, recordOpenRouterModelNotFound } = await import(
      "../src/lib/model-rotation"
    );
    clearOpenRouterModelCooldowns();
    try {
      const moderation = JSON.stringify({
        error: {
          code: 403,
          message: 'openai/gpt-5.6-sol requires moderation on OpenRouter. Your input was flagged for "violence".',
          metadata: { reasons: ["violence"], flagged_input: "...", provider_name: "OpenAI", model_slug: "openai/gpt-5.6-sol" }
        }
      });
      expect(recordOpenRouterModelNotFound("openai/gpt-5.6-sol", { status: 403, userId: "user-a", detail: moderation })).toBe(false);
      expect(isOpenRouterModelCoolingDown("openai/gpt-5.6-sol", Date.now(), "user-a")).toBe(false);
      expect(isOpenRouterModelCoolingDown("openai/gpt-5.6-sol")).toBe(false);
    } finally {
      clearOpenRouterModelCooldowns();
    }
  });
});

// Second review pass (d1-named-failover, lead decision D1): Green's NAMED fallback list is tried
// with the one line Red can review with last, so a Green failover keeps a reviewer when it can.
describe("orderGreenNamedFallbacksForRed", () => {
  it("moves entries on Red's only line behind the others, keeping both groups in stored order", async () => {
    const { orderGreenNamedFallbacksForRed } = await import("../src/lib/model-rotation");
    expect(
      orderGreenNamedFallbacksForRed({
        fallbacks: ["gpt-6-luna", "gemini-4-hydrogen", "openai/gpt-6-luna", "mistral-small-latest"],
        redPrimary: "gpt-6-luna",
        redChain: []
      })
    ).toEqual(["gemini-4-hydrogen", "mistral-small-latest", "gpt-6-luna", "openai/gpt-6-luna"]);
    // Red's chain all on its primary's line (another spelling) still leaves one line.
    expect(
      orderGreenNamedFallbacksForRed({ fallbacks: ["gpt-6-luna", "gemini-4-hydrogen"], redPrimary: "gpt-6-luna", redChain: ["openai/gpt-6-luna", "__rotate__", 7] })
    ).toEqual(["gemini-4-hydrogen", "gpt-6-luna"]);
    // Nothing else to try: kept (the opening is then held, never reviewed by its proposer).
    expect(orderGreenNamedFallbacksForRed({ fallbacks: ["gpt-6-luna"], redPrimary: "gpt-6-luna", redChain: [] })).toEqual(["gpt-6-luna"]);
  });

  it("leaves the list alone when Red has two lines, has no model, or the owner paired the seats", async () => {
    const { orderGreenNamedFallbacksForRed } = await import("../src/lib/model-rotation");
    const fallbacks = ["gpt-6-luna", "gemini-4-hydrogen"];
    expect(orderGreenNamedFallbacksForRed({ fallbacks, redPrimary: "gpt-6-luna", redChain: ["mistral-small-latest"] })).toEqual(fallbacks);
    expect(orderGreenNamedFallbacksForRed({ fallbacks, redPrimary: "", redChain: [] })).toEqual(fallbacks);
    expect(orderGreenNamedFallbacksForRed({ fallbacks, redPrimary: "__rotate__", redChain: [] })).toEqual(fallbacks);
    expect(orderGreenNamedFallbacksForRed({ fallbacks, redPrimary: "gpt-6-luna", redChain: [], ownerExplicitPair: true })).toEqual(fallbacks);
    expect(orderGreenNamedFallbacksForRed({ fallbacks: [], redPrimary: "gpt-6-luna", redChain: [] })).toEqual([]);
  });
});

// Owner ruling 7 (Dec 2, 2026): "can still have named fallbacks optionally though should fallback
// to other options within the list before the fallback options that are optionally listed."
describe("namedFallbacksAfterSet (owner ruling 7: chosen models first, then the named list)", () => {
  it("keeps the named list in the owner's order, minus chosen models, the start model, repeats and non-models", async () => {
    const { namedFallbacksAfterSet } = await import("../src/lib/model-rotation");
    expect(
      namedFallbacksAfterSet({
        named: ["deepseek-flash-latest", "gemini-4-hydrogen", "  ", "__rotate__", 7, "claude-haiku-latest", "deepseek-flash-latest", "my-lab/x"],
        storedSet: ["gemini-4-hydrogen", "custom:my-lab/x", "mistral-small-latest"],
        pick: "claude-haiku-latest"
      })
    ).toEqual(["deepseek-flash-latest"]);
    // Nothing named: no tail (nothing outside the set is ever added).
    expect(namedFallbacksAfterSet({ named: undefined, storedSet: ["gemini-4-hydrogen"], pick: "gemini-4-hydrogen" })).toEqual([]);
    // A one-model set: its named fallbacks follow it, as for a single model.
    expect(namedFallbacksAfterSet({ named: ["gpt-6-luna", "deepseek-flash-latest"], storedSet: ["gemini-4-hydrogen"], pick: "gemini-4-hydrogen" })).toEqual([
      "gpt-6-luna",
      "deepseek-flash-latest"
    ]);
  });

  it("puts the named list after the set's other members for a Red review outside a run", async () => {
    noEnvKeys();
    const userId = `rot-ruling7-red-${randomUUID()}`;
    const { upsertUserApiKey } = await import("../src/lib/db");
    upsertUserApiKey(userId, "openrouter", "sk-test-openrouter", "test");
    const { resolveRotatingRedSeatOutsideRun, eligibleRotationPool } = await import("../src/lib/model-rotation");
    const { pool } = await eligibleRotationPool(userId);
    const set = [pool[0]!, pool[1]!];
    const named = pool[2]!;
    const out = await resolveRotatingRedSeatOutsideRun({
      userId,
      policy: { redTeamLlmModel: "__rotate__", redTeamRotationModels: set, redTeamFallbackModels: [named, set[0]!], redTeamRotationMode: "random" },
      random: () => 0
    });
    expect(set).toContain(out?.model);
    const other = set.find((model) => model !== out?.model)!;
    expect(out?.fallbacks).toEqual([other, named]);
    // The receipt's failover order is the chosen part only.
    expect(out?.seat.failoverOrder).toEqual([other]);
  });
});

describe("owner rotation selection (ST-4589: llmRotationModels / redTeamRotationModels)", () => {
  type PickAudit = {
    runId: string;
    seat: string;
    model: string;
    selection?: string[];
    selectionPoolSize?: number;
    selectionFallback?: boolean;
  };
  async function pickAudits(userId: string, runId: string): Promise<PickAudit[]> {
    const { getDb } = await import("../src/lib/db");
    return (
      getDb()
        .prepare("SELECT payload FROM audit_events WHERE kind = 'model_rotation_pick' AND user_id = ?")
        .all(userId) as Array<{ payload: string }>
    )
      .map((row) => JSON.parse(row.payload) as PickAudit)
      .filter((row) => row.runId === runId);
  }
  /** A user whose OpenRouter key resolves every catalog model (availability is not checked in tests). */
  async function openRouterUser(prefix: string): Promise<string> {
    noEnvKeys();
    const userId = `${prefix}-${randomUUID()}`;
    const { upsertUserApiKey } = await import("../src/lib/db");
    upsertUserApiKey(userId, "openrouter", "sk-test-openrouter", "test");
    return userId;
  }

  it("restricts the Green pick to the selected models and records the selection on the audit", async () => {
    const userId = await openRouterUser("rot-sel-green");
    const { resolveModelRotationForRun, eligibleRotationPool, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { pool } = await eligibleRotationPool(userId);
    expect(pool.length).toBeGreaterThanOrEqual(4);
    const selection = [pool[1]!, pool[3]!];
    const random = mulberry32(11);
    for (let i = 0; i < 10; i++) {
      const runId = randomUUID();
      const out = await resolveModelRotationForRun({
        userId,
        accountId: "acct-sel",
        runId,
        policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: selection },
        random
      });
      expect(selection).toContain(out.llmModel);
      expect(out.greenRotationPool).toEqual(selection);
      // CHANGED (ST-4692): there is no backup pool any more.  The seat's receipt says it drew
      // from the owner's own set, and the failover order is the OTHER member of that set only.
      expect(out.greenSeat).toMatchObject({ selectionMode: "set-thin-history", ownerSet: true, set: selection });
      expect(out.greenSeat?.failoverOrder).toEqual(selection.filter((model) => model !== out.llmModel));
      out.commit();
      const [audit] = await pickAudits(userId, runId);
      expect(audit).toMatchObject({ seat: "green", selection, selectionPoolSize: 2, selectionFallback: false });
    }
  });

  it("keeps a feasible distinct pair when a strict Red pool overlaps Green", async () => {
    const userId = await openRouterUser("rot-overlap");
    const { resolveModelRotationForRun, eligibleRotationPool, greenFirstPickPool, LLM_MODEL_ROTATION_SENTINEL } =
      await import("../src/lib/model-rotation");
    const { isSameModelLine } = await import("../src/lib/model-identity");
    // (main's catalogRotationSelection(...).models is this branch's rotationSetSelection(...).catalog.)
    const { rotationSetSelection } = await import("../src/lib/model-rotation-selection");
    const { pool } = await eligibleRotationPool(userId);
    const candidates = greenFirstPickPool(rotationSetSelection(pool).catalog);
    const shared = candidates[0]!;
    const other = candidates.find((id) => !isSameModelLine(id, shared))!;
    expect(shared).toBeTruthy();
    expect(other).toBeTruthy();
    const policy = {
      llmModel: LLM_MODEL_ROTATION_SENTINEL,
      redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL,
      llmRotationModels: [shared, other],
      redTeamRotationModels: [shared],
      llmRotationMode: "random" as const,
      redTeamRotationMode: "random" as const
    };
    const out = await resolveModelRotationForRun({
      userId, accountId: "acct-overlap", runId: randomUUID(), policy, random: () => 0
    });
    expect(out.llmModel).toBe(other);
    expect(out.redTeamLlmModel).toBe(shared);
    expect(out.emptyReason).toBeUndefined();

    // CHANGED EXPECTATION (ST-4692 merge, lead decision D1; needs the lead's acceptance because it
    // reverses live #5525 behaviour): was Red "" with emptyReason "empty_pool".  Both teams'
    // stored sets hold only `shared`, so the owner explicitly put one model on both teams.  The
    // owner revision of 2026-07-07 (docs/single-adversary-consolidation.md, "OWNER REVISION
    // 2026-07-07 — supersedes the independence design below") says: "Same model for both is
    // ALLOWED if the user picks it. ... Independence is the user's choice, optionally *nudged* by
    // a non-blocking Settings hint — never enforced."  main's own src/lib/red-team.ts (the
    // fallback self-review skip) agrees: "picking one model for both seats is the owner's call
    // (and a one-model rotation pool degenerates to it by design)".  The owner's ruling 7 of
    // Dec 2, 2026 keeps D1 for Red.  So Red reviews with `shared`.  main's PR #5525 strict-pool
    // path held Red here instead.  Not an identity-rule (R6) change.
    const impossible = await resolveModelRotationForRun({
      userId, accountId: "acct-overlap", runId: randomUUID(),
      policy: { ...policy, llmRotationModels: [shared] }, random: () => 0
    });
    expect(impossible.llmModel).toBe(shared);
    expect(impossible.redTeamLlmModel).toBe(shared);
    expect(impossible.emptyReason).toBeUndefined();
    expect(impossible.redSeat).toMatchObject({ ownerExplicitSameModel: true });

    const pinned = await resolveModelRotationForRun({
      userId, accountId: "acct-overlap", runId: randomUUID(),
      policy: { ...policy, rotationPin: { green: shared, label: "preserve Green experiment" } },
      random: () => 0
    });
    expect(pinned.llmModel).toBe(shared);
    expect(pinned.redTeamLlmModel).toBe("");
  });

  // ST-4692 merge repair (verifier V3): only a live pin that FORCES Green onto Red's only line
  // turns Green's avoidance of that line off.  Every other pin shape behaves exactly like no pin:
  // Green draws off Red's line and Red keeps its reviewer.
  it("keeps Green off Red's only line under every pin that does not force Green onto it", async () => {
    const userId = await openRouterUser("rot-pin-scope");
    const { resolveModelRotationForRun, eligibleRotationPool, greenFirstPickPool, LLM_MODEL_ROTATION_SENTINEL } =
      await import("../src/lib/model-rotation");
    const { isSameModelLine } = await import("../src/lib/model-identity");
    const { rotationSetSelection } = await import("../src/lib/model-rotation-selection");
    const { pool } = await eligibleRotationPool(userId);
    const candidates = greenFirstPickPool(rotationSetSelection(pool).catalog);
    const shared = candidates[0]!;
    const other = candidates.find((id) => !isSameModelLine(id, shared))!;
    const base = {
      llmModel: LLM_MODEL_ROTATION_SENTINEL,
      redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL,
      llmRotationModels: [shared, other],
      redTeamRotationModels: [shared],
      llmRotationMode: "random" as const,
      redTeamRotationMode: "random" as const
    };
    const shapes: Array<[string, ModelRotationPin | undefined]> = [
      ["no pin", undefined],
      ["a Red-only pin", { red: shared, label: "red experiment" }],
      ["a weights-only pin", { weights: { [other]: 1 }, label: "weights" }],
      ["an expired Green pin", { green: shared, label: "old", expiresAt: "2020-01-01T00:00:00.000Z" }],
      ["a live Green pin on another line", { green: other, label: "live elsewhere" }]
    ];
    for (const [name, pin] of shapes) {
      const out = await resolveModelRotationForRun({
        userId,
        accountId: "acct-pin-scope",
        runId: randomUUID(),
        policy: pin === undefined ? base : { ...base, rotationPin: pin },
        random: () => 0
      });
      expect(out.llmModel, name).toBe(other);
      expect(out.redTeamLlmModel, name).toBe(shared);
      expect(out.redUnavailable, name).toBeUndefined();
    }
    // The one shape that does turn it off (JET's case above): Green serves the pinned line and
    // Red, with nothing else in its set, is held.
    const forced = await resolveModelRotationForRun({
      userId,
      accountId: "acct-pin-scope",
      runId: randomUUID(),
      policy: { ...base, rotationPin: { green: shared, label: "live on Red's line" } },
      random: () => 0
    });
    expect(forced.llmModel).toBe(shared);
    expect(forced.redTeamLlmModel).toBe("");
    expect(forced.redUnavailable?.reason).toBe("only_proposer");
  });


  // CHANGED (ST-4692): was "keeps a model a pin weighted to 0 out of the backup failover pool
  // too".  The backup pool is gone; the same guarantee now holds for the in-set failover order.
  it("keeps a model a pin weighted to 0 out of the in-set failover chain too (not just the seat pool)", async () => {
    const userId = await openRouterUser("rot-sel-pin-zero");
    const { resolveModelRotationForRun, eligibleRotationPool, planRotationImplicitFallbacks, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { pool } = await eligibleRotationPool(userId);
    const selection = [pool[1]!, pool[3]!, pool[4]!];
    const zeroed = pool[3]!;
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-sel-pin-zero",
      runId: randomUUID(),
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: selection, rotationPin: { weights: { [zeroed]: 0 }, label: "zero-one" } },
      random: () => 0
    });
    expect(out.greenRotationPool).not.toContain(zeroed);
    expect(out.greenSeat?.ownerSet).toBe(true);
    expect(out.greenSeat?.failoverOrder).toBeDefined();
    expect(out.greenSeat?.failoverOrder).not.toContain(zeroed);
    const chain = planRotationImplicitFallbacks({
      userId,
      greenRotationPool: out.greenRotationPool,
      greenSetFailoverOrder: out.greenSeat?.failoverOrder,
      greenPick: out.llmModel,
      greenPrimary: out.llmModel
    });
    expect(chain.greenInSet).toBe(true);
    expect(chain.green).not.toContain(zeroed);
    expect(chain.green).toEqual(selection.filter((model) => model !== zeroed && model !== out.llmModel));
  });

  it("canonicalises stored spellings and honours a ticked model that is excluded from the default pool", async () => {
    const userId = await openRouterUser("rot-sel-excluded");
    const { resolveModelRotationForRun, MODEL_ROTATION_POOL, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { ROTATION_EXCLUDED_DISPLAY_SLUGS, openRouterSlugFor } = await import("../src/lib/llm-model-catalog");
    const excluded = ROTATION_EXCLUDED_DISPLAY_SLUGS[0];
    if (!excluded) return; // nothing excluded in this catalog: nothing to prove
    expect(MODEL_ROTATION_POOL).not.toContain(excluded);
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-sel-excl",
      runId: randomUUID(),
      // Stored as the OpenRouter wire slug: rotation maps it back to the display slug.
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: [openRouterSlugFor(excluded)] },
      random: () => 0
    });
    expect(out.llmModel).toBe(excluded);
    // CHANGED (ST-4692): a one-model set has no failover at all.  It used to continue into the
    // default pool; the exclusion still holds for everyone who did not tick the model, because
    // the default pool is never offered to this seat while a member of its set is eligible.
    expect(out.greenRotationPool).toEqual([excluded]);
    expect(out.greenSeat).toMatchObject({ ownerSet: true, set: [excluded], failoverOrder: [] });
  });

  // CHANGED (ST-4692 review, lead decision D2; findings sets-runtime-3 and ui-copy-intent-2): was
  // "a selection with no eligible member falls back to the whole pool with selectionFallback on the
  // audit".  A non-empty stored set is now the seat's ONLY pool: with nothing in it servable the
  // seat has no model, the run fails closed naming the set and why, and no model the owner left out
  // is ever drawn.
  it("a non-empty set with no servable member leaves the seat with no model and says why, never the whole pool", async () => {
    noEnvKeys();
    const userId = `rot-sel-fallback-${randomUUID()}`;
    const { upsertUserApiKey } = await import("../src/lib/db");
    const { resolveModelRotationForRun, eligibleRotationPool, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { LLM_MODEL_CATALOG } = await import("../src/lib/llm-model-catalog");
    upsertUserApiKey(userId, "openai", "sk-test", "test");
    const { pool } = await eligibleRotationPool(userId);
    expect(pool.length).toBeGreaterThan(0);
    const unkeyed = LLM_MODEL_CATALOG.map((row) => row.displaySlug).filter((slug) => !pool.includes(slug) && /^(claude|gemini|mistral|deepseek)/.test(slug));
    expect(unkeyed.length).toBeGreaterThan(0);
    // An unkeyed catalog pair; a custom id whose provider (Anthropic) holds no key here; and an
    // unmarked retired catalog row, which is never served.
    const cases: Array<{ selection: string[]; detail: string[] }> = [
      { selection: unkeyed.slice(0, 2), detail: unkeyed.slice(0, 2).map((slug) => `${slug} (no API key)`) },
      { selection: ["claude-custom-experimental"], detail: ["claude-custom-experimental (could not be resolved)"] },
      { selection: ["gemini-4-argon"], detail: ["gemini-4-argon (no longer offered)"] }
    ];
    for (const { selection, detail } of cases) {
      const runId = randomUUID();
      const out = await resolveModelRotationForRun({
        userId,
        accountId: "acct-sel-fb",
        runId,
        policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: selection },
        random: () => 0
      });
      expect(out.llmModel).toBe("");
      expect(out.emptyReason).toBe("model_set_unservable");
      expect(out.greenRotationPool).toBeUndefined();
      expect(out.greenSeat).toBeUndefined();
      expect(out.greenUnavailable?.reason).toBe("no_servable_member");
      for (const part of detail) expect(out.greenUnavailable?.message).toContain(part);
      // CHANGED EXPECTATION (owner, Dec 2, 2026: "how about "Green Model(s)" or "Red Model(s)"
      // instead of model set?"): was "No model in the Green Team model set can run".
      expect(out.greenUnavailable?.message).toContain("No model in the Green Model(s) list can run");
      // The receipt is written at once: the run fails before it would commit.
      const audits = await pickAudits(userId, runId);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ outcome: "model_set_unservable", greenSelection: selection.filter((s) => s !== "gemini-4-argon") });
    }
  });

  // Second review pass (green-seat-unavailable-audit-dropped): when Red's set CAN serve, the early
  // return above is not taken, and Green's seat_unavailable row used to wait for commit(), which a
  // run failing closed on Green never calls.  It is now written at once; Red's pick still waits.
  it("writes Green's seat_unavailable row at once when Green's set cannot serve but Red's can", async () => {
    noEnvKeys();
    const userId = `rot-sel-mixed-${randomUUID()}`;
    const { upsertUserApiKey } = await import("../src/lib/db");
    const { resolveModelRotationForRun, eligibleRotationPool, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { LLM_MODEL_CATALOG } = await import("../src/lib/llm-model-catalog");
    upsertUserApiKey(userId, "openai", "sk-test", "test");
    const { pool } = await eligibleRotationPool(userId);
    const keyed = pool.filter((slug) => slug.startsWith("gpt-"));
    expect(keyed.length).toBeGreaterThan(0);
    const unkeyed = LLM_MODEL_CATALOG.map((row) => row.displaySlug).filter((slug) => !pool.includes(slug) && /^(claude|gemini|mistral|deepseek)/.test(slug));
    expect(unkeyed.length).toBeGreaterThan(1);
    const runId = randomUUID();
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-sel-mixed",
      runId,
      policy: {
        llmModel: LLM_MODEL_ROTATION_SENTINEL,
        llmRotationModels: unkeyed.slice(0, 2),
        redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL,
        redTeamRotationModels: [keyed[0]!]
      },
      random: () => 0
    });
    expect(out.llmModel).toBe("");
    expect(out.redTeamLlmModel).toBe(keyed[0]);
    expect(out.greenUnavailable?.reason).toBe("no_servable_member");
    // Before commit(): Green's row is already there, Red's pick is not.
    const before = await pickAudits(userId, runId);
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ seat: "green", model: "", outcome: "seat_unavailable", reason: "no_servable_member", ownerSet: true });
    out.commit();
    const after = await pickAudits(userId, runId);
    expect(after.filter((row) => row.seat === "green")).toHaveLength(1);
    expect(after.filter((row) => row.seat === "red" && row.model === keyed[0])).toHaveLength(1);
  });

  it("a set whose keyed members are all cooling down still draws inside the set (fail open inside the set, D2)", async () => {
    const userId = await openRouterUser("rot-sel-cooling");
    const { resolveModelRotationForRun, eligibleRotationPool, recordOpenRouterModelNotFound, clearOpenRouterModelCooldowns, LLM_MODEL_ROTATION_SENTINEL } =
      await import("../src/lib/model-rotation");
    clearOpenRouterModelCooldowns();
    const { pool } = await eligibleRotationPool(userId);
    const selection = [pool[1]!, pool[3]!];
    try {
      // Run 1 exhausted the set with 403s: both members now cool for this user for six hours.
      for (const model of selection) recordOpenRouterModelNotFound(model, { status: 403, userId });
      for (const seed of [1, 2, 3, 4, 5]) {
        const out = await resolveModelRotationForRun({
          userId,
          accountId: "acct-sel-cool",
          runId: randomUUID(),
          policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: selection, redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL, redTeamRotationModels: selection },
          random: mulberry32(seed)
        });
        // Run 2 draws inside the set for both seats, never a model from the whole pool.
        expect(selection).toContain(out.llmModel);
        expect(selection).toContain(out.redTeamLlmModel);
        expect(out.redTeamLlmModel).not.toBe(out.llmModel);
        expect(out.greenSeat).toMatchObject({ ownerSet: true });
        expect(out.redSeat).toMatchObject({ ownerSet: true });
      }
      // With ONE member cooling the draw skips it while the other can serve.
      clearOpenRouterModelCooldowns();
      recordOpenRouterModelNotFound(selection[0]!, { status: 403, userId });
      for (const seed of [1, 2, 3, 4, 5]) {
        const out = await resolveModelRotationForRun({
          userId,
          accountId: "acct-sel-cool",
          runId: randomUUID(),
          policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: selection },
          random: mulberry32(seed)
        });
        expect(out.llmModel).toBe(selection[1]);
      }
    } finally {
      clearOpenRouterModelCooldowns();
    }
  });

  it("does not silently leave an unavailable opt-in model pool", async () => {
    // ST-4692 merge (fixture only, lead decision D3): main's fixture was an OpenRouter user with the
    // set ["my-custom/not-available"].  Here a custom id in a set is served exactly as typed when a
    // key for its route resolves, and an OpenRouter key resolves any id, so that set CAN run (from
    // inside the set) and is not unavailable.  An OpenAI-only user with a set of models it has no
    // key for is unavailable, and the expectations below are main's, unchanged in meaning.
    noEnvKeys();
    const userId = `rot-strict-unavailable-${randomUUID()}`;
    const { upsertUserApiKey } = await import("../src/lib/db");
    upsertUserApiKey(userId, "openai", "sk-test", "test");
    const { resolveModelRotationForRun, eligibleRotationPool, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { LLM_MODEL_CATALOG } = await import("../src/lib/llm-model-catalog");
    const { pool } = await eligibleRotationPool(userId);
    const unkeyed = LLM_MODEL_CATALOG.map((row) => row.displaySlug).filter((slug) => !pool.includes(slug) && /^(claude|gemini)/.test(slug));
    expect(unkeyed.length).toBeGreaterThan(0);
    const out = await resolveModelRotationForRun({
      userId, accountId: "acct-strict", runId: randomUUID(),
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: [unkeyed[0]!], llmRotationMode: "random" }
    });
    expect(out.llmModel).toBe("");
    expect(out.greenUnavailable?.reason).toBe("no_servable_member");
    // ST-4692 merge (R5): this branch has no backup pool field at all (lead decision D2: a stored
    // set is the seat's only pool), so main's `toBeUndefined()` on it is asserted as an absent key.
    expect(out).not.toHaveProperty("greenRotationBackupPool");
    expect(out.greenRotationPool).toBeUndefined();
  });

  // CHANGED EXPECTATION (ST-4692 merge repair, lead decision D3; needs the lead's acceptance
  // because it reverses live #5525 behaviour): main's original fixture, kept so the difference is
  // visible rather than hidden by the fixture swap above.  main expected llmModel "" (the seat
  // left with no model).  Under D3 a hand-typed id in a set is served exactly as typed when its
  // route's key resolves, and an OpenRouter key resolves any id, so the set runs from inside
  // itself: llmModel is the typed id, the seat is not unavailable, and there is still no backup
  // pool (R5).  If OpenRouter then refuses the id, that call fails with the provider's error.
  it("serves a hand-typed id as typed for an OpenRouter user (main's unavailable-pool fixture, D3)", async () => {
    const userId = await openRouterUser("rot-strict-unavailable");
    const { resolveModelRotationForRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const out = await resolveModelRotationForRun({
      userId, accountId: "acct-strict", runId: randomUUID(),
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: ["my-custom/not-available"], llmRotationMode: "random" }
    });
    expect(out.llmModel).toBe("my-custom/not-available");
    expect(out.greenUnavailable).toBeUndefined();
    expect(out).not.toHaveProperty("greenRotationBackupPool");
  });

  it("keeps opt-in in-pool retry candidates and omits the legacy backup pool", async () => {
    const userId = await openRouterUser("rot-strict-retry");
    const { resolveModelRotationForRun, eligibleRotationPool, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { pool } = await eligibleRotationPool(userId);
    const selection = pool.slice(0, 2);
    expect(selection).toHaveLength(2);
    const out = await resolveModelRotationForRun({
      userId, accountId: "acct-strict", runId: randomUUID(),
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: selection, llmRotationMode: "random" },
      random: () => 0
    });
    expect(selection).toContain(out.llmModel);
    expect(out.greenRotationPool?.every((model) => selection.includes(model))).toBe(true);
    // ST-4692 merge (R5): no backup pool field exists here (lead decision D2); the in-set retry
    // order is the other member of the set only.
    expect(out).not.toHaveProperty("greenRotationBackupPool");
    expect(out.greenSeat?.failoverOrder).toEqual(selection.filter((model) => model !== out.llmModel));
  });

  it("an empty selection is the same as no selection (no selection receipts on the audit)", async () => {
    const userId = await openRouterUser("rot-sel-empty");
    const { resolveModelRotationForRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const runId = randomUUID();
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-sel-empty",
      runId,
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: [] },
      random: () => 0
    });
    expect(out.greenSeat?.ownerSet).toBe(false);
    expect(out.greenSeat?.failoverOrder).toBeUndefined();
    out.commit();
    const [audit] = await pickAudits(userId, runId);
    expect(audit).not.toHaveProperty("selection");
    expect(audit).not.toHaveProperty("selectionFallback");
  });

  it("each seat rotates over its own selection, and Red never serves Green's pick while its selection has another option", async () => {
    const userId = await openRouterUser("rot-sel-both");
    const { resolveModelRotationForRun, eligibleRotationPool, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { pool } = await eligibleRotationPool(userId);
    const green = [pool[0]!, pool[1]!];
    const red = [pool[1]!, pool[2]!];
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const out = await resolveModelRotationForRun({
        userId,
        accountId: "acct-sel-both",
        runId: randomUUID(),
        policy: {
          llmModel: LLM_MODEL_ROTATION_SENTINEL,
          redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL,
          llmRotationModels: green,
          redTeamRotationModels: red
        },
        random: mulberry32(seed)
      });
      expect(green).toContain(out.llmModel);
      expect(red).toContain(out.redTeamLlmModel);
      expect(out.redTeamLlmModel).not.toBe(out.llmModel);
      expect(out.redRotationPool).toEqual(red.filter((model) => model !== out.llmModel));
    }
  });

  // CHANGED (ST-4692 review, lead decision D1): was "mirrors the 1-model edge: a Red selection
  // holding only Green's pick serves that model rather than failing", true for ANY Red set that
  // held only Green's model.  It is now true only because THIS policy is the owner's explicit
  // pairing: both seats' stored sets are the same single model, so the owner chose one model for
  // both seats, and Red's receipt says so.
  it("the owner's explicit pairing (both stored sets are the same single model) lets Red serve that model, and says so", async () => {
    const userId = await openRouterUser("rot-sel-edge");
    const { resolveModelRotationForRun, eligibleRotationPool, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { pool } = await eligibleRotationPool(userId);
    const only = pool[0]!;
    const runId = randomUUID();
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-sel-edge",
      runId,
      policy: {
        llmModel: LLM_MODEL_ROTATION_SENTINEL,
        redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL,
        llmRotationModels: [only],
        redTeamRotationModels: [only]
      },
      random: () => 0
    });
    expect(out.llmModel).toBe(only);
    expect(out.redTeamLlmModel).toBe(only);
    expect(out.redSeat?.ownerExplicitSameModel).toBe(true);
    out.commit();
    const audits = await pickAudits(userId, runId);
    expect(audits.find((row) => row.seat === "red")).toMatchObject({ model: only, ownerExplicitSameModel: true });
    // The same with a Single Model Green seat on that model and a one-model Red set.
    const fixedGreen = await resolveModelRotationForRun({
      userId,
      accountId: "acct-sel-edge",
      runId: randomUUID(),
      policy: { llmModel: only, redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL, redTeamRotationModels: [only] },
      random: () => 0
    });
    expect(fixedGreen.redTeamLlmModel).toBe(only);
  });

  it("a Red set left with only the proposer's model line has NO reviewer (held), with a reason — never the proposer (D1)", async () => {
    const userId = await openRouterUser("rot-sel-only-proposer");
    const { resolveModelRotationForRun, eligibleRotationPool, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { pool } = await eligibleRotationPool(userId);
    const a = pool[0]!;
    // Green's stored set {a, a retired tick}: two model lines, so not an explicit pairing, but
    // Green can only serve a.  Red's set holds only a.
    const runId = randomUUID();
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-only-proposer",
      runId,
      policy: {
        llmModel: LLM_MODEL_ROTATION_SENTINEL,
        llmRotationModels: [a, "gpt-5.6-luna"],
        redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL,
        redTeamRotationModels: [a]
      },
      random: () => 0
    });
    expect(out.llmModel).toBe(a);
    expect(out.redTeamLlmModel).toBe("");
    expect(out.redSeat).toBeUndefined();
    expect(out.redUnavailable?.reason).toBe("only_proposer");
    expect(out.redUnavailable?.message).toContain("holds no model other than the one that proposed this trade");
    out.commit();
    const audits = await pickAudits(userId, runId);
    expect(audits.find((row) => row.seat === "red")).toMatchObject({ model: "", outcome: "seat_unavailable", reason: "only_proposer", proposerModel: a });
    // A Single Model Green seat on a with a Red set {a, b} where b has no key: Red's other line
    // cannot be served, so Red is held with that reason instead of reviewing a's own trade.
    noEnvKeys();
    const nativeUser = `rot-sel-others-unservable-${randomUUID()}`;
    const { upsertUserApiKey } = await import("../src/lib/db");
    upsertUserApiKey(nativeUser, "openai", "sk-test", "test");
    const { pool: openAiPool } = await eligibleRotationPool(nativeUser);
    const green = openAiPool[0]!;
    const held = await resolveModelRotationForRun({
      userId: nativeUser,
      accountId: "acct-others-unservable",
      runId: randomUUID(),
      policy: { llmModel: green, redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL, redTeamRotationModels: [green, "gemini-4-hydrogen"] },
      random: () => 0
    });
    expect(held.redTeamLlmModel).toBe("");
    expect(held.redUnavailable?.reason).toBe("others_unservable");
    expect(held.redUnavailable?.message).toContain("gemini-4-hydrogen (no API key)");
  });

  it("a cooled-down Red member is never replaced by Green's model: Red serves the other line, or is held (sets-runtime-2)", async () => {
    const userId = await openRouterUser("rot-sel-red-cooling");
    const { resolveModelRotationForRun, eligibleRotationPool, recordOpenRouterModelNotFound, clearOpenRouterModelCooldowns, LLM_MODEL_ROTATION_SENTINEL } =
      await import("../src/lib/model-rotation");
    clearOpenRouterModelCooldowns();
    const { pool } = await eligibleRotationPool(userId);
    const [green, other] = [pool[0]!, pool[2]!];
    try {
      recordOpenRouterModelNotFound(other, { status: 403, userId });
      for (const seed of [1, 2, 3]) {
        const out = await resolveModelRotationForRun({
          userId,
          accountId: "acct-red-cooling",
          runId: randomUUID(),
          policy: { llmModel: green, redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL, redTeamRotationModels: [green, other] },
          random: mulberry32(seed)
        });
        // The proposer is removed first, then the cooldown fails open inside what is left: Red
        // tries the cooling member rather than reviewing Green's own trade.
        expect(out.redTeamLlmModel).toBe(other);
        expect(out.redTeamLlmModel).not.toBe(green);
      }
    } finally {
      clearOpenRouterModelCooldowns();
    }
  });

  it("Green's draw stays off a model line that would leave Red with no reviewer (sets-runtime-4a, verify-sets-1)", async () => {
    const userId = await openRouterUser("rot-sel-avoid-red");
    const { resolveModelRotationForRun, eligibleRotationPool, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { pool } = await eligibleRotationPool(userId);
    const [a, b] = [pool[0]!, pool[1]!];
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
      // (a) Red is a Single Model seat on a: a Green set {a, b} never draws a.
      const fixedRed = await resolveModelRotationForRun({
        userId,
        accountId: "acct-avoid",
        runId: randomUUID(),
        policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: [a, b], redTeamLlmModel: a },
        random: mulberry32(seed)
      });
      expect(fixedRed.llmModel).toBe(b);
      // (b) Red's set is only a: Green {a, b} draws b, so Red reviews with a every time.
      const redSet = await resolveModelRotationForRun({
        userId,
        accountId: "acct-avoid",
        runId: randomUUID(),
        policy: {
          llmModel: LLM_MODEL_ROTATION_SENTINEL,
          llmRotationModels: [a, b],
          redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL,
          redTeamRotationModels: [a]
        },
        random: mulberry32(seed)
      });
      expect(redSet.llmModel).toBe(b);
      expect(redSet.redTeamLlmModel).toBe(a);
    }
    // When Green has nothing else, it keeps its only member (D1: avoid only when another exists).
    const onlyA = await resolveModelRotationForRun({
      userId,
      accountId: "acct-avoid",
      runId: randomUUID(),
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: [a], redTeamLlmModel: a },
      random: () => 0
    });
    expect(onlyA.llmModel).toBe(a);
  });

  // CHANGED (ST-4692): was "tries the selected models first, then the default chain, within the
  // cap" with "owner-configured fallbacks still win".  A seat that draws from the owner's own set
  // gets an in-set chain here.  Owner ruling 7 (Dec 2, 2026) puts the named list AFTER that
  // chain; the strategy loop appends it (`namedFallbacksAfterSet`, covered above and in
  // test/strategy-model-set-failover.test.ts), so this planner still returns the set part only.
  // Title changed for ruling 7 (was "... and ignores named fallbacks"); expectations unchanged.
  it("planRotationImplicitFallbacks keeps a set's chain inside the set, in the drawn order, and leaves the named tail to the caller", async () => {
    const { planRotationImplicitFallbacks, MODEL_ROTATION_POOL, ROTATION_IMPLICIT_GREEN_FAILOVERS, clearOpenRouterModelCooldowns, recordOpenRouterModelNotFound } =
      await import("../src/lib/model-rotation");
    clearOpenRouterModelCooldowns();
    const pool = [...MODEL_ROTATION_POOL];
    expect(pool.length).toBeGreaterThanOrEqual(6);
    // Set members deliberately taken from the END of the pool, and handed over in an order that is
    // NOT the catalog or preferred-seat order, so "kept as drawn" cannot be an accident.
    const selected = pool.slice(-4);
    const order = [selected[3]!, selected[1]!, selected[2]!];
    const planned = planRotationImplicitFallbacks({
      userId: "local",
      greenRotationPool: selected,
      greenSetFailoverOrder: order,
      greenPick: selected[0],
      greenPrimary: selected[0],
      redPrimary: pool[0],
      // A named list that would have won before ST-4692: not part of the in-set chain (the
      // strategy loop appends it after the set, owner ruling 7).
      explicitGreenFallbacks: [pool[1]!, "some-named/fallback"]
    });
    expect(planned.greenInSet).toBe(true);
    expect(planned.green).toEqual(order);
    for (const model of planned.green) expect(selected).toContain(model);
    expect(planned.green).not.toContain(pool[1]);
    expect(planned.green).not.toContain("some-named/fallback");
    expect(planned.green.length).toBeLessThanOrEqual(ROTATION_IMPLICIT_GREEN_FAILOVERS);
    // The other seat's model is never in the chain, even when it is a member of the set...
    const withRedInSet = planRotationImplicitFallbacks({
      userId: "local",
      greenRotationPool: selected,
      greenSetFailoverOrder: order,
      greenPick: selected[0],
      greenPrimary: selected[0],
      redPrimary: selected[1]
    });
    expect(withRedInSet.green).toEqual([selected[3], selected[2]]);
    // ...nor is the pick itself, nor a member that just 404'd for this user.  (Second review pass,
    // verify-sets-3: the 404 is recorded for the user, as both production call sites do; a 404
    // recorded with no user is catalog-wide only and no longer narrows an owner's set.)
    recordOpenRouterModelNotFound(selected[2]!, { status: 404, userId: "local" });
    try {
      const cooled = planRotationImplicitFallbacks({
        userId: "local",
        greenRotationPool: selected,
        greenSetFailoverOrder: [selected[0]!, ...order],
        greenPick: selected[0],
        greenPrimary: selected[0]
      });
      expect(cooled.green).toEqual([selected[3], selected[1]]);
    } finally {
      clearOpenRouterModelCooldowns();
    }
    // A one-model set: an EMPTY in-set chain that still replaces the named list (greenInSet).
    const single = planRotationImplicitFallbacks({
      userId: "local",
      greenRotationPool: [selected[0]!],
      greenSetFailoverOrder: [],
      greenPick: selected[0],
      greenPrimary: selected[0],
      explicitGreenFallbacks: ["x"]
    });
    expect(single).toEqual({ green: [], red: [], greenInSet: true });
    // The same rule for Red, which additionally never holds Green's model.
    const red = planRotationImplicitFallbacks({
      userId: "local",
      redRotationPool: selected,
      redSetFailoverOrder: order,
      redPick: selected[0],
      redPrimary: selected[0],
      greenPrimary: selected[3],
      explicitRedFallbacks: ["x"]
    });
    expect(red.redInSet).toBe(true);
    expect(red.red).toEqual([selected[1], selected[2]]);
    // WITHOUT a set (whole pool) nothing changed: the named list still wins and no chain is planned.
    const explicit = planRotationImplicitFallbacks({
      userId: "local",
      greenRotationPool: selected,
      greenPick: selected[0],
      explicitGreenFallbacks: ["x"]
    });
    expect(explicit).toEqual({ green: [], red: [] });
  });
});

describe("resolveRotatingRedSeatOutsideRun (manual retry, approval-time re-review): same rules as a run", () => {
  async function openRouterUser(prefix: string): Promise<string> {
    noEnvKeys();
    const userId = `${prefix}-${randomUUID()}`;
    const { upsertUserApiKey } = await import("../src/lib/db");
    upsertUserApiKey(userId, "openrouter", "sk-test-openrouter", "test");
    return userId;
  }

  it("never reviews with the proposer's line unless the owner explicitly paired one model on both seats (D1)", async () => {
    const userId = await openRouterUser("outside-d1");
    const { resolveRotatingRedSeatOutsideRun, eligibleRotationPool, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { pool } = await eligibleRotationPool(userId);
    const a = pool[0]!;
    // Explicit: Green is a Single Model on a, Red's set is only a.  Same answer as in a run.
    const explicit = await resolveRotatingRedSeatOutsideRun({
      userId,
      policy: { llmModel: a, redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL, redTeamRotationModels: [a] },
      proposerModel: a,
      random: () => 0
    });
    expect(explicit?.model).toBe(a);
    expect(explicit?.seat.ownerExplicitSameModel).toBe(true);
    // Not explicit (Green's stored set also holds a retired tick): held, with the reason.
    const reasons: string[] = [];
    const held = await resolveRotatingRedSeatOutsideRun({
      userId,
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: [a, "gpt-5.6-luna"], redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL, redTeamRotationModels: [a] },
      proposerModel: a,
      random: () => 0,
      onUnavailable: (why) => reasons.push(why.reason)
    });
    expect(held).toBeUndefined();
    expect(reasons).toEqual(["only_proposer"]);
    // Under the explicit pair, a proposal served by a Green FAILOVER onto another model is
    // reviewed by the paired model as usual, and the receipt does not claim a same-model pairing.
    const failover = await resolveRotatingRedSeatOutsideRun({
      userId,
      policy: { llmModel: a, redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL, redTeamRotationModels: [a] },
      proposerModel: pool[1],
      random: () => 0
    });
    expect(failover?.model).toBe(a);
    expect(failover?.seat.ownerExplicitSameModel).toBeUndefined();
  });

  it("a non-empty Red set never falls back to the whole pool (D2)", async () => {
    noEnvKeys();
    const userId = `outside-d2-${randomUUID()}`;
    const { upsertUserApiKey } = await import("../src/lib/db");
    upsertUserApiKey(userId, "openai", "sk-test", "test");
    const { resolveRotatingRedSeatOutsideRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const reasons: string[] = [];
    const out = await resolveRotatingRedSeatOutsideRun({
      userId,
      policy: { llmModel: "gpt-6-luna", redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL, redTeamRotationModels: ["gemini-4-hydrogen", "mistral-small-latest"] },
      proposerModel: "gpt-6-luna",
      random: () => 0,
      onUnavailable: (why) => reasons.push(why.reason)
    });
    expect(out).toBeUndefined();
    expect(reasons).toEqual(["no_servable_member"]);
    // An EMPTY stored list still draws from every offered model.
    const whole = await resolveRotatingRedSeatOutsideRun({
      userId,
      policy: { llmModel: "gpt-6-luna", redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL, redTeamRotationModels: [] },
      proposerModel: "gpt-6-luna",
      random: () => 0
    });
    expect(whole?.model).toMatch(/^gpt-/);
    expect(whole?.model).not.toBe("gpt-6-luna");
    expect(whole?.seat.ownerSet).toBe(false);
  });

  it("honours the rotation pin when it draws (sets-runtime-8)", async () => {
    const userId = await openRouterUser("outside-pin");
    const { resolveRotatingRedSeatOutsideRun, eligibleRotationPool, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { pool } = await eligibleRotationPool(userId);
    const [x, y, z] = [pool[1]!, pool[2]!, pool[3]!];
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const out = await resolveRotatingRedSeatOutsideRun({
        userId,
        policy: { llmModel: pool[0], redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL, redTeamRotationModels: [x, y, z], rotationPin: { weights: { [x]: 0 } } },
        proposerModel: pool[0],
        random: mulberry32(seed)
      });
      expect(out?.model).not.toBe(x);
      expect(out?.fallbacks ?? []).not.toContain(x);
    }
    const forced = await resolveRotatingRedSeatOutsideRun({
      userId,
      policy: { llmModel: pool[0], redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL, redTeamRotationModels: [x, y, z], rotationPin: { red: z } },
      proposerModel: pool[0],
      random: () => 0
    });
    expect(forced?.model).toBe(z);
    // The earlier reviewer is still preferred when it can serve (a re-review keeps its reviewer).
    const preferred = await resolveRotatingRedSeatOutsideRun({
      userId,
      policy: { llmModel: pool[0], redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL, redTeamRotationModels: [x, y, z], rotationPin: { red: z } },
      proposerModel: pool[0],
      preferredModel: y,
      random: () => 0
    });
    expect(preferred?.model).toBe(y);
  });

  it("removes the proposer before the cooldown: a cooling other member serves rather than a hold or a self-review", async () => {
    const userId = await openRouterUser("outside-cooling");
    const { resolveRotatingRedSeatOutsideRun, eligibleRotationPool, recordOpenRouterModelNotFound, clearOpenRouterModelCooldowns, LLM_MODEL_ROTATION_SENTINEL } =
      await import("../src/lib/model-rotation");
    clearOpenRouterModelCooldowns();
    const { pool } = await eligibleRotationPool(userId);
    const [a, b] = [pool[0]!, pool[2]!];
    try {
      recordOpenRouterModelNotFound(b, { status: 403, userId });
      const out = await resolveRotatingRedSeatOutsideRun({
        userId,
        policy: { llmModel: a, redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL, redTeamRotationModels: [a, b] },
        proposerModel: a,
        random: () => 0
      });
      expect(out?.model).toBe(b);
    } finally {
      clearOpenRouterModelCooldowns();
    }
  });
});

describe("sentinel handling at the edges", () => {
  it("resolveOpenAiModel treats the sentinel as unset (safety net for non-run consumers)", async () => {
    vi.stubEnv("OPENAI_MODEL", "");
    const { resolveOpenAiModel, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/llm-request");
    // No-defaults: the sentinel (like any unset model) resolves to "" — fail closed, never a default.
    expect(resolveOpenAiModel({ llmModel: LLM_MODEL_ROTATION_SENTINEL })).toBe("");
    expect(resolveOpenAiModel({ llmModel: "gpt-6-astra" })).toBe("gpt-6-astra");
  });

  it("PUT /api/policy accepts and persists the sentinel for both seats", async () => {
    const { PUT } = await import("../app/api/policy/route");
    const { getPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    const response = await PUT(
      new Request("http://localhost/api/policy", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ llmModel: "__rotate__", redTeamLlmModel: "__rotate__" })
      })
    );
    expect(response.status).toBe(200);
    const saved = getPolicy(DEFAULT_REQUEST_USER_ID);
    expect(saved.llmModel).toBe("__rotate__");
    expect(saved.redTeamLlmModel).toBe("__rotate__");
  });
});

describe("owner-selected rotation methods", () => {
  // ST-4692 merge (R2), was "counts served aliases and late replies in their canonical role, but
  // not unrelated calls" against main's rotationServedCounts (this account, last 30 days, late
  // replies included).  The owner, Dec 2, 2026: "want all of ST's history".  So Favor less-used
  // models reads this user's history for the team over ALL time and ALL accounts
  // (modelSetHistoryCounts): the 2020 row and the other-account row now count.  Still only this
  // user, only successful calls, and the wire and display spellings of one model count together.
  // A late reply ("-late") is an answer the run did not use, so it is not history of a decision
  // (this branch's basis, kept by R2): Green 2 -> 3, Red 2 -> 1.
  it("counts a model's wire and display spellings together in their team, over all accounts and all time, but not late replies or unrelated calls", async () => {
    const { getDb } = await import("../src/lib/db");
    const { openRouterSlugFor } = await import("../src/lib/llm-model-catalog");
    const { modelSetHistoryCounts } = await import("../src/lib/model-rotation");
    const { ownModelId } = await import("../src/lib/model-own-id");
    const userId = randomUUID();
    const accountId = "rotation-usage-test";
    const model = "claude-sonnet-latest";
    const wire = openRouterSlugFor(model);
    expect(wire).not.toBe(model);
    expect(wire).toBeTruthy();
    const put = getDb().prepare(
      `INSERT INTO llm_usage (id, user_id, provider, model, context, key_source, connected_account_id, status, created_at)
       VALUES (?, ?, 'openrouter', ?, ?, 'user', ?, ?, ?)`
    );
    const now = new Date().toISOString();
    const write = (id: string, context: string, status = "success", account = accountId, user = userId, at = now) =>
      put.run(randomUUID(), user, id, context, account, status, at);
    write(model, "strategy");
    write(wire, "strategy-late");
    write(wire, "strategy-bear");
    write(wire, "red-team-late");
    write(wire, "strategy", "error");
    write(wire, "chat");
    write(wire, "strategy", "success", "another-account");
    write(wire, "strategy", "success", accountId, randomUUID());
    write(wire, "strategy", "success", accountId, userId, "2020-01-01T00:00:00.000Z");
    expect(ownModelId(wire!)).toBe(ownModelId(model));
    expect(modelSetHistoryCounts(userId, "green").get(ownModelId(model))).toBe(3);
    expect(modelSetHistoryCounts(userId, "red").get(ownModelId(model))).toBe(1);
  });

  it("makes random picks uniform even when coverage counts differ", async () => {
    const { weightedRotationPick } = await import("../src/lib/model-rotation");
    const pool = ["thin", "established"];
    const counts = new Map([["thin", 0], ["established", 100]]);
    const input = { pool, counts, random: () => 0.6 };
    expect(weightedRotationPick({ ...input, mode: "random" })?.model).toBe("established");
    expect(weightedRotationPick({ ...input, mode: "thin-history" })?.model).toBe("thin");
  });
});
