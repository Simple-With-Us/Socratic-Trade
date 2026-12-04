/**
 * ST-4692: the Red Team seat on a MODEL SET.
 *
 * - The Red sentinel guard.  A strategy run resolves "__rotate__" before it calls debateProposal,
 *   but the manual Red retry and the approval-time final-size re-review hand over the STORED
 *   policy.  The literal sentinel used to be sent to the provider as a model id, so those reviews
 *   always came back unavailable.  debateProposal now resolves it: the reviewer already on the
 *   proposal when eligible, else a draw from the Red set that is never the proposer.
 * - In-set failover: with an owner set the chain is the other members of the set first, then
 *   (owner ruling 7, Dec 2, 2026) the seat's named fallback list, minus a reviewer on the
 *   proposer's line (skipped with a recorded reason), and nothing else.
 * - Records: every Red hop writes a `red_team_llm_failover` audit, the usage row carries the run,
 *   seat, selection mode, attempt and latency, and the result carries the selection receipt that
 *   stampRedTeamResult writes to `proposal.modelSelection.red`.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_POLICY } from "../src/lib/defaults";
import { openRouterSlugFor } from "../src/lib/llm-model-catalog";
import type { TradeProposal, TradingPolicy } from "../src/lib/types";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

vi.mock("../src/lib/approval-quote-scan", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/approval-quote-scan")>();
  return {
    ...actual,
    loadApprovalQuoteScan: async () =>
      actual.buildApprovalQuoteScan(
        { T: { symbol: "T", price: 25.1, bid: 25.09, ask: 25.11, provider: "test-scan", asOf: new Date().toISOString() } },
        []
      )
  };
});

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-red-set-failover-${randomUUID()}.db`)}`;
});

async function clearCooldowns(): Promise<void> {
  const { clearOpenRouterModelCooldowns } = await import("../src/lib/model-rotation");
  const { resetLlmProviderCooldownsForTests } = await import("../src/lib/llm-provider-cooldown");
  // Red attempts now feed the in-process member failure streak (lead decision D5), which the set
  // draw reads: forget it between tests so one test's failures never weight another's draw.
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

// Four catalog models, all served through OpenRouter for a user holding an OpenRouter key.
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
  const userId = `red-set-${randomUUID()}`;
  const { upsertUserApiKey } = await import("../src/lib/db");
  upsertUserApiKey(userId, "openrouter", "sk-test-openrouter", "test");
  return userId;
}

function rotatingRedPolicy(overrides: Partial<TradingPolicy> = {}): TradingPolicy {
  return {
    ...DEFAULT_POLICY,
    accountNumber: "RED_SET",
    llmModel: A,
    redTeamLlmModel: "__rotate__",
    redTeamRotationModels: [A, B, C],
    ...overrides
  };
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const APPROVE = { choices: [{ message: { content: JSON.stringify({ verdict: "approve", reason: "Reviewed by a set member." }) } }] };

/** Stub fetch with a per-call responder; returns the list of models requested, and the bodies. */
function stubReviewer(respond: (model: string, call: number) => Response): { models: string[]; bodies: string[] } {
  const seen = { models: [] as string[], bodies: [] as string[] };
  vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    const raw = String(init?.body ?? "{}");
    const body = JSON.parse(raw) as { model?: string };
    seen.models.push(body.model ?? "");
    seen.bodies.push(raw);
    return respond(body.model ?? "", seen.models.length);
  });
  return seen;
}

async function usageRows(userId: string): Promise<Array<Record<string, unknown>>> {
  const { getDb } = await import("../src/lib/db");
  return getDb()
    .prepare(
      "SELECT model, context, run_id, seat, selection_mode, attempt_index, latency_ms, status, reasoning_effort FROM llm_usage WHERE user_id = ? ORDER BY created_at ASC, rowid ASC"
    )
    .all(userId) as Array<Record<string, unknown>>;
}

async function auditsOfKind(userId: string, kind: string): Promise<Array<Record<string, unknown>>> {
  const { getDb } = await import("../src/lib/db");
  const rows: unknown[] = getDb()
    .prepare("SELECT payload FROM audit_events WHERE kind = ? AND user_id = ? ORDER BY rowid ASC")
    .all(kind, userId);
  return rows.map(auditPayload);
}

