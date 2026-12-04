/**
 * ST-4692 review, group "red-review": the Red Team review call itself, in a run and outside one.
 *
 * - Lead decision D1: no reviewer on the model line that ACTUALLY proposed the trade reviews it,
 *   primary or fallback, unless the owner put both seats on that one model
 *   (`isOwnerExplicitSameModelPair` on the STORED policy).  Nothing left is unavailable, which every
 *   caller holds for a human.
 * - D17: today's production shape (two Single Model seats with named fallback lists) behaves exactly
 *   as before when nothing fails, also when Red's fallback list names Green's model; the newly held
 *   case is a Green failover onto Red's primary line with nothing servable on another line in Red's
 *   chain.
 * - D16: a usage-budget downgrade never makes Red review the proposer's line, and never holds an
 *   owner's same-model pair that the budget moved down together.
 * - Finding sets-runtime-9: a retry does not start with the reviewer whose review just failed.
 * - D8: a usage row's status is decided after the reply is judged, and its latency comes from the
 *   review's own timer.  D5: Red attempts feed the member failure streak.
 * - Finding decision-memory-4: the analog block survives persistence whole.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { DEFAULT_POLICY } from "../src/lib/defaults";
import { openRouterSlugFor } from "../src/lib/llm-model-catalog";
import type { TradeProposal, TradingPolicy } from "../src/lib/types";
import { parseJsonWith } from "./helpers/checked-json";

/** The request body the stub reads (the app's own JSON): parsed, never cast. */
const ReviewerRequestBody = z.looseObject({ model: z.string().optional() });
/** An audit row's JSON payload: an object whose fields each test then checks. */
const AuditPayload = z.record(z.string(), z.unknown());

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-red-self-review-${randomUUID()}.db`)}`;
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

const A = "gpt-6-luna";
const B = "gemini-4-hydrogen";
const C = "mistral-small-latest";
const D = "deepseek-flash-latest";
const wire = (model: string): string => openRouterSlugFor(model);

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

/** A user whose own OpenRouter key resolves every catalog model (no operator key in play). */
async function openRouterUser(): Promise<string> {
  vi.stubEnv("LLM_OPERATOR_FALLBACK", "off");
  for (const key of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "XAI_API_KEY", "GEMINI_API_KEY", "MISTRAL_API_KEY", "DEEPSEEK_API_KEY", "OPENROUTER_API_KEY"]) {
    vi.stubEnv(key, "");
  }
  const userId = `red-self-${randomUUID()}`;
  const { upsertUserApiKey } = await import("../src/lib/db");
  upsertUserApiKey(userId, "openrouter", "sk-test-openrouter", "test");
  return userId;
}

/** Today's production shape: two Single Model seats, each with a named fallback list. */
function productionPolicy(overrides: Partial<TradingPolicy> = {}): TradingPolicy {
  return {
    ...DEFAULT_POLICY,
    accountNumber: "RED_SELF",
    llmModel: A,
    llmFallbackModels: [D],
    redTeamLlmModel: B,
    redTeamFallbackModels: [C],
    ...overrides
  };
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const APPROVE = { choices: [{ message: { content: JSON.stringify({ verdict: "approve", reason: "Reviewed." }) } }] };

function stubReviewer(respond: (model: string, call: number) => Response): { models: string[] } {
  const seen = { models: [] as string[] };
  vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    const body = parseJsonWith(ReviewerRequestBody, String(init?.body ?? "{}"), "the reviewer request body");
    seen.models.push(body.model ?? "");
    return respond(body.model ?? "", seen.models.length);
  });
  return seen;
}

async function usageRows(userId: string): Promise<Array<Record<string, unknown>>> {
  const { getDb } = await import("../src/lib/db");
  return getDb()
    .prepare(
      "SELECT model, context, status, latency_ms, attempt_index, prompt_tokens, completion_tokens, cost_usd FROM llm_usage WHERE user_id = ? ORDER BY created_at ASC, rowid ASC"
    )
    .all(userId) as Array<Record<string, unknown>>;
}

async function auditsOfKind(userId: string, kind: string): Promise<Array<Record<string, unknown>>> {
  const { getDb } = await import("../src/lib/db");
  const rows = z
    .array(z.object({ payload: z.string() }))
    .parse(getDb().prepare("SELECT payload FROM audit_events WHERE kind = ? AND user_id = ? ORDER BY rowid ASC").all(kind, userId));
  return rows.map((row) => parseJsonWith(AuditPayload, row.payload, `a ${kind} audit payload`));
}

