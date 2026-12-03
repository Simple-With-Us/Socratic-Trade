/**
 * ST-4692 review, lead decision D16: a usage-budget downgrade never makes Red review with the model
 * line that proposed, and budget enforcement never holds every opening.  When the plain one-step
 * downgrades would put both seats on one line, Red moves to the cheapest model further down its own
 * chain on another line, or keeps its model.  When Green's downgrade is what lands on Red's line and
 * Red cannot move: Green still takes its plain downgrade when Red has another reviewer on another
 * line (the review then skips Red's primary, D1); otherwise Green moves to the nearest cheaper step
 * of its own chain on another line, or is not downgraded.  That case never skips the cycle (second
 * review pass, d16-green-branch-new-skip: the first pass skipped it, but at 79d9194b it was a
 * downgrade, not the "already the cheapest tier" hard stop).  The exception rides on the decision so
 * the existing usage_budget_enforced audit records it.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, unlinkSync } from "fs";
import path from "path";
import os from "os";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const originalEnv = {
  DATABASE_URL: process.env.DATABASE_URL,
  LLM_OPERATOR_FALLBACK: process.env.LLM_OPERATOR_FALLBACK,
  USAGE_MONITOR_BASE_URL: process.env.USAGE_MONITOR_BASE_URL,
  USAGE_INGEST_TOKEN: process.env.USAGE_INGEST_TOKEN,
  USAGE_BUDGET_ENFORCE: process.env.USAGE_BUDGET_ENFORCE
};
afterAll(() => {
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const tmpDir = path.join(os.tmpdir(), `trading-test-usage-budget-same-line-${Date.now()}`);
const tmpDbPath = path.join(tmpDir, "test.db");
if (!existsSync(tmpDir)) mkdirSync(tmpDir, { recursive: true });
const originalDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${tmpDbPath}`;

afterAll(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      unlinkSync(`${tmpDbPath}${suffix}`);
    } catch {
      /* best-effort */
    }
  }
});

const budget = await import("../src/lib/usage-budget");
const { upsertUserApiKey, deleteUserApiKey } = await import("../src/lib/db-api-keys");
const { isSameModelLine } = await import("../src/lib/model-identity");

type BudgetStatus = NonNullable<Awaited<ReturnType<typeof budget.getBudgetStatusCached>>>;

/** Every provider at one budget level, so the decision does not depend on which key serves. */
function everyProvider(level: "warning" | "exceeded"): BudgetStatus {
  const providers = ["openai", "anthropic", "openrouter", "gemini", "mistral", "deepseek", "xai"].map((name) => ({
    name,
    status: level,
    monthlyBudgetUsd: 100,
    spentUsd: 100,
    remainingUsd: null,
    percentUsed: null,
    projectedEomUsd: null,
    projectedRunoutDate: null,
    spendCoverage: null
  }));
  return {
    generatedAt: new Date().toISOString(),
    month: "2026-11",
    providers,
    summary: { totalBudgetUsd: 700, totalSpentUsd: 700, remainingUsd: 0, percentUsed: 100, overBudget: level === "exceeded", warning: true }
  };
}

