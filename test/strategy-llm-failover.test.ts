import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_POLICY } from "../src/lib/defaults";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

// Item 4 (Chat A): ordered cross-provider failover for the Green Team (Bull) call. Default OFF. When
// policy.llmFallbackModels is set, a transient primary failure (429/5xx/timeout) transparently serves
// via the next model, recorded loudly (strategy_llm_failover audit + served model/provider on the step).

vi.mock("../src/lib/vector-db", () => ({
  managedVectorLedgerAuthority: vi.fn(),
  getCurrentVectorProviderAuthority: vi.fn(),
  findRelevantExperiences: async () => [],
  upsertExperiences: async () => {},
  retrieveContext: async () => [],
  retrieveContextDetailed: async () => [],
  defaultMinScore: () => 0.3,
  defaultRelevanceFloor: () => 0.3,
  defaultDedupeSimilarity: () => 0.6,
  formatChunkWithProvenance: (chunk: { text: string }) => chunk.text,
  storeContext: async () => {},
  storeContexts: async () => {}
}));

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-failover-${randomUUID()}.db`)}`;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// Which model a request actually asks for, read from the request's OWN `model` field.
//
// These mocks used to branch on `String(init.body).includes("gpt-")` / `.includes("claude")`.  That
// matched ANY occurrence of the model name anywhere in the serialized payload, which is fine right
// up until the payload legitimately mentions another model -- e.g. a proposal carrying a
// `greenServedByFallback.fromModel` receipt that names the primary which failed.  The Red Team call
// then matched the GREEN branch and returned a 429/400, parking a provider-cooldown lane that
// leaked into the next test in this file.  A real provider routes on the `model` field; so does
// this.
function requestedModel(init?: RequestInit): string {
  try {
    const parsed = JSON.parse(init?.body ? String(init.body) : "{}") as { model?: unknown };
    return typeof parsed.model === "string" ? parsed.model : "";
  } catch {
    return "";
  }
}

const PROPOSALS_JSON = JSON.stringify({
  proposals: [
    { symbol: "AAPL", side: "buy", type: "market", dollarAmount: 500, timeInForce: "gfd", marketHours: "regular_hours", rationale: "Bull thesis served via fallback provider.", tradeThesisTag: "Breakout", confidenceScore: 55 }
  ]
});

function nasdaqRow(): Response {
  return new Response(
    JSON.stringify({ data: { asof: "2026-06-15", table: { rows: [{ symbol: "AAPL", lastsale: "$200", pctchange: "1%", volume: "1000000", marketCap: "3000000000000", sector: "Technology", industry: "Consumer Electronics" }] } } }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

// Gemini uses an OpenAI-compatible (chat-completions / choices) response shape.
function geminiOk(): Response {
  return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: PROPOSALS_JSON } }] }), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

function geminiRedOk(): Response {
  return new Response(
    JSON.stringify({
      choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ verdict: "approve", reason: "Size is fine." }) } }]
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

async function setup(withFallback: boolean): Promise<void> {
  const { setPolicy, upsertConnectedAccount, setActiveConnectedAccount, upsertUserApiKey } = await import("../src/lib/db");
  upsertUserApiKey("local", "openrouter", "test-openai-key", "fixture");
  upsertUserApiKey("local", "gemini", "test-gemini-key", "fixture");
  const accountId = randomUUID();
  upsertConnectedAccount({ id: accountId, userId: "local", broker: "test", environment: "paper", accountNumber: "TEST", label: "Failover Test", isActive: true });
  setActiveConnectedAccount(accountId);
  setPolicy({
    ...DEFAULT_POLICY,
    systemState: "active",
    llmModel: "openrouter/openai/gpt-4.1-mini",
    includedIndices: [],
    additionalSymbols: ["AAPL"],
    strategyAuthority: "decide",
    // With fallback: the Bull fails over to gemini.  CHANGED (ST-4692 review, lead decisions D1 and
    // D17): Red used to review with that same gemini model, so after the failover the proposer
    // reviewed its own trade.  Red now reviews with a model on ANOTHER line (Mistral Small), so these
    // tests keep testing the Green failover; the old fixture (Green failing over onto Red's own
    // line with nothing else in Red's chain) is now held for a human, and that newly held case is
    // pinned in test/strategy-production-shape.test.ts.  Without fallback: single primary endpoint.
    ...(withFallback
      ? {
          llmFallbackModels: ["openrouter/google/gemini-2.5-flash"],
          redTeamLlmModel: "openrouter/mistralai/mistral-small-2603"
        }
      : {})
  });
}

