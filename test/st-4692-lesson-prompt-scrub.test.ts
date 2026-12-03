// ST-4692 F8 (decision-memory-8 residue): the post-mortem lesson prompt reads a decision's raw
// rationale, dissent and evidence.  When the Red review could not run, those hold the PROVIDER's
// failure text and the reviewer model slugs, which the lesson LLM could repeat into the case's
// lessons line and its own vector.  The prompt now carries "Red Team review unavailable" instead,
// scrubbed with the same decision-memory-facts helpers decision memory uses, and keeps every real
// objection.
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { OHLCBar } from "../src/lib/indicators";
import { parseJsonWith, present } from "./helpers/checked-json";

// The lesson prompt's JSON, as far as these tests read it.  Loose rows keep every other key, so the
// whole-row `toEqual` below still fails on an extra one.
const LessonPromptPayload = z.looseObject({ dissent: z.array(z.looseObject({ title: z.string(), summary: z.string() })) });

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-lesson-prompt-scrub-${randomUUID()}.db`)}`;
});

vi.mock("../src/lib/vector-db", () => ({
  getCurrentVectorProviderAuthority: async () => "provider:test",
  managedVectorLedgerAuthority: () => "ledger:test",
  storeContexts: async (documents: unknown[]) => ({ attempted: documents.length, indexed: documents.length })
}));

const BARS: Record<string, OHLCBar[]> = {
  MSFT: [
    { time: "2026-06-10", close: 50 },
    { time: "2026-06-11", close: 51 },
    { time: "2026-06-17", close: 55 }
  ],
  SPY: [
    { time: "2026-06-10", close: 500 },
    { time: "2026-06-11", close: 505 },
    { time: "2026-06-17", close: 510 }
  ]
};

// What a failed Red review leaves behind: provider text with no known prefix in the verdict's own
// reason, a prefixed policy reason naming the reviewer slugs, and the rationale note.
const VERDICT_REASON = "OpenRouter error 402: insufficient credits on this account for anthropic/claude-sonnet-4.5";
const POLICY_FAILURE =
  "Red Team review unavailable (Tried 3 reviewer models: anthropic/claude-sonnet-4.5, openai/gpt-5.1, x-ai/grok-4; quota exceeded)";
const RATIONALE_FAILURE = "⚠ RED TEAM FAILED: Tried 3 reviewer models: anthropic/claude-sonnet-4.5, openai/gpt-5.1 (rate limited)";
const REAL_OBJECTION = "Liquidity is too thin for this size.";

