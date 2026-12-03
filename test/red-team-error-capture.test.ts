/**
 * ST-4692 addendum, Part W, group G-A (Red side): the specific error is recorded.
 *
 *  - The pure capture helpers (red-team.ts): a thrown error keeps its cause code, every string is
 *    redacted, one line and capped, a stack head is file names and line numbers only.
 *  - W1: a Red failover hop carries the provider's own text, its request id and retry-after (HTTP),
 *    or the thrown error with its cause code (transport).
 *  - W2: an unavailable review keeps the models tried, the last model and provider, the HTTP status,
 *    `billing`, and for the catch-all the thrown cause and which timeout fired.  failureKind and the
 *    routing are unchanged.
 *  - W9: a Red fallback dropped for a missing key or an unready route is recorded once per run.
 *
 * Key-shaped strings in these fixtures are plain low-entropy placeholders, never real keys.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_POLICY } from "../src/lib/defaults";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const originalEnv = {
  DATABASE_URL: process.env.DATABASE_URL,
  OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
  OPENROUTER_API_URL: process.env.OPENROUTER_API_URL,
  OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  OPENAI_API_URL: process.env.OPENAI_API_URL,
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  MISTRAL_API_KEY: process.env.MISTRAL_API_KEY,
  GEMINI_API_KEY: process.env.GEMINI_API_KEY,
  XAI_API_KEY: process.env.XAI_API_KEY,
  DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY
};
afterAll(() => {
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-red-error-capture-${randomUUID()}.db`)}`;
});

const ENV_KEYS = ["OPENAI_API_KEY", "OPENAI_API_URL", "OPENROUTER_API_KEY", "OPENROUTER_API_URL", "ANTHROPIC_API_KEY", "MISTRAL_API_KEY", "GEMINI_API_KEY", "XAI_API_KEY", "DEEPSEEK_API_KEY"];

beforeEach(async () => {
  const { clearOpenRouterModelCooldowns } = await import("../src/lib/model-rotation");
  const { resetLlmProviderCooldownsForTests } = await import("../src/lib/llm-provider-cooldown");
  const { resetRotationFailureStreaksForTests } = await import("../src/lib/model-rotation-failure-streak");
  clearOpenRouterModelCooldowns();
  resetLlmProviderCooldownsForTests();
  resetRotationFailureStreaksForTests();
}, 120_000);

afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of ENV_KEYS) delete process.env[key];
});

/** A key-shaped placeholder (low entropy): it must never survive into a recorded field. */
const FAKE_KEY = `sk-or-v1-${"a".repeat(48)}`;
const FAKE_TOKEN_RUN = "b".repeat(44);

const buyProposal = (overrides: Record<string, unknown> = {}): any => ({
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
});

const PRIMARY = "mistralai/mistral-medium-3.5";
const FALLBACK = "anthropic/claude-opus-4-8";
/** The primary as the provider sees it (OpenRouter normalizes the dot). */
const WIRE_PRIMARY = "mistralai/mistral-medium-3-5";

async function setupOpenRouter(accountNumber: string, redTeamFallbackModels: string[]) {
  const { setPolicy, setStrategyPrompt } = await import("../src/lib/db");
  process.env.OPENROUTER_API_KEY = "test-key";
  process.env.OPENROUTER_API_URL = "https://openrouter.ai/v1/chat/completions";
  setPolicy({ ...DEFAULT_POLICY, accountNumber, llmModel: "openai/gpt-4.1-mini", redTeamLlmModel: PRIMARY, redTeamFallbackModels });
  setStrategyPrompt("BASE STRATEGY");
}