describe("cross-provider Bull failover (Chat A item 4)", () => {
  it("flag ON: a 429 from the primary transparently serves via the fallback model and is recorded", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-openai-key");
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      if ((href.includes("openrouter.ai") || href.includes("api.openai.com"))) {
        // The review answers with a verdict (it used to be handed the proposal JSON).
        if (String(init?.body ?? "").includes("red_team_verdict")) return geminiRedOk();
        if (requestedModel(init).includes("gpt-")) return new Response("rate limited", { status: 429 });
        return geminiOk();
      }
      if (href.includes("nasdaq.com")) return nasdaqRow();
      return new Response("not found", { status: 404 });
    });
    await setup(true);
    const { runStrategyOnce } = await import("../src/lib/strategy");
    const { listAudit } = await import("../src/lib/db");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    // The failover is loudly recorded in the run's decision/audit trail.
    const runKinds = listAudit(500)
      .filter((e) => (e.payload as { runId?: string })?.runId === result.runId)
      .map((e) => e.kind);
    expect(runKinds).toContain("strategy_llm_failover");
    // The Green Team step reflects the model/provider that actually SERVED the run.
    const bullStep = result.llmSteps?.find((s) => s.step === "bull");
    expect(bullStep?.provider).toBe("gemini");
    expect(bullStep?.reason ?? "").toMatch(/fallback|served|failed/i);
    // t3: each proposal is stamped with the FAILOVER-AWARE policy model — the fallback that
    // actually generated it, in the exact OpenRouter namespace the approval card compares
    // against `llmFallbackModels`.
    expect(result.proposals.length).toBeGreaterThan(0);
    for (const p of result.proposals) {
      expect(p.proposal.proposedByModel).toBe("openrouter/google/gemini-2.5-flash");
    }
    // ST-4692 records.  The Green call that served writes ONE ledger row that joins to the run and
    // the seat: a fixed seat is "single", the fallback was the second endpoint called, and the
    // wall clock of the call is on the row (it used to be NULL on every Green and Red row).
    const { getDb } = await import("../src/lib/db");
    const usage = getDb()
      .prepare("SELECT context, seat, selection_mode, attempt_index, latency_ms, status FROM llm_usage WHERE run_id = ? ORDER BY rowid ASC")
      .all(result.runId) as Array<{ context: string; seat: string | null; selection_mode: string | null; attempt_index: number | null; latency_ms: number | null; status: string | null }>;
    const greenRows = usage.filter((row) => row.context === "strategy");
    expect(greenRows).toHaveLength(1);
    expect(greenRows[0]).toMatchObject({ seat: "green", selection_mode: "single", attempt_index: 2, status: "success" });
    expect(greenRows[0]!.latency_ms).toBeGreaterThanOrEqual(0);
    const redRows = usage.filter((row) => row.context === "red-team");
    expect(redRows.length).toBeGreaterThan(0);
    for (const row of redRows) {
      expect(row).toMatchObject({ seat: "red", selection_mode: "single", attempt_index: 1, status: "success" });
      expect(row.latency_ms).toBeGreaterThanOrEqual(0);
    }
    // Red's latency audit carries the run id too (it used to carry none).
    const redLatency = listAudit(2000).filter((e) => e.kind === "llm_call_latency" && (e.payload as { step?: string }).step === "red");
    expect(redLatency.length).toBeGreaterThan(0);
    for (const row of redLatency) expect((row.payload as { runId?: string }).runId).toBe(result.runId);
    // Every proposal says how each seat's model was chosen, which attempt served, and what
    // handed off before it (policy namespace, like proposedByModel).
    for (const p of result.proposals) {
      expect(p.proposal.modelSelection?.green).toMatchObject({ mode: "single", attempt: 2, failoverFrom: "openrouter/openai/gpt-4.1-mini" });
      expect(p.proposal.modelSelection?.green?.set).toBeUndefined();
      if (p.proposal.redTeamVerdict?.available) {
        expect(p.proposal.modelSelection?.red).toMatchObject({ mode: "single", attempt: 1 });
        expect(p.proposal.modelSelection?.red?.failoverFrom).toBeUndefined();
      }
    }
  }, 30_000);

  it("flag ON: an HTTP-200 EMPTY body from the primary transparently fails over (provider glitch, not an HTTP error)", async () => {
    // Prod incident 2026-07-28..30: OpenRouter returned 200 with EMPTY content, which
    // isRetryableLlmError deliberately doesn't match, so the whole run failed even with a
    // healthy fallback configured. The empty body now fails over like any other transient
    // attempt failure, with an explicit reason on the failover audit row.
    vi.stubEnv("OPENROUTER_API_KEY", "test-openai-key");
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      if (href.includes("openrouter.ai") || href.includes("api.openai.com")) {
        if (requestedModel(init).includes("claude")) {
          return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "" } }] }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }
        return geminiOk();
      }
      if (href.includes("nasdaq.com")) return nasdaqRow();
      return new Response("not found", { status: 404 });
    });
    await setup(true);
    // Use a DISTINCT primary provider lane: the 429 test above legitimately parks the `openai`
    // lane in the provider-cooldown registry (llm_provider_cooldown_skip keys the underlying
    // provider from the model prefix), which would skip the primary attempt here entirely
    // instead of letting it return the empty body under test.
    const { setPolicy, getPolicy } = await import("../src/lib/db");
    setPolicy({ ...getPolicy("local"), llmModel: "openrouter/anthropic/claude-3-haiku" });
    const { runStrategyOnce } = await import("../src/lib/strategy");
    const { listAudit } = await import("../src/lib/db");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    const failoverRows = listAudit(5000).filter(
      (e) => (e.payload as { runId?: string })?.runId === result.runId && e.kind === "strategy_llm_failover"
    );
    expect(failoverRows.length).toBeGreaterThan(0);
    const bullFailover = failoverRows.find(
      (e) => (e.payload as { step?: string })?.step === "bull"
    );
    expect((bullFailover?.payload as { reason?: string })?.reason).toBe("empty_response");
    expect((bullFailover?.payload as { toModel?: string })?.toModel).toBe("google/gemini-4-hydrogen");
    const bullStep = result.llmSteps?.find((s) => s.step === "bull");
    expect(bullStep?.provider).toBe("gemini");
    // ST-4692 review (lead decision D8, finding class-stats-x1): the empty HTTP-200 is a billed
    // call that handed off, so its row says "error"; only the attempt that served says "success".
    const { getDb } = await import("../src/lib/db");
    const greenRows = getDb()
      .prepare("SELECT model, status, attempt_index, latency_ms FROM llm_usage WHERE run_id = ? AND context = 'strategy' ORDER BY rowid ASC")
      .all(result.runId) as Array<{ model: string; status: string; attempt_index: number; latency_ms: number | null }>;
    expect(greenRows.map((row) => [row.status, row.attempt_index])).toEqual([
      ["error", 1],
      ["success", 2]
    ]);
    expect(greenRows[0]!.model).toContain("claude");
    for (const row of greenRows) expect(row.latency_ms).toBeGreaterThanOrEqual(0);
  }, 30_000);

  it("flag ON: a malformed HTTP-200 JSON body from the primary fails over (same class as empty content)", async () => {
    // Issue #2577: Red Team already continued on malformed HTTP-200 content; Green/Bull's
    // response.json() throw was not retryable, so the run died on the primary.
    vi.stubEnv("OPENROUTER_API_KEY", "test-openai-key");
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      if (href.includes("openrouter.ai") || href.includes("api.openai.com")) {
        if (requestedModel(init).includes("claude")) {
          return new Response("{not-json", { status: 200, headers: { "content-type": "application/json" } });
        }
        return geminiOk();
      }
      if (href.includes("nasdaq.com")) return nasdaqRow();
      return new Response("not found", { status: 404 });
    });
    await setup(true);
    const { setPolicy, getPolicy } = await import("../src/lib/db");
    setPolicy({ ...getPolicy("local"), llmModel: "openrouter/anthropic/claude-3-haiku" });
    const { runStrategyOnce } = await import("../src/lib/strategy");
    const { listAudit } = await import("../src/lib/db");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    const failoverRows = listAudit(5000).filter(
      (e) => (e.payload as { runId?: string })?.runId === result.runId && e.kind === "strategy_llm_failover"
    );
    expect(failoverRows.length).toBeGreaterThan(0);
    const bullFailover = failoverRows.find((e) => (e.payload as { step?: string })?.step === "bull");
    expect((bullFailover?.payload as { reason?: string })?.reason).toBe("malformed_response");
    expect((bullFailover?.payload as { toModel?: string })?.toModel).toBe("google/gemini-4-hydrogen");
    const bullStep = result.llmSteps?.find((s) => s.step === "bull");
    expect(bullStep?.provider).toBe("gemini");
    // D8: the unreadable 200 is a failed attempt with its own row (no usage block, so no tokens).
    const { getDb } = await import("../src/lib/db");
    const greenRows = getDb()
      .prepare("SELECT status, attempt_index, prompt_tokens FROM llm_usage WHERE run_id = ? AND context = 'strategy' ORDER BY rowid ASC")
      .all(result.runId) as Array<{ status: string; attempt_index: number; prompt_tokens: number | null }>;
    expect(greenRows.map((row) => [row.status, row.attempt_index])).toEqual([
      ["error", 1],
      ["success", 2]
    ]);
    expect(greenRows[0]!.prompt_tokens).toBeNull();
  }, 30_000);

  it("a stored rotation sentinel in the Green fallback list is skipped, never sent as an empty model (sets-runtime-11)", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-openai-key");
    const greenModels: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      if (href.includes("openrouter.ai") || href.includes("api.openai.com")) {
        if (String(init?.body ?? "").includes("red_team_verdict")) return geminiRedOk();
        const model = requestedModel(init);
        greenModels.push(model);
        if (model.includes("gpt-")) return new Response("rate limited", { status: 429 });
        return geminiOk();
      }
      if (href.includes("nasdaq.com")) return nasdaqRow();
      return new Response("not found", { status: 404 });
    });
    await setup(false);
    const { setPolicy, getPolicy } = await import("../src/lib/db");
    // Written straight to storage: PUT /api/policy refuses this list now.
    setPolicy({
      ...getPolicy("local"),
      llmModel: "openrouter/openai/gpt-4.1-mini",
      llmFallbackModels: ["__rotate__", "openrouter/google/gemini-2.5-flash"],
      redTeamLlmModel: "openrouter/mistralai/mistral-small-2603"
    });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    expect(greenModels).not.toContain("");
    expect(greenModels.filter((model) => !model.includes("gpt-"))).toEqual(["google/gemini-4-hydrogen"]);
    for (const p of result.proposals) expect(p.proposal.proposedByModel).toBe("openrouter/google/gemini-2.5-flash");
  }, 30_000);

  it("a 200 whose text cannot be parsed into proposals is written as an error row (D8)", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-openai-key");
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      if (href.includes("openrouter.ai") || href.includes("api.openai.com")) {
        if (String(init?.body ?? "").includes("red_team_verdict")) return geminiRedOk();
        return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "no JSON here, only prose" } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      if (href.includes("nasdaq.com")) return nasdaqRow();
      return new Response("not found", { status: 404 });
    });
    await setup(false);
    const { setPolicy, getPolicy, getDb } = await import("../src/lib/db");
    setPolicy({ ...getPolicy("local"), llmModel: "openrouter/mistralai/mistral-medium-3-5", redTeamLlmModel: "openrouter/google/gemini-2.5-flash" });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.proposals).toHaveLength(0);
    const rows = getDb()
      .prepare("SELECT status, prompt_tokens FROM llm_usage WHERE run_id = ? AND context = 'strategy'")
      .all(result.runId) as Array<{ status: string; prompt_tokens: number | null }>;
    // The billed call keeps its tokens, but it was no usable answer.
    expect(rows).toEqual([{ status: "error", prompt_tokens: 10 }]);
  }, 30_000);

  it("latency_ms on a Green usage row covers reading the body, with no observability wrapper involved (class-stats-4)", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-openai-key");
    vi.stubEnv("SENTRY_DSN", "");
    const BODY_DELAY_MS = 250;
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      if (href.includes("openrouter.ai") || href.includes("api.openai.com")) {
        if (String(init?.body ?? "").includes("red_team_verdict")) return geminiRedOk();
        // Headers at once, the body a quarter of a second later: time to first byte is ~0.
        const payload = JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: PROPOSALS_JSON } }] });
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            setTimeout(() => {
              controller.enqueue(new TextEncoder().encode(payload));
              controller.close();
            }, BODY_DELAY_MS);
          }
        });
        return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
      }
      if (href.includes("nasdaq.com")) return nasdaqRow();
      return new Response("not found", { status: 404 });
    });
    await setup(false);
    const { setPolicy, getPolicy, getDb } = await import("../src/lib/db");
    setPolicy({ ...getPolicy("local"), llmModel: "openrouter/mistralai/mistral-medium-3-5", redTeamLlmModel: "openrouter/google/gemini-2.5-flash" });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    const row = getDb().prepare("SELECT latency_ms, status FROM llm_usage WHERE run_id = ? AND context = 'strategy'").get(result.runId) as
      | { latency_ms: number | null; status: string }
      | undefined;
    expect(row?.status).toBe("success");
    expect(row?.latency_ms ?? 0).toBeGreaterThanOrEqual(BODY_DELAY_MS - 20);
  }, 30_000);

  it("run_failed names OpenRouter credits exhausted when the cached check is below threshold", async () => {
    // Issue #2577 ask 2: empty-response deaths during a credits-low day should say so.
    vi.stubEnv("OPENROUTER_API_KEY", "test-openai-key");
    vi.stubEnv("OPENROUTER_LOW_CREDIT_USD", "3");
    const { __resetOpenRouterCreditCache } = await import("../src/lib/openrouter-credits");
    __resetOpenRouterCreditCache();
    vi.stubGlobal("fetch", async (url: string | URL | Request) => {
      const href = String(url);
      if (href.includes("/api/v1/credits") || href.endsWith("/credits")) {
        return new Response(JSON.stringify({ data: { total_credits: 10, total_usage: 9.88 } }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      if (href.includes("openrouter.ai") || href.includes("api.openai.com")) {
        return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      if (href.includes("nasdaq.com")) return nasdaqRow();
      return new Response("not found", { status: 404 });
    });
    await setup(false);
    // Distinct provider lane so the 429 test above cannot park this primary in cooldown.
    const { setPolicy, getPolicy } = await import("../src/lib/db");
    setPolicy({ ...getPolicy("local"), llmModel: "openrouter/anthropic/claude-3-haiku" });
    const { runStrategyOnce } = await import("../src/lib/strategy");
    const { listNotificationEvents } = await import("../src/lib/db");

    const result = await runStrategyOnce();

    expect(result.status).toBe("failed");
    expect(result.summary).toMatch(/Empty response returned from LLM API/);
    expect(result.summary).toMatch(/OpenRouter credits look exhausted \(\$0\.12 remaining; alert floor \$3\.00\)/);
    const failed = listNotificationEvents("local").filter((e) => e.type === "run_failed");
    expect(failed.length).toBeGreaterThan(0);
    expect(String((failed[0]?.payload as { summary?: string })?.summary ?? "")).toMatch(/credits look exhausted/);
  }, 30_000);

  it("a 400 Provider returned error on Green fails over and records each stored call", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-openai-key");
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    let greenCalls = 0;
    let redCalls = 0;
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      if (href.includes("openrouter.ai") || href.includes("api.openai.com") || href.includes("generativelanguage.googleapis.com")) {
        const bodyStr = init?.body ? String(init.body) : "";
        if (bodyStr.includes("red_team_verdict")) {
          redCalls += 1;
          return geminiRedOk();
        }
        const greenModel = requestedModel(init);
        if (greenModel.includes("claude") || greenModel.includes("gpt-")) {
          greenCalls += 1;
          return new Response(JSON.stringify({ error: { message: "Provider returned error", code: 400 } }), {
            status: 400,
            headers: { "content-type": "application/json" }
          });
        }
        greenCalls += 1;
        return geminiOk();
      }
      if (href.includes("nasdaq.com")) return nasdaqRow();
      return new Response("not found", { status: 404 });
    });
    await setup(true);
    const { setPolicy, getPolicy } = await import("../src/lib/db");
    setPolicy({ ...getPolicy("local"), llmModel: "openrouter/anthropic/claude-3-haiku" });
    const { runStrategyOnce } = await import("../src/lib/strategy");
    const { listAudit } = await import("../src/lib/db");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    const failoverRows = listAudit(5000).filter(
      (e) => (e.payload as { runId?: string })?.runId === result.runId && e.kind === "strategy_llm_failover"
    );
    expect(failoverRows.length).toBeGreaterThan(0);
    expect((failoverRows[0]?.payload as { httpStatus?: number })?.httpStatus).toBe(400);
    const bullLatency = listAudit(5000).filter(
      (e) =>
        (e.payload as { runId?: string; step?: string })?.runId === result.runId &&
        e.kind === "llm_call_latency" &&
        (e.payload as { step?: string }).step === "bull"
    );
    expect(bullLatency.length).toBeGreaterThanOrEqual(2);
    expect(bullLatency.map((e) => (e.payload as { status?: number }).status)).toContain(400);
    expect(result.proposals.length).toBeGreaterThan(0);
    for (const p of result.proposals) {
      expect(p.proposal.proposedByModel).toBe("openrouter/google/gemini-2.5-flash");
    }
    expect(redCalls).toBeGreaterThanOrEqual(1);
    expect(result.proposals.some((p) => p.proposal.redTeamVerdict?.available)).toBe(true);
    expect(greenCalls).toBeGreaterThanOrEqual(2);
  }, 30_000);

  it("flag OFF (default): a primary 429 is a hard failure — no failover, behavior unchanged", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-openai-key");
    vi.stubGlobal("fetch", async (url: string | URL | Request) => {
      const href = String(url);
      if ((href.includes("openrouter.ai") || href.includes("api.openai.com"))) return new Response("rate limited", { status: 429 });
      if (href.includes("nasdaq.com")) return nasdaqRow();
      return new Response("not found", { status: 404 });
    });
    await setup(false);
    const { runStrategyOnce } = await import("../src/lib/strategy");
    const { listAudit } = await import("../src/lib/db");

    const result = await runStrategyOnce();

    expect(result.status).toBe("failed");
    const runKinds = listAudit(500)
      .filter((e) => (e.payload as { runId?: string })?.runId === result.runId)
      .map((e) => e.kind);
    expect(runKinds).not.toContain("strategy_llm_failover");
  }, 30_000);
});