describe("D17: today's production shape (two Single Model seats with named fallback lists)", () => {
  it("a run where nothing fails reviews exactly as before: one call to Red's primary, no skip, no hold", async () => {
    const userId = await openRouterUser();
    const { setPolicy } = await import("../src/lib/db");
    const { debateProposal } = await import("../src/lib/red-team");
    const policy = productionPolicy();
    setPolicy(policy, userId);
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));
    const runId = `run-${randomUUID()}`;

    const result = await debateProposal(buyProposal({ proposedByModel: A }), undefined, userId, policy, {
      runId,
      selection: { mode: "single" }
    });

    expect(result.available).toBe(true);
    expect(result.verdict).toBe("approve");
    expect(result.model).toBe(B);
    expect(seen.models).toEqual([wire(B)]);
    expect(result.selection).toEqual({ mode: "single", attempt: 1, effort: result.selection?.effort });
    expect(result.selection?.ownerExplicitSameModel).toBeUndefined();
    expect(await auditsOfKind(userId, "red_team_self_review_skipped")).toEqual([]);
    expect(await auditsOfKind(userId, "red_team_llm_failover")).toEqual([]);
    const rows = await usageRows(userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ context: "red-team", status: "success", attempt_index: 1 });
  });

  // CHANGED EXPECTATION (owner, Dec 2, 2026: "never silently ignore anything for every single part
  // of the app, I hate it when things are silently ignored."): was "..., one call, no skip receipt"
  // (red-review-v4 kept a skipped fallback of a review its primary answered as a console warning).
  // The review still makes one call to Red's primary; the skip is now on the audit and the receipt.
  it("a Red fallback list that names Green's model changes no call when nothing fails, and the skip is recorded", async () => {
    const userId = await openRouterUser();
    const { setPolicy } = await import("../src/lib/db");
    const { debateProposal } = await import("../src/lib/red-team");
    // A common mirror setup: Red's named fallback is Green's own model.
    const policy = productionPolicy({ redTeamFallbackModels: [A, C] });
    setPolicy(policy, userId);
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));
    const runId = `run-${randomUUID()}`;

    const result = await debateProposal(buyProposal({ proposedByModel: A }), undefined, userId, policy, {
      runId,
      selection: { mode: "single" }
    });

    expect(result.available).toBe(true);
    expect(result.model).toBe(B);
    expect(seen.models).toEqual([wire(B)]);
    expect(result.selection?.attempt).toBe(1);
    // Was: no receipt (red-review-v4).  Now the skipped fallback is recorded, saying the review never
    // got past its primary, and the Red receipt lists it with why.
    const skipped = await auditsOfKind(userId, "red_team_self_review_skipped");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({ proposerModel: A, primarySkipped: false, reviewMovedPastPrimary: false, skipped: [A] });
    expect(result.selection?.skippedFallbacks).toEqual([{ model: A, reason: "same model line as the proposer" }]);
    expect(await auditsOfKind(userId, "red_team_llm_failover")).toEqual([]);
    expect((await usageRows(userId)).map((row) => row.status)).toEqual(["success"]);
  });

  it("the same fallback IS recorded as skipped once the review gets past its primary", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const policy = productionPolicy({ redTeamFallbackModels: [A, C] });
    const seen = stubReviewer((model) => (model === wire(B) ? jsonResponse({ error: { message: "Upstream error." } }, 503) : jsonResponse(APPROVE, 200)));

    const result = await debateProposal(buyProposal({ proposedByModel: A }), undefined, userId, policy, {
      runId: `run-${randomUUID()}`,
      selection: { mode: "single" }
    });

    expect(result.available).toBe(true);
    expect(result.model).toBe(C);
    // Green's model was never called as a reviewer.
    expect(seen.models).toEqual([wire(B), wire(C)]);
    const skipped = await auditsOfKind(userId, "red_team_self_review_skipped");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({ proposerModel: A, primarySkipped: false, skipped: [A] });
  });

  it("a Green failover onto Red's primary line is reviewed by Red's fallback on another line (not held)", async () => {
    const userId = await openRouterUser();
    const { setPolicy } = await import("../src/lib/db");
    const { debateProposal } = await import("../src/lib/red-team");
    const policy = productionPolicy();
    setPolicy(policy, userId);
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));

    // Green's primary A failed and its named fallback served — and that fallback is Red's primary.
    const result = await debateProposal(buyProposal({ proposedByModel: B }), undefined, userId, policy, {
      runId: `run-${randomUUID()}`,
      selection: { mode: "single" }
    });

    expect(result.available).toBe(true);
    expect(result.model).toBe(C);
    expect(seen.models).toEqual([wire(C)]);
    const skipped = await auditsOfKind(userId, "red_team_self_review_skipped");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({ step: "red", proposerModel: B, primarySkipped: true, skipped: [wire(B)] });
  });

  it("the matching Red primary is used only as a last resort when no independent reviewer is configured", async () => {
    const userId = await openRouterUser();
    const { setPolicy } = await import("../src/lib/db");
    const { debateProposal } = await import("../src/lib/red-team");
    const { stampRedTeamResult } = await import("../src/lib/finalized-sizing-review");
    const policy = productionPolicy({ redTeamFallbackModels: [] });
    setPolicy(policy, userId);
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));

    const proposal = buyProposal({ proposedByModel: B });
    const result = await debateProposal(proposal, undefined, userId, policy, {
      runId: `run-${randomUUID()}`,
      selection: { mode: "single" }
    });

    expect(result.available).toBe(true);
    expect(result.model).toBe(B);
    expect(seen.models).toEqual([wire(B)]);
    expect(result.selection?.sameModelFallback).toBe(true);
    stampRedTeamResult(proposal, result);
    expect(proposal.modelSelection?.red?.sameModelFallback).toBe(true);
  });
});

