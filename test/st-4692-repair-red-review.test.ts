/**
 * ST-4692 repair round (Dec 2, 2026), Red review findings.  Owner: "never silently ignore anything
 * for every single part of the app, I hate it when things are silently ignored."
 *
 *   web-6/S6  Red's own chosen reviewer skipped as the proposer is recorded as a chosen model left
 *             out (`unservableMembers`), never as a "fallback model skipped".
 *   S8        a single chosen Red reviewer with no key holds the opening before the named fallbacks
 *             are tried; the hold says so and the receipt lists each untried fallback.
 *   F5/S9     a review-time usage-budget exception (D16) is on the trade's Red receipt.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_POLICY } from "../src/lib/defaults";
import type { TradeProposal, TradingPolicy } from "../src/lib/types";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-st-4692-repair-red-${randomUUID()}.db`)}`;
});

async function resetInProcessState(): Promise<void> {
  const { clearOpenRouterModelCooldowns } = await import("../src/lib/model-rotation");
  const { resetLlmProviderCooldownsForTests } = await import("../src/lib/llm-provider-cooldown");
  const { resetRotationFailureStreaksForTests } = await import("../src/lib/model-rotation-failure-streak");
  clearOpenRouterModelCooldowns();
  resetLlmProviderCooldownsForTests();
  resetRotationFailureStreaksForTests();
}

beforeEach(async () => {
  await resetInProcessState();
}, 120_000);

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await resetInProcessState();
});

const LLM_ENV = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "XAI_API_KEY", "GEMINI_API_KEY", "MISTRAL_API_KEY", "DEEPSEEK_API_KEY", "OPENROUTER_API_KEY"];
const APPROVE = { choices: [{ message: { content: JSON.stringify({ verdict: "approve", reason: "Reviewed." }) } }] };

function buyProposal(overrides: Partial<TradeProposal> = {}): TradeProposal {
  return {
    symbol: "AAPL",
    side: "buy",
    type: "market",
    timeInForce: "gfd",
    marketHours: "regular_hours",
    rationale: "momentum",
    confidenceScore: 90,
    tradeThesisTag: "t",
    entryMarketRegime: "t",
    ...overrides
  };
}

async function userWith(provider: "openrouter" | "openai"): Promise<string> {
  vi.stubEnv("LLM_OPERATOR_FALLBACK", "off");
  for (const key of LLM_ENV) vi.stubEnv(key, "");
  const userId = `red-repair-${randomUUID()}`;
  const { upsertUserApiKey } = await import("../src/lib/db");
  upsertUserApiKey(userId, provider, "sk-test", "test");
  return userId;
}

function stubApprove(): string[] {
  const seen: string[] = [];
  vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
    seen.push(body.model ?? "");
    return new Response(JSON.stringify(APPROVE), { status: 200, headers: { "content-type": "application/json" } });
  });
  return seen;
}

describe("Red review receipts (ST-4692 repair)", () => {
  it("web-6: the chosen Red reviewer skipped as the proposer is a chosen model left out, not a skipped fallback", async () => {
    const userId = await userWith("openrouter");
    const { setPolicy } = await import("../src/lib/db");
    const { debateProposal } = await import("../src/lib/red-team");
    const policy: TradingPolicy = { ...DEFAULT_POLICY, accountNumber: "RED_REPAIR", llmModel: "gpt-6.1-sol", redTeamLlmModel: "claude-sonnet-latest", redTeamFallbackModels: ["mistral-small-latest"] };
    setPolicy(policy, userId);
    stubApprove();
    // Green failed over onto Red's line: the primary reviewer is skipped, the named fallback reviews.
    const result = await debateProposal(buyProposal({ proposedByModel: "claude-sonnet-latest" }), undefined, userId, policy, {
      runId: `run-${randomUUID()}`,
      selection: { mode: "single" }
    });
    expect(result.available).toBe(true);
    expect(result.selection?.unservableMembers).toEqual([{ model: "claude-sonnet-latest", reason: "same model line as the proposer" }]);
    expect(result.selection?.skippedFallbacks).toBeUndefined();
    const { seatModelNoteLines } = await import("../src/lib/model-note-lines");
    expect(seatModelNoteLines(result.selection)).toEqual(["Chosen models left out: claude-sonnet-latest (same model line as the proposer)."]);
  });

  it("S8: a chosen Red reviewer with no key says the fallback models are not tried, and the receipt lists them", async () => {
    const userId = await userWith("openai");
    const { setPolicy } = await import("../src/lib/db");
    const { debateProposal } = await import("../src/lib/red-team");
    const policy: TradingPolicy = { ...DEFAULT_POLICY, accountNumber: "RED_REPAIR", llmModel: "gpt-6.1-sol", redTeamLlmModel: "claude-sonnet-latest", redTeamFallbackModels: ["gpt-6-luna", ""] };
    setPolicy(policy, userId);
    const seen = stubApprove();
    const result = await debateProposal(buyProposal({ proposedByModel: "gpt-6.1-sol" }), undefined, userId, policy, {
      runId: `run-${randomUUID()}`,
      selection: { mode: "single" }
    });
    expect(result.available).toBe(false);
    expect(seen).toEqual([]);
    expect(result.reason).toContain("No API key resolves for the Red Team reviewer's provider");
    expect(result.reason).toContain("  The fallback models are not tried when the chosen reviewer has no key: gpt-6-luna.");
    expect(result.selection?.skippedFallbacks).toEqual([
      { model: "gpt-6-luna", reason: "not tried: the chosen reviewer has no key" },
      { model: "(blank)", reason: "blank entry, not a model" }
    ]);
  });
});
