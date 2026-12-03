/**
 * ST-4692 W9 / W10 in src/lib/rag/multi-query.ts (HyDE).
 * - W9: a no-key or over-budget skip (silent before) is audited as `rag_hyde_skipped`
 *   { runId?, reason, provider?, model? }, ONCE per run and reason (HyDE runs once per deep symbol).
 * - W10: `rag_hyde_failed` carries the provider's own words (`providerDetail`, read from the body,
 *   redacted), the failure `kind`, provider, model and the run id when known.
 * Same mocking pattern as test/rag-hyde.test.ts: no live network or DB.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const originalEnv = { RAG_HYDE_MODEL: process.env.RAG_HYDE_MODEL };
afterAll(() => {
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const mocks = vi.hoisted(() => ({
  getPolicy: vi.fn(),
  resolveLlmEndpoint: vi.fn(),
  audit: vi.fn(),
  recordLlmUsage: vi.fn(),
  isOverLlmBudget: vi.fn()
}));

vi.mock("../src/lib/db", () => ({ getPolicy: mocks.getPolicy, audit: mocks.audit }));
vi.mock("../src/lib/llm-provider", () => ({ resolveLlmEndpoint: mocks.resolveLlmEndpoint }));
vi.mock("../src/lib/llm-usage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/llm-usage")>();
  return { ...actual, recordLlmUsage: mocks.recordLlmUsage };
});
vi.mock("../src/lib/llm-budget", () => ({ isOverLlmBudget: mocks.isOverLlmBudget }));

const FAKE_KEY = "sk-or-v1-FAKEFAKEFAKEFAKE0000";
const ENDPOINT = { provider: "openrouter", url: "https://openrouter.ai/api/v1/chat/completions", key: "test-key", model: "openai/gpt-5.4-mini", keySource: "user", transport: "chat-completions" };

function auditsOf(kind: string): Array<Record<string, unknown>> {
  return mocks.audit.mock.calls.filter((call) => call[0] === kind).map((call) => call[1] as Record<string, unknown>);
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  mocks.isOverLlmBudget.mockReturnValue(false);
  mocks.getPolicy.mockReturnValue({ llmModel: "gpt-5.4-mini" });
  mocks.resolveLlmEndpoint.mockReturnValue(ENDPOINT);
  delete process.env.RAG_HYDE_MODEL;
  const { resetHydeSkipAuditsForTests } = await import("../src/lib/rag/multi-query");
  resetHydeSkipAuditsForTests();
});

describe("rag_hyde_skipped (W9)", () => {
  it("audits a no-key skip once per run, with provider and model", async () => {
    mocks.resolveLlmEndpoint.mockReturnValue({ ...ENDPOINT, key: undefined });
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("no request without a key"); }));
    const { generateHydePassages } = await import("../src/lib/rag/multi-query");
    for (const symbol of ["AAPL", "MSFT", "NVDA"]) expect(await generateHydePassages([`${symbol} risk factors`], { userId: "u1", runId: "run-1" })).toEqual([]);
    expect(auditsOf("rag_hyde_skipped")).toEqual([{ runId: "run-1", reason: "no_key", provider: "openrouter", model: "openai/gpt-5.4-mini" }]);
    await generateHydePassages(["AAPL risk factors"], { userId: "u1", runId: "run-2" });
    expect(auditsOf("rag_hyde_skipped").map((row) => row.runId)).toEqual(["run-1", "run-2"]);
    expect(mocks.audit.mock.calls.every((call) => call[2] === "u1")).toBe(true);
  });

  it("audits an over-budget skip once per run, without resolving the endpoint", async () => {
    mocks.isOverLlmBudget.mockReturnValue(true);
    const { generateHydePassages } = await import("../src/lib/rag/multi-query");
    await generateHydePassages(["AAPL risk factors"], { userId: "u2", runId: "run-b" });
    await generateHydePassages(["MSFT risk factors"], { userId: "u2", runId: "run-b" });
    expect(auditsOf("rag_hyde_skipped")).toEqual([{ runId: "run-b", reason: "over_budget", model: "gpt-5.4-mini" }]);
    expect(mocks.resolveLlmEndpoint).not.toHaveBeenCalled();
  });

  it("without a run id, dedupes per user and reason inside a short window", async () => {
    mocks.isOverLlmBudget.mockReturnValue(true);
    const { generateHydePassages } = await import("../src/lib/rag/multi-query");
    await generateHydePassages(["AAPL risk factors"], { userId: "u3" });
    await generateHydePassages(["AAPL risk factors"], { userId: "u3" });
    await generateHydePassages(["AAPL risk factors"], { userId: "u4" });
    expect(auditsOf("rag_hyde_skipped")).toHaveLength(2);
  });
});

describe("rag_hyde_failed (W10)", () => {
  it("an HTTP error keeps the provider's words, redacted, plus kind, status, request id and run", async () => {
    const body = JSON.stringify({ error: { code: 402, message: `Insufficient credits (key ${FAKE_KEY})`, metadata: { provider_name: "OpenAI" } }, request_id: "req_TestOnly123" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 402, headers: { "retry-after": "60" } })));
    const { generateHydePassages } = await import("../src/lib/rag/multi-query");
    expect(await generateHydePassages(["AAPL risk factors"], { userId: "u5", runId: "run-h" })).toEqual([]);
    const rows = auditsOf("rag_hyde_failed");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      reason: "HTTP 402",
      provider: "openrouter",
      model: "openai/gpt-5.4-mini",
      kind: "http",
      httpStatus: 402,
      runId: "run-h",
      retryAfter: "60",
      providerRequestId: "req_TestOnly123"
    });
    expect(String(rows[0]!.providerDetail)).toContain("[provider detail: HTTP 402; model openai/gpt-5.4-mini; code 402; upstream OpenAI;");
    expect(String(rows[0]!.providerDetail)).toContain("Insufficient credits");
    expect(JSON.stringify(rows[0])).not.toContain("FAKEFAKEFAKE");
  });

  it("a network failure keeps its cause, redacted, with provider, model and kind 'network'", async () => {
    const cause = Object.assign(new Error(`getaddrinfo ENOTFOUND openrouter.ai token=${"t".repeat(12)}5678`), { code: "ENOTFOUND" });
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed", { cause }); }));
    const { generateHydePassages } = await import("../src/lib/rag/multi-query");
    await generateHydePassages(["AAPL risk factors"], { userId: "u6", runId: "run-n" });
    const rows = auditsOf("rag_hyde_failed");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "network", provider: "openrouter", model: "openai/gpt-5.4-mini", runId: "run-n" });
    expect(String(rows[0]!.reason)).toContain("TypeError: fetch failed (cause: ENOTFOUND");
    expect(JSON.stringify(rows[0])).not.toContain("tttttttttttt5678");
  });

  it("classifies a timeout and an unparseable reply", async () => {
    const { generateHydePassages } = await import("../src/lib/rag/multi-query");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); }));
    await generateHydePassages(["AAPL risk factors"], { userId: "u7" });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ choices: [{ message: { content: "not valid json {{{" } }] })));
    await generateHydePassages(["AAPL risk factors"], { userId: "u7" });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ choices: [{ message: { content: "" } }] })));
    await generateHydePassages(["AAPL risk factors"], { userId: "u7" });
    expect(auditsOf("rag_hyde_failed").map((row) => row.kind)).toEqual(["timeout", "parse", "parse"]);
  });

  it("a reply that starts with 'timeout' but is not JSON is a parse failure, not a timeout (second pass, verifier GB-4)", async () => {
    // V8 quotes the start of the bad input in its message: Unexpected token 'i', "timeout wh"... is not valid JSON.
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ choices: [{ message: { content: "timeout while drafting the passages" } }] })));
    const { generateHydePassages } = await import("../src/lib/rag/multi-query");
    await generateHydePassages(["AAPL risk factors"], { userId: "u9" });
    const rows = auditsOf("rag_hyde_failed");
    expect(rows).toHaveLength(1);
    expect(String(rows[0]!.reason)).toContain("SyntaxError");
    expect(String(rows[0]!.reason)).toContain("timeout");
    expect(rows[0]!.kind).toBe("parse");
  });

  it("caps a long HTTP provider detail at 500 characters, still redacted (second pass, verifier GB-3)", async () => {
    const { PROVIDER_ERROR_DETAIL_MAX } = await import("../src/lib/llm-errors");
    const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i % 10}`).join(" ");
    const body = JSON.stringify({
      error: { code: words(40), status: words(40), message: `key ${FAKE_KEY} ${words(400)}`, metadata: { provider_name: words(40), reasons: [words(80)], raw: words(200) } }
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 400 })));
    const { generateHydePassages } = await import("../src/lib/rag/multi-query");
    await generateHydePassages(["AAPL risk factors"], { userId: "u10", runId: "run-long" });
    const detail = String(auditsOf("rag_hyde_failed")[0]!.providerDetail);
    expect(detail.length).toBeLessThanOrEqual(PROVIDER_ERROR_DETAIL_MAX);
    expect(detail).toMatch(/^\[provider detail: HTTP 400; model openai\/gpt-5\.4-mini; .*\.\.\.\]$/);
    expect(detail).not.toContain("FAKEFAKEFAKE");
  });

  it("a failure before the endpoint resolved still names the model, and no provider", async () => {
    mocks.resolveLlmEndpoint.mockImplementation(() => { throw new Error("model unavailable on this route"); });
    const { generateHydePassages } = await import("../src/lib/rag/multi-query");
    await generateHydePassages(["AAPL risk factors"], { userId: "u8" });
    const rows = auditsOf("rag_hyde_failed");
    expect(rows[0]).toMatchObject({ kind: "other", model: "gpt-5.4-mini", reason: "Error: model unavailable on this route" });
    expect(rows[0]!.provider).toBeUndefined();
  });
});