describe("D1: explicit pairs and last-resort reviews remain distinct", () => {
  it("two Single Model seats on one model: Red still reviews with it, and the receipt says it was the owner's pick", async () => {
    const userId = await openRouterUser();
    const { setPolicy } = await import("../src/lib/db");
    const { debateProposal } = await import("../src/lib/red-team");
    const { stampRedTeamResult } = await import("../src/lib/finalized-sizing-review");
    const policy = productionPolicy({ llmModel: B, redTeamLlmModel: B, redTeamFallbackModels: [] });
    setPolicy(policy, userId);
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));

    // In a run: the review reads the stored policy itself (no storedSeatPolicy passed).
    const proposal = buyProposal({ proposedByModel: B });
    const result = await debateProposal(proposal, undefined, userId, policy, { runId: `run-${randomUUID()}`, selection: { mode: "single" } });

    expect(result.available).toBe(true);
    expect(seen.models).toEqual([wire(B)]);
    expect(result.selection?.ownerExplicitSameModel).toBe(true);
    stampRedTeamResult(proposal, result);
    expect(proposal.modelSelection?.red?.ownerExplicitSameModel).toBe(true);
    expect(await auditsOfKind(userId, "red_team_self_review_skipped")).toEqual([]);
  });

  it("the stored policy passed by the run decides, not the run-scoped copy it hands over", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));
    // The run drew A for Green from a two-model set; the run-scoped policy shows A on both seats.
    const runScoped = productionPolicy({ llmModel: A, redTeamLlmModel: A, redTeamFallbackModels: [] });

    const drawn = await debateProposal(buyProposal({ proposedByModel: A }), undefined, userId, runScoped, {
      selection: { mode: "single" },
      storedSeatPolicy: { llmModel: "__rotate__", llmRotationModels: [A, B], redTeamLlmModel: A }
    });
    expect(drawn.available).toBe(true);
    expect(drawn.selection?.sameModelFallback).toBe(true);
    expect(drawn.selection?.ownerExplicitSameModel).toBeUndefined();
    expect(seen.models).toEqual([wire(A)]);
    seen.models.length = 0;

    const explicit = await debateProposal(buyProposal({ proposedByModel: A }), undefined, userId, runScoped, {
      selection: { mode: "single" },
      storedSeatPolicy: { llmModel: A, redTeamLlmModel: A }
    });
    expect(explicit.available).toBe(true);
    expect(explicit.selection?.ownerExplicitSameModel).toBe(true);
    expect(seen.models).toEqual([wire(A)]);
  });

  it("without the stored policy, a run reads the stored one: a drawn pairing is never the owner's pick", async () => {
    const userId = await openRouterUser();
    const { setPolicy } = await import("../src/lib/db");
    const { debateProposal } = await import("../src/lib/red-team");
    // Stored: Green on a two-model set, Red fixed on A.
    setPolicy(productionPolicy({ llmModel: "__rotate__", llmRotationModels: [A, B], redTeamLlmModel: A, redTeamFallbackModels: [] }), userId);
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));
    const runScoped = productionPolicy({ llmModel: A, redTeamLlmModel: A, redTeamFallbackModels: [] });

    const result = await debateProposal(buyProposal({ proposedByModel: A }), undefined, userId, runScoped, {
      runId: `run-${randomUUID()}`,
      selection: { mode: "single" }
    });

    expect(result.available).toBe(true);
    expect(result.selection?.ownerExplicitSameModel).toBeUndefined();
    expect(result.selection?.sameModelFallback).toBe(true);
    expect(seen.models).toEqual([wire(A)]);
  });

  it("a run whose Red set had no reviewer holds with the run's own reason, not 'not chosen'", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));
    const message = "The Red Team model set holds no model other than the one that proposed this trade (gpt-6-luna).  The opening is held for your approval.";

    const proposal = buyProposal({ proposedByModel: A });
    const result = await debateProposal(proposal, undefined, userId, productionPolicy({ redTeamLlmModel: "" }), {
      runId: `run-${randomUUID()}`,
      selection: { mode: "set-thin-history", ownerSet: true, unavailable: { reason: "only_proposer", message } }
    });

    expect(result.available).toBe(false);
    expect(result.failureKind).toBe("not_configured");
    expect(result.reason).toBe(message);
    expect(result.selection).toMatchObject({ mode: "set-thin-history", ownerSet: true, unavailable: { reason: "only_proposer", message } });
    expect(seen.models).toEqual([]);
    // The hold's reason survives onto the proposal's Red receipt, where the approval card can read it.
    const { stampRedTeamResult } = await import("../src/lib/finalized-sizing-review");
    stampRedTeamResult(proposal, result);
    expect(proposal.modelSelection?.red?.unavailable).toEqual({ reason: "only_proposer", message });
  });

  it("a run-scoped cheaper pair does not grant permission to use an unconfigured matching reviewer", async () => {
    const userId = await openRouterUser();
    const { setPolicy } = await import("../src/lib/db");
    const { debateProposal } = await import("../src/lib/red-team");
    const { stampRedTeamResult } = await import("../src/lib/finalized-sizing-review");
    // Stored: both seats on Astra (the owner's pick).  Over budget, usage-budget.ts moves the pair
    // down together, so the run hands over Sol on both seats and Green's Sol proposes.
    setPolicy(productionPolicy({ llmModel: "gpt-6-astra", redTeamLlmModel: "gpt-6-astra", llmFallbackModels: [], redTeamFallbackModels: [] }), userId);
    const runScoped = productionPolicy({ llmModel: "gpt-6.1-sol", redTeamLlmModel: "gpt-6.1-sol", llmFallbackModels: [], redTeamFallbackModels: [] });
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));

    // In a run that reads the stored policy itself (red-review-v1: this used to hold every opening).
    const proposal = buyProposal({ proposedByModel: "openai/gpt-6.1-sol" });
    const result = await debateProposal(proposal, undefined, userId, runScoped, { runId: `run-${randomUUID()}`, selection: { mode: "single" } });

    expect(result.available).toBe(false);
    expect(seen.models).toEqual([]);
    expect(result.selection?.ownerExplicitSameModel).toBeUndefined();
    expect(result.selection?.sameModelFallback).toBeUndefined();
    stampRedTeamResult(proposal, result);
    expect(proposal.redTeamVerdict?.available).toBe(false);
  });

  it("a cheaper reviewer on the proposer line is retargeted to an independent model", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const runScoped = productionPolicy({ llmModel: "gpt-6.1-sol", redTeamLlmModel: "gpt-6.1-sol", llmFallbackModels: [], redTeamFallbackModels: [] });
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));

    const result = await debateProposal(buyProposal({ proposedByModel: "gpt-6.1-sol" }), undefined, userId, runScoped, {
      runId: `run-${randomUUID()}`,
      selection: { mode: "single" },
      storedSeatPolicy: { llmModel: "gpt-6-astra", redTeamLlmModel: "gpt-6-astra" },
      redModelBeforeBudgetDowngrade: "gpt-6-astra"
    });

    expect(result.available).toBe(true);
    expect(seen.models).toEqual([wire("gpt-6-luna")]);
    expect(result.selection?.ownerExplicitSameModel).toBeUndefined();
    expect((await auditsOfKind(userId, "usage_budget_enforced")).filter((row) => row.action === "red_downgrade_exception")).toHaveLength(1);
  });

  it("a run-scoped pair the stored policy did not make is still held", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const runScoped = productionPolicy({ llmModel: "gpt-6.1-sol", redTeamLlmModel: "gpt-6.1-sol", redTeamFallbackModels: [] });
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));

    // Stored on two lines: a run-scoped pair is not the owner's pick, however the run got there.
    const result = await debateProposal(buyProposal({ proposedByModel: "gpt-6.1-sol" }), undefined, userId, runScoped, {
      runId: `run-${randomUUID()}`,
      selection: { mode: "single" },
      storedSeatPolicy: { llmModel: "gpt-6-astra", redTeamLlmModel: "claude-fable-latest" }
    });

    expect(result.available).toBe(false);
    expect(seen.models).toEqual([]);
  });

  it("carries the run's receipt (own set, members demoted for failing) onto the Red stamp", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    stubReviewer(() => jsonResponse(APPROVE, 200));
    const result = await debateProposal(buyProposal({ proposedByModel: A }), undefined, userId, productionPolicy({ redTeamFallbackModels: [] }), {
      selection: { mode: "set-random", set: [B, C], ownerSet: true, demotedForFailures: [C], ownerExplicitSameModel: true }
    });
    expect(result.available).toBe(true);
    expect(result.selection).toMatchObject({ mode: "set-random", set: [B, C], ownerSet: true, demotedForFailures: [C], attempt: 1 });
    // The pairing flag is stamped only on a review that actually ran on the proposer's line.
    expect(result.selection?.ownerExplicitSameModel).toBeUndefined();
  });

  it("a different proposer line is a last resort, not part of the explicit pair", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    // Owner paired both seats on A; Green failed over to C, which is also Red's named fallback.
    const policy = productionPolicy({ llmModel: A, redTeamLlmModel: A, redTeamFallbackModels: [C] });
    const seen = stubReviewer(() => jsonResponse({ error: { message: "Upstream error." } }, 503));

    const result = await debateProposal(buyProposal({ proposedByModel: C }), undefined, userId, policy);

    expect(result.available).toBe(false);
    expect(seen.models).toEqual([wire(A), wire(C)]);
    expect(result.selection?.ownerExplicitSameModel).toBeUndefined();
  });

  it("a matching named fallback is last when the run's independent primary fails", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    // Stored pair on A.  This run moved Red's primary to B while Green ended on A (a failover onto
    // the paired line); Red's named fallback is A.  The fallback check does not consult the stored
    // pairing: it can serve only as a last resort.
    const runScoped = productionPolicy({ llmModel: D, redTeamLlmModel: B, redTeamFallbackModels: [A] });
    const seen = stubReviewer(() => jsonResponse({ error: { message: "Upstream error." } }, 503));

    const result = await debateProposal(buyProposal({ proposedByModel: A }), undefined, userId, runScoped, {
      runId: `run-${randomUUID()}`,
      selection: { mode: "single" },
      storedSeatPolicy: { llmModel: A, redTeamLlmModel: A }
    });

    expect(result.available).toBe(false);
    expect(seen.models).toEqual([wire(B), wire(A)]);
    expect(result.selection?.ownerExplicitSameModel).toBeUndefined();
  });
});

