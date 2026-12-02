/**
 * ST-4692 addendum, Part W, group G-A (Green side and the run): the specific error is recorded,
 * through the real strategy loop with only the network mocked (today's production shape: two
 * Single Model seats with named fallbacks, all through OpenRouter).
 *
 *  - W3: a Green hop carries the request id and retry-after (HTTP), the thrown error with its cause
 *    code (transport), the stop reason, token counts and served model (empty), or a redacted body
 *    snippet (malformed).
 *  - W4: a reply with no usable proposals list writes strategy_bull_unparseable and the completed
 *    step says so; the run still degrades to zero proposals.
 *  - W9: a Green fallback dropped without a call writes llm_fallback_skipped.
 *  - W2: strategy_red_team_unavailable carries the models tried, the last model and provider, and
 *    the cause.
 *  - W12: a failed run's strategy_run audit carries errorName, phase, cause and a stack head; the
 *    OpenRouter credits hint is added only after an empty reply or an HTTP 402.
 *  - F1: a hold for want of an independent reviewer says "no independent reviewer" in every stored
 *    text (the routing note, the human-review summary and the decision reasons).
 *
 * Key-shaped strings here are plain low-entropy placeholders, never real keys.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_POLICY } from "../src/lib/defaults";
import { openRouterSlugFor } from "../src/lib/llm-model-catalog";
import type { TradingPolicy } from "../src/lib/types";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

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
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-strategy-error-capture-${randomUUID()}.db`)}`;
});

async function clearCooldowns(): Promise<void> {
  const { clearOpenRouterModelCooldowns } = await import("../src/lib/model-rotation");
  const { resetLlmProviderCooldownsForTests } = await import("../src/lib/llm-provider-cooldown");
  const { resetRotationFailureStreaksForTests } = await import("../src/lib/model-rotation-failure-streak");
  const { __resetOpenRouterCreditCache } = await import("../src/lib/openrouter-credits");
  clearOpenRouterModelCooldowns();
  resetLlmProviderCooldownsForTests();
  resetRotationFailureStreaksForTests();
  __resetOpenRouterCreditCache();
}

beforeEach(async () => {
  await clearCooldowns();
}, 120_000);

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await clearCooldowns();
});

const FAKE_KEY = `sk-or-v1-${"a".repeat(48)}`;

const GREEN = "claude-haiku-latest";
const RED = "gpt-6-luna";
const RED_FALLBACK = "mistral-small-latest";
const GREEN_OTHER_FALLBACK = "gemini-4-hydrogen";
const wire = (model: string): string => openRouterSlugFor(model);

const PROPOSALS_JSON = JSON.stringify({
  proposals: [
    {
      symbol: "AAPL",
      side: "buy",
      type: "market",
      dollarAmount: 500,
      timeInForce: "gfd",
      marketHours: "regular_hours",
      rationale: "Production-shape proposal.",
      tradeThesisTag: "Breakout",
      confidenceScore: 55
    }
  ]
});

function nasdaqRow(): Response {
  return new Response(
    JSON.stringify({ data: { asof: "2026-06-15", table: { rows: [{ symbol: "AAPL", lastsale: "$200", pctchange: "1%", volume: "1000000", marketCap: "3000000000000", sector: "Technology", industry: "Consumer Electronics" }] } } }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

function chat(content: string, extra: Record<string, unknown> = {}, finishReason = "stop"): Response {
  return new Response(JSON.stringify({ choices: [{ finish_reason: finishReason, message: { content } }], ...extra }), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

const greenOk = (): Response => chat(PROPOSALS_JSON);
const redOk = (): Response => chat(JSON.stringify({ verdict: "approve", reason: "Size is fine." }));

type Handler = (model: string) => Response | Promise<Response>;

/** Stub the network; a seat's call is recognised by the request's trace tag, as the provider sees it. */
function stubNetwork(handlers: { green: Handler; red: Handler; other?: (href: string) => Response | undefined }): { green: string[]; red: string[]; credits: number } {
  const seen = { green: [] as string[], red: [] as string[], credits: 0 };
  vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    if (href.includes("/api/v1/credits") || href.endsWith("/credits")) {
      seen.credits += 1;
      return new Response(JSON.stringify({ data: { total_credits: 10, total_usage: 9.88 } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const other = handlers.other?.(href);
    if (other) return other;
    if (href.includes("openrouter.ai") || href.includes("api.openai.com")) {
      let model = "";
      let feature = "";
      try {
        const parsed = JSON.parse(init?.body ? String(init.body) : "{}") as { model?: unknown; trace?: { feature?: unknown } };
        model = typeof parsed.model === "string" ? parsed.model : "";
        feature = typeof parsed.trace?.feature === "string" ? parsed.trace.feature : "";
      } catch {
        model = "";
      }
      if (model && feature === "red-team") {
        seen.red.push(model);
        return handlers.red(model);
      }
      if (model && feature === "green-team") {
        seen.green.push(model);
        return handlers.green(model);
      }
      return model ? chat("{}") : new Response("not found", { status: 404 });
    }
    if (href.includes("nasdaq.com")) return nasdaqRow();
    return new Response("not found", { status: 404 });
  });
  return seen;
}

async function setup(policy: Partial<TradingPolicy>): Promise<void> {
  vi.stubEnv("OPENROUTER_API_KEY", "test-openrouter-key");
  vi.stubEnv("OPENROUTER_LOW_CREDIT_USD", "3");
  const { setPolicy, upsertConnectedAccount, setActiveConnectedAccount, upsertUserApiKey } = await import("../src/lib/db");
  upsertUserApiKey("local", "openrouter", "test-openrouter-key", "fixture");
  const accountId = randomUUID();
  upsertConnectedAccount({ id: accountId, userId: "local", broker: "test", environment: "paper", accountNumber: "TEST", label: "Error Capture", isActive: true });
  setActiveConnectedAccount(accountId);
  setPolicy({
    ...DEFAULT_POLICY,
    systemState: "active",
    includedIndices: [],
    additionalSymbols: ["AAPL"],
    strategyAuthority: "decide",
    llmModel: GREEN,
    redTeamLlmModel: RED,
    llmFallbackModels: [GREEN_OTHER_FALLBACK],
    redTeamFallbackModels: [RED_FALLBACK],
    ...policy
  });
}

async function runAudits(runId: string, kind: string): Promise<Array<Record<string, unknown>>> {
  const { listAudit } = await import("../src/lib/db");
  return listAudit(8000)
    .filter((event) => event.kind === kind && (event.payload as { runId?: string })?.runId === runId)
    .map((event) => event.payload as Record<string, unknown>);
}

function expectNoSecrets(value: unknown): void {
  const text = JSON.stringify(value);
  expect(text).not.toContain(FAKE_KEY);
  expect(text).not.toContain("a".repeat(40));
}

describe("W3: a Green failover hop records the specific error", () => {
  it("an HTTP hop adds the request id and retry-after beside the provider detail", async () => {
    stubNetwork({
      green: (model) =>
        model === wire(GREEN)
          ? new Response(JSON.stringify({ error: { message: `Rate limit for key ${FAKE_KEY}`, code: 429 } }), { status: 429, headers: { "content-type": "application/json", "x-request-id": "req_green_429", "retry-after": "30" } })
          : greenOk(),
      red: () => redOk()
    });
    await setup({});
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    const hops = await runAudits(result.runId, "strategy_llm_failover");
    expect(hops).toHaveLength(1);
    expect(hops[0]).toMatchObject({ httpStatus: 429, providerRequestId: "req_green_429", retryAfter: "30" });
    expect(String(hops[0]!.providerDetail)).toContain("Rate limit for key");
    expectNoSecrets(hops[0]);
  }, 120_000);

  it("a transport hop adds errorMessage with the cause code", async () => {
    stubNetwork({
      green: (model) => {
        if (model === wire(GREEN)) {
          throw new TypeError("fetch failed", { cause: Object.assign(new Error(`connect via ${FAKE_KEY}`), { code: "UND_ERR_CONNECT_TIMEOUT" }) });
        }
        return greenOk();
      },
      red: () => redOk()
    });
    await setup({});
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    const hops = await runAudits(result.runId, "strategy_llm_failover");
    expect(hops).toHaveLength(1);
    expect(hops[0]).toMatchObject({ reason: "transport_or_timeout" });
    expect(String(hops[0]!.errorMessage)).toContain("TypeError: fetch failed");
    expect(String(hops[0]!.errorMessage)).toContain("UND_ERR_CONNECT_TIMEOUT");
    expectNoSecrets(hops[0]);
  }, 120_000);

  it("an empty hop adds the stop reason, completion and reasoning tokens, the served model and the generation id", async () => {
    stubNetwork({
      green: (model) =>
        model === wire(GREEN)
          ? chat("", { id: "gen-empty-1", model: "anthropic/claude-haiku-4.5", usage: { prompt_tokens: 100, completion_tokens: 0, completion_tokens_details: { reasoning_tokens: 900 } } }, "content_filter")
          : greenOk(),
      red: () => redOk()
    });
    await setup({});
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    const hops = await runAudits(result.runId, "strategy_llm_failover");
    expect(hops).toHaveLength(1);
    expect(hops[0]).toMatchObject({
      reason: "empty_response",
      finishReason: "content_filter",
      completionTokens: 0,
      reasoningTokens: 900,
      servedModel: "anthropic/claude-haiku-4.5",
      providerRequestId: "gen-empty-1"
    });
  }, 120_000);

  it("a malformed hop adds a short redacted body snippet with no HTML", async () => {
    stubNetwork({
      green: (model) =>
        model === wire(GREEN)
          ? new Response(`<html><body><h1>502 Bad Gateway</h1> upstream key ${FAKE_KEY} ${"z ".repeat(400)}</body></html>`, { status: 200, headers: { "content-type": "text/html", "x-request-id": "req_malformed_1" } })
          : greenOk(),
      red: () => redOk()
    });
    await setup({});
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    const hops = await runAudits(result.runId, "strategy_llm_failover");
    expect(hops).toHaveLength(1);
    expect(hops[0]).toMatchObject({ reason: "malformed_response", providerRequestId: "req_malformed_1" });
    const snippet = String(hops[0]!.bodySnippet);
    expect(snippet).toContain("502 Bad Gateway");
    expect(snippet).not.toMatch(/<\/?[a-z]+>/i);
    expect(snippet.length).toBeLessThanOrEqual(303);
    expectNoSecrets(hops[0]);
  }, 120_000);
});

describe("W4: a reply with no usable proposals list is recorded as such", () => {
  it("an unparseable reply writes strategy_bull_unparseable and the completed step says so; zero proposals as before", async () => {
    // Strict parse fails (trailing comma) and the reply carries two proposals blocks, so repair is
    // refused: the run degrades to zero proposals exactly as before.
    const garbled = `{"proposals": [{"symbol": "AAPL", "note": "${FAKE_KEY}",}]} {"proposals": []}`;
    stubNetwork({ green: () => chat(garbled), red: () => redOk() });
    await setup({});
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    expect(result.proposals).toEqual([]);
    const rows = await runAudits(result.runId, "strategy_bull_unparseable");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ runId: result.runId, provider: "openrouter", model: wire(GREEN), finishReason: "stop" });
    expect(String(rows[0]!.textSnippet)).toContain('{"proposals"');
    expect(String(rows[0]!.errorMessage)).toContain("proposals blocks");
    expectNoSecrets(rows[0]);
    const steps = await runAudits(result.runId, "llm_step");
    const completed = steps.find((step) => step.status === "completed");
    expect(completed?.proposalCount).toBe(0);
    expect(String(completed?.reason)).toContain("Green Team reply could not be parsed");
    expect(String(completed?.reason)).not.toContain("carried no proposals list");
  }, 120_000);

  it("a reply that parses to something with no proposals list is recorded the same way", async () => {
    stubNetwork({ green: () => chat(JSON.stringify({ ideas: [] })), red: () => redOk() });
    await setup({});
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    const rows = await runAudits(result.runId, "strategy_bull_unparseable");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.errorMessage).toBe("The reply parsed but carried no proposals list.");
    // The completed step names the same cause: the reply parsed, it simply had no list.
    const completed = (await runAudits(result.runId, "llm_step")).find((step) => step.status === "completed");
    expect(completed?.proposalCount).toBe(0);
    expect(String(completed?.reason)).toContain("Green Team reply parsed but carried no proposals list");
    expect(String(completed?.reason)).not.toContain("could not be parsed");
  }, 120_000);

  it("a reply that parses only after repair, with no proposals list, names the same cause", async () => {
    // Unquoted key and a trailing comma: strict parse fails, the ambiguity guards pass (no
    // proposals key, nothing after the first block), and the repaired object has no list.
    stubNetwork({ green: () => chat("{ideas: [],}"), red: () => redOk() });
    await setup({});
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    expect(result.proposals).toEqual([]);
    const rows = await runAudits(result.runId, "strategy_bull_unparseable");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.errorMessage).toBe("The reply parsed but carried no proposals list.");
    const completed = (await runAudits(result.runId, "llm_step")).find((step) => step.status === "completed");
    expect(String(completed?.reason)).toContain("Green Team reply parsed but carried no proposals list");
    expect(String(completed?.reason)).not.toContain("could not be parsed");
  }, 120_000);

  it("an explicit empty proposals list is a real 'no trades' answer: no unparseable record, no reason", async () => {
    stubNetwork({ green: () => chat(JSON.stringify({ proposals: [] })), red: () => redOk() });
    await setup({});
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    expect(await runAudits(result.runId, "strategy_bull_unparseable")).toEqual([]);
    const completed = (await runAudits(result.runId, "llm_step")).find((step) => step.status === "completed");
    expect(completed).not.toHaveProperty("reason");
  }, 120_000);
});