describe("post-mortem lesson prompt: a failed Red review's provider text is scrubbed (ST-4692 F8)", () => {
  it("sends 'Red Team review unavailable' and the real objections, never the provider text or the reviewer slugs", async () => {
    const userId = `lesson-scrub-${randomUUID()}`;
    const { insertSkippedCounterfactualCandidate, upsertSocraticDecisionCase } = await import("../src/lib/db");
    const { matureSocraticDecisionOutcomes } = await import("../src/lib/outcome-engine");
    const runId = `run-${randomUUID()}`;
    upsertSocraticDecisionCase({
      userId,
      runId,
      proposalId: `prop-${randomUUID()}`,
      symbol: "MSFT",
      side: "buy",
      status: "blocked",
      authority: "decide",
      thesis: "Value",
      rationale: `Cheap on FCF. | ${RATIONALE_FAILURE}`,
      action: "BUY MSFT $500",
      redTeamVerdict: { verdict: "unavailable", rejected: false, available: false, reason: VERDICT_REASON, model: "anthropic/claude-sonnet-4.5" } as never,
      policyDecision: { approved: false, reasons: [POLICY_FAILURE, REAL_OBJECTION] },
      dissent: [
        { kind: "policy", title: "Policy counterargument", summary: POLICY_FAILURE, tone: "warning" },
        { kind: "policy", title: "Policy counterargument", summary: REAL_OBJECTION, tone: "warning" },
        { kind: "policy", title: "Policy counterargument", summary: VERDICT_REASON, tone: "warning" }
      ],
      evidence: [
        {
          kind: "policy",
          title: "Policy decision",
          summary: `Policy blocked BUY MSFT $500: ${POLICY_FAILURE} | ${REAL_OBJECTION}`,
          tone: "warning"
        }
      ],
      coachNotes: [`Owner note: retry later. ${RATIONALE_FAILURE}`]
    });
    insertSkippedCounterfactualCandidate({ userId, runId, symbol: "MSFT", snapshotAt: "2026-06-10T14:30:00.000Z", refPrice: 50, horizonDays: 5, targetDate: "2026-06-17" });

    const prompts: string[] = [];
    const result = await matureSocraticDecisionOutcomes(userId, {
      now: Date.parse("2026-06-20T00:00:00.000Z"),
      fetchOHLC: async (symbol: string) => BARS[symbol] ?? null,
      fetchQuote: async () => undefined,
      llm: async ({ userContent }) => {
        prompts.push(userContent);
        return JSON.stringify({
          lessons: [{ lesson: "Thin liquidity mattered more than the valuation; avoid the setup.", direction: "avoid" }],
          verdictOnBelief: "Right for the wrong reason.",
          whichDissentMattered: "The liquidity objection."
        });
      }
    });
    expect(result.closed).toBe(1);
    expect(result.lessonsWritten).toBe(1);
    expect(prompts).toHaveLength(1);
    const prompt = present(prompts[0], "the lesson prompt");

    // No provider failure text and no reviewer slug anywhere in what the lesson LLM reads.
    for (const leaked of ["anthropic/claude-sonnet-4.5", "openai/gpt-5.1", "x-ai/grok-4", "insufficient credits", "quota exceeded", "rate limited", "RED TEAM FAILED", "Tried 3 reviewer models"]) {
      expect(prompt).not.toContain(leaked);
    }
    // The review's absence is still said, once, and the real objection and the belief survive.
    expect(prompt).toContain("Red Team review unavailable");
    expect(prompt).toContain(REAL_OBJECTION);
    expect(prompt).toContain("Cheap on FCF.");
    const payload = parseJsonWith(LessonPromptPayload, prompt, "the lesson prompt");
    expect(payload.dissent.filter((row) => row.summary.startsWith("Red Team review unavailable"))).toHaveLength(1);
    expect(payload.dissent.some((row) => row.summary === REAL_OBJECTION)).toBe(true);
  });

  it("leaves a decision whose Red review ran untouched", async () => {
    const userId = `lesson-scrub-ok-${randomUUID()}`;
    const { insertSkippedCounterfactualCandidate, upsertSocraticDecisionCase } = await import("../src/lib/db");
    const { matureSocraticDecisionOutcomes } = await import("../src/lib/outcome-engine");
    const runId = `run-${randomUUID()}`;
    const critique = "Margins are peaking; the thesis ignores the cycle.";
    upsertSocraticDecisionCase({
      userId,
      runId,
      proposalId: `prop-${randomUUID()}`,
      symbol: "MSFT",
      side: "buy",
      status: "rejected",
      authority: "decide",
      thesis: "Value",
      rationale: "Cheap on FCF.",
      action: "BUY MSFT $500",
      redTeamVerdict: { verdict: "reject", rejected: true, available: true, reason: critique, model: "anthropic/claude-sonnet-4.5" },
      policyDecision: { approved: false, reasons: [`red_team_veto: ${critique}`] },
      dissent: [{ kind: "red_team", title: "Red Team rejection", summary: critique, tone: "negative" }]
    });
    insertSkippedCounterfactualCandidate({ userId, runId, symbol: "MSFT", snapshotAt: "2026-06-10T14:30:00.000Z", refPrice: 50, horizonDays: 5, targetDate: "2026-06-17" });
    const prompts: string[] = [];
    await matureSocraticDecisionOutcomes(userId, {
      now: Date.parse("2026-06-20T00:00:00.000Z"),
      fetchOHLC: async (symbol: string) => BARS[symbol] ?? null,
      fetchQuote: async () => undefined,
      llm: async ({ userContent }) => {
        prompts.push(userContent);
        return undefined;
      }
    });
    const payload = parseJsonWith(LessonPromptPayload, present(prompts[0], "the lesson prompt"), "the lesson prompt");
    expect(payload.dissent).toEqual([{ title: "Red Team rejection", summary: critique }]);
    expect(prompts[0]).not.toContain("Red Team review unavailable");
  });
});