describe("D16: a usage-budget downgrade never makes Red review the proposer's line", () => {
  // usage-budget.ts already keeps the PLANNED downgrades off one line, so the collision left for the
  // review is a downgraded Green that failed over onto the downgraded Red model.
  it("retargets Red to the cheapest model on another line of its downgrade chain and records the exception", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));
    // Over budget: Green Astra -> Sol, Red Fable -> Sonnet.  Green's Sol failed and Green failed
    // over to its named fallback Sonnet, which proposed the trade: Red's downgrade is that line.
    const runScoped = productionPolicy({ llmModel: "gpt-6.1-sol", redTeamLlmModel: "claude-sonnet-latest", redTeamFallbackModels: [] });
    const runId = `run-${randomUUID()}`;

    const result = await debateProposal(buyProposal({ proposedByModel: "claude-sonnet-latest" }), undefined, userId, runScoped, {
      runId,
      selection: { mode: "single" },
      storedSeatPolicy: { llmModel: "gpt-6-astra", redTeamLlmModel: "claude-fable-latest" },
      redModelBeforeBudgetDowngrade: "claude-fable-latest"
    });

    expect(result.available).toBe(true);
    expect(seen.models).toEqual([wire("claude-haiku-latest")]);
    const exceptions = (await auditsOfKind(userId, "usage_budget_enforced")).filter((row) => row.action === "red_downgrade_exception");
    expect(exceptions).toHaveLength(1);
    expect(exceptions[0]).toMatchObject({
      runId,
      outcome: "retargeted",
      proposerModel: "claude-sonnet-latest",
      before: { redTeamLlmModel: "claude-fable-latest" },
      downgraded: { redTeamLlmModel: "claude-sonnet-latest" },
      after: { redTeamLlmModel: "claude-haiku-latest" }
    });
    // ST-4692 repair (F5/S9): the exception is on this trade's Red receipt too, so its card says
    // why the reviewer is not the cheaper model the run summary names.
    expect(result.selection?.skippedFallbacks).toContainEqual({
      model: "claude-sonnet-latest",
      reason: "budget downgrade not used: same model line as the proposer"
    });
  });

  it("with no cheaper model on another line, Red is not downgraded for this review and the exception is recorded", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));
    // Over budget: Green Opus -> Sonnet, Red Terra -> Luna (the bottom of the OpenAI chain).
    // Green's Sonnet failed and Green failed over to Luna, which proposed the trade.  The seats are
    // on two lines in the stored policy, so this is not an owner pair.  (Changed in the second
    // pass: this case used a stored Terra/Terra pair, which usage-budget.ts moves down together and
    // D1 lets review on the run's line; see "an owner pair the budget moved down together".)
    const runScoped = productionPolicy({ llmModel: "claude-sonnet-latest", redTeamLlmModel: A, redTeamFallbackModels: [] });

    const result = await debateProposal(buyProposal({ proposedByModel: A }), undefined, userId, runScoped, {
      selection: { mode: "single" },
      storedSeatPolicy: { llmModel: "claude-opus-latest", redTeamLlmModel: "gpt-6.1-terra" },
      redModelBeforeBudgetDowngrade: "gpt-6.1-terra"
    });

    expect(result.available).toBe(true);
    expect(seen.models).toEqual([wire("gpt-6.1-terra")]);
    const exceptions = (await auditsOfKind(userId, "usage_budget_enforced")).filter((row) => row.action === "red_downgrade_exception");
    expect(exceptions).toHaveLength(1);
    expect(exceptions[0]).toMatchObject({ outcome: "not_downgraded", after: { redTeamLlmModel: "gpt-6.1-terra" } });
    // ST-4692 repair (F5/S9): on the receipt too.
    expect(result.selection?.skippedFallbacks?.some((note) => note.reason === "budget downgrade not used: same model line as the proposer")).toBe(true);
  });

  it("a downgrade that did not land on the proposer's line is left alone", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));
    const runScoped = productionPolicy({ llmModel: "claude-opus-latest", redTeamLlmModel: "claude-sonnet-latest", redTeamFallbackModels: [] });

    const result = await debateProposal(buyProposal({ proposedByModel: "claude-opus-latest" }), undefined, userId, runScoped, {
      selection: { mode: "single" },
      storedSeatPolicy: { llmModel: "claude-opus-latest", redTeamLlmModel: "claude-fable-latest" },
      redModelBeforeBudgetDowngrade: "claude-fable-latest"
    });

    expect(result.available).toBe(true);
    expect(seen.models).toEqual([wire("claude-sonnet-latest")]);
    expect((await auditsOfKind(userId, "usage_budget_enforced")).filter((row) => row.action === "red_downgrade_exception")).toEqual([]);
  });
});