function jsonResponse(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

const approve = (): Response => jsonResponse({ choices: [{ message: { content: JSON.stringify({ verdict: "approve", reason: "Fine." }) } }] }, 200);

function modelOf(init?: RequestInit): string {
  try {
    return (JSON.parse(String(init?.body ?? "{}")) as { model?: string }).model ?? "";
  } catch {
    return "";
  }
}

async function auditsOf(kind: string, runId?: string): Promise<Array<Record<string, unknown>>> {
  const { listAudit } = await import("../src/lib/db");
  return listAudit(5000)
    .filter((event) => event.kind === kind && (runId === undefined || (event.payload as { runId?: string })?.runId === runId))
    .map((event) => event.payload as Record<string, unknown>);
}

function expectNoSecrets(value: unknown): void {
  const text = JSON.stringify(value);
  expect(text).not.toContain(FAKE_KEY);
  expect(text).not.toContain("a".repeat(40));
  expect(text).not.toContain(FAKE_TOKEN_RUN);
  expect(text).not.toMatch(/Bearer [A-Za-z0-9]{8,}/);
}

describe("capture helpers (pure)", () => {
  it("describeThrownLlmError keeps the cause code and message, so 'fetch failed' says why", async () => {
    const { describeThrownLlmError } = await import("../src/lib/red-team");
    const cause = Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" });
    const text = describeThrownLlmError(new TypeError("fetch failed", { cause }));
    expect(text).toBe("TypeError: fetch failed (cause: UND_ERR_CONNECT_TIMEOUT Error: Connect Timeout Error)");
  });

  it("describeThrownLlmError redacts keys, strips HTML, stays on one line and is capped at 500", async () => {
    const { describeThrownLlmError, RECORDED_ERROR_DETAIL_MAX } = await import("../src/lib/red-team");
    const error = new Error(`<html><b>Bad</b> key ${FAKE_KEY}\nAuthorization: Bearer abcdefghijklmnop\ntoken=${FAKE_TOKEN_RUN} ${"x ".repeat(400)}</html>`);
    const text = describeThrownLlmError(error);
    expectNoSecrets(text);
    expect(text).not.toMatch(/<\/?[a-z]+>/i);
    expect(text).not.toContain("\n");
    expect(text.length).toBeLessThanOrEqual(RECORDED_ERROR_DETAIL_MAX + 3);
    expect(text.startsWith("Error: Bad key")).toBe(true);
  });

  it("llmTimeoutFacts tells the soft wall from the hard cap", async () => {
    const { llmTimeoutFacts } = await import("../src/lib/red-team");
    expect(llmTimeoutFacts(new DOMException("Strategy LLM soft timeout after 1234ms", "TimeoutError"), 1234)).toEqual({ timedOut: "soft", timeoutMs: 1234 });
    expect(llmTimeoutFacts(new DOMException("The operation was aborted due to timeout", "TimeoutError"), 150_000)).toEqual({ timedOut: "hard", timeoutMs: 300_000 });
    expect(llmTimeoutFacts(new DOMException("The operation was aborted", "AbortError"), 200_000)).toEqual({ timedOut: "hard", timeoutMs: 400_000 });
    expect(llmTimeoutFacts(new TypeError("fetch failed"), 150_000)).toBeUndefined();
  });

  it("llmFailedResponseFacts reads the request id and retry-after, and never lets a key-shaped id through", async () => {
    const { llmFailedResponseFacts } = await import("../src/lib/red-team");
    expect(llmFailedResponseFacts(new Response("x", { status: 429, headers: { "x-request-id": "req_123", "retry-after": "7" } }))).toEqual({ providerRequestId: "req_123", retryAfter: "7" });
    const dated = llmFailedResponseFacts(new Response("x", { status: 503, headers: { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" } }));
    expect(dated).toEqual({ retryAfter: "Wed, 21 Oct 2026 07:28:00 GMT" });
    expect(llmFailedResponseFacts(new Response("x", { status: 400 }), JSON.stringify({ id: "gen-1764512345-AbCd", error: { message: "bad" } }))).toEqual({ providerRequestId: "gen-1764512345-AbCd" });
    const keyed = llmFailedResponseFacts(new Response("x", { status: 401, headers: { "x-request-id": FAKE_KEY } }));
    expectNoSecrets(keyed);
    // A response double with no headers yields nothing instead of throwing.
    expect(llmFailedResponseFacts({ status: 500 })).toEqual({});
    expect(llmFailedResponseFacts(undefined)).toEqual({});
  });

  it("llmHttpFailureFacts redacts the provider detail and flags billing as the cooldown classifies it", async () => {
    const { llmHttpFailureFacts } = await import("../src/lib/red-team");
    const credits = llmHttpFailureFacts(
      new Response("x", { status: 402 }),
      JSON.stringify({ error: { message: `Insufficient credits for key ${FAKE_KEY}`, code: 402 } }),
      "openai/gpt-6-luna"
    );
    expect(credits).toMatchObject({ httpStatus: 402, billing: true });
    expect(credits.providerDetail).toContain("HTTP 402");
    expect(credits.providerDetail).toContain("Insufficient credits");
    expectNoSecrets(credits);
    expect(llmHttpFailureFacts(new Response("x", { status: 400 }), "Please resolve your billing to restore access.", "m").billing).toBe(true);
    expect(llmHttpFailureFacts(new Response("x", { status: 429 }), "rate limited", "m").billing).toBeUndefined();
  });

  it("llmHttpFailureFacts bounds a long provider detail at 500 characters as one closed block (G-A optional)", async () => {
    const { llmHttpFailureFacts } = await import("../src/lib/red-team");
    const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");
    const body = JSON.stringify({
      error: { message: `upstream overloaded ${words(120)}`, code: 503, metadata: { provider_name: "SomeUpstream", raw: `raw ${words(120)}` } }
    });
    const facts = llmHttpFailureFacts(new Response("x", { status: 503 }), body, "openai/gpt-6-luna");
    expect(facts.providerDetail).toBeDefined();
    expect(facts.providerDetail!.startsWith("[provider detail: HTTP 503")).toBe(true);
    // The old cap (recordedErrorText) allowed 503 characters and cut the closing "]".
    expect(facts.providerDetail!.length).toBeLessThanOrEqual(500);
    expect(facts.providerDetail!.endsWith("...]")).toBe(true);
    // `cause` reads the same bounded text.
    expect(facts.cause).toBe(facts.providerDetail);
    // A short detail is unchanged and still closed.
    const short = llmHttpFailureFacts(new Response("x", { status: 500 }), JSON.stringify({ error: { message: "boom" } }), "m");
    expect(short.providerDetail).toBe('[provider detail: HTTP 500; model m; message "boom"]');
  });

  it("stackHeadOf keeps file names and line numbers only: no directories, no function names, no message", async () => {
    const { stackHeadOf } = await import("../src/lib/red-team");
    const error = new Error(`boom ${FAKE_KEY}`);
    error.stack = [
      `TypeError: boom ${FAKE_KEY}`,
      "    at runStrategyOnce (/mnt/fleet-extra/apps/lanes/x/src/lib/strategy.ts:5431:11)",
      "    at async debateProposal (file:///app/.next/server/chunks/1234.js:1:56789)",
      "    at new Promise (<anonymous>)",
      "    at process.processTicksAndRejections (node:internal/process/task_queues:103:5)",
      "    at C:\\work\\src\\lib\\red-team.ts:20:3"
    ].join("\n");
    const head = stackHeadOf(error);
    expect(head).toBe("strategy.ts:5431 < 1234.js:1 < task_queues:103");
    expect(head).not.toContain("/");
    expect(head).not.toContain("runStrategyOnce");
    expectNoSecrets(head);
    expect(stackHeadOf({})).toBeUndefined();
  });

  it("stackHeadOf drops a frame line forged by a multi-line message that carries a key", async () => {
    const { stackHeadOf } = await import("../src/lib/red-team");
    const error = new Error("boom");
    error.stack = [
      "Error: boom",
      `    at ${FAKE_KEY}:12`,
      `    at x (${FAKE_KEY}.ts:7:1)`,
      "    at runStrategyOnce (/srv/app/src/lib/strategy.ts:5431:11)"
    ].join("\n");
    const head = stackHeadOf(error);
    expect(head).toBe("strategy.ts:5431");
    expectNoSecrets(head);
  });
});

describe("W1: a Red failover hop records the specific error", () => {
  it("an HTTP hop carries providerDetail, the request id and retry-after, redacted", async () => {
    const { debateProposal } = await import("../src/lib/red-team");
    await setupOpenRouter("RT_W1_HTTP", [FALLBACK]);
    const runId = `run-w1-http-${randomUUID()}`;
    vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) => {
      if (modelOf(init).includes("claude")) return approve();
      return jsonResponse({ error: { message: `Rate limit reached for key ${FAKE_KEY}`, code: 429 } }, 429, { "x-request-id": "req_w1_429", "retry-after": "12" });
    });

    const result = await debateProposal(buyProposal(), undefined, "local", undefined, { runId });

    expect(result.available).toBe(true);
    const hops = await auditsOf("red_team_llm_failover", runId);
    expect(hops).toHaveLength(1);
    expect(hops[0]).toMatchObject({ httpStatus: 429, providerRequestId: "req_w1_429", retryAfter: "12" });
    expect(String(hops[0]!.providerDetail)).toContain("Rate limit reached");
    expect(String(hops[0]!.providerDetail)).toContain("HTTP 429");
    expectNoSecrets(hops[0]);
  });

  it("a thrown hop carries errorMessage with the cause code, redacted", async () => {
    const { debateProposal } = await import("../src/lib/red-team");
    await setupOpenRouter("RT_W1_THROWN", [FALLBACK]);
    const runId = `run-w1-thrown-${randomUUID()}`;
    vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) => {
      if (modelOf(init).includes("claude")) return approve();
      throw new TypeError("fetch failed", { cause: Object.assign(new Error(`connect to proxy with ${FAKE_KEY}`), { code: "UND_ERR_CONNECT_TIMEOUT" }) });
    });

    const result = await debateProposal(buyProposal(), undefined, "local", undefined, { runId });

    expect(result.available).toBe(true);
    const hops = await auditsOf("red_team_llm_failover", runId);
    expect(hops).toHaveLength(1);
    expect(hops[0]).toMatchObject({ reason: "transport_or_timeout" });
    expect(String(hops[0]!.errorMessage)).toContain("UND_ERR_CONNECT_TIMEOUT");
    expect(String(hops[0]!.errorMessage)).toContain("TypeError: fetch failed");
    expectNoSecrets(hops[0]);
  });
});

describe("W2: an unavailable review keeps its cause; failureKind and routing do not change", () => {
  it("the catch-all keeps the thrown cause (name, message, cause code) instead of only 'errored out'", async () => {
    const { debateProposal } = await import("../src/lib/red-team");
    await setupOpenRouter("RT_W2_THROWN", []);
    vi.stubGlobal("fetch", async () => {
      throw new TypeError(`fetch failed for ${FAKE_KEY}`, { cause: Object.assign(new Error("getaddrinfo ENOTFOUND openrouter.ai"), { code: "ENOTFOUND" }) });
    });

    const result = await debateProposal(buyProposal(), undefined);

    expect(result.available).toBe(false);
    expect(result.rejected).toBe(false);
    expect(result.failureKind).toBe("provider_error");
    expect(result.reason.startsWith("Red Team review errored out: TypeError: fetch failed")).toBe(true);
    expect(result.reason).toContain("ENOTFOUND");
    expect(result.diagnostics).toMatchObject({
      triedModels: [WIRE_PRIMARY],
      model: WIRE_PRIMARY,
      provider: "openrouter",
      errorName: "TypeError"
    });
    expect(result.diagnostics?.errorMessage).toContain("ENOTFOUND");
    expect(result.diagnostics?.cause).toContain("ENOTFOUND");
    expectNoSecrets(result);
  });

  it("a soft timeout says so, with its bound, and stays failureKind timeout", async () => {
    const { debateProposal } = await import("../src/lib/red-team");
    await setupOpenRouter("RT_W2_SOFT", []);
    vi.stubGlobal("fetch", async () => {
      throw new DOMException("Strategy LLM soft timeout after 1234ms", "TimeoutError");
    });

    const result = await debateProposal(buyProposal(), undefined);

    expect(result.failureKind).toBe("timeout");
    expect(result.reason).toMatch(/^Red Team review errored out \(soft timeout after 1234 ms\): TimeoutError: Strategy LLM soft timeout after 1234ms\./);
    expect(result.diagnostics).toMatchObject({ timedOut: "soft", timeoutMs: 1234, errorName: "TimeoutError" });
  });

  it("an HTTP 402 records billing, the status and the provider detail; failureKind stays provider_error", async () => {
    const { debateProposal } = await import("../src/lib/red-team");
    await setupOpenRouter("RT_W2_402", []);
    vi.stubGlobal("fetch", async () => jsonResponse({ error: { message: `Insufficient credits (key ${FAKE_KEY})`, code: 402 } }, 402));

    const result = await debateProposal(buyProposal(), undefined);

    expect(result.available).toBe(false);
    expect(result.failureKind).toBe("provider_error");
    expect(result.diagnostics).toMatchObject({ httpStatus: 402, billing: true, triedModels: [WIRE_PRIMARY], model: WIRE_PRIMARY, provider: "openrouter" });
    expect(result.diagnostics?.providerDetail).toContain("Insufficient credits");
    expectNoSecrets(result.diagnostics);
  });

  it("a throw before any reviewer is called (the daily LLM budget) still names the error, with no models tried", async () => {
    const { debateProposal } = await import("../src/lib/red-team");
    const { recordLlmUsage } = await import("../src/lib/llm-usage");
    await setupOpenRouter("RT_W2_BUDGET", []);
    vi.stubEnv("TRIGGER_LLM_DAILY_COST_BUDGET_USD", "0.01");
    const userId = `budget-user-${randomUUID()}`;
    recordLlmUsage({ userId, provider: "openrouter", model: "openai/gpt-4.1-mini", context: "strategy", keySource: "user", billedCostUsd: 1 });
    let fetched = false;
    vi.stubGlobal("fetch", async () => {
      fetched = true;
      return approve();
    });

    try {
      const result = await debateProposal(buyProposal(), undefined, userId, { ...DEFAULT_POLICY, accountNumber: "RT_W2_BUDGET", llmModel: "openai/gpt-4.1-mini", redTeamLlmModel: PRIMARY, redTeamFallbackModels: [] });

      expect(fetched).toBe(false);
      expect(result.available).toBe(false);
      expect(result.failureKind).toBe("provider_error");
      expect(result.diagnostics?.errorName).toBe("LlmBudgetExceededError");
      expect(result.diagnostics?.errorMessage).toContain("LlmBudgetExceededError");
      expect(result.diagnostics?.triedModels).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("a served review carries no diagnostics", async () => {
    const { debateProposal } = await import("../src/lib/red-team");
    await setupOpenRouter("RT_W2_SERVED", []);
    vi.stubGlobal("fetch", async () => approve());

    const result = await debateProposal(buyProposal(), undefined);

    expect(result.available).toBe(true);
    expect(result.diagnostics).toBeUndefined();
  });
});

describe("W9: a Red fallback dropped without a call is recorded once per run", () => {
  it("an unready route is recorded once for a run's several reviews, and each time for a manual retry", async () => {
    const { debateProposal } = await import("../src/lib/red-team");
    // A removed Llama id resolves to an unavailable model, which the chain skips (route_unavailable).
    await setupOpenRouter("RT_W9", ["meta-llama/llama-4-maverick"]);
    vi.stubGlobal("fetch", async () => approve());
    const runId = `run-w9-${randomUUID()}`;

    await debateProposal(buyProposal(), undefined, "local", undefined, { runId });
    await debateProposal(buyProposal({ symbol: "MSFT" }), undefined, "local", undefined, { runId });

    const rows = await auditsOf("llm_fallback_skipped", runId);
    expect(rows).toEqual([{ runId, seat: "red", model: "meta-llama/llama-4-maverick", reason: "route_unavailable", step: "red" }]);

    await debateProposal(buyProposal(), undefined, "local", undefined, { runId, manualRetry: true });
    await debateProposal(buyProposal(), undefined, "local", undefined, { runId, manualRetry: true });
    expect(await auditsOf("llm_fallback_skipped", runId)).toHaveLength(3);
  });

  it("a fallback with no key resolving is recorded as no_key", async () => {
    const { setPolicy, setStrategyPrompt, upsertUserApiKey } = await import("../src/lib/db");
    const { debateProposal } = await import("../src/lib/red-team");
    // Only a stored OpenAI key: the primary goes direct to OpenAI, the Mistral fallback has no key.
    upsertUserApiKey("local", "openai", "test-key", "fixture");
    setPolicy({ ...DEFAULT_POLICY, accountNumber: "RT_W9_NOKEY", llmModel: "gpt-4.1-mini", redTeamLlmModel: "gpt-4.1-mini", redTeamFallbackModels: ["mistral-large-latest"] });
    setStrategyPrompt("BASE STRATEGY");
    vi.stubGlobal("fetch", async () => approve());
    const runId = `run-w9-nokey-${randomUUID()}`;

    const result = await debateProposal(buyProposal(), undefined, "local", undefined, { runId });

    expect(result.available).toBe(true);
    expect(await auditsOf("llm_fallback_skipped", runId)).toEqual([{ runId, seat: "red", model: "mistral-large-latest", reason: "no_key", step: "red" }]);
  });
});

describe("F1: the final-size hold text is labelled from the review's own receipt", () => {
  it("says 'no independent reviewer' with the receipt and keeps the old label without it", async () => {
    const { finalSizeRedUnavailableReason } = await import("../src/lib/red-team-routing");
    const reason = "No Red Team model other than the proposer can review it now.";
    expect(
      finalSizeRedUnavailableReason({ failureKind: "not_configured", reason, selection: { unavailable: { reason: "only_proposer", message: reason } } })
    ).toBe(`The final broker-adjusted size could not be re-reviewed by Red (no independent reviewer): ${reason}`);
    expect(finalSizeRedUnavailableReason({ failureKind: "not_configured", reason: "Red Team reviewer model is not chosen." })).toBe(
      "The final broker-adjusted size could not be re-reviewed by Red (not configured): Red Team reviewer model is not chosen."
    );
    expect(finalSizeRedUnavailableReason({ failureKind: "timeout", reason: "Timed out." })).toBe(
      "The final broker-adjusted size could not be re-reviewed by Red (timeout): Timed out."
    );
  });
});
