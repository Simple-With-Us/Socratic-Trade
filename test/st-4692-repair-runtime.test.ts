/**
 * ST-4692 repair round (Dec 2, 2026), run-time findings.  Owner: "never silently ignore anything for
 * every single part of the app, I hate it when things are silently ignored."  And ruling 7: "can
 * still have named fallbacks optionally though should fallback to other options within the list
 * before the fallback options that are optionally listed."
 *
 *   F1/S2  the per-run limit of 12 other chosen models stays (a failed call can take a full call
 *          timeout; 39 in a row could outlast the 30-minute stale-run sweep), and every chosen model
 *          past it is returned with why, for the receipt.
 *   F3     a usage-budget downgrade onto a cheaper CHOSEN model is never tried twice.
 *   F4/S4  a Green chosen model left out because it is on Red's model line, or paused, is recorded.
 *   S5     a named fallback moved behind later entries, or listed twice, is recorded.
 *   F2     Green's named start stays off the one line Red's usable named fallbacks are on when Red
 *          itself will start at them.
 *   S11    a team drawing from every offered model names the fallbacks it does not try.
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
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-st-4692-repair-runtime-${randomUUID()}.db`)}`;
});

afterEach(() => {
  resetDbForTesting();
  vi.resetModules();
  vi.unstubAllEnvs();
});

const LLM_ENV = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "XAI_API_KEY", "GEMINI_API_KEY", "MISTRAL_API_KEY", "DEEPSEEK_API_KEY", "OPENROUTER_API_KEY"];

describe("in-set failover chain (planRotationImplicitFallbacks)", () => {
  it("F1/S2: keeps the per-run limit and returns every chosen model past it with why", async () => {
    const { planRotationImplicitFallbacks, IN_SET_FAILOVER_LIMIT_REASON, ROTATION_IMPLICIT_GREEN_FAILOVERS } = await import("../src/lib/model-rotation");
    const others = Array.from({ length: 19 }, (_, index) => `custom-lab/model-${index + 1}`);
    const plan = planRotationImplicitFallbacks({
      userId: "u-limit",
      greenSetFailoverOrder: others,
      greenPick: "custom-lab/model-0",
      greenPrimary: "custom-lab/model-0"
    });
    expect(plan.greenInSet).toBe(true);
    expect(plan.green).toEqual(others.slice(0, ROTATION_IMPLICIT_GREEN_FAILOVERS));
    expect(plan.greenInSetLeftOut).toEqual(others.slice(ROTATION_IMPLICIT_GREEN_FAILOVERS).map((model) => ({ model, reason: IN_SET_FAILOVER_LIMIT_REASON })));
    expect(IN_SET_FAILOVER_LIMIT_REASON).toBe("not tried: a run tries at most 12 other chosen models");
  });

  it("F3: a budget downgrade onto a cheaper chosen model is not tried a second time", async () => {
    const { planRotationImplicitFallbacks } = await import("../src/lib/model-rotation");
    const plan = planRotationImplicitFallbacks({
      userId: "u-downgrade",
      greenSetFailoverOrder: ["claude-haiku-latest", "gpt-6-luna"],
      greenPick: "claude-sonnet-latest",
      greenPrimary: "claude-haiku-latest"
    });
    expect(plan.green).toEqual(["gpt-6-luna"]);
    expect(plan.greenInSetLeftOut).toBeUndefined();
  });

  it("F4/S4: a Green chosen model on the line Red reviews with is left out with why", async () => {
    const { planRotationImplicitFallbacks, GREEN_AVOIDS_RED_LINE_REASON } = await import("../src/lib/model-rotation");
    const plan = planRotationImplicitFallbacks({
      userId: "u-red-line",
      greenSetFailoverOrder: ["gpt-6-luna", "gemini-4-neon"],
      greenPick: "claude-sonnet-latest",
      greenPrimary: "claude-sonnet-latest",
      redSetFailoverOrder: ["deepseek-flash-latest"],
      redPick: "gpt-6-luna",
      redPrimary: "gpt-6-luna"
    });
    expect(plan.green).toEqual(["gemini-4-neon"]);
    expect(plan.greenInSetLeftOut).toEqual([{ model: "gpt-6-luna", reason: GREEN_AVOIDS_RED_LINE_REASON }]);
    // Red's chain leaves out Green's model the same way, with the proposer's-line reason.
    const redPlan = planRotationImplicitFallbacks({
      userId: "u-red-line",
      redSetFailoverOrder: ["claude-sonnet-latest", "deepseek-flash-latest"],
      redPick: "gpt-6-luna",
      redPrimary: "gpt-6-luna",
      greenPick: "claude-sonnet-latest",
      greenPrimary: "claude-sonnet-latest"
    });
    expect(redPlan.red).toEqual(["deepseek-flash-latest"]);
    expect(redPlan.redInSetLeftOut).toEqual([{ model: "claude-sonnet-latest", reason: "same model line as the proposer" }]);
  });
});

describe("named fallback notes (S5)", () => {
  it("records a moved entry and a repeated entry", async () => {
    const { movedNamedFallbackNotes, namedFallbackRepeatNotes, NAMED_FALLBACK_MOVED_REASON, orderGreenNamedFallbacksForRed } = await import("../src/lib/model-rotation");
    const listed = ["gpt-6-luna", "claude-haiku-latest", "gemini-4-neon"];
    const ordered = orderGreenNamedFallbacksForRed({ fallbacks: listed, redPrimary: "gpt-6-luna", redChain: [] });
    expect(ordered).toEqual(["claude-haiku-latest", "gemini-4-neon", "gpt-6-luna"]);
    expect(movedNamedFallbackNotes(listed, ordered)).toEqual([{ model: "gpt-6-luna", reason: NAMED_FALLBACK_MOVED_REASON }]);
    expect(movedNamedFallbackNotes(listed, listed)).toEqual([]);
    expect(namedFallbackRepeatNotes(["a-1", "", "b-2", "a-1", "__rotate__"])).toEqual([{ model: "a-1", reason: "listed more than once" }]);
  });
});

describe("F2: Green's named start leaves Red a reviewer when Red starts at its named fallbacks", () => {
  it("starts Green on another line than the one line Red's usable named fallbacks are on", async () => {
    vi.stubEnv("LLM_OPERATOR_FALLBACK", "off");
    for (const key of LLM_ENV) vi.stubEnv(key, "");
    const userId = `f2-${randomUUID()}`;
    const { upsertUserApiKey } = await import("../src/lib/db");
    upsertUserApiKey(userId, "openai", "sk-test", "test");
    const { eligibleRotationPool, resolveModelRotationForRun, LLM_MODEL_ROTATION_SENTINEL, NAMED_FALLBACK_MOVED_REASON } = await import("../src/lib/model-rotation");
    const { LLM_MODEL_CATALOG } = await import("../src/lib/llm-model-catalog");
    const { isSameModelLine } = await import("../src/lib/model-identity");
    const { pool } = await eligibleRotationPool(userId);
    const keyed: string[] = [];
    for (const model of pool.filter((slug) => slug.startsWith("gpt-"))) {
      if (!keyed.some((other) => isSameModelLine(other, model))) keyed.push(model);
    }
    const unkeyed = LLM_MODEL_CATALOG.map((row) => row.displaySlug).filter((slug) => !pool.includes(slug) && /^(claude|gemini)/.test(slug));
    expect(keyed.length).toBeGreaterThan(1);
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-f2",
      runId: randomUUID(),
      policy: {
        llmModel: LLM_MODEL_ROTATION_SENTINEL,
        llmRotationModels: [unkeyed[0]!],
        llmFallbackModels: [keyed[0]!, keyed[1]!],
        redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL,
        redTeamRotationModels: [unkeyed[1]!],
        redTeamFallbackModels: [keyed[0]!]
      },
      random: () => 0
    });
    // Before the repair Green took keyed[0] and Red was held (its only usable reviewer was then the
    // proposer's line).  Now Green starts at keyed[1] and Red reviews with keyed[0].
    expect(out.llmModel).toBe(keyed[1]);
    expect(out.redTeamLlmModel).toBe(keyed[0]);
    expect(out.redUnavailable).toBeUndefined();
    expect(out.greenSeat?.notes?.skippedFallbacks).toContainEqual({ model: keyed[0], reason: NAMED_FALLBACK_MOVED_REASON });
  });
});

describe("S11: a team drawing from every offered model names the fallbacks it does not try", () => {
  it("builds the Green sentence only when there are model entries", async () => {
    const { greenEveryOfferedUntriedNamedSentence } = await import("../src/lib/model-rotation");
    expect(greenEveryOfferedUntriedNamedSentence(["", "__rotate__"])).toBe("");
    expect(greenEveryOfferedUntriedNamedSentence(undefined)).toBe("");
    expect(greenEveryOfferedUntriedNamedSentence(["claude-haiku-latest", "claude-haiku-latest", "gpt-6-luna"])).toBe(
      "  The fallback models are not tried when the Green Team draws from every offered model: claude-haiku-latest, gpt-6-luna."
    );
  });
});