describe("finding sets-runtime-9: a re-review does not start with the reviewer whose review failed", () => {
  function rotatingRed(overrides: Partial<TradingPolicy> = {}): TradingPolicy {
    return productionPolicy({ redTeamLlmModel: "__rotate__", redTeamRotationModels: [B, C], redTeamFallbackModels: [], ...overrides });
  }

  it("a manual retry after an unavailable review starts with another member", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));
    for (let i = 0; i < 6; i++) {
      const result = await debateProposal(
        buyProposal({
          proposedByModel: A,
          reviewedByModel: C,
          redTeamVerdict: { available: false, rejected: false, reason: "Red Team review errored out.", model: C, failureKind: "timeout" }
        }),
        undefined,
        userId,
        rotatingRed()
      );
      expect(result.model).toBe(B);
    }
    expect(seen.models).toEqual(Array.from({ length: 6 }, () => wire(B)));
  });

  it("the failed reviewer stays in the chain, last", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const seen = stubReviewer((_model, call) => (call === 1 ? jsonResponse({ error: { message: "Upstream error." } }, 503) : jsonResponse(APPROVE, 200)));
    const result = await debateProposal(
      buyProposal({ proposedByModel: A, reviewedByModel: C, redTeamVerdict: { available: false, rejected: false, reason: "timed out", failureKind: "timeout" } }),
      undefined,
      userId,
      rotatingRed()
    );
    expect(result.available).toBe(true);
    expect(seen.models).toEqual([wire(B), wire(C)]);
  });

  it("the approval-time final-size copy of an unavailable review does not prefer that reviewer either", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const { priorReviewerForFinalSizeReview, priorUnavailableReviewerForFinalSizeReview, proposalForFinalSizeRedReview } = await import(
      "../src/lib/finalized-sizing-review"
    );
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));
    const held = buyProposal({
      proposedByModel: A,
      reviewedByModel: C,
      redTeamVerdict: { available: false, rejected: false, reason: "timed out", model: C, failureKind: "timeout" }
    });
    const copy = proposalForFinalSizeRedReview(held);
    expect(priorReviewerForFinalSizeReview(copy)).toBeUndefined();
    expect(priorUnavailableReviewerForFinalSizeReview(copy)).toBe(C);

    for (let i = 0; i < 4; i++) {
      const result = await debateProposal(proposalForFinalSizeRedReview(held), undefined, userId, rotatingRed());
      expect(result.model).toBe(B);
    }
    expect(seen.models).toEqual(Array.from({ length: 4 }, () => wire(B)));
    // A review that RAN is still preferred, as before.
    const reviewed = proposalForFinalSizeRedReview(buyProposal({ proposedByModel: A, reviewedByModel: C, redTeamVerdict: { available: true, rejected: false, verdict: "approve", reason: "ok", model: C } }));
    expect(priorReviewerForFinalSizeReview(reviewed)).toBe(C);
    expect(priorUnavailableReviewerForFinalSizeReview(reviewed)).toBeUndefined();
  });
});