describe("usage-budget downgrade never puts Red on the proposer's model line (D16)", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.LLM_OPERATOR_FALLBACK = "off";
    upsertUserApiKey("local", "openai", "native-openai-placeholder");
    upsertUserApiKey("local", "anthropic", "native-anthropic-placeholder");
    process.env.USAGE_MONITOR_BASE_URL = "https://usage.example.test";
    process.env.USAGE_INGEST_TOKEN = "test-token";
    process.env.USAGE_BUDGET_ENFORCE = "on";
  });
  afterEach(() => {
    deleteUserApiKey("local", "openai");
    deleteUserApiKey("local", "anthropic");
    for (const key of ["LLM_OPERATOR_FALLBACK", "USAGE_MONITOR_BASE_URL", "USAGE_INGEST_TOKEN", "USAGE_BUDGET_ENFORCE"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it("moves Red to the cheapest model on another line of its own chain when its one-step target is Green's line", async () => {
    // Green gpt-6.1-sol -> gpt-6.1-terra; Red gpt-5.6-sol (another line) -> gpt-6.1-terra: both terra.
    expect(isSameModelLine("gpt-6.1-sol", "gpt-5.6-sol")).toBe(false);
    for (const level of ["warning", "exceeded"] as const) {
      const decision = await budget.evaluateBudgetForRun("local", { llmModel: "gpt-6.1-sol", redTeamLlmModel: "gpt-5.6-sol" }, { status: everyProvider(level) });
      expect(decision.skip).toBe(false);
      expect(decision.downgraded).toBe(true);
      expect(decision.llmModel).toBe("gpt-6.1-terra");
      expect(decision.redTeamLlmModel).toBe("gpt-6-luna");
      expect(isSameModelLine(decision.llmModel, decision.redTeamLlmModel)).toBe(false);
      expect(decision.sameModelLineException).toEqual({
        seat: "red",
        wouldHaveUsed: "gpt-6.1-terra",
        uses: "gpt-6-luna",
        outcome: "moved_to_other_line",
        otherSeatModel: "gpt-6.1-terra"
      });
    }
  });

  it("does not downgrade Red when no cheaper model on another line exists, and says so", async () => {
    // Green gpt-6-luna stays (no cheaper OpenAI tier); Red gpt-6.1-terra -> gpt-6-luna would collide.
    const decision = await budget.evaluateBudgetForRun("local", { llmModel: "gpt-6-luna", redTeamLlmModel: "gpt-6.1-terra" }, { status: everyProvider("warning") });
    expect(decision.downgraded).toBe(false);
    expect(decision.skip).toBe(false);
    expect(decision.redTeamLlmModel).toBeUndefined();
    expect(decision.sameModelLineException).toEqual({
      seat: "red",
      wouldHaveUsed: "gpt-6-luna",
      uses: "gpt-6.1-terra",
      outcome: "not_downgraded",
      otherSeatModel: "gpt-6-luna"
    });
  });

  it("does not downgrade Green onto Red's line when Red has no other reviewer, and never skips the cycle for it", async () => {
    // Green claude-sonnet-latest -> claude-haiku-latest, Red already on claude-haiku-latest, no Red
    // fallback (or one only on Haiku's line): a downgrade would leave every opening held.
    for (const redTeamFallbackModels of [undefined, [], ["anthropic/claude-haiku-latest", "__rotate__", ""]]) {
      for (const level of ["warning", "exceeded"] as const) {
        const decision = await budget.evaluateBudgetForRun(
          "local",
          { llmModel: "claude-sonnet-latest", redTeamLlmModel: "claude-haiku-latest", redTeamFallbackModels },
          { status: everyProvider(level) }
        );
        // Changed in the second review pass: at "exceeded" this was a skipped cycle; at 79d9194b it
        // was a downgrade onto Haiku (a self-review).  Now: no skip, no downgrade, on the record.
        expect(decision).toMatchObject({ skip: false, downgraded: false });
        expect(decision.llmModel).toBeUndefined();
        expect(decision.redTeamLlmModel).toBeUndefined();
        expect(decision.reason).toContain("was not downgraded");
        expect(decision.sameModelLineException).toEqual({
          seat: "green",
          wouldHaveUsed: "claude-haiku-latest",
          uses: "claude-sonnet-latest",
          outcome: "not_downgraded",
          otherSeatModel: "claude-haiku-latest"
        });
      }
    }
  });

  it("downgrades Green onto Red's line as before when Red has another reviewer on another line (the review skips Red's primary)", async () => {
    for (const level of ["warning", "exceeded"] as const) {
      const decision = await budget.evaluateBudgetForRun(
        "local",
        { llmModel: "claude-sonnet-latest", redTeamLlmModel: "claude-haiku-latest", redTeamFallbackModels: ["gpt-6-luna"] },
        { status: everyProvider(level) }
      );
      expect(decision).toMatchObject({ skip: false, downgraded: true, llmModel: "claude-haiku-latest" });
      expect(decision.redTeamLlmModel).toBeUndefined();
      // CHANGED (ST-4692 final review, money-path-1): the exception names the reviewer Red turns to
      // first (gpt-6-luna has the user's OpenAI key).
      expect(decision.sameModelLineException).toEqual({
        seat: "green",
        wouldHaveUsed: "claude-haiku-latest",
        uses: "claude-haiku-latest",
        outcome: "red_reviews_from_fallbacks",
        otherSeatModel: "claude-haiku-latest",
        redReviewer: "gpt-6-luna"
      });
    }
  });

  it("does the same for an OpenAI pair with Red at the bottom of its chain (gpt-6.1-terra over gpt-6-luna)", async () => {
    const without = await budget.evaluateBudgetForRun(
      "local",
      { llmModel: "gpt-6.1-terra", redTeamLlmModel: "gpt-6-luna", redTeamFallbackModels: [] },
      { status: everyProvider("exceeded") }
    );
    expect(without).toMatchObject({ skip: false, downgraded: false });
    expect(without.sameModelLineException).toMatchObject({ seat: "green", uses: "gpt-6.1-terra", outcome: "not_downgraded" });
    // CHANGED (ST-4692 final review, money-path-1): the fallback was mistral-small-latest, which
    // this user holds no key for; it now must be a fallback that can actually review (the user holds
    // an Anthropic key).  The unkeyed case is the next test.
    const withFallback = await budget.evaluateBudgetForRun(
      "local",
      { llmModel: "gpt-6.1-terra", redTeamLlmModel: "gpt-6-luna", redTeamFallbackModels: ["claude-sonnet-latest"] },
      { status: everyProvider("exceeded") }
    );
    expect(withFallback).toMatchObject({ skip: false, downgraded: true, llmModel: "gpt-6-luna" });
    expect(withFallback.sameModelLineException).toMatchObject({
      seat: "green",
      outcome: "red_reviews_from_fallbacks",
      redReviewer: "claude-sonnet-latest"
    });
  });

  // ST-4692 final review, money-path-1: a listed Red fallback that has no key (or no route) for
  // this user is not a reviewer.  Counting it moved Green onto Red's line, the review then skipped
  // Red's primary (the proposer's line) and the fallback (no key), and every opening was held.
  it("a Red fallback with no key for this user does not count as a reviewer: Green is not downgraded, and the fallback is named", async () => {
    for (const level of ["warning", "exceeded"] as const) {
      const unkeyed = await budget.evaluateBudgetForRun(
        "local",
        { llmModel: "gpt-6.1-terra", redTeamLlmModel: "gpt-6-luna", redTeamFallbackModels: ["mistral-small-latest"] },
        { status: everyProvider(level) }
      );
      expect(unkeyed).toMatchObject({ skip: false, downgraded: false });
      expect(unkeyed.llmModel).toBeUndefined();
      expect(unkeyed.sameModelLineException).toEqual({
        seat: "green",
        wouldHaveUsed: "gpt-6-luna",
        uses: "gpt-6.1-terra",
        outcome: "not_downgraded",
        otherSeatModel: "gpt-6-luna",
        redReviewersUnusable: ["mistral-small-latest"],
        redReviewersUnusableTotal: 1
      });
      expect(unkeyed.reason).toContain("the Red Team has no other reviewer it can use (mistral-small-latest has no API key or route).");
    }
  });

  it("the finding's case: only an Anthropic key, Red's only fallback is an OpenAI model, so Green keeps Sonnet and Red reviews", async () => {
    deleteUserApiKey("local", "openai");
    for (const level of ["warning", "exceeded"] as const) {
      const decision = await budget.evaluateBudgetForRun(
        "local",
        { llmModel: "claude-sonnet-latest", redTeamLlmModel: "claude-haiku-latest", redTeamFallbackModels: ["gpt-6-luna"] },
        { status: everyProvider(level) }
      );
      expect(decision).toMatchObject({ skip: false, downgraded: false });
      expect(decision.sameModelLineException).toMatchObject({
        seat: "green",
        uses: "claude-sonnet-latest",
        outcome: "not_downgraded",
        redReviewersUnusable: ["gpt-6-luna"]
      });
      // The advisory preview (no enforce switch needed) reports the same decision.
      const preview = await budget.previewBudgetDecision(
        "local",
        { llmModel: "claude-sonnet-latest", redTeamLlmModel: "claude-haiku-latest", redTeamFallbackModels: ["gpt-6-luna"] },
        { status: everyProvider(level) }
      );
      expect(preview).toEqual(decision);
    }
  });

  it("probes each fallback on its own: one that cannot be resolved is not a reviewer and does not void the decision", async () => {
    // A Llama id throws out of the endpoint resolver (the models are gone).  Before the probe's own
    // try/catch, a throw would have turned the whole decision into the fail-open no-op.
    const skipped = await budget.evaluateBudgetForRun(
      "local",
      { llmModel: "gpt-6.1-terra", redTeamLlmModel: "gpt-6-luna", redTeamFallbackModels: ["llama-4-maverick", "claude-sonnet-latest"] },
      { status: everyProvider("exceeded") }
    );
    expect(skipped).toMatchObject({ downgraded: true, llmModel: "gpt-6-luna" });
    expect(skipped.sameModelLineException).toMatchObject({ outcome: "red_reviews_from_fallbacks", redReviewer: "claude-sonnet-latest" });
    const onlyUnresolvable = await budget.evaluateBudgetForRun(
      "local",
      { llmModel: "gpt-6.1-terra", redTeamLlmModel: "gpt-6-luna", redTeamFallbackModels: ["llama-4-maverick"] },
      { status: everyProvider("exceeded") }
    );
    expect(onlyUnresolvable).toMatchObject({ skip: false, downgraded: false });
    expect(onlyUnresolvable.sameModelLineException).toMatchObject({ outcome: "not_downgraded", redReviewersUnusable: ["llama-4-maverick"] });
  });

  // ST-4692 r3 (W7): a Red named fallback that is not model-id text is never called, and the
  // Strategy page and the run's receipt name it "(not a model ID)".  The budget note skips it the
  // way it skips a blank or the old marker, so it is neither counted as a reviewer nor named as
  // having "no API key or route" (with an OpenRouter key, "foo bar" would resolve to a route).
  it("a Red fallback that is not a model ID is neither counted nor named as having no key or route", async () => {
    upsertUserApiKey("local", "openrouter", "openrouter-placeholder");
    try {
      for (const notAModel of ["foo bar", "gemini-4-neon claude-haiku-latest"]) {
        const decision = await budget.evaluateBudgetForRun(
          "local",
          { llmModel: "gpt-6.1-terra", redTeamLlmModel: "gpt-6-luna", redTeamFallbackModels: [notAModel] },
          { status: everyProvider("exceeded") }
        );
        expect(decision).toMatchObject({ skip: false, downgraded: false });
        expect(decision.sameModelLineException).toEqual({
          seat: "green",
          wouldHaveUsed: "gpt-6-luna",
          uses: "gpt-6.1-terra",
          outcome: "not_downgraded",
          otherSeatModel: "gpt-6-luna"
        });
        expect(decision.reason).toContain("the Red Team has no other reviewer.");
        expect(decision.reason).not.toContain(notAModel);
        const { notes, downgradeWithheld } = budget.budgetRunModelNotes(decision, { llmModel: "gpt-6.1-terra", redTeamLlmModel: "gpt-6-luna" });
        expect(downgradeWithheld?.reason).toBe(
          "Usage budget: the Green Team kept gpt-6.1-terra instead of the cheaper gpt-6-luna, because that is the Red Team's model line (gpt-6-luna) and the Red Team has no other reviewer."
        );
        expect(notes).toEqual([downgradeWithheld!.reason]);
      }
      // Passed over on the way to a real reviewer, as before.
      const reviewed = await budget.evaluateBudgetForRun(
        "local",
        { llmModel: "gpt-6.1-terra", redTeamLlmModel: "gpt-6-luna", redTeamFallbackModels: ["foo bar", "claude-sonnet-latest"] },
        { status: everyProvider("exceeded") }
      );
      expect(reviewed.sameModelLineException).toMatchObject({ outcome: "red_reviews_from_fallbacks", redReviewer: "claude-sonnet-latest" });
    } finally {
      deleteUserApiKey("local", "openrouter");
    }
    // Beside a real model id with no key: only the model id is counted and named.
    const mixed = await budget.evaluateBudgetForRun(
      "local",
      { llmModel: "gpt-6.1-terra", redTeamLlmModel: "gpt-6-luna", redTeamFallbackModels: ["foo bar", "mistral-small-latest"] },
      { status: everyProvider("exceeded") }
    );
    expect(mixed.sameModelLineException).toMatchObject({
      outcome: "not_downgraded",
      redReviewersUnusable: ["mistral-small-latest"],
      redReviewersUnusableTotal: 1
    });
    expect(mixed.reason).toContain("the Red Team has no other reviewer it can use (mistral-small-latest has no API key or route).");
    expect(mixed.reason).not.toContain("foo bar");
  });

  it("names at most five unusable reviewers and counts the rest", async () => {
    const unkeyed = ["mistral-small-latest", "mistral-large-latest", "deepseek-flash-latest", "deepseek-pro-latest", "gemini-4-hydrogen", "gemini-4-argon", "grok-latest"];
    const decision = await budget.evaluateBudgetForRun(
      "local",
      { llmModel: "gpt-6.1-terra", redTeamLlmModel: "gpt-6-luna", redTeamFallbackModels: unkeyed },
      { status: everyProvider("warning") }
    );
    expect(decision.sameModelLineException?.redReviewersUnusable).toEqual(unkeyed.slice(0, budget.BUDGET_UNUSABLE_REVIEWERS_MAX));
    expect(decision.sameModelLineException?.redReviewersUnusableTotal).toBe(7);
    const { notes, downgradeWithheld } = budget.budgetRunModelNotes(decision, { llmModel: "gpt-6.1-terra", redTeamLlmModel: "gpt-6-luna" });
    expect(downgradeWithheld?.reason).toBe(
      "Usage budget: the Green Team kept gpt-6.1-terra instead of the cheaper gpt-6-luna, because that is the Red Team's model line (gpt-6-luna) and the Red Team has no other reviewer it can use " +
        "(mistral-small-latest, mistral-large-latest, deepseek-flash-latest, deepseek-pro-latest, gemini-4-hydrogen and 2 more have no API key or route)."
    );
    expect(notes).toEqual([downgradeWithheld!.reason]);
  });

  it("cuts a stored reviewer id over 64 characters in the exception and the note, so the cut shows", async () => {
    // 70 characters, model-id characters only; an OpenAI-family id, so this user's key resolves.
    const longKeyed = `some-lab/${"m".repeat(61)}`;
    const longUnkeyed = `claude-lab/${"m".repeat(59)}`;
    deleteUserApiKey("local", "anthropic");
    const keyed = await budget.evaluateBudgetForRun(
      "local",
      { llmModel: "gpt-6.1-terra", redTeamLlmModel: "gpt-6-luna", redTeamFallbackModels: [longKeyed] },
      { status: everyProvider("warning") }
    );
    expect(keyed.sameModelLineException?.redReviewer).toBe(`${longKeyed.slice(0, 61)}...`);
    const unkeyed = await budget.evaluateBudgetForRun(
      "local",
      { llmModel: "gpt-6.1-terra", redTeamLlmModel: "gpt-6-luna", redTeamFallbackModels: [longUnkeyed] },
      { status: everyProvider("warning") }
    );
    expect(unkeyed.sameModelLineException?.redReviewersUnusable).toEqual([`${longUnkeyed.slice(0, 61)}...`]);
  });

  it("the run note names the reviewer Red tries first instead of promising a review", async () => {
    const decision = await budget.evaluateBudgetForRun(
      "local",
      { llmModel: "claude-sonnet-latest", redTeamLlmModel: "claude-haiku-latest", redTeamFallbackModels: ["claude-haiku-latest", "mistral-small-latest", "gpt-6-luna"] },
      { status: everyProvider("warning") }
    );
    // The entry on Haiku's own line is not a reviewer; the unkeyed Mistral entry is passed over.
    expect(decision.sameModelLineException).toMatchObject({ outcome: "red_reviews_from_fallbacks", redReviewer: "gpt-6-luna" });
    expect(budget.budgetRunModelNotes(decision, { llmModel: "claude-sonnet-latest", redTeamLlmModel: "claude-haiku-latest" }).notes).toEqual([
      "Usage budget: the Green Team runs on claude-haiku-latest instead of claude-sonnet-latest.",
      "Usage budget: the Green Team's cheaper model claude-haiku-latest is on the Red Team's model line (claude-haiku-latest), so the Red Team skips that model and tries its other models, starting with gpt-6-luna."
    ]);
  });

  it("an over-budget Green that is already the cheapest tier still skips (the existing hard stop, unchanged)", async () => {
    const decision = await budget.evaluateBudgetForRun("local", { llmModel: "gpt-6-luna", redTeamLlmModel: "claude-haiku-latest" }, { status: everyProvider("exceeded") });
    expect(decision.skip).toBe(true);
    expect(decision.reason).toContain("already the cheapest tier");
    expect(decision.sameModelLineException).toBeUndefined();
  });

  it("leaves every other downgrade exactly as before (no collision, or the owner put both seats on one line)", async () => {
    const distinct = await budget.evaluateBudgetForRun("local", { llmModel: "gpt-6-astra", redTeamLlmModel: "claude-opus-latest" }, { status: everyProvider("exceeded") });
    expect(distinct).toEqual({
      skip: false,
      downgraded: true,
      llmModel: "gpt-6.1-sol",
      redTeamLlmModel: "claude-sonnet-latest",
      reason: distinct.reason
    });
    expect(distinct.sameModelLineException).toBeUndefined();
    // Both seats on one line before the downgrade: the owner's choice, not budget's doing.
    const paired = await budget.evaluateBudgetForRun("local", { llmModel: "openai/gpt-4o", redTeamLlmModel: "openai/gpt-4o" }, { status: everyProvider("exceeded") });
    expect(paired).toMatchObject({ downgraded: true, llmModel: "openai/gpt-6-luna", redTeamLlmModel: "openai/gpt-6-luna" });
    expect(paired.sameModelLineException).toBeUndefined();
  });

  it("the advisory preview reports the same exception without the enforce switch", async () => {
    delete process.env.USAGE_BUDGET_ENFORCE;
    const preview = await budget.previewBudgetDecision("local", { llmModel: "gpt-6.1-sol", redTeamLlmModel: "gpt-5.6-sol" }, { status: everyProvider("warning") });
    expect(preview.redTeamLlmModel).toBe("gpt-6-luna");
    expect(preview.sameModelLineException?.seat).toBe("red");
  });
});