describe("W9: a Green fallback dropped without a call is recorded", () => {
  it("an unready route writes llm_fallback_skipped, and the old skip row now names its run", async () => {
    stubNetwork({ green: () => greenOk(), red: () => redOk() });
    await setup({ llmFallbackModels: ["meta-llama/llama-4-maverick"] });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("completed");
    expect(await runAudits(result.runId, "llm_fallback_skipped")).toEqual([
      { runId: result.runId, seat: "green", model: "meta-llama/llama-4-maverick", reason: "route_unavailable", step: "bull" }
    ]);
    const skip = (await runAudits(result.runId, "strategy_llm_failover")).find((row) => row.action === "skip");
    expect(skip).toMatchObject({ reason: "model_unavailable", model: "meta-llama/llama-4-maverick", step: "bull" });
  }, 120_000);
});

describe("W9: a Green fallback with no key is recorded too", () => {
  it("writes llm_fallback_skipped with reason no_key (it used to leave no record at all)", async () => {
    // Only an OpenAI key: Green goes direct to OpenAI, the Mistral fallback has no key.
    const userId = "local";
    const { setPolicy, upsertConnectedAccount, setActiveConnectedAccount, upsertUserApiKey } = await import("../src/lib/db");
    const { deleteUserApiKey } = await import("../src/lib/db-api-keys");
    deleteUserApiKey(userId, "openrouter");
    upsertUserApiKey(userId, "openai", "test-openai-key", "fixture");
    const accountId = randomUUID();
    upsertConnectedAccount({ id: accountId, userId, broker: "test", environment: "paper", accountNumber: "TEST", label: "W9", isActive: true });
    setActiveConnectedAccount(accountId, userId);
    setPolicy(
      {
        ...DEFAULT_POLICY,
        systemState: "active",
        includedIndices: [],
        additionalSymbols: ["AAPL"],
        strategyAuthority: "decide",
        llmModel: "gpt-4.1-mini",
        redTeamLlmModel: "gpt-4o-mini",
        llmFallbackModels: ["mistral-large-latest"],
        redTeamFallbackModels: []
      },
      userId
    );
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      if (href.includes("api.openai.com")) {
        const body = init?.body ? String(init.body) : "";
        return body.includes("red_team_verdict") ? redOk() : body.includes("trade_proposals") ? greenOk() : chat("{}");
      }
      if (href.includes("nasdaq.com")) return nasdaqRow();
      return new Response("not found", { status: 404 });
    });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    try {
      const result = await runStrategyOnce(userId);

      expect(result.status).toBe("completed");
      expect(await runAudits(result.runId, "llm_fallback_skipped")).toEqual([
        { runId: result.runId, seat: "green", model: "mistral-large-latest", reason: "no_key", step: "bull" }
      ]);
    } finally {
      // Later tests run through OpenRouter again (their setup stores that key).
      deleteUserApiKey(userId, "openai");
    }
  }, 120_000);
});