describe("D8: usage rows are judged after the reply, and timed by the review itself", () => {
  it("an HTTP-200 reply with no usable verdict is an error row that keeps its tokens and cost", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const empty = { choices: [{ message: { content: "" } }], usage: { prompt_tokens: 120, completion_tokens: 4, total_tokens: 124, cost: 0.0021 } };
    stubReviewer((_model, call) => (call === 1 ? jsonResponse(empty, 200) : jsonResponse(APPROVE, 200)));

    const result = await debateProposal(buyProposal({ proposedByModel: A }), undefined, userId, productionPolicy());

    expect(result.available).toBe(true);
    const rows = await usageRows(userId);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ model: wire(B), status: "error", attempt_index: 1, prompt_tokens: 120, completion_tokens: 4, cost_usd: 0.0021 });
    expect(typeof rows[0]!.latency_ms).toBe("number");
    expect(rows[1]).toMatchObject({ model: wire(C), status: "success", attempt_index: 2 });
  });

  it("every content failure is an error row, and a non-JSON 200 body still gets one", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const replies = [
      new Response("<html>bad gateway</html>", { status: 200, headers: { "content-type": "text/html" } }),
      jsonResponse({ choices: [{ message: { content: "not json at all" } }] }, 200),
      jsonResponse({ choices: [{ message: { content: JSON.stringify({ verdict: "maybe", reason: "?" }) } }] }, 200)
    ];
    stubReviewer((_model, call) => replies[call - 1] ?? jsonResponse(APPROVE, 200));

    const result = await debateProposal(
      buyProposal({ proposedByModel: "x-ai/grok-latest" }),
      undefined,
      userId,
      productionPolicy({ redTeamLlmModel: A, redTeamFallbackModels: [B, C] })
    );

    expect(result.available).toBe(false);
    const rows = await usageRows(userId);
    expect(rows.map((row) => row.status)).toEqual(["error", "error", "error"]);
    expect(rows[0]).toMatchObject({ model: wire(A), prompt_tokens: null, cost_usd: null });
  });

  it("latency includes reading the body, with no observability wrapper in play", async () => {
    const userId = await openRouterUser();
    // No Sentry: the GenAI span wrapper (which happens to read the body) is out of the way.
    vi.stubEnv("SENTRY_DSN", "");
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", "");
    const { debateProposal } = await import("../src/lib/red-team");
    const encoder = new TextEncoder();
    vi.stubGlobal("fetch", async () => {
      // Headers arrive at once; the body arrives 150 ms later.
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          setTimeout(() => {
            controller.enqueue(encoder.encode(JSON.stringify(APPROVE)));
            controller.close();
          }, 150);
        }
      });
      return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
    });

    const result = await debateProposal(buyProposal({ proposedByModel: A }), undefined, userId, productionPolicy());

    expect(result.available).toBe(true);
    const rows = await usageRows(userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.latency_ms as number).toBeGreaterThanOrEqual(140);
    // The transport's own duration (kept on the latency audit) ends at the headers here, which is
    // what the usage row used to copy.
    const latencyAudits = (await auditsOfKind(userId, "llm_call_latency")).filter((row) => row.step === "red");
    expect(latencyAudits).toHaveLength(1);
    expect(latencyAudits[0]!.durationMs as number).toBeLessThan(120);
  });
});

describe("D5: Red attempts feed the member failure streak", () => {
  it("counts one failure per failed attempt and clears it on an answer", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const { rotationMemberFailureStreak } = await import("../src/lib/model-rotation-failure-streak");
    const streak = (model: string): number => rotationMemberFailureStreak({ userId, seat: "red", model });
    let primaryFails = true;
    stubReviewer((model) => {
      if (model === wire(B) && primaryFails) return jsonResponse({ error: { message: "Upstream error." } }, 503);
      if (model === wire(C)) return jsonResponse({ choices: [{ message: { content: "" } }] }, 200);
      return jsonResponse(APPROVE, 200);
    });
    const policy = productionPolicy({ redTeamFallbackModels: [C, D] });

    await debateProposal(buyProposal({ proposedByModel: A }), undefined, userId, policy);
    expect(streak(B)).toBe(1);
    expect(streak(C)).toBe(1);
    expect(streak(D)).toBe(0);
    await debateProposal(buyProposal({ proposedByModel: A }), undefined, userId, policy);
    expect(streak(B)).toBe(2);
    expect(streak(C)).toBe(2);

    primaryFails = false;
    await debateProposal(buyProposal({ proposedByModel: A }), undefined, userId, policy);
    expect(streak(B)).toBe(0);
    // The seat is red only: Green's streak for the same model is untouched.
    expect(rotationMemberFailureStreak({ userId, seat: "green", model: C })).toBe(0);
  });

  it("a transport error is one failure, not two", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const { rotationMemberFailureStreak } = await import("../src/lib/model-rotation-failure-streak");
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed");
    });
    const result = await debateProposal(buyProposal({ proposedByModel: A }), undefined, userId, productionPolicy({ redTeamFallbackModels: [] }));
    expect(result.available).toBe(false);
    expect(rotationMemberFailureStreak({ userId, seat: "red", model: B })).toBe(1);
  });
});

