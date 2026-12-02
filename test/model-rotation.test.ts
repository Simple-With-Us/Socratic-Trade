/**
 * Model rotation ("__rotate__" testing option) — the sentinel that rotates the Proposer (green)
 * and/or Reviewer (red) model through the eligible curated models, one per strategy run, so
 * comparative live history accrues across models (proposals stamp `proposedByModel`).
 *
 * Covers: the pure representation-weighting rule (below-median and zero-usage models carry weight
 * 2, at/above-median weight 1 — an underrepresented model is twice as likely to be picked, an
 * overrepresented one still can be), proportional sampling with an injectable RNG (deterministic
 * picks + ~2:1 distribution sanity), the curated-pool exclusions, the credential-missing skip
 * (rotation never picks a model whose provider key doesn't resolve), commit-late pick auditing
 * (the audit IS the representation ledger — aborted runs never skew the weights), the same-model
 * guarantee across seats, per-account/per-seat representation scoping, the resolveOpenAiModel
 * safety net, and that the sentinel passes /api/policy validation.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { resetDbForTesting } from "../src/lib/db";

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

describe("rotationRepresentationWeights (2x underrepresented rule)", () => {
  const pool = ["m0", "m1", "m2"];

  it("assigns weight 2 below the median and weight 1 at or above it", async () => {
    const { rotationRepresentationWeights } = await import("../src/lib/model-rotation");
    const counts = new Map([
      ["m0", 1],
      ["m1", 2],
      ["m2", 3]
    ]);
    expect(rotationRepresentationWeights(pool, counts)).toEqual([2, 1, 1]);
  });

  it("treats zero-usage models as maximally underrepresented (weight 2) even when the median is 0", async () => {
    const { rotationRepresentationWeights } = await import("../src/lib/model-rotation");
    // Median of [0, 0, 5] is 0 — the two unserved models are NOT below it, yet they must still be
    // favored. A model absent from the counts map is zero-usage too.
    const counts = new Map([
      ["m0", 0],
      ["m2", 5]
    ]);
    expect(rotationRepresentationWeights(pool, counts)).toEqual([2, 2, 1]);
  });

  it("degrades to uniform on empty stats (all weight 2) and on equal representation (all weight 1)", async () => {
    const { rotationRepresentationWeights } = await import("../src/lib/model-rotation");
    expect(rotationRepresentationWeights(pool, new Map())).toEqual([2, 2, 2]);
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
    expect(rotationRepresentationWeights(pool, counts)).toEqual([2, 2, 1]);
  });
});

describe("weightedRotationPick (proportional sampling)", () => {
  const pool = ["m0", "m1", "m2", "m3"];

  it("returns undefined on an empty pool and is deterministic for a fixed rng", async () => {
    const { weightedRotationPick } = await import("../src/lib/model-rotation");
    expect(weightedRotationPick({ pool: [], counts: new Map(), random: () => 0 })).toBeUndefined();
    // All-zero counts -> uniform weight 2 each; r = 0 lands in the first slice, r near 1 in the last.
    const first = weightedRotationPick({ pool, counts: new Map(), random: () => 0 });
    expect(first).toMatchObject({ model: "m0", weight: 2, representation: 0 });
    const last = weightedRotationPick({ pool, counts: new Map(), random: () => 0.999999 });
    expect(last!.model).toBe("m3");
  });

  it("clamps a misbehaving rng instead of failing the pick", async () => {
    const { weightedRotationPick } = await import("../src/lib/model-rotation");
    expect(weightedRotationPick({ pool, counts: new Map(), random: () => Number.NaN })!.model).toBe("m0");
    expect(weightedRotationPick({ pool, counts: new Map(), random: () => 7 })!.model).toBe("m3");
    expect(weightedRotationPick({ pool, counts: new Map(), random: () => -1 })!.model).toBe("m0");
  });

  it("samples underrepresented models ~twice as often as overrepresented ones (seeded rng)", async () => {
    const { weightedRotationPick } = await import("../src/lib/model-rotation");
    // m0/m1 unserved (weight 2), m2/m3 well-represented (weight 1) -> expected pick shares
    // 1/3, 1/3, 1/6, 1/6.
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
    // Underrepresented share ~2/3 (deterministic for the seed; loose bounds for clarity).
    expect(under / draws).toBeGreaterThan(0.62);
    expect(under / draws).toBeLessThan(0.71);
    // Per-model ratio between one underrepresented and one overrepresented model ~2:1.
    const ratio = (tally.get("m0") ?? 0) / (tally.get("m2") ?? 1);
    expect(ratio).toBeGreaterThan(1.7);
    expect(ratio).toBeLessThan(2.3);
    // Overrepresented never means excluded — weight 1, not 0.
    expect(tally.get("m2")!).toBeGreaterThan(0);
    expect(tally.get("m3")!).toBeGreaterThan(0);
  });
});

describe("MODEL_ROTATION_POOL (curated catalog minus exclusions)", () => {
  it("excludes only the expensive models from automatic rotation, keeping them in the curated picker", async () => {
    const { MODEL_ROTATION_POOL } = await import("../src/lib/model-rotation");
    const { CURATED_LLM_MODEL_IDS } = await import("../app/ui/llm-model-catalog");
    // Cost exclusions plus the Code CLI-only rows: all rotate only when explicitly ticked.
    const excluded = ["claude-opus-latest", "claude-fable-latest", "muse-wonder-1.0-contributor", "muse-wonder-full-1.0-contributor"];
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
      out.commit(); // commit-late: the representation ledger only grows once the run serves the LLM
    }
  });

  it("weights the pick by committed history: an overrepresented model becomes half as likely, but can still be picked", async () => {
    noEnvKeys();
    const userId = `rot-weight-${randomUUID()}`;
    const accountId = "acct-weight";
    const { upsertUserApiKey } = await import("../src/lib/db");
    const { resolveModelRotationForRun, eligibleRotationPool, greenFirstPickPool, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    upsertUserApiKey(userId, "openai", "sk-test", "test");
    const { pool } = await eligibleRotationPool(userId);
    const firstPick = greenFirstPickPool(pool);
    const n = firstPick.length;
    expect(n).toBeGreaterThanOrEqual(3);
    expect(firstPick[0]).not.toBe("gpt-6.1-sol");
    // An r on the uniform/weighted boundary: with all-zero stats (uniform weight 2, total 2n) it
    // lands in firstPick[0]'s slice (r * 2n < 2 for n >= 3); once firstPick[0] carries the only
    // committed pick (weight 1, total 2n - 1) the same r clears that halved slice
    // (r * (2n-1) = 1.5 >= 1) and lands in firstPick[1]'s.
    const r = 1.5 / (2 * n - 1);
    const baseline = await resolveModelRotationForRun({
      userId,
      accountId,
      runId: randomUUID(),
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL },
      random: () => r
    });
    expect(baseline.llmModel).toBe(firstPick[0]);
    baseline.commit(); // firstPick[0] is now the only represented model -> weight 1, everything else 2
    const shifted = await resolveModelRotationForRun({
      userId,
      accountId,
      runId: randomUUID(),
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL },
      random: () => r
    });
    expect(shifted.llmModel).toBe(firstPick[1]);
    // Overrepresented is NOT excluded: r = 0 still lands in firstPick[0]'s (weight-1) slice.
    const still = await resolveModelRotationForRun({
      userId,
      accountId,
      runId: randomUUID(),
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL },
      random: () => 0
    });
    expect(still.llmModel).toBe(firstPick[0]);
  });

  it("rotates both seats independently, audits every pick with its weighting receipts, and scopes representation per account", async () => {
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
        }
    );
    expect(parsed.filter((p) => p.runId === runId).map((p) => p.seat).sort()).toEqual(["green", "red"]);
    for (const pick of parsed) {
      // The weighting receipts are part of the pick's audit trail.
      expect([1, 2]).toContain(pick.weight);
      expect(pick.representation).toBe(0); // first-ever picks: no prior representation
      expect(pick.model).not.toBe(LLM_MODEL_ROTATION_SENTINEL);
      // The served effort is part of the pick's audit trail.
      expect(pick.reasoningEffort).toBe(
        recommendedReasoningEffortForModel(pick.model, pick.seat === "red" ? "red" : "green")
      );
    }
    // A different account starts from its OWN (empty) representation, independent of acct-A's
    // committed picks: on the uniform/weighted boundary r (see the weighting test above), acct-B
    // still resolves firstPick[0] — leaked acct-A history (or leaked red-seat history) would shift it.
    const { greenFirstPickPool } = await import("../src/lib/model-rotation");
    const firstPick = greenFirstPickPool(pool);
    const r = 1.5 / (2 * firstPick.length - 1);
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

  it("defers the pick audit — the representation ledger — until commit() is called (commit-late)", async () => {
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

  it("holds representation when a run aborts before commit — an aborted run never skews the weights (Finding 3)", async () => {
    noEnvKeys();
    const userId = `rot-abort-${randomUUID()}`;
    const accountId = "acct-abort";
    const { upsertUserApiKey, getDb } = await import("../src/lib/db");
    const { resolveModelRotationForRun, eligibleRotationPool, greenFirstPickPool, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    upsertUserApiKey(userId, "openai", "sk-test", "test");
    const { pool } = await eligibleRotationPool(userId);
    const firstPick = greenFirstPickPool(pool);
    expect(firstPick.length).toBeGreaterThanOrEqual(3);
    // Uniform/weighted boundary r (see the weighting test): uniform stats -> firstPick[0]; after ONE
    // committed firstPick[0] pick -> firstPick[1].
    const r = 1.5 / (2 * firstPick.length - 1);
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
    expect(auditCount()).toBe(0); // no representation recorded by the aborted runs
    // Run 2 now actually serves the LLM and commits -> firstPick[0] is represented (weight halved), so
    // the same rng shifts run 3 to the next underrepresented model.
    second.commit();
    const third = await resolveModelRotationForRun({ userId, accountId, runId: randomUUID(), policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL }, random });
    expect(third.llmModel).toBe(firstPick[1]);
    expect(third.llmModel).not.toBe(first.llmModel);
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

      // 404 = unknown slug for everyone: catalog-wide.
      expect(recordOpenRouterModelNotFound("anthropic/claude-opus-4-8", { status: 404, userId: "user-a" })).toBe(true);
      expect(isOpenRouterModelCoolingDown("anthropic/claude-opus-4-8", Date.now(), "user-b")).toBe(true);
      expect(isOpenRouterModelCoolingDown("anthropic/claude-opus-4-8")).toBe(true);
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
      expect(out.greenRotationBackupPool).toEqual(pool);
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
    const { catalogRotationSelection } = await import("../src/lib/model-rotation-selection");
    const { pool } = await eligibleRotationPool(userId);
    const candidates = greenFirstPickPool(catalogRotationSelection(pool).models);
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

    const impossible = await resolveModelRotationForRun({
      userId, accountId: "acct-overlap", runId: randomUUID(),
      policy: { ...policy, llmRotationModels: [shared] }, random: () => 0
    });
    expect(impossible.llmModel).toBe(shared);
    expect(impossible.redTeamLlmModel).toBe("");
    expect(impossible.emptyReason).toBe("empty_pool");

    const pinned = await resolveModelRotationForRun({
      userId, accountId: "acct-overlap", runId: randomUUID(),
      policy: { ...policy, rotationPin: { green: shared, label: "preserve Green experiment" } },
      random: () => 0
    });
    expect(pinned.llmModel).toBe(shared);
    expect(pinned.redTeamLlmModel).toBe("");
  });

  it("keeps a model a pin weighted to 0 out of the backup failover pool too (not just the seat pool)", async () => {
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
    expect(out.greenRotationBackupPool).toBeDefined();
    expect(out.greenRotationBackupPool).not.toContain(zeroed);
    const chain = planRotationImplicitFallbacks({
      userId,
      greenRotationPool: out.greenRotationPool,
      greenRotationBackupPool: out.greenRotationBackupPool,
      greenPick: out.llmModel,
      greenPrimary: out.llmModel
    });
    expect(chain.green).not.toContain(zeroed);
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
    // The exclusion still holds for everyone who did not tick it: the backup chain pool is the default pool.
    expect(out.greenRotationBackupPool).not.toContain(excluded);
  });

  it("an all-ineligible or all-custom selection falls back to the whole pool with selectionFallback on the audit", async () => {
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
    for (const selection of [unkeyed.slice(0, 2), ["my-custom/model-id"]]) {
      const runId = randomUUID();
      const out = await resolveModelRotationForRun({
        userId,
        accountId: "acct-sel-fb",
        runId,
        policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: selection },
        random: () => 0
      });
      expect(pool).toContain(out.llmModel);
      expect(out.greenRotationPool).toEqual(pool);
      expect(out.greenRotationBackupPool).toBeUndefined();
      out.commit();
      const [audit] = await pickAudits(userId, runId);
      expect(audit).toMatchObject({ seat: "green", selectionPoolSize: 0, selectionFallback: true });
    }
  });

  it("does not silently leave an unavailable opt-in model pool", async () => {
    const userId = await openRouterUser("rot-strict-unavailable");
    const { resolveModelRotationForRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const out = await resolveModelRotationForRun({
      userId, accountId: "acct-strict", runId: randomUUID(),
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: ["my-custom/not-available"], llmRotationMode: "random" }
    });
    expect(out.llmModel).toBe("");
    expect(out.greenRotationBackupPool).toBeUndefined();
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
    expect(out.greenRotationBackupPool).toBeUndefined();
  });

  it("an empty selection is byte-identical to no selection (no receipts on the audit)", async () => {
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
    expect(out.greenRotationBackupPool).toBeUndefined();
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

  it("mirrors the 1-model edge: a Red selection holding only Green's pick serves that model rather than failing", async () => {
    const userId = await openRouterUser("rot-sel-edge");
    const { resolveModelRotationForRun, eligibleRotationPool, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { pool } = await eligibleRotationPool(userId);
    const only = pool[0]!;
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-sel-edge",
      runId: randomUUID(),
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
  });

  it("planRotationImplicitFallbacks tries the selected models first, then the default chain, within the cap", async () => {
    const { planRotationImplicitFallbacks, MODEL_ROTATION_POOL, ROTATION_IMPLICIT_GREEN_FAILOVERS, clearOpenRouterModelCooldowns } =
      await import("../src/lib/model-rotation");
    clearOpenRouterModelCooldowns();
    const pool = [...MODEL_ROTATION_POOL];
    expect(pool.length).toBeGreaterThanOrEqual(5);
    // Selected models deliberately taken from the END of the pool so "selected first" cannot be
    // an accident of the default ordering.
    const selected = pool.slice(-3);
    const planned = planRotationImplicitFallbacks({
      userId: "local",
      greenRotationPool: selected,
      greenRotationBackupPool: pool,
      greenPick: selected[0],
      greenPrimary: selected[0],
      redPrimary: pool[0]
    });
    expect(planned.green.slice(0, 2).sort()).toEqual(selected.slice(1).sort());
    expect(planned.green).not.toContain(selected[0]);
    expect(planned.green).not.toContain(pool[0]);
    expect(new Set(planned.green).size).toBe(planned.green.length);
    expect(planned.green.length).toBeLessThanOrEqual(ROTATION_IMPLICIT_GREEN_FAILOVERS);
    expect(planned.green.length).toBe(Math.min(ROTATION_IMPLICIT_GREEN_FAILOVERS, pool.length - 2));
    // Owner-configured fallbacks still win unchanged.
    const explicit = planRotationImplicitFallbacks({
      userId: "local",
      greenRotationPool: selected,
      greenRotationBackupPool: pool,
      greenPick: selected[0],
      explicitGreenFallbacks: ["x"]
    });
    expect(explicit.green).toEqual([]);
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
  it("counts served aliases and late replies in their canonical role, but not unrelated calls", async () => {
    const { getDb } = await import("../src/lib/db");
    const { openRouterSlugFor } = await import("../src/lib/llm-model-catalog");
    const { rotationServedCounts } = await import("../src/lib/model-rotation");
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
    expect(rotationServedCounts(userId, accountId, "green", [model]).get(model)).toBe(2);
    expect(rotationServedCounts(userId, accountId, "red", [model]).get(model)).toBe(2);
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