describe("W2: strategy_red_team_unavailable says why", () => {
  it("records the models tried, the last model and provider, and the redacted cause; the hold is unchanged", async () => {
    stubNetwork({
      green: () => greenOk(),
      red: () => {
        throw new TypeError(`fetch failed ${FAKE_KEY}`, { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) });
      }
    });
    await setup({ redTeamFallbackModels: [] });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    const held = await runAudits(result.runId, "strategy_red_team_unavailable");
    expect(held.length).toBeGreaterThan(0);
    expect(held[0]).toMatchObject({
      failureKind: "provider_error",
      heldForHuman: true,
      triedModels: [wire(RED)],
      model: wire(RED),
      provider: "openrouter",
      errorName: "TypeError"
    });
    expect(String(held[0]!.cause)).toContain("ECONNRESET");
    expect(String(held[0]!.reason)).toContain("ECONNRESET");
    expectNoSecrets(held[0]);
    for (const p of result.proposals) {
      expect(p.proposal.redTeamVerdict?.available).toBe(false);
      expect(p.status).not.toBe("filled");
      // The verdict persisted on the proposal keeps its old shape: no diagnostics field.
      expect(p.proposal.redTeamVerdict).not.toHaveProperty("diagnostics");
      expectNoSecrets(p.proposal.redTeamVerdict);
    }
  }, 120_000);
});