describe("finding decision-memory-4: the analog block survives persistence whole", () => {
  const header =
    "CLOSEST HISTORICAL ANALOGS (episodic memory, advisory; as of 2026-11-30; top-analog similarity 0.81). Each card says what happened to the idea (action) and how it turned out (outcome); a counterfactual outcome is what an idea that was NOT traded would have returned. Entries labeled COUNTEREXAMPLE had the OPPOSITE outcome sign from most analogs shown — weigh them as dissent, not noise.";

  function card(index: number, counter = false): string {
    const lines = [
      `AAPL buy | return_pct ${index}.5 | holding_days 3 | regime Neutral`,
      "action: traded at full size",
      `outcome: realized ${index}.5% over 3 days`,
      "critic: approve — momentum confirmed by breadth",
      "models: GPT Luna proposed; Gemini Hydrogen reviewed",
      `situation: ${"Technology; momentum 0.8; curve flat; ".repeat(6)}`,
      `rationale: card-${index} ${"x".repeat(520)}`
    ];
    const body = lines.join("\n");
    return counter ? `[COUNTEREXAMPLE — opposite realized sign]\n${body}` : body;
  }

  it("a full eight-card block of today's size is persisted byte for byte", async () => {
    const { compactAdversaryContextForPersistence } = await import("../src/lib/red-team");
    const { ANALOG_BLOCK_MAX_CHARS } = await import("../src/lib/experience-memory");
    const block = [header, ...Array.from({ length: 7 }, (_, i) => card(i)), card(7, true)].join("\n\n");
    expect(block.length).toBeGreaterThan(8_000);
    expect(block.length).toBeLessThanOrEqual(ANALOG_BLOCK_MAX_CHARS);

    const persisted = compactAdversaryContextForPersistence({ closestHistoricalAnalogs: block, learnedContext: "y".repeat(5_000) });

    expect(persisted?.closestHistoricalAnalogs).toBe(block);
    // Every other string keeps the generic clamp.
    expect(persisted?.learnedContext).toHaveLength(3_000);
    // The stored row is read back through the persisted-context parser (manual retry and the
    // approval-time re-review): the block comes back whole, not re-clamped.
    const { parsePersistedAdversaryContext } = await import("../src/lib/red-team");
    const reread = parsePersistedAdversaryContext(JSON.parse(JSON.stringify(persisted)));
    expect(reread?.closestHistoricalAnalogs).toBe(block);
  });

  it("a longer block is cut between cards, keeps its COUNTEREXAMPLE card and says how many were left out", async () => {
    const { compactAdversaryContextForPersistence, PERSISTED_ANALOG_BLOCK_MAX_CHARS } = await import("../src/lib/red-team");
    const cards = [...Array.from({ length: 11 }, (_, i) => card(i)), card(11, true)];
    const block = [header, ...cards].join("\n\n");
    expect(block.length).toBeGreaterThan(PERSISTED_ANALOG_BLOCK_MAX_CHARS);

    const persisted = compactAdversaryContextForPersistence({ closestHistoricalAnalogs: block })?.closestHistoricalAnalogs ?? "";

    expect(persisted.length).toBeLessThanOrEqual(PERSISTED_ANALOG_BLOCK_MAX_CHARS);
    const segments = persisted.split("\n\n");
    expect(segments[0]).toBe(header);
    const note = segments[segments.length - 1]!;
    const kept = segments.slice(1, -1);
    // Never cut inside a card: every kept segment is one whole original card.
    for (const segment of kept) expect(cards).toContain(segment);
    expect(kept[kept.length - 1]).toBe(cards[11]);
    expect(note).toBe(`(${cards.length - kept.length} more analogs not kept for re-review)`);
    expect(kept.length).toBeGreaterThanOrEqual(8);
  });
});

describe("provider-selected Red model", () => {
  const router = "openrouter/openrouter/auto";

  it("records the routed same-model call without accepting its verdict, then uses the different reviewer", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const policy = productionPolicy({ redTeamLlmModel: router, redTeamFallbackModels: [B] });
    const seen = stubReviewer((_model, call) => jsonResponse(call === 1
      ? { ...APPROVE, model: wire(A), usage: { prompt_tokens: 12, completion_tokens: 6, cost: 0.05 } }
      : { ...APPROVE, model: wire(B) }, 200));

    const result = await debateProposal(buyProposal({ proposedByModel: A }), undefined, userId, policy);
    expect(seen.models).toEqual(["openrouter/auto", wire(B)]);
    expect(result).toMatchObject({ available: true, verdict: "approve", model: B });
    expect(await usageRows(userId)).toMatchObject([{ status: "error", prompt_tokens: 12, completion_tokens: 6, cost_usd: 0.05 }, { status: "success" }]);
    expect(await auditsOfKind(userId, "red_team_response_not_independent")).toMatchObject([{ reason: "same_model_line", reportedModel: wire(A) }]);
  });

  it("holds if the router reports no concrete reviewer and there is no fallback", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const policy = productionPolicy({ redTeamLlmModel: router, redTeamFallbackModels: [] });
    const seen = stubReviewer(() => jsonResponse({ ...APPROVE, model: "openrouter/auto" }, 200));

    const result = await debateProposal(buyProposal({ proposedByModel: A }), undefined, userId, policy);
    expect(seen.models).toEqual(["openrouter/auto"]);
    expect(result.available).toBe(false);
    expect(result.reason).toMatch(/did not identify/);
    expect(result.verdict).toBeUndefined();
  });

  it("does not call Red when Green only has an opaque router stamp", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));

    const result = await debateProposal(buyProposal({ proposedByModel: router }), undefined, userId, productionPolicy());
    expect(seen.models).toEqual([]);
    expect(result.available).toBe(false);
    expect(result.reason).toMatch(/Green Team router did not identify/);
  });
});

