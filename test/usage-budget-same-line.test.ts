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
  } as BudgetStatus;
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
      expect(decision.sameModelLineException).toEqual({
        seat: "green",
        wouldHaveUsed: "claude-haiku-latest",
        uses: "claude-haiku-latest",
        outcome: "red_reviews_from_fallbacks",
        otherSeatModel: "claude-haiku-latest"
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
    const withFallback = await budget.evaluateBudgetForRun(
      "local",
      { llmModel: "gpt-6.1-terra", redTeamLlmModel: "gpt-6-luna", redTeamFallbackModels: ["mistral-small-latest"] },
      { status: everyProvider("exceeded") }
    );
    expect(withFallback).toMatchObject({ skip: false, downgraded: true, llmModel: "gpt-6-luna" });
    expect(withFallback.sameModelLineException).toMatchObject({ seat: "green", outcome: "red_reviews_from_fallbacks" });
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