/** One audit row's payload, checked rather than cast: a row without a JSON object payload fails the test. */
function auditPayload(row: unknown): Record<string, unknown> {
  if (!row || typeof row !== "object" || !("payload" in row) || typeof row.payload !== "string") throw new Error("audit row has no payload text");
  const parsed: unknown = JSON.parse(row.payload);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("audit payload is not a JSON object");
  return Object.fromEntries(Object.entries(parsed));
}

describe("debateProposal: a stored rotating Red seat (the sentinel guard)", () => {
  it("never sends the sentinel: draws from the Red set, never the proposer, and records the join", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));
    const runId = `run-${randomUUID()}`;

    const result = await debateProposal(buyProposal({ proposedByModel: A }), undefined, userId, rotatingRedPolicy(), { runId });

    expect(result.available).toBe(true);
    expect(result.verdict).toBe("approve");
    expect(seen.models).toHaveLength(1);
    // A real set member that is NOT the proposer, and never the literal sentinel.
    expect([wire(B), wire(C)]).toContain(seen.models[0]);
    for (const body of seen.bodies) expect(body).not.toContain("__rotate__");
    expect([B, C]).toContain(result.model);
    // The selection receipt: drawn from the set (unset mode = thin-history), minus the proposer.
    expect(result.selection).toMatchObject({ mode: "set-thin-history", set: [B, C], attempt: 1 });
    expect(result.selection?.failoverFrom).toBeUndefined();
    // The usage row joins to the run and the seat, and carries the wall clock of the call.
    const rows = await usageRows(userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ context: "red-team", run_id: runId, seat: "red", selection_mode: "set-thin-history", attempt_index: 1, status: "success" });
    expect(typeof rows[0]!.latency_ms).toBe("number");
    expect(rows[0]!.latency_ms as number).toBeGreaterThanOrEqual(0);
    // The Red latency audit carries the run id too (it used to carry none).
    const latency = (await auditsOfKind(userId, "llm_call_latency")).filter((row) => row.step === "red");
    expect(latency).toHaveLength(1);
    expect(latency[0]).toMatchObject({ runId, ok: true });
    // No hop, no failover audit.
    expect(await auditsOfKind(userId, "red_team_llm_failover")).toEqual([]);
  });

  it("prefers the reviewer already on the proposal when it is still eligible", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));
    // Six reviews: by chance alone the draw would land on C every time once in 64.
    for (let i = 0; i < 6; i++) {
      const result = await debateProposal(buyProposal({ proposedByModel: A, reviewedByModel: C }), undefined, userId, rotatingRedPolicy());
      expect(result.model).toBe(C);
    }
    expect(seen.models).toEqual(Array.from({ length: 6 }, () => wire(C)));
  });

  it("prefers an independent member and labels the last resort when only the proposer remains", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));
    // The prior reviewer IS the proposer (the in-run one-model edge): another member reviews.
    const other = await debateProposal(
      buyProposal({ proposedByModel: A, reviewedByModel: A }),
      undefined,
      userId,
      rotatingRedPolicy({ redTeamRotationModels: [A, B] })
    );
    expect(other.available).toBe(true);
    expect(other.model).toBe(B);
    expect(seen.models).toEqual([wire(B)]);
    // A rotating choice is not an explicit fixed pair, even when only one item remains.
    const paired = await debateProposal(buyProposal({ proposedByModel: A }), undefined, userId, rotatingRedPolicy({ redTeamRotationModels: [A] }));
    expect(paired.available).toBe(true);
    expect(paired.model).toBe(A);
    expect(paired.selection?.ownerExplicitSameModel).toBeUndefined();
    expect(paired.selection?.sameModelFallback).toBe(true);
    const overlapping = await debateProposal(
      buyProposal({ proposedByModel: A }),
      undefined,
      userId,
      rotatingRedPolicy({ llmModel: "__rotate__", llmRotationModels: [A, B], redTeamRotationModels: [A] })
    );
    expect(overlapping.available).toBe(true);
    expect(overlapping.selection?.sameModelFallback).toBe(true);
    expect(overlapping.selection?.ownerExplicitSameModel).toBeUndefined();
    expect(seen.models).toEqual([wire(B), wire(A), wire(A)]);
  });

  it("fails over INSIDE the set, ignores the named fallback list, and audits the hop", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const seen = stubReviewer((_model, call) =>
      call === 1 ? jsonResponse({ error: { message: "Your OpenRouter key doesn't have access to this model or region." } }, 403) : jsonResponse(APPROVE, 200)
    );
    const runId = `run-${randomUUID()}`;

    const result = await debateProposal(
      buyProposal(),
      undefined,
      userId,
      // D is a NAMED fallback outside the set: it must never be called while the set serves.
      rotatingRedPolicy({ llmModel: D, redTeamFallbackModels: [D] }),
      { runId }
    );

    expect(result.available).toBe(true);
    expect(seen.models).toHaveLength(2);
    const setWires = [wire(A), wire(B), wire(C)];
    expect(setWires).toContain(seen.models[0]);
    expect(setWires).toContain(seen.models[1]);
    expect(seen.models[1]).not.toBe(seen.models[0]);
    expect(seen.models).not.toContain(wire(D));
    // One durable row per hop, mirroring Green's strategy_llm_failover payload.
    const hops = await auditsOfKind(userId, "red_team_llm_failover");
    // ST-4692 addendum W1: an HTTP hop also carries the provider's own text.
    expect(hops).toEqual([
      {
        runId,
        step: "red",
        fromModel: seen.models[0],
        fromProvider: "openrouter",
        httpStatus: 403,
        providerDetail: expect.stringContaining("doesn't have access to this model or region"),
        toModel: seen.models[1],
        toProvider: "openrouter"
      }
    ]);
    // The receipt names the attempt that served and the model that handed off to it.
    expect(result.selection).toMatchObject({ mode: "set-thin-history", set: [A, B, C], attempt: 2 });
    expect([A, B, C]).toContain(result.selection?.failoverFrom);
    expect(result.selection?.failoverFrom).not.toBe(result.model);
    // Only the call that returned a body is in the ledger, as attempt 2 of the chain.
    const rows = await usageRows(userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ run_id: runId, seat: "red", selection_mode: "set-thin-history", attempt_index: 2 });
  });

  it("audits a content failover with its reason, and stays unavailable when the whole set fails", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const empty = { choices: [{ message: { content: "" } }] };
    const seen = stubReviewer(() => jsonResponse(empty, 200));

    // ST-4692 merge repair (owner ruling 7, Dec 2, 2026): the named list [D] now follows the set,
    // so the fixture says who proposed the trade (D, Green's model, as every real proposal records
    // it).  Ruling 7 keeps D1 for Red: "a named fallback on the proposer's model line is skipped,
    // with a visible note and a recorded reason (never silent)".  The call pattern below is
    // unchanged; the skip is now asserted as recorded.
    const result = await debateProposal(
      buyProposal({ proposedByModel: D }),
      undefined,
      userId,
      rotatingRedPolicy({ llmModel: D, redTeamFallbackModels: [D] })
    );

    // No attempt produced a verdict; the named same-model last resort was last.
    expect(result.available).toBe(false);
    expect(result.failureKind).toBe("malformed_response");
    expect(seen.models).toHaveLength(4);
    expect(seen.models.slice(0, 3).sort()).toEqual([wire(A), wire(B), wire(C)].sort());
    expect(seen.models.at(-1)).toBe(wire(D));
    const hops = await auditsOfKind(userId, "red_team_llm_failover");
    expect(hops).toHaveLength(3);
    for (const hop of hops) expect(hop).toMatchObject({ step: "red", reason: "empty_response", fromProvider: "openrouter", toProvider: "openrouter" });
    expect(hops[0]!.fromModel).toBe(seen.models[0]);
    expect(hops[0]!.toModel).toBe(seen.models[1]);
    expect(hops[1]!.toModel).toBe(seen.models[2]);
    expect(result.selection).toMatchObject({ mode: "set-thin-history", attempt: 4, sameModelFallback: true });
    // Lead decision D8: each billed empty reply keeps its row, as a failed call (status "error").
    const rows = await usageRows(userId);
    expect(rows.map((row) => row.status)).toEqual(["error", "error", "error", "error"]);
    expect(rows.map((row) => row.attempt_index)).toEqual([1, 2, 3, 4]);
  });

  it("random mode is recorded as set-random", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    stubReviewer(() => jsonResponse(APPROVE, 200));
    const result = await debateProposal(buyProposal({ proposedByModel: A }), undefined, userId, rotatingRedPolicy({ redTeamRotationMode: "random" }));
    expect(result.selection?.mode).toBe("set-random");
    expect((await usageRows(userId))[0]).toMatchObject({ selection_mode: "set-random" });
  });

  // ST-4692 lead decision D2 changed this case: it used to pin "a set with no eligible member draws
  // from the whole pool and keeps the owner's named fallback list".  A non-empty stored set is now
  // the seat's only pool.
  // CHANGED EXPECTATION (owner ruling 7, Dec 2, 2026: "If no chosen model can run at all (no key,
  // no route), the chain starts at the named fallbacks"): was "unavailable: no whole-pool draw and
  // no named fallback", with no reviewer call.  Now the named fallback D reviews, the receipt says
  // a named fallback served and why the chosen model could not; still never the whole pool.
  it("a stored set with no servable member starts at the named fallback: no whole-pool draw (D2, ruling 7)", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));

    const result = await debateProposal(
      buyProposal({ proposedByModel: A }),
      undefined,
      userId,
      // An unmarked retired row with no owner migration is never served, so nothing in the set can run.
      rotatingRedPolicy({ redTeamRotationModels: ["gpt-5.6-sol"], redTeamFallbackModels: [D] })
    );

    expect(result.available).toBe(true);
    expect(seen.models).toEqual([wire(D)]);
    expect(result.model).toBe(D);
    expect(result.selection).toMatchObject({
      ownerSet: true,
      servedFrom: "named-fallback",
      unservableMembers: [{ model: "gpt-5.6-sol", reason: "no longer offered" }]
    });
    expect(result.selection?.unavailable).toBeUndefined();
  });

  it("does not restore a proposer the eligible Red pool explicitly excluded", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const seen = stubReviewer(() => jsonResponse({ error: { message: "Service unavailable" } }, 503));
    const result = await debateProposal(
      buyProposal({ proposedByModel: A, reviewedByModel: B }),
      undefined,
      userId,
      rotatingRedPolicy({ redTeamRotationModels: [A, B], rotationPin: { weights: { [A]: 0 } } })
    );

    expect(result.available).toBe(false);
    expect(seen.models).toEqual([wire(B)]);
    expect(result.selection?.sameModelFallback).toBeUndefined();
  });

  it("keeps a valid independent veto even when the proposer is available as a fallback", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const seen = stubReviewer(() => jsonResponse({ choices: [{ message: { content: JSON.stringify({ verdict: "reject", reason: "Underpriced downside." }) } }] }, 200));
    const result = await debateProposal(
      buyProposal({ proposedByModel: A, reviewedByModel: B }),
      undefined,
      userId,
      rotatingRedPolicy({ redTeamRotationModels: [A, B] })
    );

    expect(result).toMatchObject({ available: true, rejected: true, model: B });
    expect(seen.models).toEqual([wire(B)]);
    expect(result.selection?.sameModelFallback).toBeUndefined();
  });

  it("uses an eligible whole-pool proposer only when no independent candidate remains", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));
    const stored = rotatingRedPolicy({ redTeamRotationModels: [] });
    const selection = { mode: "set-thin-history" as const, ownerSet: false, unavailable: {
      reason: "only_proposer" as const, message: "No independent reviewer"
    } };
    const result = await debateProposal(
      buyProposal({ proposedByModel: A }),
      undefined,
      userId,
      { ...stored, llmModel: A, redTeamLlmModel: "" },
      { storedSeatPolicy: stored, selection, redEligibleForReview: [A] }
    );
    expect(result).toMatchObject({ available: true, model: A, selection: { sameModelFallback: true } });
    expect(seen.models).toEqual([wire(A)]);

    const held = await debateProposal(
      buyProposal({ proposedByModel: A }),
      undefined,
      userId,
      { ...stored, llmModel: A, redTeamLlmModel: "" },
      { storedSeatPolicy: stored, selection, redEligibleForReview: [A, B] }
    );
    expect(held.available).toBe(false);
    expect(seen.models).toEqual([wire(A)]);
  });

  it("uses the same-line named fallback when no chosen Red model can run", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));

    const result = await debateProposal(
      buyProposal({ proposedByModel: A }),
      undefined,
      userId,
      rotatingRedPolicy({ redTeamRotationModels: ["gpt-5.6-sol"], redTeamFallbackModels: [A] })
    );

    expect(result.available).toBe(true);
    expect(seen.models).toEqual([wire(A)]);
    expect(result.selection?.sameModelFallback).toBe(true);
    expect(result.selection?.ownerExplicitSameModel).toBeUndefined();
  });

  it("keeps the selection receipt out of the reviewer's prompt", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));
    await debateProposal(
      buyProposal({ proposedByModel: A, modelSelection: { green: { mode: "set-thin-history", set: [A, "marker-only-in-set"], attempt: 1 } } }),
      undefined,
      userId,
      rotatingRedPolicy()
    );
    expect(seen.bodies).toHaveLength(1);
    expect(seen.bodies[0]).not.toContain("modelSelection");
    expect(seen.bodies[0]).not.toContain("marker-only-in-set");
  });

  it("a fixed Red seat is unchanged and reports a single-model receipt", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));
    const result = await debateProposal(buyProposal(), undefined, userId, rotatingRedPolicy({ redTeamLlmModel: B, redTeamRotationModels: [A, C] }));
    expect(seen.models).toEqual([wire(B)]);
    expect(result.selection).toMatchObject({ mode: "single", attempt: 1 });
    expect(result.selection?.set).toBeUndefined();
    expect((await usageRows(userId))[0]).toMatchObject({ seat: "red", selection_mode: "single", attempt_index: 1, run_id: null });
  });
});

