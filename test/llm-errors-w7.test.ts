/**
 * ST-4692 Part W (W5 helpers, W7 humanizer fixes) in src/lib/llm-errors.ts.  Pure; no DB/network.
 *
 * Every stored string must survive a key-shaped input redacted: each new helper has a case where
 * the source text carries an obviously fake key and the output must not.
 */
import { describe, expect, it } from "vitest";
import {
  boundedProviderErrorDetail,
  capProviderDetail,
  describeProviderErrorDetail,
  describeThrownLlmError,
  PROVIDER_ERROR_DETAIL_MAX,
  humanizeLlmError,
  humanizeLlmTransportError,
  providerRequestIdFromErrorBody,
  redactedOneLine,
  safeProviderRequestId,
  safeRetryAfter
} from "../src/lib/llm-errors";

const FAKE_KEY = "sk-or-v1-FAKEFAKEFAKEFAKE0000";
const LONG_TOKEN = "A".repeat(45);

function fetchFailed(causeMessage: string, code: string): TypeError {
  const cause = Object.assign(new Error(causeMessage), { name: "ConnectTimeoutError", code });
  return new TypeError("fetch failed", { cause });
}

describe("describeThrownLlmError (W5: the cause survives)", () => {
  it("keeps undici's cause code and message on a bare 'fetch failed'", () => {
    const text = describeThrownLlmError(fetchFailed("Connect Timeout Error (attempted address: openrouter.ai:443, timeout: 10000ms)", "UND_ERR_CONNECT_TIMEOUT"));
    expect(text).toContain("TypeError: fetch failed");
    expect(text).toContain("UND_ERR_CONNECT_TIMEOUT");
    expect(text).toContain("ConnectTimeoutError: Connect Timeout Error");
  });

  it("names a DOMException timeout and ignores its numeric code", () => {
    const text = describeThrownLlmError(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    expect(text).toBe("TimeoutError: The operation was aborted due to timeout");
  });

  it("redacts a key in the message and in the cause, strips HTML and caps at 500", () => {
    const err = new Error(`<html><b>bad</b> key ${FAKE_KEY} ${"word ".repeat(200)}`, {
      cause: Object.assign(new Error(`Authorization: Bearer ${FAKE_KEY}`), { code: "E_AUTH" })
    });
    const text = describeThrownLlmError(err);
    expect(text).not.toContain(FAKE_KEY);
    expect(text).not.toContain("FAKEFAKEFAKE");
    expect(text).not.toContain("<b>");
    expect(text.length).toBeLessThanOrEqual(503);
    expect(text.endsWith("...")).toBe(true);
  });

  it("returns '' for nothing and a redacted line for a non-Error value", () => {
    expect(describeThrownLlmError(undefined)).toBe("");
    expect(describeThrownLlmError(`token=${LONG_TOKEN}`)).not.toContain(LONG_TOKEN);
  });
});

describe("request id and Retry-After helpers (W5)", () => {
  it("reads Anthropic's request_id and an OpenRouter envelope id from an error body", () => {
    expect(providerRequestIdFromErrorBody('{"type":"error","error":{"type":"overloaded_error","message":"x"},"request_id":"req_011CTestOnly"}')).toBe("req_011CTestOnly");
    expect(providerRequestIdFromErrorBody('{"id":"gen-1732912345-TestOnlyId","error":{"message":"x"}}')).toBe("gen-1732912345-TestOnlyId");
  });

  it("drops an id redaction would touch, an id that is not an id, and non-JSON bodies", () => {
    expect(providerRequestIdFromErrorBody(JSON.stringify({ request_id: FAKE_KEY }))).toBeUndefined();
    expect(providerRequestIdFromErrorBody(JSON.stringify({ id: LONG_TOKEN }))).toBeUndefined();
    expect(providerRequestIdFromErrorBody(JSON.stringify({ id: "two words" }))).toBeUndefined();
    expect(providerRequestIdFromErrorBody("<html>502</html>")).toBeUndefined();
    expect(safeProviderRequestId(`req ${FAKE_KEY}`)).toBeUndefined();
  });

  it("accepts delta-seconds and an HTTP-date Retry-After and nothing else", () => {
    expect(safeRetryAfter("30")).toBe("30");
    expect(safeRetryAfter("Wed, 21 Oct 2026 07:28:00 GMT")).toBe("Wed, 21 Oct 2026 07:28:00 GMT");
    expect(safeRetryAfter(`30; ${FAKE_KEY}`)).toBeUndefined();
    expect(safeRetryAfter("soon")).toBeUndefined();
  });

  it("redactedOneLine redacts the whole text before it caps", () => {
    // A key that straddles the cap would leak a prefix if the cap ran first.
    const text = `${"x ".repeat(5)}${FAKE_KEY}`;
    const out = redactedOneLine(text, 14);
    expect(out).not.toContain("sk-or-v1-FAK");
  });
});

describe("humanizeLlmTransportError: only OUR wall clock is a timeout (W7)", () => {
  it("does not call an upstream Gateway Timeout (HTTP 504) our own timeout", () => {
    const humanized = humanizeLlmError(JSON.stringify({ error: { code: 504, message: "Gateway Timeout" } }), { provider: "openrouter", status: 504, model: "m/x" });
    const msg = humanizeLlmTransportError(new Error(humanized), { provider: "openrouter", model: "m/x", stepLabel: "Green Team proposal", timeoutMs: 360_000 });
    expect(msg).not.toContain("timed out after");
    expect(msg).toContain("temporarily unavailable");
    expect(msg).toContain("Gateway Timeout");
    expect(msg).toContain("HTTP 504");
  });

  it("does not call an 'aborted' inside a provider detail our own timeout", () => {
    const humanized = humanizeLlmError(JSON.stringify({ error: { code: 400, message: "Upstream request aborted by provider" } }), { provider: "openrouter", status: 400, model: "m/x" });
    const msg = humanizeLlmTransportError(new Error(humanized), { provider: "openrouter", model: "m/x", stepLabel: "Bull", timeoutMs: 60_000 });
    expect(msg).not.toContain("timed out after");
    expect(msg).toContain("Upstream request aborted by provider");
  });

  it("still reports a TimeoutError and a plain 'aborted due to timeout' as the step's timeout", () => {
    const soft = humanizeLlmTransportError(new DOMException("Strategy LLM soft timeout after 360000ms", "TimeoutError"), { provider: "openrouter", model: "openai/gpt-5.5", stepLabel: "Green Team proposal", timeoutMs: 360_000 });
    expect(soft).toBe("Green Team proposal timed out after 360s using OpenRouter gpt-5.5. Lower reasoning effort, choose a faster model, or retry.");
    const plain = humanizeLlmTransportError(new Error("The operation was aborted due to timeout"), { provider: "openai", model: "openai/gpt-5.5", stepLabel: "Green Team proposal", timeoutMs: 60_000 });
    expect(plain).toBe("Green Team proposal timed out after 60s using OpenAI gpt-5.5. Lower reasoning effort, choose a faster model, or retry.");
  });

  it("keeps a network failure's cause in the detail block without calling it a timeout", () => {
    const msg = humanizeLlmTransportError(fetchFailed("Connect Timeout Error", "UND_ERR_CONNECT_TIMEOUT"), { provider: "meta", model: "muse-spark-1.3-contributor", stepLabel: "Green Team proposal", timeoutMs: 150_000 });
    expect(msg).toContain("Couldn't reach");
    expect(msg).not.toContain("timed out after");
    expect(msg).toContain('error "fetch failed (cause: UND_ERR_CONNECT_TIMEOUT ConnectTimeoutError: Connect Timeout Error)"');
  });

  it("redacts a key that rides in a network cause", () => {
    const err = new TypeError("fetch failed", { cause: new Error(`proxy said api_key=${"z".repeat(12)}1234 and ${FAKE_KEY}`) });
    const msg = humanizeLlmTransportError(err, { provider: "openrouter", model: "m/x", stepLabel: "Bull" });
    expect(msg).not.toContain("zzzzzzzzzzzz1234");
    expect(msg).not.toContain("FAKEFAKEFAKE");
    expect(msg).toContain("[redacted]");
  });
});

describe("humanizeLlmError branches keep the provider detail (W7)", () => {
  it("usage-limit branch appends the provider's own message", () => {
    const raw = '{"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits. You will regain access on 2026-08-01 at 00:00 UTC."},"request_id":"req_011CTestOnly"}';
    const msg = humanizeLlmError(raw, { provider: "anthropic", status: 400 });
    expect(msg).toContain("has hit its configured API usage limit");
    expect(msg).toContain("[provider detail: HTTP 400; type invalid_request_error;");
    expect(msg).toContain("You have reached your specified API usage limits");
  });

  it("network branch appends the provider detail", () => {
    const msg = humanizeLlmError("socket hang up while reading", { provider: "openrouter", status: 408 });
    expect(msg).toContain("Couldn't reach OpenRouter");
    expect(msg).toContain('[provider detail: HTTP 408; body "socket hang up while reading"]');
  });

  it("context-length branch appends the provider detail", () => {
    const msg = humanizeLlmError(JSON.stringify({ error: { message: "This model's maximum context length is 128000 tokens", code: "context_length_exceeded" } }), { provider: "openai", status: 400 });
    expect(msg).toContain("too long for OpenAI's context window");
    expect(msg).toContain("code context_length_exceeded");
  });

  it("is still idempotent on its own output", () => {
    const once = humanizeLlmError("fetch failed", { provider: "openrouter" });
    expect(humanizeLlmError(once, { provider: "openrouter" })).toBe(once);
  });
});

describe("structured and raw fallbacks are redacted (W7)", () => {
  it("redacts the structured message and the details array", () => {
    const raw = JSON.stringify({ error: { code: 400, status: "INVALID_ARGUMENT", message: `bad header Authorization: Bearer ${FAKE_KEY}`, details: [{ hint: `key=${LONG_TOKEN}` }] } });
    const msg = humanizeLlmError(raw, { provider: "gemini", status: 400 });
    expect(msg).toContain("Google (Gemini) error 400 INVALID_ARGUMENT:");
    expect(msg).not.toContain("FAKEFAKEFAKE");
    expect(msg).not.toContain(LONG_TOKEN);
    expect(msg).toContain("details:");
  });

  it("redacts and de-tags the raw fallback", () => {
    const msg = humanizeLlmError(`<html><body>weird thing ${FAKE_KEY}</body></html>`, { provider: "openai" });
    expect(msg.startsWith("OpenAI error: ")).toBe(true);
    expect(msg).not.toContain("FAKEFAKEFAKE");
    expect(msg).not.toContain("<body>");
    expect(msg).toContain("weird thing");
  });
});

describe("internal programming errors are not provider errors (W7)", () => {
  it("names a TypeError from our own code as an internal error", () => {
    const msg = humanizeLlmTransportError(new TypeError("r.text is not a function"), { provider: "openrouter", model: "openai/gpt-5.5", stepLabel: "Green Team proposal" });
    expect(msg).toBe("Green Team proposal failed using OpenRouter gpt-5.5: Internal error in the app (not a provider error): TypeError: r.text is not a function");
    expect(msg).not.toContain("OpenRouter error");
  });

  it("covers ReferenceError and RangeError, and engine wording in a string", () => {
    expect(humanizeLlmTransportError(new ReferenceError("foo is not defined"), { provider: "openai", stepLabel: "Red" })).toContain("Internal error in the app (not a provider error): ReferenceError: foo is not defined");
    expect(humanizeLlmError("k.warnings is not iterable", { provider: "openrouter" })).toBe("Internal error in the app (not a provider error): k.warnings is not iterable");
    const once = humanizeLlmError("a.filter is not a function", { provider: "gemini" });
    expect(humanizeLlmError(once, { provider: "gemini" })).toBe(once);
  });

  it("never treats undici's 'TypeError: fetch failed' (or a TypeError with a cause) as internal", () => {
    const bare = humanizeLlmTransportError(new TypeError("fetch failed"), { provider: "openrouter", stepLabel: "Bull" });
    expect(bare).toContain("Couldn't reach");
    expect(bare).not.toContain("Internal error");
    const withCause = humanizeLlmTransportError(new TypeError("Cannot read properties of undefined (reading 'x')", { cause: new Error("socket closed") }), { provider: "openrouter", stepLabel: "Bull" });
    expect(withCause).not.toContain("Internal error");
  });

  it("never calls an HTTP reply internal, whatever its body says", () => {
    const msg = humanizeLlmError("x is not a function", { provider: "openrouter", status: 400 });
    expect(msg).not.toContain("Internal error");
  });

  // Second pass (verifier GB-1): the chat screen humanizes "openrouter 500: {...}" with NO status
  // argument.  The status in the TEXT must also rule out "internal", or a provider outage whose body
  // quotes JS wording tells the owner the app has a bug.
  const CHAT_500 = `openrouter 500: {"error":{"message":"Cannot read properties of undefined (reading 'choices')","code":500}}`;

  it("never calls a reply internal when its TEXT carries the HTTP status (chat passes no status)", () => {
    const msg = humanizeLlmError(CHAT_500);
    expect(msg).not.toContain("Internal error");
    expect(msg).toContain("OpenRouter is temporarily unavailable (server error).");
  });

  it("the same text thrown as a plain Error through the transport humanizer is a provider error too", () => {
    const msg = humanizeLlmTransportError(new Error(CHAT_500), { provider: "openrouter", stepLabel: "Chat" });
    expect(msg).not.toContain("Internal error");
    expect(msg).toContain("OpenRouter is temporarily unavailable (server error).");
  });

  it("still calls engine wording with no status anywhere internal", () => {
    expect(humanizeLlmError("TypeError: x.map is not a function")).toBe("Internal error in the app (not a provider error): TypeError: x.map is not a function");
  });
});

/** A word-filled OpenRouter envelope whose UNCAPPED detail runs to about 1,000 characters, with a
 *  fake key inside the kept part of the message (verifier GB-3). */
function longEnvelope(): string {
  const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i % 10}`).join(" ");
  return JSON.stringify({
    error: {
      code: words(40),
      status: words(40),
      message: `key ${FAKE_KEY} ${words(400)}`,
      metadata: { provider_name: words(40), reasons: [words(80)], raw: words(200) }
    }
  });
}

describe("new stored provider details are capped at 500 (second pass, verifier GB-3)", () => {
  it("boundedProviderErrorDetail caps a long block at 500, re-closes it, and keeps it redacted", () => {
    const uncapped = describeProviderErrorDetail(longEnvelope(), { status: 400, model: "openai/gpt-5.4-mini" });
    expect(uncapped.length).toBeGreaterThan(PROVIDER_ERROR_DETAIL_MAX);
    const bounded = boundedProviderErrorDetail(longEnvelope(), { status: 400, model: "openai/gpt-5.4-mini" });
    expect(PROVIDER_ERROR_DETAIL_MAX).toBe(500);
    expect(bounded.length).toBeLessThanOrEqual(PROVIDER_ERROR_DETAIL_MAX);
    expect(bounded).toMatch(/^\[provider detail: HTTP 400; model openai\/gpt-5\.4-mini; .*\.\.\.\]$/);
    expect(uncapped.startsWith(bounded.slice(0, -4))).toBe(true);
    expect(bounded).not.toContain("FAKEFAKEFAKE");
  });

  it("a short detail is unchanged, and nothing to describe is ''", () => {
    const body = '{"error":{"code":429,"message":"Rate limit reached"}}';
    expect(boundedProviderErrorDetail(body, { status: 429 })).toBe(describeProviderErrorDetail(body, { status: 429 }));
    expect(boundedProviderErrorDetail("", {})).toBe("");
    expect(capProviderDetail(undefined)).toBe("");
  });

  it("capProviderDetail redacts and de-tags a stored value before it caps", () => {
    const stored = `<b>[provider detail: HTTP 429; message "slow down, Authorization: Bearer ${FAKE_KEY}"]</b>`;
    const out = capProviderDetail(stored);
    expect(out).not.toContain("FAKEFAKEFAKE");
    expect(out).not.toContain("<b>");
    expect(capProviderDetail(`plain ${"x ".repeat(400)}`, 20)).toBe("plain x x x x x x...");
  });
});

describe("describeProviderErrorDetail strips HTML from an unstructured body", () => {
  it("keeps the words of a gateway HTML page and drops its tags", () => {
    const detail = describeProviderErrorDetail("<html><head><title>524 A timeout occurred</title></head><body>origin</body></html>", { status: 524 });
    expect(detail).toBe('[provider detail: HTTP 524; body "524 A timeout occurred origin"]');
  });
});
