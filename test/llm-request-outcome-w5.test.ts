/**
 * ST-4692 W5: what `llmFetchCapturing` reports about a failed call.
 * - A thrown request keeps its cause (undici's "fetch failed" says nothing on its own), its name,
 *   and whether the hard cap cut it — all redacted.
 * - A failed RESPONSE reports Retry-After and the provider request id from its HEADERS only; the
 *   body still belongs to the caller and must be unread when the outcome fires.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { failedResponseHeaderFacts, llmFetchCapturing, type LlmCallOutcome } from "../src/lib/llm-request";

const FAKE_KEY = "sk-or-v1-FAKEFAKEFAKEFAKE0000";

afterEach(() => vi.unstubAllGlobals());

/** Wait (bounded) until the background outcome has been reported. */
const settle = (outcomes: LlmCallOutcome[]) => vi.waitFor(() => expect(outcomes).toHaveLength(1), { timeout: 2000 });

describe("llmFetchCapturing: a thrown request", () => {
  it("keeps the cause code and the error name, redacted", async () => {
    const cause = Object.assign(new Error(`getaddrinfo ENOTFOUND openrouter.ai (key ${FAKE_KEY})`), { code: "ENOTFOUND" });
    // Each stub is typed as `fetch` itself (no cast), so tsc checks its signature.
    const throws: typeof fetch = async () => {
      throw new TypeError("fetch failed", { cause });
    };
    vi.stubGlobal("fetch", throws);
    const outcomes: LlmCallOutcome[] = [];
    await expect(llmFetchCapturing("https://x/llm", { method: "POST" }, { softTimeoutMs: 1000, onOutcome: (o) => outcomes.push(o) })).rejects.toThrow("fetch failed");
    await settle(outcomes);
    expect(outcomes[0]).toMatchObject({ ok: false, errorName: "TypeError" });
    expect(outcomes[0]!.error).toContain("TypeError: fetch failed (cause: ENOTFOUND Error: getaddrinfo ENOTFOUND openrouter.ai");
    expect(outcomes[0]!.error).not.toContain("FAKEFAKEFAKE");
    expect(outcomes[0]!.timedOut).toBeUndefined();
  });

  it("marks a request cut by its own hard cap as timedOut 'hard'", async () => {
    const hangsUntilAborted: typeof fetch = (_input, init) =>
      new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        if (!signal) return;
        signal.addEventListener("abort", () => reject(signal.reason));
      });
    vi.stubGlobal("fetch", hangsUntilAborted);
    const outcomes: LlmCallOutcome[] = [];
    await expect(
      llmFetchCapturing("https://x/llm", { method: "POST" }, { softTimeoutMs: 10, hardCapMs: 40, onOutcome: (o) => outcomes.push(o) })
    ).rejects.toThrow(/soft timeout/i);
    await settle(outcomes);
    expect(outcomes[0]).toMatchObject({ ok: false, late: true, errorName: "TimeoutError", timedOut: "hard" });
    expect(outcomes[0]!.error).toMatch(/^TimeoutError: /);
  });

  it("does not claim the hard cap when the caller passed its own signal", async () => {
    const controller = new AbortController();
    const hangsUntilAborted: typeof fetch = (_input, init) =>
      new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        if (!signal) return;
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener("abort", () => reject(signal.reason));
      });
    vi.stubGlobal("fetch", hangsUntilAborted);
    const outcomes: LlmCallOutcome[] = [];
    const call = llmFetchCapturing("https://x/llm", { method: "POST", signal: controller.signal }, { softTimeoutMs: 1000, onOutcome: (o) => outcomes.push(o) });
    controller.abort();
    await expect(call).rejects.toBeTruthy();
    await settle(outcomes);
    expect(outcomes[0]!.errorName).toBe("AbortError");
    expect(outcomes[0]!.timedOut).toBeUndefined();
  });
});

describe("llmFetchCapturing: a failed response", () => {
  it("reports Retry-After and the request id from headers, and leaves the body unread", async () => {
    const slowDown: typeof fetch = async () =>
      new Response('{"error":{"message":"slow down"}}', { status: 429, headers: { "retry-after": "17", "x-request-id": "req_TestOnly123" } });
    vi.stubGlobal("fetch", slowDown);
    const outcomes: LlmCallOutcome[] = [];
    const response = await llmFetchCapturing("https://x/llm", { method: "POST" }, { softTimeoutMs: 1000, onOutcome: (o) => outcomes.push(o) });
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ ok: false, status: 429, retryAfter: "17", providerRequestId: "req_TestOnly123" });
    expect(response.bodyUsed).toBe(false);
    expect(await response.text()).toBe('{"error":{"message":"slow down"}}');
  });

  it("reads Anthropic's request-id header, and drops a header value redaction would touch", async () => {
    expect(failedResponseHeaderFacts(new Response("", { status: 529, headers: { "request-id": "req_011CTestOnly" } }))).toEqual({ providerRequestId: "req_011CTestOnly" });
    expect(failedResponseHeaderFacts(new Response("", { status: 500, headers: { "x-request-id": FAKE_KEY, "retry-after": "Bearer abc" } }))).toEqual({});
    expect(failedResponseHeaderFacts({})).toEqual({});
    expect(failedResponseHeaderFacts(undefined)).toEqual({});
  });

  it("reads no header facts for an OK response", async () => {
    const ok: typeof fetch = async () => new Response("ok", { status: 200, headers: { "x-request-id": "req_TestOnly123" } });
    vi.stubGlobal("fetch", ok);
    const outcomes: LlmCallOutcome[] = [];
    await llmFetchCapturing("https://x/llm", { method: "POST" }, { softTimeoutMs: 1000, onOutcome: (o) => outcomes.push(o) });
    expect(outcomes[0]!.providerRequestId).toBeUndefined();
    expect(outcomes[0]!.retryAfter).toBeUndefined();
  });
});