it("Code CLI primary never advances to a configured paid API fallback", async () => {
  vi.stubEnv("PRIMARY_USER_EMAIL", "owner@example.com");
  vi.stubEnv("CODE_CLI_ENABLED", "true");vi.stubEnv("CODE_CLI_OWNER_EMAIL","owner@example.com");
  vi.stubEnv("CODE_CLI_OWNER_USER_ID","local");vi.stubEnv("CODE_CLI_BROKER_URL","https://broker.internal/generate");
  vi.stubEnv("CODE_CLI_BROKER_TOKEN","test-broker-token");
  await setup(true);
  const {getPolicy,setPolicy,setUserSetting}=await import("../src/lib/db");
  setUserSetting("local","llm_route_minimax","code-cli");
  setPolicy({...getPolicy(),llmModel:"minimax-m3.1-flash",llmFallbackModels:["openrouter/google/gemini-2.5-flash"]});
  const paidCalls: string[]=[];let brokerCalls=0;
  vi.stubGlobal("fetch",async(url:string|URL|Request)=>{
    const href=String(url);
    if(href==="https://broker.internal/generate"){brokerCalls++;return new Response("unavailable",{status:503});}
    if(href.includes("openrouter.ai") || href.includes("api.openai.com") || href.includes("api.minimax.io")){paidCalls.push(href);return geminiOk();}
    if(href.includes("nasdaq.com"))return nasdaqRow();
    return new Response("not found",{status:404});
  });
  try {
    const {runStrategyOnce}=await import("../src/lib/strategy");const result=await runStrategyOnce();
    expect(brokerCalls).toBeGreaterThan(0);expect(paidCalls).toEqual([]);
    expect(result.proposals).toHaveLength(0);
  } finally { setUserSetting("local","llm_route_minimax","openrouter"); }
},30000);
