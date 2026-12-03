// ST-4692 amendment D: the per-decision lesson pass under a Model Set.
//
// With a Model Set the Green seat stores the rotation sentinel, which only a strategy run
// resolves.  callLessonLlm used to return undefined for it, so post-mortem lessons stopped for as
// long as a set was on.  It now runs on the decision's own proposing model, else on the first
// servable member of the set, and still skips cleanly when there is neither.
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { OHLCBar } from "../src/lib/indicators";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-lesson-model-set-${randomUUID()}.db`)}`;
});

vi.mock("../src/lib/vector-db", () => ({
  getCurrentVectorProviderAuthority: async () => "provider:test",
  managedVectorLedgerAuthority: () => "ledger:test",
  storeContexts: async (documents: Array<{ text: string }>) => ({ attempted: documents.length, indexed: documents.length })
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

const LESSON_JSON = JSON.stringify({
  lessons: [{ lesson: "Breakouts with volume worked; repeat the setup.", direction: "repeat" }],
  verdictOnBelief: "The belief was right.",
  whichDissentMattered: "none"
});

/** Stub the provider: every call answers with a chat completion carrying the lesson JSON. */
function stubProvider() {
  const fetchSpy = vi.fn<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>(
    async () =>
      new Response(
        JSON.stringify({
          id: "gen-test",
          choices: [{ message: { content: LESSON_JSON } }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
  );
  vi.stubGlobal("fetch", fetchSpy);
  /** The `model` of each chat-completions request that reached the provider. */
  const requestedModels = () =>
    fetchSpy.mock.calls
      .filter((call) => String(call[0]).includes("/chat/completions"))
      .map((call) => (JSON.parse(String(call[1]?.body ?? "{}")) as { model?: string }).model);
  return { fetchSpy, requestedModels };
}

async function seedUser(policy: Record<string, unknown>): Promise<string> {
  const userId = `lesson-set-${randomUUID()}`;
  const { setPolicy, upsertUserApiKey } = await import("../src/lib/db");
  const { DEFAULT_POLICY } = await import("../src/lib/defaults");
  upsertUserApiKey(userId, "openrouter", "sk-test", "test");
  setPolicy({ ...DEFAULT_POLICY, ...policy }, userId);
  return userId;
}

const SET_POLICY = { llmModel: "__rotate__", llmRotationModels: ["mistral-medium-latest", "gemini-4-neon"] };

describe("callLessonLlm under a Model Set (ST-4692)", () => {
  it("runs on the decision's own proposing model when it is a member of the set", async () => {
    const userId = await seedUser(SET_POLICY);
    const { requestedModels } = stubProvider();
    const { callLessonLlm } = await import("../src/lib/outcome-engine");
    const text = await callLessonLlm(userId, JSON.stringify({ probe: true }), { decisionModel: "gemini-4-neon" });
    expect(text).toBe(LESSON_JSON);
    expect(requestedModels()).toEqual(["google/gemini-4-neon"]);
  });

  it("never calls a proposer the owner left out of the set: the set's first member reviews instead", async () => {
    // Lead decision D6 (review finding ledger-engine-4): the set bounds the lesson model.  This
    // test used to expect the request to go to claude-sonnet-latest, an offered model the owner
    // had not put in the set (amendment D as first written).
    const userId = await seedUser(SET_POLICY);
    const { requestedModels } = stubProvider();
    const { callLessonLlm } = await import("../src/lib/outcome-engine");
    expect(await callLessonLlm(userId, "{}", { decisionModel: "claude-sonnet-latest" })).toBe(LESSON_JSON);
    expect(await callLessonLlm(userId, "{}", { decisionModel: "claude-opus-latest" })).toBe(LESSON_JSON);
    expect(requestedModels()).toEqual(["mistralai/mistral-medium-3-5", "mistralai/mistral-medium-3-5"]);
  });

  it("accepts the proposer under its wire spelling", async () => {
    const userId = await seedUser(SET_POLICY);
    const { requestedModels } = stubProvider();
    const { callLessonLlm } = await import("../src/lib/outcome-engine");
    await callLessonLlm(userId, "{}", { decisionModel: "google/gemini-4-neon" });
    expect(requestedModels()).toEqual(["google/gemini-4-neon"]);
  });

  it("falls back to the first member of the set when the decision names no model", async () => {
    const userId = await seedUser(SET_POLICY);
    const { requestedModels } = stubProvider();
    const { callLessonLlm } = await import("../src/lib/outcome-engine");
    expect(await callLessonLlm(userId, "{}")).toBe(LESSON_JSON);
    expect(requestedModels()).toEqual(["mistralai/mistral-medium-3-5"]);
  });

  it("does not call a retired or long-gone proposer: the set's first member reviews instead", async () => {
    const userId = await seedUser(SET_POLICY);
    const { requestedModels } = stubProvider();
    const { callLessonLlm } = await import("../src/lib/outcome-engine");
    await callLessonLlm(userId, "{}", { decisionModel: "gemini-4-argon" }); // retired catalog row
    await callLessonLlm(userId, "{}", { decisionModel: "gpt-5.5" }); // no catalog row, not in the set
    await callLessonLlm(userId, "{}", { decisionModel: "__rotate__" }); // never a model
    expect(requestedModels()).toEqual(["mistralai/mistral-medium-3-5", "mistralai/mistral-medium-3-5", "mistralai/mistral-medium-3-5"]);
  });

  it("skips a retired entry at the head of the set and serves a custom id the owner added", async () => {
    const userId = await seedUser({ llmModel: "__rotate__", llmRotationModels: ["gemini-4-argon", "acme/custom-model-1", "gemini-4-neon"] });
    const { requestedModels } = stubProvider();
    const { callLessonLlm } = await import("../src/lib/outcome-engine");
    await callLessonLlm(userId, "{}");
    // A custom proposer that is in the set is used as the decision's own model, called the way
    // the owner stored it (lead decision D4: one member per own id, whatever the spelling).
    await callLessonLlm(userId, "{}", { decisionModel: "ACME/Custom-Model-1" });
    expect(requestedModels()).toEqual(["acme/custom-model-1", "acme/custom-model-1"]);
  });

  it("serves a hand-typed member as typed, even a retired catalog row (D3)", async () => {
    const userId = await seedUser({ llmModel: "__rotate__", llmRotationModels: ["custom:gpt-5.6-sol"] });
    const { requestedModels } = stubProvider();
    const { callLessonLlm } = await import("../src/lib/outcome-engine");
    expect(await callLessonLlm(userId, "{}")).toBe(LESSON_JSON);
    // The proposer is that member under its own id: it goes first, at the row's wire id.
    expect(await callLessonLlm(userId, "{}", { decisionModel: "openai/gpt-5.6-sol" })).toBe(LESSON_JSON);
    expect(requestedModels()).toEqual(["openai/gpt-5.6-sol", "openai/gpt-5.6-sol"]);
  });

  it("gives no model, and makes no request, when nothing in the stored set can be served (D2: never the whole pool)", async () => {
    // An unmarked retired tick is never served, and a non-empty stored set is the seat's only pool.
    const userId = await seedUser({ llmModel: "__rotate__", llmRotationModels: ["gpt-5.6-sol"] });
    const { fetchSpy } = stubProvider();
    const { callLessonLlm } = await import("../src/lib/outcome-engine");
    expect(await callLessonLlm(userId, "{}")).toBeUndefined();
    // Not even the decision's own proposer, although it is an offered model.
    expect(await callLessonLlm(userId, "{}", { decisionModel: "gemini-4-neon" })).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("keeps skipping, with no request, when the seat rotates over the whole pool and the decision has no usable model", async () => {
    const userId = await seedUser({ llmModel: "__rotate__" });
    const { fetchSpy } = stubProvider();
    const { callLessonLlm } = await import("../src/lib/outcome-engine");
    expect(await callLessonLlm(userId, "{}")).toBeUndefined();
    expect(await callLessonLlm(userId, "{}", { decisionModel: "gemini-4-argon" })).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("still uses the proposer under whole-pool rotation when that model is offered", async () => {
    const userId = await seedUser({ llmModel: "__rotate__" });
    const { requestedModels } = stubProvider();
    const { callLessonLlm } = await import("../src/lib/outcome-engine");
    expect(await callLessonLlm(userId, "{}", { decisionModel: "gemini-4-neon" })).toBe(LESSON_JSON);
    expect(requestedModels()).toEqual(["google/gemini-4-neon"]);
  });

  it("leaves a Single Model seat unchanged: the configured model reviews every decision", async () => {
    const userId = await seedUser({ llmModel: "gemini-4-neon", llmRotationModels: ["mistral-medium-latest"] });
    const { requestedModels } = stubProvider();
    const { callLessonLlm } = await import("../src/lib/outcome-engine");
    await callLessonLlm(userId, "{}", { decisionModel: "claude-sonnet-latest" });
    expect(requestedModels()).toEqual(["google/gemini-4-neon"]);
  });

  it("records the usage row under the model that actually reviewed", async () => {
    const userId = await seedUser(SET_POLICY);
    stubProvider();
    const { callLessonLlm } = await import("../src/lib/outcome-engine");
    await callLessonLlm(userId, "{}", { decisionModel: "gemini-4-neon" });
    const { getDb } = await import("../src/lib/db");
    const rows = getDb().prepare("SELECT model, context, status FROM llm_usage WHERE user_id = ?").all(userId) as Array<{ model: string; context: string }>;
    expect(rows).toEqual([{ model: "google/gemini-4-neon", context: "outcome-postmortem", status: "success" }]);
    // Lead decision D8: the lesson caller times its own call, so the row carries a response time.
    const timed = getDb().prepare("SELECT latency_ms FROM llm_usage WHERE user_id = ?").get(userId) as { latency_ms: number | null };
    expect(typeof timed.latency_ms).toBe("number");
    expect(timed.latency_ms).toBeGreaterThanOrEqual(0);
  });
});

describe("post-mortem lessons end to end under a Model Set (ST-4692)", () => {
  const BARS: OHLCBar[] = [
    { time: "2026-06-10", close: 100 },
    { time: "2026-06-11", close: 104 },
    { time: "2026-06-17", close: 115 }
  ];
  const SPY_BARS: OHLCBar[] = [
    { time: "2026-06-10", close: 500 },
    { time: "2026-06-11", close: 505 },
    { time: "2026-06-17", close: 510 }
  ];

  it("writes the lessons of a closed decision with the decision's own model, where it used to skip", async () => {
    const userId = await seedUser(SET_POLICY);
    const { requestedModels } = stubProvider();
    const { getSocraticDecisionCase, insertFillEvent, upsertSocraticDecisionCase } = await import("../src/lib/db");
    const { matureSocraticDecisionOutcomes } = await import("../src/lib/outcome-engine");
    upsertSocraticDecisionCase({
      userId,
      runId: "run-set",
      proposalId: "prop-set",
      accountNumber: "acct",
      symbol: "AAPL",
      side: "buy",
      status: "placed",
      authority: "decide",
      thesis: "Momentum",
      rationale: "Breakout with volume.",
      action: "BUY AAPL $1000",
      thesisTag: "Momentum",
      regime: "Risk-On",
      model: "gemini-4-neon"
    });
    insertFillEvent({ userId, proposalId: "prop-set", runId: "run-set", accountNumber: "acct", source: "paper", symbol: "AAPL", side: "buy", quantity: 10, price: 100, notional: 1000, status: "filled", filledAt: "2026-06-10T14:30:00.000Z" });
    insertFillEvent({ userId, proposalId: "prop-set-exit", runId: "run-set-exit", accountNumber: "acct", source: "paper", symbol: "AAPL", side: "sell", quantity: 10, price: 110, notional: 1100, status: "filled", filledAt: "2026-06-16T14:30:00.000Z" });

    // No `llm` override: the real lesson call path runs against the stubbed provider.
    const result = await matureSocraticDecisionOutcomes(userId, {
      now: Date.parse("2026-06-20T00:00:00.000Z"),
      fetchOHLC: async (symbol: string) => (symbol === "AAPL" ? BARS : symbol === "SPY" ? SPY_BARS : null),
      fetchQuote: async () => undefined
    });

    expect(result.closed).toBe(1);
    expect(result.lessonsWritten).toBe(1);
    expect(result.lessonsSkipped).toBe(0);
    expect(requestedModels()).toContain("google/gemini-4-neon");
    const lessons = getSocraticDecisionCase("prop-set", userId)?.lessons ?? [];
    expect(lessons.some((lesson) => lesson.startsWith("(repeat) Breakouts with volume"))).toBe(true);
    expect(lessons.some((lesson) => lesson.startsWith("Belief verdict:"))).toBe(true);
  });
});

// ST-4692: a decision the Model Set offers no model for must not stand in front of the others.
// Before this, the lesson pass reported it as "no key", which ends the whole batch, and because
// the retry queue is oldest first, one such decision blocked every later decision for good.
describe("lesson pass: a decision with no lesson model never blocks the others (ST-4692)", () => {
  const MSFT_BARS: OHLCBar[] = [
    { time: "2026-06-11", close: 51 },
    { time: "2026-06-17", close: 55 }
  ];
  const SPY_BARS: OHLCBar[] = [
    { time: "2026-06-10", close: 500 },
    { time: "2026-06-11", close: 505 },
    { time: "2026-06-17", close: 510 }
  ];
  const runOpts = {
    now: Date.parse("2026-06-20T00:00:00.000Z"),
    fetchOHLC: async (symbol: string) => (symbol === "MSFT" ? MSFT_BARS : symbol === "SPY" ? SPY_BARS : null),
    fetchQuote: async () => undefined
  };
  /** Whole-pool rotation: a Model Set with no members chosen. */
  const WHOLE_POOL = { llmModel: "__rotate__" };

  /** A blocked decision with a counterfactual row, so one maturation pass closes it. */
  async function seedBlockedDecision(userId: string, tag: string, model: string | undefined): Promise<string> {
    const { insertSkippedCounterfactualCandidate, upsertSocraticDecisionCase } = await import("../src/lib/db");
    const proposalId = `prop-${tag}-${randomUUID().slice(0, 8)}`;
    const runId = `run-${tag}-${randomUUID().slice(0, 8)}`;
    upsertSocraticDecisionCase({
      userId,
      runId,
      proposalId,
      symbol: "MSFT",
      side: "buy",
      status: "blocked",
      authority: "decide",
      thesis: "Value",
      rationale: "Cheap on FCF.",
      action: "BUY MSFT $500",
      ...(model ? { model } : {})
    });
    insertSkippedCounterfactualCandidate({ userId, runId, symbol: "MSFT", snapshotAt: "2026-06-10T14:30:00.000Z", refPrice: 50, horizonDays: 5, targetDate: "2026-06-17" });
    return proposalId;
  }

  async function hasPostMortem(userId: string, proposalId: string): Promise<boolean> {
    const { getSocraticDecisionCase } = await import("../src/lib/db");
    return (getSocraticDecisionCase(proposalId, userId)?.lessons ?? []).some((lesson) => lesson.startsWith("Belief verdict:"));
  }

  async function skipReceipts(userId: string): Promise<Array<{ reason?: string; decisionIds?: string[] }>> {
    const { listAudit } = await import("../src/lib/db");
    return listAudit(500, userId)
      .filter((event) => event.kind === "socratic_lessons_skipped")
      .map((event) => event.payload as { reason?: string; decisionIds?: string[] });
  }

  it("serves a later decision from the retry queue although older ones ahead of it have no model", async () => {
    const userId = await seedUser(WHOLE_POOL);
    // Oldest first: four decisions proposed by a retired model, then one with no proposer at all
    // (a rule-written or owner-staged trade), and only then one whose proposer is still offered.
    const stuck: string[] = [];
    for (let index = 0; index < 4; index += 1) stuck.push(await seedBlockedDecision(userId, `retired-${index}`, "gemini-4-argon"));
    stuck.push(await seedBlockedDecision(userId, "no-proposer", undefined));
    const servable = await seedBlockedDecision(userId, "offered", "gemini-4-neon");

    const { listAudit } = await import("../src/lib/db");
    const { matureSocraticDecisionOutcomes } = await import("../src/lib/outcome-engine");
    // Pass 1 closes all six and writes no lesson (the model returned nothing), so all six are owed.
    const closing = await matureSocraticDecisionOutcomes(userId, { ...runOpts, lessonBatchCap: 20, llm: async () => undefined });
    expect(closing.closed).toBe(6);
    expect(closing.lessonsWritten).toBe(0);
    expect(closing.lessonsNoModel).toBe(0);

    // Pass 2, the real call path.  The five older decisions take no lesson slot (the cap is 3 and
    // they are the five oldest), so the sixth is reached and served by its own proposer.
    const { fetchSpy, requestedModels } = stubProvider();
    const retry = await matureSocraticDecisionOutcomes(userId, runOpts);
    expect(retry.scanned).toBe(0);
    expect(retry.lessonsWritten).toBe(1);
    expect(retry.lessonsSkipped).toBe(0);
    expect(retry.lessonsNoModel).toBe(5);
    expect(requestedModels()).toEqual(["google/gemini-4-neon"]);
    expect(await hasPostMortem(userId, servable)).toBe(true);
    for (const proposalId of stuck) expect(await hasPostMortem(userId, proposalId)).toBe(false);
    // The count is on the job receipt.  The retry-window decisions get no receipt row of their
    // own: that would be one more audit row on every pass for as long as the set stays as it is.
    expect((await skipReceipts(userId)).filter((receipt) => receipt.reason === "no_lesson_model")).toEqual([]);
    expect((await skipReceipts(userId)).filter((receipt) => receipt.reason === "no_llm_key")).toEqual([]);
    const jobReceipts = listAudit(500, userId).filter((event) => event.kind === "socratic_outcome_job");
    expect(jobReceipts.some((event) => (event.payload as { lessonsNoModel?: number }).lessonsNoModel === 5)).toBe(true);

    // Pass 3: the five are looked at again, by a local lookup only.  No request leaves the app.
    const callsBefore = fetchSpy.mock.calls.length;
    const idle = await matureSocraticDecisionOutcomes(userId, runOpts);
    expect(idle.lessonsWritten).toBe(0);
    expect(idle.lessonsSkipped).toBe(0);
    expect(idle.lessonsNoModel).toBe(5);
    expect(fetchSpy.mock.calls.length).toBe(callsBefore);

    // The owner picks a member for the set: the five now have a model, and are served in order
    // (three per pass, the lesson cap).
    const { getPolicy, setPolicy } = await import("../src/lib/db");
    setPolicy({ ...getPolicy(userId), llmRotationModels: ["mistral-medium-latest"] }, userId);
    const caughtUp = await matureSocraticDecisionOutcomes(userId, runOpts);
    expect(caughtUp.lessonsWritten).toBe(3);
    expect(caughtUp.lessonsNoModel).toBe(0);
    expect(requestedModels().slice(1)).toEqual(["mistralai/mistral-medium-3-5", "mistralai/mistral-medium-3-5", "mistralai/mistral-medium-3-5"]);
    expect(await hasPostMortem(userId, stuck[0]!)).toBe(true);
    expect(await hasPostMortem(userId, stuck[2]!)).toBe(true);
    expect(await hasPostMortem(userId, stuck[3]!)).toBe(false);
  });

  it("sets a no-model decision aside in the pass that closes it, with one receipt, and still serves the next one", async () => {
    const userId = await seedUser(WHOLE_POOL);
    const noModel = await seedBlockedDecision(userId, "retired", "gemini-4-argon");
    const served = await seedBlockedDecision(userId, "offered", "gemini-4-neon");
    const { requestedModels } = stubProvider();
    const { matureSocraticDecisionOutcomes } = await import("../src/lib/outcome-engine");
    // A lesson cap of one: the decision without a model must not use up the only slot.
    const result = await matureSocraticDecisionOutcomes(userId, { ...runOpts, lessonBatchCap: 1 });
    expect(result.closed).toBe(2);
    expect(result.lessonsWritten).toBe(1);
    expect(result.lessonsSkipped).toBe(1);
    expect(result.lessonsNoModel).toBe(1);
    expect(requestedModels()).toEqual(["google/gemini-4-neon"]);
    expect(await hasPostMortem(userId, served)).toBe(true);
    expect(await hasPostMortem(userId, noModel)).toBe(false);
    // Its own reason, naming that one decision; nothing is reported as a missing key.
    expect(await skipReceipts(userId)).toEqual([{ reason: "no_lesson_model", decisionIds: [noModel] }]);
  });

  /** Stub the provider per requested model: `fail` answers 402, `junk` answers 200 with no lessons,
   *  `throw` rejects the request, anything else answers with the lesson JSON. */
  function stubProviderBy(behaviour: (model: string) => "ok" | "fail" | "junk" | "throw") {
    const fetchSpy = vi.fn<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>(async (_url, init) => {
      const model = String((JSON.parse(String(init?.body ?? "{}")) as { model?: string }).model ?? "");
      const answer = behaviour(model);
      if (answer === "throw") throw new TypeError("fetch failed");
      if (answer === "fail") return new Response(JSON.stringify({ error: { message: "Insufficient credits" } }), { status: 402 });
      const content = answer === "junk" ? "I cannot help with that." : LESSON_JSON;
      return new Response(
        JSON.stringify({ id: "gen-test", choices: [{ message: { content } }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });
    vi.stubGlobal("fetch", fetchSpy);
    const requestedModels = () =>
      fetchSpy.mock.calls
        .filter((call) => String(call[0]).includes("/chat/completions"))
        .map((call) => (JSON.parse(String(call[1]?.body ?? "{}")) as { model?: string }).model);
    return { fetchSpy, requestedModels };
  }

  it("tries the next member when a call fails, and goes on to the next decision (D6, ledger-engine-2)", async () => {
    const userId = await seedUser(SET_POLICY);
    // Both decisions were proposed by the set's first member, whose endpoint now answers 402.
    const first = await seedBlockedDecision(userId, "first", "mistral-medium-latest");
    const second = await seedBlockedDecision(userId, "second", "mistral-medium-latest");
    const { requestedModels } = stubProviderBy((model) => (model.includes("mistral") ? "fail" : "ok"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { matureSocraticDecisionOutcomes } = await import("../src/lib/outcome-engine");
    try {
      const result = await matureSocraticDecisionOutcomes(userId, runOpts);
      expect(result.closed).toBe(2);
      expect(result.lessonsWritten).toBe(2);
      expect(result.lessonsSkipped).toBe(0);
    } finally {
      warn.mockRestore();
    }
    // The failing member is asked once in this pass; the second decision goes straight to Neon.
    expect(requestedModels()).toEqual(["mistralai/mistral-medium-3-5", "google/gemini-4-neon", "google/gemini-4-neon"]);
    expect(await hasPostMortem(userId, first)).toBe(true);
    expect(await hasPostMortem(userId, second)).toBe(true);
    expect(await skipReceipts(userId)).toEqual([]);
  });

  it("reports a decision whose every member failed as llm_error, never as a missing key, and the batch goes on", async () => {
    const userId = await seedUser(SET_POLICY);
    const decisions: string[] = [];
    for (const tag of ["a", "b", "c"]) decisions.push(await seedBlockedDecision(userId, tag, "gemini-4-neon"));
    // Neon's request throws (network), Mistral answers 200 with no usable lessons.
    const down = stubProviderBy((model) => (model.includes("neon") ? "throw" : "junk"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { matureSocraticDecisionOutcomes } = await import("../src/lib/outcome-engine");
    try {
      const result = await matureSocraticDecisionOutcomes(userId, runOpts);
      expect(result.closed).toBe(3);
      expect(result.lessonsWritten).toBe(0);
      expect(result.lessonsSkipped).toBe(3);
    } finally {
      warn.mockRestore();
    }
    // Each member is asked once in the pass: the later decisions make no request.
    expect(down.requestedModels()).toEqual(["google/gemini-4-neon", "mistralai/mistral-medium-3-5"]);
    const receipts = await skipReceipts(userId);
    expect(receipts.map((receipt) => receipt.reason)).toEqual(["llm_error", "llm_error", "llm_error"]);
    expect(receipts.flatMap((receipt) => receipt.decisionIds ?? []).sort()).toEqual([...decisions].sort());
    // The answered-but-unusable call is on record as a failed attempt, its cost kept.
    const { getDb } = await import("../src/lib/db");
    const usage = getDb().prepare("SELECT model, status FROM llm_usage WHERE user_id = ? AND context = 'outcome-postmortem'").all(userId);
    expect(usage).toEqual([{ model: "mistralai/mistral-medium-3-5", status: "error" }]);

    // The providers recover: the next pass serves the owed decisions (three per pass).
    const { requestedModels } = stubProviderBy(() => "ok");
    const retry = await matureSocraticDecisionOutcomes(userId, runOpts);
    expect(retry.lessonsWritten).toBe(3);
    expect(requestedModels()).toEqual(["google/gemini-4-neon", "google/gemini-4-neon", "google/gemini-4-neon"]);
  });

  it("keeps today's rule for a Single Model seat: a failed call ends the batch with no second request", async () => {
    const userId = await seedUser({ llmModel: "gemini-4-neon" });
    for (const tag of ["a", "b", "c"]) await seedBlockedDecision(userId, tag, "gemini-4-neon");
    const { requestedModels } = stubProviderBy(() => "fail");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { matureSocraticDecisionOutcomes } = await import("../src/lib/outcome-engine");
    try {
      const result = await matureSocraticDecisionOutcomes(userId, runOpts);
      expect(result.lessonsWritten).toBe(0);
      expect(result.lessonsSkipped).toBe(3);
    } finally {
      warn.mockRestore();
    }
    expect(requestedModels()).toEqual(["google/gemini-4-neon"]);
    expect((await skipReceipts(userId)).map((receipt) => receipt.reason)).toEqual(["no_llm_key", "no_llm_key"]);
  });

  it("does not let decisions whose model already failed in this pass take every lesson slot (whole pool, le-verify-1)", async () => {
    const userId = await seedUser(WHOLE_POOL);
    // Oldest first: three decisions of an offered model whose endpoint now answers 402 for this
    // key, then one of a model that works.
    const failing: string[] = [];
    for (const tag of ["opus-a", "opus-b", "opus-c"]) failing.push(await seedBlockedDecision(userId, tag, "claude-opus-latest"));
    const behind = await seedBlockedDecision(userId, "neon", "gemini-4-neon");
    const { matureSocraticDecisionOutcomes } = await import("../src/lib/outcome-engine");
    // Pass 1 closes all four and writes no lesson (the model returned nothing), so all four are owed.
    const closing = await matureSocraticDecisionOutcomes(userId, { ...runOpts, lessonBatchCap: 20, llm: async () => undefined });
    expect(closing.closed).toBe(4);
    expect(closing.lessonsWritten).toBe(0);

    // Pass 2, the real call path, three lesson slots.  Opus is asked once and fails; the two later
    // Opus decisions make no request and take no slot, so the decision behind them is served now.
    const { requestedModels } = stubProviderBy((model) => (model.includes("opus") ? "fail" : "ok"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let retry: Awaited<ReturnType<typeof matureSocraticDecisionOutcomes>>;
    try {
      retry = await matureSocraticDecisionOutcomes(userId, runOpts);
    } finally {
      warn.mockRestore();
    }
    expect(retry.lessonsWritten).toBe(1);
    expect(retry.lessonsSkipped).toBe(3);
    expect(requestedModels()).toEqual(["~anthropic/claude-opus-latest", "google/gemini-4-neon"]);
    expect(await hasPostMortem(userId, behind)).toBe(true);
    for (const proposalId of failing) expect(await hasPostMortem(userId, proposalId)).toBe(false);
    const receipts = await skipReceipts(userId);
    expect(receipts.filter((receipt) => receipt.reason === "llm_error").flatMap((receipt) => receipt.decisionIds ?? []).sort()).toEqual([...failing].sort());
    expect(receipts.filter((receipt) => receipt.reason === "batch_cap")).toEqual([]);
  });

  /** Decisions that already closed and still owe their lessons, oldest first, one per proposer in
   *  `models`.  Written in one transaction, straight into the retry queue (no maturation needed). */
  async function seedOwedDecisions(userId: string, tag: string, models: Array<string | undefined>): Promise<string[]> {
    const { getDb, upsertSocraticDecisionCase } = await import("../src/lib/db");
    const ids: string[] = [];
    getDb().transaction(() => {
      models.forEach((model, index) => {
        const proposalId = `owed-${tag}-${String(index).padStart(4, "0")}-${randomUUID().slice(0, 8)}`;
        ids.push(
          upsertSocraticDecisionCase({
            userId,
            runId: `run-${proposalId}`,
            proposalId,
            symbol: "MSFT",
            side: "buy",
            status: "blocked",
            authority: "decide",
            thesis: "Value",
            rationale: "Cheap on FCF.",
            action: "BUY MSFT $500",
            outcome: { status: "won", returnPct: 4, outcomes: [{ horizon: "1w", returnPct: 4, resolution: "ok" }] },
            ...(model ? { model } : {})
          })
        );
      });
    })();
    return ids;
  }

  it("reads past more than 200 decisions it has no model for: the servable one behind them is served in the same pass (ledger-engine-3)", async () => {
    const userId = await seedUser(WHOLE_POOL);
    // The head of the queue: 205 decisions of a retired model (no lesson model under whole-pool
    // rotation), more than one page of the retry query.  Then one whose proposer is offered.
    const stuck = await seedOwedDecisions(userId, "retired", Array.from({ length: 205 }, () => "gemini-4-argon"));
    const [servable] = await seedOwedDecisions(userId, "offered", ["gemini-4-neon"]);
    const { requestedModels } = stubProvider();
    const { matureSocraticDecisionOutcomes } = await import("../src/lib/outcome-engine");
    const result = await matureSocraticDecisionOutcomes(userId, runOpts);
    expect(result.scanned).toBe(0);
    expect(result.lessonsWritten).toBe(1);
    expect(result.lessonsSkipped).toBe(0);
    // Every decision read and passed over is counted on the receipt, more than one page of them.
    expect(result.lessonsNoModel).toBe(205);
    expect(requestedModels()).toEqual(["google/gemini-4-neon"]);
    expect(await hasPostMortem(userId, servable!)).toBe(true);
    expect(await hasPostMortem(userId, stuck[0]!)).toBe(false);
    expect(await hasPostMortem(userId, stuck[204]!)).toBe(false);
    // The passed-over decisions make no request and get no receipt row of their own.
    expect((await skipReceipts(userId)).filter((receipt) => receipt.reason === "no_lesson_model")).toEqual([]);
  });

  it("reads at most five pages of the retry queue per pass: a decision at row 1000 is served, one at row 1001 waits", async () => {
    const { matureSocraticDecisionOutcomes } = await import("../src/lib/outcome-engine");
    // Row 1000, the last row the page budget reads: served.
    const within = await seedUser(WHOLE_POOL);
    await seedOwedDecisions(within, "retired", Array.from({ length: 999 }, () => "gemini-4-argon"));
    const [atBudget] = await seedOwedDecisions(within, "offered", ["gemini-4-neon"]);
    const first = stubProvider();
    const served = await matureSocraticDecisionOutcomes(within, runOpts);
    expect(served.lessonsWritten).toBe(1);
    expect(served.lessonsNoModel).toBe(999);
    expect(first.requestedModels()).toEqual(["google/gemini-4-neon"]);
    expect(await hasPostMortem(within, atBudget!)).toBe(true);

    // Row 1001: five pages of 200 are read, all of them passed over, and the pass stops there.  No
    // request goes out; the decision waits (every pass starts again from the head of the queue).
    const beyond = await seedUser(WHOLE_POOL);
    await seedOwedDecisions(beyond, "retired", Array.from({ length: 1000 }, () => "gemini-4-argon"));
    const [pastBudget] = await seedOwedDecisions(beyond, "offered", ["gemini-4-neon"]);
    const second = stubProvider();
    const waited = await matureSocraticDecisionOutcomes(beyond, runOpts);
    expect(waited.lessonsWritten).toBe(0);
    expect(waited.lessonsSkipped).toBe(0);
    expect(waited.lessonsNoModel).toBe(1000);
    expect(second.fetchSpy).not.toHaveBeenCalled();
    expect(await hasPostMortem(beyond, pastBudget!)).toBe(false);
  });

  it("refills a slot freed by a decision whose model already failed from the next page of the queue (le-verify-1 with the cursor)", async () => {
    const userId = await seedUser(WHOLE_POOL);
    // Page one (200 rows): 198 decisions with no model, then two of a model whose endpoint now
    // answers 402.  Page two: one of a model that works.  Two lesson slots.
    await seedOwedDecisions(userId, "retired", Array.from({ length: 198 }, () => "gemini-4-argon"));
    const failing = await seedOwedDecisions(userId, "opus", ["claude-opus-latest", "claude-opus-latest"]);
    const [behind] = await seedOwedDecisions(userId, "neon", ["gemini-4-neon"]);
    const { requestedModels } = stubProviderBy((model) => (model.includes("opus") ? "fail" : "ok"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { matureSocraticDecisionOutcomes } = await import("../src/lib/outcome-engine");
    let result: Awaited<ReturnType<typeof matureSocraticDecisionOutcomes>>;
    try {
      result = await matureSocraticDecisionOutcomes(userId, { ...runOpts, lessonBatchCap: 2 });
    } finally {
      warn.mockRestore();
    }
    // The two slots were filled from page one, so page two was read only when the second Opus
    // decision freed its slot without a request.
    expect(requestedModels()).toEqual(["~anthropic/claude-opus-latest", "google/gemini-4-neon"]);
    expect(result.lessonsWritten).toBe(1);
    expect(result.lessonsNoModel).toBe(198);
    expect(await hasPostMortem(userId, behind!)).toBe(true);
    const receipts = await skipReceipts(userId);
    expect(receipts.filter((receipt) => receipt.reason === "llm_error").flatMap((receipt) => receipt.decisionIds ?? []).sort()).toEqual([...failing].sort());
    expect(receipts.filter((receipt) => receipt.reason === "batch_cap")).toEqual([]);
  });

  it("sets every decision aside, with no request, when nothing in the stored set can be served (D2)", async () => {
    const userId = await seedUser({ llmModel: "__rotate__", llmRotationModels: ["gpt-5.6-sol"] });
    const first = await seedBlockedDecision(userId, "first", "gemini-4-neon");
    const second = await seedBlockedDecision(userId, "second", "gemini-4-neon");
    const { fetchSpy } = stubProvider();
    const { matureSocraticDecisionOutcomes } = await import("../src/lib/outcome-engine");
    const result = await matureSocraticDecisionOutcomes(userId, runOpts);
    expect(result.lessonsWritten).toBe(0);
    expect(result.lessonsNoModel).toBe(2);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await skipReceipts(userId)).toEqual([{ reason: "no_lesson_model", decisionIds: [first, second] }]);
  });

  it("still ends the batch at the first decision when nothing is configured at all (Single Model seat)", async () => {
    // No Green model chosen: every decision would get the same answer, so the pass stops asking.
    const userId = await seedUser({});
    const first = await seedBlockedDecision(userId, "first", "gemini-4-neon");
    const second = await seedBlockedDecision(userId, "second", "gemini-4-neon");
    const third = await seedBlockedDecision(userId, "third", "gemini-4-neon");
    const { fetchSpy } = stubProvider();
    const { matureSocraticDecisionOutcomes } = await import("../src/lib/outcome-engine");
    const result = await matureSocraticDecisionOutcomes(userId, runOpts);
    expect(result.closed).toBe(3);
    expect(result.lessonsWritten).toBe(0);
    expect(result.lessonsSkipped).toBe(3);
    expect(result.lessonsNoModel).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    const receipts = await skipReceipts(userId);
    expect(receipts.map((receipt) => receipt.reason)).toEqual(["no_llm_key", "no_llm_key"]);
    expect(receipts.flatMap((receipt) => receipt.decisionIds ?? []).sort()).toEqual([first, second, third].sort());
  });
});