describe("same-model last resort", () => {
  it("does not fall back to Green when the attempt cap left an independent reviewer untried", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const { IN_SET_FAILOVER_LIMIT_REASON } = await import("../src/lib/model-rotation");
    const seen = stubReviewer((model) => model === wire(B)
      ? jsonResponse({ error: { message: "Service unavailable" } }, 503)
      : jsonResponse(APPROVE, 200));
    const result = await debateProposal(buyProposal({ proposedByModel: A }), undefined, userId,
      productionPolicy({ llmModel: A, redTeamLlmModel: B, redTeamFallbackModels: [A] }), {
        storedSeatPolicy: { llmModel: A, redTeamLlmModel: B },
        storedRedFallbackModels: [A],
        selection: { mode: "set-random", unservableMembers: [{ model: D, reason: IN_SET_FAILOVER_LIMIT_REASON }] }
      });
    expect(seen.models).toEqual([wire(B)]);
    expect(result.available).toBe(false);
    expect(result.selection?.sameModelFallback).toBeUndefined();
    expect(result.selection?.unservableMembers).toContainEqual({ model: D, reason: IN_SET_FAILOVER_LIMIT_REASON });
  });

  it("prefers an independent fallback to an incidental matching primary", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));
    const result = await debateProposal(buyProposal({ proposedByModel: A }), undefined, userId,
      productionPolicy({ llmModel: D, redTeamLlmModel: A, redTeamFallbackModels: [B] }));
    expect(seen.models).toEqual([wire(B)]);
    expect(result.available).toBe(true);
    expect(result.selection?.sameModelFallback).toBeUndefined();
  });

  it("tries the matching configured fallback only after an eligible independent attempt fails", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const { stampRedTeamResult } = await import("../src/lib/finalized-sizing-review");
    const proposal = buyProposal({ proposedByModel: A });
    const seen = stubReviewer((model) => model === wire(B)
      ? jsonResponse({ error: { message: "Service unavailable" } }, 503)
      : jsonResponse(APPROVE, 200));
    const result = await debateProposal(proposal, undefined, userId,
      productionPolicy({ redTeamLlmModel: B, redTeamFallbackModels: [A] }));
    expect(seen.models).toEqual([wire(B), wire(A)]);
    expect(result.available).toBe(true);
    expect(result.selection).toMatchObject({ sameModelFallback: true });
    expect(result.selection?.ownerExplicitSameModel).toBeUndefined();
    stampRedTeamResult(proposal, result);
    expect(proposal.modelSelection?.red?.sameModelFallback).toBe(true);
    const { seatModelNoteLines } = await import("../src/lib/model-note-lines");
    expect(seatModelNoteLines(proposal.modelSelection?.red)).toContain(
      "Red used the Green model as a last resort because no independent reviewer could run."
    );
    stampRedTeamResult(proposal, { ...result, selection: { mode: "single", ownerExplicitSameModel: true } });
    expect(proposal.modelSelection?.red?.sameModelFallback).toBeUndefined();
    expect(seatModelNoteLines(proposal.modelSelection?.red)).not.toContain(
      "Red used the Green model as a last resort because no independent reviewer could run."
    );
  });

  it("recovers a matching configured Red member after rotation reported no independent reviewer", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));
    const result = await debateProposal(buyProposal({ proposedByModel: A }), undefined, userId,
      productionPolicy({ redTeamLlmModel: "", redTeamFallbackModels: [] }), {
        storedSeatPolicy: { llmModel: "__rotate__", redTeamLlmModel: "__rotate__", redTeamRotationModels: [A] },
        storedRedFallbackModels: [],
        redEligibleForReview: [A],
        selection: { mode: "set-random", unavailable: { reason: "only_proposer", message: "No independent reviewer." } }
      });
    expect(seen.models).toEqual([wire(A)]);
    expect(result.available).toBe(true);
    expect(result.selection).toMatchObject({ sameModelFallback: true });
    expect(result.selection?.unavailable).toBeUndefined();
  });

  it("does not borrow the proposer when no Red model is configured", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));
    const result = await debateProposal(buyProposal({ proposedByModel: A }), undefined, userId,
      productionPolicy({ redTeamLlmModel: "", redTeamFallbackModels: [] }));
    expect(seen.models).toEqual([]);
    expect(result.available).toBe(false);
  });
});

it("returns to the configured independent Red model when the actual Green reviewer changed after selection", async () => {
  const userId = await openRouterUser();
  const { debateProposal } = await import("../src/lib/red-team");
  const seen = stubReviewer(() => jsonResponse(APPROVE, 200));
  const result = await debateProposal(buyProposal({ proposedByModel: B }), undefined, userId,
    productionPolicy({ llmModel: A, redTeamLlmModel: "", redTeamFallbackModels: [] }), {
      storedSeatPolicy: { llmModel: "__rotate__", llmRotationModels: [A, B], redTeamLlmModel: "__rotate__", redTeamRotationModels: [A, B] },
      storedRedFallbackModels: [],
      selection: { mode: "set-random", unavailable: { reason: "only_proposer", message: "Red was initially left without an independent choice." } }
    });
  expect(seen.models).toEqual([wire(A)]);
  expect(result.available).toBe(true);
  expect(result.selection?.sameModelFallback).toBeUndefined();
});