describe("the final-size re-review of a rotating Red seat", () => {
  it("re-reviews with the reviewer that reviewed first, without putting that reviewer in the prompt", async () => {
    const userId = await openRouterUser();
    const { debateProposal } = await import("../src/lib/red-team");
    const { priorReviewerForFinalSizeReview, proposalForFinalSizeRedReview, stampRedTeamResult } = await import("../src/lib/finalized-sizing-review");
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));
    const proposal = buyProposal({ proposedByModel: A, greenTeamRationale: "momentum" });
    stampRedTeamResult(proposal, { rejected: false, available: true, verdict: "approve", reason: "first look", model: C, selection: { mode: "set-thin-history", set: [B, C], attempt: 1 } });
    expect(proposal.reviewedByModel).toBe(C);
    expect(proposal.modelSelection?.red).toMatchObject({ mode: "set-thin-history", attempt: 1 });

    const copy = proposalForFinalSizeRedReview(proposal);
    // The copy itself carries no prior reviewer (it is serialized into the prompt)...
    expect(copy.reviewedByModel).toBeUndefined();
    expect(copy.redTeamVerdict).toBeUndefined();
    // ...but the re-review can still find it, and nothing else can.
    expect(priorReviewerForFinalSizeReview(copy)).toBe(C);
    expect(priorReviewerForFinalSizeReview(proposal)).toBeUndefined();

    for (let i = 0; i < 5; i++) {
      const result = await debateProposal(proposalForFinalSizeRedReview(proposal), undefined, userId, rotatingRedPolicy());
      expect(result.model).toBe(C);
    }
    expect(seen.models).toEqual(Array.from({ length: 5 }, () => wire(C)));
    for (const body of seen.bodies) {
      expect(body).not.toContain("reviewedByModel");
      expect(body).not.toContain("first look");
    }
  });

  it("stampRedTeamResult replaces the Red receipt on each review and never touches Green's", async () => {
    const { stampRedTeamResult } = await import("../src/lib/finalized-sizing-review");
    const green = { mode: "set-random" as const, set: [A, B], attempt: 1 };
    const proposal = buyProposal({ proposedByModel: A, modelSelection: { green } });
    stampRedTeamResult(proposal, { rejected: false, available: true, verdict: "approve", reason: "ok", model: C, selection: { mode: "single", attempt: 1 } });
    expect(proposal.modelSelection).toEqual({ green, red: { mode: "single", attempt: 1 } });
    // A later review that carries a different receipt replaces it (a proposal keeps its last review).
    stampRedTeamResult(proposal, { rejected: true, available: true, verdict: "reject", reason: "no", model: B, selection: { mode: "set-thin-history", set: [B, C], attempt: 2, failoverFrom: C } });
    expect(proposal.modelSelection?.red).toEqual({ mode: "set-thin-history", set: [B, C], attempt: 2, failoverFrom: C });
    expect(proposal.modelSelection?.green).toEqual(green);
    // A result with no receipt (no endpoint was resolved) removes the stale Red receipt only.
    stampRedTeamResult(proposal, { rejected: false, available: false, reason: "not chosen", failureKind: "not_configured" });
    expect(proposal.modelSelection).toEqual({ green });
    // With no Green receipt either, the field is not left behind as an empty object.
    const bare = buyProposal();
    stampRedTeamResult(bare, { rejected: false, available: false, reason: "not chosen", failureKind: "not_configured" });
    expect(bare).not.toHaveProperty("modelSelection");
  });
});