describe("W12: a failed run records what failed and where; the credits hint follows only credits symptoms", () => {
  it("a Green transport failure: errorName, phase green, cause and a file-names-only stack head; no credits lookup", async () => {
    const seen = stubNetwork({
      green: () => {
        throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" }) });
      },
      red: () => redOk()
    });
    await setup({});
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("failed");
    // The credits balance is low, but this was not a credits failure: no hint, no lookup.
    expect(result.summary).not.toMatch(/credits look exhausted/);
    expect(seen.credits).toBe(0);
    const runAudit = (await runAudits(result.runId, "strategy_run"))[0]!;
    expect(runAudit).toMatchObject({ status: "failed", errorName: "TypeError", phase: "green" });
    expect(String(runAudit.cause)).toContain("UND_ERR_CONNECT_TIMEOUT");
    const stackHead = String(runAudit.stackHead);
    expect(stackHead).toMatch(/^[A-Za-z0-9._-]+:\d+( < [A-Za-z0-9._-]+:\d+){0,2}$/);
    // The returned result, which callers read, has no new fields.
    expect(result).not.toHaveProperty("phase");
    expect(result).not.toHaveProperty("errorName");
  }, 120_000);

  it("an HTTP 402 across the chain still names the exhausted credits", async () => {
    stubNetwork({
      green: () => new Response(JSON.stringify({ error: { message: "Insufficient credits", code: 402 } }), { status: 402, headers: { "content-type": "application/json" } }),
      red: () => redOk()
    });
    await setup({});
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(result.status).toBe("failed");
    expect(result.summary).toMatch(/OpenRouter credits look exhausted/);
    const runAudit = (await runAudits(result.runId, "strategy_run"))[0]!;
    expect(runAudit).toMatchObject({ status: "failed", phase: "green" });
  }, 120_000);
});