describe("retryProposalRedTeam with a rotating Red seat", () => {
  it("re-runs the review on a set member (never the sentinel) and persists the verdict and receipt", async () => {
    const userId = await openRouterUser();
    const { insertProposal, getProposal, setPolicy } = await import("../src/lib/db");
    const { retryProposalRedTeam } = await import("../src/lib/retry-red-team");
    const seen = stubReviewer(() => jsonResponse(APPROVE, 200));
    // The STORED policy keeps the sentinel: the retry path reads it as is.
    setPolicy(rotatingRedPolicy({ accountNumber: "ACCT", redTeamRotationModels: [B, C], redTeamFallbackModels: [D] }), userId);
    const proposalId = `p-${randomUUID()}`;
    const runId = `run-${randomUUID()}`;
    insertProposal({
      id: proposalId,
      runId,
      accountNumber: "ACCT",
      userId,
      status: "proposed",
      estimatedNotional: 8,
      proposal: {
        symbol: "T",
        side: "buy",
        type: "limit",
        quantity: 1,
        limitPrice: 24.88,
        referencePrice: 24.88,
        timeInForce: "gfd",
        marketHours: "regular_hours",
        rationale: "test",
        tradeThesisTag: "Sector-Relative-Strength",
        entryMarketRegime: "Neutral",
        proposedByModel: A,
        // The first review failed: this is the state a manual retry starts from.
        redTeamVerdict: { available: false, rejected: false, reason: "Red Team review errored out.", failureKind: "timeout" }
      } satisfies TradeProposal,
      decision: { approved: true, reasons: [] }
    });

    const result = await retryProposalRedTeam(proposalId, userId);

    expect(result.ok).toBe(true);
    expect(result.verdict?.available).toBe(true);
    expect(seen.models).toHaveLength(1);
    // The model sent on the wire is a set member; the sentinel appears nowhere in the request.
    expect([wire(B), wire(C)]).toContain(seen.models[0]);
    for (const body of seen.bodies) expect(body).not.toContain("__rotate__");
    const row = getProposal(proposalId, userId);
    expect([B, C]).toContain(row?.proposal.reviewedByModel);
    expect(row?.proposal.redTeamVerdict?.model).toBe(row?.proposal.reviewedByModel);
    expect(row?.proposal.modelSelection?.red).toMatchObject({ mode: "set-thin-history", set: [B, C], attempt: 1 });
    // The retry's usage row joins to the run that produced the proposal.
    const rows = await usageRows(userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ run_id: runId, seat: "red", selection_mode: "set-thin-history" });
    const retryAudits = await auditsOfKind(userId, "red_team_retry");
    expect(retryAudits).toHaveLength(1);
    expect([B, C]).toContain(retryAudits[0]!.model);
  });
});