describe("F1: a hold for want of an independent reviewer says so in every stored text", () => {
  it("the routing note, the human-review summary and the decision reasons say 'no independent reviewer'", async () => {
    const seen = stubNetwork({
      green: (model) => (model === wire(GREEN) ? new Response("rate limited", { status: 429 }) : greenOk()),
      red: () => redOk()
    });
    // Green's named list holds ONLY Red's model, and Red has no fallback: the D1 hold.
    await setup({ llmFallbackModels: [RED], redTeamFallbackModels: [] });
    const { runStrategyOnce } = await import("../src/lib/strategy");

    const result = await runStrategyOnce();

    expect(seen.red).toEqual([]);
    expect(result.proposals.length).toBeGreaterThan(0);
    for (const p of result.proposals) {
      expect(p.proposal.redTeamVerdict?.available).toBe(false);
      expect(p.proposal.rationale).toContain("RED TEAM FAILED (no independent reviewer)");
      expect(p.proposal.rationale).not.toContain("(not configured)");
      const summary = p.proposal.humanReviewReasons?.find((reason) => reason.code === "initial_red_team")?.summary ?? "";
      expect(summary).toContain("(no independent reviewer)");
      expect(summary).not.toContain("(not configured)");
      expect(p.reasons.join(" ")).toContain("(no independent reviewer)");
      expect(p.reasons.join(" ")).not.toContain("(not configured)");
      // The STORED decision's reasons, which the approval card and the decision ledger read.
      const { getProposal } = await import("../src/lib/db-proposals");
      const stored = getProposal(String(p.id), "local");
      expect(stored?.decision.reasons.some((reason) => reason.startsWith("Red Team review unavailable (no independent reviewer):"))).toBe(true);
      expect(stored?.decision.reasons.join(" ")).not.toContain("(not configured)");
    }
  }, 120_000);
});
